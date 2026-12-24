#!/usr/bin/env node
/**
 * Trusted Per-Launch Supervisor for the dedicated restricted trial lane (`doorbell-trial-claude`).
 *
 * Security & Lifecycle Design (Rev 5 / N1 + R1 + R2):
 * 1. Validates the local restricted trial bundle (`settings.json`, `mcp-config.json`,
 *    `launch-trial-lane.sh`) before spawning anything (rejecting hooks, plugins, extra MCP
 *    servers, and bypass flags).
 * 2. Generates a fresh ephemeral `launchId` (UUID) and 256-bit `sessionSecret` per launch.
 * 3. Spawns the restricted session directly with the pinned restricted argv (NO shell).
 * 4. Transactional startup (R1): installs child error/exit handlers immediately upon spawn;
 *    if `/proc` inspection, binding-record publication, or optional channel readiness check
 *    fails, stops and reaps the child, deletes ONLY this launch's temp/record state, and rejects.
 * 5. Channel readiness reporting (R2): when `waitForChannelReadyMs > 0`, verifies that the
 *    bound channel endpoint actually comes up with matching `launchId`, `sessionPid`, mutual
 *    HMAC response, and descendant `/proc` lineage; fails closed (stopping/reaping the child)
 *    instead of presenting an unusable session as ready.
 * 6. Ties the binding record lifetime to the spawned session: on exit or SIGINT/SIGTERM/SIGHUP,
 *    removes ONLY the binding record carrying this launch's `launchId`.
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
  timingSafeHexEqual,
  verifyProcessLineage,
  writeLaunchBindingRecordAtomic,
  type AtomicWriteFsOps,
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
   * Optional bounded wait in ms after publishing the binding record to confirm that the
   * channel server endpoint becomes reachable for this exact launch (R2). If > 0 and the
   * channel endpoint does not answer with valid mutual HMAC + lineage before timeout,
   * startup fails closed and stops/reaps the spawned session.
   */
  waitForChannelEndpointMs?: number;
  /** Optional test hook invoked right before atomic publication of the binding record (for R2 slow-publish tests). */
  beforePublishRecordHook?: () => Promise<void> | void;
  /** Optional filesystem op overrides for injected write/fsync/rename failure tests (R1). */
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
  private childExitPromise: Promise<void> | null = null;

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

    // Refuse if an active launch record already points to a live session.
    const existing = readLaunchBindingRecord(this.opts.bindingRecordFile);
    if (existing.ok) {
      const existingProc = readProcInfo(existing.record.sessionPid);
      if (existingProc && existingProc.startTimeTicks === existing.record.sessionStartTimeTicks) {
        throw new Error(
          `Refusing duplicate launch for ${this.opts.agentId}: active session PID ${existing.record.sessionPid} already owns ${this.opts.bindingRecordFile}`,
        );
      }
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

    // Spawn the restricted session directly (no shell).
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

    // R1: Install child error & exit lifecycle handlers IMMEDIATELY after spawn.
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

      if (exited || spawnErr) {
        throw spawnErr ?? new Error('Restricted session exited before binding record publication');
      }

      writeLaunchBindingRecordAtomic(
        this.opts.bindingRecordFile,
        record,
        this.opts.recordWriteFsOps,
      );
      this.record = record;

      // R2: If configured, verify that the channel endpoint actually starts for this exact launch
      // instead of presenting an unusable session as ready.
      const waitMs = this.opts.waitForChannelEndpointMs ?? 0;
      if (waitMs > 0) {
        const deadline = Date.now() + waitMs;
        let endpointUp = false;
        while (Date.now() < deadline) {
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
      // R1 transactional rollback: stop & reap child, remove ONLY this launch's binding record,
      // and leave zero live child or successful-launch state.
      await this.terminateAndReapChild(child, exitPromise);
      this.cleanupOwnBindingRecord();
      this.child = null;
      this.record = null;
      this.childExitPromise = null;
      throw err;
    }
  }

  public cleanupOwnBindingRecord(): void {
    if (!this.record) return;
    const ownLaunchId = this.record.launchId;
    try {
      const current = readLaunchBindingRecord(this.opts.bindingRecordFile);
      if (current.ok && current.record.launchId === ownLaunchId) {
        fs.unlinkSync(this.opts.bindingRecordFile);
      }
    } catch {
      // already removed
    }
  }

  public async stop(): Promise<void> {
    const child = this.child;
    const exitPromise = this.childExitPromise;
    if (child && exitPromise) {
      await this.terminateAndReapChild(child, exitPromise);
    }
    this.cleanupOwnBindingRecord();
    this.child = null;
    this.record = null;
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

  const launcher = new TrialLaneLauncher({
    agentId,
    socketPath,
    bindingRecordFile,
    trialBundle: { settingsFile, mcpConfigFile, launchScriptFile },
  });

  await launcher.start();
  const child = launcher.getChild();

  const forwardSignal = async () => {
    await launcher.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void forwardSignal());
  process.on('SIGTERM', () => void forwardSignal());
  process.on('SIGHUP', () => void forwardSignal());

  if (child) {
    child.once('exit', (code) => {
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
