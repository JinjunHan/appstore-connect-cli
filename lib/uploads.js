import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { bodySchema, findOperation, operations } from './catalog.js';
import { interpolatePath } from './request.js';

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

function verifyParts(operations, fileSize, isNew) {
  if (!Array.isArray(operations)) throw new CliError('LOCAL_ERROR', '预留中缺少 uploadOperations。');
  const sorted = [...operations].sort((a, b) => a.offset - b.offset);
  let end = 0;
  for (const part of sorted) {
    const { offset, length } = part;
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < end
        || length <= 0 || offset > fileSize - length || (isNew && offset !== end)) {
      throw new CliError('LOCAL_ERROR', '上传分片超出文件范围、相互重叠或未覆盖新预留的文件。');
    }
    end = offset + length;
    if (part.entityTag) continue;
    let url;
    try { url = new URL(part.url); } catch { throw new CliError('LOCAL_ERROR', '上传分片缺少有效 URL。'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw new CliError('LOCAL_ERROR', '分片上传需要 HTTPS 地址。');
    if (!['PUT', 'POST'].includes(part.method)) throw new CliError('LOCAL_ERROR', '苹果返回了不支持的分片上传方法。');
  }
  if (isNew && end !== fileSize) throw new CliError('LOCAL_ERROR', '新预留的上传分片未覆盖整个文件。');
  return sorted;
}

async function* fileRange(file, offset, length) {
  // Use positional reads on one open file, including when producing checksums.
  while (length > 0) {
    const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, length));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) throw new CliError('FILE_ERROR', '上传期间文件长度发生变化。');
    yield buffer.subarray(0, bytesRead);
    offset += bytesRead;
    length -= bytesRead;
  }
}

async function sendPart(part, file, fetchImpl) {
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
      method: part.method, headers, body: fileRange(file, part.offset, part.length),
      redirect: 'manual', duplex: 'half',
    });
  } catch {
    throw new CliError('NETWORK_ERROR', `分片传输中断（文件偏移 ${part.offset}）。`);
  }
  await response.body?.cancel();
  if (!response.ok) throw new CliError(httpCode(response.status), `分片上传失败，HTTP ${response.status}（文件偏移 ${part.offset}）。`,
    { status: response.status, retryAfter: response.headers.get('retry-after') });
}

async function commitAttributes(fields, file, size) {
  const attributes = { uploaded: true };
  if (!fields.sourceFileChecksum && !fields.sourceFileChecksums) return attributes;
  const hash = createHash(fields.sourceFileChecksums ? 'sha256' : 'md5');
  for await (const bytes of fileRange(file, 0, size)) hash.update(bytes);
  const digest = hash.digest('hex');
  if (fields.sourceFileChecksums) attributes.sourceFileChecksums = { file: { algorithm: 'SHA_256', hash: digest } };
  else attributes.sourceFileChecksum = digest;
  return attributes;
}

function uploadState(result) {
  const attributes = result.data?.data?.attributes || {};
  const state = attributes.assetDeliveryState?.state || attributes.state;
  if (state === 'FAILED') {
    const problems = attributes.assetDeliveryState?.errors || attributes.stateDetails;
    const detail = problems ? ' ' + noUrls(JSON.stringify(problems)) : '';
    throw new CliError('LOCAL_ERROR', `苹果处理文件失败（FAILED）。请检查原因后重新预留。${detail}`);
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
  const get = () => executeApi({ method: 'GET', path: pathFor(), query: resource.query });
  const file = await open(filePath, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size <= 0) throw new CliError('FILE_ERROR', '上传文件必须是非空普通文件。');
    const reserve = send ? null : createRequest(selector, basename(filePath), stat.size, options);
    const libraryRequest = send ? null : { method: 'GET', path: interpolatePath(findOperation('apps', 'get-asset-library'), [args[0]]) };
    if (options.dryRun || options['dry-run']) {
      const steps = send ? [{ method: 'GET', path: pathFor() }] : [libraryRequest, reserve('<assetLibrary.id>')];
      steps.push({ transfer: '按 uploadOperations 指定的 URL、请求头及字节范围传送文件', file: filePath, bytes: stat.size },
        { method: 'PATCH', path: send ? pathFor() : resource.update.path, attributes: ['uploaded', ...(resource.fields.sourceFileChecksums
          ? ['sourceFileChecksums'] : resource.fields.sourceFileChecksum ? ['sourceFileChecksum'] : [])] });
      if (options.wait) steps.push({ method: 'GET', until: '处理完成或失败' });
      return { kind: 'json', data: { dryRun: true, steps } };
    }
    let result;
    if (send) {
      result = await get();
    } else {
      const library = (await executeApi(libraryRequest)).data?.data;
      if (!library?.id || library.type !== 'appAssetLibraries') throw new CliError('LOCAL_ERROR', '苹果未返回该 App 的素材库 ID。');
      result = await executeApi(reserve(library.id));
      id = result.data?.data?.id;
      if (!id) throw new CliError('LOCAL_ERROR', '苹果未返回上传预留 ID。');
      if (!options.machine) (runtime.log ?? console.error)(`上传预留 ${id} · 恢复命令：appstore-connect-cli uploads send ${quote(selector)} ${quote(id)} ${quote(filePath)}`);
    }
    const asset = result.data?.data;
    if (asset?.id !== id || asset.type !== resource.type) throw new CliError('LOCAL_ERROR', '苹果返回的资源类型或预留 ID 不匹配。');
    let state = uploadState(result);
    if (!state || state === 'AWAITING_UPLOAD') {
      const attributes = asset.attributes || {};
      if (attributes.fileSize !== stat.size) throw new CliError('FILE_ERROR', '本地文件大小与预留的 fileSize 不符。');
      for (const part of verifyParts(attributes.uploadOperations, stat.size, !send)) {
        if (!part.entityTag) await sendPart(part, file, runtime.fetchImpl ?? globalThis.fetch);
      }
      const attributesToCommit = await commitAttributes(resource.fields, file, stat.size);
      const endStat = await file.stat();
      if (endStat.mtimeMs !== stat.mtimeMs || endStat.size !== stat.size) throw new CliError('FILE_ERROR', '上传期间文件被修改，请使用同一份文件重试。');
      result = await executeApi({ method: 'PATCH', path: pathFor(), body: {
        data: { type: resource.type, id, attributes: attributesToCommit },
      } });
      state = uploadState(result);
    }
    if (options.wait && !success.has(state)) {
      const now = runtime.now ?? Date.now;
      const deadline = now() + (runtime.timeoutMs ?? 600_000);
      do {
        if (now() >= deadline) throw new CliError('LOCAL_ERROR', '等待苹果处理超时。');
        await (runtime.sleep ?? sleep)(Math.min(3000, deadline - now()));
        result = await get();
        state = uploadState(result);
      } while (!success.has(state));
    }
    return publicResult(result);
  } catch (cause) {
    if (!id) throw cause;
    const check = `appstore-connect-cli ${resource.read.resource} ${resource.read.action} ${quote(id)}`;
    const resume = `appstore-connect-cli uploads send ${quote(selector)} ${quote(id)} ${quote(filePath)}`;
    let message = noUrls(cause.message);
    if (!options.machine) message += `\n上传预留 ${id}\n查询状态：${check}\n继续待传文件：${resume}`;
    throw withContext(cause, message, {
      resource: selector, reservationId: id, recovery: { statusCommand: check, resumeCommand: resume },
    });
  } finally {
    await file.close();
  }
}
