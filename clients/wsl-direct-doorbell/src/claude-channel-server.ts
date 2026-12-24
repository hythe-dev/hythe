#!/usr/bin/env node
/**
 * Dedicated Claude Code MCP Channel Server (`hythe-doorbell-channel`) for the
 * restricted trial lane (`doorbell-trial-claude`) — Rev 5 (N1–N5 + R2 + R3 hardened).
 *
 * Security & Lifecycle Guarantees:
 * - N1 + R2 (Per-launch restricted-session lineage + bounded fail-closed startup barrier):
 *   - Waits in a bounded fail-closed loop (`bindingWaitTimeoutMs`, default 5000 ms) for the
 *     supervisor-owned mode-0600 `bindingRecordFile` matching THIS launch's `expectedLaunchId`
 *     (`HYTHE_LAUNCH_ID`) AND THIS process's real OS parent lineage (`/proc/self/stat` ->
 *     `sessionPid` with matching `sessionStartTimeTicks`). Never accepts an unrelated old record.
 *   - Independently verifies `/proc/<sessionPid>/cmdline` (restricted flags, zero bypass/hook/plugin
 *     flags) and resolved `/proc/<sessionPid>/exe` (fail closed if unreadable — R4).
 *   - Authenticates EVERY HTTP request AND signs EVERY HTTP response via mutual HMAC-SHA256
 *     over a fresh caller nonce and raw body bytes using the ephemeral per-launch `sessionSecret`.
 * - N2 (Strict MCP lifecycle + EOF/error revocation + backpressure):
 *   - State machine: `uninitialized` -> `initializing` (on `initialize`) -> `ready`
 *     (ONLY on `notifications/initialized` after `initialize`) -> `closed`.
 *   - Revokes readiness and closes the Unix socket immediately on MCP stdin `end`/`close`/`error`
 *     or stdout `close`/`error`.
 *   - Handles stdout write errors and backpressure (`write() === false`) with a bounded drain
 *     timeout, returning 502/504 (`uncertain: true`) so the doorbell marks `unclear` and never resends.
 * - N3 + R3 + V6-3 + V6-4 (OS-backed kernel-`flock(2)` socket ownership):
 *   - Serializes stale-socket liveness probing, stale unlink, and atomic `bind` -> `chmod 0600`
 *     -> `linkSync` publication under a Linux kernel-released `flock(2)` guard inode
 *     (`.${basename}.lock.flock`) paired with atomic `linkSync` metadata (`.${basename}.lock`)
 *     so concurrent independent OS processes can NEVER race check-then-unlink and an alive
 *     paused publisher can NEVER lose ownership (no timestamp/grace-period guessing).
 *   - Tracks `(dev, ino)` of its own created socket; `stop()` unlinks ONLY if `(dev, ino)` matches.
 * - N4 (Server-constructed canonical fixed ring line):
 *   - Builds notification text strictly from validated `messageId`/`sender` plus immutable
 *     server-side `READ_AND_REPLY_ONLY_LIMITS`; rejects any caller-supplied trailing text (`400`).
 * - N5 (Malformed payload resilience):
 *   - Validates non-null plain object shapes and field types for all HTTP and MCP JSON inputs
 *     and returns bounded errors without crashing.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { READ_AND_REPLY_ONLY_LIMITS } from './config.js';
import {
  computeChannelRequestHmac,
  computeChannelResponseHmac,
  isPlainObject,
  readLaunchBindingRecord,
  readProcInfo,
  timingSafeHexEqual,
  verifyProcessLineage,
  verifyRestrictedSessionProcess,
  type LaunchBindingRecord,
} from './launch-binding.js';
import {
  acquireKernelFlock,
  scanOpenFileHolders,
  type KernelFlockHandle,
} from './os-lock.js';
import { expandHomePath } from './secrets.js';
import { loadAndVerifyTrialLaneBundle, TRIAL_CHANNEL_SERVER_NAME } from './trial-enforcement.js';
import type { TrialBundlePaths } from './types.js';

const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:-]+$/;
const SAFE_NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;

export type McpLifecycleState =
  | 'uninitialized'
  | 'initializing_pending_write'
  | 'initializing'
  | 'ready'
  | 'closed';

export interface ClaudeChannelServerOptions {
  agentId: string;
  socketPath: string;
  bindingRecordFile: string;
  trialBundle: TrialBundlePaths;
  /** Expected launchId passed by `TrialLaneLauncher` via `HYTHE_LAUNCH_ID` (blocks stale records — R2). */
  expectedLaunchId?: string;
  /** Bounded wait in ms for matching launch binding record to appear on disk (default: 5000 — R2). */
  bindingWaitTimeoutMs?: number;
  input?: Readable;
  output?: Writable;
  /** Optional busy-state provider (for isolated tests simulating backpressure/busy). */
  isBusy?: () => boolean;
  /** Bounded timeout in ms when waiting for stdout backpressure drain (default: 2000). */
  writeTimeoutMs?: number;
  /** Optional test hook invoked immediately after stale liveness probe inside the lock (for R3 concurrency tests). */
  afterLivenessProbeHook?: () => Promise<void> | void;
  /** Optional wait timeout in ms when waiting for another live process to release the socket publish lock (default: 4000ms). */
  socketLockTimeoutMs?: number;
}

