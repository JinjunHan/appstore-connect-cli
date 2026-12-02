import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const name = 'appstore-connect-cli';
const cli = join(project, 'bin', name + '.js');

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'asc-skill-install-'));
  t.after(() => rm(dir, {force:true, recursive:true}));
  const userDir = join(dir, 'user');
  await mkdir(userDir);
  const env = {
    PATH:process.env.PATH, HOME:userDir, USERPROFILE:userDir,
    npm_config_cache:join(dir, 'cache'), npm_config_userconfig:join(dir, 'absent-npmrc'),
    npm_config_update_notifier:'false', npm_config_audit:'false', npm_config_fund:'false',
  };
  function run(file, args, cwd = dir, extraEnv = {}) {
    const result = spawnSync(file, args, {cwd, env:{...env, ...extraEnv}, encoding:'utf8', timeout:60000});
    assert.ifError(result.error);
    return result;
  }
  function ok(file, args, cwd, extraEnv) {
    const result = run(file, args, cwd, extraEnv);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  return {dir, userDir, run, ok};
}

test('explicit registration uses shared and Claude user locations and preserves same-name user skills', async t => {
  const {userDir, ok, run} = await sandbox(t);
  const shared = join(userDir, '.agents', 'skills', name);
  const claude = join(userDir, '.claude', 'skills', name);
  for (const [index, agent] of ['codex', 'cursor', 'gemini-cli', 'github-copilot'].entries()) {
    const out = JSON.parse(ok(process.execPath, [cli, 'skills', 'install', '--agent', agent]));
    assert.equal(out.registrations[0].target, shared);
    assert.equal(out.registrations[0].status, index ? 'current' : 'installed');
  }
  await assert.rejects(lstat(claude), {code:'ENOENT'});
  await mkdir(claude, {recursive:true});
  await writeFile(join(claude, 'SKILL.md'), 'existing skill');
  const conflict = run(process.execPath, [cli, 'skills', 'install']);
  assert.equal(conflict.status, 5);
  assert.equal(JSON.parse(conflict.stderr).error.code, 'FILE_ERROR');
  assert.equal(await readFile(join(claude, 'SKILL.md'), 'utf8'), 'existing skill');
  const invalid = run(process.execPath, [cli, 'skills', 'install', '--agent', 'unknown']);
  assert.equal(invalid.status, 2);
});

test('npm registers the bundled skill for global tarball and local-source installs only', async t => {
  const {dir, userDir, ok} = await sandbox(t);
  const [packed] = JSON.parse(ok('npm', ['pack', '--offline', '--json', '--pack-destination', dir], project));
  const tarball = join(dir, packed.filename);
  const prefix = join(dir, 'global');
  const shared = join(userDir, '.agents', 'skills', name);
  const claude = join(userDir, '.claude', 'skills', name);
  const local = join(dir, 'consumer');
  await mkdir(local);
  await writeFile(join(local, 'package.json'), '{"private":true}');
  ok('npm', ['install', '--offline', tarball], local);
  await assert.rejects(lstat(shared), {code:'ENOENT'});
  await assert.rejects(lstat(claude), {code:'ENOENT'});
  const globalInstall = ['install', '--offline', '--global', '--prefix', prefix];
  ok('npm', [...globalInstall, tarball], dir, {APPSTORE_CONNECT_CLI_SKIP_SKILLS:'1'});
  await assert.rejects(lstat(shared), {code:'ENOENT'});
  ok('npm', [...globalInstall, tarball]);
  const moduleDir = process.platform === 'win32' ? 'node_modules' : 'lib/node_modules';
  const bundled = join(prefix, moduleDir, name, 'skills', name);
  for (const dest of [shared, claude]) {
    assert.equal(await realpath(dest), await realpath(bundled));
    assert.match(await readFile(join(dest, 'SKILL.md'), 'utf8'), /^---\nname: appstore-connect-cli/m);
  }
  // With a local project npm links the package. Keep the Agent links pointed at the global installation.
  ok('npm', [...globalInstall, project]);
  assert.equal(await realpath(shared), await realpath(join(project, 'skills', name)));
  assert.equal(await realpath(claude), await realpath(bundled));
});
