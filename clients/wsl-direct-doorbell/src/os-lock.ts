import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { FileInodeIdentity } from './launch-binding.js';

const FLOCK_BIN = fs.existsSync('/usr/bin/flock') ? '/usr/bin/flock' : 'flock';

export interface KernelFlockHandle {
  readonly fd: number;
  readonly guardPath: string;
  readonly inode: FileInodeIdentity;
  release(): void;
}

export interface AcquireKernelFlockOptions {
  /** If true, returns null immediately when already held (`flock -n -x`). */
  nonBlocking?: boolean;
  /** Blocking wait timeout in ms when `nonBlocking` is false (default: 5000). */
  timeoutMs?: number;
}

/**
 * Acquires a Linux kernel-released exclusive advisory lock (`flock(2)`) bound directly
 * to an open file description (`struct file`) held by THIS Node.js process (V6-3 + V6-4).
 *
 * Why this is crash-safe and pause-safe:
 * - Passes our pre-opened `fd` as fd 3 to `/usr/bin/flock` (`-x 3`), which attaches the
 *   kernel `LOCK_EX` to our open file description and exits immediately (zero background
 *   helper processes, zero native addons).
 * - While THIS process keeps `fd` open, the Linux kernel holds `LOCK_EX` indefinitely —
 *   even if the process is paused/descheduled for hours (no timestamp/grace guessing).
 * - On `release()` (`fs.closeSync(fd)`) OR instant process crash (`SIGKILL` / exit), the
 *   Linux kernel closes `fd` and immediately releases `LOCK_EX`.
 * - The `.flock` guard file is NEVER unlinked, eliminating the classic `flock` + `unlink`
 *   inode-divergence race across independent OS processes.
 */
export function acquireKernelFlock(
  guardPath: string,
  opts: AcquireKernelFlockOptions = {},
): KernelFlockHandle | null {
  const resolved = path.resolve(guardPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);

  const myUid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const nonBlocking = opts.nonBlocking === true;
  const timeoutMs = Math.max(50, opts.timeoutMs ?? 5_000);

  for (let attempt = 0; attempt < 5; attempt++) {
    let fd: number | null = null;
    try {
      fd = fs.openSync(
        resolved,
        fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW,
        0o600,
      );
      const fst = fs.fstatSync(fd);
      if (!fst.isFile()) {
        throw new Error(`Kernel lock guard path is not a regular file: ${resolved}`);
      }
      if (myUid !== -1 && fst.uid !== myUid) {
        throw new Error(`Kernel lock guard path owned by another UID: ${resolved}`);
      }
      fs.fchmodSync(fd, 0o600);

      const args = nonBlocking
        ? ['-n', '-x', '3']
        : ['-w', Math.max(0.05, timeoutMs / 1000).toFixed(3), '-x', '3'];
      const res = spawnSync(FLOCK_BIN, args, {
        stdio: ['ignore', 'ignore', 'pipe', fd],
      });
      if (res.error) {
        throw new Error(`Failed to invoke ${FLOCK_BIN} for ${resolved}: ${res.error.message}`);
      }
      if (res.status === 1) {
        fs.closeSync(fd);
        fd = null;
        return null; // Held by another live OS process (EWOULDBLOCK / timeout)
      }
      if (res.status !== 0) {
        const stderr = res.stderr ? res.stderr.toString('utf8').trim() : '';
        throw new Error(
          `${FLOCK_BIN} exited with status ${String(res.status)} for ${resolved}${stderr ? `: ${stderr}` : ''}`,
        );
      }

      // Verify guard pathname still resolves to our locked inode (guards against external unlink).
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(resolved);
      } catch {
        fs.closeSync(fd);
        fd = null;
        continue;
      }
      if (lst.isSymbolicLink() || !lst.isFile() || lst.dev !== fst.dev || lst.ino !== fst.ino) {
        fs.closeSync(fd);
        fd = null;
        continue;
      }

      const lockedFd = fd;
      fd = null;
      let released = false;
      return {
        fd: lockedFd,
        guardPath: resolved,
        inode: { dev: fst.dev, ino: fst.ino },
        release(): void {
          if (released) return;
          released = true;
          try {
            fs.closeSync(lockedFd);
          } catch {
            // already closed
          }
        },
      };
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  throw new Error(`Failed to stabilize kernel flock guard inode for ${resolved}`);
}

/**
 * Executes a synchronous critical section while holding an exclusive kernel `flock(2)`
 * on `guardPath`. Guarantees serialization across independent OS processes (V6-4).
 */
export function withKernelFlockSync<T>(
  guardPath: string,
  fn: () => T,
  opts: { timeoutMs?: number } = {},
): T {
  const handle = acquireKernelFlock(guardPath, {
    nonBlocking: false,
    timeoutMs: opts.timeoutMs ?? 5_000,
  });
  if (!handle) {
    throw new Error(`Timed out acquiring kernel flock guard: ${guardPath}`);
  }
  try {
    return fn();
  } finally {
    handle.release();
  }
}

/**
 * Inspects Linux `/proc/<pid>/fd/*` for same-UID non-zombie processes (excluding `process.pid`)
 * to determine if ANY live OS process currently holds an open file descriptor to `(dev, ino)`.
 *
 * Used strictly as defense-in-depth when encountering an external/legacy incomplete (0-byte or
 * partial) lock file created without `flock(2)` (V6-3):
 * - If ANY live same-UID process holds `(dev, ino)` open -> returns that PID (NEVER steal!).
 * - If NO live process holds `(dev, ino)` open -> returns `null` (file is proven abandoned,
 *   e.g. its creator was `SIGKILL`ed before writing payload).
 */
export function findOpenFileHolderPid(dev: number, ino: number): number | null {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : -1;
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return null;
  }

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid || pid <= 0) continue;

    // Skip zombies/dead and processes owned by other UIDs.
    try {
      const statRaw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeIdx = statRaw.lastIndexOf(')');
      if (closeIdx === -1) continue;
      const state = statRaw.slice(closeIdx + 2).trim().split(/\s+/)[0];
      if (state === 'Z' || state === 'X') continue;

      if (myUid !== -1) {
        const statusRaw = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
        const uidLine = statusRaw.split('\n').find((l) => l.startsWith('Uid:'));
        if (!uidLine) continue;
        const realUid = Number(uidLine.replace(/^Uid:\s*/, '').trim().split(/\s+/)[0]);
        if (realUid !== myUid) continue;
      }

      const fdNames = fs.readdirSync(`/proc/${pid}/fd`);
      for (const fdName of fdNames) {
        try {
          const st = fs.statSync(`/proc/${pid}/fd/${fdName}`);
          if (st.dev === dev && st.ino === ino) {
            return pid;
          }
        } catch {
          // fd closed concurrently
        }
      }
    } catch {
      // process exited or inaccessible
    }
  }
  return null;
}
