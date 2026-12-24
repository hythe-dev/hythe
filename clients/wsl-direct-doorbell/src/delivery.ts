import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ChannelStatusPayload } from './claude-channel-server.js';
import {
  computeChannelRequestHmac,
  computeChannelResponseHmac,
  isPlainObject,
  readLaunchBindingRecord,
  timingSafeHexEqual,
  verifyProcessLineage,
  verifyRestrictedSessionProcess,
  type LaunchBindingRecord,
} from './launch-binding.js';
import { expandHomePath } from './secrets.js';
import { loadAndVerifyTrialLaneBundle } from './trial-enforcement.js';
import type { DeliveryContext, DeliveryOutcome, LaneConfig } from './types.js';

const execFileAsync = promisify(execFile);

export interface DeliveryAdapter {
  /**
   * Non-mutating readiness & recipient-binding check BEFORE persisting `in_progress`.
   * Returns null if ready to attempt delivery, or a `hold` / `refuse` outcome.
   */
  preflight(lane: LaneConfig): Promise<Exclude<DeliveryOutcome, { status: 'delivered' | 'unclear' }> | null>;

  /**
   * Executes the delivery AFTER durable `in_progress` has been fsync'd to disk.
   * Must return `unclear` whenever delivery may have partially happened or timed out.
   */
  deliver(lane: LaneConfig, line: string, ctx: DeliveryContext): Promise<DeliveryOutcome>;
}

/**
 * Native Codex queue adapter using `codex queue --thread <THREAD> --message <TEXT>`.
 * NEVER passes `--resume` so a stopped session is never silently started/resumed.
 */
export class CodexQueueAdapter implements DeliveryAdapter {
  public async preflight(
    lane: LaneConfig,
  ): Promise<Exclude<DeliveryOutcome, { status: 'delivered' | 'unclear' }> | null> {
    const threadId = lane.codexQueue?.threadId?.trim();
    if (!threadId || threadId.startsWith('REPLACE_WITH_')) {
      return {
        status: 'refuse',
        reason: 'missing_codex_thread_id',
        detail: 'codex_queue_requires_explicit_thread_id',
      };
    }
    return null;
  }

  public async deliver(
    lane: LaneConfig,
    line: string,
    _ctx: DeliveryContext,
  ): Promise<DeliveryOutcome> {
    const cfg = lane.codexQueue;
    if (!cfg || !cfg.threadId) {
      return {
        status: 'refuse',
        reason: 'missing_codex_thread_id',
        detail: 'codex_queue_requires_explicit_thread_id',
      };
    }

    const bin = cfg.codexBin || 'codex';
    // Explicitly NEVER include `--resume`.
    const args = ['queue', '--thread', cfg.threadId, '--message', line];
    if (cfg.remote) {
      args.push('--remote', cfg.remote);
    }

    const env: NodeJS.ProcessEnv = { ...process.env };
    if (cfg.codexHome) {
      env.CODEX_HOME = cfg.codexHome;
    }

    try {
      await execFileAsync(bin, args, {
        encoding: 'utf8',
        timeout: cfg.timeoutMs ?? 10_000,
        maxBuffer: 512 * 1024,
        env,
      });
      return { status: 'delivered', detail: 'codex_queue_accepted' };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & {
        killed?: boolean;
        signal?: string | null;
        stderr?: string;
        code?: number | string;
      };
      if (e.killed || e.signal || e.code === 'ETIMEDOUT') {
        return {
          status: 'unclear',
          reason: 'codex_queue_interrupted_or_timed_out',
          detail: 'codex_queue_subprocess_interrupted',
        };
      }
      const stderr = typeof e.stderr === 'string' ? e.stderr : '';
      if (/no rollout found|invalid thread-store request|thread not found/i.test(stderr)) {
        return {
          status: 'refuse',
          reason: 'codex_thread_not_found',
          detail: 'codex_queue_thread_not_running_or_missing',
        };
      }
      return {
        status: 'unclear',
        reason: 'codex_queue_failed',
        detail: `codex_queue_exit_${String(e.code ?? 'error')}`,
      };
    }
  }
}

