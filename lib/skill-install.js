import { mkdir, readlink, realpath, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { usageError } from './errors.js';

export const skillName = 'appstore-connect-cli';
const packageDir = fileURLToPath(new URL('../', import.meta.url));
const sharedAgents = ['codex', 'cursor', 'github-copilot', 'gemini-cli'];
export const skillAgents = [...sharedAgents, 'claude-code'];

async function register(directory, source) {
  await mkdir(directory, {recursive:true});
  const target = join(directory, skillName);
  try {
    await symlink(source, target, process.platform === 'win32' ? 'junction' : 'dir');
    return {target, status:'installed'};
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }

  // Leave user-authored directories and links to other installations untouched.
  try {
    const link = await readlink(target);
    if (resolve(dirname(target), link) === source || await realpath(target) === await realpath(source)) {
      return {target, status:'current'};
    }
  } catch (error) {
    if (!['ENOENT', 'EINVAL', 'UNKNOWN'].includes(error.code)) throw error;
  }
  return {target, status:'conflict'};
}

export async function installSkills(agent, pkg = packageDir) {
  if (agent !== undefined && !skillAgents.includes(agent)) {
    throw usageError('--agent 支持 ' + skillAgents.join(', '));
  }
  const source = resolve(pkg, 'skills', skillName);
  const targets = [];
  if (agent !== 'claude-code') targets.push(join(homedir(), '.agents', 'skills'));
  if (!agent || agent === 'claude-code') {
    targets.push(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'skills'));
  }
  const registrations = [];
  for (const directory of new Set(targets)) {
    registrations.push(await register(directory, source));
  }
  return {skill:skillName, registrations};
}

export async function globalPackageDir(env = process.env) {
  if (env.APPSTORE_CONNECT_CLI_SKIP_SKILLS === '1' || env.npm_config_global !== 'true') return;
  const prefix = env.npm_config_global_prefix || env.npm_config_prefix;
  if (!prefix) return;
  // An indirect dependency of a different globally installed tool also receives npm_config_global.
  const modules = process.platform === 'win32' ? 'node_modules' : 'lib/node_modules';
  const installed = resolve(prefix, modules, skillName);
  try {
    if (await realpath(installed) === await realpath(packageDir)) return installed;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
