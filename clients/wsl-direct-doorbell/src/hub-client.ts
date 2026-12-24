import WebSocket from 'ws';
import type { StructuredLogger } from './logger.js';

export interface IncomingHubEvent {
  messageId: string;
  tenantId: string | null;
}

export interface LaneHubClientOptions {
  wsUrl: string;
  laneId: string;
  apiKey: string;
  agentKey?: string;
  heartbeatIntervalMs: number;
  heartbeatAckTimeoutMs: number;
  sleepJumpThresholdMs: number;
  reconnectBaseMs: number;
  reconnectMaxMs: number;
  logger: StructuredLogger;
  nowFn?: () => number;
  onMessageNew: (event: IncomingHubEvent) => void;
  onRegistered: (info: { isReconnect: boolean }) => void;
}

/**
 * Outbound-only WebSocket client for one Hythe lane (Exchange 2).
 * - Authenticates via HTTP upgrade headers ONLY (never query params).
 * - Registers with `{"type":"register","agentId":"<lane>"}` and expects `registration.success`.
 * - Requires `heartbeat.ack` from the Hub within `heartbeatAckTimeoutMs` after every
 *   `{"type":"heartbeat"}` (catches the Hub forgetting a client without closing the socket).
 * - Detects computer sleep / wall-clock jumps (`sleepJumpThresholdMs`) and forces clean reconnect.
 * - Extracts ONLY `messageId` and `tenantId` from `message.new` — NEVER logs, stores, or passes on `content.preview`.
 */
export class LaneHubClient {
  private readonly opts: LaneHubClientOptions;
  private readonly nowFn: () => number;
  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private heartbeatAckTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private reconnectAttempt = 0;
  private registeredOnce = false;
  private registeredCurrent = false;
  private awaitingHeartbeatAck = false;
  private lastTickWallMs = 0;

  constructor(opts: LaneHubClientOptions) {
    this.opts = opts;
    this.nowFn = opts.nowFn ?? (() => Date.now());
  }

  public start(): void {
    if (this.stopped) return;
    this.connect();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    const current = this.ws;
    this.ws = null;
    this.registeredCurrent = false;
    if (!current) return;

    await new Promise<void>((resolve) => {
      if (current.readyState === WebSocket.CLOSED) {
        resolve();
        return;
      }
      const fallback = setTimeout(() => {
        try {
          current.terminate();
        } catch {
          // ignore
        }
        resolve();
      }, 500);
      current.once('close', () => {
        clearTimeout(fallback);
        resolve();
      });
      try {
        current.close(1000, 'doorbell shutdown');
      } catch {
        clearTimeout(fallback);
        resolve();
      }
    });
  }

  public isRegistered(): boolean {
    return this.registeredCurrent && this.ws?.readyState === WebSocket.OPEN;
  }

  /**
   * Exposed for testing computer sleep / clock-jump recovery cleanly without altering system time.
   */
  public checkClockJump(): boolean {
    if (!this.registeredCurrent || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const nowWall = this.nowFn();
    const expectedMaxWall = this.lastTickWallMs + this.opts.heartbeatIntervalMs + this.opts.sleepJumpThresholdMs;
    if (this.lastTickWallMs > 0 && nowWall > expectedMaxWall) {
      const jumpMs = nowWall - this.lastTickWallMs;
      this.opts.logger.warn('ws_sleep_or_clock_jump_detected', {
        laneId: this.opts.laneId,
        jumpMs,
      });
      this.lastTickWallMs = nowWall;
      this.forceReconnectNow();
      return true;
    }
    return false;
  }

  private connect(): void {
    if (this.stopped) return;
    this.clearTimers();

    const headers: Record<string, string> = {
      'x-api-key': this.opts.apiKey,
      'x-neural-agent-id': this.opts.laneId,
    };
    if (this.opts.agentKey) {
      headers['x-hythe-agent-key'] = this.opts.agentKey;
    }

    const ws = new WebSocket(this.opts.wsUrl, { headers });
    this.ws = ws;
    this.registeredCurrent = false;
    this.awaitingHeartbeatAck = false;

    ws.on('open', () => {
      if (this.ws !== ws || this.stopped) return;
      this.opts.logger.info('ws_connected', { laneId: this.opts.laneId });
      ws.send(JSON.stringify({ type: 'register', agentId: this.opts.laneId }));
    });

    ws.on('ping', (data) => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.pong(data);
      } catch {
        // ignore
      }
    });

    ws.on('message', (raw) => {
      if (this.ws !== ws || this.stopped) return;
      this.handleFrame(raw);
    });