interface SignedSocketResponse {
  statusCode: number;
  rawBody: string;
  body: Record<string, unknown>;
  responseAuthValid: boolean;
}

/**
 * Performs a mutual-HMAC-authenticated JSON request over an owner-only Unix socket (N1).
 * Both the outgoing request AND the incoming raw response bytes are authenticated with
 * the supervisor's ephemeral per-launch `sessionSecret` and a fresh random `nonce`.
 */
function requestSignedUnixSocketJson(opts: {
  socketPath: string;
  method: 'GET' | 'POST';
  urlPath: string;
  sessionSecret: string;
  timeoutMs: number;
  body?: Record<string, unknown>;
}): Promise<SignedSocketResponse> {
  return new Promise((resolve, reject) => {
    const rawPayload = opts.body ? JSON.stringify(opts.body) : '';
    const nonce = crypto.randomBytes(16).toString('hex');
    const reqHmac = computeChannelRequestHmac(
      opts.sessionSecret,
      opts.method,
      opts.urlPath,
      nonce,
      rawPayload,
    );

    const headers: Record<string, string | number> = {
      'x-hythe-channel-nonce': nonce,
      'x-hythe-channel-auth': reqHmac,
    };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(rawPayload, 'utf8');
    }

    const req = http.request(
      {
        socketPath: opts.socketPath,
        path: opts.urlPath,
        method: opts.method,
        headers,
        timeout: opts.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const statusCode = res.statusCode ?? 0;
          const rawBody = Buffer.concat(chunks).toString('utf8');
          const resAuthHeader = res.headers['x-hythe-channel-response-auth'];
          const expectedResHmac = computeChannelResponseHmac(
            opts.sessionSecret,
            nonce,
            statusCode,
            rawBody,
          );
          const responseAuthValid =
            typeof resAuthHeader === 'string' && timingSafeHexEqual(resAuthHeader, expectedResHmac);

          let parsed: Record<string, unknown> = {};
          try {
            const candidate = rawBody ? JSON.parse(rawBody) : {};
            parsed = isPlainObject(candidate) ? candidate : { rawError: 'non_object_json' };
          } catch {
            parsed = { rawError: 'non_json_response' };
          }
          resolve({ statusCode, rawBody, body: parsed, responseAuthValid });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('channel_socket_timeout'));
    });
    req.on('error', (err) => {
      reject(err);
    });

    if (opts.body !== undefined) {
      req.write(rawPayload);
    }
    req.end();
  });
}

function verifyProtectedUnixSocket(socketPath: string): { ok: boolean; reason?: string } {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(socketPath);
  } catch {
    return { ok: false, reason: 'channel_socket_missing' };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: 'channel_socket_is_symlink' };
  }
  if (!st.isSocket()) {
    return { ok: false, reason: 'channel_path_not_socket' };
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    return { ok: false, reason: 'channel_socket_wrong_owner' };
  }
  if ((st.mode & 0o077) !== 0) {
    return { ok: false, reason: 'channel_socket_unsafe_permissions' };
  }
  return { ok: true };
}

/**
 * Native Claude Code MCP Channel adapter (`notifications/claude/channel`, NO permission relay).
 *
 * Enforces trusted per-launch restricted-session binding on EVERY preflight and delivery (Rev 4 / N1):
 * 1. Requires `lane.permissionBypassing === false` and `lane.enforcedReadAndReplyOnly === true`.
 * 2. Validates the local trial bundle on disk (`loadAndVerifyTrialLaneBundle`, rejecting hooks/plugins)
 *    and computes its SHA-256 `trialBundleHash`.
 * 3. Reads the supervisor-owned mode-`0600` `bindingRecordFile` and verifies `agentId`,
 *    `trialBundleHash`, and `socketPath`.
 * 4. Independently verifies via Linux `/proc/<sessionPid>` that the bound session process is alive,
 *    owned by the current UID, matches kernel `sessionStartTimeTicks` (blocking PID reuse), matches
 *    `expectedSessionExe`, and carries ALL required restricted CLI flags in `/proc/<sessionPid>/cmdline`.
 * 5. Verifies the Unix socket is owner-only (`0600`, non-symlink) and performs mutual-HMAC-signed
 *    `GET /status` + `POST /ring` (rejecting any peer that cannot sign the response with `sessionSecret`).
 * 6. Independently verifies via `/proc` that the channel server's `channelPid` is an actual OS
 *    descendant of `record.sessionPid` (with matching `sessionStartTimeTicks`), that
 *    `mcpState === 'ready'`, `permissionRelayEnabled === false`, and `toolsExposed === 0`.
 *
 * Trust boundary note: Operates within the same-UID local-user trust boundary.
 */
