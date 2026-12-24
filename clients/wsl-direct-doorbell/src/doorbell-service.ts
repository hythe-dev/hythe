import fs from 'node:fs';
import { DurableDedupeStore, ServiceInstanceLock, makeDedupeKey } from './dedupe.js';
import { createDeliveryAdapter, type DeliveryAdapter } from './delivery.js';
import { evaluateRingGate, formatRingLine, parseHytheTimestampMs } from './gate.js';
import { LaneHubClient, type IncomingHubEvent } from './hub-client.js';
import { HytheHttpClient, type HytheHttpAuth } from './hythe-http.js';
import { StructuredLogger } from './logger.js';
import { LaneRateLimiter } from './rate-limit.js';
import { readProtectedSecretFile } from './secrets.js';
import { loadAndVerifyTrialLaneBundle } from './trial-enforcement.js';
import type { DoorbellConfig, LaneConfig, PendingRing } from './types.js';

interface MetadataRetryState {
  attempts: number;
  firstSeenAt: number;
  eventTenantId: string | null;
  source: 'ws' | 'catchup' | 'buffered';
  timer: NodeJS.Timeout | null;
}

interface LaneRuntime {
  lane: LaneConfig;
  auth: HytheHttpAuth;
  adapter: DeliveryAdapter;
  hub: LaneHubClient;
  verifiedTenantId: string | null;
  reconciling: boolean;
  reconcileRetryTimer: NodeJS.Timeout | null;
  bufferedEvents: IncomingHubEvent[];
  pending: PendingRing[];
  inFlightIds: Set<string>;
  metadataRetries: Map<string, MetadataRetryState>;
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
 * Direct Doorbell Service for WS01 WSL lanes (Rev 6).
 * - Outbound WebSocket only (zero listening ports).
 * - Acquires a crash-safe exclusive single-instance lock BEFORE loading the dedupe store (M3 + V5-2).
 * - NO tmux typing delivery path (removed in F1). Supports ONLY native `claude-channel`
 *   (per-launch mutual-HMAC + `/proc` lineage binding, zero permission relay) and `codex-queue`.
 * - On EVERY connect: buffers incoming WS events, runs ONE bounded paginated freshness-window
 *   catch-up reconcile pass (retrying transient `whoami`/reconcile errors with bounded backoff — M2),
 *   suppressing catch-up candidates that already have a credential-proven recipient reply citing
 *   the exact task ID (V5-1), then drains buffered events through durable dedupe (`tenant + lane + messageId`).
 * - Retries transient `getMessageMetadata` failures with bounded backoff (M1).
 * - Pre-delivery recheck: tenant, target lane, credential-proven allowed sender,
 *   messageType task/query, direct send (not broadcast/forwarded), fresh, and active.
 * - Marks `in_progress` durably BEFORE delivery; unclear/interrupted/crashed deliveries
 *   become `unclear` tombstones that are NEVER evicted and NEVER auto-resent.
 * - Tracks ring -> reply state on Hythe with paginated, credential-attributed proof;
 *   marks `no_reply` after `replyTimeoutMs` without resending, while still accepting
 *   valid late replies within `lateReplyWatchMs` (M4).
 * - Orderly `stop()` awaits in-flight delivery completion so persistence boundaries finish cleanly.
 */
export class DirectDoorbellService {
  private readonly cfg: DoorbellConfig;
  private readonly logger: StructuredLogger;
  private readonly instanceLock: ServiceInstanceLock;
  private dedupe: DurableDedupeStore | null = null;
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
    this.instanceLock = new ServiceInstanceLock(cfg.dedupeFile);
    this.rateLimiter = new LaneRateLimiter(cfg.maxRingsPerHourPerLane, cfg.rateLimitWindowMs);
    this.httpClient = new HytheHttpClient(cfg.hytheHttpUrl, cfg.httpTimeoutMs);
  }

  private getDedupe(): DurableDedupeStore {
    if (!this.dedupe) {
      throw new Error('Doorbell service dedupe store accessed before start()');
    }
    return this.dedupe;
  }

