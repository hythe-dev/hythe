import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import supertest from 'supertest';
import { MemoryManager } from '../src/unified-server/memory/index.js';
import { NeuralMCPServer } from '../src/unified-neural-mcp-server.js';
import { DEFAULT_REQUEST_CONTEXT, type RequestContext } from '../src/middleware/auth/types.js';
import { WakeOutbox, WakeWorker, liveEndpoint, signWakeBody, validateWakeConfig,
  validateWakePointer, verifyTestWake, wakeConfigFromEnvironment, WAKE_TTL_MS,
  type WakeConfig, type WakePointer } from '../src/wake-outbox.js';

const { dnsLookup, aliasPort } = vi.hoisted(() => ({ dnsLookup: vi.fn(), aliasPort: { value: 0 } }));
vi.mock('node:dns', () => ({ lookup: dnsLookup }));
vi.mock('node:http', async importOriginal => {
  const real = await importOriginal<typeof import('node:http')>();
  return { ...real, request: (url: URL, options: any, callback: any) => {
    // Isolate the fixed Docker port in this test's random loopback listener. Keep
    // the hostname and real custom lookup/HTTP/receipt path; no real alias lookup.
    if (url.hostname === 'hythe-wake-n8n') { url = new URL(url); url.port = String(aliasPort.value); }
    return real.request(url, options, callback);
  } };
});
const REQUEST_SECRET = 'synthetic-live-request-fixture-not-a-real-key';
const RECEIPT_SECRET = 'synthetic-live-receipt-fixture-distinct-key';
const SENDER = 'claude-desktop-ws01';
const CONTENT = 'PRIVATE_LIVE_FIXTURE_MAIL_NOT_IN_POINTER';
type LiveConfig = Extract<WakeConfig, { mode: 'live' }>;
const directory = mkdtempSync(join(tmpdir(), 'hythe-wake-live-'));
let endpoint: string;
let receiver: Server;
let bodies: Buffer[] = [];
let actions: Array<{ code?: number; retryAfter?: string; body?: (p: WakePointer) => string;
  signature?: 'missing' | 'bad' | 'request-key' | 'reencoded'; type?: string; hold?: boolean; drop?: boolean }> = [];
const effects = new Set<string>();
const managers: MemoryManager[] = [];
const workers: WakeWorker[] = [];
const advancedBefore = process.env.ENABLE_ADVANCED_MEMORY;
let databaseNumber = 0;
const config = (): LiveConfig => ({ mode: 'live', endpoint, secret: REQUEST_SECRET, receiptSecret: RECEIPT_SECRET,
  tenantId: 'default', recipients: ['grok'], targets: ['platform'], senders: [SENDER] });
const context = (): RequestContext => ({ ...DEFAULT_REQUEST_CONTEXT, agentCredentialPresented: true,
  agentPrincipal: { agentId: SENDER, credentialId: 'synthetic-fixture', scopes: ['message:send'], enforcementState: 'staged' } });
