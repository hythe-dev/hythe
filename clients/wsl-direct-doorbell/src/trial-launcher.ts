#!/usr/bin/env node
/**
 * Trusted Per-Launch Supervisor for the dedicated restricted trial lane (`doorbell-trial-claude`).
 *
 * Security & Lifecycle Design (Rev 4 / N1):
 * 1. Validates the local restricted trial bundle (`settings.json`, `mcp-config.json`,
 *    `launch-trial-lane.sh`) before spawning anything (rejecting hooks, plugins, extra MCP
 *    servers, and bypass flags).
 * 2. Generates a fresh ephemeral `launchId` (UUID) and 256-bit `sessionSecret` per launch.
 * 3. Spawns the restricted session process directly with the pinned restricted argv
 *    (`--restricted`, `--tools ""`, `--permission-mode dontAsk`, `--disable-slash-commands`,
 *    `--strict-mcp-config`, `--dangerously-load-development-channels server:hythe-doorbell-channel`,
 *    `--mcp-config`, `--settings`, `--allowedTools`, `--disallowedTools`) — NO shell interpolation.
 * 4. Reads the child's kernel `/proc/<sessionPid>/stat` start-time ticks and writes the
 *    owner-only (`0600`) `bindingRecordFile` atomically so BOTH the `hythe-doorbell-channel`
 *    MCP server AND `ClaudeChannelAdapter` can verify live `/proc` process lineage, restricted
 *    cmdline flags, and mutual HMAC authentication.
 * 5. Ties the binding record lifetime to the spawned session: when the session exits (or on
 *    SIGINT/SIGTERM), removes ONLY the binding record carrying this launch's `launchId`.
 *
 * Trust Boundary Note: Operates within the same-UID Linux user trust boundary.
 */
import { execFileSync, spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  readLaunchBindingRecord,
  readProcInfo,
  writeLaunchBindingRecordAtomic,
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

export class TrialLaneLauncher {
  private readonly opts: TrialLauncherOptions;
  private child: ChildProcess | null = null;
  private record: LaunchBindingRecord | null = null;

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

    if (!child.pid) {
      throw new Error('Failed to spawn restricted session process (missing PID)');
    }

    const procInfo = readProcInfo(child.pid);
    if (!procInfo) {
      child.kill('SIGTERM');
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
    writeLaunchBindingRecordAtomic(this.opts.bindingRecordFile, record);
    this.record = record;

    child.once('exit', () => {
      this.cleanupOwnBindingRecord();
    });

    return { ...record };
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
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
      child.kill('SIGTERM');
      await Promise.race([
        exited,
        new Promise<void>((resolve) => setTimeout(resolve, 2000)),
      ]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    }
    this.cleanupOwnBindingRecord();
    this.child = null;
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
