import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { runUpload as dispatchUpload } from '../lib/uploads.js';
import { bodySchema, operations } from '../lib/catalog.js';
import { execute } from '../lib/client.js';
import { formatFailure } from '../lib/errors.js';
import { acquireUploadLock } from '../lib/upload-lock.js';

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
function runUpload(command, args, options, executeApi, runtime) {
  const stateDir = join(dirname(args.at(-1)), 'upload-records');
  return dispatchUpload(command, args, options, executeApi, { stateDir, ...runtime });
}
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
    let submitted = false;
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
        submitted = true;
        assert.deepEqual(body.data, { id: 'r1', type: resource, attributes: { uploaded: true } });
        return response(resource, { state: 'UPLOAD_COMPLETE' });
      }
      return response(resource, submitted ? { state: 'PREPARE_FOR_SUBMISSION' } : awaiting([part(3, 3), part(0, 3)]));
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
      ['GET', '/v1/' + resource + '/r1'], ['PATCH', '/v1/' + resource + '/r1'], ['GET', '/v1/' + resource + '/r1']]);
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

test('resume verifies the original bytes before transferring or committing an interrupted reservation', async t => {
  const path = await sample(t);
  const dir = join(dirname(path), 'upload-records');
  const create = async ({ path }) => path.endsWith('/assetLibrary')
    ? response('appAssetLibraries', {}, 'L') : response(type, awaiting([part(0, 3), part(3, 3)]));
  await assert.rejects(runUpload('upload-image', ['A', path], { machine: true }, create, {
    fetchImpl: async url => new Response(null, { status: new URL(url).pathname === '/path-0' ? 200 : 503 }),
  }), /503/);
  const [record] = await readdir(dir);
  assert.equal((await readFile(join(dir, record), 'utf8')).trim(), createHash('sha256').update(bytes).digest('hex'));
  assert.equal((await stat(join(dir, record))).mode & 0o077, 0);
  assert.equal((await stat(dir)).mode & 0o077, 0);
  const args = ['app-asset-library-images@v1', 'r1', path];
  await writeFile(path, 'ghijkl'); // The same size and path as the original.
  for (const parts of [[part(3, 3)], [{ offset: 0, length: 3, entityTag: 'uploaded' }, part(3, 3)], []]) {
    await assert.rejects(runUpload('send', args, { machine: true }, async ({ method }) => {
      assert.equal(method, 'GET');
      return response(type, awaiting(parts));
    }, { fetchImpl: assert.fail }), error => {
      assert.equal(error.code, 'FILE_ERROR');
      assert.equal(error.reservationId, 'r1');
      assert.match(error.message, /SHA-256/);
      assert.ok(error.recovery.resumeCommand);
      return true;
    });
  }
  const copy = join(dirname(path), 'original.png');
  await writeFile(copy, bytes);
  let transfers = 0;
  await runUpload('send', [...args.slice(0, 2), copy], {}, async ({ method }) => {
    const attrs = awaiting([{ offset: 0, length: 3, entityTag: 'uploaded' }, part(3, 3)]);
    return response(type, method === 'GET' ? attrs : { state: 'UPLOAD_COMPLETE' });
  }, { async fetchImpl(_, init) {
    transfers++;
    assert.equal((await buffer(init.body)).toString(), 'def');
    return new Response();
  } });
  assert.equal(transfers, 1);
  assert.deepEqual(await readdir(dir), []);
});

test('external reservations without a local digest require a fresh reservation if any bytes are already uploaded', async t => {
  const path = await sample(t);
  for (const parts of [[part(0, 2), part(3, 3)], [part(0, 4)], [part(3, 3)],
    [{ offset: 0, length: 3, entityTag: 'uploaded' }, part(3, 3)], []]) {
    await assert.rejects(runUpload('send', ['build-upload-files', 'r1', path], { machine: true }, async ({ method }) => {
      assert.equal(method, 'GET');
      return response('buildUploadFiles', awaiting(parts));
    }, { fetchImpl: assert.fail }), error => {
      assert.equal(error.code, 'FILE_ERROR');
      assert.match(error.message, /重新创建上传预留/);
      assert.ok(error.recovery.statusCommand);
      assert.equal(error.recovery.resumeCommand, undefined);
      return true;
    });
  }
});

