import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { execute } from '../lib/client.js';
import { CliError, formatFailure, usageError } from '../lib/errors.js';
import { runUpload } from '../lib/uploads.js';

const bin = fileURLToPath(new URL('../bin/appstore-connect-cli.js', import.meta.url));

test('each known error category has a stable exit status; unknown exceptions retain exit 1', () => {
  const cases = [
    [usageError('invalid'), 2, 'INVALID_ARGUMENT'],
    [new CliError('AUTH_REQUIRED', 'login'), 3, 'AUTH_REQUIRED'],
    [new CliError('NETWORK_ERROR', 'offline'), 5, 'NETWORK_ERROR'],
    [Object.assign(new Error('file missing'), { code: 'ENOENT' }), 5, 'FILE_ERROR'],
    [new CliError('LOCAL_ERROR', 'runtime'), 5, 'LOCAL_ERROR'],
    [new Error('unexpected'), 1, 'INTERNAL_ERROR'],
  ];
  for (const [cause, expected, code] of cases) {
    const { text, exitCode } = formatFailure(cause);
    assert.equal(exitCode, expected);
    assert.equal(text.split('\n').length, 1);
    assert.equal(JSON.parse(text).error.code, code);
  }
});

test('HTTP status, retry hints and Apple error source are inspectable without credentials or arbitrary metadata', async () => {
  const encoded = data => Buffer.from(JSON.stringify(data)).toString('base64url');
  const bearer = [encoded({ alg: 'ES256' }), encoded({ sub: 'test' }), 'secretSignature'].join('.');
  const signedURL = 'https://storage.example/signed-object?X-Amz-Signature=secretSignature';
  const document = { errors: [{
    code: 'EXAMPLE', title: 'Failure', detail: 'Rejected ' + signedURL + ' Bearer ' + bearer,
    source: { pointer: '/data/id' }, meta: { credential: 'other-secret' },
  }] };
  for (const [status, code, exit, retryable] of [
    [401, 'AUTHENTICATION_FAILED', 3, false], [403, 'PERMISSION_DENIED', 3, false],
    [422, 'APPLE_HTTP_ERROR', 4, false], [429, 'APPLE_HTTP_ERROR', 4, true],
    [503, 'APPLE_HTTP_ERROR', 4, true],
  ]) {
    const fetchImpl = async () => Response.json(document, { status, headers: { 'retry-after': '60', 'x-rate-limit': 'user-hour-rem:0;' } });
    await assert.rejects(execute({ method: 'POST', path: '/v1/apps', token: async () => bearer, fetchImpl }), cause => {
      const failure = formatFailure(cause);
      const error = JSON.parse(failure.text).error;
      assert.equal(failure.exitCode, exit);
      assert.equal(failure.text.split('\n').length, 1);
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      assert.equal(error.retryable, retryable);
      assert.equal(error.retryAfter, '60');
      assert.equal(error.rateLimit, 'user-hour-rem:0;');
      assert.deepEqual(error.errors[0].source, { pointer: '/data/id' });
      assert.equal(error.errors[0].code, 'EXAMPLE');
      assert.doesNotMatch(failure.text, /secretSignature|storage\.example|other-secret|eyJhb/);
      return true;
    });
  }
});

test('plaintext error bodies, PEM blocks, authorization values and token arguments are redacted', async () => {
  const formatted = formatFailure(new Error(
    '-----BEGIN PRIVATE KEY-----\nkey-bytes\n-----END PRIVATE KEY----- password=pass-bytes Authorization: Basic basic-bytes --jwt=jwt-bytes'));
  assert.doesNotMatch(formatted.text, /key-bytes|pass-bytes|basic-bytes|jwt-bytes/);
  await assert.rejects(execute({
    path: '/v1/apps', token: async () => 'test', fetchImpl: async () => new Response('unstructured secret', { status: 500 }),
  }), cause => !formatFailure(cause).text.includes('unstructured secret'));
});