    ws.on('close', (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.registeredCurrent = false;
      this.awaitingHeartbeatAck = false;
      this.clearHeartbeatTimers();
      this.opts.logger.warn('ws_closed', { laneId: this.opts.laneId, code });
      this.scheduleReconnect();
    });

    ws.on('error', (err) => {
      if (this.ws !== ws) return;
      this.opts.logger.warn('ws_error', {
        laneId: this.opts.laneId,
        error: err instanceof Error ? err.message : 'ws_error',
      });
    });
  }

  private handleFrame(raw: WebSocket.RawData): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString());
    } catch {
      this.opts.logger.warn('ws_invalid_json', { laneId: this.opts.laneId });
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const frame = parsed as Record<string, unknown>;
    const type = frame.type;

    if (type === 'registration.success') {
      const isReconnect = this.registeredOnce;
      this.registeredOnce = true;
      this.registeredCurrent = true;
      this.reconnectAttempt = 0;
      this.lastTickWallMs = this.nowFn();
      this.startHeartbeat();
      this.opts.logger.info('ws_registered', {
        laneId: this.opts.laneId,
        detail: isReconnect ? 'reconnected' : 'initial',
      });
      this.opts.onRegistered({ isReconnect });
      return;
    }

    if (type === 'heartbeat.ack') {
      this.awaitingHeartbeatAck = false;
      if (this.heartbeatAckTimer) {
        clearTimeout(this.heartbeatAckTimer);
        this.heartbeatAckTimer = null;
      }
      this.lastTickWallMs = this.nowFn();
      return;
    }

    if (type === 'message.new') {
      // NEVER read, store, or log frame.content / content.preview. Extract messageId & tenantId ONLY.
      const messageId = typeof frame.messageId === 'string' ? frame.messageId.trim() : '';
      const tenantId = typeof frame.tenantId === 'string' && frame.tenantId.trim()
        ? frame.tenantId.trim()
        : null;
      if (!messageId) {
        this.opts.logger.warn('ws_message_new_missing_id', { laneId: this.opts.laneId });
        return;
      }
      this.opts.onMessageNew({ messageId, tenantId });
      return;
    }

    if (type === 'error') {
      this.opts.logger.warn('ws_server_error', {
        laneId: this.opts.laneId,
        code: typeof frame.code === 'string' ? frame.code : undefined,
      });
    }
  }

  private startHeartbeat(): void {
    this.clearHeartbeatTimers();
    this.lastTickWallMs = this.nowFn();
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

      // Detect computer sleep / wall-clock jump before trusting this connection.
      if (this.checkClockJump()) return;
      this.lastTickWallMs = this.nowFn();

      if (this.awaitingHeartbeatAck) {
        this.opts.logger.warn('ws_heartbeat_ack_missing', { laneId: this.opts.laneId });
        this.forceReconnectNow();
        return;
      }

      try {
        this.awaitingHeartbeatAck = true;
        this.ws.send(JSON.stringify({ type: 'heartbeat' }));
        this.heartbeatAckTimer = setTimeout(() => {
          this.heartbeatAckTimer = null;
          if (this.awaitingHeartbeatAck && !this.stopped) {
            this.opts.logger.warn('ws_heartbeat_ack_timeout', {
              laneId: this.opts.laneId,
              delayMs: this.opts.heartbeatAckTimeoutMs,
            });
            this.forceReconnectNow();
          }
        }, this.opts.heartbeatAckTimeoutMs);
        this.heartbeatAckTimer.unref?.();
      } catch {
        this.forceReconnectNow();
      }
    }, this.opts.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private forceReconnectNow(): void {
    this.clearHeartbeatTimers();
    this.awaitingHeartbeatAck = false;
    this.registeredCurrent = false;
    const current = this.ws;
    if (current) {
      try {
        current.terminate();
      } catch {
        // ignore
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const attempt = this.reconnectAttempt++;
    const exp = Math.min(this.opts.reconnectMaxMs, this.opts.reconnectBaseMs * Math.pow(2, attempt));
    const jitter = Math.floor(exp * (0.75 + Math.random() * 0.5));
    const delayMs = Math.max(50, Math.min(this.opts.reconnectMaxMs, jitter));
    this.opts.logger.info('ws_reconnect_scheduled', {
      laneId: this.opts.laneId,
      attempt: attempt + 1,
      delayMs,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private clearHeartbeatTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.heartbeatAckTimer) {
      clearTimeout(this.heartbeatAckTimer);
      this.heartbeatAckTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearHeartbeatTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