test('resume rejects a linked or malformed digest before transferring any bytes', async t => {
  const path = await sample(t);
  const dir = join(dirname(path), 'upload-records');
  const args = ['app-asset-library-images', 'r1', path];
  let parts = [part(0, 6)];
  const api = async ({ method }) => {
    assert.equal(method, 'GET');
    return response(type, awaiting(parts));
  };
  await assert.rejects(runUpload('send', args, {}, api, { fetchImpl: async () => new Response(null, { status: 503 }) }), /503/);
  const record = join(dir, (await readdir(dir))[0]);
  const target = join(dirname(path), 'target');
  await rename(record, target);
  await symlink(target, record);
  parts = [part(3, 3)];
  await assert.rejects(runUpload('send', args, {}, api, { fetchImpl: assert.fail }), { code: 'FILE_ERROR' });
  assert.equal(await readFile(target, 'utf8'), createHash('sha256').update(bytes).digest('hex'));
  await rm(record);
  await writeFile(record, 'bad digest', { mode: 0o600 });
  await assert.rejects(runUpload('send', args, {}, api, { fetchImpl: assert.fail }), /指纹记录无效/);
});

test('a complete set of outstanding parts can start an external reservation and bind it for retry', async t => {
  const path = await sample(t);
  const args = ['build-upload-files', 'r1', path];
  let lostCommit = true;
  let writes = 0;
  const api = async ({ method }) => {
    if (method === 'GET') return response('buildUploadFiles', awaiting(lostCommit ? [part(3, 3), part(0, 3)] : []));
    if (lostCommit) throw new Error('ambiguous commit');
    return response('buildUploadFiles', { assetDeliveryState: { state: 'COMPLETE' } });
  };
  await assert.rejects(runUpload('send', args, {}, api, { fetchImpl: async () => {
    writes++;
    return new Response();
  } }), /ambiguous commit/);
  lostCommit = false;
  await runUpload('send', args, {}, api, { fetchImpl: assert.fail });
  assert.equal(writes, 2);
});

test('modified bytes never reach storage and a transfer error still reports in-place changes', async t => {
  const path = await sample(t);
  const original = Buffer.alloc(1024 * 1024 + 17, 'A');
  const cut = original.length - 22; // Second part crosses a SHA-256 block boundary.
  const wrong = Buffer.from(original);
  wrong.fill('B', cut);
  for (const interrupted of [false, true]) {
    const id = 'r' + Number(interrupted);
    const args = ['app-asset-library-images', id, path];
    await writeFile(path, original);
    let expected = [part(0, cut), part(cut, 22)];
    let commits = 0;
    const api = async ({ method }) => {
      if (method === 'GET') return response(type, { ...awaiting(expected), fileSize: original.length }, id);
      commits++;
      return response(type, { state: 'UPLOAD_COMPLETE' }, id);
    };
    const received = [];
    await assert.rejects(runUpload('send', args, {}, api, { async fetchImpl(url, init) {
      if (new URL(url).pathname !== '/path-0') {
        await writeFile(path, wrong);
        if (interrupted) throw new Error('network error while source was changing');
      }
      for await (const block of init.body) received.push(block);
      return new Response();
    } }), error => {
      assert.equal(error.code, 'FILE_ERROR');
      assert.ok(error.recovery.resumeCommand);
      return true;
    });
    assert.deepEqual(Buffer.concat(received), original.subarray(0, cut));
    assert.equal(commits, 0);
    await writeFile(path, original);
    expected = [part(cut, 22)];
    await runUpload('send', args, {}, api, { async fetchImpl(_, init) {
      assert.deepEqual(await buffer(init.body), original.subarray(cut));
      return new Response();
    } });
    assert.equal(commits, 1);
  }
});

test('invalid offsets, lengths, overlapping parts and gaps in a new reservation never reach storage', async t => {
  const path = await sample(t);
  for (const ops of [
    [part(0, 7)], [part(-1, 2)], [part(0, 2), part(1, 5)], [part(0, 5)],
    [part(2, 4)], [part(0, 0)], [{ ...part(0, 6), url: 'http://storage.example' }],
  ]) {
    const api = async ({ path }) => path.endsWith('/assetLibrary')
      ? response('appAssetLibraries', {}, 'L') : response(type, awaiting(ops));
    await assert.rejects(runUpload('upload-image', ['A', path], {}, api, { fetchImpl: assert.fail, log: () => {} }), error => {
      assert.match(error.message, /分片/);
      assert.match(error.message, /预留 r1/);
      assert.match(error.recovery.statusCommand, /app-asset-library-images get r1/);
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
      fetchImpl: async () => new Response('secret', { status: 403 }), timeoutMs: caseName === 'timeout' ? 0 : 1000,
    }), error => {
      assert.match(error.message, re);
      assert.match(error.message, /app-asset-library-images get r1/);
      assert.doesNotMatch(error.message, /Signature|secret/);
      return true;
    });
  }
});

