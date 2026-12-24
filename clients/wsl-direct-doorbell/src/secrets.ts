import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_SECRET_BYTES = 4096;

export function expandHomePath(filePath: string): string {
  if (filePath === '~') return os.homedir();
  if (filePath.startsWith('~/')) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

/**
 * Safely reads a single secret from an owner-only regular file (mode 0400 or 0600).
 * Refuses symlinks, group/world-accessible modes, wrong owners, and oversized files.
 * Never includes the secret value in thrown errors.
 */
export function readProtectedSecretFile(rawPath: string, label: string): string {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new Error(`${label} path is required`);
  }

  const resolved = path.resolve(expandHomePath(rawPath));
  let fd: number | undefined;
  try {
    const before = fs.lstatSync(resolved);
    if (before.isSymbolicLink()) {
      throw new Error(`${label} must not be a symbolic link (${resolved})`);
    }
    if (!before.isFile()) {
      throw new Error(`${label} must be a regular file (${resolved})`);
    }
    verifyPermissionsAndOwner(before, label, resolved);
    if (before.size === 0 || before.size > MAX_SECRET_BYTES) {
      throw new Error(`${label} has invalid size (${resolved})`);
    }

    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | noFollow);
    const after = fs.fstatSync(fd);
    if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino) {
      throw new Error(`${label} changed while opening (${resolved})`);
    }
    verifyPermissionsAndOwner(after, label, resolved);
    if (after.size === 0 || after.size > MAX_SECRET_BYTES) {
      throw new Error(`${label} has invalid size (${resolved})`);
    }

    const raw = fs.readFileSync(fd, 'utf8').replace(/\r?\n$/, '').trim();
    if (!raw) {
      throw new Error(`${label} is empty (${resolved})`);
    }
    if (/[\r\n\0]/.test(raw)) {
      throw new Error(`${label} must contain a single-line secret (${resolved})`);
    }
    return raw;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function verifyPermissionsAndOwner(stat: fs.Stats, label: string, resolved: string): void {
  if (process.platform === 'win32') return;
  const mode = stat.mode & 0o7777;
  if (mode !== 0o400 && mode !== 0o600) {
    throw new Error(
      `${label} must have mode 0400 or 0600 (found ${mode.toString(8).padStart(4, '0')}) at ${resolved}`,
    );
  }
  if (typeof process.geteuid === 'function' && stat.uid !== process.geteuid()) {
    throw new Error(`${label} must be owned by the current user (${resolved})`);
  }
}
