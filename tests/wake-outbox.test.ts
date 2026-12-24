import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, request, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import supertest from 'supertest';
import { NeuralMCPServer } from '../src/unified-neural-mcp-server.js';
import { MemoryManager } from '../src/unified-server/memory/index.js';
import { DEFAULT_REQUEST_CONTEXT, type RequestContext } from '../src/middleware/auth/types.js';
import { WakeOutbox, WakeWorker, signWakeBody, verifyTestWake, validateWakeConfig,
  wakeConfigFromEnvironment, WAKE_TTL_MS, type WakeConfig, type WakePointer } from '../src/wake-outbox.js';

const SECRET = 'disposable-test-fixture-only-not-a-live-key';
const CONTENT = 'PRIVATE_MAIL_CANARY never belongs in a ring';
const directory = mkdtempSync(join(tmpdir(), 'hythe-wake-outbox-'));
const previousAdvanced = process.env.ENABLE_ADVANCED_MEMORY;
const previousUnified = process.env.UNIFIED_SERVER_URL;
const context = (from = 'test-sender', tenantId = 'default'): RequestContext => ({
  ...DEFAULT_REQUEST_CONTEXT, tenantId, agentCredentialPresented: true,
  agentPrincipal: { agentId: from, credentialId: 'disposable-fixture',
    scopes: ['message:send'], enforcementState: 'enforced' },
});
let receiver: Server;
let endpoint = '';
let seen: string[] = [];
let bodies: Buffer[] = [];
let codes: number[] = [];
let retryAfters: Array<string | undefined> = [];
let loseAck = false;
let acknowledgments: Array<(p: WakePointer) => string> = [];
let contentTypes: string[] = [];
let chunkAck = false;
let holdAck = false;
const ledger = new Database(join(directory, 'receiver-ledger.db'));
ledger.exec('CREATE TABLE receipts (message_id TEXT PRIMARY KEY)');
const managers: MemoryManager[] = [];
const workers: WakeWorker[] = [];
let databaseNumber = 0;

function config(): Extract<WakeConfig, { mode: 'test' }> {
  return { mode: 'test', endpoint, secret: SECRET, tenantId: 'default', recipients: ['grok'], targets: ['txgrok'], senders: ['test-sender'] };
}
function manager(enabled = true, overrides: Partial<Extract<WakeConfig, { mode: 'test' }>> = {}): MemoryManager {
  const m = new MemoryManager(join(directory, `mail-${databaseNumber++}.db`), enabled ? { ...config(), ...overrides } : { mode: 'off' });
  managers.push(m);
  m.getDb().prepare(`INSERT INTO agent_registrations(agent_id,tenant_id,name,endpoint,status)
    VALUES ('grok','default','Shared Grok identity',?,'active')`).run(endpoint);
  return m;
}
function worker(m: MemoryManager): WakeWorker {
  const w = new WakeWorker(m.wakeOutbox); workers.push(w); return w;
}
function send(m: MemoryManager, options: { target?: unknown; from?: string; to?: string;
    ctx?: RequestContext; metadata?: any; supersedes?: string[]; tenantId?: string } = {}): Promise<string> {
  return m.storeMessage(options.from || 'test-sender', options.to || 'grok', CONTENT, 'task', 'high',
    options.metadata, options.tenantId || 'default', options.ctx || context(), options.supersedes || [],
    Object.hasOwn(options, 'target') ? options.target : 'txgrok');
}
function rows(m: MemoryManager): any[] { return m.getDb().prepare('SELECT * FROM wake_outbox').all(); }

