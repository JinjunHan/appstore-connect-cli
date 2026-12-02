import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { ApiError, execute } from '../lib/client.js';

const base = { path: '/v1/apps', token: async () => 'test-token' };
const json = data => Response.json(data);
const dirFor = async t => {
  const directory = await mkdtemp(join(import.meta.dirname, '.client-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

test('request preserves query and body, configures the authorization header, returns JSON', async () => {
  const payload = { data: { type: 'apps' } };
  const response = await execute({
    ...base, method: 'patch', body: payload, accept: 'application/json',
    query: new URLSearchParams({ 'filter[name]': 'Hello & World' }),
    fetchImpl: async (url, init) => {
      assert.equal(url.origin, 'https://api.appstoreconnect.apple.com');
      assert.equal(url.searchParams.get('filter[name]'), 'Hello & World');
      assert.equal(init.headers.get('Authorization'), 'Bearer test-token');
      assert.equal(init.headers.get('Content-Type'), 'application/json');
      assert.equal(init.headers.get('Accept'), 'application/json');
      assert.equal(init.redirect, 'manual');
      assert.equal(init.method, 'PATCH');
      assert.deepEqual(JSON.parse(init.body), payload);
      return json(payload);
    },
  });
  assert.deepEqual(response.data, payload);
  assert.equal(response.kind, 'json');
});

test('all merges paginated resources, deduplicates included and consumes next', async () => {
  const related = { type: 'builds', id: 'a' };
  const next = 'https://api.appstoreconnect.apple.com/v1/apps?cursor=next';
  const seen = [];
  const result = await execute({
    ...base, all: true, query: new URLSearchParams({ limit: '1' }),
    fetchImpl: async url => {
      seen.push(url.href);
      return url.href === next
        ? json({ data: [{ id: '2' }], included: [related, { type: 'builds', id: 'b' }], links: {} })
        : json({ data: [{ id: '1' }], included: [related], links: { next }, meta: { paging: { total: 2 } } });
    },
  });
  assert.equal(result.pages, 2);
  assert.deepEqual(seen, ['https://api.appstoreconnect.apple.com/v1/apps?limit=1', next]);
  assert.deepEqual(result.data.data.map(item => item.id), ['1', '2']);
  assert.deepEqual(result.data.included.map(item => item.id), ['a', 'b']);
  assert.equal(result.data.links.next, undefined);
  assert.equal(result.data.meta.paging.total, 2);
});

test('all refuses cyclic links, non-list responses, foreign links and mutating requests', async () => {
  let count = 0;
  for (const [value, pattern] of [
    [{ data: [], links: { next: '/v1/apps' } }, /重复/],
    [{ data: {}, links: {} }, /列表/],
    [{ data: [], links: { next: 'https://example.com/v1/apps' } }, /版本化接口/],
  ]) {
    await assert.rejects(execute({
      ...base, all: true, fetchImpl: async () => { count++; return json(value); },
    }), pattern);
  }
  assert.equal(count, 3);
  await assert.rejects(execute({ ...base, all: true, method: 'POST', fetchImpl: assert.fail }), /GET/);
  await assert.rejects(execute({ ...base, all: true, fetchImpl: async () => new Response('id,name') }), /列表/);
});

test('only validated Apple API URLs receive credentials, redirects are not followed', async () => {
  for (const path of ['http://api.appstoreconnect.apple.com/v1/apps',
    '//example.org/v1/apps', 'https://key@api.appstoreconnect.apple.com/v1/apps', '/v1/../apps']) {
    await assert.rejects(execute({ path, token: assert.fail, fetchImpl: assert.fail }), /版本化接口/);
  }
  const response = new Response(null, { status: 307, headers: { Location: 'https://example.org' } });
  await assert.rejects(execute({ ...base, fetchImpl: async () => response }), { status: 307 });
});

test('Apple JSON subtypes, CSV and empty responses retain their output types', async () => {
  const cases = [
    ['application/vnd.apple.xcode-metrics+json', '{"metric":"launch"}', 'json', { metric: 'launch' }],
    ['text/csv; charset=utf-8', 'Code,Status\r\n', 'text', 'Code,Status\r\n'],
    ['', null, 'empty', null],
  ];
  for (const [contentType, source, kind, data] of cases) {
    const result = await execute({
      ...base,
      fetchImpl: async () => new Response(source, {
        status: source === null ? 204 : 200, headers: { 'Content-Type': contentType },
      }),
    });
    assert.equal(result.kind, kind);
    assert.deepEqual(result.data, data);
  }
});

test('downloads preserve binary gzip and write complete 0600 files atomically', async t => {
  const directory = await dirFor(t);
  const output = join(directory, 'report.gz');
  const compressed = gzipSync('Company\tSales\nExample\t35\n');
  const options = {
    ...base, path: '/v1/salesReports', accept: 'application/a-gzip',
    fetchImpl: async () => new Response(compressed, { headers: { 'Content-Type': 'application/a-gzip' } }),
  };
  const download = await execute(options);
  assert.equal(download.kind, 'binary');
  assert.deepEqual(download.data, compressed);
  const saved = await execute({ ...options, output });
  assert.equal(saved.kind, 'file');
  assert.equal(saved.output, output);
  assert.deepEqual(await readFile(output), compressed);
  assert.equal((await stat(output)).mode & 0o777, 0o600);

  const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([0])); c.error(new Error('Interrupted')); } });
  await assert.rejects(execute({ ...options, output, fetchImpl: async () => new Response(stream) }), /Interrupted/);
  assert.deepEqual(await readFile(output), compressed);
  assert.deepEqual(await readdir(directory), ['report.gz']);
});