  public start(): void {
    if (this.started) return;

    // M3: Acquire exclusive single-instance lock BEFORE loading DurableDedupeStore!
    this.instanceLock.acquire();

    try {
      this.dedupe = new DurableDedupeStore(this.cfg.dedupeFile, {
        protectedFreshnessMs: this.cfg.maxMessageAgeMs + this.cfg.maxFutureSkewMs,
        maxEntries: this.cfg.dedupeMaxEntries,
      });

      this.apiKey = readProtectedSecretFile(this.cfg.apiKeyFile, 'apiKeyFile');
      const enabledLanes = this.cfg.lanes.filter((l) => l.enabled);

      for (const lane of enabledLanes) {
        // Fail closed at startup if a restricted trial lane's bundle or supervisor binding path is invalid (N1).
        if (lane.deliveryMode === 'claude-channel' || lane.enforcedReadAndReplyOnly) {
          if (!lane.claudeChannel?.trialBundle || !lane.claudeChannel?.bindingRecordFile) {
            throw new Error(
              `Refusing to start restricted lane ${lane.agentId}: missing claudeChannel bindingRecordFile or trialBundle`,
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
            void this.reconcileOnConnect(lane.agentId, isReconnect, 1);
          },
        });

        this.runtimes.set(lane.agentId, {
          lane,
          auth,
          adapter,
          hub,
          verifiedTenantId: null,
          reconciling: true, // buffer any event arriving before initial reconcile finishes
          reconcileRetryTimer: null,
          bufferedEvents: [],
          pending: [],
          inFlightIds: new Set(),
          metadataRetries: new Map(),
          processing: false,
          processingPromise: null,
          pollTimer: null,
        });
      }

      this.started = true;
      this.stopped = false;

      const promoted = this.dedupe.getUnclearPromotedOnLoad();
      if (promoted > 0) {
        this.logger.warn('dedupe_in_progress_promoted_unclear', { unclearPromoted: promoted });
      }

      const watchable = this.dedupe.listWatchableForReply(
        this.nowFn(),
        this.cfg.lateReplyWatchMs,
      );
      this.logger.info('doorbell_started', {
        tenantId: this.cfg.tenantId,
        enabledLanes: enabledLanes.map((l) => l.agentId),
        dedupeCount: this.dedupe.size(),
        awaitingReplyCount: watchable.length,
        offSwitchFile: this.cfg.offSwitchFile,
      });

      if (watchable.length > 0) {
        this.ensureReplyWatcher();
      }

      for (const rt of this.runtimes.values()) {
        rt.hub.start();
      }
    } catch (err) {
      this.runtimes.clear();
      this.dedupe = null;
      this.instanceLock.release();
      throw err;
    }
  }

