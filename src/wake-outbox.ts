/** ADR-001 draft: default OFF; TEST stays loopback, LIVE is a pinned Platform pilot. */
import type Database from 'better-sqlite3';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { request } from 'node:http';
import { lookup } from 'node:dns';
import type { LookupFunction } from 'node:net';
import type { RequestContext } from './middleware/auth/types.js';

interface WakeChannel {
  endpoint: string; secret: string;
  tenantId: string; recipients: readonly string[]; targets: readonly string[]; senders: readonly string[];
}
export type WakeConfig = { mode: 'off' } | ({ mode: 'test' } & WakeChannel) |
  ({ mode: 'live'; receiptSecret: string } & WakeChannel);
export interface WakePointer {
  kind: 'hythe-mail'; mode: 'test' | 'live'; wakeTarget: 'txgrok' | 'platform'; to: 'grok';
  messageId: string; from: string; messageType: string; priority: string;
  sentAt: string; idempotencyKey: string;
}
type WakeLog = (event: 'enqueue_failed' | 'worker_failed' | 'wake_dead' | 'wake_unregistered') => void;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = /^[A-Za-z0-9_.:-]{1,100}$/;
export const WAKE_TTL_MS = 2 * 60 * 60_000; // Immutable in both modes; retries never refresh sentAt.
export const WAKE_RETRY_MS = [1000, 5000, 30_000, 120_000] as const;
export const WAKE_LIVE_RETRY_MS = [...WAKE_RETRY_MS, 300_000] as const;
export const WAKE_RATE_LIMIT_MAX_DEFERRALS = 3;
const RATE_LIMIT_FLOOR_MS = 60_000;
const LEASE_MS = 30_000;

/** Numeric loopback only: no DNS, URL credentials, redirects, or public target. */
export function testEndpoint(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Wake test endpoint must be plain HTTP on numeric loopback');
  }
  return url;
}

/** Fixed private Docker route, or numeric loopback for isolated fake acceptance tests. */
export function liveEndpoint(value: string): URL {
  const url = new URL(value);
  if (url.hostname === '127.0.0.1') return testEndpoint(value);
  if (url.protocol !== 'http:' || url.hostname !== 'hythe-wake-n8n' || url.port !== '5678' ||
      url.pathname !== '/webhook/hythe-wake-platform' || url.username || url.password || url.search || url.hash) {
    throw new Error('Wake live endpoint must be the pinned private Platform route');
  }
  return url;
}

// Resolve the single allowed alias without ever connecting to a public address.
const privateLookup: LookupFunction = (hostname, _options, callback) => {
  lookup(hostname, { family: 4, all: true }, (error, addresses) => {
    const privateAddress = (address: string) => {
      const [a, b] = address.split('.').map(Number);
      return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || address === '127.0.0.1';
    };
    if (error || !addresses.length || addresses.some(item => !privateAddress(item.address))) {
      callback(new Error('Wake private route resolution failed'), '', 4); return;
    }
    // family:4 also prevents an unvalidated IPv6/auto-family fallback.
    callback(null, addresses[0].address, 4);
  });
};

export function validateWakeConfig(config: WakeConfig): void {
  if (config.mode === 'off') return;
  if (config.mode !== 'test' && config.mode !== 'live') throw new Error('Invalid wake mode');
  if (config.mode === 'test') testEndpoint(config.endpoint);
  else liveEndpoint(config.endpoint);
  if (config.secret.length < 32 || !config.tenantId || config.recipients.length !== 1 ||
      config.recipients[0] !== 'grok' || config.targets.length !== 1 || !['txgrok', 'platform'].includes(config.targets[0]) || !config.senders.length ||
      !config.senders.every(id => ID.test(id))) throw new Error('Invalid wake configuration');
  if (config.mode === 'live' && (config.receiptSecret.length < 32 || config.receiptSecret === config.secret ||
      config.targets[0] !== 'platform' || config.senders.includes('grok'))) {
    throw new Error('Invalid Platform pilot configuration');
  }
}

