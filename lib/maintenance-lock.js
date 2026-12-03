import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const missing = (error) => error?.code === 'ENOENT';

/** Reject links in every existing component; does not follow a user supplied link. */
export async function assertNoSymlinks(file, { io = fs, allowMissing = false } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0')) {
    throw fail('INVALID_PATH', 'An explicit absolute path is required');
  }
  const absolute = path.resolve(file);
  let current = path.parse(absolute).root;
  const parts = absolute.slice(current.length).split(path.sep).filter(Boolean);
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    let stat;
    try { stat = await io.lstat(current); }
    catch (error) {
      if (missing(error) && allowMissing) return absolute;
      throw error;
    }
    if (stat.isSymbolicLink()) throw fail('SYMLINK_PATH', `A path component is a symbolic link: ${current}`);
    if (index < parts.length - 1 && !stat.isDirectory()) throw fail('INVALID_PARENT', `A parent is not a directory: ${current}`);
  }
  return absolute;
}

async function directoryAt(directory, io) {
  const absolute = await assertNoSymlinks(directory, { io, allowMissing: true });
  await io.mkdir(absolute, { recursive: true, mode: 0o700 });
  await assertNoSymlinks(absolute, { io });
  const stat = await io.lstat(absolute);
  if (!stat.isDirectory()) throw fail('INVALID_DIRECTORY', `Not a directory: ${absolute}`);
  return absolute;
}

/**
 * Cross-process maintenance ownership. All cooperating callers must use the same
 * directory and resource. No age-based reclamation: dead, malformed or foreign
 * owners remain busy for explicit operator recovery. No filesystem work at import.
 *
 * io is an optional fs/promises-compatible adapter for isolated fault tests.
 */
export async function acquireMaintenanceLock({ directory, resource, io = fs } = {}) {
  if (typeof resource !== 'string' || !resource.trim()) throw fail('INVALID_RESOURCE', 'An explicit resource is required');
  const base = await directoryAt(directory, io);
  const name = `${createHash('sha256').update(resource).digest('hex')}.lock`;
  const lockPath = path.join(base, name);
  const ownerPath = path.join(lockPath, 'owner.json');
  const owner = { schema: 1, token: randomUUID(), pid: process.pid, hostname: os.hostname(), createdAt: new Date().toISOString(), resource };
  const raw = `${JSON.stringify(owner)}\n`;
  try { await io.mkdir(lockPath, { mode: 0o700 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let prior = null;
    try {
      await assertNoSymlinks(ownerPath, { io });
      const stat = await io.lstat(ownerPath);
      if (stat.isFile() && stat.size <= 16_384) prior = JSON.parse(await io.readFile(ownerPath, 'utf8'));
    } catch { /* Unknown ownership must stay busy. */ }
    throw fail('MAINTENANCE_BUSY', 'Maintenance ownership is active or requires explicit recovery', { lockPath, owner: prior });
  }
  let identity;
  try {
    await io.chmod(lockPath, 0o700);
    const handle = await io.open(ownerPath, 'wx', 0o600);
    try { await handle.writeFile(raw); await handle.chmod(0o600); await handle.sync(); }
    finally { await handle.close(); }
    identity = await io.lstat(lockPath);
  } catch (error) {
    // Only our just-created directory is eligible for cleanup. Never recursive.
    try { await io.unlink(ownerPath); } catch { /* Preserve an uncertain owner. */ }
    try { await io.rmdir(lockPath); } catch { /* Preserve evidence. */ }
    throw error;
  }
  let released = false;
  const check = async () => {
    if (released) throw fail('LOCK_RELEASED', 'Maintenance ownership has been released');
    await assertNoSymlinks(ownerPath, { io });
    const stat = await io.lstat(lockPath);
    const ownerStat = await io.lstat(ownerPath);
    if (!stat.isDirectory() || stat.dev !== identity.dev || stat.ino !== identity.ino || !ownerStat.isFile() || ownerStat.nlink !== 1 || ownerStat.size > 16_384) {
      throw fail('LOCK_LOST', 'Maintenance ownership changed');
    }
    if (await io.readFile(ownerPath, 'utf8') !== raw) throw fail('LOCK_LOST', 'Maintenance owner token changed');
    return { ok: true, owner: { ...owner } };
  };
  const release = async () => {
    if (released) return { ok: true, released: true };
    try {
      await check();
      await io.unlink(ownerPath);
      await io.rmdir(lockPath);
      released = true;
      return { ok: true, released: true };
    } catch (error) {
      return { ok: false, released: false, code: error.code || 'LOCK_RELEASE_FAILED', message: error.message, lockPath };
    }
  };
  return { owner: { ...owner }, lockPath, check, release };
}
