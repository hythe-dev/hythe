#!/usr/bin/env node
/**
 * Ownership-verified supervised rollback script for `doorbell-trial-claude` (Rev 6 / V5-4).
 *
 * Behavior:
 * 1. Reads the supervisor-owned mode-`0600` `bindingRecordFile` (`readLaunchBindingRecord`).
 *    - If absent and `socketPath` is also absent: no active trial session -> proceeds cleanly.
 *    - If absent while `socketPath` is live: refuses with nonzero exit (unknown owner!).
 * 2. Verifies FULL process ownership BEFORE sending any signal:
 *    - Supervisor PID: same UID, exact matching `supervisorStartTimeTicks` from `/proc/<pid>/stat`,
 *      AND `/proc/<pid>/cmdline` matches `trial-launcher.js` (or `expectedSupervisorToken`) and `agentId`.
 *    - Bound child session PID (if still alive): same UID AND exact matching `sessionStartTimeTicks`
 *      (refuses if PID was reused by an unrelated process!).
 * 3. Sends `SIGTERM` to `supervisorPid` and waits up to `stopTimeoutMs` confirming ALL of:
 *    - Supervisor process exited (or start ticks no longer match),
 *    - Bound session process exited (or start ticks no longer match),
 *    - `bindingRecordFile` removed,
 *    - `socketPath` removed (or not live).
 * 4. If verification fails or shutdown/cleanup times out -> exits nonzero and skips ALL
 *    subsequent config/template removal!
 * 5. ONLY after confirmed shutdown & endpoint/record cleanup, removes explicitly specified
 *    config/template paths (`removePaths`), NEVER deleting `dedupe.json` or the state directory
 *    so permanent no-resend history is preserved by default.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  readLaunchBindingRecord,
  readProcInfo,
  type ProcProcessInfo,
} from './launch-binding.js';
import { expandHomePath } from './secrets.js';

export interface TrialRollbackOptions {
  agentId: string;
  bindingRecordFile: string;
  socketPath?: string;
  /** Paths to remove ONLY AFTER confirmed shutdown & cleanup (never dedupe.json). */
  removePaths?: string[];
  /** Timeout in ms to wait for graceful supervisor/child exit and record/socket cleanup (default: 5000). */
  stopTimeoutMs?: number;
  /** Expected cmdline token identifying the supervisor (default: 'trial-launcher.js'). */
  expectedSupervisorToken?: string;
  /** Optional `/proc` reader override for negative UID/start-time unit tests. */
  readProcFn?: (pid: number) => ProcProcessInfo | null;
}

export interface TrialRollbackResult {
  ok: boolean;
  reason: string;
  stoppedSupervisorPid?: number;
  stoppedSessionPid?: number;
  removedPaths: string[];
}

async function isSocketLive(socketPath: string): Promise<boolean> {
  if (!fs.existsSync(socketPath)) return false;
  return new Promise((resolve) => {
    const sock = net.createConnection({ path: socketPath });
    const timer = setTimeout(() => {
      sock.destroy();
      resolve(true); // conservative: treat timeout as live
    }, 300);
    timer.unref?.();
    sock.once('connect', () => {
      clearTimeout(timer);
      sock.destroy();
      resolve(true);
    });
    sock.once('error', () => {
      clearTimeout(timer);
      sock.destroy();
      resolve(false);
    });
  });
}