export function wakeConfigFromEnvironment(env: NodeJS.ProcessEnv = process.env): WakeConfig {
  if (!env.HYTHE_WAKE_MODE || env.HYTHE_WAKE_MODE === 'off') return { mode: 'off' };
  if (env.HYTHE_WAKE_MODE !== 'test' && env.HYTHE_WAKE_MODE !== 'live') throw new Error('Invalid wake mode');
  const prefix = env.HYTHE_WAKE_MODE === 'live' ? 'HYTHE_WAKE_LIVE_' : 'HYTHE_WAKE_TEST_';
  const channel: WakeChannel = {
    endpoint: env[prefix + 'ENDPOINT'] || '', secret: env[prefix + 'SECRET'] || '',
    tenantId: env[prefix + 'TENANT'] || 'default', recipients: ['grok'],
    targets: (env[prefix + 'TARGETS'] ?? (env.HYTHE_WAKE_MODE === 'test' ? 'txgrok' : '')).split(',').filter(Boolean),
    senders: Array.from(new Set((env[prefix + 'SENDERS'] || '').split(',').map(s => s.trim()).filter(Boolean))),
  };
  const config: WakeConfig = env.HYTHE_WAKE_MODE === 'live'
    ? { ...channel, mode: 'live', receiptSecret: env.HYTHE_WAKE_LIVE_RECEIPT_SECRET || '' }
    : { ...channel, mode: 'test' };
  validateWakeConfig(config);
  return config;
}

export function signWakeBody(raw: Buffer, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
}

export function validateWakePointer(value: unknown, now = Date.now()): WakePointer {
  const p = value as WakePointer;
  const keys = ['kind', 'mode', 'wakeTarget', 'to', 'messageId', 'from', 'messageType', 'priority', 'sentAt', 'idempotencyKey'];
  if (!p || typeof p !== 'object' || Object.keys(p).length !== keys.length ||
      !keys.every(k => Object.prototype.hasOwnProperty.call(p, k)) ||
      p.kind !== 'hythe-mail' || !['test', 'live'].includes(p.mode) || !['txgrok', 'platform'].includes(p.wakeTarget) || p.to !== 'grok' ||
      (p.mode === 'live' && p.wakeTarget !== 'platform') ||
      typeof p.messageId !== 'string' || !UUID.test(p.messageId) ||
      typeof p.from !== 'string' || !ID.test(p.from) || p.from === p.to ||
      !['direct', 'info', 'task', 'query', 'response', 'collaboration'].includes(p.messageType) ||
      !['low', 'normal', 'high', 'urgent'].includes(p.priority) ||
      p.idempotencyKey !== `hythe:${p.messageId}` || typeof p.sentAt !== 'string' ||
      !Number.isFinite(Date.parse(p.sentAt)) || new Date(p.sentAt).toISOString() !== p.sentAt ||
      now - Date.parse(p.sentAt) > WAKE_TTL_MS || Date.parse(p.sentAt) - now > 60_000) {
    throw new Error('Invalid or expired wake pointer');
  }
  return p;
}

/** Receiver helper: authenticate raw bytes BEFORE parsing. Never returns message text. */
function validSignature(raw: Buffer, signature: string, secret: string): boolean {
  return /^sha256=[a-f0-9]{64}$/.test(signature) &&
    timingSafeEqual(Buffer.from(signature.slice(7), 'hex'), Buffer.from(signWakeBody(raw, secret).slice(7), 'hex'));
}

export function verifyTestWake(raw: Buffer, signature: string, key: string, secret: string, now = Date.now()): WakePointer {
  if (raw.length > 2048 || !validSignature(raw, signature, secret)) {
    throw new Error('Invalid wake signature');
  }
  const pointer = validateWakePointer(JSON.parse(raw.toString('utf8')), now);
  if (pointer.mode !== 'test' || key !== pointer.idempotencyKey) throw new Error('Invalid test wake key or mode');
  return pointer;
}

interface WakeRow {
  message_id: string; tenant_id: string; endpoint: string; payload: string;
  attempts: number; rate_limit_deferrals: number; lease_token: string; expires_at: number;
}

