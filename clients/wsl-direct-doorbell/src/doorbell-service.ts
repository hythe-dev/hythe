import fs from 'node:fs';
import { DurableDedupeStore } from './dedupe.js';
import { evaluateRingGate, formatRingLine } from './gate.js';
import { LaneHubClient } from './hub-client.js';
import { HytheHttpClient, type HytheHttpAuth } from './hythe-http.js';
import { StructuredLogger } from './logger.js';
import { TmuxController } from './pane.js';
import { LaneRateLimiter } from './rate-limit.js';
import { readProtectedSecretFile } from './secrets.js';
import type { DoorbellConfig, LaneConfig, PendingRing } from './types.js';

interface LaneRuntime {
  lane: LaneConfig;
  auth: HytheHttpAuth;
  hub: LaneHubClient;
  pending: PendingRing[];
  inFlightIds: Set<string>;
  processing: boolean;
  pollTimer: NodeJS.Timeout | null;
}

/**
 * Direct Doorbell Service for WS01 WSL lanes.
 * - Outbound WebSocket only (zero listening ports).
 * - One WS connection per enabled allowlisted lane.
 * - Strict Ring Gate backed by Hythe MCP HTTP `get_message_detail(..., markAsRead: false)`.
 * - Per-lane pending queue that polls tmux ONLY while a ring is pending, with max hold timeout.
 * - Durable dedupe across restarts, 6/hr per-lane rate limit, and sentinel-file off switch.
 */
export class DirectDoorbellService {
  private readonly cfg: DoorbellConfig;
  private readonly logger: StructuredLogger;
  private readonly dedupe: DurableDedupeStore;
  private readonly rateLimiter: LaneRateLimiter;
  private readonly httpClient: HytheHttpClient;
  private readonly tmux: TmuxController;
  private readonly runtimes: Map<string, LaneRuntime> = new Map();
  private started = false;
  private stopped = false;

  constructor(cfg: DoorbellConfig, logger?: StructuredLogger) {
    this.cfg = cfg;
    this.logger = logger ?? new StructuredLogger({ logFile: cfg.logFile });
    this.dedupe = new DurableDedupeStore(cfg.dedupeFile);
    this.rateLimiter = new LaneRateLimiter(cfg.maxRingsPerHourPerLane, cfg.rateLimitWindowMs);
    this.httpClient = new HytheHttpClient(cfg.hytheHttpUrl, cfg.httpTimeoutMs);
    this.tmux = new TmuxController(cfg.tmuxSocket, cfg.enterDelayMs);
  }

  public start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;

    const apiKey = readProtectedSecretFile(this.cfg.apiKeyFile, 'apiKeyFile');
    const enabledLanes = this.cfg.lanes.filter((l) => l.enabled);

    for (const lane of enabledLanes) {
      const agentKey = lane.agentKeyFile
        ? readProtectedSecretFile(lane.agentKeyFile, `lane(${lane.agentId}).agentKeyFile`)
        : undefined;
      const auth: HytheHttpAuth = {
        apiKey,
        agentId: lane.agentId,
        agentKey,
      };

      const hub = new LaneHubClient({
        wsUrl: this.cfg.messageHubWsUrl,
        laneId: lane.agentId,
        apiKey,
        agentKey,
        heartbeatIntervalMs: this.cfg.heartbeatIntervalMs,
        reconnectBaseMs: this.cfg.reconnectBaseMs,
        reconnectMaxMs: this.cfg.reconnectMaxMs,
        logger: this.logger,
        onMessageNew: (messageId) => {
          void this.handleIncomingMessageId(lane.agentId, messageId, 'ws');
        },
        onRegistered: ({ isReconnect }) => {
          if (isReconnect || this.cfg.catchUpOnInitialConnect) {
            void this.runReconnectCatchUp(lane.agentId);
          }
        },
      });

      this.runtimes.set(lane.agentId, {
        lane,
        auth,
        hub,
        pending: [],
        inFlightIds: new Set(),
        processing: false,
        pollTimer: null,
      });
    }

    this.logger.info('doorbell_started', {
      enabledLanes: enabledLanes.map((l) => l.agentId),
      dedupeCount: this.dedupe.size(),
      offSwitchFile: this.cfg.offSwitchFile,
    });

