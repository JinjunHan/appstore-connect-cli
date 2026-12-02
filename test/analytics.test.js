import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { downloadSegment } from '../lib/analytics.js';
import { formatFailure } from '../lib/errors.js';

const report = gzipSync('date\tdownloads\n2026-01-02\t10\n');
const signedURL = 'https://reports.example.test/part.tsv.gz?signature=sensitive-example';
const attributes = {
  url: signedURL, sizeInBytes: report.length, checksum: createHash('md5').update(report).digest('hex'),
};

async function sandbox(t) {
  const dir = await mkdtemp(join(import.meta.dirname, '.asc-analytics-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { output: join(dir, 'part.tsv.gz'), dir };
}

function metadata(fields = attributes) {
  return async request => {
    assert.equal(request.method, 'GET');
    assert.equal(request.path, '/v1/analyticsReportSegments/part');
    assert.equal(request.query.get('fields[analyticsReportSegments]'), 'url,sizeInBytes,checksum');
    return { kind: 'json', data: { data: { attributes: fields } } };
  };
}

function storage(status = 200, chunks = [report.subarray(0, 5), report.subarray(5)]) {
  return (url, opts, done) => {
    assert.equal(url.href, signedURL);
    assert.deepEqual(opts.headers, { 'Accept-Encoding': 'identity' });
    const response = Readable.from(chunks);
    response.statusCode = status;
    response.headers = { 'content-encoding': 'gzip', 'content-type': 'application/gzip', 'retry-after': '60' };
    queueMicrotask(() => done(response));
    return new EventEmitter();
  };
}

test('dry-run requires neither credentials nor signed URLs and validates arguments', async t => {
  const { output, dir } = await sandbox(t);
  const fail = () => assert.fail('network in dry-run');
  const plan = await downloadSegment(['part'], { output, 'dry-run': true }, fail, fail);
  assert.equal(plan.kind, 'json');
  assert.equal(plan.data.path, '/v1/analyticsReportSegments/part');
  assert.deepEqual(await readdir(dir), []);
  await assert.rejects(downloadSegment(['part'], {}, fail, fail), error => {
    assert.match(error.message, /--output/);
    assert.equal(formatFailure(error).exitCode, 2);
    return true;
  });
  await assert.rejects(downloadSegment(['..'], { output, 'dry-run': true }, fail, fail), /ID/);
});

test('downloads original compressed bytes without API credentials and verifies size and MD5', async t => {
  const { output } = await sandbox(t);
  const result = await downloadSegment(['part'], { output }, metadata(), storage());
  assert.deepEqual(await readFile(output), report);
  assert.equal(result.kind, 'file');
  assert.equal(result.output, output);
  await downloadSegment(['part'], { output }, metadata({ url: signedURL }), storage());
  assert.deepEqual(await readFile(output), report);
});

test('failed transfers and integrity checks preserve an existing file and redact signed URLs', async t => {
  const { dir, output } = await sandbox(t);
  await writeFile(output, 'original file');
  async function* interrupted() { yield report.subarray(0, 2); throw new Error(signedURL); }
  const failures = [
    [metadata({ ...attributes, sizeInBytes: report.length + 10 }), storage(), /sizeInBytes/, 'FILE_ERROR', 5],
    [metadata({ ...attributes, checksum: '0'.repeat(32) }), storage(), /MD5/, 'FILE_ERROR', 5],
    [metadata({ ...attributes, url: signedURL.replace('https:', 'http:') }), storage(), /地址无效/, 'LOCAL_ERROR', 5],
    [metadata({ ...attributes, checksum: 'bad' }), storage(), /MD5/, 'LOCAL_ERROR', 5],
    [metadata({ ...attributes, sizeInBytes: -5 }), storage(), /大小无效/, 'LOCAL_ERROR', 5],
    [metadata(), storage(403), /403/, 'PERMISSION_DENIED', 3, 403],
    [metadata(), storage(503), /503/, 'APPLE_HTTP_ERROR', 4, 503],
    [metadata(), storage(200, interrupted()), /中断/, 'NETWORK_ERROR', 5],
    [metadata(), () => { throw new Error(signedURL); }, /连接/, 'NETWORK_ERROR', 5],
  ];
  for (const [api, get, reason, code, exit, status] of failures) {
    await assert.rejects(downloadSegment(['part'], { output }, api, get), err => {
      assert.match(err.message, reason);
      const failure = formatFailure(err);
      assert.equal(failure.exitCode, exit);
      assert.equal(failure.error.code, code);
      assert.doesNotMatch(failure.text, /sensitive-example|reports\.example/);
      if (status) {
        assert.equal(failure.error.status, status);
        assert.equal(failure.error.retryAfter, '60');
        assert.equal(failure.error.retryable, status === 503);
      }
      return true;
    });
    assert.equal(await readFile(output, 'utf8'), 'original file');
    assert.deepEqual(await readdir(dir), ['part.tsv.gz']);
  }
});