export class WakeOutbox {
  private notify?: () => void;
  private nextRegistrationDiagnostic = 0;
  constructor(readonly db: Database.Database, readonly config: WakeConfig = { mode: 'off' },
      private readonly log: WakeLog = () => {}) {
    validateWakeConfig(config);
    if (config.mode === 'off') return; // Default mode makes no schema or queue writes.
    db.exec(`CREATE TABLE IF NOT EXISTS wake_outbox (
      message_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, endpoint TEXT NOT NULL,
      payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending','processing','delivered','dead')),
      attempts INTEGER NOT NULL DEFAULT 0, rate_limit_deferrals INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, lease_until INTEGER, lease_token TEXT,
      last_error TEXT, delivered_at INTEGER
    ); CREATE INDEX IF NOT EXISTS wake_outbox_due ON wake_outbox(status,next_attempt_at);`);
    // Existing TEST queues retain their immutable payload/expiry; only new rows get the longer TTL.
    db.transaction(() => {
      const columns = db.prepare('PRAGMA table_info(wake_outbox)').all() as Array<{ name: string }>;
      if (!columns.some(column => column.name === 'rate_limit_deferrals')) {
        db.exec('ALTER TABLE wake_outbox ADD COLUMN rate_limit_deferrals INTEGER NOT NULL DEFAULT 0');
      }
    }).immediate();
  }

  onReady(notify?: () => void): void { this.notify = notify; }
  private report(event: Parameters<WakeLog>[0]): void {
    try { this.log(event); } catch { /* Optional diagnostics cannot fail mail. */ }
  }
  signal(): void {
    // Notification bugs cannot turn a committed message into a failed send.
    try { this.notify?.(); } catch { this.report('worker_failed'); }
  }

  private registered(endpoint: string, tenantId: string): boolean {
    if (this.config.mode === 'off' || tenantId !== this.config.tenantId || endpoint !== this.config.endpoint) return false;
    const row = this.db.prepare(`SELECT endpoint,status,metadata_json FROM agent_registrations
      WHERE tenant_id=? AND agent_id='grok'`).get(tenantId) as any;
    if (!row || row.status !== 'active') return false;
    // LIVE authority is the operator's config pin, not an optional discovery
    // endpoint or ephemeral registration lease overwritten by register_agent.
    if (this.config.mode === 'live') return true;
    if (row.endpoint !== endpoint) return false;
    try {
      const metadata = JSON.parse(row.metadata_json || '{}');
      const expiry = metadata.expiresAt ?? metadata.expires_at;
      return expiry == null || (Number.isFinite(Date.parse(expiry)) && Date.parse(expiry) > Date.now());
    } catch { return false; }
  }

