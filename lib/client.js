import { randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';

import { CliError, httpCode, localFailure, usageError } from './errors.js';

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
  const { method, token, body, contentType, accept, fetchImpl } = options;
  const headers = new Headers({ Accept: accept || '*/*' });
  if (body !== undefined) headers.set('Content-Type', contentType || 'application/json');
  let payload = body;
  if (body !== undefined && typeof body !== 'string' && !(body instanceof Uint8Array)
      && mediaKind(headers.get('content-type')) === 'json') {
    payload = JSON.stringify(body);
  }
  for (let attempt = 0; ; attempt++) {
    headers.set('Authorization', `Bearer ${await token()}`);
    let response;
    try {
      response = await fetchImpl(url, { method, headers, body: payload, redirect: 'manual' });
    } catch (cause) {
      throw new CliError('NETWORK_ERROR', `无法连接 App Store Connect (${method} ${url.pathname})：${cause.cause?.code || cause.message}`);
    }
    if (response.ok) return response;
    if (response.status === 429 && method === 'GET' && attempt < 2) {
      const delay = retryDelay(response.headers.get('retry-after'));
      if (delay !== null && delay <= 10_000) {
        await response.body?.cancel();
        await wait(delay);
        continue;
      }
    }
    let document;
    try { document = await response.json(); } catch { /* Unstructured upstream bodies may contain credentials. */ }
    throw new ApiError(response, document);
  }
}

export async function saveFile(target, source) {
  const existing = await lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing && !existing.isFile()) throw new CliError('FILE_ERROR', `输出路径必须是普通文件：${target}`);
  const tmp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
  const file = await open(tmp, 'wx', 0o600);
  try {
    await pipeline(source, file.createWriteStream());
    await rename(tmp, target);
  } catch (error) {
    throw localFailure(error);
  } finally {
    await file.close();
    await unlink(tmp).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

async function readJson(response) {
  try {
    return await response.json();
  } catch (cause) {
    if (cause instanceof SyntaxError) throw new CliError('LOCAL_ERROR', 'App Store Connect 返回的 JSON 无法读取。');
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
  let current = await readJson(first);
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
    current = await readJson(response);
    checkCollection(current);
    for (const row of current.data) combined.data.push(row);
    mergeIncluded(combined, current.included, includedIds);
    url = next;
  }
  if (combined.links) delete combined.links.next;
  return { document: combined, pages: visited.size };
}

/** Execute a documented Apple endpoint. A token is acquired immediately before each request. */
export async function execute({
  method = 'GET', path, query, body, contentType, accept, all = false, output,
  token, fetchImpl = globalThis.fetch,
}) {
  method = method.toUpperCase();
  if (all && method !== 'GET') throw usageError('--all 仅适用于 GET 列表接口。');
  if (method === 'GET' && body !== undefined) throw usageError('GET 请求不能包含请求体。');
  const url = apiUrl(path);
  for (const [key, value] of query || []) url.searchParams.append(key, value);
  const options = { method, body, contentType, accept, token, fetchImpl };
  const response = await request(url, options);
  const type = response.headers.get('content-type') || '';
  const result = {
    status: response.status,
    kind: response.body ? mediaKind(type || accept || 'application/json') : 'empty',
    data: null, pages: 1, contentType: type,
  };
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
      await saveFile(output, source);
    } finally {
      if (response.body && !response.body.locked) await response.body.cancel().catch(() => {});
    }
    return { ...result, kind: 'file', data: null, output };
  }
  if (all || result.kind === 'empty') return result;
  if (result.kind === 'json') result.data = await readJson(response);
  if (result.kind === 'text' || result.kind === 'binary') {
    try {
      result.data = result.kind === 'text' ? await response.text() : Buffer.from(await response.arrayBuffer());
    } catch {
      throw new CliError('NETWORK_ERROR', '读取 App Store Connect 响应时连接中断。');
    }
  }
  return result;
}
