import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { FileInodeIdentity } from './launch-binding.js';

const DEFAULT_FLOCK_BIN = fs.existsSync('/usr/bin/flock') ? '/usr/bin/flock' : 'flock';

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
  /** Optional override for the `flock` executable path (for isolated missing/failing-helper tests — V7-4). */
  flockBin?: string;
}

export type OpenFileScanResult =
  | { status: 'held'; holderPid: number }
  | { status: 'not_held' }
  | { status: 'indeterminate'; reason: string };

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

  const flockBin = opts.flockBin ?? DEFAULT_FLOCK_BIN;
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
      const spawnTimeoutMs = nonBlocking ? 5_000 : Math.ceil(timeoutMs) + 2_000;
      const res = spawnSync(flockBin, args, {
        stdio: ['ignore', 'ignore', 'pipe', fd],
        timeout: spawnTimeoutMs,
      });
      if (res.error) {
        throw new Error(`Failed to invoke ${flockBin} for ${resolved}: ${res.error.message}`);
      }
      if (res.status === 1) {
        fs.closeSync(fd);
        fd = null;
        return null; // Held by another live OS process (EWOULDBLOCK / timeout)
      }
      if (res.status !== 0) {
        const stderr = res.stderr ? res.stderr.toString('utf8').trim() : '';
        throw new Error(
          `${flockBin} exited with status ${String(res.status)} for ${resolved}${stderr ? `: ${stderr}` : ''}`,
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
  opts: { timeoutMs?: number; flockBin?: string } = {},
): T {
  const handle = acquireKernelFlock(guardPath, {
    nonBlocking: false,
    timeoutMs: opts.timeoutMs ?? 5_000,
    flockBin: opts.flockBin,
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

function isProcessGoneError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ESRCH';
}

/**
 * Tri-state Linux `/proc/<pid>/fd/*` scan for same-UID non-zombie processes (excluding `process.pid`)
 * to determine whether any live OS process holds an open descriptor to `(dev, ino)` (V6-3 + V7-1).
 *
 * Strictly separates three outcomes (NEVER treats visibility/scan errors as abandonment):
 * - `{ status: 'held', holderPid }`: a live same-UID process holds `(dev, ino)` open.
 * - `{ status: 'not_held' }`: `/proc` enumeration and ALL live same-UID process fd checks
 *   completed cleanly without visibility errors and found zero open holders.
 * - `{ status: 'indeterminate', reason }`: `/proc` enumeration failed OR a live same-UID
 *   process had unreadable stat/status/fd metadata (e.g. `EACCES` from `PR_SET_DUMPABLE=0`).
 *   Callers MUST refuse automatic takeover when `'indeterminate'`.
 */
export function scanOpenFileHolders(
  dev: number,
  ino: number,
  opts: { procRoot?: string } = {},
): OpenFileScanResult {
  const procRoot = opts.procRoot ?? '/proc';
  const myUid = typeof process.getuid === 'function' ? process.getuid() : -1;

  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code ?? 'error';
    return { status: 'indeterminate', reason: `proc_readdir_failed:${code}` };
  }

  let indeterminateReason: string | null = null;

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid || pid <= 0) continue;

    let statRaw: string;
    try {
      statRaw = fs.readFileSync(path.join(procRoot, entry, 'stat'), 'utf8');
    } catch (err) {
      if (isProcessGoneError(err)) continue;
      const code = (err as NodeJS.ErrnoException | undefined)?.code ?? 'error';
      indeterminateReason ??= `proc_stat_unreadable:${code}`;
      continue;
    }

    const closeIdx = statRaw.lastIndexOf(')');
    if (closeIdx === -1) {
      indeterminateReason ??= 'proc_stat_unparseable';
      continue;
    }
    const state = statRaw.slice(closeIdx + 2).trim().split(/\s+/)[0];
    if (state === 'Z' || state === 'X') continue;

    let statusRaw: string;
    try {
      statusRaw = fs.readFileSync(path.join(procRoot, entry, 'status'), 'utf8');
    } catch (err) {
      if (isProcessGoneError(err)) continue;
      const code = (err as NodeJS.ErrnoException | undefined)?.code ?? 'error';
      indeterminateReason ??= `proc_status_unreadable:${code}`;
      continue;
    }

    if (myUid !== -1) {
      const uidLine = statusRaw.split('\n').find((l) => l.startsWith('Uid:'));
      if (!uidLine) {
        indeterminateReason ??= 'proc_status_missing_uid';
        continue;
      }
      const uidParts = uidLine.replace(/^Uid:\s*/, '').trim().split(/\s+/);
      const realUid = Number(uidParts[0]);
      const effUid = Number(uidParts[1] ?? uidParts[0]);
      if (realUid !== myUid && effUid !== myUid) {
        continue; // Process belongs to a different UID
      }
    }

    // Live same-UID process: unreadable fd directory (e.g. PR_SET_DUMPABLE=0 -> EACCES) MUST fail closed!
    let fdNames: string[];
    try {
      fdNames = fs.readdirSync(path.join(procRoot, entry, 'fd'));
    } catch (err) {
      if (isProcessGoneError(err)) continue;
      const code = (err as NodeJS.ErrnoException | undefined)?.code ?? 'error';
      indeterminateReason ??= `proc_fd_dir_unreadable:${code}`;
      continue;
    }

    for (const fdName of fdNames) {
      try {
        const st = fs.statSync(path.join(procRoot, entry, 'fd', fdName));
        if (st.dev === dev && st.ino === ino) {
          return { status: 'held', holderPid: pid };
        }
      } catch (err) {
        if (isProcessGoneError(err)) continue;
        const code = (err as NodeJS.ErrnoException | undefined)?.code ?? 'error';
        indeterminateReason ??= `proc_fd_stat_unreadable:${code}`;
      }
    }
  }

  if (indeterminateReason !== null) {
    return { status: 'indeterminate', reason: indeterminateReason };
  }
  return { status: 'not_held' };
}
