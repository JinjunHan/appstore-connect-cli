import { randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { basename, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';

import { CliError, httpCode, localFailure, usageError, withContext } from './errors.js';

const origin = 'https://api.appstoreconnect.apple.com';

function apiUrl(path, base = origin) {
  let url;
  try { url = new URL(path, base); } catch { throw usageError('API 地址无效。'); }
  if (url.origin !== origin || url.username || url.password || !/^\/v\d+\//.test(url.pathname)) {
    throw usageError('API 请求仅支持 api.appstoreconnect.apple.com 上的版本化接口。');
  }
  url.hash = '';
  return url;
}

function mediaKind(contentType) {
  const type = contentType.split(';', 1)[0].trim().toLowerCase();
  if (type === 'application/json' || type.endsWith('+json')) return 'json';
  if (type.startsWith('text/')) return 'text';
  return 'binary';
}

function retryDelay(value) {
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(date - Date.now(), 0) : null;
}

export class ApiError extends CliError {
  constructor(response, document) {
    const status = response.status;
    const errors = Array.isArray(document?.errors) ? document.errors : [];
    const retryAfter = response.headers.get('retry-after');
    const rateLimit = response.headers.get('x-rate-limit');
    const lines = [`App Store Connect HTTP ${status} ${STATUS_CODES[status] || ''}`.trimEnd()];
    for (const error of errors) {
      if (!error || typeof error !== 'object') continue;
      const where = error.source?.pointer || error.source?.parameter;
      const reason = [error.code, error.title, error.detail].filter(Boolean).join(' — ');
      if (reason) lines.push(reason + (where ? ` (${where})` : ''));
    }
    if (status === 429) {
      if (rateLimit) lines.push(`X-Rate-Limit: ${rateLimit}`);
      if (retryAfter) lines.push(`Retry-After: ${retryAfter}`);
    }
    super(httpCode(status), lines.join('\n'));
    this.name = 'ApiError';
    this.status = status;
    this.errors = errors;
    this.rateLimit = rateLimit;
    this.retryAfter = retryAfter;
  }
}

async function request(url, options) {
  const { method, token, body, contentType, accept, fetchImpl, signal } = options;
  const headers = new Headers({ Accept: accept || '*/*' });
  if (body !== undefined) headers.set('Content-Type', contentType || 'application/json');
  let payload = body;
  if (body !== undefined && typeof body !== 'string' && !(body instanceof Uint8Array)
      && mediaKind(headers.get('content-type')) === 'json') {
    payload = JSON.stringify(body);
  }
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    headers.set('Authorization', `Bearer ${await token()}`);
    let response;
    signal?.throwIfAborted();
    try {
      response = await fetchImpl(url, { method, headers, body: payload, redirect: 'manual', signal });
    } catch (cause) {
      if (method !== 'GET') {
        throw new CliError('NETWORK_ERROR', `未收到 App Store Connect 的写入回执（${method} ${url.pathname}），请先查询远端状态。`, { retryable: false });
      }
      signal?.throwIfAborted();
      throw new CliError('NETWORK_ERROR', `无法连接 App Store Connect (${method} ${url.pathname})：${cause.cause?.code || cause.message}`);
    }
    if (response.ok) return response;
    if (response.status === 429 && method === 'GET' && attempt < 2) {
      const delay = retryDelay(response.headers.get('retry-after'));
      if (delay !== null && delay <= 10_000) {
        await response.body?.cancel();
        try { await wait(delay, undefined, { signal }); } catch (cause) {
          signal?.throwIfAborted();
          throw cause;
        }
        continue;
      }
    }
    let document;
    try { document = await readBody(response, 'json', signal); } catch {
      signal?.throwIfAborted(); // Ignore unstructured upstream error bodies.
    }
    throw new ApiError(response, document);
  }
}

export function validateOutputPath(output) {
  if (output === undefined) return;
  if (typeof output !== 'string' || !output.length || output.includes('\0')) {
    throw usageError('--output 需要有效的文件路径。');
  }
  const name = basename(output);
  if (output.endsWith('/') || output.endsWith(sep) || !name || name === '.' || name === '..') {
    throw new CliError('FILE_ERROR', '输出路径需要文件名。');
  }
}

async function withOutputFile(target, write) {
  const existing = await lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing && !existing.isFile()) throw new CliError('FILE_ERROR', `输出路径必须是普通文件：${target}`);
  // Preserve directory components verbatim so the kernel resolves '..' and symlinks for both names.
  const parentPrefix = target.slice(0, target.length - basename(target).length);
  const tmp = parentPrefix + `.asc-${randomUUID()}.tmp`;
  const file = await open(tmp, 'wx', 0o600);
  try {
    const result = await write(file);
    await file.close();
    await rename(tmp, target);
    return result;
  } catch (error) {
    throw localFailure(error);
  } finally {
    try { await file.close(); } finally {
      await unlink(tmp).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  }
}

async function writeStream(file, source, signal) {
  try { await pipeline(source, file.createWriteStream(), { signal }); } catch (cause) {
    signal?.throwIfAborted();
    throw cause;
  }
}

export async function saveFile(target, source, { signal } = {}) {
  validateOutputPath(target);
  await withOutputFile(target, file => writeStream(file, source, signal));
}

async function readBody(response, format, signal) {
  try {
    signal?.throwIfAborted();
    const input = signal && response.body
      ? new Response(response.body.pipeThrough(new TransformStream(), { signal }))
      : response;
    return await input[format]();
  } catch (cause) {
    signal?.throwIfAborted();
    if (format === 'json' && cause instanceof SyntaxError) throw new CliError('LOCAL_ERROR', 'App Store Connect 返回的 JSON 无法读取。');
    throw new CliError('NETWORK_ERROR', '读取 App Store Connect 响应时连接中断。');
  }
}

function checkCollection(document) {
  if (!Array.isArray(document?.data)) throw usageError('--all 仅适用于返回资源列表的 JSON 接口。');
}

function mergeIncluded(target, included, seen) {
  if (!Array.isArray(included)) return;
  target.included ??= [];
  for (const item of included) {
    const key = JSON.stringify([item.type, item.id]);
    if (seen.has(key)) continue;
    seen.add(key);
    target.included.push(item);
  }
}

async function collectPages(first, url, options) {
  let current = await readBody(first, 'json', options.signal);
  checkCollection(current);
  const combined = { ...current, data: [...current.data] };
  delete combined.included;
  const includedIds = new Set();
  const visited = new Set([url.href]);
  mergeIncluded(combined, current.included, includedIds);

  while (current.links?.next) {
    const next = apiUrl(current.links.next, url);
    if (visited.has(next.href)) throw new CliError('LOCAL_ERROR', 'App Store Connect 返回了重复的分页链接。');
    visited.add(next.href);
    const response = await request(next, options);
    current = await readBody(response, 'json', options.signal);
    checkCollection(current);
    for (const row of current.data) combined.data.push(row);
    mergeIncluded(combined, current.included, includedIds);
    url = next;
  }
  if (combined.links) delete combined.links.next;
  return { document: combined, pages: visited.size };
}

function describeResponse(response, accept) {
  const type = response.headers.get('content-type') || '';
  return {
    status: response.status,
    kind: response.body ? mediaKind(type || accept || 'application/json') : 'empty',
    data: null, pages: 1, contentType: type,
  };
}

async function readResult(response, result, signal) {
  if (result.kind === 'json' || result.kind === 'text') result.data = await readBody(response, result.kind, signal);
  if (result.kind === 'binary') result.data = Buffer.from(await readBody(response, 'arrayBuffer', signal));
  return result;
}

async function executeMutation(url, options, output) {
  let receipt;
  async function receive(file) {
    const response = await request(url, options);
    receipt = { remoteSucceeded: true, status: response.status, retryable: false };
    const result = describeResponse(response, options.accept);
    if (!file) return readResult(response, result, options.signal);
    if (result.kind === 'json') {
      const bytes = Buffer.from(await readBody(response, 'arrayBuffer', options.signal));
      let id;
      try { id = JSON.parse(new TextDecoder().decode(bytes))?.data?.id; } catch { /* Preserve the raw output. */ }
      if (typeof id === 'string') receipt.resourceId = id;
      await file.writeFile(bytes);
    } else if (response.body) {
      await writeStream(file, response.body, options.signal);
    }
    return { ...result, kind: 'file', output };
  }
  try {
    // Create the sibling temporary file before acquiring credentials or sending the mutation.
    return await (output ? withOutputFile(output, receive) : receive());
  } catch (cause) {
    if (!receipt) throw cause;
    const failure = output ? '未能保存响应文件' : '未能读取完整响应';
    throw withContext(cause, `App Store Connect 已返回 HTTP ${receipt.status}。${failure}，请查询已提交的资源。`, receipt);
  }
}

/** Execute a documented Apple endpoint. A token is acquired immediately before each request. */
export async function execute({
  method = 'GET', path, query, body, contentType, accept, all = false, output,
  token, fetchImpl = globalThis.fetch, signal,
}) {
  method = method.toUpperCase();
  validateOutputPath(output);
  if (all && method !== 'GET') throw usageError('--all 仅适用于 GET 列表接口。');
  if (method === 'GET' && body !== undefined) throw usageError('GET 请求不能包含请求体。');
  const url = apiUrl(path);
  for (const [key, value] of query || []) url.searchParams.append(key, value);
  const options = { method, body, contentType, accept, token, fetchImpl, signal };
  if (method !== 'GET') return executeMutation(url, options, output);
  const response = await request(url, options);
  const result = describeResponse(response, accept);
  if (all) {
    if (result.kind !== 'json') {
      await response.body?.cancel();
      throw usageError('--all 仅适用于返回资源列表的 JSON 接口。');
    }
    const { document, pages } = await collectPages(response, url, options);
    result.data = document;
    result.pages = pages;
  }

  if (output) {
    const source = all ? [JSON.stringify(result.data, null, 2) + '\n'] : response.body || [];
    try {
      await saveFile(output, source, { signal });
    } finally {
      if (response.body && !response.body.locked) await response.body.cancel().catch(() => {});
    }
    return { ...result, kind: 'file', data: null, output };
  }
  return all ? result : readResult(response, result, signal);
}