export interface ChannelStatusPayload {
  agentId: string;
  serverName: string;
  protocol: 'claude/channel';
  launchId: string;
  sessionPid: number;
  channelPid: number;
  mcpState: McpLifecycleState;
  mcpInitialized: boolean;
  permissionRelayEnabled: false;
  toolsExposed: 0;
  trialBundleHash: string;
  busy: boolean;
}

/**
 * Builds the exact canonical fixed ring notification text on the server side (N4).
 * Never accepts arbitrary caller-supplied limits or trailing prompts.
 */
export function buildCanonicalChannelRingLine(messageId: string, sender: string): string {
  if (!SAFE_TOKEN_RE.test(messageId) || !SAFE_TOKEN_RE.test(sender)) {
    throw new Error('Invalid messageId or sender token');
  }
  return `[HYTHE RING] messageId=${messageId} from=${sender} — read it on Hythe, reply on Hythe citing ${messageId}. ${READ_AND_REPLY_ONLY_LIMITS}`;
}

export function isValidFixedRingLine(
  line: string,
  expectedMessageId?: string,
  expectedSender?: string,
): boolean {
  if (typeof line !== 'string' || !expectedMessageId || !expectedSender) return false;
  if (!SAFE_TOKEN_RE.test(expectedMessageId) || !SAFE_TOKEN_RE.test(expectedSender)) return false;
  return line === buildCanonicalChannelRingLine(expectedMessageId, expectedSender);
}

/**
 * Conservative Unix socket liveness probe (N3 + D4):
 * - Returns `'live'` if a server accepts a connection on `socketPath`.
 * - Returns `'stale'` ONLY on `ECONNREFUSED`.
 * - Returns `'missing'` on `ENOENT` (distinct from stale — skip unlink).
 * - Returns `'error'` on any unexpected error or timeout (caller MUST fail closed).
 */
export async function probeUnixSocketLiveness(
  socketPath: string,
  timeoutMs: number = 400,
): Promise<'live' | 'stale' | 'missing' | 'error'> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result: 'live' | 'stale' | 'missing' | 'error') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      resolve(result);
    };

    const sock = net.createConnection({ path: socketPath });
    const timer = setTimeout(() => done('error'), timeoutMs);
    timer.unref?.();

    sock.once('connect', () => done('live'));
    sock.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED') {
        done('stale');
      } else if (err.code === 'ENOENT') {
        done('missing');
      } else {
        done('error');
      }
    });
  });
}

/**
 * OS-backed crash-safe exclusive per-socket publication lock (V5-2 + V6-3 + V6-4):
 * - Coordinates ALL inspection, stale recovery, atomic `linkSync` metadata publication,
 *   socket probing/binding, and lock release under a Linux kernel-released `flock(2)` guard
 *   inode (`${lockPath}.flock`, persistent mode `0600`, never unlinked).
 * - Never treats a file timestamp/grace period as proof of death (V6-3):
 *   - While any live process holds the kernel `flock`, contenders wait cleanly (never stealing).
 *   - If an external/legacy incomplete lock exists without `flock`, inspects `/proc/<pid>/fd/*`
 *     (`findOpenFileHolderPid`) and refuses to touch it if ANY live same-UID process holds that
 *     inode open; recovers immediately ONLY if zero live processes hold it open (e.g. `SIGKILL`ed).
 * - Because recovery, publication, and release are strictly serialized by kernel `LOCK_EX`,
 *   independent OS processes can NEVER race check-then-unlink against a concurrent replacement (V6-4).
 */
export async function withExclusiveSocketPublishLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  opts: {
    timeoutMs?: number;
    fsOps?: { writeFileSync?: typeof fs.writeFileSync; fsyncSync?: typeof fs.fsyncSync };
    procRoot?: string;
  } = {},
): Promise<T> {
  const timeoutMs = Math.max(50, opts.timeoutMs ?? 4_000);
  const resolvedLockPath = path.resolve(lockPath);
  const flockGuardPath = `${resolvedLockPath}.flock`;
  const dir = path.dirname(resolvedLockPath);
  const myUid = typeof process.getuid === 'function' ? process.getuid() : -1;

  const selfProc = readProcInfo(process.pid);
  const lockPayload =
    JSON.stringify({
      pid: process.pid,
      startTimeTicks: selfProc?.startTimeTicks ?? '',
      createdAt: Date.now(),
    }) + '\n';

  const writeFn = opts.fsOps?.writeFileSync ?? fs.writeFileSync;
  const fsyncFn = opts.fsOps?.fsyncSync ?? fs.fsyncSync;

  // 1. Write & fsync complete owner JSON into a private temp file BEFORE acquiring kernel flock (V5-2).
  const tmpLockPath = path.join(
    dir,
    `.sock-locktmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  let fd: number | null = null;
  let tmpInode: { dev: number; ino: number };
  try {
    fd = fs.openSync(
      tmpLockPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o600,
    );
    writeFn(fd, lockPayload, 'utf8');
    fsyncFn(fd);
    fs.closeSync(fd);
    fd = null;
    fs.chmodSync(tmpLockPath, 0o600);
    const tmpStat = fs.lstatSync(tmpLockPath);
    tmpInode = { dev: tmpStat.dev, ino: tmpStat.ino };
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (fs.existsSync(tmpLockPath)) fs.unlinkSync(tmpLockPath);
    } catch {
      // ignore
    }
    throw err;
  }

  const deadline = Date.now() + timeoutMs;
  let kernelLock: KernelFlockHandle | null = null;
  let ownedLockInode: { dev: number; ino: number } | null = null;

  try {
    while (Date.now() < deadline) {
      const candidateKernelLock = acquireKernelFlock(flockGuardPath, { nonBlocking: true });
      if (!candidateKernelLock) {
        // Another live OS process holds the kernel flock -> wait cleanly, NEVER steal!
        await new Promise((r) => setTimeout(r, 20));
        continue;
      }

      // Holding kernel LOCK_EX: inspect/recover/publish atomically under kernel exclusion (V6-4).
      let acquired = false;
      let externalHolderAlive = false;
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            fs.linkSync(tmpLockPath, resolvedLockPath);
            ownedLockInode = tmpInode;
            kernelLock = candidateKernelLock;
            acquired = true;
            break;
          } catch (err) {
            const e = err as NodeJS.ErrnoException;
            if (e.code !== 'EEXIST') throw err;
          }

          let st: fs.Stats;
          try {
            st = fs.lstatSync(resolvedLockPath);
          } catch (err) {
            const e = err as NodeJS.ErrnoException;
            if (e.code === 'ENOENT') continue;
            throw err;
          }
          if (!st.isFile() || st.isSymbolicLink() || (myUid !== -1 && st.uid !== myUid)) {
            throw new Error(`Unsafe socket publish lock path: ${resolvedLockPath}`);
          }

          let parsedValid = false;
          let holderPid = -1;
          let holderTicks = '';
          try {
            const raw = fs.readFileSync(resolvedLockPath, 'utf8');
            if (raw.trim().length > 0) {
              const parsed = JSON.parse(raw) as { pid?: unknown; startTimeTicks?: unknown };
              if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
                holderPid = parsed.pid;
                holderTicks = typeof parsed.startTimeTicks === 'string' ? parsed.startTimeTicks : '';
                parsedValid = true;
              }
            }
          } catch {
            parsedValid = false;
          }

          if (parsedValid) {
            const holder = readProcInfo(holderPid);
            const holderDead = !holder || (holderTicks && holder.startTimeTicks !== holderTicks);
            if (!holderDead) {
              externalHolderAlive = true;
              break;
            }
            // Confirmed dead/reused PID while holding kernel LOCK_EX -> safe serialized unlink.
            fs.unlinkSync(resolvedLockPath);
            continue;
          }

          // External/legacy incomplete lock (without flock): NEVER use timestamp/grace as proof of death (V6-3),
          // AND NEVER treat unreadable `/proc` metadata (e.g. PR_SET_DUMPABLE=0 EACCES) as abandonment (V7-1)!
          const scan = scanOpenFileHolders(st.dev, st.ino, { procRoot: opts.procRoot });
          if (scan.status === 'held') {
            externalHolderAlive = true;
            break;
          }
          if (scan.status === 'indeterminate') {
            throw new Error(
              `Refusing to reclaim incomplete socket publish lock with indeterminate holder visibility (${scan.reason}): ${resolvedLockPath}`,
            );
          }

          // Complete negative scan: no kernel flock AND all live same-UID processes verified not holding inode open.
          fs.unlinkSync(resolvedLockPath);
        }
      } catch (err) {
        candidateKernelLock.release();
        throw err;
      }

      if (acquired) {
        break;
      }

      // Release kernel flock before waiting for live external holder to finish!
      candidateKernelLock.release();
      if (externalHolderAlive) {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmpLockPath)) fs.unlinkSync(tmpLockPath);
    } catch {
      // ignore
    }
  }

  if (!ownedLockInode || !kernelLock) {
    throw new Error(`Timed out acquiring exclusive socket publish lock: ${resolvedLockPath}`);
  }

  try {
    return await fn();
  } finally {
    try {
      // Unlink our metadata ONLY while still holding kernel LOCK_EX (V6-4).
      const st = fs.lstatSync(resolvedLockPath);
      if (st.dev === ownedLockInode.dev && st.ino === ownedLockInode.ino) {
        fs.unlinkSync(resolvedLockPath);
      }
    } catch {
      // ignore
    } finally {
      kernelLock.release();
    }
  }
}

export class ClaudeChannelMcpServer {
  private readonly opts: ClaudeChannelServerOptions;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly writeTimeoutMs: number;
  private readonly bindingWaitTimeoutMs: number;
  private bindingRecord: LaunchBindingRecord | null = null;
  private trialBundleHash = '';
  private mcpState: McpLifecycleState = 'uninitialized';
  private httpServer: http.Server | null = null;
  private ownedSocketInode: { dev: number; ino: number } | null = null;
  private readonly activeWriteAbortCallbacks = new Set<() => void>();
  private stdinBuffer = '';
  private started = false;
  private stopping = false;

  constructor(opts: ClaudeChannelServerOptions) {
    if (!opts.agentId || !SAFE_TOKEN_RE.test(opts.agentId)) {
      throw new Error(`Invalid channel agentId: ${opts.agentId}`);
    }
    this.opts = {
      ...opts,
      socketPath: path.resolve(expandHomePath(opts.socketPath)),
      bindingRecordFile: path.resolve(expandHomePath(opts.bindingRecordFile)),
      trialBundle: {
        settingsFile: path.resolve(expandHomePath(opts.trialBundle.settingsFile)),
        mcpConfigFile: path.resolve(expandHomePath(opts.trialBundle.mcpConfigFile)),
        launchScriptFile: path.resolve(expandHomePath(opts.trialBundle.launchScriptFile)),
      },
    };
    this.input = opts.input ?? process.stdin;
    this.output = opts.output ?? process.stdout;
    this.writeTimeoutMs = opts.writeTimeoutMs ?? 2_000;
    this.bindingWaitTimeoutMs = opts.bindingWaitTimeoutMs ?? 5_000;
  }

  public getBundleHash(): string {
    return this.trialBundleHash;
  }

  public getMcpState(): McpLifecycleState {
    return this.mcpState;
  }

  public isMcpInitialized(): boolean {
    return this.mcpState === 'ready';
  }

  /**
   * R2 bounded fail-closed wait for THIS launch's binding record.
   * Rejects unrelated/older records via BOTH `expectedLaunchId` (when set) AND real OS
   * parent-process lineage (`verifyProcessLineage` + `verifyRestrictedSessionProcess`).
   */
  private async waitForMatchingLaunchBindingRecord(): Promise<LaunchBindingRecord> {
    const expectedLaunchId = this.opts.expectedLaunchId;
    const deadline = Date.now() + Math.max(0, this.bindingWaitTimeoutMs);
    let lastReason = 'launch_binding_record_missing';

    while (true) {
      const recRes = readLaunchBindingRecord(this.opts.bindingRecordFile);
      if (!recRes.ok) {
        lastReason = `${recRes.reason} (${recRes.detail})`;
      } else {
        const record = recRes.record;
        if (expectedLaunchId && record.launchId !== expectedLaunchId) {
          // Unrelated older record still on disk — NEVER accept it; keep waiting for our launchId!
          lastReason = `stale_or_unrelated_launch_id (expected ${expectedLaunchId})`;
        } else if (
          record.agentId !== this.opts.agentId ||
          record.trialBundleHash !== this.trialBundleHash ||
          path.resolve(record.socketPath) !== this.opts.socketPath
        ) {
          lastReason = 'launch_binding_record_agent_bundle_or_socket_mismatch';
        } else {
          const lineage = verifyProcessLineage(
            process.pid,
            record.sessionPid,
            record.sessionStartTimeTicks,
          );
          if (!lineage.ok) {
            lastReason = `parent lineage verification failed (${lineage.reason})`;
          } else {
            const procCheck = verifyRestrictedSessionProcess(record);
            if (!procCheck.ok) {
              // Restricted session check failed against our own live parent -> fail immediately (not transient).
              throw new Error(
                `Refusing to start ${TRIAL_CHANNEL_SERVER_NAME}: restricted session check failed (${procCheck.reason}: ${procCheck.detail})`,
              );
            }
            return record;
          }
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `Refusing to start ${TRIAL_CHANNEL_SERVER_NAME}: ${lastReason}`,
        );
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  public async start(): Promise<void> {
    if (this.started) return;

    // 1. Validate local restricted trial bundle (rejects hooks, plugins, bypass flags, extra MCPs).
    const bundleCheck = loadAndVerifyTrialLaneBundle(this.opts.trialBundle, this.opts.agentId);
    if (!bundleCheck.valid || !bundleCheck.bundleHash) {
      throw new Error(
        `Refusing to start ${TRIAL_CHANNEL_SERVER_NAME}: invalid trial bundle (${bundleCheck.errors.join('; ')})`,
      );
    }
    this.trialBundleHash = bundleCheck.bundleHash;

    // 2. Bounded fail-closed wait for THIS launch's binding record & OS parent lineage (N1 + R2).
    this.bindingRecord = await this.waitForMatchingLaunchBindingRecord();

    // 3. Prepare owner-only (0700) parent directory and serialize stale recovery + publication (N3 + R3).
    const sockDir = path.dirname(this.opts.socketPath);
    fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(sockDir, 0o700);
    const lockPath = path.join(sockDir, `.${path.basename(this.opts.socketPath)}.lock`);

    await withExclusiveSocketPublishLock(
      lockPath,
      async () => {
      if (fs.existsSync(this.opts.socketPath)) {
        const probedStat = fs.lstatSync(this.opts.socketPath);
        if (!probedStat.isSocket()) {
          throw new Error(
            `Channel socket path exists and is not a Unix socket: ${this.opts.socketPath}`,
          );
        }
        if (typeof process.getuid === 'function' && probedStat.uid !== process.getuid()) {
          throw new Error(`Channel socket path is owned by another UID: ${this.opts.socketPath}`);
        }
        const liveness = await probeUnixSocketLiveness(this.opts.socketPath);
        if (this.opts.afterLivenessProbeHook) {
          await this.opts.afterLivenessProbeHook();
        }
        if (liveness === 'live') {
          throw new Error(`Refusing to replace live channel socket at ${this.opts.socketPath}`);
        }
        if (liveness === 'error') {
          throw new Error(
            `Refusing to unlink existing socket with indeterminate liveness at ${this.opts.socketPath}`,
          );
        }
        // D4: Skip unlink on `missing` (ENOENT). On `stale` (ECONNREFUSED), verify the pathname
        // STILL refers to the exact `(dev, ino)` probed before unlinking; abandon if it changed!
        if (liveness === 'stale') {
          let recheck: fs.Stats | null = null;
          try {
            recheck = fs.lstatSync(this.opts.socketPath);
          } catch (err) {
            const e = err as NodeJS.ErrnoException;
            if (e.code !== 'ENOENT') throw err;
          }
          if (recheck) {
            if (
              !recheck.isSocket() ||
              recheck.dev !== probedStat.dev ||
              recheck.ino !== probedStat.ino
            ) {
              throw new Error(
                `Refusing stale recovery: socket identity changed during probe at ${this.opts.socketPath}`,
              );
            }
            try {
              fs.unlinkSync(this.opts.socketPath);
            } catch (err) {
              const e = err as NodeJS.ErrnoException;
              if (e.code !== 'ENOENT') throw err;
            }
          }
        }
      }

      this.httpServer = http.createServer((req, res) => {
        try {
          this.handleSocketRequest(req, res);
        } catch {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'internal_error' }));
          }
        }
      });

      // Bind to a short unique temp socket in the 0700 directory, chmod 0600 BEFORE publication,
      // and publish atomically via `linkSync` (`EEXIST`-safe, prevents libuv `uv_pipe_close` from
      // unlinking a replacement socket on old-instance stop).
      const bindTempPath = path.join(sockDir, `.${crypto.randomBytes(4).toString('hex')}.s`);

      await new Promise<void>((resolve, reject) => {
        const srv = this.httpServer!;
        srv.once('error', reject);
        srv.listen(bindTempPath, () => {
          srv.removeListener('error', reject);
          resolve();
        });
      });

      try {
        fs.chmodSync(bindTempPath, 0o600);
        fs.linkSync(bindTempPath, this.opts.socketPath);
        fs.unlinkSync(bindTempPath);
      } catch (err) {
        await new Promise<void>((resolve) => this.httpServer?.close(() => resolve()));
        this.httpServer = null;
        try {
          if (fs.existsSync(bindTempPath)) fs.unlinkSync(bindTempPath);
        } catch {
          // ignore
        }
        throw err;
      }

      const createdStat = fs.lstatSync(this.opts.socketPath);
      this.ownedSocketInode = { dev: createdStat.dev, ino: createdStat.ino };
      },
      { timeoutMs: this.opts.socketLockTimeoutMs },
    );

    // 4. Bind MCP stdio transport + EOF/close/error revocation handlers (N2).
    this.input.setEncoding('utf8');
    this.input.on('data', this.onInputData);
    this.input.once('end', this.onTransportClosed);
    this.input.once('close', this.onTransportClosed);
    this.input.on('error', this.onTransportClosed);
    this.output.once('close', this.onTransportClosed);
    this.output.on('error', this.onTransportClosed);

    this.started = true;
  }

  private readonly onInputData = (chunk: string): void => {
    this.onStdioData(chunk);
  };

  private readonly onTransportClosed = (): void => {
    this.mcpState = 'closed';
    // D3: Invalidate any in-flight MCP output writes immediately so they NEVER report delivered=true!
    for (const abortFn of Array.from(this.activeWriteAbortCallbacks)) {
      abortFn();
    }
    this.activeWriteAbortCallbacks.clear();
    if (!this.stopping) {
      void this.stop();
    }
  };

  public async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.started = false;
    this.mcpState = 'closed';
    for (const abortFn of Array.from(this.activeWriteAbortCallbacks)) {
      abortFn();
    }
    this.activeWriteAbortCallbacks.clear();

    this.input.removeListener('data', this.onInputData);
    this.input.removeListener('end', this.onTransportClosed);
    this.input.removeListener('close', this.onTransportClosed);
    this.input.removeListener('error', this.onTransportClosed);
    this.output.removeListener('close', this.onTransportClosed);
    this.output.removeListener('error', this.onTransportClosed);

    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    // N3: Unlink ONLY if the pathname STILL refers to the exact socket inode created by THIS instance.
    if (this.ownedSocketInode) {
      const owned = this.ownedSocketInode;
      this.ownedSocketInode = null;
      try {
        const st = fs.lstatSync(this.opts.socketPath);
        if (st.isSocket() && st.dev === owned.dev && st.ino === owned.ino) {
          fs.unlinkSync(this.opts.socketPath);
        }
      } catch {
        // already gone or replaced
      }
    }
    this.stopping = false;
  }

  /**
   * Bounded, backpressure-aware MCP stdout writer (N2 + D3).
   * Invalidates immediately if MCP stdin/stdout closes mid-write so an in-flight ring
   * NEVER reports `delivered: true` after transport closure.
   */
  private writeMcpFrame(msg: Record<string, unknown>): Promise<{ ok: boolean; reason?: string }> {
    if (this.mcpState === 'closed' || this.output.destroyed || !this.output.writable) {
      this.mcpState = 'closed';
      return Promise.resolve({ ok: false, reason: 'mcp_output_closed' });
    }

    const serialized = JSON.stringify(msg) + '\n';
    return new Promise((resolve) => {
      let settled = false;
      let writeCbDone = false;
      let needsDrain = false;
      let drained = false;

      const onTransportAbort = () => {
        finish({ ok: false, reason: 'mcp_transport_closed_during_write' });
      };

      const cleanup = () => {
        clearTimeout(timer);
        this.activeWriteAbortCallbacks.delete(onTransportAbort);
        this.output.removeListener('drain', onDrain);
        this.output.removeListener('error', onErr);
        this.output.removeListener('close', onClose);
      };

      const finish = (res: { ok: boolean; reason?: string }) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      };

      const checkComplete = () => {
        if (this.mcpState === 'closed') {
          finish({ ok: false, reason: 'mcp_transport_closed_during_write' });
          return;
        }
        if (writeCbDone && (!needsDrain || drained)) {
          finish({ ok: true });
        }
      };

      const onDrain = () => {
        drained = true;
        checkComplete();
      };
      const onErr = () => {
        this.mcpState = 'closed';
        finish({ ok: false, reason: 'mcp_output_write_error' });
      };
      const onClose = () => {
        this.mcpState = 'closed';
        finish({ ok: false, reason: 'mcp_output_closed' });
      };

      const timer = setTimeout(() => {
        finish({ ok: false, reason: 'mcp_output_backpressure_timeout' });
      }, this.writeTimeoutMs);
      timer.unref?.();

      this.activeWriteAbortCallbacks.add(onTransportAbort);
      this.output.once('error', onErr);
      this.output.once('close', onClose);

      try {
        const ok = this.output.write(serialized, 'utf8', (err?: Error | null) => {
          if (err) {
            this.mcpState = 'closed';
            finish({ ok: false, reason: 'mcp_output_write_error' });
            return;
          }
          writeCbDone = true;
          checkComplete();
        });
        if (!ok) {
          needsDrain = true;
          this.output.once('drain', onDrain);
        }
      } catch {
        this.mcpState = 'closed';
        finish({ ok: false, reason: 'mcp_output_write_error' });
      }
    });
  }

  private onStdioData(chunk: string): void {
    if (this.mcpState === 'closed') return;
    this.stdinBuffer += chunk;
    if (this.stdinBuffer.length > 65_536) {
      this.stdinBuffer = '';
      return;
    }
    let idx: number;
    while ((idx = this.stdinBuffer.indexOf('\n')) !== -1) {
      const line = this.stdinBuffer.slice(0, idx).trim();
      this.stdinBuffer = this.stdinBuffer.slice(idx + 1);
      if (!line) continue;
      this.handleMcpLine(line);
    }
  }

  private handleMcpLine(rawLine: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      void this.writeMcpFrame({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    if (!isPlainObject(parsed)) {
      void this.writeMcpFrame({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: expected JSON object' },
      });
      return;
    }

    const rawId = parsed.id;
    const validId = typeof rawId === 'string' || typeof rawId === 'number' ? rawId : undefined;
    const method = parsed.method;

    if (parsed.jsonrpc !== '2.0' || typeof method !== 'string' || !method) {
      if (validId !== undefined) {
        void this.writeMcpFrame({
          jsonrpc: '2.0',
          id: validId,
          error: { code: -32600, message: 'Invalid Request' },
        });
      }
      return;
    }

    if (parsed.params !== undefined && !isPlainObject(parsed.params)) {
      if (validId !== undefined) {
        void this.writeMcpFrame({
          jsonrpc: '2.0',
          id: validId,
          error: { code: -32602, message: 'Invalid params: expected object' },
        });
      }
      return;
    }
    const params = (parsed.params ?? {}) as Record<string, unknown>;

    if (method === 'initialize') {
      if (validId === undefined) return;
      if (this.mcpState !== 'uninitialized') {
        void this.writeMcpFrame({
          jsonrpc: '2.0',
          id: validId,
          error: { code: -32600, message: `Already initialized (state=${this.mcpState})` },
        });
        return;
      }
      const protocolVersion =
        typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26';
      // D3: Do NOT mark `initializing` until the initialize response write actually succeeds!
      this.mcpState = 'initializing_pending_write';
      void this.writeMcpFrame({
        jsonrpc: '2.0',
        id: validId,
        result: {
          protocolVersion,
          capabilities: {
            experimental: {
              'claude/channel': {},
            },
          },
          serverInfo: {
            name: TRIAL_CHANNEL_SERVER_NAME,
            version: '1.0.0',
          },
          instructions:
            'Receives fixed [HYTHE RING] notifications for doorbell-trial-claude. On each ring, call mcp__hythe__get_message_detail for the exact messageId and reply once via mcp__hythe__reply_to_ring(messageId, body).',
        },
      }).then((writeRes) => {
        if (!writeRes.ok || this.mcpState !== 'initializing_pending_write') {
          this.mcpState = 'closed';
          if (!this.stopping) {
            void this.stop();
          }
          return;
        }
        this.mcpState = 'initializing';
      });
      return;
    }

    if (method === 'notifications/initialized') {
      // D3: Per MCP/JSON-RPC 2.0 spec, notifications MUST NOT carry an `id` field!
      if ('id' in parsed && parsed.id !== undefined) {
        if (validId !== undefined) {
          void this.writeMcpFrame({
            jsonrpc: '2.0',
            id: validId,
            error: {
              code: -32600,
              message: 'Invalid notification: notifications/initialized must not include an id',
            },
          });
        }
        return;
      }
      // ONLY transition to `ready` AFTER `initialize` response write completed cleanly!
      if (this.mcpState === 'initializing') {
        this.mcpState = 'ready';
      }
      return;
    }

    if (method === 'ping' && validId !== undefined) {
      void this.writeMcpFrame({ jsonrpc: '2.0', id: validId, result: {} });
      return;
    }

    if (method === 'tools/list' && validId !== undefined) {
      if (this.mcpState !== 'ready' && this.mcpState !== 'initializing') {
        void this.writeMcpFrame({
          jsonrpc: '2.0',
          id: validId,
          error: { code: -32002, message: 'Server not initialized' },
        });
        return;
      }
      void this.writeMcpFrame({ jsonrpc: '2.0', id: validId, result: { tools: [] } });
      return;
    }

    if (validId !== undefined) {
      void this.writeMcpFrame({
        jsonrpc: '2.0',
        id: validId,
        error: {
          code: -32601,
          message: `Method not supported by ${TRIAL_CHANNEL_SERVER_NAME}: ${method}`,
        },
      });
    }
  }

  private sendSignedJson(
    res: http.ServerResponse,
    statusCode: number,
    nonce: string | null,
    payload: Record<string, unknown>,
  ): void {
    const raw = JSON.stringify(payload);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (nonce && this.bindingRecord) {
      headers['x-hythe-channel-response-auth'] = computeChannelResponseHmac(
        this.bindingRecord.sessionSecret,
        nonce,
        statusCode,
        raw,
      );
    }
    res.writeHead(statusCode, headers);
    res.end(raw);
  }

  private handleSocketRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const record = this.bindingRecord;
    if (!record) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'channel_not_bound' }));
      return;
    }

    const nonceHeader = req.headers['x-hythe-channel-nonce'];
    const authHeader = req.headers['x-hythe-channel-auth'];
    if (
      typeof nonceHeader !== 'string' ||
      !SAFE_NONCE_RE.test(nonceHeader) ||
      typeof authHeader !== 'string' ||
      !/^[a-f0-9]{64}$/.test(authHeader)
    ) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'missing_or_invalid_channel_auth_headers' }));
      return;
    }

    const method = req.method ?? '';
    const urlPath = req.url ?? '';

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (c: Buffer) => {
      totalBytes += c.length;
      if (totalBytes <= 4096) {
        chunks.push(c);
      } else {
        aborted = true;
      }
    });

    req.on('end', () => {
      if (aborted || totalBytes > 4096) {
        this.sendSignedJson(res, 413, nonceHeader, { error: 'payload_too_large' });
        return;
      }

      const rawBody = Buffer.concat(chunks).toString('utf8');
      const expectedReqHmac = computeChannelRequestHmac(
        record.sessionSecret,
        method,
        urlPath,
        nonceHeader,
        rawBody,
      );
      if (!timingSafeHexEqual(authHeader, expectedReqHmac)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized_channel_hmac' }));
        return;
      }

      if (method === 'GET' && urlPath === '/status') {
        const payload: ChannelStatusPayload = {
          agentId: this.opts.agentId,
          serverName: TRIAL_CHANNEL_SERVER_NAME,
          protocol: 'claude/channel',
          launchId: record.launchId,
          sessionPid: record.sessionPid,
          channelPid: process.pid,
          mcpState: this.mcpState,
          mcpInitialized: this.mcpState === 'ready',
          permissionRelayEnabled: false,
          toolsExposed: 0,
          trialBundleHash: this.trialBundleHash,
          busy: Boolean(this.opts.isBusy?.()),
        };
        this.sendSignedJson(res, 200, nonceHeader, payload as unknown as Record<string, unknown>);
        return;
      }

      if (method === 'POST' && urlPath === '/ring') {
        void this.handleRingPost(rawBody, nonceHeader, record, res);
        return;
      }

      this.sendSignedJson(res, 404, nonceHeader, { error: 'not_found' });
    });
  }

  private async handleRingPost(
    rawBody: string,
    nonce: string,
    record: LaunchBindingRecord,
    res: http.ServerResponse,
  ): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      this.sendSignedJson(res, 400, nonce, { error: 'invalid_json' });
      return;
    }

    if (!isPlainObject(parsed)) {
      this.sendSignedJson(res, 400, nonce, { error: 'invalid_json_object' });
      return;
    }

    if (
      typeof parsed.agentId !== 'string' ||
      typeof parsed.launchId !== 'string' ||
      typeof parsed.tenantId !== 'string' ||
      typeof parsed.messageId !== 'string' ||
      typeof parsed.sender !== 'string' ||
      typeof parsed.trialBundleHash !== 'string'
    ) {
      this.sendSignedJson(res, 400, nonce, { error: 'invalid_field_types' });
      return;
    }

    const { agentId, launchId, tenantId, messageId, sender, trialBundleHash: expectedHash } = parsed;

    if (agentId !== this.opts.agentId || launchId !== record.launchId) {
      this.sendSignedJson(res, 403, nonce, { error: 'agent_or_launch_id_mismatch' });
      return;
    }
    if (!expectedHash || !timingSafeHexEqual(expectedHash, this.trialBundleHash)) {
      this.sendSignedJson(res, 403, nonce, { error: 'trial_bundle_hash_mismatch' });
      return;
    }
    if (
      !SAFE_TOKEN_RE.test(tenantId) ||
      !SAFE_TOKEN_RE.test(messageId) ||
      !SAFE_TOKEN_RE.test(sender)
    ) {
      this.sendSignedJson(res, 400, nonce, { error: 'invalid_metadata_tokens' });
      return;
    }

    const canonicalLine = buildCanonicalChannelRingLine(messageId, sender);
    if (parsed.line !== undefined) {
      if (typeof parsed.line !== 'string' || parsed.line !== canonicalLine) {
        this.sendSignedJson(res, 400, nonce, { error: 'ring_line_mismatch_canonical' });
        return;
      }
    }

    if (this.mcpState !== 'ready') {
      this.sendSignedJson(res, 503, nonce, {
        error: 'mcp_session_not_ready',
        mcpState: this.mcpState,
      });
      return;
    }
    if (this.opts.isBusy?.()) {
      this.sendSignedJson(res, 409, nonce, { error: 'channel_busy' });
      return;
    }

    const writeRes = await this.writeMcpFrame({
      jsonrpc: '2.0',
      method: 'notifications/claude/channel',
      params: {
        content: canonicalLine,
        meta: {
          message_id: messageId,
          sender,
          lane_id: this.opts.agentId,
          tenant_id: tenantId,
        },
      },
    });

    if (!writeRes.ok || this.getMcpState() !== 'ready') {
      const code = writeRes.reason === 'mcp_output_backpressure_timeout' ? 504 : 502;
      this.sendSignedJson(res, code, nonce, {
        delivered: false,
        error: writeRes.reason ?? 'mcp_transport_closed_during_write',
        uncertain: true,
      });
      if (this.getMcpState() === 'closed' && !this.stopping) {
        void this.stop();
      }
      return;
    }

    this.sendSignedJson(res, 200, nonce, {
      delivered: true,
      protocol: 'claude/channel',
      launchId: record.launchId,
      channelPid: process.pid,
    });
  }
}

function parseArg(argv: string[], name: string, envKey: string): string {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith(`${name}=`)) return argv[i].slice(name.length + 1);
  }
  const fromEnv = process.env[envKey];
  if (fromEnv) return fromEnv;
  throw new Error(`Missing required argument ${name} (or env ${envKey})`);
}

async function runCli(): Promise<void> {
  const argv = process.argv.slice(2);
  const agentId = parseArg(argv, '--agent-id', 'HYTHE_CHANNEL_AGENT_ID');
  const socketPath = parseArg(argv, '--socket', 'HYTHE_CHANNEL_SOCKET');
  const bindingRecordFile = parseArg(
    argv,
    '--binding-record-file',
    'HYTHE_CHANNEL_BINDING_RECORD_FILE',
  );
  const settingsFile = parseArg(argv, '--settings-file', 'HYTHE_CHANNEL_SETTINGS_FILE');
  const mcpConfigFile = parseArg(argv, '--mcp-config-file', 'HYTHE_CHANNEL_MCP_CONFIG_FILE');
  const launchScriptFile = parseArg(
    argv,
    '--launch-script-file',
    'HYTHE_CHANNEL_LAUNCH_SCRIPT_FILE',
  );

  const expectedLaunchId = process.env.HYTHE_LAUNCH_ID || undefined;
  const bindingWaitRaw = process.env.HYTHE_CHANNEL_BINDING_WAIT_MS;
  const bindingWaitTimeoutMs =
    bindingWaitRaw && Number.isFinite(Number(bindingWaitRaw))
      ? Math.max(50, Number(bindingWaitRaw))
      : undefined;

  const busyFlagFile = process.env.HYTHE_CHANNEL_BUSY_FILE || '';
  const writeTimeoutRaw = process.env.HYTHE_CHANNEL_WRITE_TIMEOUT_MS;
  const writeTimeoutMs =
    writeTimeoutRaw && Number.isFinite(Number(writeTimeoutRaw))
      ? Math.max(50, Number(writeTimeoutRaw))
      : undefined;
  const socketLockTimeoutRaw = process.env.HYTHE_CHANNEL_SOCKET_LOCK_TIMEOUT_MS;
  const socketLockTimeoutMs =
    socketLockTimeoutRaw && Number.isFinite(Number(socketLockTimeoutRaw))
      ? Math.max(50, Number(socketLockTimeoutRaw))
      : undefined;

  const server = new ClaudeChannelMcpServer({
    agentId,
    socketPath,
    bindingRecordFile,
    expectedLaunchId,
    bindingWaitTimeoutMs,
    trialBundle: { settingsFile, mcpConfigFile, launchScriptFile },
    isBusy: busyFlagFile ? () => fs.existsSync(busyFlagFile) : undefined,
    writeTimeoutMs,
    socketLockTimeoutMs,
  });

  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await server.start();
}

const isDirectExec =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('claude-channel-server.js') ||
    process.argv[1].endsWith('claude-channel-server.ts'));

if (isDirectExec) {
  runCli().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${TRIAL_CHANNEL_SERVER_NAME} fatal: ${msg}\n`);
    process.exit(1);
  });
}
