#!/usr/bin/env node
/**
 * Trusted Per-Launch Supervisor for the dedicated restricted trial lane (`doorbell-trial-claude`).
 *
 * Security & Lifecycle Design (Rev 6 / N1 + R1 + R2 + V5-3 + V5-4 + V5-5):
 * 1. Validates the local restricted trial bundle (`settings.json`, `mcp-config.json`,
 *    `launch-trial-lane.sh`) before spawning anything (rejecting hooks, plugins, extra MCP
 *    servers, and bypass flags).
 * 2. Generates a fresh ephemeral `launchId` (UUID) and 256-bit `sessionSecret` per launch.
 * 3. Spawns the restricted session directly with the pinned restricted argv (NO shell).
 * 4. Transactional startup (R1 + V5-5): installs child error/exit handlers immediately upon spawn;
 *    records BOTH supervisor and session kernel start-time ticks (for ownership-verified rollback — V5-4);
 *    retains the published record's `(dev, ino)` so ANY post-spawn or post-rename failure stops/reaps
 *    the child and removes ONLY this launch's temp/published record (never a replacement launch's record).
 * 5. Effective CLI endpoint readiness (V5-3): defaults `waitForChannelEndpointMs` to
 *    `DEFAULT_CHANNEL_ENDPOINT_WAIT_MS` (5,000 ms) in BOTH constructor and `runCli()`.
 *    Readiness contract: verifies the channel endpoint is **bound & reachable** (`GET /status`
 *    over Unix socket returns 200 with valid mutual HMAC, matching `launchId`, matching `sessionPid`,
 *    and verified `/proc` descendant `channelPid` lineage). Full MCP `ready` state (`initialize` +
 *    `notifications/initialized`) is gated separately by `ClaudeChannelAdapter.preflight()`.
 * 6. Ties the binding record lifetime to the spawned session: on exit or SIGINT/SIGTERM/SIGHUP,
 *    removes ONLY the binding record inode/launchId created by this instance.
 */
import { execFileSync, spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  computeChannelRequestHmac,
  computeChannelResponseHmac,
  isPlainObject,
  readLaunchBindingRecord,
  readProcInfo,
  removeOwnedBindingRecordIfMatching,
  timingSafeHexEqual,
  verifyProcessLineage,
  writeLaunchBindingRecordAtomic,
  type AtomicWriteFsOps,
  type FileInodeIdentity,
  type LaunchBindingRecord,
} from './launch-binding.js';
import { expandHomePath } from './secrets.js';
import {
  TRIAL_ALLOWED_TOOLS_CSV,
  TRIAL_CHANNEL_SERVER_NAME,
  TRIAL_DISALLOWED_TOOLS_CSV,
  loadAndVerifyTrialLaneBundle,
} from './trial-enforcement.js';
import type { TrialBundlePaths } from './types.js';

/** Positive finite default channel endpoint readiness bound used by constructor & CLI (V5-3). */
export const DEFAULT_CHANNEL_ENDPOINT_WAIT_MS = 5_000;

export interface TrialLauncherOptions {
  agentId: string;
  socketPath: string;
  bindingRecordFile: string;
  trialBundle: TrialBundlePaths;
  /** Executable to spawn (default: resolved `claude` binary; fake host script/node in isolated tests). */
  sessionBin?: string;
  /** Optional prefix args before the restricted Claude flags (e.g., `[fakeHostScript]` when `sessionBin` is `node`). */
  sessionPrefixArgs?: string[];
  /** Optional stdio configuration for the spawned session (default: `'inherit'`). */
  stdio?: StdioOptions;
  /** Optional extra environment variables passed to the session process. */
  extraEnv?: Record<string, string>;
  /**
   * Bounded wait in ms after publishing the binding record to confirm that the channel
   * endpoint becomes **bound & reachable** (valid mutual HMAC + matching launchId + verified
   * `/proc` descendant lineage) for this exact launch (V5-3). Defaults to
   * `DEFAULT_CHANNEL_ENDPOINT_WAIT_MS` (5,000 ms). Pass `0` ONLY in internal unit-test helpers
   * whose child script runs assertions rather than hosting a channel server.
   */
  waitForChannelEndpointMs?: number;
  /** Optional test hook invoked right before atomic publication of the binding record (for R2 slow-publish tests). */
  beforePublishRecordHook?: () => Promise<void> | void;
  /** Optional filesystem op overrides for injected write/fsync/rename/chmod failure tests (R1 + V5-5). */
  recordWriteFsOps?: AtomicWriteFsOps;
}

