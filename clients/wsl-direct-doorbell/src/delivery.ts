import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { TmuxController } from './pane.js';
import type { DeliveryOutcome, LaneConfig } from './types.js';

const execFileAsync = promisify(execFile);

export interface DeliveryAdapter {
  /**
   * Non-mutating readiness check before persisting `in_progress` in durable dedupe.
   * Returns null if ready to attempt delivery, or a `hold` / `refuse` outcome.
   */
  preflight(lane: LaneConfig): Promise<Exclude<DeliveryOutcome, { status: 'delivered' | 'unclear' }> | null>;

  /**
   * Executes the delivery AFTER durable `in_progress` has been fsync'd to disk.
   * Must return `unclear` whenever delivery may have partially happened or timed out.
   */
  deliver(lane: LaneConfig, line: string): Promise<DeliveryOutcome>;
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

  public async deliver(lane: LaneConfig, line: string): Promise<DeliveryOutcome> {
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
      // Timeout or signal mid-invocation -> delivery outcome is UNCLEAR; never auto-resend.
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
      // Non-zero exit after invoking the daemon may have partially queued; fail safe as unclear.
      return {
        status: 'unclear',
        reason: 'codex_queue_failed',
        detail: `codex_queue_exit_${String(e.code ?? 'error')}`,
      };
    }
  }
}

/**
 * Hardened tmux typing fallback adapter.
 * Prohibited on any permission-bypassing lane because the check-to-Enter TOCTOU race
 * cannot be 100% closed at the PTY boundary.
 */
export class TmuxFallbackAdapter implements DeliveryAdapter {
  private readonly tmux: TmuxController;
  private lastGhostDetected = false;

  constructor(tmux: TmuxController) {
    this.tmux = tmux;
  }

  public async preflight(
    lane: LaneConfig,
  ): Promise<Exclude<DeliveryOutcome, { status: 'delivered' | 'unclear' }> | null> {
    if (lane.permissionBypassing) {
      return {
        status: 'refuse',
        reason: 'tmux_fallback_forbidden_on_bypassing_lane',
        detail: 'permission_bypassing_lane_cannot_use_tmux_fallback',
      };
    }

    const inspection = await this.tmux.inspectPane(lane);
    this.lastGhostDetected = Boolean(inspection.ghostTextDetected);

    if (
      inspection.verdict === 'dead_pane' ||
      inspection.verdict === 'bare_shell' ||
      inspection.verdict === 'unexpected_command' ||
      inspection.verdict === 'pane_missing'
    ) {
      return {
        status: 'refuse',
        reason: inspection.verdict,
        detail: inspection.detail,
        command: inspection.command,
        paneDead: inspection.paneDead,
      };
    }

    if (inspection.verdict !== 'idle') {
      return {
        status: 'hold',
        reason: inspection.verdict,
        detail: inspection.detail,
      };
    }

    return null;
  }

  public async deliver(lane: LaneConfig, line: string): Promise<DeliveryOutcome> {
    if (lane.permissionBypassing) {
      return {
        status: 'refuse',
        reason: 'tmux_fallback_forbidden_on_bypassing_lane',
        detail: 'permission_bypassing_lane_cannot_use_tmux_fallback',
      };
    }

    try {
      const res = await this.tmux.sendSingleLineWithReverify(lane, line);
      if (!res.delivered) {
        return {
          status: 'unclear',
          reason: res.interruptedReason ?? 'interrupted_before_enter',
          detail: 'tmux_delivery_aborted_before_enter',
        };
      }
      return {
        status: 'delivered',
        detail: 'tmux_fallback_delivered',
        ghostTextDetected: this.lastGhostDetected,
      };
    } catch {
      return {
        status: 'unclear',
        reason: 'tmux_send_error_mid_delivery',
        detail: 'tmux_send_threw_after_in_progress',
      };
    }
  }
}

/**
 * Fail-closed adapter for tools without a verified native push/queue channel
 * (e.g. Claude Code 2.1.357 without --channels, agy 1.6.1).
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

export function createDeliveryAdapter(
  lane: LaneConfig,
  tmux: TmuxController,
): DeliveryAdapter {
  switch (lane.deliveryMode) {
    case 'codex-queue':
      return new CodexQueueAdapter();
    case 'tmux-fallback':
      return new TmuxFallbackAdapter(tmux);
    case 'claude-channel-unavailable':
      return new UnavailableChannelAdapter();
  }
}