test('wait checks its deadline after sleep and after the last status response', async t => {
  const path = await sample(t);
  for (const expiresDuring of ['sleep', 'get']) {
    let time = 0, reads = 0;
    const api = async ({ signal }) => {
      reads++;
      assert.equal(signal.aborted, false);
      if (reads === 1) {
        time = 7;
        return response(type, { state: 'UPLOAD_COMPLETE' });
      }
      time = 10;
      return response(type, { state: 'PREPARE_FOR_SUBMISSION' });
    };
    await assert.rejects(runUpload('send', ['app-asset-library-images', 'r1', path], { wait: true, machine: true }, api, {
      now: () => time, timeoutMs: 10, sleep: async ms => {
        assert.equal(ms, 3);
        if (expiresDuring === 'sleep') time += ms;
      },
    }), error => {
      assert.equal(error.code, 'LOCAL_ERROR');
      assert.match(error.message, /超时/);
      assert.ok(error.recovery.statusCommand);
      return true;
    });
    assert.equal(reads, expiresDuring === 'sleep' ? 1 : 2);
  }
});

test('wait aborts a pending GET and returns on time even when the transport ignores its signal', { timeout: 1500 }, async t => {
  const path = await sample(t);
  for (const ignoresAbort of [false, true]) {
    let received;
    let reads = 0;
    const api = async ({ signal }) => {
      if (++reads === 1) return response(type, { state: 'UPLOAD_COMPLETE' });
      received = signal;
      return new Promise((_, reject) => {
        if (!ignoresAbort) signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    await assert.rejects(runUpload('send', ['app-asset-library-images', 'r1', path], { wait: true, machine: true }, api, {
      sleep: async () => {}, timeoutMs: 50,
    }), error => {
      assert.equal(error.code, 'LOCAL_ERROR');
      assert.match(error.message, /超时/);
      assert.equal(error.reservationId, 'r1');
      return true;
    });
    assert.equal(received.aborted, true);
  }
});

test('the initial --wait status read can time out even if its transport ignores abort', { timeout: 1500 }, async t => {
  const path = await sample(t);
  let signal;
  await assert.rejects(runUpload('send', ['app-asset-library-images', 'r1', path], { wait: true }, request => {
    assert.equal(request.method, 'GET');
    signal = request.signal;
    return new Promise(() => {});
  }, { timeoutMs: 50, fetchImpl: assert.fail }), error => {
    assert.equal(error.reservationId, 'r1');
    assert.match(error.message, /超时/);
    assert.ok(error.recovery.statusCommand);
    assert.equal(signal.aborted, true);
    return true;
  });
});

test('a queued --wait exits at its deadline before initiating a status read', { timeout: 1500 }, async t => {
  const path = await sample(t);
  const release = await acquireUploadLock('/v1/appAssetLibraryImages/queued');
  try {
    await assert.rejects(runUpload('send', ['app-asset-library-images', 'queued', path], { wait: true }, assert.fail,
      { timeoutMs: 40, fetchImpl: assert.fail }), error => {
      assert.equal(error.reservationId, 'queued');
      assert.match(error.message, /超时/);
      return true;
    });
  } finally {
    await release();
  }
});

test('a completed PATCH keeps its non-retryable receipt if cleaning the local fingerprint fails', async t => {
  const path = await sample(t);
  const dir = join(dirname(path), 'upload-records');
  let writes = 0;
  await assert.rejects(runUpload('send', ['app-asset-library-images', 'r1', path], { machine: true }, async request => {
    if (request.method === 'GET') return response(type, awaiting());
    writes++;
    await chmod(dir, 0o755);
    return response(type, { state: 'UPLOAD_COMPLETE' });
  }, { fetchImpl: async () => new Response() }), cause => {
    const { error } = formatFailure(cause);
    assert.equal(error.code, 'PERMISSION_DENIED');
    assert.equal(error.remoteSucceeded, true);
    assert.equal(error.retryable, false);
    assert.equal(error.status, 200);
    assert.equal(error.resourceId, 'r1');
    assert.equal(error.reservationId, 'r1');
    assert.equal(error.recovery.resumeCommand, undefined);
    assert.ok(error.recovery.statusCommand);
    assert.match(error.message, /指纹/);
    return true;
  });
  assert.equal(writes, 1);
});

test('wait cancels a stalled Apple response body through the API client', { timeout: 1500 }, async t => {
  const path = await sample(t);
  let cancelled = false;
  let reads = 0;
  const api = req => execute({ ...req, token: async () => 'test-only', fetchImpl: async (_, init) => {
    if (++reads === 1) return Response.json(response(type, { state: 'PROCESSING' }).data);
    const body = new ReadableStream({ cancel() { cancelled = true; } });
    return new Response(body, { headers: { 'content-type': 'application/json' } });
  } });
  await assert.rejects(runUpload('send', ['app-asset-library-images', 'r1', path], { wait: true, machine: true }, api, {
    sleep: async () => {}, timeoutMs: 50,
  }), error => {
    assert.equal(error.code, 'LOCAL_ERROR');
    assert.match(error.message, /超时/);
    return true;
  });
  assert.equal(cancelled, true);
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