  /** Called INSIDE storeMessage's transaction; a savepoint isolates optional enqueue errors. */
  enqueue(messageId: string, wakeTarget: unknown, context?: RequestContext): void {
    if (this.config.mode === 'off' || typeof wakeTarget !== 'string' || !this.config.targets.includes(wakeTarget)) return;
    const config = this.config;
    try {
      this.db.transaction(() => {
        const m = this.db.prepare(`SELECT from_agent,to_agent,message_type,priority,created_at,tenant_id
          FROM ai_messages WHERE id=?`).get(messageId) as any;
        const principal = context?.agentPrincipal;
        if (!m || !principal || principal.agentId !== m.from_agent ||
            !principal.scopes.includes('message:send') || !config.senders.includes(m.from_agent) ||
            m.from_agent === m.to_agent ||
            !config.recipients.includes(m.to_agent) || m.to_agent !== 'grok' ||
            context?.tenantId !== m.tenant_id || m.tenant_id !== config.tenantId) return;
        if (!this.registered(config.endpoint, m.tenant_id)) {
          if (config.mode === 'live' && Date.now() >= this.nextRegistrationDiagnostic) {
            this.nextRegistrationDiagnostic = Date.now() + 60_000;
            this.report('wake_unregistered');
          }
          return;
        }
        this.nextRegistrationDiagnostic = 0;
        // Explicit routing never grants task execution; receiver policy remains independent.
        const sentAt = new Date(m.created_at.includes('T') ? m.created_at : m.created_at.replace(' ', 'T') + 'Z').toISOString();
        const pointer: WakePointer = {
          kind: 'hythe-mail', mode: config.mode, wakeTarget: wakeTarget as WakePointer['wakeTarget'], to: 'grok', messageId,
          from: m.from_agent, messageType: m.message_type, priority: m.priority,
          sentAt, idempotencyKey: `hythe:${messageId}`,
        };
        validateWakePointer(pointer);
        this.db.prepare(`INSERT INTO wake_outbox
          (message_id,tenant_id,endpoint,payload,next_attempt_at,expires_at) VALUES (?,?,?,?,?,?)
          ON CONFLICT(message_id) DO NOTHING`).run(messageId, m.tenant_id, config.endpoint,
            JSON.stringify(pointer), Date.now(), Date.parse(sentAt) + WAKE_TTL_MS);
      })();
    } catch {
      // Best effort only on enqueue storage failure: mail commits, a constant diagnostic reports the gap.
      // No arbitrary DB error, URL, message content, credential or signature is logged.
      this.report('enqueue_failed');
    }
  }

  nextDue(): number | null {
    if (this.config.mode === 'off') return null;
    const row = this.db.prepare(`SELECT MIN(CASE WHEN status='processing' THEN lease_until
      ELSE MIN(next_attempt_at,expires_at) END) AS due
      FROM wake_outbox WHERE tenant_id=? AND status IN ('pending','processing')`).get(this.config.tenantId) as any;
    return row?.due ?? null;
  }

  claim(now: number): WakeRow | null {
    if (this.config.mode === 'off' || this.db.inTransaction) return null;
    const config = this.config;
    let dead = 0;
    const claimed = this.db.transaction(() => {
      dead = this.db.prepare(`UPDATE wake_outbox SET status='dead',last_error='expired_or_exhausted',
        lease_until=NULL,lease_token=NULL
        WHERE tenant_id=? AND status IN ('pending','processing')
        AND (status='pending' OR lease_until<=?) AND (expires_at<=? OR (?='test' AND attempts>=5))`)
        .run(config.tenantId, now, now, config.mode).changes;
      const row = this.db.prepare(`SELECT * FROM wake_outbox WHERE tenant_id=?
        AND ((status='pending' AND next_attempt_at<=?) OR (status='processing' AND lease_until<=?))
        ORDER BY next_attempt_at,message_id LIMIT 1`).get(config.tenantId, now, now) as WakeRow | undefined;
      if (!row) return null;
      const token = randomUUID();
      this.db.prepare(`UPDATE wake_outbox SET status='processing',attempts=attempts+1,lease_until=?,lease_token=?
        WHERE message_id=? AND tenant_id=?`).run(now + LEASE_MS, token, row.message_id, row.tenant_id);
      return { ...row, attempts: row.attempts + 1, lease_token: token };
    }).immediate();
    for (let i = 0; i < dead; i++) this.report('wake_dead');
    return claimed;
  }