interface AdmittedLaunchIdentity {
  launchId: string;
  sessionPid: number;
  sessionStartTimeTicks: string;
  channelPid: number;
  bundleHash: string;
}

export class ClaudeChannelAdapter implements DeliveryAdapter {
  /** D2: Retains the admitted per-launch identity verified in preflight through deliver(). */
  private readonly admittedLaunches = new Map<string, AdmittedLaunchIdentity>();
  private verifyLaneAndLaunchBinding(
    lane: LaneConfig,
  ):
    | { ok: true; socketPath: string; record: LaunchBindingRecord; bundleHash: string; timeoutMs: number }
    | { ok: false; outcome: Exclude<DeliveryOutcome, { status: 'delivered' | 'unclear' }> } {
    if (lane.permissionBypassing) {
      return {
        ok: false,
        outcome: {
          status: 'refuse',
          reason: 'permission_bypassing_lane_forbidden',
          detail: 'claude_channel_trial_refuses_permission_bypassing_lane',
        },
      };
    }
    if (!lane.enforcedReadAndReplyOnly) {
      return {
        ok: false,
        outcome: {
          status: 'refuse',
          reason: 'recipient_not_enforced_trial_lane',
          detail: 'claude_channel_requires_enforcedReadAndReplyOnly',
        },
      };
    }
    const cfg = lane.claudeChannel;
    if (!cfg || !cfg.socketPath || !cfg.bindingRecordFile || !cfg.trialBundle) {
      return {
        ok: false,
        outcome: {
          status: 'refuse',
          reason: 'missing_claude_channel_binding',
          detail: 'claude_channel_requires_socket_bindingRecord_and_trial_bundle',
        },
      };
    }

    const bundle = loadAndVerifyTrialLaneBundle(cfg.trialBundle, lane.agentId);
    if (!bundle.valid || !bundle.bundleHash) {
      return {
        ok: false,
        outcome: {
          status: 'refuse',
          reason: 'invalid_trial_lane_bundle',
          detail: bundle.errors[0] ?? 'trial_bundle_validation_failed',
        },
      };
    }

    const socketPath = path.resolve(expandHomePath(cfg.socketPath));
    const recRes = readLaunchBindingRecord(expandHomePath(cfg.bindingRecordFile));
    if (!recRes.ok) {
      return {
        ok: false,
        outcome: {
          status: 'refuse',
          reason: recRes.reason,
          detail: recRes.detail,
        },
      };
    }
    const record = recRes.record;

    if (
      record.agentId !== lane.agentId ||
      record.trialBundleHash !== bundle.bundleHash ||
      path.resolve(record.socketPath) !== socketPath
    ) {
      return {
        ok: false,
        outcome: {
          status: 'refuse',
          reason: 'launch_binding_mismatch',
          detail: 'binding_record_agent_bundle_or_socket_mismatch',
        },
      };
    }

    // Independently verify the bound session process in `/proc/<sessionPid>`.
    const procCheck = verifyRestrictedSessionProcess(record, cfg.expectedSessionExe);
    if (!procCheck.ok) {
      return {
        ok: false,
        outcome: {
          status: 'refuse',
          reason: procCheck.reason ?? 'session_process_unverified',
          detail: procCheck.detail ?? 'restricted_session_proc_check_failed',
        },
      };
    }

    const sockCheck = verifyProtectedUnixSocket(socketPath);
    if (!sockCheck.ok) {
      return {
        ok: false,
        outcome: {
          status: 'refuse',
          reason: sockCheck.reason ?? 'channel_socket_invalid',
          detail: 'claude_channel_socket_unavailable_or_unsafe',
        },
      };
    }

    return {
      ok: true,
      socketPath,
      record,
      bundleHash: bundle.bundleHash,
      timeoutMs: cfg.timeoutMs ?? 5_000,
    };
  }

