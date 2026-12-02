import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { bodySchema, findOperation, operations } from './catalog.js';
import { interpolatePath } from './request.js';
import { bindUploadFile, clearUploadRecord, uploadRecord } from './upload-record.js';
import { acquireUploadLock } from './upload-lock.js';

import { CliError, httpCode, usageError, withContext } from './errors.js';

const pending = new Set(['AWAITING_UPLOAD', 'UPLOAD_COMPLETE', 'PROCESSING']);
const success = new Set(['COMPLETE', 'PREPARE_FOR_SUBMISSION', 'READY_FOR_REVIEW', 'WAITING_FOR_REVIEW',
  'IN_REVIEW', 'ACCEPTED', 'APPROVED', 'REJECTED', 'ARCHIVED']);

function uploadResource(selector) {
  const match = /^([a-z0-9-]+)(?:@(v[0-9]+))?$/.exec(selector);
  if (!match) throw usageError('上传资源格式为 resource 或 resource@v1。');
  const [, name, version] = match;
  const op = version
    ? operations.find(item => item.resource === name && item.method === 'PATCH'
      && item.path.startsWith('/' + version + '/') && item.path.endsWith('/{id}'))
    : findOperation(name, 'update');
  const fields = op && bodySchema(op)?.properties?.data?.properties;
  if (!fields?.attributes?.properties?.uploaded) {
    throw usageError(`该资源不支持文件上传：${selector}`);
  }
  const read = operations.find(item => item.path === op.path && item.method === 'GET');
  const type = fields.type.enum[0];
  const fieldName = `fields[${type}]`;
  const allowed = read.parameters.find(p => p.name === fieldName)?.schema?.items?.enum ?? [];
  const wanted = ['fileName', 'fileSize', 'state', 'stateDetails', 'assetDeliveryState', 'uploadOperations'];
  return {
    update: op, read, type, fields: fields.attributes.properties,
    query: new URLSearchParams({ [fieldName]: wanted.filter(key => allowed.includes(key)).join(',') }),
  };
}

