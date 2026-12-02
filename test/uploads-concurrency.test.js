import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const bin = fileURLToPath(new URL('../bin/appstore-connect-cli.js', import.meta.url));
const fixture = `
import net from 'node:net';
import { once } from 'node:events';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
const root = process.env.FIXTURE_ROOT;
const id = process.env.FIXTURE_ID;
const done = join(root, 'submitted');
const log = line => appendFile(join(root, 'calls'), line + '\\n');
const connect = net.connect;
net.connect = function (...args) {
  const socket = connect.apply(this, args);
  if (args[0]?.path) process.send('waiting');
  return socket;
};
syncBuiltinESMExports();
const resource = attributes => Response.json({ data: { type:'appAssetLibraryImages', id, attributes } });
globalThis.fetch = async (url, init) => {
  if (init.method === 'GET') {
    let submitted = false;
    try { await readFile(done); submitted = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await log(submitted ? 'GET committed' : 'GET awaiting');
    return resource(submitted ? { state:'UPLOAD_COMPLETE' } : { state:'AWAITING_UPLOAD', fileSize:6,
      uploadOperations:[{ method:'PUT', offset:0, length:6, url:'https://storage.invalid/part' }] });
  }
  if (init.method === 'PUT') {
    const bytes = await buffer(init.body);
    if (process.env.FIXTURE_HOLD === 'true') {
      const resume = once(process, 'message');
      process.send('transferring');
      await resume;
    }
    await log('PUT ' + bytes);
    return new Response(null, { status:204 });
  }
  if (init.method !== 'PATCH') throw new Error('unexpected request');
  await log('PATCH');
  await writeFile(done, 'committed');
  return resource({ state:'UPLOAD_COMPLETE' });
};
`;

for (const crash of [false, true]) {
  test(crash ? 'a waiting CLI recovers the reservation when the lock owner is killed'
    : 'two CLI processes reread one reservation under the lock and commit only once', { timeout: 10000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'asc-lock-test-'));
    const children = [];
    t.after(async () => {
      for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      await rm(root, { recursive: true, force: true });
    });
    const id = randomUUID();
    const preload = join(root, 'apple.mjs');
    const config = join(root, 'config');
    await mkdir(config, { mode: 0o700 });
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    await writeFile(join(config, 'credentials.json'), JSON.stringify({
      keyId: 'TEST123', issuerId: '', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    }), { mode: 0o600 });
    await writeFile(preload, fixture);
    function launch(file, hold) {
      const child = fork(bin, ['uploads', 'send', 'app-asset-library-images', id, file], {
        silent: true, execArgv: ['--import', preload],
        env: { PATH: process.env.PATH, APPSTORE_CONNECT_CLI_CONFIG_DIR: config,
          FIXTURE_ROOT: root, FIXTURE_ID: id, FIXTURE_HOLD: String(hold) },
      });
      children.push(child);
      return child;
    }
    const first = join(root, 'first');
    const second = join(root, 'second');
    await writeFile(first, 'abcdef');
    await writeFile(second, crash ? 'abcdef' : 'UVWXYZ');
    const leader = launch(first, true);
    const leaderExit = once(leader, 'exit');
    assert.equal((await once(leader, 'message'))[0], 'transferring');
    const follower = launch(second, false);
    const followerExit = once(follower, 'exit');
    assert.equal((await once(follower, 'message'))[0], 'waiting');
    assert.equal(await readFile(join(root, 'calls'), 'utf8'), 'GET awaiting\n');
    if (crash) leader.kill('SIGKILL');
    else leader.send('continue');
    assert.deepEqual(await leaderExit, crash ? [null, 'SIGKILL'] : [0, null]);
    assert.deepEqual(await followerExit, [0, null]);
    assert.equal(await readFile(join(root, 'calls'), 'utf8'), crash
      ? 'GET awaiting\nGET awaiting\nPUT abcdef\nPATCH\n'
      : 'GET awaiting\nPUT abcdef\nPATCH\nGET committed\n');
  });
}