test('all saves merged JSON and refuses non-regular destinations', async t => {
  const directory = await dirFor(t);
  const output = join(directory, 'apps.json');
  const link = join(directory, 'symlink');
  const options = { ...base, all: true, fetchImpl: async () => json({ data: [] }) };
  await writeFile(output, 'old content');
  await symlink(output, link);
  await assert.rejects(execute({ ...options, output: link }), /普通文件/);
  assert.equal(await readFile(output, 'utf8'), 'old content');
  await execute({ ...options, output });
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), { data: [] });
});

test('surfaces Apple error detail, source and rate limit; retries only short explicit GET waits', async () => {
  const errorDocument = { errors: [{
    code: 'RATE_LIMIT_EXCEEDED', title: 'Rate limited', detail: 'Wait for next window', source: { parameter: 'filter' },
  }] };
  function throttled(delay) {
    return Response.json(errorDocument, { status: 429, headers: { 'Retry-After': delay, 'X-Rate-Limit': 'user-hour-rem:0;' } });
  }
  for (const [method, delay] of [['POST', '1'], ['GET', '100']]) {
    let count = 0;
    await assert.rejects(execute({
      ...base, method, fetchImpl: async () => { count++; return throttled(delay); },
    }), error => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 429);
      assert.deepEqual(error.errors, errorDocument.errors);
      assert.equal(error.rateLimit, 'user-hour-rem:0;');
      assert.match(error.message, /RATE_LIMIT_EXCEEDED/);
      assert.match(error.message, /Wait for next window \(filter\)/);
      return true;
    });
    assert.equal(count, 1);
  }
  let attempts = 0;
  const success = await execute({
    ...base, fetchImpl: async () => ++attempts === 1 ? throttled('0') : json({ data: [] }),
  });
  assert.equal(attempts, 2);
  assert.equal(success.status, 200);
});

test('network failures and invalid successful JSON report context', async () => {
  await assert.rejects(execute({
    ...base, fetchImpl: async () => { throw new Error('test offline'); },
  }), /GET \/v1\/apps.*offline/);
  await assert.rejects(execute({
    ...base, fetchImpl: async () => new Response('bad', { headers: { 'Content-Type': 'application/json' } }),
  }), /JSON 无法读取/);
});
