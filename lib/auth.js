import { execFile } from 'node:child_process';
import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

import { CliError, usageError } from './errors.js';

const service = 'appstore-connect-cli';
const account = 'active';
const pemBegin = '-----BEGIN PRIVATE KEY-----';
const pemEnd = '-----END PRIVATE KEY-----';

function storage() {
  const customDir = process.env.APPSTORE_CONNECT_CLI_CONFIG_DIR;
  if (!customDir && process.platform === 'darwin') return { type: 'keychain' };
  if (process.platform === 'win32') {
    throw new CliError('LOCAL_ERROR', '凭据存储支持 macOS 和 Linux。Windows 可以在 WSL 中使用。');
  }
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const dir = customDir ? resolve(customDir) : join(base, service);
  return { type: 'file', dir, file: join(dir, 'credentials.json') };
}

function runSecurity(args, input) {
  return new Promise(resolve => {
    const child = execFile('/usr/bin/security', args, { encoding: 'utf8' }, (error, stdout) => {
      resolve({ status: error ? error.code ?? -1 : 0, stdout });
    });
    // Write to the pipe after spawning so even NODE_DEBUG=child_process logs no key.
    child.stdin.on('error', () => resolve({ status: -1, stdout: '' }));
    child.stdin.end(input);
  });
}

export async function accessKeychain(action, record, run = runSecurity) {
  const match = ['-s', service, '-a', account];
  const readArgs = ['find-generic-password', ...match, '-w'];
  const unavailable = '无法访问 macOS 钥匙串，请检查登录钥匙串是否已解锁并允许访问。';
  if (action === 'save') {
    // Base64 keeps the command on one line and avoids quoting/escaping secret material.
    const data = Buffer.from(JSON.stringify(record)).toString('base64');
    const result = await run(['-i'], `add-generic-password -U ${match.join(' ')} -w ${data}\n`);
    if (result.status !== 0) throw new CliError('PERMISSION_DENIED', unavailable);
    // A zero exit from security's command interpreter alone does not prove storage.
    const saved = await run(readArgs);
    if (saved.status !== 0 || saved.stdout.trim() !== data) throw new CliError('LOCAL_ERROR', 'macOS 钥匙串写入后未能读回相同凭据，请检查钥匙串后重新登录。');
    return;
  }
  if (action !== 'read' && action !== 'delete') throw new Error('未知的钥匙串操作。');
  const result = await run(action === 'read' ? readArgs : ['delete-generic-password', ...match]);
  // errSecItemNotFound (-25300) as an eight-bit process exit status.
  if (result.status === 44) return null;
  if (result.status !== 0) throw new CliError('PERMISSION_DENIED', unavailable);
  if (action === 'read') return Buffer.from(result.stdout.trim(), 'base64').toString('utf8');
}

