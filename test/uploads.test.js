import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { runUpload } from '../lib/uploads.js';
import { bodySchema, operations } from '../lib/catalog.js';

const bytes = Buffer.from('abcdef');
const type = 'appAssetLibraryImages';
const response = (type, attributes = {}, id = 'r1') => ({
  status: 200, kind: 'json', data: { data: { type, id, attributes } },
});
const part = (offset, length) => ({
  offset, length, url: `https://storage.example/path-${offset}?Signature=secret`, method: 'PUT',
  requestHeaders: [{ name: 'Content-Type', value: 'image/png' }],
});
const awaiting = (parts = [part(0, 6)]) => ({
  state: 'AWAITING_UPLOAD', fileSize: bytes.length, fileName: 'sample.png', uploadOperations: parts,
});
async function sample(t) {
  const dir = await mkdtemp(join(import.meta.dirname, '.upload-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'sample.png');
  await writeFile(path, bytes);
  return path;
}

test('library upload reserves under the selected app, streams exact parts, commits and polls', async t => {
  const path = await sample(t);
  for (const [command, resource] of [['upload-image', type], ['upload-video', 'appAssetLibraryVideos']]) {
    const calls = [], storage = [];
    const executeApi = async ({ method, path, body }) => {
      calls.push([method, path]);
      if (path === '/v1/apps/A/assetLibrary') return response('appAssetLibraries', {}, 'L');
      if (method === 'POST') {
        assert.deepEqual(body.data.attributes, {
          category: 'APP_SCREENSHOTS_AND_PREVIEWS', fileName: 'sample.png', fileSize: 6, referenceName: '题图',
        });
        assert.deepEqual(body.data.relationships.assetLibrary.data, { type: 'appAssetLibraries', id: 'L' });
        return response(resource, awaiting([part(3, 3), part(0, 3)]));
      }
      if (method === 'PATCH') {
        assert.deepEqual(body.data, { id: 'r1', type: resource, attributes: { uploaded: true } });
        return response(resource, { state: 'UPLOAD_COMPLETE' });
      }
      return response(resource, { state: 'PREPARE_FOR_SUBMISSION' });
    };
    const result = await runUpload(command, ['A', path], { wait: true, name: '题图' }, executeApi, {
      async fetchImpl(url, init) {
        assert.equal(init.headers.has('Authorization'), false);
        assert.equal(init.headers.get('Content-Type'), 'image/png');
        assert.equal(init.headers.get('Content-Length'), '3');
        assert.equal(init.duplex, 'half');
        assert.equal(init.redirect, 'manual');
        assert.equal(init.method, 'PUT');
        storage.push([new URL(url).pathname, (await buffer(init.body)).toString()]);
        return new Response(null, { status: 204 });
      },
      sleep: async () => {}, log: () => {},
    });
    assert.deepEqual(calls, [['GET', '/v1/apps/A/assetLibrary'], ['POST', '/v1/' + resource],
      ['PATCH', '/v1/' + resource + '/r1'], ['GET', '/v1/' + resource + '/r1']]);
    assert.deepEqual(storage, [['/path-0', 'abc'], ['/path-3', 'def']]);
    assert.equal(result.data.data.attributes.state, 'PREPARE_FOR_SUBMISSION');
  }
});

test('all versioned reservation types resolve and choose checksum fields from the official schema', async t => {
  const path = await sample(t);
  const eligible = operations.filter(op => op.method === 'PATCH'
    && bodySchema(op)?.properties.data.properties?.attributes?.properties.uploaded);
  assert.ok(eligible.length >= 27);
  for (const op of eligible) {
    const expected = bodySchema(op).properties.data.properties;
    const selector = op.resource + '@' + op.path.split('/')[1];
    const executeApi = async ({ method, path, body, query }) => {
      assert.equal(path, op.path.replace('{id}', 'r1'));
      const resource = expected.type.enum[0];
      if (method === 'GET') {
        assert.ok(query.get(`fields[${resource}]`).includes('uploadOperations'));
        return response(resource, awaiting());
      }
      assert.equal(method, 'PATCH');
      const fields = expected.attributes.properties;
      const attributes = { uploaded: true };
      if (fields.sourceFileChecksums) {
        attributes.sourceFileChecksums = { file: { algorithm: 'SHA_256', hash: createHash('sha256').update(bytes).digest('hex') } };
      } else if (fields.sourceFileChecksum) attributes.sourceFileChecksum = createHash('md5').update(bytes).digest('hex');
      assert.deepEqual(body.data, { id: 'r1', type: resource, attributes });
      return response(resource, { assetDeliveryState: { state: 'COMPLETE' } });
    };
    await runUpload('send', [selector, 'r1', path], {}, executeApi, {
      async fetchImpl(_, init) { assert.deepEqual(await buffer(init.body), bytes); return new Response(); },
    });
  }
});

test('resume observes an already committed or complete reservation without replaying writes', async t => {
  const path = await sample(t);
  let reads = 0;
  const result = await runUpload('send', ['app-screenshots', 'r1', path], { wait: true }, async ({ method }) => {
    assert.equal(method, 'GET');
    return response('appScreenshots', { assetDeliveryState: { state: ++reads === 1 ? 'UPLOAD_COMPLETE' : 'COMPLETE' } });
  }, { fetchImpl: assert.fail, sleep: async () => {} });
  assert.equal(reads, 2);
  assert.equal(result.data.data.attributes.assetDeliveryState.state, 'COMPLETE');
});

test('resume uploads outstanding ranges and skips completed parts with entity tags', async t => {
  const path = await sample(t);
  const resource = 'buildUploadFiles';
  const attributes = awaiting([{ offset: 0, length: 3, entityTag: 'uploaded' }, part(3, 3)]);
  let transfers = 0;
  await runUpload('send', ['build-upload-files', 'r1', path], {}, async ({ method }) => {
    return response(resource, method === 'GET' ? attributes : { assetDeliveryState: { state: 'UPLOAD_COMPLETE' } });
  }, {
    async fetchImpl(_, init) { transfers++; assert.equal((await buffer(init.body)).toString(), 'def'); return new Response(); },
  });
  assert.equal(transfers, 1);
});

test('invalid offsets, lengths, overlapping parts and gaps in a new reservation never reach storage', async t => {
  const path = await sample(t);
  for (const ops of [
    [part(0, 7)], [part(-1, 2)], [part(0, 2), part(1, 5)], [part(0, 5)],
    [part(2, 4)], [part(0, 0)], [{ ...part(0, 6), url: 'http://storage.example' }],
  ]) {
    const api = async ({ method }) => method === 'GET'
      ? response('appAssetLibraries', {}, 'L') : response(type, awaiting(ops));
    await assert.rejects(runUpload('upload-image', ['A', path], {}, api, { fetchImpl: assert.fail, log: () => {} }), error => {
      assert.match(error.message, /分片/);
      assert.match(error.message, /预留 r1/);
      assert.match(error.message, /uploads send app-asset-library-images r1/);
      return true;
    });
  }
});

test('failed storage and failed or timed-out processing expose status commands without signed URLs', async t => {
  const path = await sample(t);
  for (const [caseName, re] of [['storage', /HTTP 403/], ['processing', /wrong size/], ['timeout', /超时/]]) {
    const api = async ({ method }) => {
      assert.equal(method, 'GET');
      if (caseName === 'storage') return response(type, awaiting());
      if (caseName === 'timeout') return response(type, { state: 'UPLOAD_COMPLETE' });
      return response(type, { state: 'FAILED', stateDetails: [{ description: 'wrong size https://storage.example/?Signature=secret' }] });
    };
    await assert.rejects(runUpload('send', ['app-asset-library-images', 'r1', path], { wait: true }, api, {
      fetchImpl: async () => new Response('secret', { status: 403 }), timeoutMs: 0,
    }), error => {
      assert.match(error.message, re);
      assert.match(error.message, /app-asset-library-images get r1/);
      assert.doesNotMatch(error.message, /Signature|secret/);
      return true;
    });
  }
});

test('dry-run validates local input and request bodies without credentials or network', async t => {
  const path = await sample(t);
  for (const category of ['CREATIVE_ASSETS', 'APP_SCREENSHOTS_AND_PREVIEWS']) {
    const result = await runUpload('upload-image', ['A', path], { category, dryRun: true }, assert.fail);
    assert.equal(result.data.dryRun, true);
    assert.equal(result.data.steps[1].body.data.attributes.category, category);
  }
  const plan = await runUpload('send', ['in-app-purchase-images@v1', 'r1', path], { dryRun: true }, assert.fail);
  assert.equal(plan.data.steps[0].path, '/v1/inAppPurchaseImages/r1');
  await assert.rejects(runUpload('upload-video', ['A', path], { category: 'TEXT', dryRun: true }, assert.fail), /category/);
  await assert.rejects(runUpload('send', ['apps', 'r1', path], { dryRun: true }, assert.fail), /不支持/);
});
