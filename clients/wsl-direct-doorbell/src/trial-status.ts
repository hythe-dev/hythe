#!/usr/bin/env node
/**
 * Read-only operator status probe for `doorbell-trial-claude` (HYT-47 Item 4 & Fix Round Finding 5).
 *
 * Security & Truthfulness Guarantees:
 * 1. NEVER reports `READY` from a historical status file or bare socket pathname existence alone.
 *    `READY` requires ALL of the following RIGHT NOW:
 *    - Valid binding record for `agentId`,
 *    - Live bound session process matching both `sessionPid` and kernel `sessionStartTimeTicks` (blocks PID reuse),
 *    - Live mutual-HMAC-authenticated `GET /status` over the Unix socket with verified `/proc` lineage,
 *      `permissionRelayEnabled === false`, `toolsExposed === 0`, AND `mcpState === 'ready' && mcpInitialized === true`.
 * 2. Binds status-file records strictly to current `agentId`, `launchId`, and kernel process start-time ticks;
 *    stale-launch status files and PID-reused status records are ignored.
 * 3. Clearly distinguishes:
 *    - `READY` (authenticated initialized channel verified right now),
 *    - `CHANNEL_INITIALIZING` (authenticated channel socket reachable, MCP handshake not yet `ready`),
 *    - `AWAITING_CHANNEL_OR_CONFIRMATION` (the REAL automatic launcher signal when host is alive during
 *      startup wait; terminal must be inspected rather than blindly confirming),
 *    - `WAITING_FOR_TOMAS_CONFIRMATION` (RESERVED / UNIMPLEMENTED in the real launcher flow — reachable
 *      only if a future explicit observation producer writes `confirmationPromptObserved: true`; no
 *      production launcher path emits it today — HYT-47 R4),
 *    - `CHANNEL_FAILED` (channel previously reached `ready` or failed and disappeared while host survived),
 *    - `CHANNEL_UNAVAILABLE` (host alive, channel missing/unreachable/auth-failed without an active startup wait),
 *    - `STARTING` / `STOPPED`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isPlainObject, readLaunchBindingRecord, readProcInfo } from './launch-binding.js';
import { expandHomePath } from './secrets.js';
import {
  probeBoundChannelEndpoint,
  type TrialLaunchStatusRecord,
} from './trial-launcher.js';

export type TrialOperatorStatusCode =
  | 'READY'
  | 'CHANNEL_INITIALIZING'
  | 'WAITING_FOR_TOMAS_CONFIRMATION'
  | 'AWAITING_CHANNEL_OR_CONFIRMATION'
  | 'CHANNEL_FAILED'
  | 'CHANNEL_UNAVAILABLE'
  | 'STARTING'
  | 'STOPPED';

export interface TrialOperatorStatusView {
  status: TrialOperatorStatusCode;
  agentId: string;
  sessionAlive: boolean;
  channelReachable: boolean;
  mcpState: string | null;
  sessionPid: number | null;
  launchId: string | null;
  detail: string;
}

function readStatusFileSafe(statusFile: string): TrialLaunchStatusRecord | null {
  try {
    if (!fs.existsSync(statusFile)) return null;
    const st = fs.lstatSync(statusFile);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const parsed: unknown = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
    if (
      !isPlainObject(parsed) ||
      parsed.version !== 1 ||
      typeof parsed.state !== 'string' ||
      typeof parsed.agentId !== 'string' ||
      typeof parsed.launchId !== 'string' ||
      typeof parsed.supervisorPid !== 'number'
    ) {
      return null;
    }
    return parsed as unknown as TrialLaunchStatusRecord;
  } catch {
    return null;
  }
}

export async function inspectTrialOperatorStatus(opts: {
  agentId: string;
  bindingRecordFile: string;
  statusFile?: string;
  probeTimeoutMs?: number;
}): Promise<TrialOperatorStatusView> {
  const bindingFile = path.resolve(expandHomePath(opts.bindingRecordFile));
  const statusFile = path.resolve(
    expandHomePath(opts.statusFile ?? `${opts.bindingRecordFile}.status.json`),
  );
  const probeTimeoutMs = Math.max(100, opts.probeTimeoutMs ?? 500);

  const rawStatusRec = readStatusFileSafe(statusFile);
  const bindRes = readLaunchBindingRecord(bindingFile);

  if (bindRes.ok && bindRes.record.agentId === opts.agentId) {
    const record = bindRes.record;
    const proc = readProcInfo(record.sessionPid);
    const uidMatches =
      proc !== null && (typeof process.getuid !== 'function' || proc.uid === process.getuid());
    const alive =
      proc !== null && uidMatches && proc.startTimeTicks === record.sessionStartTimeTicks;

    if (alive) {
      // Only accept statusRec if it matches THIS exact agentId + launchId + live session identity!
      const matchingStatus =
        rawStatusRec !== null &&
        rawStatusRec.agentId === opts.agentId &&
        rawStatusRec.launchId === record.launchId &&
        (rawStatusRec.sessionPid === null ||
          (rawStatusRec.sessionPid === record.sessionPid &&
            rawStatusRec.sessionStartTimeTicks === record.sessionStartTimeTicks))
          ? rawStatusRec
          : null;

      // Always verify LIVE authenticated channel readiness before ever reporting READY!
      const probe = await probeBoundChannelEndpoint(record, probeTimeoutMs);

      if (probe.reachable) {
        if (probe.mcpState === 'ready' && probe.mcpInitialized === true) {
          return {
            status: 'READY',
            agentId: opts.agentId,
            sessionAlive: true,
            channelReachable: true,
            mcpState: 'ready',
            sessionPid: record.sessionPid,
            launchId: record.launchId,
            detail: `Trial session running and authenticated channel MCP verified ready (channelPid ${probe.channelPid})`,
          };
        }
        if (probe.mcpState === 'closed') {
          return {
            status: 'CHANNEL_FAILED',
            agentId: opts.agentId,
            sessionAlive: true,
            channelReachable: true,
            mcpState: 'closed',
            sessionPid: record.sessionPid,
            launchId: record.launchId,
            detail:
              'Channel MCP transport is closed while session host is still alive; inspect logs or restart lane (do not resolve by confirming a prompt)',
          };
        }
        return {
          status: 'CHANNEL_INITIALIZING',
          agentId: opts.agentId,
          sessionAlive: true,
          channelReachable: true,
          mcpState: probe.mcpState ?? 'unknown',
          sessionPid: record.sessionPid,
          launchId: record.launchId,
          detail: `Authenticated channel endpoint reachable, but MCP handshake is not ready yet (mcpState=${probe.mcpState ?? 'unknown'})`,
        };
      }

      // Host is alive, but channel endpoint is NOT reachable right now.
      if (matchingStatus?.state === 'ready' || matchingStatus?.state === 'failed') {
        return {
          status: 'CHANNEL_FAILED',
          agentId: opts.agentId,
          sessionAlive: true,
          channelReachable: false,
          mcpState: null,
          sessionPid: record.sessionPid,
          launchId: record.launchId,
          detail: `Channel endpoint disappeared or failed (${probe.reason ?? 'unreachable'}) while session host PID ${record.sessionPid} remained alive; inspect stderr/logs or restart lane`,
        };
      }

      if (
        matchingStatus?.state === 'waiting_for_operator_confirmation' &&
        matchingStatus.confirmationPromptObserved === true
      ) {
        return {
          status: 'WAITING_FOR_TOMAS_CONFIRMATION',
          agentId: opts.agentId,
          sessionAlive: true,
          channelReachable: false,
          mcpState: null,
          sessionPid: record.sessionPid,
          launchId: record.launchId,
          detail: matchingStatus.message,
        };
      }

      if (matchingStatus?.state === 'waiting_for_channel_startup') {
        return {
          status: 'AWAITING_CHANNEL_OR_CONFIRMATION',
          agentId: opts.agentId,
          sessionAlive: true,
          channelReachable: false,
          mcpState: null,
          sessionPid: record.sessionPid,
          launchId: record.launchId,
          detail: matchingStatus.message,
        };
      }

      if (matchingStatus?.state === 'starting') {
        return {
          status: 'STARTING',
          agentId: opts.agentId,
          sessionAlive: true,
          channelReachable: false,
          mcpState: null,
          sessionPid: record.sessionPid,
          launchId: record.launchId,
          detail: `Trial session PID ${record.sessionPid} is starting; channel endpoint not connected yet (${probe.reason ?? 'pending'})`,
        };
      }

      return {
        status: 'CHANNEL_UNAVAILABLE',
        agentId: opts.agentId,
        sessionAlive: true,
        channelReachable: false,
        mcpState: null,
        sessionPid: record.sessionPid,
        launchId: record.launchId,
        detail: `Session host PID ${record.sessionPid} is alive, but channel endpoint is unavailable (${probe.reason ?? 'unreachable'}) with no active startup confirmation state; inspect logs/terminal`,
      };
    }
  }

  // Fallback when no live binding record exists: NEVER check bare PID existence (blocks PID reuse)!
  // Require matching agentId AND verified kernel startTimeTicks for the live process.
  if (rawStatusRec && rawStatusRec.agentId === opts.agentId) {
    if (
      rawStatusRec.state === 'starting' &&
      rawStatusRec.supervisorStartTimeTicks
    ) {
      const supProc = readProcInfo(rawStatusRec.supervisorPid);
      const supAlive =
        supProc !== null &&
        (typeof process.getuid !== 'function' || supProc.uid === process.getuid()) &&
        supProc.startTimeTicks === rawStatusRec.supervisorStartTimeTicks;
      if (supAlive) {
        return {
          status: 'STARTING',
          agentId: opts.agentId,
          sessionAlive: false,
          channelReachable: false,
          mcpState: null,
          sessionPid: rawStatusRec.sessionPid,
          launchId: rawStatusRec.launchId,
          detail: rawStatusRec.message,
        };
      }
    }

    if (
      rawStatusRec.sessionPid !== null &&
      typeof rawStatusRec.sessionStartTimeTicks === 'string' &&
      rawStatusRec.sessionStartTimeTicks.length > 0
    ) {
      const sessProc = readProcInfo(rawStatusRec.sessionPid);
      const sessAlive =
        sessProc !== null &&
        (typeof process.getuid !== 'function' || sessProc.uid === process.getuid()) &&
        sessProc.startTimeTicks === rawStatusRec.sessionStartTimeTicks;
      if (sessAlive) {
        if (
          rawStatusRec.state === 'waiting_for_operator_confirmation' &&
          rawStatusRec.confirmationPromptObserved === true
        ) {
          return {
            status: 'WAITING_FOR_TOMAS_CONFIRMATION',
            agentId: opts.agentId,
            sessionAlive: true,
            channelReachable: false,
            mcpState: null,
            sessionPid: rawStatusRec.sessionPid,
            launchId: rawStatusRec.launchId,
            detail: rawStatusRec.message,
          };
        }
        if (rawStatusRec.state === 'waiting_for_channel_startup') {
          return {
            status: 'AWAITING_CHANNEL_OR_CONFIRMATION',
            agentId: opts.agentId,
            sessionAlive: true,
            channelReachable: false,
            mcpState: null,
            sessionPid: rawStatusRec.sessionPid,
            launchId: rawStatusRec.launchId,
            detail: rawStatusRec.message,
          };
        }
      }
    }
  }

  return {
    status: 'STOPPED',
    agentId: opts.agentId,
    sessionAlive: false,
    channelReachable: false,
    mcpState: null,
    sessionPid: null,
    launchId: null,
    detail: 'No active trial session running',
  };
}

const isDirectExec =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('trial-status.js') || process.argv[1].endsWith('trial-status.ts'));

if (isDirectExec) {
  const argv = process.argv.slice(2);
  let agentId = 'doorbell-trial-claude';
  let bindingRecordFile =
    '~/.local/state/hythe-wsl-direct-doorbell/channels/doorbell-trial-claude.launch.json';
  let statusFile: string | undefined =
    '~/.local/state/hythe-wsl-direct-doorbell/channels/doorbell-trial-claude.status.json';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--agent-id' && argv[i + 1]) agentId = argv[++i];
    else if (argv[i] === '--binding-record-file' && argv[i + 1]) bindingRecordFile = argv[++i];
    else if (argv[i] === '--status-file' && argv[i + 1]) statusFile = argv[++i];
  }
  inspectTrialOperatorStatus({ agentId, bindingRecordFile, statusFile })
    .then((view) => {
      process.stdout.write(JSON.stringify(view) + '\n');
      process.exit(view.status === 'READY' ? 0 : 2);
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`trial-status fatal: ${msg}\n`);
      process.exit(1);
    });
}