export async function runTrialRollback(opts: TrialRollbackOptions): Promise<TrialRollbackResult> {
  const bindingRecordFile = path.resolve(expandHomePath(opts.bindingRecordFile));
  const stopTimeoutMs = Math.max(100, opts.stopTimeoutMs ?? 5_000);
  const expectedToken = opts.expectedSupervisorToken ?? 'trial-launcher.js';
  const readProc = opts.readProcFn ?? readProcInfo;
  const myUid = typeof process.getuid === 'function' ? process.getuid() : -1;

  const recRes = readLaunchBindingRecord(bindingRecordFile);
  if (!recRes.ok) {
    if (recRes.reason === 'launch_binding_record_missing') {
      if (opts.socketPath) {
        const resolvedSock = path.resolve(expandHomePath(opts.socketPath));
        if (await isSocketLive(resolvedSock)) {
          return {
            ok: false,
            reason: 'live_socket_without_binding_record',
            removedPaths: [],
          };
        }
      }
      // No active supervised launch -> safe to remove specified config/template paths.
      const removed = removeConfiguredPaths(opts.removePaths ?? []);
      return { ok: true, reason: 'no_active_launch_cleaned', removedPaths: removed };
    }
    return { ok: false, reason: `invalid_binding_record:${recRes.reason}`, removedPaths: [] };
  }

  const rec = recRes.record;
  if (rec.agentId !== opts.agentId) {
    return { ok: false, reason: 'binding_record_agent_id_mismatch', removedPaths: [] };
  }

  // 1. Verify supervisor process identity (UID + startTimeTicks + cmdline).
  const supInfo = readProc(rec.supervisorPid);
  if (supInfo) {
    if (myUid !== -1 && supInfo.uid !== myUid) {
      return { ok: false, reason: 'supervisor_uid_mismatch', removedPaths: [] };
    }
    if (supInfo.startTimeTicks !== rec.supervisorStartTimeTicks) {
      return { ok: false, reason: 'supervisor_start_time_mismatch', removedPaths: [] };
    }
    const matchesCmd =
      supInfo.cmdline.some((a) => path.basename(a) === expectedToken || a === expectedToken) &&
      supInfo.cmdline.includes(rec.agentId);
    if (!matchesCmd) {
      return { ok: false, reason: 'supervisor_cmdline_mismatch', removedPaths: [] };
    }
  }

  // 2. Verify bound session process identity (if still running: UID + startTimeTicks).
  const sessInfo = readProc(rec.sessionPid);
  if (sessInfo) {
    if (myUid !== -1 && sessInfo.uid !== myUid) {
      return { ok: false, reason: 'session_uid_mismatch', removedPaths: [] };
    }
    if (sessInfo.startTimeTicks !== rec.sessionStartTimeTicks) {
      return { ok: false, reason: 'session_start_time_mismatch', removedPaths: [] };
    }
  }

  // 3. Send graceful SIGTERM to verified supervisor (if alive).
  if (supInfo) {
    try {
      process.kill(rec.supervisorPid, 'SIGTERM');
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== 'ESRCH') {
        return { ok: false, reason: `sigterm_failed:${e.code ?? 'error'}`, removedPaths: [] };
      }
    }
  }

  // 4. Wait until supervisor exited, session exited, binding record removed, AND socket removed.
  const deadline = Date.now() + stopTimeoutMs;
  let cleaned = false;
  while (Date.now() < deadline) {
    const supNow = readProc(rec.supervisorPid);
    const supAlive = supNow !== null && supNow.startTimeTicks === rec.supervisorStartTimeTicks;

    const sessNow = readProc(rec.sessionPid);
    const sessAlive = sessNow !== null && sessNow.startTimeTicks === rec.sessionStartTimeTicks;

    const recExists = fs.existsSync(bindingRecordFile);
    const sockExists = fs.existsSync(rec.socketPath);

    if (!supAlive && !sessAlive && !recExists && !sockExists) {
      cleaned = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 30));
  }

  if (!cleaned) {
    // V5-4: Fail nonzero and DO NOT remove config/template files when shutdown/cleanup failed!
    return {
      ok: false,
      reason: 'shutdown_or_cleanup_timeout',
      removedPaths: [],
    };
  }

  // 5. Confirmed shutdown & cleanup -> safe to remove configured config/template paths.
  const removedPaths = removeConfiguredPaths(opts.removePaths ?? []);
  return {
    ok: true,
    reason: 'rolled_back_cleanly',
    stoppedSupervisorPid: rec.supervisorPid,
    stoppedSessionPid: rec.sessionPid,
    removedPaths,
  };
}

function removeConfiguredPaths(paths: string[]): string[] {
  const removed: string[] = [];
  for (const p of paths) {
    const resolved = path.resolve(expandHomePath(p));
    // Safety guardrail: refuse to delete dedupe.json, dedupe.json.lock, or any directory containing dedupe.json.
    if (path.basename(resolved) === 'dedupe.json' || path.basename(resolved) === 'dedupe.json.lock') {
      continue;
    }
    if (fs.existsSync(resolved)) {
      const stat = fs.lstatSync(resolved);
      if (stat.isDirectory() && fs.existsSync(path.join(resolved, 'dedupe.json'))) {
        continue;
      }
      fs.rmSync(resolved, { recursive: true, force: true });
      removed.push(resolved);
    }
  }
  return removed;
}

function parseArgs(argv: string[]): TrialRollbackOptions {
  let agentId = 'doorbell-trial-claude';
  let bindingRecordFile =
    '~/.local/state/hythe-wsl-direct-doorbell/channels/doorbell-trial-claude.launch.json';
  let socketPath: string | undefined =
    '~/.local/state/hythe-wsl-direct-doorbell/channels/doorbell-trial-claude.sock';
  let stopTimeoutMs = 5_000;
  let expectedSupervisorToken = 'trial-launcher.js';
  const removePaths: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--agent-id' && argv[i + 1]) agentId = argv[++i];
    else if (arg === '--binding-record-file' && argv[i + 1]) bindingRecordFile = argv[++i];
    else if (arg === '--socket' && argv[i + 1]) socketPath = argv[++i];
    else if (arg === '--stop-timeout-ms' && argv[i + 1]) stopTimeoutMs = Number(argv[++i]);
    else if (arg === '--supervisor-token' && argv[i + 1]) expectedSupervisorToken = argv[++i];
    else if (arg === '--remove' && argv[i + 1]) removePaths.push(argv[++i]);
  }

  return {
    agentId,
    bindingRecordFile,
    socketPath,
    removePaths,
    stopTimeoutMs,
    expectedSupervisorToken,
  };
}

const isDirectExec =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('rollback-trial.js') || process.argv[1].endsWith('rollback-trial.ts'));

if (isDirectExec) {
  runTrialRollback(parseArgs(process.argv.slice(2)))
    .then((res) => {
      process.stdout.write(JSON.stringify(res) + '\n');
      process.exit(res.ok ? 0 : 1);
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`rollback-trial fatal: ${msg}\n`);
      process.exit(1);
    });
}