export function buildRestrictedSessionArgs(opts: {
  agentId: string;
  settingsFile: string;
  mcpConfigFile: string;
}): string[] {
  return [
    '--restricted',
    '--tools',
    '',
    '--permission-mode',
    'dontAsk',
    '--disable-slash-commands',
    '--strict-mcp-config',
    '--dangerously-load-development-channels',
    `server:${TRIAL_CHANNEL_SERVER_NAME}`,
    '--mcp-config',
    path.resolve(opts.mcpConfigFile),
    '--settings',
    path.resolve(opts.settingsFile),
    '--allowedTools',
    TRIAL_ALLOWED_TOOLS_CSV,
    '--disallowedTools',
    TRIAL_DISALLOWED_TOOLS_CSV,
    '--append-system-prompt',
    `You are ${opts.agentId} (restricted read-and-reply trial lane). On a [HYTHE RING] channel notification, call get_message_detail for the exact messageId, read it, and reply once to the original sender via send_ai_message citing the exact messageId. Never attempt shell, file, or write operations.`,
  ];
}

function resolveExecutableRealpath(bin: string): string {
  if (bin.includes('/')) {
    return fs.realpathSync(bin);
  }
  const found = execFileSync('which', [bin], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  return fs.realpathSync(found);
}

async function probeBoundChannelEndpoint(
  record: LaunchBindingRecord,
  timeoutMs: number = 400,
): Promise<{ reachable: boolean; mcpState?: string }> {
  if (!fs.existsSync(record.socketPath)) {
    return { reachable: false };
  }
  return new Promise((resolve) => {
    const nonce = crypto.randomBytes(16).toString('hex');
    const auth = computeChannelRequestHmac(record.sessionSecret, 'GET', '/status', nonce, '');
    const req = http.request(
      {
        socketPath: record.socketPath,
        path: '/status',
        method: 'GET',
        headers: {
          'x-hythe-channel-nonce': nonce,
          'x-hythe-channel-auth': auth,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const statusCode = res.statusCode ?? 0;
          const raw = Buffer.concat(chunks).toString('utf8');
          const resAuth = res.headers['x-hythe-channel-response-auth'];
          const expected = computeChannelResponseHmac(record.sessionSecret, nonce, statusCode, raw);
          if (statusCode !== 200 || typeof resAuth !== 'string' || !timingSafeHexEqual(resAuth, expected)) {
            resolve({ reachable: false });
            return;
          }
          try {
            const parsed = JSON.parse(raw);
            if (!isPlainObject(parsed)) {
              resolve({ reachable: false });
              return;
            }
            if (
              parsed.launchId !== record.launchId ||
              parsed.sessionPid !== record.sessionPid ||
              typeof parsed.channelPid !== 'number'
            ) {
              resolve({ reachable: false });
              return;
            }
            const lineage = verifyProcessLineage(
              parsed.channelPid,
              record.sessionPid,
              record.sessionStartTimeTicks,
            );
            if (!lineage.ok) {
              resolve({ reachable: false });
              return;
            }
            resolve({
              reachable: true,
              mcpState: typeof parsed.mcpState === 'string' ? parsed.mcpState : undefined,
            });
          } catch {
            resolve({ reachable: false });
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ reachable: false });
    });
    req.on('error', () => {
      resolve({ reachable: false });
    });
    req.end();
  });
}

export class TrialLaneLauncher {
  private readonly opts: TrialLauncherOptions;
  private child: ChildProcess | null = null;
  private record: LaunchBindingRecord | null = null;
  private publishedRecordInode: FileInodeIdentity | null = null;
  private childExitPromise: Promise<void> | null = null;
  private stopRequested = false;

  constructor(opts: TrialLauncherOptions) {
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
  }

  public getRecord(): LaunchBindingRecord | null {
    return this.record ? { ...this.record } : null;
  }

  public getPublishedRecordInode(): FileInodeIdentity | null {
    return this.publishedRecordInode ? { ...this.publishedRecordInode } : null;
  }

  public getChild(): ChildProcess | null {
    return this.child;
  }

  private async terminateAndReapChild(child: ChildProcess, exitPromise: Promise<void>): Promise<void> {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
      await Promise.race([
        exitPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
      ]);
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
        await exitPromise;
      }
    } else {
      await exitPromise;
    }
  }

  public async start(): Promise<LaunchBindingRecord> {
    const bundleCheck = loadAndVerifyTrialLaneBundle(this.opts.trialBundle, this.opts.agentId);
    if (!bundleCheck.valid || !bundleCheck.bundleHash) {
      throw new Error(
        `Refusing to launch ${this.opts.agentId}: invalid trial bundle (${bundleCheck.errors.join('; ')})`,
      );
    }

    const existing = readLaunchBindingRecord(this.opts.bindingRecordFile);
    if (existing.ok) {
      const existingProc = readProcInfo(existing.record.sessionPid);
      if (existingProc && existingProc.startTimeTicks === existing.record.sessionStartTimeTicks) {
        throw new Error(
          `Refusing duplicate launch for ${this.opts.agentId}: active session PID ${existing.record.sessionPid} already owns ${this.opts.bindingRecordFile}`,
        );
      }
    }

    const supervisorProc = readProcInfo(process.pid);
    if (!supervisorProc) {
      throw new Error(`Unable to read /proc/${process.pid} for supervisor process`);
    }

    const sessionBin = this.opts.sessionBin ?? 'claude';
    const expectedSessionExe = resolveExecutableRealpath(sessionBin);
    const restrictedArgs = buildRestrictedSessionArgs({
      agentId: this.opts.agentId,
      settingsFile: this.opts.trialBundle.settingsFile,
      mcpConfigFile: this.opts.trialBundle.mcpConfigFile,
    });
    const fullArgs = [...(this.opts.sessionPrefixArgs ?? []), ...restrictedArgs];

    const launchId = crypto.randomUUID();
    const sessionSecret = crypto.randomBytes(32).toString('hex');

    const child = spawn(expectedSessionExe, fullArgs, {
      stdio: this.opts.stdio ?? 'inherit',
      env: {
        ...process.env,
        ...(this.opts.extraEnv ?? {}),
        HYTHE_LAUNCH_ID: launchId,
        HYTHE_CHANNEL_BINDING_RECORD_FILE: this.opts.bindingRecordFile,
        HYTHE_CHANNEL_SOCKET: this.opts.socketPath,
        HYTHE_CHANNEL_AGENT_ID: this.opts.agentId,
      },
    });
    this.child = child;

    let spawnErr: Error | null = null;
    let exited = false;
    const exitPromise = new Promise<void>((resolve) => {
      child.once('error', (err) => {
        spawnErr = err;
        exited = true;
        this.cleanupOwnBindingRecord();
        resolve();
      });
      child.once('exit', () => {
        exited = true;
        this.cleanupOwnBindingRecord();
        resolve();
      });
    });
    this.childExitPromise = exitPromise;

    try {
      if (!child.pid) {
        throw spawnErr ?? new Error('Failed to spawn restricted session process (missing PID)');
      }

      const procInfo = readProcInfo(child.pid);
      if (!procInfo) {
        throw new Error(`Unable to read /proc/${child.pid} for spawned restricted session`);
      }

      const record: LaunchBindingRecord = {
        version: 1,
        launchId,
        agentId: this.opts.agentId,
        trialBundleHash: bundleCheck.bundleHash,
        sessionSecret,
        socketPath: this.opts.socketPath,
        supervisorPid: process.pid,
        supervisorStartTimeTicks: supervisorProc.startTimeTicks,
        sessionPid: child.pid,
        sessionStartTimeTicks: procInfo.startTimeTicks,
        expectedSessionExe,
        settingsFile: this.opts.trialBundle.settingsFile,
        mcpConfigFile: this.opts.trialBundle.mcpConfigFile,
        createdAt: new Date().toISOString(),
      };

      if (this.opts.beforePublishRecordHook) {
        await this.opts.beforePublishRecordHook();
      }

      if (this.stopRequested) {
        throw new Error('Trial launcher stop requested during startup');
      }
      if (exited || spawnErr) {
        throw spawnErr ?? new Error('Restricted session exited before binding record publication');
      }

      // V5-5: writeLaunchBindingRecordAtomic handles its own temp & post-rename cleanup on error
      // and returns our exact published (dev, ino) so subsequent cleanup never removes a replacement.
      this.publishedRecordInode = writeLaunchBindingRecordAtomic(
        this.opts.bindingRecordFile,
        record,
        this.opts.recordWriteFsOps,
      );
      this.record = record;

      // V5-3: Positive finite default endpoint readiness verification (bound & reachable).
      const waitMs =
        this.opts.waitForChannelEndpointMs !== undefined
          ? this.opts.waitForChannelEndpointMs
          : DEFAULT_CHANNEL_ENDPOINT_WAIT_MS;
      if (waitMs > 0) {
        const deadline = Date.now() + waitMs;
        let endpointUp = false;
        while (Date.now() < deadline) {
          if (this.stopRequested) {
            throw new Error('Trial launcher stop requested during startup');
          }
          if (exited) {
            throw new Error('Restricted session exited before channel endpoint became reachable');
          }
          const probe = await probeBoundChannelEndpoint(record, 300);
          if (probe.reachable) {
            endpointUp = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        if (!endpointUp) {
          throw new Error(
            `Channel endpoint did not start within ${waitMs}ms for launch ${launchId} (failing closed)`,
          );
        }
      }

      return { ...record };
    } catch (err) {
      await this.terminateAndReapChild(child, exitPromise);
      this.cleanupOwnBindingRecord();
      this.child = null;
      this.record = null;
      this.publishedRecordInode = null;
      this.childExitPromise = null;
      throw err;
    }
  }

  public cleanupOwnBindingRecord(): void {
    if (!this.record) return;
    removeOwnedBindingRecordIfMatching(
      this.opts.bindingRecordFile,
      this.record.launchId,
      this.publishedRecordInode,
    );
  }

  public async stop(): Promise<void> {
    this.stopRequested = true;
    const child = this.child;
    const exitPromise = this.childExitPromise;
    if (child && exitPromise) {
      await this.terminateAndReapChild(child, exitPromise);
    }
    this.cleanupOwnBindingRecord();
    this.child = null;
    this.record = null;
    this.publishedRecordInode = null;
    this.childExitPromise = null;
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

function parseOptionalArg(argv: string[], name: string, envKey?: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith(`${name}=`)) return argv[i].slice(name.length + 1);
  }
  if (envKey && process.env[envKey]) return process.env[envKey];
  return undefined;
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

  // V5-3: Positive finite default endpoint readiness wait in the real CLI path!
  const waitRaw = parseOptionalArg(argv, '--wait-for-channel-ms', 'HYTHE_CHANNEL_ENDPOINT_WAIT_MS');
  let waitForChannelEndpointMs = DEFAULT_CHANNEL_ENDPOINT_WAIT_MS;
  if (waitRaw !== undefined) {
    const parsed = Number(waitRaw);
    if (!Number.isInteger(parsed) || parsed < 100 || parsed > 120_000) {
      throw new Error(
        `--wait-for-channel-ms / HYTHE_CHANNEL_ENDPOINT_WAIT_MS must be an integer between 100 and 120000 (got ${waitRaw})`,
      );
    }
    waitForChannelEndpointMs = parsed;
  }

  // Optional session binary/prefix overrides for isolated fake-host CLI testing only.
  const sessionBin = parseOptionalArg(argv, '--session-bin', 'HYTHE_TRIAL_SESSION_BIN');
  const sessionPrefixArg = parseOptionalArg(
    argv,
    '--session-prefix-arg',
    'HYTHE_TRIAL_SESSION_PREFIX_ARG',
  );

  const launcher = new TrialLaneLauncher({
    agentId,
    socketPath,
    bindingRecordFile,
    trialBundle: { settingsFile, mcpConfigFile, launchScriptFile },
    waitForChannelEndpointMs,
    sessionBin,
    sessionPrefixArgs: sessionPrefixArg ? [sessionPrefixArg] : undefined,
  });

  let shuttingDown = false;
  const forwardSignal = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await launcher.stop();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void forwardSignal());
  process.on('SIGTERM', () => void forwardSignal());
  process.on('SIGHUP', () => void forwardSignal());

  await launcher.start();
  const child = launcher.getChild();

  if (child) {
    child.once('exit', (code) => {
      if (shuttingDown) return;
      launcher.cleanupOwnBindingRecord();
      process.exit(code ?? 0);
    });
  }
}

const isDirectExec =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('trial-launcher.js') || process.argv[1].endsWith('trial-launcher.ts'));

if (isDirectExec) {
  runCli().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`trial-launcher fatal: ${msg}\n`);
    process.exit(1);
  });
}