test('new uploads remain quiet in machine mode and return status and recovery commands on failure', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.asc-upload-test-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const sample = fileURLToPath(import.meta.url);
  const size = (await stat(sample)).size;
  const read = (type, id, attributes) => ({ data: { data: { type, id, attributes } } });
  const api = async ({ path }) => path === '/v1/apps/app/assetLibrary' ? read('appAssetLibraries', 'library')
    : read('appAssetLibraryImages', 'reservation', { state: 'AWAITING_UPLOAD', fileSize: size,
      uploadOperations: [{ url: 'https://storage.example/part?Signature=secret', method: 'PUT', offset: 0, length: size }] });
  await assert.rejects(runUpload('upload-image', ['app', sample], { machine: true }, api, {
    stateDir: dir, log: assert.fail, fetchImpl: async () => new Response(null, { status: 503, headers: { 'Retry-After': '12' } }),
  }), cause => {
    const failure = formatFailure(cause);
    assert.equal(failure.exitCode, 4);
    assert.equal(failure.error.status, 503);
    assert.equal(failure.error.retryAfter, '12');
    assert.equal(failure.error.retryable, true);
    assert.equal(failure.error.reservationId, 'reservation');
    assert.equal(failure.error.resource, 'app-asset-library-images');
    assert.match(failure.error.recovery.statusCommand, /app-asset-library-images get reservation/);
    assert.match(failure.error.recovery.resumeCommand, /uploads send app-asset-library-images reservation/);
    assert.doesNotMatch(failure.text, /storage\.example|secret/);
    return true;
  });
});

test('the executable reports missing credentials and invalid options with empty stdout', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.agent-errors-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = args => spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8', input: '', env: { ...process.env, APPSTORE_CONNECT_CLI_CONFIG_DIR: dir },
  });
  for (const [args, code, status] of [
    [['apps', 'list'], 'AUTH_REQUIRED', 3], [['--no-such-option'], 'INVALID_ARGUMENT', 2],
  ]) {
    const proc = run(args);
    assert.equal(proc.status, status, proc.stderr);
    assert.equal(proc.stdout, '');
    assert.equal(proc.stderr.trimEnd().split('\n').length, 1);
    assert.equal(JSON.parse(proc.stderr).error.code, code);
  }
  const human = run(['--no-such-option', '--human']);
  assert.match(human.stderr, /^错误：/);
  assert.equal(human.stdout, '');
});

test('the executable preserves Apple HTTP status and retry metadata with no stdout', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.agent-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  await writeFile(join(dir, 'credentials.json'), JSON.stringify({ keyId: 'TESTKEY', issuerId: '', privateKey: pem }), { mode: 0o600 });
  const preload = 'data:text/javascript,' + encodeURIComponent(`
    globalThis.fetch = async (_url, init) => Response.json({ errors: [
      { code:'RATE_LIMIT_EXCEEDED', detail:'Throttle ' + init.headers.get('Authorization') }
    ] }, { status:429, headers:{'Retry-After':'60'} });
  `);
  const proc = spawnSync(process.execPath, ['--import', preload, bin, 'apps', 'list'], {
    encoding: 'utf8', input: '', env: { ...process.env, APPSTORE_CONNECT_CLI_CONFIG_DIR: dir },
  });
  assert.equal(proc.status, 4, proc.stderr);
  assert.equal(proc.stdout, '');
  assert.equal(proc.stderr.trimEnd().split('\n').length, 1);
  assert.doesNotMatch(proc.stderr, /eyJ[A-Za-z0-9_-]+\./);
  const {error} = JSON.parse(proc.stderr);
  assert.equal(error.status, 429);
  assert.equal(error.retryAfter, '60');
  assert.equal(error.retryable, true);
  assert.equal(error.errors[0].code, 'RATE_LIMIT_EXCEEDED');
});
