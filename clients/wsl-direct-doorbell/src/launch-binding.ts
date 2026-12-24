import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withKernelFlockSync } from './os-lock.js';
import { verifyRestrictedSessionArgv } from './trial-enforcement.js';

/**
 * Per-launch binding record owned by `trial-launcher` (mode `0600`, non-symlink).
 *
 * Trust boundary note (N1):
 * Under Linux/POSIX, processes running as the same unprivileged UID share access to that
 * UID's `0600` files and `/proc` entries. This per-launch binding therefore operates within
 * the same-UID local-user trust boundary: it prevents misconfigured/unrestricted launches,
 * stale/reused PIDs, accidental socket collisions, and rogue peers that do not possess the
 * ephemeral per-launch secret or restricted parent-process lineage. It is NOT a kernel
 * security boundary against malicious code already executing as the same UID.
 */
export interface LaunchBindingRecord {
  version: 1;
  launchId: string;
  agentId: string;
  trialBundleHash: string;
  /** Ephemeral 256-bit hex secret generated per launch for mutual request/response HMAC. */
  sessionSecret: string;
  socketPath: string;
  supervisorPid: number;
  /** Kernel start time in clock ticks from `/proc/<supervisorPid>/stat` field 22 (for rollback ownership verification — V5-4). */
  supervisorStartTimeTicks: string;
  sessionPid: number;
  /** Kernel start time in clock ticks from `/proc/<sessionPid>/stat` field 22 (blocks PID reuse). */
  sessionStartTimeTicks: string;
  /** Resolved realpath of the spawned session binary (e.g. `/home/.../claude/versions/2.1.357`). */
  expectedSessionExe: string;
  settingsFile: string;
  mcpConfigFile: string;
  createdAt: string;
}

export interface ProcProcessInfo {
  pid: number;
  ppid: number;
  startTimeTicks: string;
  uid: number;
  exeRealpath: string | null;
  cmdline: string[];
}

export interface AtomicWriteFsOps {
  writeFileSync?: typeof fs.writeFileSync;
  fsyncSync?: typeof fs.fsyncSync;
  renameSync?: typeof fs.renameSync;
  chmodSync?: typeof fs.chmodSync;
  /** Optional kernel-flock overrides (e.g. missing/failing helper or short contention timeout for V7-4 tests). */
  flockOpts?: { timeoutMs?: number; flockBin?: string };
}

export interface FileInodeIdentity {
  dev: number;
  ino: number;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function timingSafeHexEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Computes request HMAC over method, path, nonce, and SHA-256 of the raw body bytes.
 */
export function computeChannelRequestHmac(
  sessionSecret: string,
  method: string,
  urlPath: string,
  nonce: string,
  rawBody: string,
): string {
  const bodyHash = crypto.createHash('sha256').update(rawBody, 'utf8').digest('hex');
  return crypto
    .createHmac('sha256', sessionSecret)
    .update(`req:${method}:${urlPath}:${nonce}:${bodyHash}`, 'utf8')
    .digest('hex');
}

/**
 * Computes response HMAC over the client's nonce, HTTP status code, and exact raw response bytes.
 * Proves the peer actually holds the supervisor's ephemeral `sessionSecret` (mutual auth — N1).
 */
export function computeChannelResponseHmac(
  sessionSecret: string,
  nonce: string,
  statusCode: number,
  rawResponseBody: string,
): string {
  const bodyHash = crypto.createHash('sha256').update(rawResponseBody, 'utf8').digest('hex');
  return crypto
    .createHmac('sha256', sessionSecret)
    .update(`res:${nonce}:${statusCode}:${bodyHash}`, 'utf8')
    .digest('hex');
}

/**
 * Reads `/proc/<pid>` metadata on Linux (ppid, kernel start_time ticks, real UID, exe realpath, cmdline).
 * Returns null if the process does not exist or `/proc` cannot be parsed cleanly.
 */
export function readProcInfo(pid: number): ProcProcessInfo | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const procBase = `/proc/${pid}`;
  try {
    const statRaw = fs.readFileSync(`${procBase}/stat`, 'utf8');
    const closeIdx = statRaw.lastIndexOf(')');
    if (closeIdx === -1) return null;
    const afterComm = statRaw.slice(closeIdx + 2).trim().split(/\s+/);
    const state = afterComm[0];
    if (state === 'Z' || state === 'X') return null;
    const ppid = Number(afterComm[1]);
    const startTimeTicks = afterComm[19];
    if (!Number.isInteger(ppid) || !startTimeTicks || !/^\d+$/.test(startTimeTicks)) {
      return null;
    }

    const statusRaw = fs.readFileSync(`${procBase}/status`, 'utf8');
    const uidLine = statusRaw.split('\n').find((l) => l.startsWith('Uid:'));
    if (!uidLine) return null;
    const uidParts = uidLine.replace(/^Uid:\s*/, '').trim().split(/\s+/);
    const uid = Number(uidParts[0]);
    if (!Number.isInteger(uid)) return null;

    const cmdlineBuf = fs.readFileSync(`${procBase}/cmdline`);
    const cmdline = cmdlineBuf.toString('utf8').split('\0');
    if (cmdline.length > 0 && cmdline[cmdline.length - 1] === '') {
      cmdline.pop();
    }

    let exeRealpath: string | null = null;
    try {
      exeRealpath = fs.realpathSync(`${procBase}/exe`);
    } catch {
      exeRealpath = null;
    }

    return { pid, ppid, startTimeTicks, uid, exeRealpath, cmdline };
  } catch {
    return null;
  }
}