function manager(overrides: Partial<LiveConfig> = {}): MemoryManager {
  const configured = { ...config(), ...overrides };
  const m = new MemoryManager(join(directory, `mail-${databaseNumber++}.db`), configured); managers.push(m);
  m.getDb().prepare(`INSERT INTO agent_registrations(agent_id,tenant_id,name,endpoint,status)
    VALUES ('grok','default','Fake Platform registration',?,'active')`).run(configured.endpoint);
  return m;
}
function send(m: MemoryManager, ctx = context(), target = 'platform'): Promise<string> {
  return m.storeMessage(SENDER, 'grok', CONTENT, 'task', 'high', undefined, 'default', ctx, [], target);
}
function row(m: MemoryManager): any { return m.getDb().prepare('SELECT * FROM wake_outbox').get(); }
function worker(m: MemoryManager, outbox = m.wakeOutbox): WakeWorker {
  const w = new WakeWorker(outbox); workers.push(w); return w;
}
beforeAll(async () => {
  process.env.ENABLE_ADVANCED_MEMORY = 'false';
  receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      try {
        // Synthetic receiver checks exact raw request authentication before JSON parsing.
        if (raw.length > 2048 || req.headers['x-hub-signature-256'] !== signWakeBody(raw, REQUEST_SECRET)) throw Error();
        const p = validateWakePointer(JSON.parse(raw.toString()));
        if (p.mode !== 'live' || p.idempotencyKey !== req.headers['idempotency-key']) throw Error();
        bodies.push(raw);
        const action = actions.shift() ?? {};
        if (action.drop) { req.socket.destroy(); return; }
        const code = action.code ?? 200;
        if (code !== 200) {
          res.writeHead(code, { ...(action.retryAfter === undefined ? {} : { 'Retry-After': action.retryAfter }),
            ...(code === 302 ? { Location: endpoint } : {}) }).end('UNTRUSTED_FAKE_RESPONSE'); return;
        }
        const duplicate = effects.has(p.messageId); effects.add(p.messageId);
        const body = action.body?.(p) ?? JSON.stringify({ status: duplicate ? 'duplicate' : 'delivered',
          delivered: true, idempotencyKey: p.idempotencyKey });
        const signature = action.signature === 'bad' ? 'sha256=' + '0'.repeat(64)
          : signWakeBody(Buffer.from(action.signature === 'reencoded' ? JSON.stringify(JSON.parse(body)) : body),
            action.signature === 'request-key' ? REQUEST_SECRET : RECEIPT_SECRET);
        res.writeHead(200, { 'Content-Type': action.type ?? 'application/json',
          ...(action.signature === 'missing' ? {} : { 'X-Hythe-Wake-Receipt-Signature': signature }) });
        if (action.hold) res.write(body.slice(0, 5)); else res.end(body);
      } catch { res.writeHead(401).end(); }
    });
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  aliasPort.value = (receiver.address() as any).port;
  endpoint = `http://127.0.0.1:${aliasPort.value}/fake-platform-wake`;
});
beforeEach(() => { dnsLookup.mockReset(); });
afterEach(async () => {
  for (const w of workers.splice(0)) await w.stop();
  for (const m of managers.splice(0)) await m.close();
  bodies = []; actions = []; effects.clear();
});
afterAll(async () => {
  await new Promise<void>(resolve => receiver.close(() => resolve()));
  rmSync(directory, { recursive: true, force: true });
  if (advancedBefore === undefined) delete process.env.ENABLE_ADVANCED_MEMORY; else process.env.ENABLE_ADVANCED_MEMORY = advancedBefore;
});

