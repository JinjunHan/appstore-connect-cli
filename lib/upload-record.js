import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { CliError } from './errors.js';

export function uploadRecord(apiPath, dir) {
  const config = process.env.APPSTORE_CONNECT_CLI_CONFIG_DIR
    || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'appstore-connect-cli');
  const id = createHash('sha256').update(apiPath).digest('hex');
  return join(dir ?? join(config, 'uploads'), id + '.sha256');
}

function verifyPrivate(stat, directory) {
  if (!(directory ? stat.isDirectory() : stat.isFile()) || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new CliError('PERMISSION_DENIED', '上传指纹记录及其目录须为当前用户拥有的私有普通文件和目录。');
  }
}

export async function clearUploadRecord(record) {
  try {
    verifyPrivate(await lstat(dirname(record)), true);
    verifyPrivate(await lstat(record), false);
    await unlink(record);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function publishDigest(record, digest) {
  const temp = join(dirname(record), randomUUID() + '.tmp');
  const file = await open(temp, 'wx', 0o600);
  try {
    try { await file.writeFile(digest); } finally { await file.close(); }
    // Publish a complete digest once, including when two processes start the same reservation.
    try { await link(temp, record); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally {
    await unlink(temp);
  }
}

export async function bindUploadFile(record, digest, fresh) {
  const dir = dirname(record);
  let saved;
  try {
    if (fresh) await mkdir(dir, { recursive: true, mode: 0o700 });
    verifyPrivate(await lstat(dir), true);
    if (fresh) await publishDigest(record, digest);
    const handle = await open(record, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      verifyPrivate(stat, false);
      if (stat.size === 64) saved = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new CliError('FILE_ERROR', '预留已有上传分片，但本机没有原文件的 SHA-256 记录。请重新创建上传预留并完整上传。', { newReservationRequired: true });
  }
  if (!/^[a-f0-9]{64}$/.test(saved ?? '')) {
    throw new CliError('FILE_ERROR', '本机的上传指纹记录无效。请重新创建上传预留并完整上传。', { newReservationRequired: true });
  }
  if (saved !== digest) {
    throw new CliError('FILE_ERROR', '本地文件的 SHA-256 与此预留的原文件不符。请使用原文件重试，或为当前文件重新创建上传预留。');
  }
}