/**
 * Verifies that `childPid` is an actual OS descendant of `expectedAncestorPid` (within
 * `maxHops` parent links, allowing intermediate wrappers like `/usr/bin/env`) AND that
 * the ancestor's kernel start-time ticks match `expectedAncestorStartTicks` (blocking PID reuse).
 */
export function verifyProcessLineage(
  childPid: number,
  expectedAncestorPid: number,
  expectedAncestorStartTicks: string,
  maxHops: number = 6,
): { ok: boolean; reason?: string; childInfo?: ProcProcessInfo } {
  const childInfo = readProcInfo(childPid);
  if (!childInfo) {
    return { ok: false, reason: 'child_proc_unreadable' };
  }
  const myUid = typeof process.getuid === 'function' ? process.getuid() : childInfo.uid;
  if (childInfo.uid !== myUid) {
    return { ok: false, reason: 'child_proc_wrong_uid' };
  }

  let cursor: ProcProcessInfo | null = childInfo;
  const visited = new Set<number>([childPid]);
  for (let hop = 0; hop < maxHops; hop++) {
    if (!cursor || cursor.ppid <= 1) {
      return { ok: false, reason: 'ancestor_not_in_lineage' };
    }
    if (visited.has(cursor.ppid)) {
      return { ok: false, reason: 'proc_lineage_cycle' };
    }
    visited.add(cursor.ppid);
    const parent = readProcInfo(cursor.ppid);
    if (!parent) {
      return { ok: false, reason: 'parent_proc_unreadable' };
    }
    if (parent.uid !== myUid) {
      return { ok: false, reason: 'parent_proc_wrong_uid' };
    }
    if (parent.pid === expectedAncestorPid) {
      if (parent.startTimeTicks !== expectedAncestorStartTicks) {
        return { ok: false, reason: 'session_pid_reused_starttime_mismatch' };
      }
      return { ok: true, childInfo };
    }
    cursor = parent;
  }

  return { ok: false, reason: 'ancestor_exceeded_max_hops' };
}

/**
 * Independently verifies via `/proc/<sessionPid>` that the bound session process is alive,
 * owned by the current UID, matches `sessionStartTimeTicks` (no PID reuse), has a readable
 * resolved `/proc/<sessionPid>/exe` matching `expectedExe` (fail-closed on unreadable exe or
 * unresolvable expected exe — R4), and carries ALL required restricted CLI flags in its
 * kernel `/proc/<sessionPid>/cmdline` (N1).
 */
