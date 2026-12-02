import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { main } from '../lib/cli.js';
import { execute } from '../lib/client.js';

const moduleUrl = new URL('../lib/auth.js', import.meta.url).href;
const issuer = randomUUID();
const keyId = 'EXAMPLE123';
const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });

async function sandbox(t) {
  const root = await mkdtemp(join(import.meta.dirname, '.asc-auth-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'config');
  function run(method, input = '', machine = false) {
    const code = `
      import * as auth from ${JSON.stringify(moduleUrl)};
      try {
        const result = await auth[${JSON.stringify(method)}](${machine ? '{machine:true}' : ''});
        if (result !== undefined) console.log(JSON.stringify(result));
      } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
      }
    `;
    const proc = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      input, encoding: 'utf8', timeout: 5000,
      env: { ...process.env, APPSTORE_CONNECT_CLI_CONFIG_DIR: dir },
    });
    assert.ifError(proc.error);
    return proc;
  }
  return { root, dir, run };
}

function result(proc) {
  assert.equal(proc.status, 0, proc.stderr);
  return JSON.parse(proc.stdout);
}

test('login accepts a multiline p8, persists credentials and signs a valid team JWT', async t => {
  const { dir, run } = await sandbox(t);
  assert.equal(result(run('status')), null);
  assert.match(run('token').stderr, /login/);
  const saved = run('login', `${keyId}\n${issuer}\n${pem}`);
  assert.equal(saved.status, 0, saved.stderr);
  const transcript = saved.stdout + saved.stderr;
  assert.ok(!transcript.includes(pem.split('\n')[1]));
  assert.match(saved.stderr, /Key ID.*Issuer ID.*p8/);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(join(dir, 'credentials.json'))).mode & 0o777, 0o600);
  assert.deepEqual(result(run('status')), { keyId, issuerId: issuer, storage: 'file' });
  const [header, claims, signature] = result(run('token')).split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'ES256', kid: keyId, typ: 'JWT' });
  const payload = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.equal(payload.iss, issuer);
  assert.equal(payload.aud, 'appstoreconnect-v1');
  assert.equal(payload.exp - payload.iat, 600);
  assert.ok(Math.abs(Date.now() / 1000 - payload.iat) < 5);
  assert.ok(verify('sha256', Buffer.from(`${header}.${claims}`), {
    key: pair.publicKey, dsaEncoding: 'ieee-p1363',
  }, Buffer.from(signature, 'base64url')));
  assert.equal(run('logout').status, 0);
  assert.equal(result(run('status')), null);
  assert.equal(run('logout').status, 0);
});

test('quoted p8 path and personal key work; invalid replacements preserve the previous login', async t => {
  const { root, run } = await sandbox(t);
  const keyPath = join(root, 'Auth Key.p8');
  await writeFile(keyPath, pem, { mode: 0o600 });
  assert.equal(run('login', `${keyId}\n\n"${keyPath}"\n`).status, 0);
  await rm(keyPath);
  const invalidKeys = [
    `OTHER\nbad-uuid\n${pem}`,
    'OTHER\n\n-----BEGIN PRIVATE KEY-----\n',
    'OTHER\n\n-----BEGIN PRIVATE KEY-----\nwrong-key\n-----END PRIVATE KEY-----\n',
    `OTHER\n\n${keyPath}\n`,
  ];
  for (const input of invalidKeys) assert.equal(run('login', input).status, 1);
  assert.equal(result(run('status')).keyId, keyId);
  const claims = result(run('token')).split('.')[1];
  const payload = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.equal(payload.sub, 'user');
  assert.equal(payload.iss, undefined);
});

test('refuses to read group-accessible credential files', async t => {
  const { dir, run } = await sandbox(t);
  assert.equal(run('login', `${keyId}\n${issuer}\n${pem}`).status, 0);
  await chmod(join(dir, 'credentials.json'), 0o640);
  const denied = run('token');
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /600/);
});