function checkPermissions(stat, directory) {
  if (!(directory ? stat.isDirectory() : stat.isFile()) ||
      (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()) {
    throw new CliError('PERMISSION_DENIED', directory
      ? '凭据目录须为当前用户拥有的专用目录，权限为 700。'
      : '凭据文件须为当前用户拥有的普通文件，权限为 600。');
  }
}

async function readRecord(store) {
  let raw;
  if (store.type === 'keychain') {
    raw = await accessKeychain('read');
    if (raw === null) return null;
  } else {
    try {
      checkPermissions(await lstat(store.dir), true);
      const handle = await open(store.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        checkPermissions(await handle.stat(), false);
        raw = await handle.readFile('utf8');
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  try {
    const record = JSON.parse(raw);
    if (typeof record.keyId !== 'string' || typeof record.issuerId !== 'string' ||
        typeof record.privateKey !== 'string') throw new Error();
    return record;
  } catch {
    throw new CliError('AUTHENTICATION_FAILED', '已保存的凭据格式无效。请重新运行 appstore-connect-cli login。');
  }
}

async function saveRecord(store, record) {
  if (store.type === 'keychain') {
    await accessKeychain('save', record);
    return;
  }
  await mkdir(store.dir, { recursive: true, mode: 0o700 });
  checkPermissions(await lstat(store.dir), true);
  const tmp = join(store.dir, `.credentials-${randomUUID()}`);
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(record), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, store.file);
  } finally {
    await unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

function parseKey(pem, code = 'INVALID_ARGUMENT') {
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails.namedCurve === 'prime256v1') return key;
  } catch {
    // Normalize OpenSSL errors so they never echo user input.
  }
  throw new CliError(code, 'p8 密钥无效。请输入苹果下载的完整、未加密 P-256 私钥。');
}

async function keyFromInput(first, nextLine) {
  if (first === pemBegin) {
    const lines = [first];
    let length = first.length;
    while (lines.at(-1) !== pemEnd) {
      const line = (await nextLine()).trim();
      length += line.length + 1;
      if (length > 16384) throw usageError('p8 输入过长，请检查 PEM 的结束行。');
      lines.push(line);
    }
    return lines.join('\n');
  }
  let path = first.replace(/^(['"])(.*)\1$/, '$2');
  if (path.startsWith('~/')) path = join(homedir(), path.slice(2));
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 16384) throw new Error();
      return await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    throw new CliError('FILE_ERROR', '无法读取 p8 文件。请输入文件路径，或从 BEGIN PRIVATE KEY 到 END PRIVATE KEY 粘贴完整密钥。');
  }
}

export async function login({ machine = false } = {}) {
  const store = storage();
  const interactive = Boolean(process.stdin.isTTY);
  let linesSeen = 0;
  const echo = new Writable({
    write(chunk, encoding, callback) {
      if (linesSeen < 2) process.stderr.write(chunk, encoding);
      callback();
    },
  });
  const rl = createInterface({ input: process.stdin, output: echo, terminal: interactive, prompt: '', historySize: 0 });
  rl.on('line', () => { linesSeen++; });
  rl.on('SIGINT', () => rl.close());
  const iterator = rl[Symbol.asyncIterator]();
  async function nextLine(prompt) {
    if (prompt && (interactive || !machine)) process.stderr.write(prompt);
    const result = await iterator.next();
    if (result.done) throw usageError('登录输入提前结束，凭据未保存。');
    return result.value;
  }
  try {
    const keyId = (await nextLine('Key ID: ')).trim();
    if (!/^[A-Za-z0-9]{1,128}$/.test(keyId)) throw usageError('Key ID 须由字母和数字组成，请检查输入。');
    const issuerId = (await nextLine('Issuer ID（个人密钥可直接回车）: ')).trim();
    if (issuerId && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(issuerId)) {
      throw usageError('Issuer ID 格式无效，请输入 App Store Connect 显示的完整 UUID。');
    }
    const first = (await nextLine('p8 密钥（输入文件路径或粘贴完整 PEM，输入时隐藏）: ')).trim();
    const pem = await keyFromInput(first, nextLine);
    const privateKey = parseKey(pem).export({ type: 'pkcs8', format: 'pem' });
    await saveRecord(store, { keyId, issuerId, privateKey });
    if (machine) return { loggedIn: true, keyId, issuerId, storage: store.type };
    const location = store.type === 'keychain' ? 'macOS 钥匙串' : store.file;
    console.log(`已保存凭据到 ${location}。`);
  } finally {
    rl.close();
    if (interactive) process.stderr.write('\n');
  }
}

export async function logout({ machine = false } = {}) {
  const store = storage();
  if (store.type === 'keychain') {
    await accessKeychain('delete');
  } else {
    try {
      checkPermissions(await lstat(store.dir), true);
      await unlink(store.file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (machine) return { loggedIn: false };
  console.log('已退出本地登录。');
}

function signToken(record) {
  const now = Math.floor(Date.now() / 1000);
  const claims = record.issuerId ? { iss: record.issuerId } : { sub: 'user' };
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'ES256', kid: record.keyId, typ: 'JWT' });
  const payload = encode({ ...claims, iat: now, exp: now + 600, aud: 'appstoreconnect-v1' });
  const data = `${header}.${payload}`;
  const signature = sign('sha256', Buffer.from(data), {
    key: parseKey(record.privateKey, 'AUTHENTICATION_FAILED'),
    dsaEncoding: 'ieee-p1363',
  });
  return `${data}.${signature.toString('base64url')}`;
}

// Read once on the first authenticated step, including when several requests start together.
export function createAuthSession() {
  let pending;
  async function load() {
    const store = storage();
    return { record: await readRecord(store), storageType: store.type };
  }
  const snapshot = () => pending ??= load();
  return {
    async status() {
      const { record, storageType } = await snapshot();
      return record && { keyId: record.keyId, issuerId: record.issuerId, storage: storageType };
    },
    async token() {
      const { record } = await snapshot();
      if (!record) throw new CliError('AUTH_REQUIRED', '请先运行 appstore-connect-cli login 保存凭据。');
      return signToken(record);
    },
  };
}

export const status = () => createAuthSession().status();
export const token = () => createAuthSession().token();