  async deliver(row: WakeRow, now: number): Promise<void> {
    if (this.config.mode === 'off') return;
    const live = this.config.mode === 'live';
    let status: 'delivered' | 'pending' | 'dead' = 'dead';
    let error: string | null = 'policy_or_payload';
    let attempts = row.attempts;
    let deferrals = row.rate_limit_deferrals;
    let nextAttempt: number | undefined;
    let pointer: WakePointer | undefined;
    try {
      const p = validateWakePointer(JSON.parse(row.payload), now);
      const lease = this.db.prepare('SELECT lease_token,lease_until FROM wake_outbox WHERE message_id=? AND tenant_id=?')
        .get(row.message_id, row.tenant_id) as any;
      if (lease?.lease_token !== row.lease_token || lease.lease_until <= now) return;
      if (p.mode === this.config.mode && p.messageId === row.message_id && this.config.targets.includes(p.wakeTarget) && this.config.senders.includes(p.from) &&
          this.registered(row.endpoint, row.tenant_id) &&
          this.db.prepare('SELECT 1 FROM ai_messages WHERE id=? AND tenant_id=?').get(row.message_id, row.tenant_id)) {
        pointer = p;
      }
    } catch { /* terminal policy/payload failure */ }
    if (pointer) {
      try {
        const { code, acknowledged, retryAfterMs } = await postWake(this.config, row.endpoint, Buffer.from(row.payload, 'utf8'), pointer.idempotencyKey);
        if (acknowledged) { status = 'delivered'; error = null; }
        else if (code === 429) {
          // TEST has a separate three-deferral limit; LIVE is bounded by immutable expiry.
          attempts--;
          const eligible = Math.max(now, Date.now()) + retryAfterMs!;
          if (!live && deferrals >= WAKE_RATE_LIMIT_MAX_DEFERRALS) {
            status = 'dead'; error = 'rate_limit_deferrals_exhausted';
          } else if (eligible >= row.expires_at) {
            status = 'dead'; error = 'rate_limit_retry_after_expiry';
          } else {
            deferrals++;
            status = 'pending'; error = 'rate_limited'; nextAttempt = eligible;
          }
        }
        else if (code >= 200 && code < 300) {
          status = live || row.attempts < 5 ? 'pending' : 'dead'; error = 'ack_invalid';
        }
        else {
          // n8n returns 404 while its webhook is temporarily unregistered.
          const retry = code === 408 || code >= 500 || (live && code === 404);
          status = retry && (live || row.attempts < 5) ? 'pending' : 'dead';
          error = retry ? 'http_transient' : 'http_permanent';
        }
      } catch {
        status = live || row.attempts < 5 ? 'pending' : 'dead'; error = 'transport';
      }
    }
    const completedAt = Math.max(now, Date.now());
    const delays = live ? WAKE_LIVE_RETRY_MS : WAKE_RETRY_MS;
    const delay = delays[Math.min(row.attempts - 1, delays.length - 1)];
    const changed = this.db.prepare(`UPDATE wake_outbox SET status=?,last_error=?,next_attempt_at=?,
      attempts=?,rate_limit_deferrals=?,
      delivered_at=?,lease_token=NULL,lease_until=NULL WHERE message_id=? AND tenant_id=? AND lease_token=?`)
      .run(status, error, nextAttempt ?? Math.min(completedAt + delay, row.expires_at),
        attempts, deferrals, status === 'delivered' ? completedAt : null,
        row.message_id, row.tenant_id, row.lease_token);
    if (changed.changes && status === 'dead') this.report('wake_dead');
  }
}

function retryAfterDelay(header: string | undefined, live: boolean): number {
  if (header && /^\d+$/.test(header)) return Math.max(RATE_LIMIT_FLOOR_MS, Number(header) * 1000);
  // HTTP-date includes IMF-fixdate and the two obsolete formats allowed by HTTP.
  const httpDate = header && /^(?:[A-Z][a-z]{2}, .+ GMT|[A-Z][a-z]+, .+ GMT|[A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})$/.test(header);
  // asctime has no literal zone; HTTP defines it as GMT, never the host's local timezone.
  const parsed = live && httpDate ? Date.parse(header.endsWith(' GMT') ? header : header + ' GMT') : NaN;
  return Math.max(RATE_LIMIT_FLOOR_MS, Number.isFinite(parsed) ? parsed - Date.now() : RATE_LIMIT_FLOOR_MS);
}