  public async preflight(
    lane: LaneConfig,
  ): Promise<Exclude<DeliveryOutcome, { status: 'delivered' | 'unclear' }> | null> {
    const check = this.verifyLaneAndLaunchBinding(lane);
    if (!check.ok) return check.outcome;

    let res: SignedSocketResponse;
    try {
      res = await requestSignedUnixSocketJson({
        socketPath: check.socketPath,
        method: 'GET',
        urlPath: '/status',
        sessionSecret: check.record.sessionSecret,
        timeoutMs: check.timeoutMs,
      });
    } catch {
      return {
        status: 'refuse',
        reason: 'channel_peer_unreachable',
        detail: 'claude_channel_socket_connection_failed',
      };
    }

    // Mutual HMAC check (N1): reject any peer that did not sign the exact response bytes!
    if (!res.responseAuthValid) {
      return {
        status: 'refuse',
        reason: 'channel_response_auth_invalid',
        detail: 'channel_peer_failed_mutual_hmac_verification',
      };
    }

    if (res.statusCode === 401 || res.statusCode === 403) {
      return {
        status: 'refuse',
        reason: 'channel_binding_rejected',
        detail: String(res.body.error ?? 'unauthorized'),
      };
    }
    if (res.statusCode !== 200) {
      return {
        status: 'refuse',
        reason: 'channel_status_error',
        detail: `channel_status_http_${res.statusCode}`,
      };
    }

    const status = res.body as Partial<ChannelStatusPayload>;
    if (
      status.protocol !== 'claude/channel' ||
      status.agentId !== lane.agentId ||
      status.launchId !== check.record.launchId ||
      status.sessionPid !== check.record.sessionPid ||
      status.trialBundleHash !== check.bundleHash
    ) {
      return {
        status: 'refuse',
        reason: 'channel_recipient_unverified',
        detail: 'channel_peer_identity_launch_or_bundle_hash_mismatch',
      };
    }

    // Independently verify via `/proc` that the channel server PID is an OS descendant of sessionPid.
    if (typeof status.channelPid !== 'number' || !Number.isInteger(status.channelPid)) {
      return {
        status: 'refuse',
        reason: 'channel_pid_invalid',
        detail: 'channel_status_missing_valid_channel_pid',
      };
    }
    const lineage = verifyProcessLineage(
      status.channelPid,
      check.record.sessionPid,
      check.record.sessionStartTimeTicks,
    );
    if (!lineage.ok) {
      return {
        status: 'refuse',
        reason: 'channel_lineage_unverified',
        detail: lineage.reason ?? 'channel_pid_not_descendant_of_restricted_session',
      };
    }

    if (status.permissionRelayEnabled !== false || status.toolsExposed !== 0) {
      return {
        status: 'refuse',
        reason: 'channel_unsafe_capabilities',
        detail: 'channel_must_not_expose_permission_relay_or_tools',
      };
    }
    if (status.mcpState === 'closed') {
      return {
        status: 'refuse',
        reason: 'channel_mcp_closed',
        detail: 'claude_channel_mcp_transport_closed',
      };
    }
    if (status.mcpState !== 'ready' || status.mcpInitialized !== true) {
      return {
        status: 'hold',
        reason: 'channel_mcp_not_ready',
        detail: `waiting_for_mcp_ready_state_${String(status.mcpState ?? 'unknown')}`,
      };
    }
    if (status.busy === true) {
      return {
        status: 'hold',
        reason: 'channel_busy',
        detail: 'claude_channel_reported_busy',
      };
    }

    // D2: Record exact admitted launch + peer lineage identity to verify again at deliver().
    this.admittedLaunches.set(lane.agentId, {
      launchId: check.record.launchId,
      sessionPid: check.record.sessionPid,
      sessionStartTimeTicks: check.record.sessionStartTimeTicks,
      channelPid: status.channelPid,
      bundleHash: check.bundleHash,
    });

    return null;
  }