    for (const rt of this.runtimes.values()) {
      rt.hub.start();
    }
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    for (const rt of this.runtimes.values()) {
      if (rt.pollTimer) {
        clearTimeout(rt.pollTimer);
        rt.pollTimer = null;
      }
      rt.pending.length = 0;
      rt.inFlightIds.clear();
    }
    await Promise.all(Array.from(this.runtimes.values()).map((rt) => rt.hub.stop()));
    this.logger.info('doorbell_stopped');
  }

  public isOffSwitchActive(): boolean {
    return fs.existsSync(this.cfg.offSwitchFile);
  }

  public isLaneConnected(laneId: string): boolean {
    return this.runtimes.get(laneId)?.hub.isRegistered() ?? false;
  }

  public getPendingCount(laneId: string): number {
    return this.runtimes.get(laneId)?.pending.length ?? 0;
  }

  private async runReconnectCatchUp(laneId: string): Promise<void> {
    const rt = this.runtimes.get(laneId);
    if (!rt || this.stopped) return;
    try {
      const ids = await this.httpClient.listUnreadMessageIds(rt.auth, 20);
      this.logger.info('catchup_inbox_read', { laneId, count: ids.length });
      // get_ai_messages returns newest-first; iterate oldest-first to preserve chronological order.
      for (const messageId of ids.slice().reverse()) {
        if (this.stopped) break;
        await this.handleIncomingMessageId(laneId, messageId, 'catchup');
      }
    } catch (err) {
      this.logger.warn('catchup_inbox_failed', {
        laneId,
        error: err instanceof Error ? err.message : 'catchup_error',
      });
    }
  }

  private async handleIncomingMessageId(
    laneId: string,
    messageId: string,
    source: 'ws' | 'catchup',
  ): Promise<void> {
    const rt = this.runtimes.get(laneId);
    if (!rt || this.stopped) return;

    if (this.dedupe.has(messageId)) {
      this.logger.info('ring_deduped', { laneId, messageId, source, reason: 'already_delivered' });
      return;
    }
    if (rt.inFlightIds.has(messageId)) {
      this.logger.info('ring_deduped', { laneId, messageId, source, reason: 'already_pending' });
      return;
    }

    rt.inFlightIds.add(messageId);
    try {
      const meta = await this.httpClient.getMessageMetadata(rt.auth, messageId);
      if (!meta) {
        rt.inFlightIds.delete(messageId);
        this.logger.warn('ring_rejected', {
          laneId,
          messageId,
          source,
          reason: 'message_detail_not_found',
        });
        return;
      }

      const decision = evaluateRingGate(this.cfg, rt.lane, meta);
      if (!decision.allowed || !decision.sender) {
        rt.inFlightIds.delete(messageId);
        this.logger.info('ring_rejected', {
          laneId,
          messageId,
          source,
          sender: meta.authoredBy || meta.from,
          messageType: meta.messageType,
          attributionSource: meta.attributionSource,
          reason: decision.reason,
        });
        return;
      }

      const line = formatRingLine(rt.lane, meta.messageId, decision.sender);
      rt.pending.push({
        messageId: meta.messageId,
        laneId,
        sender: decision.sender,
        messageType: meta.messageType,
        line,
        enqueuedAt: Date.now(),
        source,
      });

      this.logger.info('ring_enqueued', {
        laneId,
        messageId: meta.messageId,
        sender: decision.sender,
        messageType: meta.messageType,
        source,
        pendingCount: rt.pending.length,
      });

      void this.processLaneQueue(rt);
    } catch (err) {
      rt.inFlightIds.delete(messageId);
      this.logger.warn('ring_metadata_fetch_failed', {
        laneId,
        messageId,
        source,
        error: err instanceof Error ? err.message : 'fetch_error',
      });
    }
  }

  private async processLaneQueue(rt: LaneRuntime): Promise<void> {
    if (rt.processing || this.stopped) return;
    rt.processing = true;
    try {
      while (!this.stopped && rt.pending.length > 0) {
        const ring = rt.pending[0];

        // Dedupe re-check in case another path delivered it.
        if (this.dedupe.has(ring.messageId)) {
          rt.pending.shift();
          rt.inFlightIds.delete(ring.messageId);
          continue;
        }

        // Max hold timeout check
        const heldMs = Date.now() - ring.enqueuedAt;
        if (heldMs > this.cfg.maxHoldMs) {
          rt.pending.shift();
          rt.inFlightIds.delete(ring.messageId);
          this.logger.warn('ring_hold_expired', {
            laneId: rt.lane.agentId,
            messageId: ring.messageId,
            reason: ring.lastBlockedReason ?? 'max_hold_exceeded',
          });
          continue;
        }

        // Off-switch sentinel check before EVERY delivery
        if (this.isOffSwitchActive()) {
          if (ring.lastBlockedReason !== 'off_switch') {
            ring.lastBlockedReason = 'off_switch';
            this.logger.warn('delivery_blocked_off_switch', {
              laneId: rt.lane.agentId,
              messageId: ring.messageId,
              offSwitchFile: this.cfg.offSwitchFile,
              pendingCount: rt.pending.length,
            });
          }
          this.schedulePendingPoll(rt);
          return;
        }

        // Per-lane rate limit check (max 6 rings/hr)
        const rate = this.rateLimiter.canRing(rt.lane.agentId);
        if (!rate.allowed) {
          rt.pending.shift();
          rt.inFlightIds.delete(ring.messageId);
          this.logger.warn('ring_rate_limited', {
            laneId: rt.lane.agentId,
            messageId: ring.messageId,
            ringsInWindow: rate.count,
            maxRings: this.cfg.maxRingsPerHourPerLane,
          });
          continue;
        }

        // Inspect tmux pane safety & idle/busy/half-typed/ghost-text state
        const inspection = await this.tmux.inspectPane(rt.lane);

        if (
          inspection.verdict === 'dead_pane' ||
          inspection.verdict === 'bare_shell' ||
          inspection.verdict === 'unexpected_command' ||
          inspection.verdict === 'pane_missing'
        ) {
          // Permanent safety refusal — drop cleanly and log; never type into dead/shell panes.
          rt.pending.shift();
          rt.inFlightIds.delete(ring.messageId);
          this.logger.warn('ring_refused_pane_unsafe', {
            laneId: rt.lane.agentId,
            tmuxTarget: rt.lane.tmuxTarget,
            messageId: ring.messageId,
            verdict: inspection.verdict,
            detail: inspection.detail,
            command: inspection.command,
            paneDead: inspection.paneDead,
          });
          continue;
        }

        if (inspection.verdict !== 'idle') {
          // Hold in pending queue (busy, half_typed_input, copy_mode, transient tmux_error)
          // and poll ONLY while pending.
          if (ring.lastBlockedReason !== inspection.verdict) {
            ring.lastBlockedReason = inspection.verdict;
            this.logger.info('ring_held', {
              laneId: rt.lane.agentId,
              tmuxTarget: rt.lane.tmuxTarget,
              messageId: ring.messageId,
              verdict: inspection.verdict,
              detail: inspection.detail,
              pendingCount: rt.pending.length,
            });
          }
          this.schedulePendingPoll(rt);
          return;
        }

        // Final off-switch check immediately before typing
        if (this.isOffSwitchActive()) {
          ring.lastBlockedReason = 'off_switch';
          this.logger.warn('delivery_blocked_off_switch', {
            laneId: rt.lane.agentId,
            messageId: ring.messageId,
            offSwitchFile: this.cfg.offSwitchFile,
          });
          this.schedulePendingPoll(rt);
          return;
        }

        // Deliver single fixed line into tmux pane
        try {
          await this.tmux.sendSingleLine(rt.lane.tmuxTarget, ring.line);
        } catch (err) {
          this.logger.error('ring_send_failed', {
            laneId: rt.lane.agentId,
            tmuxTarget: rt.lane.tmuxTarget,
            messageId: ring.messageId,
            error: err instanceof Error ? err.message : 'tmux_send_error',
          });
          this.schedulePendingPoll(rt);
          return;
        }

        this.dedupe.markDelivered(ring.messageId, rt.lane.agentId);
        const ringsInWindow = this.rateLimiter.recordRing(rt.lane.agentId);
        rt.pending.shift();
        rt.inFlightIds.delete(ring.messageId);

        this.logger.info('ring_delivered', {
          laneId: rt.lane.agentId,
          tmuxTarget: rt.lane.tmuxTarget,
          messageId: ring.messageId,
          sender: ring.sender,
          messageType: ring.messageType,
          source: ring.source,
          ghostTextDetected: inspection.ghostTextDetected,
          ringsInWindow,
          pendingCount: rt.pending.length,
        });

        // Brief settle pause before evaluating the next queued ring so two rings
        // delivered together do not clobber each other in the agent's input box.
        if (rt.pending.length > 0 && !this.stopped) {
          await new Promise<void>((resolve) => setTimeout(resolve, this.cfg.postDeliverDelayMs));
        }
      }
    } finally {
      rt.processing = false;
      if (rt.pending.length === 0 && rt.pollTimer) {
        clearTimeout(rt.pollTimer);
        rt.pollTimer = null;
      }
    }
  }

  private schedulePendingPoll(rt: LaneRuntime): void {
    if (this.stopped || rt.pollTimer || rt.pending.length === 0) return;
    rt.pollTimer = setTimeout(() => {
      rt.pollTimer = null;
      if (!this.stopped && rt.pending.length > 0) {
        void this.processLaneQueue(rt);
      }
    }, this.cfg.pendingPollIntervalMs);
    rt.pollTimer.unref?.();
  }
}