/** LIVE authenticates exact bounded receipt bytes before parsing; TEST keeps its existing contract. */
async function postWake(config: Exclude<WakeConfig, { mode: 'off' }>, endpoint: string, raw: Buffer, key: string): Promise<{ code: number; acknowledged: boolean; retryAfterMs?: number }> {
  const url = config.mode === 'live' ? liveEndpoint(endpoint) : testEndpoint(endpoint);
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', family: 4,
      ...(config.mode === 'live' ? { lookup: privateLookup } : {}), headers: {
      'Content-Type': 'application/json', 'Content-Length': raw.length,
      'Idempotency-Key': key, 'X-Hub-Signature-256': signWakeBody(raw, config.secret),
    } }, res => {
      const code = res.statusCode || 0;
      // Huge delta-seconds become Infinity and expire the row, never an early retry.
      const header = res.headers['retry-after']?.trim();
      const retryAfterMs = code === 429
        ? retryAfterDelay(header, config.mode === 'live')
        : undefined;
      const invalid = () => { resolve({ code, acknowledged: false, retryAfterMs }); res.destroy(); };
      if (code !== 200 || res.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        invalid(); return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 2048) { invalid(); return; }
        chunks.push(chunk);
      });
      res.once('error', reject);
      res.once('aborted', () => reject(new Error('Wake receipt incomplete')));
      res.once('end', () => {
        try {
          const receiptRaw = Buffer.concat(chunks);
          if (config.mode === 'live' && !validSignature(receiptRaw,
              String(res.headers['x-hythe-wake-receipt-signature'] || ''), config.receiptSecret)) {
            resolve({ code, acknowledged: false }); return;
          }
          const receipt = JSON.parse(receiptRaw.toString('utf8'));
          const acknowledged = receipt?.idempotencyKey === key &&
            (receipt.status === 'delivered' || (receipt.status === 'duplicate' && receipt.delivered === true));
          resolve({ code, acknowledged });
        } catch { resolve({ code, acknowledged: false }); }
      });
    });
    req.once('error', reject);
    const timeout = setTimeout(() => req.destroy(new Error('Wake timeout')), 2000);
    req.once('close', () => clearTimeout(timeout));
    req.end(raw);
  });
}

/** Event/timer driven: sleeps indefinitely without pending work. No mailbox scanner. */
export class WakeWorker {
  private timer?: NodeJS.Timeout;
  private active = false;
  private flight?: Promise<void>;
  private failures = 0;
  private retryAfter = 0;
  private nextDiagnostic = 0;
  constructor(private readonly outbox: WakeOutbox, private readonly log: WakeLog = () => {}) {}
  start(): void {
    if (this.active || this.outbox.config.mode === 'off') return;
    this.active = true;
    this.outbox.onReady(() => this.schedule());
    this.schedule(); // Recovers pending rows/expired leases after process restart.
  }
  private schedule(): void {
    if (!this.active || this.flight) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const now = Date.now();
    if (this.retryAfter > now) { this.arm(this.retryAfter - now, false); return; }
    try {
      const due = this.outbox.nextDue();
      if (due == null) { this.recovered(); return; }
      this.arm(Math.max(0, due - now), true);
    } catch {
      this.failed();
      this.arm(Math.max(0, this.retryAfter - Date.now()), false);
    }
  }
  private failed(): void {
    const now = Date.now();
    this.retryAfter = now + Math.min(1000 * 2 ** Math.min(this.failures++, 6), 60_000);
    if (now >= this.nextDiagnostic) {
      this.nextDiagnostic = now + 60_000;
      try { this.log('worker_failed'); } catch { /* Diagnostics must not fail mail or the worker. */ }
    }
  }
  private recovered(): void {
    this.failures = 0; this.retryAfter = 0; this.nextDiagnostic = 0;
  }
  private arm(delay: number, dispatch: boolean): void {
    if (!this.active) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!dispatch) { this.schedule(); return; }
      // Both branches settle successfully; scheduling and diagnostics also contain their own failures.
      this.flight = this.runOnce().then(() => this.recovered(), () => this.failed()).then(() => {
        this.flight = undefined; this.schedule();
      });
    }, delay);
    this.timer.unref();
  }
  async runOnce(now = Date.now()): Promise<void> {
    const row = this.outbox.claim(now);
    if (row) await this.outbox.deliver(row, now);
  }
  async stop(): Promise<void> {
    this.active = false; this.outbox.onReady(undefined);
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.flight;
  }
}