export function verifyRestrictedSessionProcess(
  record: LaunchBindingRecord,
  expectedSessionExeOverride?: string,
  readProcFn: (pid: number) => ProcProcessInfo | null = readProcInfo,
): { ok: boolean; reason?: string; detail?: string } {
  const info = readProcFn(record.sessionPid);
  if (!info) {
    return { ok: false, reason: 'session_process_dead_or_missing', detail: 'proc_missing' };
  }
  const myUid = typeof process.getuid === 'function' ? process.getuid() : info.uid;
  if (info.uid !== myUid) {
    return { ok: false, reason: 'session_process_wrong_uid', detail: 'uid_mismatch' };
  }
  if (info.startTimeTicks !== record.sessionStartTimeTicks) {
    return {
      ok: false,
      reason: 'session_process_pid_reused',
      detail: 'starttime_ticks_mismatch',
    };
  }

  // R4: Resolve expected executable with bounded refusal; NEVER skip executable check if unreadable!
  let expectedExe: string;
  try {
    const rawExpected = expectedSessionExeOverride ?? record.expectedSessionExe;
    if (!rawExpected || typeof rawExpected !== 'string') {
      return {
        ok: false,
        reason: 'expected_executable_unresolvable',
        detail: 'missing_expected_session_exe',
      };
    }
    expectedExe = fs.realpathSync(rawExpected);
  } catch {
    return {
      ok: false,
      reason: 'expected_executable_unresolvable',
      detail: 'failed_to_resolve_expected_session_exe',
    };
  }

  if (!info.exeRealpath) {
    return {
      ok: false,
      reason: 'session_executable_unreadable',
      detail: 'proc_exe_unreadable',
    };
  }
  if (info.exeRealpath !== expectedExe) {
    return {
      ok: false,
      reason: 'session_executable_mismatch',
      detail: `expected_${path.basename(expectedExe)}_got_${path.basename(info.exeRealpath)}`,
    };
  }

  const argvCheck = verifyRestrictedSessionArgv(info.cmdline, {
    settingsFile: record.settingsFile,
    mcpConfigFile: record.mcpConfigFile,
  });
  if (!argvCheck.valid) {
    return {
      ok: false,
      reason: 'session_cmdline_not_restricted',
      detail: argvCheck.errors[0] ?? 'restricted_flags_missing',
    };
  }

  return { ok: true };
}

/**
 * Reads and validates a supervisor-owned mode-`0600` non-symlink launch binding record.
 */