function quote(value) {
  return /^[\w@./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

function noUrls(message) {
  return message.replace(/https?:\/\/[^\s"<>]+/gi, '[URL]');
}

function verifyParts(operations, fileSize) {
  if (!Array.isArray(operations)) throw new CliError('LOCAL_ERROR', '预留中缺少 uploadOperations。');
  const sorted = [...operations].sort((a, b) => a.offset - b.offset);
  let end = 0;
  let fresh = true;
  for (const part of sorted) {
    const { offset, length } = part;
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < end
        || length <= 0 || offset > fileSize - length) {
      throw new CliError('LOCAL_ERROR', '上传分片超出文件范围、相互重叠或未覆盖新预留的文件。');
    }
    if (part.entityTag || offset !== end) fresh = false;
    end = offset + length;
    if (part.entityTag) continue;
    let url;
    try { url = new URL(part.url); } catch { throw new CliError('LOCAL_ERROR', '上传分片缺少有效 URL。'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw new CliError('LOCAL_ERROR', '分片上传需要 HTTPS 地址。');
    if (!['PUT', 'POST'].includes(part.method)) throw new CliError('LOCAL_ERROR', '苹果返回了不支持的分片上传方法。');
  }
  return { parts: sorted, fresh: fresh && end === fileSize };
}

const blockSize = 1024 * 1024;

async function readBlock(file, offset, length) {
  const buffer = Buffer.allocUnsafe(length);
  let pos = 0;
  while (pos < length) {
    const { bytesRead } = await file.read(buffer, pos, length - pos, offset + pos);
    if (!bytesRead) throw new CliError('FILE_ERROR', '上传期间文件长度发生变化。');
    pos += bytesRead;
  }
  return buffer;
}

async function* verifiedRange(file, part, source) {
  const end = part.offset + part.length;
  let pos = part.offset;
  while (pos < end) {
    const index = Math.floor(pos / blockSize);
    const start = index * blockSize;
    const bytes = await readBlock(file, start, Math.min(blockSize, source.size - start));
    if (!createHash('sha256').update(bytes).digest().equals(source.blocks[index])) {
      throw new CliError('FILE_ERROR', '上传期间文件内容发生变化，请恢复原文件后重试。');
    }
    // Yield the verified buffer itself, even if the underlying file changes during the request.
    const next = Math.min(end, start + bytes.length);
    yield bytes.subarray(pos - start, next - start);
    pos = next;
  }
}

async function sendPart(part, file, source, fetchImpl) {
  const headers = new Headers();
  for (const { name, value } of part.requestHeaders || []) headers.append(name, value);
  if (headers.has('content-length') && headers.get('content-length') !== String(part.length)) {
    throw new CliError('LOCAL_ERROR', '苹果返回的 Content-Length 与分片长度不符。');
  }
  headers.set('Content-Length', String(part.length));
  let response;
  try {
    // Storage receives only Apple's signed URL and storage-specific headers.
    response = await fetchImpl(part.url, {
      method: part.method, headers, body: verifiedRange(file, part, source),
      redirect: 'manual', duplex: 'half',
    });
  } catch (cause) {
    const local = cause instanceof CliError ? cause : cause?.cause;
    if (local instanceof CliError) throw local;
    throw new CliError('NETWORK_ERROR', `分片传输中断（文件偏移 ${part.offset}）。`);
  }
  await response.body?.cancel();
  if (!response.ok) throw new CliError(httpCode(response.status), `分片上传失败，HTTP ${response.status}（文件偏移 ${part.offset}）。`,
    { status: response.status, retryAfter: response.headers.get('retry-after') });
}

async function fingerprint(fields, file, size) {
  const attributes = { uploaded: true };
  const hash = createHash('sha256');
  const md5 = fields.sourceFileChecksum && !fields.sourceFileChecksums ? createHash('md5') : null;
  const blocks = [];
  for (let offset = 0; offset < size; offset += blockSize) {
    const bytes = await readBlock(file, offset, Math.min(blockSize, size - offset));
    blocks.push(createHash('sha256').update(bytes).digest());
    hash.update(bytes);
    md5?.update(bytes);
  }
  const digest = hash.digest('hex');
  if (fields.sourceFileChecksums) attributes.sourceFileChecksums = { file: { algorithm: 'SHA_256', hash: digest } };
  else if (md5) attributes.sourceFileChecksum = md5.digest('hex');
  return { digest, attributes, blocks, size };
}

async function checkFile(file, initial) {
  const current = await file.stat();
  if (current.size !== initial.size || current.mtimeMs !== initial.mtimeMs || current.ctimeMs !== initial.ctimeMs) {
    throw new CliError('FILE_ERROR', '上传期间文件被修改，请恢复原文件后重试。');
  }
}

function deliveryState(attributes) {
  return attributes?.assetDeliveryState?.state || attributes?.state;
}

function uploadState(result) {
  const attributes = result.data?.data?.attributes;
  const state = deliveryState(attributes);
  if (state === 'FAILED') {
    const problems = attributes.assetDeliveryState?.errors || attributes.stateDetails;
    const detail = problems ? ' ' + noUrls(JSON.stringify(problems)) : '';
    throw new CliError('LOCAL_ERROR', `苹果处理文件失败（FAILED）。请检查原因后重新预留。${detail}`, { newReservationRequired: true });
  }
  if (state && !pending.has(state) && !success.has(state)) throw new CliError('LOCAL_ERROR', `未知的上传状态：${state}`);
  return state;
}

function publicResult(result) {
  const resource = result.data?.data;
  if (!resource?.attributes?.uploadOperations) return result;
  const { uploadOperations, ...attributes } = resource.attributes;
  return { ...result, data: { ...result.data, data: { ...resource, attributes } } };
}

function processingDeadline(runtime) {
  const now = runtime.now ?? Date.now;
  const timeout = runtime.timeoutMs ?? 600_000;
  const deadline = now() + timeout;
  const controller = new AbortController();
  const { signal } = controller;
  const expired = new CliError('LOCAL_ERROR', '等待苹果处理超时。');
  const timer = setTimeout(() => controller.abort(expired), timeout);
  function remaining() {
    const ms = deadline - now();
    if (ms <= 0) controller.abort(expired);
    signal.throwIfAborted();
    return ms;
  }
  // Also bound a custom transport that ignores AbortSignal.
  async function run(task) {
    remaining();
    let onAbort;
    const expiry = new Promise((_, reject) => {
      onAbort = () => reject(expired);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const result = await Promise.race([expiry, task(signal, remaining)]);
      remaining();
      return result;
    } catch (error) {
      remaining();
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
  return { signal, run, close: () => clearTimeout(timer) };
}

function waitForUpload(get, runtime, budget) {
  return budget.run(async (signal, remaining) => {
    for (;;) {
      await (runtime.sleep ?? sleep)(Math.min(3000, remaining()), undefined, { signal });
      remaining();
      const result = await get(signal);
      remaining();
      if (success.has(uploadState(result))) return result;
    }
  });
}

async function transferAndCommit({ asset, resource, path, record, file, stat, executeApi, fetchImpl }) {
  const attributes = asset.attributes || {};
  if (attributes.fileSize !== stat.size) throw new CliError('FILE_ERROR', '本地文件大小与预留的 fileSize 不符。');
  const { parts, fresh } = verifyParts(attributes.uploadOperations, stat.size);
  const source = await fingerprint(resource.fields, file, stat.size);
  await checkFile(file, stat);
  await bindUploadFile(record, source.digest, fresh);
  try {
    for (const part of parts) {
      if (!part.entityTag) await sendPart(part, file, source, fetchImpl);
    }
  } finally {
    await checkFile(file, stat);
  }
  return executeApi({ method: 'PATCH', path, body: {
    data: { type: resource.type, id: asset.id, attributes: source.attributes },
  } });
}

function createRequest(kind, fileName, fileSize, options) {
  const op = findOperation(kind, 'create');
  const shape = bodySchema(op).properties.data.properties;
  const category = options.category ?? 'APP_SCREENSHOTS_AND_PREVIEWS';
  const choices = shape.attributes.properties.category.enum;
  if (!choices.includes(category)) throw usageError(`--category 支持 ${choices.join(', ')}。`);
  const attributes = { fileName, fileSize, category };
  if (options.name !== undefined) attributes.referenceName = options.name;
  return libraryId => ({
    method: 'POST', path: op.path, body: { data: {
      type: shape.type.enum[0], attributes,
      relationships: { assetLibrary: { data: { type: 'appAssetLibraries', id: libraryId } } },
    } },
  });
}

/** Dispatch a user-facing upload workflow, with storage requests independent from Apple JWTs. */
export async function runUpload(command, args, options, executeApi, runtime = {}) {
  const send = command === 'send';
  if (!send && !['upload-image', 'upload-video'].includes(command)) throw usageError('未知上传命令。');
  if (args.length !== (send ? 3 : 2)) throw usageError(send
    ? '用法：uploads send <resource> <reservation-id> <file>' : `用法：assets ${command} <app-id> <file>`);
  if (send && (options.category !== undefined || options.name !== undefined)) {
    throw usageError('--category 和 --name 适用于创建素材库文件。');
  }
  const selector = send ? args[0] : command === 'upload-image' ? 'app-asset-library-images' : 'app-asset-library-videos';
  const resource = uploadResource(selector);
  const filePath = args.at(-1);
  let id = send ? args[1] : undefined;
  const pathFor = () => interpolatePath(resource.read, [id]);
  const get = signal => executeApi({ method: 'GET', path: pathFor(), query: resource.query, signal });
  const file = await open(filePath, 'r');
  let budget;
  let receipt;
  let failure;
  function cleanupError(cause, action) {
    return receipt ? withContext(cause, `Apple 已确认提交，但${action}失败。请查询预留状态并检查本地文件权限。`, receipt) : cause;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size <= 0) throw new CliError('FILE_ERROR', '上传文件必须是非空普通文件。');
    const reserve = send ? null : createRequest(selector, basename(filePath), stat.size, options);
    const libraryRequest = send ? null : { method: 'GET', path: interpolatePath(findOperation('apps', 'get-asset-library'), [args[0]]) };
    if (options.dryRun || options['dry-run']) {
      const steps = send ? [] : [libraryRequest, reserve('<assetLibrary.id>')];
      steps.push({ method: 'GET', path: send ? pathFor() : resource.read.path });
      steps.push({ transfer: '按 uploadOperations 指定的 URL、请求头及字节范围传送文件', file: filePath, bytes: stat.size },
        { method: 'PATCH', path: send ? pathFor() : resource.update.path, attributes: ['uploaded', ...(resource.fields.sourceFileChecksums
          ? ['sourceFileChecksums'] : resource.fields.sourceFileChecksum ? ['sourceFileChecksum'] : [])] });
      if (options.wait) steps.push({ method: 'GET', until: '处理完成或失败' });
      return { kind: 'json', data: { dryRun: true, steps } };
    }
    if (!send) {
      const library = (await executeApi(libraryRequest)).data?.data;
      if (!library?.id || library.type !== 'appAssetLibraries') throw new CliError('LOCAL_ERROR', '苹果未返回该 App 的素材库 ID。');
      const reservation = await executeApi(reserve(library.id));
      id = reservation.data?.data?.id;
      if (!id) throw new CliError('LOCAL_ERROR', '苹果未返回上传预留 ID。');
      if (!options.machine) (runtime.log ?? console.error)(`上传预留 ${id} · 恢复命令：appstore-connect-cli uploads send ${quote(selector)} ${quote(id)} ${quote(filePath)}`);
    }

    const path = pathFor();
    const record = uploadRecord(path, runtime.stateDir);
    if (options.wait) budget = processingDeadline(runtime);
    const release = await acquireUploadLock(path, budget?.signal);
    let result, lockedFailure;
    try {
      // Even a newly created reservation may already have a concurrent "uploads send".
      result = budget ? await budget.run(get) : await get();
      const asset = result.data?.data;
      if (asset?.id !== id || asset.type !== resource.type) throw new CliError('LOCAL_ERROR', '苹果返回的资源类型或预留 ID 不匹配。');
      const state = deliveryState(asset.attributes);
      const needsUpload = !state || state === 'AWAITING_UPLOAD';
      if (needsUpload) {
        // Upload time is independent from the deadline for Apple's processing phase.
        budget?.close();
        budget = undefined;
        result = await transferAndCommit({ asset, resource, path, record, file, stat, executeApi,
          fetchImpl: runtime.fetchImpl ?? globalThis.fetch });
        if (options.wait) budget = processingDeadline(runtime);
      }
      if (needsUpload || pending.has(state) || success.has(state) || state === 'FAILED') {
        receipt = { remoteSucceeded: true, retryable: false, status: result.status, resourceId: id };
        try { await clearUploadRecord(record); }
        catch (error) { throw cleanupError(error, '清理本地上传指纹'); }
      }
    } catch (error) {
      lockedFailure = error;
      throw error;
    } finally {
      try { await release(); }
      catch (error) { if (!lockedFailure) throw cleanupError(error, '释放本地上传锁'); }
    }
    const current = uploadState(result);
    if (options.wait && !success.has(current)) {
      result = await waitForUpload(get, runtime, budget);
    }
    return publicResult(result);
  } catch (cause) {
    failure = cause;
    if (!id) throw cause;
    const check = `appstore-connect-cli ${resource.read.resource} ${resource.read.action} ${quote(id)}`;
    const resume = `appstore-connect-cli uploads send ${quote(selector)} ${quote(id)} ${quote(filePath)}`;
    let message = noUrls(cause.message);
    const recovery = { statusCommand: check };
    if (!receipt && !cause.newReservationRequired && !cause.remoteSucceeded) recovery.resumeCommand = resume;
    if (!options.machine) {
      message += `\n上传预留 ${id}\n查询状态：${check}`;
      if (recovery.resumeCommand) message += `\n继续待传文件：${resume}`;
    }
    throw withContext(cause, message, {
      resource: selector, reservationId: id, recovery,
    });
  } finally {
    budget?.close();
    try { await file.close(); }
    catch (error) { if (!failure) throw cleanupError(error, '关闭本地文件'); }
  }
}
