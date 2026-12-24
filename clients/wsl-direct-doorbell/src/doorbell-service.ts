import fs from 'node:fs';
import { DurableDedupeStore, makeDedupeKey } from './dedupe.js';
import { createDeliveryAdapter, type DeliveryAdapter } from './delivery.js';
import { evaluateRingGate, formatRingLine } from './gate.js';
import { LaneHubClient, type IncomingHubEvent } from './hub-client.js';
import { HytheHttpClient, type HytheHttpAuth } from './hythe-http.js';
import { StructuredLogger } from './logger.js';
import { LaneRateLimiter } from './rate-limit.js';
import { readProtectedSecretFile } from './secrets.js';
import { loadAndVerifyTrialLaneBundle } from './trial-enforcement.js';
import type { DoorbellConfig, LaneConfig, PendingRing } from './types.js';

interface LaneRuntime {
  lane: LaneConfig;
  auth: HytheHttpAuth;
  adapter: DeliveryAdapter;
  hub: LaneHubClient;
  verifiedTenantId: string | null;
  reconciling: boolean;
  bufferedEvents: IncomingHubEvent[];
  pending: PendingRing[];
  inFlightIds: Set<string>;
  processing: boolean;
  processingPromise: Promise<void> | null;
  pollTimer: NodeJS.Timeout | null;
}

export interface DirectDoorbellHooks {
  /** Optional clock provider for deterministic tests (sleep/clock-jump, staleness, reply timeout). */
  nowFn?: () => number;
  /** Optional test hook invoked immediately AFTER `in_progress` is fsync'd and BEFORE `adapter.deliver`. */
  afterMarkInProgressHook?: (laneId: string, messageId: string) => Promise<void> | void;
  /** Optional test hook invoked immediately AFTER `awaiting_reply` is fsync'd. */
  afterMarkAwaitingReplyHook?: (laneId: string, messageId: string) => Promise<void> | void;
}

/**
 * Direct Doorbell Service for WS01 WSL lanes (Rev 3).
 * - Outbound WebSocket only (zero listening ports).
 * - NO tmux typing delivery path (removed in F1). Supports ONLY native `claude-channel`
 *   (authenticated Unix socket to verified restricted trial bundle, zero permission relay)
 *   and `codex-queue` (`codex queue --thread`, never `--resume`).
 * - On EVERY connect: buffers incoming WS events, runs ONE bounded paginated catch-up
 *   reconcile pass (reporting overflow explicitly rather than silently truncating),
 *   then drains buffered events through durable dedupe (`tenant + lane + messageId`).
 * - Pre-delivery recheck: tenant, target lane, credential-proven allowed sender,
 *   messageType task/query, direct send (not broadcast/forwarded), fresh, and active.
 * - Marks `in_progress` durably BEFORE delivery; unclear/interrupted/crashed deliveries
 *   become `unclear` tombstones that are NEVER evicted and NEVER auto-resent.
 * - Tracks ring -> reply state on Hythe with paginated, credential-attributed proof;
 *   marks `no_reply` after `replyTimeoutMs` without resending.
 * - Orderly `stop()` awaits in-flight delivery completion so persistence boundaries finish cleanly.
 */
export class DirectDoorbellService {
  private readonly cfg: DoorbellConfig;
  private readonly logger: StructuredLogger;
  private readonly dedupe: DurableDedupeStore;
  private readonly rateLimiter: LaneRateLimiter;
  private readonly httpClient: HytheHttpClient;
  private readonly nowFn: () => number;
  private readonly hooks: DirectDoorbellHooks;
  private readonly runtimes: Map<string, LaneRuntime> = new Map();
  private apiKey = '';
  private replyWatcherTimer: NodeJS.Timeout | null = null;
  private replyCheckInFlight = false;
  private replyCheckPromise: Promise<void> | null = null;
  private started = false;
  private stopped = false;