  public async deliver(
    lane: LaneConfig,
    line: string,
    ctx: DeliveryContext,
  ): Promise<DeliveryOutcome> {
    const check = this.verifyLaneAndLaunchBinding(lane);
    if (!check.ok) return check.outcome;

    // D2: Enforce admitted launch identity continuity & repeat peer lineage check right at deliver()!
    const admitted = this.admittedLaunches.get(lane.agentId);
    this.admittedLaunches.delete(lane.agentId);
    if (!admitted) {
      return {
        status: 'refuse',
        reason: 'delivery_without_admitted_preflight',
        detail: 'channel_delivery_requires_prior_preflight_admission',
      };
    }
    if (
      admitted.launchId !== check.record.launchId ||
      admitted.sessionPid !== check.record.sessionPid ||
      admitted.sessionStartTimeTicks !== check.record.sessionStartTimeTicks ||
      admitted.bundleHash !== check.bundleHash
    ) {
      return {
        status: 'refuse',
        reason: 'launch_identity_changed_since_preflight',
        detail: 'bound_session_identity_changed_before_deliver',
      };
    }
    const lineageAtDeliver = verifyProcessLineage(
      admitted.channelPid,
      check.record.sessionPid,
      check.record.sessionStartTimeTicks,
    );
    if (!lineageAtDeliver.ok) {
      return {
        status: 'refuse',
        reason: 'channel_lineage_changed_before_deliver',
        detail: lineageAtDeliver.reason ?? 'channel_pid_lineage_invalid_at_deliver',
      };
    }

    try {
      const res = await requestSignedUnixSocketJson({
        socketPath: check.socketPath,
        method: 'POST',
        urlPath: '/ring',
        sessionSecret: check.record.sessionSecret,
        timeoutMs: check.timeoutMs,
        body: {
          agentId: lane.agentId,
          launchId: check.record.launchId,
          tenantId: ctx.tenantId,
          messageId: ctx.messageId,
          sender: ctx.sender,
          line,
          trialBundleHash: check.bundleHash,
        },
      });

      if (!res.responseAuthValid) {
        return {
          status: 'unclear',
          reason: 'channel_response_auth_invalid',
          detail: 'channel_peer_failed_mutual_hmac_on_deliver',
        };
      }

      if (
        res.statusCode === 200 &&
        res.body.delivered === true &&
        res.body.launchId === check.record.launchId &&
        res.body.channelPid === admitted.channelPid
      ) {
        return { status: 'delivered', detail: 'claude_channel_pushed' };
      }
      if (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 400) {
        return {
          status: 'refuse',
          reason: String(res.body.error ?? 'channel_rejected'),
          detail: `claude_channel_http_${res.statusCode}`,
        };
      }
      // 409/502/503/504/other after in_progress -> conservative `unclear`, NEVER auto-resend (N2).
      return {
        status: 'unclear',
        reason: String(res.body.error ?? 'channel_uncertain_delivery'),
        detail: `claude_channel_http_${res.statusCode}`,
      };
    } catch {
      return {
        status: 'unclear',
        reason: 'channel_interrupted_or_timed_out',
        detail: 'claude_channel_transport_interrupted',
      };
    }
  }
}

/**
 * Fail-closed adapter for lanes without a verified safe push mechanism
 * (e.g. agy 1.6.1, or permission-bypassing Claude lanes).
 */
export class UnavailableChannelAdapter implements DeliveryAdapter {
  public async preflight(
    lane: LaneConfig,
  ): Promise<Exclude<DeliveryOutcome, { status: 'delivered' | 'unclear' }> | null> {
    return {
      status: 'refuse',
      reason: 'native_channel_unavailable',
      detail: `no_safe_native_queue_for_${lane.agentId}`,
    };
  }

  public async deliver(lane: LaneConfig): Promise<DeliveryOutcome> {
    return {
      status: 'refuse',
      reason: 'native_channel_unavailable',
      detail: `no_safe_native_queue_for_${lane.agentId}`,
    };
  }
}

export function createDeliveryAdapter(lane: LaneConfig): DeliveryAdapter {
  switch (lane.deliveryMode) {
    case 'codex-queue':
      return new CodexQueueAdapter();
    case 'claude-channel':
      return new ClaudeChannelAdapter();
    case 'unavailable':
      return new UnavailableChannelAdapter();
  }
}