beforeAll(async () => {
  process.env.ENABLE_ADVANCED_MEMORY = 'false';
  delete process.env.UNIFIED_SERVER_URL;
  receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      try {
        const p = verifyTestWake(raw, String(req.headers['x-hub-signature-256'] || ''),
          String(req.headers['idempotency-key'] || ''), SECRET);
        bodies.push(raw);
        const code = codes.shift() ?? 200;
        if (code < 200 || code >= 300) {
          const retryAfter = code === 429 ? retryAfters.shift() : undefined;
          res.writeHead(code, retryAfter === undefined ? {} : { 'Retry-After': retryAfter }).end('UNTRUSTED_RESPONSE_CANARY'); return;
        }
        const inserted = ledger.prepare('INSERT OR IGNORE INTO receipts VALUES (?)').run(p.messageId).changes;
        if (inserted) seen.push(p.messageId);
        if (loseAck) { loseAck = false; req.socket.destroy(); return; }
        const body = acknowledgments.shift()?.(p) ?? JSON.stringify({
          status: inserted ? 'delivered' : 'duplicate', delivered: true, idempotencyKey: p.idempotencyKey,
        });
        res.writeHead(code, { 'Content-Type': contentTypes.shift() ?? 'application/json' });
        if (holdAck) res.write(body.slice(0, 5));
        else if (chunkAck) { res.write(body.slice(0, 5)); setImmediate(() => res.end(body.slice(5))); }
        else res.end(body); // No bot adapter or real wake exists in this receiver.
      } catch { res.writeHead(401).end(); }
    });
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(receiver.address() as any).port}/fake-wake`;
});
afterEach(async () => {
  for (const w of workers.splice(0)) await w.stop();
  for (const m of managers.splice(0)) await m.close();
  seen = []; bodies = []; codes = []; retryAfters = []; loseAck = false; acknowledgments = []; contentTypes = []; chunkAck = false; holdAck = false;
  ledger.prepare('DELETE FROM receipts').run();
});
afterAll(async () => {
  await new Promise<void>(resolve => receiver.close(() => resolve()));
  ledger.close(); rmSync(directory, { recursive: true, force: true });
  if (previousAdvanced === undefined) delete process.env.ENABLE_ADVANCED_MEMORY;
  else process.env.ENABLE_ADVANCED_MEMORY = previousAdvanced;
  if (previousUnified === undefined) delete process.env.UNIFIED_SERVER_URL;
  else process.env.UNIFIED_SERVER_URL = previousUnified;
});

describe('atomic pointer-only test outbox', () => {
  it('defaults off: stores mail without schema, wake row, timer or delivery', async () => {
    const m = manager(false); const w = worker(m); w.start();
    await send(m); await w.runOnce();
    expect(m.getDb().prepare('SELECT count(*) AS c FROM ai_messages').get()).toEqual({ c: 1 });
    expect(m.getDb().prepare("SELECT name FROM sqlite_master WHERE name='wake_outbox'").get()).toBeUndefined();
    expect(seen).toEqual([]);
  });
  it('commits one pointer per message, stable key, no content, preview, secret or signature', async () => {
    const m = manager(); const id = await send(m);
    m.wakeOutbox.enqueue(id, 'txgrok', context()); // A duplicate notification is harmless.
    expect(rows(m)).toHaveLength(1);
    const p = JSON.parse(rows(m)[0].payload);
    expect(p).toMatchObject({ kind: 'hythe-mail', mode: 'test', wakeTarget: 'txgrok', to: 'grok',
      from: 'test-sender', messageId: id, idempotencyKey: `hythe:${id}` });
    expect(Object.keys(p)).toHaveLength(10);
    expect(rows(m)[0].payload).not.toMatch(/PRIVATE_MAIL_CANARY|preview|disposable|sha256=/);
    await worker(m).runOnce(Date.now() + 10);
    expect(seen).toEqual([id]); expect(rows(m)[0].status).toBe('delivered');
  });
  it('selects the Platform test target without changing the mailbox or trusting an asserted pilot sender', async () => {
    const m = manager(true, { targets: ['platform'], senders: ['claude-desktop-ws01'] });
    await send(m, { target: 'platform', from: 'claude-desktop-ws01', ctx: { ...DEFAULT_REQUEST_CONTEXT } });
    await send(m, { target: 'txgrok', from: 'claude-desktop-ws01', ctx: context('claude-desktop-ws01') });
    expect(rows(m)).toHaveLength(0);
    const id = await send(m, { target: 'platform', from: 'claude-desktop-ws01', ctx: context('claude-desktop-ws01') });
    expect(JSON.parse(rows(m)[0].payload)).toMatchObject({ mode: 'test', wakeTarget: 'platform', to: 'grok', from: 'claude-desktop-ws01' });
    await worker(m).runOnce(Date.now() + 10); expect(seen).toEqual([id]);
    expect(m.getDb().prepare('SELECT count(*) AS c FROM ai_messages').get()).toEqual({ c: 3 });
  });
  it('rolls the wake back with mail when a later write in the message transaction fails', async () => {
    const m = manager(); const old = await send(m, { target: undefined });
    m.getDb().exec("CREATE TRIGGER fail_supersession BEFORE UPDATE ON ai_messages BEGIN SELECT RAISE(ABORT,'fixture rollback'); END");
    await expect(send(m, { supersedes: [old] })).rejects.toThrow('fixture rollback');
    expect(m.getDb().prepare('SELECT count(*) AS c FROM ai_messages').get()).toEqual({ c: 1 });
    expect(rows(m)).toEqual([]); await worker(m).runOnce(); expect(seen).toEqual([]);
  });
  it('never dispatches an uncommitted outer transaction and leaves no wake after rollback', async () => {
    const m = manager(); const w = worker(m);
    const db = m.getDb();
    db.exec('BEGIN');
    await send(m);
    await w.runOnce(); expect(seen).toEqual([]);
    db.exec('ROLLBACK');
    expect(rows(m)).toEqual([]);
    expect(db.prepare('SELECT count(*) AS c FROM ai_messages').get()).toEqual({ c: 0 });
  });
  it('isolates optional enqueue failure: committed mail survives, diagnostics contain no data', async () => {
    const m = manager();
    m.getDb().exec("CREATE TRIGGER fail_wake BEFORE INSERT ON wake_outbox BEGIN SELECT RAISE(ABORT,'PRIVATE_MAIL_CANARY'); END");
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'warn').mockImplementation((...a) => { logs.push(a.join(' ')); });
    try { await send(m); } finally { spy.mockRestore(); }
    expect(m.getDb().prepare('SELECT count(*) AS c FROM ai_messages').get()).toEqual({ c: 1 });
    expect(rows(m)).toEqual([]); expect(logs).toEqual(['[wake-outbox] enqueue_failed']);
  });
  it('keeps committed mail even if both optional enqueue and its diagnostic fail', async () => {
    const m = manager();
    m.getDb().exec("CREATE TRIGGER fail_wake BEFORE INSERT ON wake_outbox BEGIN SELECT RAISE(ABORT,'fixture'); END");
    (m.wakeOutbox as any).log = () => { throw new Error('fixture logging failure'); };
    await expect(send(m)).resolves.toMatch(/^[a-f0-9-]{36}$/);
    expect(m.getDb().prepare('SELECT count(*) AS c FROM ai_messages').get()).toEqual({ c: 1 });
    expect(rows(m)).toEqual([]);
  });
  it.each([
    ['missing explicit bot', { target: undefined }], ['wrong bot', { target: 'platform' }],
    ['recipient outside allowlist', { to: 'someone-else' }],
    ['sender outside allowlist', { from: 'other-sender', ctx: context('other-sender') }],
    ['other tenant', { tenantId: 'other', ctx: context('test-sender', 'other') }],
    ['forged attribution', { ctx: { ...DEFAULT_REQUEST_CONTEXT }, metadata: { attribution: { attributionSource: 'credential', authoredBy: 'test-sender' } } }],
    ['principal mismatch', { ctx: context('other-sender') }],
  ])('does not enqueue for %s', async (_, options) => {
    const m = manager(); await send(m, options as any);
    expect(rows(m)).toEqual([]); expect(seen).toEqual([]);
  });
  it('requires the TEST pinned endpoint and active, non-expired registration', async () => {
    const m = manager(); const db = m.getDb();
    db.prepare("UPDATE agent_registrations SET endpoint='http://127.0.0.1:1/unapproved'").run();
    await send(m); expect(rows(m)).toEqual([]);
    db.prepare("UPDATE agent_registrations SET endpoint=?,status='offline'").run(endpoint);
    await send(m); expect(rows(m)).toEqual([]);
    db.prepare("UPDATE agent_registrations SET status='active',metadata_json=?").run(JSON.stringify({ expiresAt: '2000-01-01T00:00:00Z' }));
    await send(m); expect(rows(m)).toEqual([]);
  });
});

describe('signed at-least-once delivery and receiver idempotency', () => {
  it.each([
    ['pending', (p: WakePointer) => JSON.stringify({ status: 'pending', idempotencyKey: p.idempotencyKey })],
    ['unproven duplicate', (p: WakePointer) => JSON.stringify({ status: 'duplicate', idempotencyKey: p.idempotencyKey })],
    ['undelivered duplicate', (p: WakePointer) => JSON.stringify({ status: 'duplicate', delivered: false, idempotencyKey: p.idempotencyKey })],
    ['wrong key', () => JSON.stringify({ status: 'delivered', idempotencyKey: 'wrong' })],
    ['malformed JSON', () => '{'], ['empty response', () => ''], ['oversized response', () => 'X'.repeat(2049)],
  ])('does not mark a 200 %s receipt delivered; retries safely against the durable ledger', async (_, body) => {
    const m = manager(); const id = await send(m); const w = worker(m); const now = Date.now() + 10;
    acknowledgments = [body];
    await w.runOnce(now);
    // Under CPU load the real total HTTP deadline may win before receipt parsing.
    // Both failures must preserve the same pending/non-delivered invariant (review F4).
    expect(rows(m)[0]).toMatchObject({ status: 'pending', attempts: 1, delivered_at: null });
    expect(['ack_invalid', 'transport']).toContain(rows(m)[0].last_error);
    // Recover the fake receiver explicitly: a pre-receiver transport timeout can leave
    // the injected bad acknowledgement unconsumed instead of using it on the retry.
    acknowledgments = [];
    await w.runOnce(rows(m)[0].next_attempt_at);
    expect(rows(m)[0]).toMatchObject({ status: 'delivered', attempts: 2 });
    expect(seen).toEqual([id]);
    // A transport timeout can occur before the fake receiver sees the first request.
    expect(bodies.length).toBeGreaterThanOrEqual(1);
    expect(bodies.every(raw => raw.toString() === rows(m)[0].payload)).toBe(true);
  });
  it('requires JSON content type and HTTP 200 for a success receipt', async () => {
    const m = manager(); await send(m); const w = worker(m); const now = Date.now() + 10;
    contentTypes = ['text/plain'];
    await w.runOnce(now); expect(rows(m)[0].last_error).toBe('ack_invalid');
    codes = [202];
    await w.runOnce(rows(m)[0].next_attempt_at); expect(rows(m)[0].status).toBe('pending');
    await w.runOnce(rows(m)[0].next_attempt_at); expect(rows(m)[0].status).toBe('delivered');
    expect(seen).toHaveLength(1);
  });
  it('reads a complete receipt across response chunks', async () => {
    const m = manager(); await send(m); chunkAck = true;
    await worker(m).runOnce(Date.now() + 10); expect(rows(m)[0].status).toBe('delivered');
  });
  it('times out an incomplete success body and safely retries a delivered duplicate', async () => {
    const m = manager(); const id = await send(m); const w = worker(m); const now = Date.now() + 10;
    holdAck = true;
    await w.runOnce(now); expect(rows(m)[0]).toMatchObject({ status: 'pending', last_error: 'transport' });
    holdAck = false;
    await w.runOnce(rows(m)[0].next_attempt_at); expect(rows(m)[0].status).toBe('delivered'); expect(seen).toEqual([id]);
  });
  it('exhausts invalid success receipts after five attempts without losing mail', async () => {
    const m = manager(); await send(m); const w = worker(m);
    acknowledgments = Array.from({ length: 5 }, () => () => '{}');
    let now = Date.now() + 10;
    for (let attempt = 0; attempt < 5; attempt++) {
      await w.runOnce(now); now = rows(m)[0].next_attempt_at;
    }
    expect(rows(m)[0]).toMatchObject({ status: 'dead', attempts: 5, last_error: 'ack_invalid', delivered_at: null });
    expect(m.getDb().prepare('SELECT count(*) AS c FROM ai_messages').get()).toEqual({ c: 1 });
  });
  it('keeps a failed receiver wake pending after 502 and delivers it on retry', async () => {
    const m = manager(); const id = await send(m); const w = worker(m); const now = Date.now() + 10;
    codes = [502, 200];
    await w.runOnce(now); expect(rows(m)[0].status).toBe('pending'); expect(seen).toEqual([]);
    await w.runOnce(rows(m)[0].next_attempt_at); expect(rows(m)[0].status).toBe('delivered'); expect(seen).toEqual([id]);
  });
  it('retries a lost acknowledgment with identical raw bytes; receiver effect happens once', async () => {
    const m = manager(); const id = await send(m); const w = worker(m); loseAck = true;
    const now = Date.now() + 10;
    await w.runOnce(now); expect(rows(m)[0].status).toBe('pending'); expect(seen).toEqual([id]);
    await w.runOnce(rows(m)[0].next_attempt_at);
    expect(rows(m)[0]).toMatchObject({ status: 'delivered', attempts: 2 });
    expect(seen).toEqual([id]); expect(bodies).toHaveLength(2); expect(bodies[0].equals(bodies[1])).toBe(true);
    const reopened = new Database(join(directory, 'receiver-ledger.db'), { readonly: true });
    try { expect(reopened.prepare('SELECT count(*) AS c FROM receipts').get()).toEqual({ c: 1 }); }
    finally { reopened.close(); }
  });
  it('bounds transient retries at five, leaves mail intact, and never logs response bodies', async () => {
    const m = manager(); await send(m); const w = worker(m); codes = [503, 502, 408, 500, 503];
    let now = Date.now() + 10;
    for (let attempt = 0; attempt < 5; attempt++) {
      await w.runOnce(now); now = rows(m)[0].next_attempt_at;
    }
    expect(rows(m)[0]).toMatchObject({ status: 'dead', attempts: 5, last_error: 'http_transient' });
    expect(m.getDb().prepare('SELECT count(*) AS c FROM ai_messages').get()).toEqual({ c: 1 });
    expect(JSON.stringify(rows(m))).not.toContain('UNTRUSTED_RESPONSE_CANARY');
  });
  it('honors Retry-After without early retry, retaining the exact pointer and an independent budget', async () => {
    const m = manager(); const id = await send(m); const w = worker(m);
    const raw = rows(m)[0].payload; const expiry = rows(m)[0].expires_at;
    codes = [429, 200]; retryAfters = ['120'];
    const now = Date.now() + 10;
    await w.runOnce(now);
    const deferred = rows(m)[0];
    expect(deferred).toMatchObject({ status: 'pending', attempts: 0, rate_limit_deferrals: 1,
      last_error: 'rate_limited', delivered_at: null, payload: raw, expires_at: expiry });
    expect(deferred.next_attempt_at).toBeGreaterThanOrEqual(now + 120_000);
    await w.runOnce(deferred.next_attempt_at - 1); expect(bodies).toHaveLength(1);
    await w.runOnce(deferred.next_attempt_at);
    expect(rows(m)[0]).toMatchObject({ status: 'delivered', attempts: 1, rate_limit_deferrals: 1 });
    expect(seen).toEqual([id]); expect(bodies[0].equals(bodies[1])).toBe(true);
  });
  it.each([undefined, 'bad', '-1', '1.5', 'Thu, 01 Jan 2037 00:00:00 GMT', '0', '59', '60'])
  ('uses the 60-second floor/fallback for Retry-After %s', async header => {
    const m = manager(); await send(m); codes = [429]; retryAfters = [header];
    const now = Date.now() + 10; await worker(m).runOnce(now);
    expect(rows(m)[0]).toMatchObject({ status: 'pending', attempts: 0, rate_limit_deferrals: 1 });
    expect(rows(m)[0].next_attempt_at).toBeGreaterThanOrEqual(now + 60_000);
    expect(rows(m)[0].next_attempt_at).toBeLessThanOrEqual(Math.max(now, Date.now()) + 60_000);
  });
  it('ends the fourth 429 with a constant diagnostic and terminal row reason, without losing mail', async () => {
    const m = manager(); await send(m); const w = worker(m); codes = [429, 429, 429, 429];
    retryAfters = ['60', '60', '60', '60'];
    const logs: string[] = []; const spy = vi.spyOn(console, 'warn').mockImplementation((...a) => logs.push(a.join(' ')));
    try {
      let now = Date.now() + 10;
      for (let i = 0; i < 4; i++) {
        await w.runOnce(now);
        expect(rows(m)[0].attempts).toBe(0);
        if (i < 3) expect(rows(m)[0]).toMatchObject({ status: 'pending', rate_limit_deferrals: i + 1 });
        now = rows(m)[0].next_attempt_at;
      }
      expect(rows(m)[0]).toMatchObject({ status: 'dead', rate_limit_deferrals: 3,
        last_error: 'rate_limit_deferrals_exhausted', delivered_at: null });
      await w.runOnce(now + 1);
    } finally { spy.mockRestore(); }
    expect(logs).toEqual(['[wake-outbox] wake_dead']);
    expect(m.getDb().prepare('SELECT count(*) AS c FROM ai_messages').get()).toEqual({ c: 1 });
    expect(bodies).toHaveLength(4); expect(seen).toEqual([]);
  });
  it('keeps three 429 deferrals separate from all five transient attempts', async () => {
    const m = manager(); await send(m); const w = worker(m);
    codes = [503, 429, 503, 429, 503, 429, 503, 503]; retryAfters = ['60', '60', '60'];
    let now = Date.now() + 10;
    for (let i = 0; i < 8; i++) { await w.runOnce(now); now = rows(m)[0].next_attempt_at; }
    expect(rows(m)[0]).toMatchObject({ status: 'dead', attempts: 5, rate_limit_deferrals: 3, last_error: 'http_transient' });
    expect(bodies).toHaveLength(8);
  });
  it.each([['long wait', '7200'], ['numeric overflow', '9'.repeat(512)]])('never shortens a valid Retry-After that outlasts expiry (%s)', async (_, header) => {
    const m = manager(); await send(m); codes = [429]; retryAfters = [header];
    const w = worker(m); await w.runOnce(Date.now() + 10);
    expect(rows(m)[0]).toMatchObject({ status: 'dead', attempts: 0, rate_limit_deferrals: 0,
      last_error: 'rate_limit_retry_after_expiry' });
    expect(Number.isFinite(rows(m)[0].next_attempt_at)).toBe(true);
    await w.runOnce(rows(m)[0].expires_at + 1); expect(bodies).toHaveLength(1);
  });
  it('upgrades an existing TEST queue without changing its original pointer, expiry or attempt count', async () => {
    const m = manager(); await send(m); const db = m.getDb();
    db.prepare('UPDATE wake_outbox SET expires_at=expires_at-60000,attempts=2').run();
    const before = rows(m)[0]; db.exec('ALTER TABLE wake_outbox DROP COLUMN rate_limit_deferrals');
    new WakeOutbox(db, config());
    expect(rows(m)[0]).toMatchObject({ payload: before.payload, expires_at: before.expires_at,
      attempts: 2, rate_limit_deferrals: 0 });
  });
  it('reports expiry once, and a failed diagnostic cannot break the worker', async () => {
    const m = manager(); await send(m); const w = worker(m);
    const log = vi.fn(() => { throw new Error('PRIVATE_MAIL_CANARY diagnostic failed'); });
    (m.wakeOutbox as any).log = log;
    expect(m.wakeOutbox.nextDue()).toBeLessThanOrEqual(rows(m)[0].expires_at);
    await w.runOnce(rows(m)[0].expires_at);
    expect(log).toHaveBeenCalledTimes(1); expect(log).toHaveBeenCalledWith('wake_dead');
    expect(rows(m)[0]).toMatchObject({ status: 'dead', last_error: 'expired_or_exhausted' });
    await w.runOnce(Date.now() + WAKE_TTL_MS + 1); expect(log).toHaveBeenCalledTimes(1);
  });
  it.each([301, 400, 401, 403, 404])('does not retry TEST permanent status %s or follow a redirect', async code => {
    const m = manager(); await send(m); codes = [code]; await worker(m).runOnce(Date.now() + 10);
    expect(rows(m)[0]).toMatchObject({ status: 'dead', attempts: 1, last_error: 'http_permanent' });
  });
  it('expires old rows without delivery', async () => {
    const m = manager(); await send(m); await worker(m).runOnce(Date.now() + WAKE_TTL_MS + 1);
    expect(rows(m)[0]).toMatchObject({ status: 'dead', attempts: 0 }); expect(bodies).toEqual([]);
  });
  it('recovers a crashed lease, prevents a second worker claiming it early, and fences the old owner', async () => {
    const m = manager(); const id = await send(m); const now = Date.now() + 10;
    const stale = m.wakeOutbox.claim(now)!;
    const second = new WakeOutbox(m.getDb(), config());
    expect(second.claim(now + 1)).toBeNull();
    const recovered = second.claim(now + 30_001)!;
    await m.wakeOutbox.deliver(stale, now + 30_001); expect(seen).toEqual([]);
    await second.deliver(recovered, now + 30_001); expect(seen).toEqual([id]);
  });
  it('rechecks registration and strict pointer schema before delivery', async () => {
    const m = manager(); await send(m); m.getDb().prepare('UPDATE agent_registrations SET endpoint=?').run(endpoint + '-changed');
    await worker(m).runOnce(Date.now() + 10); expect(rows(m)[0].status).toBe('dead'); expect(bodies).toEqual([]);
    m.getDb().prepare('UPDATE agent_registrations SET endpoint=?').run(endpoint);
    const id = await send(m); const row = rows(m).find(r => r.message_id === id);
    m.getDb().prepare('UPDATE wake_outbox SET payload=? WHERE message_id=?').run(JSON.stringify({ ...JSON.parse(row.payload), content: CONTENT }), id);
    await worker(m).runOnce(Date.now() + 10); expect(bodies).toEqual([]);
  });
  it('wakes the worker from committed enqueue without a periodic inbox scan', async () => {
    const m = manager(); const w = worker(m); w.start();
    const id = await send(m);
    await vi.waitFor(() => expect(seen).toEqual([id]));
    await vi.waitFor(() => expect(rows(m)[0].status).toBe('delivered'));
    expect(m.wakeOutbox.nextDue()).toBeNull();
  });
  it('rejects bad signatures at the fake HTTP receiver', async () => {
    const m = manager(); await send(m); const row = rows(m)[0];
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(endpoint, { method: 'POST', headers: { 'X-Hub-Signature-256': 'sha256=' + '0'.repeat(64),
        'Idempotency-Key': `hythe:${row.message_id}` } }, res => { res.resume(); resolve(res.statusCode!); });
      req.once('error', reject); req.end(row.payload);
    });
    expect(status).toBe(401); expect(seen).toEqual([]);
  });
  it('contains real SQLite nextDue errors at start and after a flight, even if diagnostics throw', async () => {
    const m = manager(); await send(m);
    vi.useFakeTimers();
    const db = m.getDb();
    const log = vi.fn(() => { throw new Error('synthetic diagnostic failure'); });
    const w = new WakeWorker(m.wakeOutbox, log); workers.push(w);
    vi.spyOn(m.wakeOutbox, 'deliver').mockImplementation(async () => { db.exec('DROP TABLE wake_outbox'); });
    try {
      expect(() => w.start()).not.toThrow();
      await vi.advanceTimersByTimeAsync(1);
      expect(log).toHaveBeenCalledTimes(1);
      await expect(w.stop()).resolves.toBeUndefined();
      // The same real SQLITE_ERROR must also be contained on a fresh start.
      expect(() => w.start()).not.toThrow();
      await vi.advanceTimersByTimeAsync(999);
      expect(log).toHaveBeenCalledTimes(1);
      await expect(w.stop()).resolves.toBeUndefined();
    } finally {
      await w.stop(); vi.useRealTimers();
      (m.wakeOutbox.deliver as any).mockRestore();
    }
  });
  it('backs off real SQLite claim contention, limits diagnostics, and recovers without dropping mail', async () => {
    const m = manager(); await send(m);
    const db = m.getDb(); db.pragma('busy_timeout=0');
    const path = (db.pragma('database_list') as any[]).find(r => r.name === 'main').file;
    const lock = new Database(path); lock.exec('BEGIN IMMEDIATE');
    const claim = vi.spyOn(m.wakeOutbox, 'claim'); const log = vi.fn();
    const w = new WakeWorker(m.wakeOutbox, log); workers.push(w);
    vi.useFakeTimers();
    try {
      w.start(); await vi.advanceTimersByTimeAsync(0);
      expect(claim).toHaveBeenCalledTimes(1);
      // Fresh mail notifications must not bypass the worker error backoff.
      m.wakeOutbox.signal(); await vi.advanceTimersByTimeAsync(999);
      expect(claim).toHaveBeenCalledTimes(1);
      // The retry timer first re-reads eligibility, then arms the due dispatch on the next timer turn.
      await vi.advanceTimersByTimeAsync(2); expect(claim).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2001); expect(claim).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(4001); expect(claim).toHaveBeenCalledTimes(4);
      expect(log).toHaveBeenCalledTimes(1);
      lock.exec('ROLLBACK');
      await w.stop(); vi.useRealTimers();
      w.start(); // Existing backoff is respected; explicitly run a recovery attempt without a timer wait.
      await w.runOnce(Date.now() + 10);
      expect(rows(m)[0].status).toBe('delivered');
      expect(m.getDb().prepare('SELECT count(*) AS c FROM ai_messages').get()).toEqual({ c: 1 });
    } finally {
      await w.stop(); vi.useRealTimers();
      if (lock.inTransaction) lock.exec('ROLLBACK'); lock.close(); claim.mockRestore();
    }
  });
  it('caps repeated real scheduling-query failures at 60 seconds and resets backoff after recovery', async () => {
    const m = manager(); await send(m); const db = m.getDb();
    const due = vi.spyOn(m.wakeOutbox, 'nextDue'); const log = vi.fn();
    const deliver = vi.spyOn(m.wakeOutbox, 'deliver').mockImplementation(async row => {
      db.prepare("UPDATE wake_outbox SET status='delivered',lease_until=NULL WHERE message_id=?").run(row.message_id);
    });
    const w = new WakeWorker(m.wakeOutbox, log); workers.push(w);
    vi.useFakeTimers();
    try {
      db.exec('ALTER TABLE wake_outbox RENAME TO unavailable_wake_outbox');
      w.start(); expect(due).toHaveBeenCalledTimes(1);
      for (const [i, delay] of [1000, 2000, 4000, 8000, 16000, 32000, 60000].entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1); expect(due).toHaveBeenCalledTimes(i + 1);
        await vi.advanceTimersByTimeAsync(1); expect(due).toHaveBeenCalledTimes(i + 2);
      }
      expect(log).toHaveBeenCalledTimes(3); // At most once per minute in one continuous incident.
      db.exec('ALTER TABLE unavailable_wake_outbox RENAME TO wake_outbox');
      await vi.advanceTimersByTimeAsync(60001);
      expect(deliver).toHaveBeenCalledTimes(1); expect(rows(m)[0].status).toBe('delivered');
      db.exec('ALTER TABLE wake_outbox RENAME TO unavailable_wake_outbox');
      m.wakeOutbox.signal(); const calls = due.mock.calls.length;
      await vi.advanceTimersByTimeAsync(999); expect(due).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1); expect(due).toHaveBeenCalledTimes(calls + 1);
    } finally {
      await w.stop(); vi.useRealTimers();
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='unavailable_wake_outbox'").get()) {
        db.exec('ALTER TABLE unavailable_wake_outbox RENAME TO wake_outbox');
      }
      due.mockRestore(); deliver.mockRestore();
    }
  });
  it('authenticates exact raw bytes, checks timestamp/key/schema, and rejects extra fields', async () => {
    const m = manager(); await send(m); const raw = Buffer.from(rows(m)[0].payload); const key = JSON.parse(raw.toString()).idempotencyKey;
    expect(() => verifyTestWake(raw, signWakeBody(raw, SECRET), key, SECRET)).not.toThrow();
    expect(() => verifyTestWake(Buffer.concat([raw, Buffer.from(' ')]), signWakeBody(raw, SECRET), key, SECRET)).toThrow('signature');
    expect(() => verifyTestWake(raw, signWakeBody(raw, SECRET), 'wrong', SECRET)).toThrow('key');
    expect(() => verifyTestWake(raw, signWakeBody(raw, SECRET), key, SECRET, Date.now() + WAKE_TTL_MS + 1)).toThrow('expired');
    const extra = Buffer.from(JSON.stringify({ ...JSON.parse(raw.toString()), preview: CONTENT }));
    expect(() => verifyTestWake(extra, signWakeBody(extra, SECRET), key, SECRET)).toThrow('pointer');
  });
  it('rejects incomplete live config, other recipients or non-loopback test endpoints', () => {
    expect(wakeConfigFromEnvironment({})).toEqual({ mode: 'off' });
    expect(() => wakeConfigFromEnvironment({ HYTHE_WAKE_MODE: 'live' })).toThrow();
    for (const bad of ['https://example.com/hook', 'http://localhost:123/hook', 'http://user:pass@127.0.0.1:123/hook', 'http://127.0.0.1:123/hook?secret=x']) {
      expect(() => validateWakeConfig({ ...config(), endpoint: bad } as WakeConfig)).toThrow();
    }
    expect(() => validateWakeConfig({ ...config(), recipients: ['other-agent'] } as WakeConfig)).toThrow();
    expect(() => validateWakeConfig({ ...config(), targets: ['platform'] } as WakeConfig)).not.toThrow();
    expect(() => validateWakeConfig({ ...config(), targets: ['other-bot'] } as WakeConfig)).toThrow();
  });
});

describe('real MCP and REST message paths, with only local disposable fixtures', () => {
  it.each([
    { target: 'txgrok', sender: 'test-sender', state: 'enforced' },
    { target: 'platform', sender: 'claude-desktop-ws01', state: 'staged' },
  ] as const)('queues proven $sender → $target in observe mode, never asserted or broadcast mail', async ({ target, sender, state }) => {
    const names = ['API_KEY', 'HYTHE_WAKE_MODE', 'HYTHE_WAKE_TEST_ENDPOINT', 'HYTHE_WAKE_TEST_SECRET',
      'HYTHE_WAKE_TEST_SENDERS', 'HYTHE_WAKE_TEST_TARGETS', 'HYTHE_WAKE_TEST_TENANT', 'HYTHE_AGENT_AUTH_MODE'];
    const before = Object.fromEntries(names.map(k => [k, process.env[k]]));
    Object.assign(process.env, {
      API_KEY: 'wake-disposable-api-' + 'a'.repeat(32), HYTHE_AGENT_AUTH_MODE: 'observe',
      HYTHE_WAKE_MODE: 'test', HYTHE_WAKE_TEST_ENDPOINT: endpoint, HYTHE_WAKE_TEST_SECRET: SECRET,
      HYTHE_WAKE_TEST_SENDERS: sender, HYTHE_WAKE_TEST_TARGETS: target, HYTHE_WAKE_TEST_TENANT: 'default',
    });
    const s = new NeuralMCPServer(0, join(directory, `api-${target}.db`));
    const http = createServer(s.getExpressApp());
    try {
      await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
      const app = supertest(`http://127.0.0.1:${(http.address() as any).port}`);
      const m = s.getMemoryManager();
      m.getDb().prepare(`INSERT INTO agent_registrations(agent_id,tenant_id,name,endpoint,status)
        VALUES ('grok','default','Shared Grok identity',?,'active')`).run(endpoint);
      const credentials = (s as any).agentCredentialStore;
      credentials.ensurePrincipal({ tenantId: 'default', agentId: sender, enforcementState: state, createdBy: 'test' });
      const issued = credentials.issueCredential({ tenantId: 'default', agentId: sender,
        scopes: ['agent:self', 'message:send', 'message:read'], createdBy: 'test' });
      const whoami = await app.get('/agent/whoami').set('X-API-Key', process.env.API_KEY!)
        .set('X-Hythe-Agent-Key', issued.token).expect(200);
      expect(whoami.body).toMatchObject({ agentId: sender, enforcementState: state, authMode: 'observe' });
      expect(m.getDb().prepare('SELECT agent_id,auth_mode FROM agent_credential_attestations WHERE credential_id=?')
        .get(issued.credential.credentialId)).toEqual({ agent_id: sender, auth_mode: 'observe' });
      const call = async (args: any, ctx = context(sender)): Promise<any> => {
        const r = await (s as any)._handleToolCall('send_ai_message', args, ctx);
        expect(r.isError).not.toBe(true); return JSON.parse(r.content[0].text);
      };
      const result = await call({ to: 'grok', from: sender, content: CONTENT, wakeTarget: target, messageType: 'task' });
      expect(rows(m)).toHaveLength(1);
      expect(rows(m)[0].message_id).toBe(result.messageIds[0].messageId);
      await call({ to: 'grok', from: sender, content: CONTENT, wakeTarget: target }, { ...DEFAULT_REQUEST_CONTEXT });
      await call({ to: 'grok', from: sender, content: CONTENT });
      await call({ from: sender, broadcast: true, content: CONTENT, wakeTarget: target });
      expect(rows(m)).toHaveLength(1);
      const rest = await app.post('/ai-message').set('X-API-Key', process.env.API_KEY!)
        .set('X-Hythe-Agent-Key', issued.token).send({ to: 'grok', content: CONTENT, wakeTarget: target, messageType: 'query' }).expect(200);
      expect(rows(m)).toHaveLength(2); expect(rows(m).some(r => r.message_id === rest.body.messageId)).toBe(true);
      await app.post('/ai-message').set('X-API-Key', process.env.API_KEY!)
        .send({ to: 'grok', from: sender, content: CONTENT, wakeTarget: target }).expect(200);
      await app.post('/ai-message').set('X-API-Key', process.env.API_KEY!)
        .set('X-Hythe-Agent-Key', issued.token).send({ to: 'grok', broadcast: true, content: CONTENT, wakeTarget: target }).expect(200);
      expect(rows(m)).toHaveLength(2);
      const w = worker(m); await w.runOnce(Date.now() + 10); await w.runOnce(Date.now() + 10);
      expect(seen).toHaveLength(2);
      expect(bodies.every(raw => JSON.parse(raw.toString()).wakeTarget === target)).toBe(true);
      expect(bodies.every(raw => !raw.toString().includes(CONTENT) && !raw.toString().includes(SECRET))).toBe(true);
    } finally {
      await new Promise<void>(resolve => http.close(() => resolve()));
      await s.close();
      for (const k of names) { if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k]; }
    }
  });
});