export function readLaunchBindingRecord(
  filePath: string,
): { ok: true; record: LaunchBindingRecord } | { ok: false; reason: string; detail: string } {
  const resolved = path.resolve(filePath);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(resolved);
  } catch {
    return {
      ok: false,
      reason: 'launch_binding_record_missing',
      detail: 'no_active_restricted_session_launch_record',
    };
  }
  if (st.isSymbolicLink()) {
    return {
      ok: false,
      reason: 'launch_binding_record_symlink',
      detail: 'binding_record_must_not_be_symlink',
    };
  }
  if (!st.isFile()) {
    return {
      ok: false,
      reason: 'launch_binding_record_not_file',
      detail: 'binding_record_must_be_regular_file',
    };
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    return {
      ok: false,
      reason: 'launch_binding_record_wrong_owner',
      detail: 'binding_record_owner_mismatch',
    };
  }
  if ((st.mode & 0o077) !== 0) {
    return {
      ok: false,
      reason: 'launch_binding_record_unsafe_permissions',
      detail: `mode_0${(st.mode & 0o777).toString(8)}_not_0600`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch {
    return {
      ok: false,
      reason: 'launch_binding_record_invalid_json',
      detail: 'failed_to_parse_binding_record',
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      reason: 'launch_binding_record_invalid_shape',
      detail: 'binding_record_not_object',
    };
  }

  const r = parsed;
  if (
    r.version !== 1 ||
    typeof r.launchId !== 'string' ||
    !r.launchId ||
    typeof r.agentId !== 'string' ||
    !r.agentId ||
    typeof r.trialBundleHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(r.trialBundleHash) ||
    typeof r.sessionSecret !== 'string' ||
    !/^[a-f0-9]{64}$/.test(r.sessionSecret) ||
    typeof r.socketPath !== 'string' ||
    !r.socketPath ||
    typeof r.supervisorPid !== 'number' ||
    !Number.isInteger(r.supervisorPid) ||
    typeof r.supervisorStartTimeTicks !== 'string' ||
    !/^\d+$/.test(r.supervisorStartTimeTicks) ||
    typeof r.sessionPid !== 'number' ||
    !Number.isInteger(r.sessionPid) ||
    typeof r.sessionStartTimeTicks !== 'string' ||
    !/^\d+$/.test(r.sessionStartTimeTicks) ||
    typeof r.expectedSessionExe !== 'string' ||
    !r.expectedSessionExe ||
    typeof r.settingsFile !== 'string' ||
    typeof r.mcpConfigFile !== 'string' ||
    typeof r.createdAt !== 'string'
  ) {
    return {
      ok: false,
      reason: 'launch_binding_record_invalid_fields',
      detail: 'missing_or_invalid_binding_record_fields',
    };
  }

  return { ok: true, record: r as unknown as LaunchBindingRecord };
}

function bindingRecordFlockPath(resolvedFilePath: string): string {
  return `${resolvedFilePath}.flock`;
}

/**
 * Removes `filePath` ONLY if it still points to `ownedInode` (`dev`, `ino`) AND
 * (if readable) carries `expectedLaunchId`, serialized under a kernel `flock(2)` on
 * `${filePath}.flock` so a concurrent replacement launch calling `writeLaunchBindingRecordAtomic`
 * CANNOT publish between the final identity check and `unlinkSync` (V5-5 + V6-4).
 */
export function removeOwnedBindingRecordIfMatching(
  filePath: string,
  expectedLaunchId: string,
  ownedInode: FileInodeIdentity | null,
  opts: {
    /** Optional deterministic test hook invoked AFTER identity check and BEFORE unlinkSync while kernel flock is held (V6-4). */
    afterCheckBeforeUnlinkHook?: () => void;
    /** Internal flag when caller already holds `${resolved}.flock`. */
    _alreadyHoldingFlock?: boolean;
  } = {},
): void {
  const resolved = path.resolve(filePath);
  const runBody = (): void => {
    try {
      const st = fs.lstatSync(resolved);
      if (!st.isFile() || st.isSymbolicLink()) return;
      if (ownedInode && (st.dev !== ownedInode.dev || st.ino !== ownedInode.ino)) {
        return; // replaced by a different launch!
      }
      const current = readLaunchBindingRecord(resolved);
      if (current.ok && current.record.launchId !== expectedLaunchId) {
        return; // belongs to a different launch!
      }
      if (opts.afterCheckBeforeUnlinkHook) {
        opts.afterCheckBeforeUnlinkHook();
      }
      fs.unlinkSync(resolved);
    } catch {
      // already removed
    }
  };

  if (opts._alreadyHoldingFlock) {
    runBody();
    return;
  }

  // If the file does not exist at all, avoid creating a guard inode unnecessarily.
  if (!fs.existsSync(resolved)) {
    return;
  }

  withKernelFlockSync(bindingRecordFlockPath(resolved), runBody);
}

/**
 * Atomically writes a mode-`0600` launch binding record (`tmp` + `fsync` + `chmod 0600` + `rename`)
 * serialized under a kernel `flock(2)` on `${filePath}.flock`, returning the published `(dev, ino)`
 * (R1 + V5-5 + V6-4).
 * On ANY failure — including a post-rename error — removes ONLY this launch's temp file or
 * published inode while STILL holding the kernel flock (never racing a replacement launch!).
 */
export function writeLaunchBindingRecordAtomic(
  filePath: string,
  record: LaunchBindingRecord,
  fsOps: AtomicWriteFsOps = {},
): FileInodeIdentity {
  const writeFn = fsOps.writeFileSync ?? fs.writeFileSync;
  const fsyncFn = fsOps.fsyncSync ?? fs.fsyncSync;
  const renameFn = fsOps.renameSync ?? fs.renameSync;
  const chmodFn = fsOps.chmodSync ?? fs.chmodSync;

  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);

  const tmpPath = `${resolved}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  let fd: number | null = null;
  let renamed = false;
  let ownInode: FileInodeIdentity | null = null;

  // V7-4: Single outer try/finally covers temp preparation, kernel-flock acquisition, AND
  // publication so ANY failure (including missing/failing flock helper or lock timeout) ALWAYS
  // cleans this call's secret-bearing temp file while preserving replacement ownership protections!
  try {
    // 1. Prepare and fsync private temp file BEFORE acquiring publication flock.
    fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
    writeFn(fd, JSON.stringify(record, null, 2) + '\n', 'utf8');
    fsyncFn(fd);
    fs.closeSync(fd);
    fd = null;

    // Ensure 0600 permissions BEFORE publishing and record our exact (dev, ino).
    fs.chmodSync(tmpPath, 0o600);
    const tmpStat = fs.lstatSync(tmpPath);
    ownInode = { dev: tmpStat.dev, ino: tmpStat.ino };

    // 2. Serialize rename + final chmod + post-rename failure cleanup under kernel flock (V6-4).
    return withKernelFlockSync(
      bindingRecordFlockPath(resolved),
      () => {
        try {
          renameFn(tmpPath, resolved);
          renamed = true;

          // Final permission confirmation (if this throws, catch cleans ONLY ownInode while still holding flock!).
          chmodFn(resolved, 0o600);
          return ownInode!;
        } catch (err) {
          if (renamed && ownInode) {
            // V5-5 + V6-4: Post-rename failure -> remove ONLY ownInode while still holding kernel flock.
            removeOwnedBindingRecordIfMatching(resolved, record.launchId, ownInode, {
              _alreadyHoldingFlock: true,
            });
          }
          throw err;
        }
      },
      fsOps.flockOpts,
    );
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error during cleanup
      }
    }
    if (!renamed) {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // ignore temp cleanup error
      }
    }
  }
}