  /**
   * Orderly shutdown (F4 + M3): stops accepting new events/polls, closes WebSockets,
   * clears retry timers, awaits any currently in-flight delivery or reply check so durable
   * state persistence completes cleanly, and releases the single-instance lock.
   */
  public async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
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
      if (rt.reconcileRetryTimer) {
        clearTimeout(rt.reconcileRetryTimer);
        rt.reconcileRetryTimer = null;
      }
      for (const retry of rt.metadataRetries.values()) {
        if (retry.timer) clearTimeout(retry.timer);
      }
      rt.metadataRetries.clear();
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
    this.instanceLock.release();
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
    return this.dedupe?.get(this.cfg.tenantId, laneId, messageId);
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
   * 3. Run ONE bounded paginated freshness-window reconciliation pass (`unreadOnly: false`,
   *    `since = now - maxMessageAgeMs`, `markAsRead: false`, reporting `connect_reconcile_overflow`
   *    explicitly if `hasMore` hits `maxReconcilePages`).
   * 4. On transient `whoami` or reconcile error, retry with bounded backoff while connected (M2).
   * 5. Drain buffered WS events through durable dedupe.
   */
  private async reconcileOnConnect(
    laneId: string,
    isReconnect: boolean,
    attempt: number = 1,
  ): Promise<void> {
    const rt = this.runtimes.get(laneId);
    if (!rt || this.stopped) return;

    if (rt.reconcileRetryTimer) {
      clearTimeout(rt.reconcileRetryTimer);
      rt.reconcileRetryTimer = null;
    }

    rt.reconciling = true;
    let shouldRetry = false;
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
            attempt,
            error: err instanceof Error ? err.message : 'whoami_error',
          });
          throw err;
        }
      }

      const sinceIso = new Date(this.nowFn() - this.cfg.maxMessageAgeMs).toISOString();
      const reconcile = await this.httpClient.listUnreadMessageIds(rt.auth, {
        maxPages: this.cfg.maxReconcilePages,
        pageSize: 20,
        sinceIso,
        unreadOnly: false,
      });
      this.logger.info('connect_reconcile_inbox_read', {
        laneId,
        count: reconcile.ids.length,
        pagesFetched: reconcile.pagesFetched,
        truncated: reconcile.truncated,
        totalReported: reconcile.totalReported ?? undefined,
        attempt,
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
        attempt,
        error: err instanceof Error ? err.message : 'reconcile_error',
      });
      if (!this.stopped && rt.hub.isRegistered() && attempt <= this.cfg.maxReconcileRetries) {
        shouldRetry = true;
        const delayMs = Math.min(
          this.cfg.reconcileRetryBaseMs * 2 ** (attempt - 1),
          this.cfg.reconcileRetryMaxMs,
        );
        this.logger.info('connect_reconcile_retry_scheduled', {
          laneId,
          attempt: attempt + 1,
          delayMs,
        });
        rt.reconcileRetryTimer = setTimeout(() => {
          rt.reconcileRetryTimer = null;
          if (!this.stopped && rt.hub.isRegistered()) {
            void this.reconcileOnConnect(laneId, isReconnect, attempt + 1);
          }
        }, delayMs);
        rt.reconcileRetryTimer.unref?.();
      } else if (!this.stopped && attempt > this.cfg.maxReconcileRetries) {
        this.logger.error('connect_reconcile_gave_up', {
          laneId,
          attempt,
          reason: 'max_reconcile_retries_exceeded',
        });
      }
    } finally {
      if (!shouldRetry) {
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
  }

  private async handleIncomingMessageId(
    laneId: string,
    messageId: string,
    eventTenantId: string | null,
    source: 'ws' | 'catchup' | 'buffered',
    isMetadataRetry: boolean = false,
  ): Promise<void> {
    const rt = this.runtimes.get(laneId);
    if (!rt || this.stopped) return;

    const dedupe = this.getDedupe();
    const existing = dedupe.get(this.cfg.tenantId, laneId, messageId);
    if (existing) {
      this.clearMetadataRetry(rt, messageId);
      rt.inFlightIds.delete(messageId);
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

    if (!isMetadataRetry && rt.inFlightIds.has(messageId)) {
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
    let lookupStage: 'metadata_fetch' | 'prior_reply_lookup' = 'metadata_fetch';
    try {
      const tenantHint = eventTenantId ?? rt.verifiedTenantId;
      const meta = await this.httpClient.getMessageMetadata(rt.auth, messageId, tenantHint);

      if (!meta) {
        this.clearMetadataRetry(rt, messageId);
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
        this.clearMetadataRetry(rt, messageId);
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

      // V5-1 + V6-1 + V6-2: Before dispatching a freshness catch-up candidate with no local
      // delivery history, check Hythe for trustworthy completion evidence (credential-attributed
      // reply from this lane to the original sender citing the exact task messageId).
      // Preserve retry budget across metadata fetch + prior-reply lookup (V6-2), and NEVER
      // treat an indeterminate/error/truncated lookup as `not_replied` (V6-1).
      if (source === 'catchup') {
        lookupStage = 'prior_reply_lookup';
        const sentAtMs = parseHytheTimestampMs(meta.timestamp) ?? this.nowFn();
        const sinceIso = new Date(sentAtMs - 5_000).toISOString();
        const priorReply = await this.httpClient.checkLaneReplyCitingMessage(
          this.apiKey,
          decision.sender,
          laneId,
          meta.messageId,
          sinceIso,
          { maxPages: this.cfg.maxReplySearchPages },
        );
        if (priorReply.status === 'replied' && priorReply.replyMessageId) {
          this.clearMetadataRetry(rt, messageId);
          dedupe.markAlreadyReplied(
            this.cfg.tenantId,
            laneId,
            meta.messageId,
            decision.sender,
            priorReply.replyMessageId,
            this.nowFn(),
          );
          this.maybeLogDedupeCapacityOverflow();
          rt.inFlightIds.delete(messageId);
          this.logger.info('ring_suppressed_already_replied', {
            tenantId: this.cfg.tenantId,
            laneId,
            messageId: meta.messageId,
            sender: decision.sender,
            replyMessageId: priorReply.replyMessageId,
            pagesFetched: priorReply.pagesFetched,
            source,
            status: 'replied',
            reason: 'already_replied_before_catchup',
          });
          return;
        }
        if (priorReply.status !== 'not_replied') {
          throw new Error(`prior_reply_lookup_indeterminate:${priorReply.reason ?? 'unknown'}`);
        }
      }

      // Terminal success for metadata + prior-reply decision -> clear retry budget now (V6-2).
      this.clearMetadataRetry(rt, messageId);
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
      // M1 + V6-1 + V6-2: Retain messageId with preserved attempts & firstSeenAt across the
      // combined metadata-plus-prior-reply decision; retry with bounded exponential backoff
      // until resolved, rejected, expired, or maxMetadataFetchRetries exhausted.
      const now = this.nowFn();
      const prev = rt.metadataRetries.get(messageId);
      const attempts = (prev?.attempts ?? 0) + 1;
      const firstSeenAt = prev?.firstSeenAt ?? now;
      const errMsg = err instanceof Error ? err.message : 'fetch_error';

      const expired = now - firstSeenAt > this.cfg.maxMessageAgeMs;
      const exhausted = this.stopped || expired || attempts > this.cfg.maxMetadataFetchRetries;
      const delayMs = exhausted
        ? 0
        : Math.min(
            this.cfg.metadataRetryBaseMs * 2 ** (attempts - 1),
            this.cfg.metadataRetryMaxMs,
          );

      this.logger.warn('ring_metadata_fetch_failed', {
        laneId,
        messageId,
        source,
        stage: lookupStage,
        attempt: attempts,
        delayMs,
        error: errMsg,
      });

      if (exhausted) {
        this.clearMetadataRetry(rt, messageId);
        rt.inFlightIds.delete(messageId);
        this.logger.error('ring_metadata_fetch_gave_up', {
          laneId,
          messageId,
          source,
          stage: lookupStage,
          attempt: attempts,
          reason: expired ? 'metadata_retry_expired' : 'max_metadata_retries_exceeded',
          error: errMsg,
        });
        return;
      }

      if (prev?.timer) clearTimeout(prev.timer);
      const timer = setTimeout(() => {
        const cur = rt.metadataRetries.get(messageId);
        if (cur) cur.timer = null;
        if (!this.stopped) {
          void this.handleIncomingMessageId(laneId, messageId, eventTenantId, source, true);
        }
      }, delayMs);
      timer.unref?.();

      rt.metadataRetries.set(messageId, {
        attempts,
        firstSeenAt,
        eventTenantId,
        source,
        timer,
      });
    }
  }

  private clearMetadataRetry(rt: LaneRuntime, messageId: string): void {
    const existing = rt.metadataRetries.get(messageId);
    if (existing) {
      if (existing.timer) clearTimeout(existing.timer);
      rt.metadataRetries.delete(messageId);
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
    const protectedCount = this.getDedupe().getLastCapacityOverflowProtected();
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
    const dedupe = this.getDedupe();
    try {
      while (!this.stopped && rt.pending.length > 0) {
        const ring = rt.pending[0];
        const now = this.nowFn();

        // Dedupe re-check (including unclear — NEVER resend)
        const existing = dedupe.get(ring.tenantId, rt.lane.agentId, ring.messageId);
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
            const channelNotReady =
              preflight.reason === 'channel_mcp_not_ready' ||
              preflight.reason === 'channel_socket_missing';
            if (channelNotReady) {
              this.logger.info('lane_channel_not_ready', {
                laneId: rt.lane.agentId,
                deliveryMode: rt.lane.deliveryMode,
                messageId: ring.messageId,
                verdict: preflight.reason,
                detail: preflight.detail,
                pendingCount: rt.pending.length,
              });
            }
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
        dedupe.markInProgress(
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
          dedupe.markAwaitingReply(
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
          dedupe.markUnclear(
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
          dedupe.markUnclear(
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
    const dedupe = this.getDedupe();
    try {
      const now = this.nowFn();
      const watchable = dedupe.listWatchableForReply(now, this.cfg.lateReplyWatchMs);
      if (watchable.length === 0) {
        if (this.replyWatcherTimer) {
          clearInterval(this.replyWatcherTimer);
          this.replyWatcherTimer = null;
        }
        return;
      }

      for (const rec of watchable) {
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
            const wasNoReply = rec.status === 'no_reply';
            dedupe.markReplied(
              rec.tenantId,
              rec.laneId,
              rec.messageId,
              check.replyMessageId,
              this.nowFn(),
            );
            this.logger.info(wasNoReply ? 'ring_late_reply_confirmed' : 'ring_reply_confirmed', {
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

        // Reply timeout -> mark `no_reply` WITHOUT resending (still watches for late replies up to `lateReplyWatchMs` — M4).
        const deliveredAt = rec.deliveredAt ?? rec.updatedAt;
        if (rec.status === 'awaiting_reply' && now - deliveredAt >= this.cfg.replyTimeoutMs) {
          dedupe.markNoReply(rec.tenantId, rec.laneId, rec.messageId, now);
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

      if (
        dedupe.listWatchableForReply(this.nowFn(), this.cfg.lateReplyWatchMs).length === 0 &&
        this.replyWatcherTimer
      ) {
        clearInterval(this.replyWatcherTimer);
        this.replyWatcherTimer = null;
      }
    } finally {
      this.replyCheckInFlight = false;
    }
  }
}
