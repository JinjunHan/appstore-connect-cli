import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { CliError } from './errors.js';

async function removeOwner(directory, owner) {
  try { await unlink(join(directory, owner)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { await rmdir(directory); }
  catch (error) {
    // A new owner may already have atomically replaced the empty directory.
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

async function waitForOwner(directory, signal) {
  let owners;
  try { owners = await readdir(directory); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!owners.length) return;
  const [owner] = owners;
  if (owners.length !== 1 || !/^[a-f0-9-]{36}$/.test(owner)) throw new CliError('FILE_ERROR', '上传锁记录无效。');
  const socket = connect({ path: join(directory, owner), signal });
  try {
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.once('close', resolve);
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (['ENOENT', 'ECONNRESET'].includes(error.code)) return;
    if (error.code !== 'ECONNREFUSED') throw error;
    // The kernel closed the crashed owner's listener. Only unlink its unique name.
    await removeOwner(directory, owner);
  } finally {
    socket.destroy();
  }
}

// A short private path keeps AF_UNIX addresses within macOS and Linux limits,
// independent of the user's configuration path. Peers only wait for disconnect.
export async function acquireUploadLock(apiPath, signal) {
  const root = '/tmp/appstore-connect-locks-' + process.getuid();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stat = await lstat(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new CliError('PERMISSION_DENIED', '上传锁目录必须为当前用户的私有目录。');
  }
  const hash = createHash('sha256').update(apiPath).digest('hex').slice(0, 24);
  const target = join(root, hash);
  for (;;) {
    signal?.throwIfAborted();
    await waitForOwner(target, signal);
    const release = await tryAcquire(root, target, signal);
    if (release) return release;
  }
}

async function tryAcquire(root, target, signal) {
  const owner = randomUUID();
  const clients = new Set();
  const server = createServer(socket => {
    clients.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => clients.delete(socket));
  });
  const candidate = await mkdtemp(join(root, 'new-'));
  let directory = candidate;
  async function release() {
    const closed = new Promise(resolve => server.close(resolve));
    for (const socket of clients) socket.destroy();
    await closed;
    await removeOwner(directory, owner);
  }
  let claimed = false;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(join(candidate, owner), resolve);
    });
    // POSIX rename can publish a directory only if the destination is absent or empty.
    try { await rename(candidate, target); }
    catch (error) {
      if (['ENOTEMPTY', 'EEXIST'].includes(error.code)) return;
      throw error;
    }
    directory = target;
    signal?.throwIfAborted();
    claimed = true;
    return release;
  } finally {
    if (!claimed) await release();
  }
}