  constructor(cfg: DoorbellConfig, logger?: StructuredLogger, hooks?: DirectDoorbellHooks) {
    this.cfg = cfg;
    this.logger = logger ?? new StructuredLogger({ logFile: cfg.logFile });
    this.nowFn = hooks?.nowFn ?? (() => Date.now());
    this.hooks = hooks ?? {};
    this.dedupe = new DurableDedupeStore(cfg.dedupeFile, {
      protectedFreshnessMs: cfg.maxMessageAgeMs + cfg.maxFutureSkewMs,
      maxEntries: cfg.dedupeMaxEntries,
    });
    this.rateLimiter = new LaneRateLimiter(cfg.maxRingsPerHourPerLane, cfg.rateLimitWindowMs);
    this.httpClient = new HytheHttpClient(cfg.hytheHttpUrl, cfg.httpTimeoutMs);
  }

  public start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;

    this.apiKey = readProtectedSecretFile(this.cfg.apiKeyFile, 'apiKeyFile');
    const enabledLanes = this.cfg.lanes.filter((l) => l.enabled);

    for (const lane of enabledLanes) {
      // Fail closed at startup if a restricted trial lane's bundle or binding token is invalid (F2).
      if (lane.deliveryMode === 'claude-channel' || lane.enforcedReadAndReplyOnly) {
        if (!lane.claudeChannel?.trialBundle || !lane.claudeChannel?.bindingTokenFile) {
          throw new Error(
            `Refusing to start restricted lane ${lane.agentId}: missing claudeChannel binding configuration`,
          );
        }
        const bundleCheck = loadAndVerifyTrialLaneBundle(
          lane.claudeChannel.trialBundle,
          lane.agentId,
        );
        if (!bundleCheck.valid) {
          throw new Error(
            `Refusing to start restricted lane ${lane.agentId}: ${bundleCheck.errors.join('; ')}`,
          );
        }
        readProtectedSecretFile(
          lane.claudeChannel.bindingTokenFile,
          `lane(${lane.agentId}).bindingTokenFile`,
        );
      }

      const agentKey = lane.agentKeyFile
        ? readProtectedSecretFile(lane.agentKeyFile, `lane(${lane.agentId}).agentKeyFile`)
        : undefined;
      const auth: HytheHttpAuth = {
        apiKey: this.apiKey,
        agentId: lane.agentId,
        agentKey,
      };
      const adapter = createDeliveryAdapter(lane);

      const hub = new LaneHubClient({
        wsUrl: this.cfg.messageHubWsUrl,
        laneId: lane.agentId,
        apiKey: this.apiKey,
        agentKey,
        heartbeatIntervalMs: this.cfg.heartbeatIntervalMs,
        heartbeatAckTimeoutMs: this.cfg.heartbeatAckTimeoutMs,
        sleepJumpThresholdMs: this.cfg.sleepJumpThresholdMs,
        reconnectBaseMs: this.cfg.reconnectBaseMs,
        reconnectMaxMs: this.cfg.reconnectMaxMs,
        logger: this.logger,
        nowFn: this.nowFn,
        onMessageNew: (event) => {
          this.onWsMessageNew(lane.agentId, event);
        },
        onRegistered: ({ isReconnect }) => {
          void this.reconcileOnConnect(lane.agentId, isReconnect);
        },
      });

      this.runtimes.set(lane.agentId, {
        lane,
        auth,
        adapter,
        hub,
        verifiedTenantId: null,
        reconciling: true, // buffer any event arriving before initial reconcile finishes
        bufferedEvents: [],
        pending: [],
        inFlightIds: new Set(),
        processing: false,
        processingPromise: null,
        pollTimer: null,
      });
    }

    const promoted = this.dedupe.getUnclearPromotedOnLoad();
    if (promoted > 0) {
      this.logger.warn('dedupe_in_progress_promoted_unclear', { unclearPromoted: promoted });
    }

