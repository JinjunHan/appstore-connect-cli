import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readInvocation } from '../lib/input.js';

const project = fileURLToPath(new URL('../', import.meta.url));
const read = doc => readInvocation(JSON.stringify(doc));
const apps = 'apps_getCollection';
const app = 'apps_getInstance';

test('structured input accepts JSON, @file and stdin, and declines interactive stdin', async t => {
  const doc = { operationId: apps, query: { 'fields[apps]': ['name', 'bundleId'], limit: 1 }, dryRun: true };
  const expected = ['op', apps, '--query=fields[apps]=name,bundleId', '--query=limit=1', '--dry-run'];
  assert.deepEqual(await read(doc), expected);
  const dir = await mkdtemp(join(project, '.input-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'request.json');
  await writeFile(file, JSON.stringify(doc));
  assert.deepEqual(await readInvocation('@' + file), expected);
  const command = "import {readInvocation} from './lib/input.js';console.log(JSON.stringify(await readInvocation('-')));";
  const piped = spawnSync(process.execPath, ['--input-type=module', '-e', command], {
    input: JSON.stringify(doc), encoding: 'utf8', cwd: project,
  });
  assert.equal(piped.status, 0, piped.stderr);
  assert.deepEqual(JSON.parse(piped.stdout), expected);
  const tty = spawnSync(process.execPath, ['--input-type=module', '-e',
    "Object.defineProperty(process.stdin, 'isTTY', {value:true});" + command], {
    encoding: 'utf8', cwd: project,
  });
  assert.notEqual(tty.status, 0);
  assert.match(tty.stderr, /管道/);
});

test('option-like values pass through the ordinary CLI literally, including positional IDs', async () => {
  const args = await read({ operationId: app, path: { id: '--help' }, output: '--all' });
  const parsed = parseArgs({ args, options: { output: { type: 'string' } }, allowPositionals: true });
  assert.deepEqual(parsed.positionals, ['op', app, '--help']);
  assert.equal(parsed.values.output, '--all');
  const dry = spawnSync(process.execPath, ['bin/appstore-connect-cli.js', '--dry-run', ...args], {
    encoding: 'utf8', cwd: project,
  });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).url, 'https://api.appstoreconnect.apple.com/v1/apps/--help');
  const text = 'Line 1 = 1\n" --help { } :';
  const body = { data: { type: 'appStoreVersionLocalizations', id: '-abc', attributes: { whatsNew: text } } };
  const patch = await read({ operationId: 'appStoreVersionLocalizations_updateInstance', path: { id: '-abc' }, body, dryRun: true });
  const request = spawnSync(process.execPath, ['bin/appstore-connect-cli.js', ...patch], { encoding: 'utf8', cwd: project });
  assert.equal(request.status, 0, request.stderr);
  assert.deepEqual(JSON.parse(request.stdout).body, body);
});

test('rejects malformed, ambiguous or unsupported structured requests', async () => {
  const invalid = [
    '{}', 'foo', '[]', 'null',
    '{"operationId":"apps_getCollection","operation\\u0049d":"apps_getCollection"}',
    '{"operationId":"apps_getCollection","body":{"x":true,"x":false}}',
    JSON.stringify({ operationId: 'https://example.test/' }),
    JSON.stringify({ operationId: apps, url: 'https://example.test/' }),
    JSON.stringify({ operationId: apps, path: { id: 'x' } }),
    JSON.stringify({ operationId: app }),
    JSON.stringify({ operationId: app, path: { id: '../v1/apps' } }),
    JSON.stringify({ operationId: app, path: { id: 42 } }),
    JSON.stringify({ operationId: apps, query: { 'limit=2': '1' } }),
    JSON.stringify({ operationId: apps, query: { nope: true } }),
    JSON.stringify({ operationId: apps, query: { limit: {} } }),
    JSON.stringify({ operationId: apps, query: { limit: [] } }),
    JSON.stringify({ operationId: apps, query: null }),
    JSON.stringify({ operationId: apps, dryRun: 'false' }),
    JSON.stringify({ operationId: apps, all: 1 }),
    JSON.stringify({ operationId: apps, accept: null }),
  ];
  for (const raw of invalid) await assert.rejects(readInvocation(raw), Error);
});
