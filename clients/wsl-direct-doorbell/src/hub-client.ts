import WebSocket from 'ws';
import type { StructuredLogger } from './logger.js';

export interface LaneHubClientOptions {
  wsUrl: string;
  laneId: string;
  apiKey: string;
  agentKey?: string;
  heartbeatIntervalMs: number;
  reconnectBaseMs: number;
  reconnectMaxMs: number;
  logger: StructuredLogger;
  onMessageNew: (messageId: string) => void;
  onRegistered: (info: { isReconnect: boolean }) => void;
}

/**
 * Outbound-only WebSocket client for one Hythe lane.
 * - Authenticates via HTTP upgrade headers ONLY (never query params).
 * - Registers with `{"type":"register","agentId":"<lane>"}` and expects `registration.success`.
 * - Sends application-level `{"type":"heartbeat"}` every 20-25s (plus handles WS pings).
 * - Reconnects with exponential backoff + jitter.
 * - Extracts ONLY `messageId` from `message.new` — NEVER logs, stores, or passes on `content.preview`.
 */
export class LaneHubClient {
  private readonly opts: LaneHubClientOptions;
  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private reconnectAttempt = 0;
  private registeredOnce = false;
  private registeredCurrent = false;
  private lastServerActivityAt = 0;

  constructor(opts: LaneHubClientOptions) {
    this.opts = opts;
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

    ws.on('open', () => {
      if (this.ws !== ws || this.stopped) return;
      this.opts.logger.info('ws_connected', { laneId: this.opts.laneId });
      ws.send(JSON.stringify({ type: 'register', agentId: this.opts.laneId }));
    });

    ws.on('ping', (data) => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      this.lastServerActivityAt = Date.now();
      try {
        ws.pong(data);
      } catch {
        // ignore
      }
    });

    ws.on('pong', () => {
      if (this.ws !== ws) return;
      this.lastServerActivityAt = Date.now();
    });

    ws.on('message', (raw) => {
      if (this.ws !== ws || this.stopped) return;
      this.handleFrame(raw);
    });

    ws.on('close', (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.registeredCurrent = false;
      this.clearHeartbeat();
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
    this.lastServerActivityAt = Date.now();

    if (type === 'registration.success') {
      const isReconnect = this.registeredOnce;
      this.registeredOnce = true;
      this.registeredCurrent = true;
      this.reconnectAttempt = 0;
      this.startHeartbeat();
      this.opts.logger.info('ws_registered', {
        laneId: this.opts.laneId,
        detail: isReconnect ? 'reconnected' : 'initial',
      });
      this.opts.onRegistered({ isReconnect });
      return;
    }

    if (type === 'message.new') {
      // NEVER read, store, or log frame.content / content.preview. Extract messageId ONLY.
      const messageId = typeof frame.messageId === 'string' ? frame.messageId.trim() : '';
      if (!messageId) {
        this.opts.logger.warn('ws_message_new_missing_id', { laneId: this.opts.laneId });
        return;
      }
      this.opts.onMessageNew(messageId);
      return;
    }

    if (type === 'error') {
      this.opts.logger.warn('ws_server_error', {
        laneId: this.opts.laneId,
        code: typeof frame.code === 'string' ? frame.code : undefined,
      });
    }
    // connection.welcome, heartbeat.ack, agent.online/offline, message.read require no action.
  }

  private startHeartbeat(): void {
    this.clearHeartbeat();
    this.lastServerActivityAt = Date.now();
    const staleThresholdMs = Math.max(this.opts.heartbeatIntervalMs * 2.5, 55_000);
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        if (Date.now() - this.lastServerActivityAt > staleThresholdMs) {
          this.opts.logger.warn('ws_heartbeat_timeout', { laneId: this.opts.laneId });
          try {
            this.ws.terminate();
          } catch {
            // ignore
          }
          return;
        }
        try {
          this.ws.send(JSON.stringify({ type: 'heartbeat' }));
        } catch {
          // close event will trigger reconnect
        }
      }
    }, this.opts.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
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

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