describe('default-off Platform live draft with synthetic local receivers only', () => {
  it('requires separate live configuration, exact pilot allowlists and distinct keys', () => {
    expect(wakeConfigFromEnvironment({})).toEqual({ mode: 'off' });
    const env = { HYTHE_WAKE_MODE: 'live', HYTHE_WAKE_LIVE_ENDPOINT: endpoint, HYTHE_WAKE_LIVE_SECRET: REQUEST_SECRET,
      HYTHE_WAKE_LIVE_RECEIPT_SECRET: RECEIPT_SECRET, HYTHE_WAKE_LIVE_SENDERS: SENDER, HYTHE_WAKE_LIVE_TARGETS: 'platform' };
    expect(wakeConfigFromEnvironment(env)).toEqual(config());
    for (const name of ['HYTHE_WAKE_LIVE_ENDPOINT', 'HYTHE_WAKE_LIVE_SECRET', 'HYTHE_WAKE_LIVE_RECEIPT_SECRET',
      'HYTHE_WAKE_LIVE_SENDERS', 'HYTHE_WAKE_LIVE_TARGETS']) {
      expect(() => wakeConfigFromEnvironment({ ...env, [name]: undefined })).toThrow();
    }
    expect(() => wakeConfigFromEnvironment({ HYTHE_WAKE_MODE: 'live', HYTHE_WAKE_TEST_ENDPOINT: endpoint,
      HYTHE_WAKE_TEST_SECRET: REQUEST_SECRET, HYTHE_WAKE_TEST_SENDERS: SENDER, HYTHE_WAKE_TEST_TARGETS: 'platform' })).toThrow();
    for (const change of [{ receiptSecret: REQUEST_SECRET }, { receiptSecret: 'short' }, { secret: 'short' },
      { targets: ['txgrok'] }, { targets: ['platform', 'txgrok'] }, { senders: ['grok'] },
      { senders: [SENDER, 'codex-hythe'] }, { recipients: ['other'] }]) {
      expect(() => validateWakeConfig({ ...config(), ...change })).toThrow();
    }
    expect(() => liveEndpoint('http://hythe-wake-n8n:5678/webhook/hythe-wake-platform')).not.toThrow();
    for (const url of ['http://example.com:5678/webhook/hythe-wake-platform', 'http://10.0.0.1:5678/hook',
      'http://hythe-wake-n8n:5678/other', 'http://hythe-wake-n8n:5679/webhook/hythe-wake-platform',
      'https://hythe-wake-n8n:5678/webhook/hythe-wake-platform', 'http://localhost:123/hook',
      endpoint + '?key=canary', endpoint + '#fragment', endpoint.replace('127.0.0.1', 'user:pass@127.0.0.1')]) {
      expect(() => liveEndpoint(url)).toThrow();
    }
  });

  it('queues only the proven pilot and exact target, with pointer-only bytes signed by the request key', async () => {
    const m = manager();
    await send(m, { ...DEFAULT_REQUEST_CONTEXT }); expect(row(m)).toBeUndefined();
    await send(m, { ...context(), agentPrincipal: { ...context().agentPrincipal!, agentId: 'grok' } }); expect(row(m)).toBeUndefined();
    await send(m, { ...context(), agentPrincipal: { ...context().agentPrincipal!, scopes: [] } }); expect(row(m)).toBeUndefined();
    await send(m, context(), 'txgrok'); expect(row(m)).toBeUndefined();
    const id = await send(m); await worker(m).runOnce(Date.now() + 10);
    expect(row(m)).toMatchObject({ status: 'delivered', attempts: 1 });
    const pointer = JSON.parse(bodies[0].toString());
    expect(pointer).toMatchObject({ mode: 'live', wakeTarget: 'platform', to: 'grok', from: SENDER, messageId: id });
    expect(Object.keys(pointer)).toHaveLength(10);
    for (const value of [CONTENT, REQUEST_SECRET, RECEIPT_SECRET]) expect(row(m).payload).not.toContain(value);
    expect(() => verifyTestWake(bodies[0], signWakeBody(bodies[0], REQUEST_SECRET), pointer.idempotencyKey, REQUEST_SECRET)).toThrow();
  });

  it.each([
    ['unsigned', { signature: 'missing' }], ['wrong signature', { signature: 'bad' }], ['request key', { signature: 'request-key' }],
    ['reencoded instead of raw', { body: (p: WakePointer) => JSON.stringify({ status: 'delivered', idempotencyKey: p.idempotencyKey }, null, 2), signature: 'reencoded' }],
    ['signed wrong key', { body: () => JSON.stringify({ status: 'delivered', idempotencyKey: 'wrong' }) }],
    ['signed pending', { body: (p: WakePointer) => JSON.stringify({ status: 'pending', idempotencyKey: p.idempotencyKey }) }],
    ['signed unproven duplicate', { body: (p: WakePointer) => JSON.stringify({ status: 'duplicate', idempotencyKey: p.idempotencyKey }) }],
    ['signed undelivered duplicate', { body: (p: WakePointer) => JSON.stringify({ status: 'duplicate', delivered: false, idempotencyKey: p.idempotencyKey }) }],
    ['signed malformed JSON', { body: () => '{' }], ['signed oversized', { body: () => 'X'.repeat(2049) }],
    ['wrong media type', { type: 'text/plain' }],
  ] as const)('keeps a 200 %s receipt pending, then accepts a signed delivered duplicate', async (_, action) => {
    const m = manager(); const id = await send(m); const w = worker(m); actions = [action];
    await w.runOnce(Date.now() + 1000);
    expect(row(m)).toMatchObject({ status: 'pending', last_error: 'ack_invalid', delivered_at: null });
    await w.runOnce(row(m).next_attempt_at);
    expect(row(m)).toMatchObject({ status: 'delivered', attempts: 2 }); expect(effects.size).toBe(1); expect(effects.has(id)).toBe(true);
    expect(bodies[0].equals(bodies[1])).toBe(true);
  });

  it('accepts signed exact receipt bytes including whitespace, newlines and unicode', async () => {
    const m = manager(); await send(m);
    actions = [{ body: p => JSON.stringify({ status: 'delivered', idempotencyKey: p.idempotencyKey, note: 'é雪\n"\\' }, null, 2) }];
    await worker(m).runOnce(Date.now() + 10); expect(row(m).status).toBe('delivered');
  });

  it('dispatches committed live fixture mail through the automatic worker and stops cleanly', async () => {
    const m = manager(); const w = worker(m); w.start();
    const id = await send(m);
    await vi.waitFor(() => expect(row(m).status).toBe('delivered'), { timeout: 2000, interval: 10 });
    await w.stop(); expect(effects).toEqual(new Set([id])); expect(bodies).toHaveLength(1);
  });

  it.each([
    { failure: { code: 503 }, reason: 'http_transient', name: '503' },
    { failure: { code: 408 }, reason: 'http_transient', name: '408' },
    { failure: { drop: true }, reason: 'transport', name: 'connection loss' },
    { failure: { signature: 'missing' as const }, reason: 'ack_invalid', name: 'unsigned receipt' },
  ])('retries $name beyond five attempts with the live cap and identical bytes, never early', async ({ failure, reason }) => {
    const m = manager(); await send(m); const w = worker(m); actions = Array.from({ length: 6 }, () => failure);
    let now = Date.now() + 1000;
    for (const delay of [1000, 5000, 30000, 120000, 300000, 300000]) {
      const count = bodies.length; await w.runOnce(now);
      expect(row(m)).toMatchObject({ status: 'pending', attempts: count + 1, last_error: reason });
      expect(row(m).next_attempt_at).toBe(now + delay);
      await w.runOnce(row(m).next_attempt_at - 1); expect(bodies).toHaveLength(count + 1);
      now = row(m).next_attempt_at;
    }
    await w.runOnce(now); expect(row(m)).toMatchObject({ status: 'delivered', attempts: 7 });
    expect(bodies.every(body => body.toString() === row(m).payload)).toBe(true);
  });

  it('bounds persistent failures by original expiry, retains mail, and emits one dead diagnostic', async () => {
    const m = manager(); await send(m); const logs: string[] = [];
    const w = worker(m, new WakeOutbox(m.getDb(), config(), event => logs.push(event)));
    const expires = row(m).expires_at; const payload = row(m).payload;
    expect(expires).toBe(Date.parse(JSON.parse(payload).sentAt) + WAKE_TTL_MS);
    actions = Array.from({ length: 40 }, () => ({ code: 503 }));
    while (row(m).status === 'pending') {
      await w.runOnce(row(m).next_attempt_at);
      expect(row(m).expires_at).toBe(expires); expect(row(m).payload).toBe(payload);
    }
    expect(row(m)).toMatchObject({ status: 'dead', last_error: 'expired_or_exhausted' });
    expect(row(m).attempts).toBeGreaterThan(5); const count = bodies.length;
    await w.runOnce(expires + 1); expect(bodies).toHaveLength(count); expect(logs).toEqual(['wake_dead']);
    expect(m.getDb().prepare('SELECT count(*) AS n FROM ai_messages').get()).toEqual({ n: 1 });
  });

  it('defers more than three live 429s without spending ordinary attempts or changing the key', async () => {
    const m = manager(); await send(m); const w = worker(m);
    actions = Array.from({ length: 5 }, () => ({ code: 429, retryAfter: '1' }));
    let now = Date.now() + 1000;
    for (let count = 1; count <= 5; count++) {
      await w.runOnce(now); expect(row(m)).toMatchObject({ status: 'pending', attempts: 0, rate_limit_deferrals: count });
      expect(row(m).next_attempt_at).toBe(now + 60000); now = row(m).next_attempt_at;
      await w.runOnce(now - 1); expect(bodies).toHaveLength(count);
    }
    await w.runOnce(now); expect(row(m)).toMatchObject({ status: 'delivered', attempts: 1, rate_limit_deferrals: 5 });
    expect(bodies.every(body => body.toString() === row(m).payload)).toBe(true);
  });

  it.each(['delta', 'HTTP-date', 'obsolete RFC850', 'obsolete asctime'] as const)('honors live Retry-After %s without an early HTTP call', async format => {
    const m = manager(); await send(m); const w = worker(m);
    const date = new Date(Date.now() + 300000);
    const utc = date.toUTCString();
    const header = format === 'delta' ? '300' : format === 'HTTP-date' ? utc
      : format === 'obsolete RFC850' ? utc.replace(/^\w+, (\d+) (\w+) \d{2}(\d{2})/, 'Wednesday, $1-$2-$3')
      : `${utc.slice(0, 3)} ${utc.slice(8, 11)} ${utc.slice(5, 7)} ${utc.slice(17, 25)} ${utc.slice(12, 16)}`;
    const before = Date.now(); actions = [{ code: 429, retryAfter: header }];
    await w.runOnce(before);
    const eligible = row(m).next_attempt_at;
    expect(eligible).toBeGreaterThanOrEqual(format === 'delta' ? before + 300000
      : Date.parse(header.endsWith(' GMT') ? header : header + ' GMT'));
    await w.runOnce(eligible - 1); expect(bodies).toHaveLength(1);
    await w.runOnce(eligible); expect(row(m).status).toBe('delivered');
  });

  it.each([undefined, 'bad', '1.5', '-1', '9999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999'])('bounds missing/malformed or enormous Retry-After %s', async header => {
    const m = manager(); await send(m); const w = worker(m); actions = [{ code: 429, retryAfter: header }];
    const now = Date.now() + 1000; await w.runOnce(now);
    if (header?.startsWith('999')) {
      expect(row(m)).toMatchObject({ status: 'dead', last_error: 'rate_limit_retry_after_expiry' });
    } else {
      expect(row(m)).toMatchObject({ status: 'pending', next_attempt_at: now + 60000 });
    }
  });

  it('ends a valid HTTP-date beyond expiry without another dispatch', async () => {
    const m = manager(); await send(m); const w = worker(m);
    actions = [{ code: 429, retryAfter: new Date(row(m).expires_at + 60000).toUTCString() }];
    await w.runOnce(Date.now() + 10); expect(row(m)).toMatchObject({ status: 'dead', last_error: 'rate_limit_retry_after_expiry' });
    await w.runOnce(row(m).expires_at + 1); expect(bodies).toHaveLength(1);
  });

  it('does not follow redirects and times out incomplete signed receipt bodies', async () => {
    const m = manager(); await send(m); const w = worker(m); actions = [{ code: 302 }];
    await w.runOnce(Date.now() + 10); expect(row(m)).toMatchObject({ status: 'dead', last_error: 'http_permanent' });
    expect(bodies).toHaveLength(1);
    const other = manager(); await send(other); actions = [{ hold: true }];
    await worker(other).runOnce(Date.now() + 10); expect(row(other)).toMatchObject({ status: 'pending', last_error: 'transport' });
  });

  it.each([
    [{ address: '8.8.8.8', family: 4 }],
    [{ address: '127.0.0.1', family: 4 }, { address: '203.0.113.1', family: 4 }],
    [{ address: '169.254.169.254', family: 4 }],
  ])('rejects non-private or mixed DNS results before any connection', async (...addresses) => {
    dnsLookup.mockImplementation((_host, _options, callback) => callback(null, addresses));
    const pinned = 'http://hythe-wake-n8n:5678/webhook/hythe-wake-platform';
    const m = manager({ endpoint: pinned }); await send(m);
    await worker(m).runOnce(Date.now() + 10);
    expect(row(m)).toMatchObject({ status: 'pending', last_error: 'transport' });
    expect(dnsLookup).toHaveBeenCalledOnce(); expect(bodies).toHaveLength(0);
  });

  it('uses the private alias resolver and signed receipt on the isolated loopback port mapping', async () => {
    dnsLookup.mockImplementation((_host, _options, callback) => callback(null, [{ address: '127.0.0.1', family: 4 }]));
    const pinned = 'http://hythe-wake-n8n:5678/webhook/hythe-wake-platform';
    const m = manager({ endpoint: pinned }); const id = await send(m);
    await worker(m).runOnce(Date.now() + 10);
    expect(row(m).status).toBe('delivered'); expect(effects).toEqual(new Set([id]));
    expect(dnsLookup).toHaveBeenCalledWith('hythe-wake-n8n', { family: 4, all: true }, expect.any(Function));
  });

  it('never dispatches a retained TEST row through LIVE mode or a LIVE row through TEST', async () => {
    const m = manager(); await send(m); const original = row(m).payload;
    m.getDb().prepare('UPDATE wake_outbox SET payload=?').run(JSON.stringify({ ...JSON.parse(original), mode: 'test' }));
    await worker(m).runOnce(Date.now() + 10); expect(row(m).status).toBe('dead'); expect(bodies).toHaveLength(0);
    const other = manager(); await send(other);
    const test = new WakeOutbox(other.getDb(), { mode: 'test', endpoint, secret: REQUEST_SECRET, tenantId: 'default',
      targets: ['platform'], senders: [SENDER], recipients: ['grok'] });
    await worker(other, test).runOnce(Date.now() + 10); expect(row(other).status).toBe('dead'); expect(bodies).toHaveLength(0);
  });

  it('accepts real pilot proof in observe mode on REST, but leaves legacy mail unable to queue', async () => {
    const env = { API_KEY: 'synthetic-live-base-api-' + 'a'.repeat(32), HYTHE_AGENT_AUTH_MODE: 'observe',
      HYTHE_WAKE_MODE: 'live', HYTHE_WAKE_LIVE_ENDPOINT: endpoint, HYTHE_WAKE_LIVE_SECRET: REQUEST_SECRET,
      HYTHE_WAKE_LIVE_RECEIPT_SECRET: RECEIPT_SECRET, HYTHE_WAKE_LIVE_SENDERS: SENDER, HYTHE_WAKE_LIVE_TARGETS: 'platform' };
    const before = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]])); Object.assign(process.env, env);
    const s = new NeuralMCPServer(0, join(directory, 'api.db')); const http = createServer(s.getExpressApp());
    try {
      await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
      const app = supertest(`http://127.0.0.1:${(http.address() as any).port}`); const m = s.getMemoryManager();
      m.getDb().prepare(`INSERT INTO agent_registrations(agent_id,tenant_id,name,endpoint,status)
        VALUES ('grok','default','Fake only',?,'active')`).run(endpoint);
      const credentials = (s as any).agentCredentialStore;
      credentials.ensurePrincipal({ tenantId: 'default', agentId: SENDER, enforcementState: 'staged', createdBy: 'test' });
      const issued = credentials.issueCredential({ tenantId: 'default', agentId: SENDER,
        scopes: ['agent:self', 'message:send', 'message:read'], createdBy: 'test' });
      await app.post('/ai-message').set('X-API-Key', env.API_KEY).send({ to: 'grok', from: SENDER, content: CONTENT, wakeTarget: 'platform' }).expect(200);
      expect(row(m)).toBeUndefined();
      const whoami = await app.get('/agent/whoami').set('X-API-Key', env.API_KEY).set('X-Hythe-Agent-Key', issued.token).expect(200);
      expect(whoami.body).toMatchObject({ agentId: SENDER, enforcementState: 'staged', authMode: 'observe' });
      await app.post('/ai-message').set('X-API-Key', env.API_KEY).set('X-Hythe-Agent-Key', issued.token)
        .send({ to: 'grok', content: CONTENT, wakeTarget: 'platform' }).expect(200);
      await worker(m).runOnce(Date.now() + 10); expect(row(m).status).toBe('delivered'); expect(bodies).toHaveLength(1);
    } finally {
      await new Promise<void>(resolve => http.close(() => resolve())); await s.close();
      for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
  });
});
