import { createHash } from 'node:crypto';
import { get } from 'node:https';
import { findOperation } from './catalog.js';
import { saveFile, validateOutputPath } from './client.js';
import { CliError, httpCode, usageError } from './errors.js';
import { interpolatePath } from './request.js';

function readDownloadURL(raw) {
  let url;
  try { url = new URL(raw); } catch { /* Use a message that omits the signature. */ }
  if (url?.protocol !== 'https:' || url.username || url.password) {
    throw new CliError('LOCAL_ERROR', '苹果返回的报表下载地址无效。');
  }
  return url;
}

function openDownload(url, httpGet) {
  // Read the signed object's original bytes even when it has Content-Encoding: gzip.
  return new Promise((resolve, reject) => {
    const req = httpGet(url, { headers: { 'Accept-Encoding': 'identity' }, timeout: 120_000 }, resolve);
    req.once('timeout', () => req.destroy());
    req.once('error', reject);
  }).catch(() => {
    throw new CliError('NETWORK_ERROR', '无法连接报表下载服务器，请重新运行下载命令。');
  });
}

async function* verifiedBytes(response, expectedSize, expectedChecksum) {
  const md5 = expectedChecksum == null ? null : createHash('md5');
  let size = 0;
  try {
    for await (const chunk of response) {
      size += chunk.length;
      md5?.update(chunk);
      yield chunk;
    }
  } catch {
    throw new CliError('NETWORK_ERROR', '报表传输中断，请重新运行下载命令。');
  }
  if (expectedSize != null && size !== expectedSize) throw new CliError('FILE_ERROR', '报表字节数与苹果提供的 sizeInBytes 不一致。');
  if (md5 && md5.digest('hex') !== expectedChecksum.toLowerCase()) throw new CliError('FILE_ERROR', '报表 MD5 与苹果提供的 checksum 不一致。');
}

export async function downloadSegment(args, opts, executeApi, httpGet = get) {
  if (args.length !== 1 || !opts.output) throw usageError('用法：appstore-connect-cli analytics download <segment-id> --output <文件>');
  validateOutputPath(opts.output);
  const op = findOperation('analytics-report-segments', 'get');
  const path = interpolatePath(op, args);
  const query = new URLSearchParams({ 'fields[analyticsReportSegments]': 'url,sizeInBytes,checksum' });
  if (opts['dry-run']) {
    return { kind: 'json', data: {
      dryRun: true, method: 'GET', path, query: Object.fromEntries(query), output: opts.output,
      download: '使用返回的 HTTPS 签名地址下载分片，并按可用的 sizeInBytes 和 MD5 校验文件。',
    } };
  }
  const metadata = await executeApi({ method: 'GET', path, query, accept: 'application/json' });
  const { url, sizeInBytes, checksum } = metadata.data?.data?.attributes ?? {};
  if (sizeInBytes != null && (!Number.isSafeInteger(sizeInBytes) || sizeInBytes < 0)) {
    throw new CliError('LOCAL_ERROR', '苹果返回的报表大小无效。');
  }
  if (checksum != null && (typeof checksum !== 'string' || !/^[0-9a-f]{32}$/i.test(checksum))) {
    throw new CliError('LOCAL_ERROR', '苹果返回的报表 MD5 校验和无效。');
  }
  const downloadURL = readDownloadURL(url);
  let contentType;
  async function* download() {
    const response = await openDownload(downloadURL, httpGet);
    try {
      if (response.statusCode !== 200) {
        const status = response.statusCode;
        throw new CliError(httpCode(status), `下载报表分片失败（HTTP ${status}），请重新运行命令获取新的下载地址。`, {
          status, retryAfter: response.headers['retry-after'], rateLimit: response.headers['x-rate-limit'],
        });
      }
      contentType = response.headers['content-type'] || 'application/octet-stream';
      yield* verifiedBytes(response, sizeInBytes, checksum);
    } finally {
      response.destroy();
    }
  }
  await saveFile(opts.output, download());
  return { kind: 'file', output: opts.output, data: null, pages: 1, status: 200, contentType };
}