    const awaiting = this.dedupe.listAwaitingReply();
    this.logger.info('doorbell_started', {
      tenantId: this.cfg.tenantId,
      enabledLanes: enabledLanes.map((l) => l.agentId),
      dedupeCount: this.dedupe.size(),
      awaitingReplyCount: awaiting.length,
      offSwitchFile: this.cfg.offSwitchFile,
    });

    if (awaiting.length > 0) {
      this.ensureReplyWatcher();
    }

    for (const rt of this.runtimes.values()) {
      rt.hub.start();
    }
  }

  /**
   * Orderly shutdown (F4): stops accepting new events/polls, closes WebSockets,
   * and awaits any currently in-flight delivery or reply check so durable state
   * persistence completes cleanly. (Process-crash recovery is tested separately via SIGKILL.)
   */
  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.replyWatcherTimer) {
      clearInterval(this.replyWatcherTimer);
      this.replyWatcherTimer = null;
    }
    const inFlightPromises: Promise<void>[] = [];
    for (const rt of this.runtimes.values()) {
      if (rt.pollTimer) {
        clearTimeout(rt.pollTimer);
        rt.pollTimer = null;
      }
      // Keep only the head item if currently being processed; clear queued unstarted items.
      if (rt.processing && rt.pending.length > 1) {
        rt.pending.splice(1);
      } else if (!rt.processing) {
        rt.pending.length = 0;
        rt.inFlightIds.clear();
      }
      rt.bufferedEvents.length = 0;
      if (rt.processingPromise) {
        inFlightPromises.push(rt.processingPromise.catch(() => {}));
      }
    }
    if (this.replyCheckPromise) {
      inFlightPromises.push(this.replyCheckPromise.catch(() => {}));
    }

    await Promise.all([
      ...Array.from(this.runtimes.values()).map((rt) => rt.hub.stop()),
      ...inFlightPromises,
    ]);

    for (const rt of this.runtimes.values()) {
      rt.pending.length = 0;
      rt.inFlightIds.clear();
    }
    this.logger.info('doorbell_stopped');
  }

  public isOffSwitchActive(): boolean {
    return fs.existsSync(this.cfg.offSwitchFile);
  }

  public isLaneConnected(laneId: string): boolean {
    return this.runtimes.get(laneId)?.hub.isRegistered() ?? false;
  }

  public isLaneReconciling(laneId: string): boolean {
    return this.runtimes.get(laneId)?.reconciling ?? false;
  }

  public getPendingCount(laneId: string): number {
    return this.runtimes.get(laneId)?.pending.length ?? 0;
  }

  public getDedupeRecord(laneId: string, messageId: string) {
    return this.dedupe.get(this.cfg.tenantId, laneId, messageId);
  }

  /** Exposed for sleep/clock-jump isolated tests. */
  public triggerClockJumpCheck(laneId: string): boolean {
    return this.runtimes.get(laneId)?.hub.checkClockJump() ?? false;
  }

  private onWsMessageNew(laneId: string, event: IncomingHubEvent): void {
    const rt = this.runtimes.get(laneId);
    if (!rt || this.stopped) return;
    if (event.tenantId && !rt.verifiedTenantId) {
      rt.verifiedTenantId = event.tenantId;
    }
    if (rt.reconciling) {
      rt.bufferedEvents.push(event);
      this.logger.info('ws_event_buffered_during_reconcile', {
        laneId,
        messageId: event.messageId,
        bufferedCount: rt.bufferedEvents.length,
      });
      return;
    }
    void this.handleIncomingMessageId(laneId, event.messageId, event.tenantId, 'ws');
  }

  /**
   * On EVERY connect (initial + reconnect):
   * 1. Keep `reconciling = true` so incoming WS events buffer cleanly.
   * 2. Verify tenant identity via `/agent/whoami` (when agent key configured).
   * 3. Run ONE bounded paginated catch-up reconciliation pass (`markAsRead: false`,
   *    reporting `connect_reconcile_overflow` explicitly if `hasMore` hits `maxReconcilePages`).
   * 4. Drain buffered WS events through durable dedupe.
   */
  private async reconcileOnConnect(laneId: string, isReconnect: boolean): Promise<void> {
    const rt = this.runtimes.get(laneId);
    if (!rt || this.stopped) return;

    rt.reconciling = true;
    try {
      if (rt.auth.agentKey) {
        try {
          const who = await this.httpClient.whoAmI(rt.auth);
          if (who) {
            rt.verifiedTenantId = who.tenantId;
          }
        } catch (err) {
          this.logger.warn('whoami_failed', {
            laneId,
            error: err instanceof Error ? err.message : 'whoami_error',
          });
        }
      }

      const reconcile = await this.httpClient.listUnreadMessageIds(rt.auth, {
        maxPages: this.cfg.maxReconcilePages,
        pageSize: 20,
      });
      this.logger.info('connect_reconcile_inbox_read', {
        laneId,
        count: reconcile.ids.length,
        pagesFetched: reconcile.pagesFetched,
        truncated: reconcile.truncated,
        totalReported: reconcile.totalReported ?? undefined,
        detail: isReconnect ? 'reconnect' : 'initial',
      });
      if (reconcile.truncated) {
        this.logger.warn('connect_reconcile_overflow', {
          laneId,
          count: reconcile.ids.length,
          pagesFetched: reconcile.pagesFetched,
          truncated: true,
          totalReported: reconcile.totalReported ?? undefined,
          reason: 'reconcile_page_cap_reached',
        });
      }
      for (const messageId of reconcile.ids.slice().reverse()) {
        if (this.stopped) break;
        await this.handleIncomingMessageId(laneId, messageId, rt.verifiedTenantId, 'catchup');
      }
    } catch (err) {
      this.logger.warn('connect_reconcile_failed', {
        laneId,
        error: err instanceof Error ? err.message : 'reconcile_error',
      });
    } finally {
      rt.reconciling = false;
      const buffered = rt.bufferedEvents.splice(0, rt.bufferedEvents.length);
      if (buffered.length > 0 && !this.stopped) {
        this.logger.info('connect_reconcile_draining_buffer', {
          laneId,
          bufferedCount: buffered.length,
        });
        for (const ev of buffered) {
          if (this.stopped) break;
          await this.handleIncomingMessageId(laneId, ev.messageId, ev.tenantId, 'buffered');
        }
      }
    }
  }

  private async handleIncomingMessageId(
    laneId: string,
    messageId: string,
    eventTenantId: string | null,
    source: 'ws' | 'catchup' | 'buffered',
  ): Promise<void> {
    const rt = this.runtimes.get(laneId);
    if (!rt || this.stopped) return;

    const existing = this.dedupe.get(this.cfg.tenantId, laneId, messageId);
    if (existing) {
      this.logger.info('ring_deduped', {
        tenantId: this.cfg.tenantId,
        laneId,
        messageId,
        source,
        status: existing.status,
        reason: existing.status === 'unclear' ? 'previously_unclear_never_resend' : 'already_recorded',
      });
      return;
    }

    if (rt.inFlightIds.has(messageId)) {
      this.logger.info('ring_deduped', {
        tenantId: this.cfg.tenantId,
        laneId,
        messageId,
        source,
        reason: 'already_pending',
      });
      return;
    }

    rt.inFlightIds.add(messageId);
    try {
      const tenantHint = eventTenantId ?? rt.verifiedTenantId;
      const meta = await this.httpClient.getMessageMetadata(rt.auth, messageId, tenantHint);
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

      const decision = evaluateRingGate(this.cfg, rt.lane, meta, this.nowFn());
      if (!decision.allowed || !decision.sender) {
        rt.inFlightIds.delete(messageId);
        this.logger.info('ring_rejected', {
          tenantId: meta.tenantId ?? undefined,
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
        tenantId: this.cfg.tenantId,
        laneId,
        sender: decision.sender,
        messageType: meta.messageType,
        line,
        enqueuedAt: this.nowFn(),
        source,
      });

      this.logger.info('ring_enqueued', {
        tenantId: this.cfg.tenantId,
        laneId,
        messageId: meta.messageId,
        sender: decision.sender,
        messageType: meta.messageType,
        deliveryMode: rt.lane.deliveryMode,
        source,
        pendingCount: rt.pending.length,
      });

      this.kickLaneQueue(rt);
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

  private kickLaneQueue(rt: LaneRuntime): void {
    if (rt.processing || this.stopped) return;
    const p = this.processLaneQueue(rt).finally(() => {
      if (rt.processingPromise === p) {
        rt.processingPromise = null;
      }
    });
    rt.processingPromise = p;
  }

  private maybeLogDedupeCapacityOverflow(): void {
    const protectedCount = this.dedupe.getLastCapacityOverflowProtected();
    if (protectedCount > 0) {
      this.logger.warn('dedupe_capacity_protected', {
        protectedCount,
        maxEntries: this.cfg.dedupeMaxEntries,
        reason: 'non_evictable_tombstones_or_fresh_entries_exceed_soft_cap',
      });
    }
  }

  private async processLaneQueue(rt: LaneRuntime): Promise<void> {
    if (rt.processing || this.stopped) return;
    rt.processing = true;
    try {
      while (!this.stopped && rt.pending.length > 0) {
        const ring = rt.pending[0];
        const now = this.nowFn();

        // Dedupe re-check (including unclear — NEVER resend)
        const existing = this.dedupe.get(ring.tenantId, rt.lane.agentId, ring.messageId);
        if (existing) {
          rt.pending.shift();
          rt.inFlightIds.delete(ring.messageId);
          continue;
        }

        // Max hold timeout check
        if (now - ring.enqueuedAt > this.cfg.maxHoldMs) {
          rt.pending.shift();
          rt.inFlightIds.delete(ring.messageId);
          this.logger.warn('ring_hold_expired', {
            tenantId: ring.tenantId,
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
        const rate = this.rateLimiter.canRing(rt.lane.agentId, now);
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

        // Adapter preflight (channel binding/readiness or codex config check) BEFORE mutating dedupe
        const preflight = await rt.adapter.preflight(rt.lane);
        if (preflight) {
          if (preflight.status === 'refuse') {
            rt.pending.shift();
            rt.inFlightIds.delete(ring.messageId);
            this.logger.warn('ring_refused_recipient_unsafe', {
              laneId: rt.lane.agentId,
              deliveryMode: rt.lane.deliveryMode,
              messageId: ring.messageId,
              verdict: preflight.reason,
              detail: preflight.detail,
              command: preflight.command,
              paneDead: preflight.paneDead,
            });
            continue;
          }
          if (ring.lastBlockedReason !== preflight.reason) {
            ring.lastBlockedReason = preflight.reason;
            this.logger.info('ring_held', {
              laneId: rt.lane.agentId,
              deliveryMode: rt.lane.deliveryMode,
              messageId: ring.messageId,
              verdict: preflight.reason,
              detail: preflight.detail,
              pendingCount: rt.pending.length,
            });
          }
          this.schedulePendingPoll(rt);
          return;
        }

        // MANDATORY pre-delivery recheck of ALL 7 gate invariants immediately before delivery!
        let freshMeta;
        try {
          freshMeta = await this.httpClient.getMessageMetadata(
            rt.auth,
            ring.messageId,
            rt.verifiedTenantId ?? ring.tenantId,
          );
        } catch (err) {
          this.logger.warn('ring_pre_delivery_recheck_failed', {
            laneId: rt.lane.agentId,
            messageId: ring.messageId,
            error: err instanceof Error ? err.message : 'recheck_error',
          });
          this.schedulePendingPoll(rt);
          return;
        }

        if (!freshMeta) {
          rt.pending.shift();
          rt.inFlightIds.delete(ring.messageId);
          this.logger.info('ring_rejected_pre_delivery', {
            laneId: rt.lane.agentId,
            messageId: ring.messageId,
            reason: 'message_not_found_on_recheck',
          });
          continue;
        }

        const recheck = evaluateRingGate(this.cfg, rt.lane, freshMeta, this.nowFn());
        if (!recheck.allowed) {
          rt.pending.shift();
          rt.inFlightIds.delete(ring.messageId);
          this.logger.info('ring_rejected_pre_delivery', {
            tenantId: freshMeta.tenantId ?? undefined,
            laneId: rt.lane.agentId,
            messageId: ring.messageId,
            reason: recheck.reason,
          });
          continue;
        }

        // Final off-switch check immediately before marking in_progress & delivering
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

        // Persist `in_progress` durably BEFORE executing delivery so any crash/interruption
        // becomes `unclear` and is NEVER resent automatically.
        const dedupeKey = makeDedupeKey(ring.tenantId, rt.lane.agentId, ring.messageId);
        this.dedupe.markInProgress(
          ring.tenantId,
          rt.lane.agentId,
          ring.messageId,
          ring.sender,
          this.nowFn(),
        );
        this.maybeLogDedupeCapacityOverflow();

        if (this.hooks.afterMarkInProgressHook) {
          await this.hooks.afterMarkInProgressHook(rt.lane.agentId, ring.messageId);
        }

        const outcome = await rt.adapter.deliver(rt.lane, ring.line, {
          tenantId: ring.tenantId,
          messageId: ring.messageId,
          sender: ring.sender,
        });
        rt.pending.shift();
        rt.inFlightIds.delete(ring.messageId);

        if (outcome.status === 'delivered') {
          const deliveredAt = this.nowFn();
          this.dedupe.markAwaitingReply(
            ring.tenantId,
            rt.lane.agentId,
            ring.messageId,
            ring.sender,
            deliveredAt,
          );
          this.maybeLogDedupeCapacityOverflow();
          const ringsInWindow = this.rateLimiter.recordRing(rt.lane.agentId, deliveredAt);

          this.logger.info('ring_delivered_awaiting_reply', {
            tenantId: ring.tenantId,
            laneId: rt.lane.agentId,
            deliveryMode: rt.lane.deliveryMode,
            messageId: ring.messageId,
            dedupeKey,
            sender: ring.sender,
            messageType: ring.messageType,
            source: ring.source,
            ringsInWindow,
            pendingCount: rt.pending.length,
          });

          if (this.hooks.afterMarkAwaitingReplyHook) {
            await this.hooks.afterMarkAwaitingReplyHook(rt.lane.agentId, ring.messageId);
          }

          if (!this.stopped) {
            this.ensureReplyWatcher();
          }

          if (rt.pending.length > 0 && !this.stopped) {
            await new Promise<void>((resolve) => setTimeout(resolve, this.cfg.postDeliverDelayMs));
          }
        } else if (outcome.status === 'unclear') {
          this.dedupe.markUnclear(
            ring.tenantId,
            rt.lane.agentId,
            ring.messageId,
            ring.sender,
            outcome.reason,
            this.nowFn(),
          );
          this.maybeLogDedupeCapacityOverflow();
          this.logger.warn('ring_delivery_unclear', {
            tenantId: ring.tenantId,
            laneId: rt.lane.agentId,
            deliveryMode: rt.lane.deliveryMode,
            messageId: ring.messageId,
            dedupeKey,
            reason: outcome.reason,
            detail: outcome.detail,
          });
        } else if (outcome.status === 'refuse') {
          this.dedupe.markUnclear(
            ring.tenantId,
            rt.lane.agentId,
            ring.messageId,
            ring.sender,
            outcome.reason,
            this.nowFn(),
          );
          this.maybeLogDedupeCapacityOverflow();
          this.logger.warn('ring_refused_at_delivery', {
            tenantId: ring.tenantId,
            laneId: rt.lane.agentId,
            deliveryMode: rt.lane.deliveryMode,
            messageId: ring.messageId,
            dedupeKey,
            reason: outcome.reason,
            detail: outcome.detail,
          });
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
        this.kickLaneQueue(rt);
      }
    }, this.cfg.pendingPollIntervalMs);
    rt.pollTimer.unref?.();
  }

  private ensureReplyWatcher(): void {
    if (this.stopped || this.replyWatcherTimer) return;
    this.replyWatcherTimer = setInterval(() => {
      if (!this.replyCheckInFlight && !this.stopped) {
        const p = this.pollAwaitingReplies().finally(() => {
          if (this.replyCheckPromise === p) {
            this.replyCheckPromise = null;
          }
        });
        this.replyCheckPromise = p;
      }
    }, this.cfg.replyPollIntervalMs);
    this.replyWatcherTimer.unref?.();
  }

  private async pollAwaitingReplies(): Promise<void> {
    if (this.stopped || this.replyCheckInFlight) return;
    this.replyCheckInFlight = true;
    try {
      const awaiting = this.dedupe.listAwaitingReply();
      if (awaiting.length === 0) {
        if (this.replyWatcherTimer) {
          clearInterval(this.replyWatcherTimer);
          this.replyWatcherTimer = null;
        }
        return;
      }

      const now = this.nowFn();
      for (const rec of awaiting) {
        if (this.stopped) break;
        const sinceIso = new Date((rec.deliveredAt ?? rec.updatedAt) - 5_000).toISOString();
        try {
          const check = await this.httpClient.checkLaneReplyCitingMessage(
            this.apiKey,
            rec.sender,
            rec.laneId,
            rec.messageId,
            sinceIso,
            { maxPages: this.cfg.maxReplySearchPages },
          );
          if (check.replied && check.replyMessageId) {
            this.dedupe.markReplied(
              rec.tenantId,
              rec.laneId,
              rec.messageId,
              check.replyMessageId,
              this.nowFn(),
            );
            this.logger.info('ring_reply_confirmed', {
              tenantId: rec.tenantId,
              laneId: rec.laneId,
              messageId: rec.messageId,
              replyMessageId: check.replyMessageId,
              sender: rec.sender,
              pagesFetched: check.pagesFetched,
              status: 'replied',
            });
            continue;
          }
          if (check.truncated) {
            this.logger.warn('ring_reply_lookup_overflow', {
              laneId: rec.laneId,
              messageId: rec.messageId,
              pagesFetched: check.pagesFetched,
              truncated: true,
              reason: 'reply_search_page_cap_reached',
            });
          }
        } catch (err) {
          this.logger.warn('ring_reply_check_failed', {
            laneId: rec.laneId,
            messageId: rec.messageId,
            error: err instanceof Error ? err.message : 'reply_check_error',
          });
        }

        // Reply timeout -> mark `no_reply` WITHOUT resending.
        const deliveredAt = rec.deliveredAt ?? rec.updatedAt;
        if (now - deliveredAt >= this.cfg.replyTimeoutMs) {
          this.dedupe.markNoReply(rec.tenantId, rec.laneId, rec.messageId, now);
          this.logger.warn('ring_no_reply', {
            tenantId: rec.tenantId,
            laneId: rec.laneId,
            messageId: rec.messageId,
            sender: rec.sender,
            status: 'no_reply',
            reason: 'reply_timeout',
          });
        }
      }

      if (this.dedupe.listAwaitingReply().length === 0 && this.replyWatcherTimer) {
        clearInterval(this.replyWatcherTimer);
        this.replyWatcherTimer = null;
      }
    } finally {
      this.replyCheckInFlight = false;
    }
  }
}