test('macOS keychain requires an exact readback and sends secrets only over stdin', async () => {
  const { accessKeychain } = await import('../lib/auth.js');
  const record = { keyId, issuerId: issuer, privateKey: pem };
  const encoded = Buffer.from(JSON.stringify(record)).toString('base64');
  const captured = [];
  const run = async (args, input) => {
    captured.push({ args, input });
    return { status: 0, stdout: args[0] === '-i' ? '' : encoded + '\n' };
  };
  await accessKeychain('save', record, run);
  assert.deepEqual(captured.map(call => call.args), [
    ['-i'], ['find-generic-password', '-s', 'appstore-connect-cli', '-a', 'active', '-w'],
  ]);
  assert.ok(captured[0].input.includes(encoded));
  assert.equal(captured[1].input, undefined);
  for (const readback of [
    { status: 44, stdout: '' },
    { status: 0, stdout: 'stale value' },
  ]) {
    await assert.rejects(accessKeychain('save', record, async args =>
      args[0] === '-i' ? { status: 0, stdout: '' } : readback), /未能读回相同凭据/);
  }
  await assert.rejects(accessKeychain('save', record, async () => ({ status: 1, stdout: encoded })),
    error => !error.message.includes(encoded) && !error.message.includes(pem));
});

test('machine login and logout return safe account metadata and suppress prompts on pipes', async t => {
  const { run } = await sandbox(t);
  const valid = run('login', `${keyId}\n${issuer}\n${pem}`, true);
  assert.equal(valid.stderr, '');
  assert.deepEqual(result(valid), { loggedIn: true, keyId, issuerId: issuer, storage: 'file' });
  const invalid = run('login', '***\n', true);
  assert.equal(invalid.stdout, '');
  assert.equal(invalid.stderr.trimEnd().split('\n').length, 1);
  assert.doesNotMatch(invalid.stderr, /Key ID:|Issuer ID（|p8 密钥（/);
  assert.deepEqual(result(run('logout', '', true)), { loggedIn: false });
});

test('status verification and pagination pin credentials for one command across login and logout', async t => {
  const {dir, run} = await sandbox(t);
  const original = process.env.APPSTORE_CONNECT_CLI_CONFIG_DIR;
  process.env.APPSTORE_CONNECT_CLI_CONFIG_DIR = dir;
  t.after(() => {
    if (original === undefined) delete process.env.APPSTORE_CONNECT_CLI_CONFIG_DIR;
    else process.env.APPSTORE_CONNECT_CLI_CONFIG_DIR = original;
  });
  const log = t.mock.method(console, 'log', () => {});
  const other = generateKeyPairSync('ec', {namedCurve:'prime256v1'});
  const otherPem = other.privateKey.export({type:'pkcs8',format:'pem'});
  const loginA = () => assert.equal(run('login', `${keyId}\n${issuer}\n${pem}`).status, 0);
  const loginB = () => assert.equal(run('login', `EXAMPLE456\n\n${otherPem}`).status, 0);
  function verifyToken(jwt, expectedId, publicKey) {
    const [header, payload, sig] = jwt.split('.');
    assert.equal(JSON.parse(Buffer.from(header, 'base64url')).kid, expectedId);
    assert.ok(verify('sha256', Buffer.from(header + '.' + payload), {key:publicKey, dsaEncoding:'ieee-p1363'},
      Buffer.from(sig, 'base64url')));
  }
  loginA();
  await main(['status','--verify'], async ({token}) => {
    loginB();
    verifyToken(await token(), keyId, pair.publicKey);
  });
  assert.equal(JSON.parse(log.mock.calls.at(-1).arguments[0]).keyId, keyId);

  let pages = 0;
  await main(['apps','list','--all'], options => execute({...options, fetchImpl: async (url, request) => {
    verifyToken(request.headers.get('authorization').slice(7), 'EXAMPLE456', other.publicKey);
    pages++;
    if (pages === 1) assert.equal(run('logout').status, 0);
    return Response.json({data:[{id:String(pages)}], links:pages === 1 ? {next:'/v1/apps?cursor=more'} : {}});
  }}));
  assert.equal(pages, 2);
  await main(['status']);
  assert.equal(JSON.parse(log.mock.calls.at(-1).arguments[0]).loggedIn, false);
});
