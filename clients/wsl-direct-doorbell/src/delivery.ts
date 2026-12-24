import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ChannelStatusPayload } from './claude-channel-server.js';
import { expandHomePath, readProtectedSecretFile } from './secrets.js';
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

function requestUnixSocketJson(opts: {
  socketPath: string;
  method: 'GET' | 'POST';
  urlPath: string;
  token: string;
  timeoutMs: number;
  body?: Record<string, unknown>;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body ? JSON.stringify(opts.body) : undefined;
    const headers: Record<string, string | number> = {
      'x-hythe-channel-token': opts.token,
    };
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload, 'utf8');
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
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed: Record<string, unknown> = {};
          try {
            parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          } catch {
            parsed = { rawError: 'non_json_response' };
          }
          resolve({ statusCode: res.statusCode ?? 0, body: parsed });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('channel_socket_timeout'));
    });
    req.on('error', (err) => {
      reject(err);
    });

    if (payload !== undefined) {
      req.write(payload);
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
 * Enforces trusted restricted-lane binding on EVERY preflight and delivery (F2 + F6):
 * 1. Requires `lane.permissionBypassing === false` and `lane.enforcedReadAndReplyOnly === true`.
 * 2. Validates the local trial bundle on disk (`loadAndVerifyTrialLaneBundle`) and computes
 *    its SHA-256 `trialBundleHash`.
 * 3. Reads the protected `bindingTokenFile` (0400/0600 non-symlink) and verifies the Unix
 *    socket is owner-only (`0600`) and not a symlink.
 * 4. Queries `GET /status` over the socket to confirm matching `agentId`, matching
 *    `trialBundleHash`, `mcpInitialized === true`, `permissionRelayEnabled === false`,
 *    `toolsExposed === 0`, and `!busy`.
 * 5. Delivers ONLY the fixed `[HYTHE RING]` line via `POST /ring`, returning `unclear` on
 *    timeout/transport interruption so it is NEVER auto-resent.
 */
export class ClaudeChannelAdapter implements DeliveryAdapter {
  private verifyLaneAndBundle(
    lane: LaneConfig,
  ):
    | { ok: true; socketPath: string; token: string; bundleHash: string; timeoutMs: number }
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
    if (!cfg || !cfg.socketPath || !cfg.bindingTokenFile || !cfg.trialBundle) {
      return {
        ok: false,
        outcome: {
          status: 'refuse',
          reason: 'missing_claude_channel_binding',
          detail: 'claude_channel_requires_socket_token_and_trial_bundle',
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

    let token: string;
    try {
      token = readProtectedSecretFile(cfg.bindingTokenFile, `lane(${lane.agentId}).bindingTokenFile`);
    } catch (err) {
      return {
        ok: false,
        outcome: {
          status: 'refuse',
          reason: 'invalid_channel_binding_token',
          detail: err instanceof Error ? err.message : 'binding_token_unreadable',
        },
      };
    }

    const socketPath = path.resolve(expandHomePath(cfg.socketPath));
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
      token,
      bundleHash: bundle.bundleHash,
      timeoutMs: cfg.timeoutMs ?? 5_000,
    };
  }

  public async preflight(
    lane: LaneConfig,
  ): Promise<Exclude<DeliveryOutcome, { status: 'delivered' | 'unclear' }> | null> {
    const check = this.verifyLaneAndBundle(lane);
    if (!check.ok) return check.outcome;

    let res: { statusCode: number; body: Record<string, unknown> };
    try {
      res = await requestUnixSocketJson({
        socketPath: check.socketPath,
        method: 'GET',
        urlPath: '/status',
        token: check.token,
        timeoutMs: check.timeoutMs,
      });
    } catch {
      return {
        status: 'refuse',
        reason: 'channel_peer_unreachable',
        detail: 'claude_channel_socket_connection_failed',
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
      status.trialBundleHash !== check.bundleHash
    ) {
      return {
        status: 'refuse',
        reason: 'channel_recipient_unverified',
        detail: 'channel_peer_identity_or_bundle_hash_mismatch',
      };
    }
    if (status.permissionRelayEnabled !== false || status.toolsExposed !== 0) {
      return {
        status: 'refuse',
        reason: 'channel_unsafe_capabilities',
        detail: 'channel_must_not_expose_permission_relay_or_tools',
      };
    }
    if (status.mcpInitialized !== true) {
      return {
        status: 'hold',
        reason: 'channel_mcp_not_initialized',
        detail: 'waiting_for_claude_session_mcp_initialize',
      };
    }
    if (status.busy === true) {
      return {
        status: 'hold',
        reason: 'channel_busy',
        detail: 'claude_channel_reported_busy',
      };
    }

    return null;
  }

  public async deliver(
    lane: LaneConfig,
    line: string,
    ctx: DeliveryContext,
  ): Promise<DeliveryOutcome> {
    const check = this.verifyLaneAndBundle(lane);
    if (!check.ok) return check.outcome;

    try {
      const res = await requestUnixSocketJson({
        socketPath: check.socketPath,
        method: 'POST',
        urlPath: '/ring',
        token: check.token,
        timeoutMs: check.timeoutMs,
        body: {
          agentId: lane.agentId,
          tenantId: ctx.tenantId,
          messageId: ctx.messageId,
          sender: ctx.sender,
          line,
          trialBundleHash: check.bundleHash,
        },
      });

      if (res.statusCode === 200 && res.body.delivered === true) {
        return { status: 'delivered', detail: 'claude_channel_pushed' };
      }
      if (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 400) {
        return {
          status: 'refuse',
          reason: String(res.body.error ?? 'channel_rejected'),
          detail: `claude_channel_http_${res.statusCode}`,
        };
      }
      if (res.statusCode === 409 || res.statusCode === 503) {
        return {
          status: 'unclear',
          reason: String(res.body.error ?? 'channel_unavailable_at_deliver'),
          detail: `claude_channel_http_${res.statusCode}`,
        };
      }
      return {
        status: 'unclear',
        reason: 'channel_unexpected_response',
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
