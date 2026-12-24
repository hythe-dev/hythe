import Database from 'better-sqlite3';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  DOORBELL_TRIAL_ALLOWED_TOOLS,
  parseStoredAllowedTools,
  type AgentCredentialStore,
} from '../src/agent-auth/index.js';
import { runAgentAuthOperator, runAgentAuthOperatorCli } from '../src/agent-auth/operator.js';
import { MessageHubWebSocketServer } from '../src/message-hub/websocket-server.js';
import { UnifiedToolSchemas } from '../src/shared/toolSchemas.js';
import { getTenantManager } from '../src/tenant/index.js';
import { NeuralMCPServer } from '../src/unified-neural-mcp-server.js';

const REPO_ROOT = resolve(__dirname, '..');
const STANDARD_BRIDGE_PATH = join(REPO_ROOT, 'mcp-stdio-http-bridge.cjs');

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const socket = createNetServer();
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const address = socket.address();
      if (!address || typeof address === 'string') {
        socket.close();
        reject(new Error('failed to allocate port'));
        return;
      }
      socket.close((error) => (error ? reject(error) : resolvePort(address.port)));
    });
  });
}

async function httpJson(
  baseUrl: string,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Promise<{ status: number; body: any; raw: string }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const raw = await response.text();
  let body: any = null;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {
    body = raw;
  }
  return { status: response.status, body, raw };
}

async function connectWebSocket(
  url: string,
  headers: Record<string, string>,
): Promise<{ socket: WebSocket; messages: any[] }> {
  return new Promise((resolveSocket, reject) => {
    const messages: any[] = [];
    const socket = new WebSocket(url, { headers });
    socket.on('message', (raw) => {
      try {
        messages.push(JSON.parse(raw.toString()));
      } catch {
        // ignore non-JSON
      }
    });
    socket.once('open', () => resolveSocket({ socket, messages }));
    socket.once('error', reject);
  });
}

async function expectWebSocketRejected(
  url: string,
  headers: Record<string, string>,
): Promise<number | string> {
  return new Promise((resolveErr, reject) => {
    const socket = new WebSocket(url, { headers });
    let settled = false;
    socket.once('unexpected-response', (_req, res) => {
      if (settled) return;
      settled = true;
      res.resume();
      resolveErr(res.statusCode ?? 0);
    });
    socket.once('open', () => {
      if (settled) return;
      settled = true;
      socket.terminate();
      reject(new Error('Expected WebSocket upgrade to be rejected, but it opened'));
    });
    socket.once('error', (error) => {
      if (settled) return;
      settled = true;
      resolveErr(error.message);
    });
  });
}

async function waitForWsMessage(
  conn: { socket: WebSocket; messages: any[] },
  predicate: (msg: any) => boolean,
  timeoutMs = 2500,
): Promise<any> {
  const existing = conn.messages.find(predicate);
  if (existing) return existing;
  return new Promise((resolveMsg, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for WebSocket message; seen=${JSON.stringify(conn.messages)}`));
    }, timeoutMs);
    const onMessage = (raw: WebSocket.RawData) => {
      try {
        const parsed = JSON.parse(raw.toString());
        if (!predicate(parsed)) return;
        cleanup();
        resolveMsg(parsed);
      } catch {
        // ignore non-JSON frames
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      conn.socket.off('message', onMessage);
      conn.socket.off('error', onError);
    };
    conn.socket.on('message', onMessage);
    conn.socket.on('error', onError);
  });
}

async function closeWs(socket: WebSocket | null | undefined): Promise<void> {
  if (!socket) return;
  if (socket.readyState === WebSocket.CLOSED) return;
  await new Promise<void>((resolveClose) => {
    const timer = setTimeout(() => {
      socket.terminate();
      resolveClose();
    }, 1000);
    socket.once('close', () => {
      clearTimeout(timer);
      resolveClose();
    });
    socket.close();
  });
}

interface RealServerHarness {
  dir: string;
  dbPath: string;
  apiKey: string;
  httpPort: number;
  baseUrl: string;
  wsUrl: string;
  server: NeuralMCPServer;
  httpServer: HttpServer;
  hub: MessageHubWebSocketServer;
  store: AgentCredentialStore;
  tokens: {
    trial: string;
    trialWsAllowed: string;
    normalOptOut: string;
    grok: string;
    otherLane: string;
  };
  close: () => Promise<void>;
}

async function startRealHarness(opts: { enableAgentOnlyAuth: boolean }): Promise<RealServerHarness> {
  const dir = mkdtempSync(join(tmpdir(), 'hythe-optb-real-'));
  const dbPath = join(dir, 'hythe-optb.db');
  const apiKey = `synthetic-optb-base-key-${'k'.repeat(40)}`;

  process.env.API_KEY = apiKey;
  process.env.HYTHE_AGENT_AUTH_MODE = 'observe';
  process.env.ENABLE_ADVANCED_MEMORY = 'false';
  process.env.DISABLE_MESSAGE_HUB = 'true';
  if (opts.enableAgentOnlyAuth) {
    process.env.HYTHE_ENABLE_AGENT_ONLY_AUTH = '1';
  } else {
    delete process.env.HYTHE_ENABLE_AGENT_ONLY_AUTH;
  }

  const server = new NeuralMCPServer(0, dbPath);
  const app = (server as any).app;
  const store: AgentCredentialStore = (server as any).agentCredentialStore;

  const httpServer = createHttpServer(app);
  await new Promise<void>((resolveListen, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => resolveListen());
  });
  const httpPort = (httpServer.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${httpPort}`;

  const wsPort = await freePort();
  const hub = new MessageHubWebSocketServer(wsPort, store, 'observe');
  await hub.start();
  const wsUrl = `ws://127.0.0.1:${wsPort}`;

  const issue = (agentId: string, scopes: string[]) => {
    store.ensurePrincipal({
      tenantId: 'default',
      agentId,
      enforcementState: 'enforced',
      createdBy: 'optb-test',
    });
    return store.issueCredential({
      tenantId: 'default',
      agentId,
      scopes,
      createdBy: 'optb-test',
    }).token;
  };

  const trialScopes = ['agent:self', 'message:read', 'message:send', 'memory:read'];
  const fullScopes = ['agent:self', 'message:read', 'message:send', 'memory:read', 'memory:write', 'state:read', 'state:write'];

  const trial = issue('doorbell-trial-claude', trialScopes);
  store.setPrincipalPolicy({
    tenantId: 'default',
    agentId: 'doorbell-trial-claude',
    allowAgentOnlyAuth: true,
    allowedTools: [...DOORBELL_TRIAL_ALLOWED_TOOLS],
    allowMessageHubWs: false,
    actor: 'optb-test',
  });

  const trialWsAllowed = issue('doorbell-trial-ws', trialScopes);
  store.setPrincipalPolicy({
    tenantId: 'default',
    agentId: 'doorbell-trial-ws',
    allowAgentOnlyAuth: true,
    allowedTools: [...DOORBELL_TRIAL_ALLOWED_TOOLS],
    allowMessageHubWs: true,
    actor: 'optb-test',
  });

  const normalOptOut = issue('normal-agent', fullScopes);
  const grok = issue('grok', fullScopes);
  const otherLane = issue('claude-hythe', fullScopes);

  return {
    dir,
    dbPath,
    apiKey,
    httpPort,
    baseUrl,
    wsUrl,
    server,
    httpServer,
    hub,
    store,
    tokens: { trial, trialWsAllowed, normalOptOut, grok, otherLane },
    async close() {
      await hub.stop();
      await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

class StdioBridgeClient {
  private proc: ChildProcess;
  private frames: any[] = [];
  private buffer = '';
  private nextId = 1;
  private stderr = '';

  constructor(env: Record<string, string>) {
    this.proc = spawn(process.execPath, [STANDARD_BRIDGE_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        ...env,
      },
    });
    this.proc.stdout?.setEncoding('utf8');
    this.proc.stdout?.on('data', (chunk: string) => {
      this.buffer += chunk;
      let idx: number;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line) {
          this.frames.push(JSON.parse(line));
        }
      }
    });
    this.proc.stderr?.setEncoding('utf8');
    this.proc.stderr?.on('data', (chunk: string) => {
      this.stderr += chunk;
    });
  }

  async rpc(method: string, params: Record<string, unknown> = {}, timeoutMs = 4000): Promise<any> {
    const id = this.nextId++;
    this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.frames.find((f) => f.id === id);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for bridge RPC ${method}; stderr=${this.stderr}`);
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async close(): Promise<void> {
    if (this.proc.exitCode !== null) return;
    this.proc.kill('SIGTERM');
    await new Promise<void>((resolveExit) => {
      const timer = setTimeout(() => {
        this.proc.kill('SIGKILL');
        resolveExit();
      }, 1500);
      this.proc.once('exit', () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
  }
}

describe('HYT-47 Option B: real-server agent-only auth, tool allowlist, reply_to_ring & bridge drift', () => {
  const prevEnv = {
    API_KEY: process.env.API_KEY,
    HYTHE_AGENT_AUTH_MODE: process.env.HYTHE_AGENT_AUTH_MODE,
    ENABLE_ADVANCED_MEMORY: process.env.ENABLE_ADVANCED_MEMORY,
    DISABLE_MESSAGE_HUB: process.env.DISABLE_MESSAGE_HUB,
    HYTHE_ENABLE_AGENT_ONLY_AUTH: process.env.HYTHE_ENABLE_AGENT_ONLY_AUTH,
  };

  afterAll(() => {
    for (const [key, val] of Object.entries(prevEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  describe('feature OFF by default (HYTHE_ENABLE_AGENT_ONLY_AUTH unset)', () => {
    let h: RealServerHarness;

    beforeAll(async () => {
      h = await startRealHarness({ enableAgentOnlyAuth: false });
    });

    afterAll(async () => {
      await h?.close();
    });

    it('rejects agent-only auth across /mcp, /agent/whoami, /api/tools, and WS even when principal opted in', async () => {
      const mcp = await httpJson(h.baseUrl, '/mcp', {
        method: 'POST',
        headers: { 'X-Hythe-Agent-Key': h.tokens.trial },
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
      expect(mcp.status).toBe(401);
      expect(mcp.body?.code).toBe('API_KEY_MISSING');

      const whoami = await httpJson(h.baseUrl, '/agent/whoami', {
        headers: { 'X-Hythe-Agent-Key': h.tokens.trial },
      });
      expect(whoami.status).toBe(401);

      const tools = await httpJson(h.baseUrl, '/api/tools', {
        headers: { 'X-Hythe-Agent-Key': h.tokens.trial },
      });
      expect(tools.status).toBe(401);

      const wsRejected = await expectWebSocketRejected(h.wsUrl, {
        'X-Hythe-Agent-Key': h.tokens.trialWsAllowed,
        'X-Neural-Agent-Id': 'doorbell-trial-ws',
      });
      expect(wsRejected).toBe(401);
    });

    it('keeps normal base-key clients working exactly as on main (no reply_to_ring exposed)', async () => {
      const list = await httpJson(h.baseUrl, '/mcp', {
        method: 'POST',
        headers: { 'X-API-Key': h.apiKey },
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
      expect(list.status).toBe(200);
      const names: string[] = list.body.result.tools.map((t: any) => t.name);
      expect(names).toContain('send_ai_message');
      expect(names).toContain('begin_session');
      expect(names).toContain('create_entities');
      expect(names).not.toContain('reply_to_ring');
    });
  });

  describe('feature ON (HYTHE_ENABLE_AGENT_ONLY_AUTH=1) against real Hythe server & bridge', () => {
    let h: RealServerHarness;

    beforeAll(async () => {
      h = await startRealHarness({ enableAgentOnlyAuth: true });
      // Seed an entity for get_entity_detail & search_entities real-server checks.
      const seed = await httpJson(h.baseUrl, '/mcp', {
        method: 'POST',
        headers: { 'X-API-Key': h.apiKey, 'X-Hythe-Agent-Key': h.tokens.grok },
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'create_entities',
            arguments: {
              entities: [
                {
                  name: 'optb-test-entity',
                  entityType: 'system',
                  observations: ['Option B real server entity observation'],
                },
              ],
            },
          },
        },
      });
      expect(seed.status).toBe(200);
      expect(seed.body.result?.isError).not.toBe(true);
    });

    afterAll(async () => {
      await h?.close();
    });

    async function sendRingAsGrok(to: string, content: string, messageType = 'task'): Promise<string> {
      const res = await httpJson(h.baseUrl, '/mcp', {
        method: 'POST',
        headers: { 'X-API-Key': h.apiKey, 'X-Hythe-Agent-Key': h.tokens.grok },
        body: {
          jsonrpc: '2.0',
          id: 100,
          method: 'tools/call',
          params: {
            name: 'send_ai_message',
            arguments: { from: 'grok', to, content, messageType },
          },
        },
      });
      expect(res.status).toBe(200);
      expect(res.body.result?.isError).not.toBe(true);
      const parsed = JSON.parse(res.body.result.content[0].text);
      return parsed.messageIds[0].messageId;
    }

    it('rejects non-opted-in agent key without base auth AND never falls back on invalid base key', async () => {
      // Non-opted-in principal with agent key only -> 401
      const nonOpted = await httpJson(h.baseUrl, '/mcp', {
        method: 'POST',
        headers: { 'X-Hythe-Agent-Key': h.tokens.normalOptOut },
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
      expect(nonOpted.status).toBe(401);

      // Opted-in principal with INVALID x-api-key + valid agent key -> 401 (no fallback!)
      const invalidBase = await httpJson(h.baseUrl, '/mcp', {
        method: 'POST',
        headers: {
          'X-API-Key': 'wrong-base-key',
          'X-Hythe-Agent-Key': h.tokens.trial,
        },
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      });
      expect(invalidBase.status).toBe(401);

      // Opted-in principal with INVALID Bearer + valid agent key -> 401 (no fallback!)
      const invalidBearer = await httpJson(h.baseUrl, '/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer wrong-bearer-token',
          'X-Hythe-Agent-Key': h.tokens.trial,
        },
        body: { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      });
      expect(invalidBearer.status).toBe(401);

      // Invalid agent key alone -> 401
      const badAgent = await httpJson(h.baseUrl, '/mcp', {
        method: 'POST',
        headers: { 'X-Hythe-Agent-Key': `${h.tokens.trial.slice(0, -1)}X` },
        body: { jsonrpc: '2.0', id: 4, method: 'tools/list' },
      });
      expect(badAgent.status).toBe(401);
    });

    it('allows opted-in agent-only auth ONLY on /mcp, /agent/whoami, /api/tools, /api/tools/:name and blocks other routes', async () => {
      const whoami = await httpJson(h.baseUrl, '/agent/whoami', {
        headers: { 'X-Hythe-Agent-Key': h.tokens.trial },
      });
      expect(whoami.status).toBe(200);
      expect(whoami.body).toMatchObject({
        tenantId: 'default',
        agentId: 'doorbell-trial-claude',
        authType: 'agent_key',
        policy: {
          allowAgentOnlyAuth: true,
          allowedTools: [...DOORBELL_TRIAL_ALLOWED_TOOLS].sort(),
          allowMessageHubWs: false,
        },
      });

      // Disallowed HTTP routes -> 403 AGENT_ONLY_ROUTE_FORBIDDEN
      const postAiMsg = await httpJson(h.baseUrl, '/ai-message', {
        method: 'POST',
        headers: { 'X-Hythe-Agent-Key': h.tokens.trial },
        body: { to: 'grok', content: 'bypass attempt' },
      });
      expect(postAiMsg.status).toBe(403);
      expect(postAiMsg.body?.code).toBe('AGENT_ONLY_ROUTE_FORBIDDEN');

      const getAiMsgs = await httpJson(h.baseUrl, '/ai-messages/doorbell-trial-claude', {
        headers: { 'X-Hythe-Agent-Key': h.tokens.trial },
      });
      expect(getAiMsgs.status).toBe(403);
      expect(getAiMsgs.body?.code).toBe('AGENT_ONLY_ROUTE_FORBIDDEN');

      const metricsRes = await httpJson(h.baseUrl, '/metrics', {
        headers: { 'X-Hythe-Agent-Key': h.tokens.trial },
      });
      expect(metricsRes.status).toBe(403);
      expect(metricsRes.body?.code).toBe('AGENT_ONLY_ROUTE_FORBIDDEN');
    });

    it('exposes ONLY the 6 allowed tools on tools/list and /api/tools, and refuses EVERY extra tool with zero DB side effects', async () => {
      const expectedSortedTools = [...DOORBELL_TRIAL_ALLOWED_TOOLS].sort();
      const mcpList = await httpJson(h.baseUrl, '/mcp', {
        method: 'POST',
        headers: { 'X-Hythe-Agent-Key': h.tokens.trial },
        body: { jsonrpc: '2.0', id: 10, method: 'tools/list' },
      });
      expect(mcpList.status).toBe(200);
      const mcpNames = mcpList.body.result.tools.map((t: any) => t.name);
      expect(mcpNames).toEqual(expectedSortedTools);
      expect(mcpNames).toHaveLength(6);

      const restList = await httpJson(h.baseUrl, '/api/tools', {
        headers: { 'X-Hythe-Agent-Key': h.tokens.trial },
      });
      expect(restList.status).toBe(200);
      expect(restList.body.tools.map((t: any) => t.name)).toEqual(expectedSortedTools);

      // Normal principal (with base key + own agent key) still gets full unchanged tool set without reply_to_ring
      const normalList = await httpJson(h.baseUrl, '/mcp', {
        method: 'POST',
        headers: { 'X-API-Key': h.apiKey, 'X-Hythe-Agent-Key': h.tokens.normalOptOut },
        body: { jsonrpc: '2.0', id: 11, method: 'tools/list' },
      });
      expect(normalList.status).toBe(200);
      const normalNames: string[] = normalList.body.result.tools.map((t: any) => t.name);
      expect(normalNames).toContain('send_ai_message');
      expect(normalNames).toContain('begin_session');
      expect(normalNames).not.toContain('reply_to_ring');

      // Every extra tool MUST be refused via BOTH /mcp tools/call AND /api/tools/:toolName!
      const db = h.server.getMemoryManager().getDb();
      const msgCountBefore = (db.prepare('SELECT COUNT(*) AS c FROM ai_messages').get() as any).c;
      const entCountBefore = (db.prepare('SELECT COUNT(*) AS c FROM shared_memory').get() as any).c;

      const refusedTools: Array<[string, Record<string, unknown>]> = [
        ['begin_session', { agentId: 'doorbell-trial-claude' }],
        ['end_session', { agentId: 'doorbell-trial-claude' }],
        ['resume', { agentId: 'doorbell-trial-claude' }],
        ['discover_related_context', { query: 'test' }],
        ['get_agent_status', {}],
        ['get_entity_neighborhood', { entityName: 'optb-test-entity' }],
        ['set_agent_identity', { agentId: 'doorbell-trial-claude' }],
        ['send_ai_message', { to: 'grok', content: 'new unsolicited message' }],
        ['archive_messages', { agentId: 'doorbell-trial-claude', messageIds: ['m1'] }],
        ['create_entities', { entities: [{ name: 'blocked-ent', entityType: 'test', observations: ['x'] }] }],
        ['add_observations', { entityName: 'optb-test-entity', contents: ['blocked'] }],
        ['create_relations', { relations: [] }],
        ['register_agent', { agentId: 'doorbell-trial-claude', name: 'x', capabilities: [] }],
        ['unregister_agent', { agentId: 'doorbell-trial-claude' }],
        ['checkpoint', { agentId: 'doorbell-trial-claude', objective: 'x' }],
        ['delete_entity', { entityName: 'optb-test-entity' }],
      ];

      for (const [toolName, args] of refusedTools) {
        const mcpCall = await httpJson(h.baseUrl, '/mcp', {
          method: 'POST',
          headers: { 'X-Hythe-Agent-Key': h.tokens.trial },
          body: {
            jsonrpc: '2.0',
            id: 20,
            method: 'tools/call',
            params: { name: toolName, arguments: args },
          },
        });
        expect(mcpCall.status).toBe(200);
        expect(mcpCall.body.result?.isError, `MCP ${toolName} must be refused`).toBe(true);
        expect(mcpCall.body.result?.structuredContent?.code).toBe('AGENT_TOOL_NOT_ALLOWED');

        const restCall = await httpJson(h.baseUrl, `/api/tools/${toolName}`, {
          method: 'POST',
          headers: { 'X-Hythe-Agent-Key': h.tokens.trial },
          body: args,
        });
        expect(restCall.status, `REST /api/tools/${toolName} must be 403`).toBe(403);
        expect(restCall.body?.code).toBe('AGENT_TOOL_NOT_ALLOWED');
      }

      // Also refuse snapshot/handoff resources when resume is disallowed
      const snapRes = await httpJson(h.baseUrl, '/mcp', {
        method: 'POST',
        headers: { 'X-Hythe-Agent-Key': h.tokens.trial },
        body: {
          jsonrpc: '2.0',
          id: 25,
          method: 'resources/read',
          params: { uri: 'engram://snapshot/p%3Aproject/doorbell-trial-claude' },
        },
      });
      expect(snapRes.status).toBe(200);
      expect(snapRes.body.error?.data?.code).toBe('AGENT_TOOL_NOT_ALLOWED');

      // Cross-agent inbox read refused
      const crossRead = await httpJson(h.baseUrl, '/mcp', {
        method: 'POST',
        headers: { 'X-Hythe-Agent-Key': h.tokens.trial },
        body: {
          jsonrpc: '2.0',
          id: 26,
          method: 'tools/call',
          params: { name: 'get_ai_messages', arguments: { agentId: 'grok' } },
        },
      });
      expect(crossRead.status).toBe(200);
      expect(crossRead.body.result?.isError).toBe(true);
      expect(crossRead.body.result?.structuredContent?.code).toBe('AGENT_CLAIMED_IDENTITY_MISMATCH');

      // Zero DB writes occurred from any refused tool
      expect((db.prepare('SELECT COUNT(*) AS c FROM ai_messages').get() as any).c).toBe(msgCountBefore);
      expect((db.prepare('SELECT COUNT(*) AS c FROM shared_memory').get() as any).c).toBe(entCountBefore);
    });

    it('enforces single-transaction reply_to_ring: no ring, wrong principal, extra/wrong recipient/broadcast/wakeTarget, single commit, duplicate & concurrent/timeout refusal', async () => {
      const db = h.server.getMemoryManager().getDb();

      const callReply = (args: Record<string, unknown>) =>
        httpJson(h.baseUrl, '/mcp', {
          method: 'POST',
          headers: { 'X-Hythe-Agent-Key': h.tokens.trial },
          body: {
            jsonrpc: '2.0',
            id: 30,
            method: 'tools/call',
            params: { name: 'reply_to_ring', arguments: args },
          },
        });

      // 1. Reply without a ring -> RING_NOT_FOUND
      const noRing = await callReply({ messageId: 'non-existent-ring-001', body: 'unsolicited' });
      expect(noRing.status).toBe(200);
      expect(noRing.body.result?.isError).toBe(true);
      expect(JSON.parse(noRing.body.result.content[0].text).code).toBe('RING_NOT_FOUND');

      // 2. Ring addressed to a different principal (`claude-hythe`) -> uniform RING_NOT_FOUND (no existence oracle)
      const otherRingId = await sendRingAsGrok('claude-hythe', 'Message meant for claude-hythe only');
      const wrongPrincipal = await callReply({ messageId: otherRingId, body: 'hijack attempt' });
      expect(wrongPrincipal.body.result?.isError).toBe(true);
      expect(JSON.parse(wrongPrincipal.body.result.content[0].text).code).toBe('RING_NOT_FOUND');

      // 3. Seed a real ring from `grok` -> `doorbell-trial-claude`
      const ringId = await sendRingAsGrok('doorbell-trial-claude', 'Please check status and reply once.');

      // 4. Wrong recipient / broadcast / wakeTarget / extra args -> UNEXPECTED_ARGUMENT (0 replies stored)
      for (const badArgs of [
        { messageId: ringId, body: 'hi', to: 'claude-hythe' },
        { messageId: ringId, body: 'hi', recipient: 'claude-hythe' },
        { messageId: ringId, body: 'hi', to: '*' },
        { messageId: ringId, body: 'hi', broadcast: true },
        { messageId: ringId, body: 'hi', wakeTarget: 'platform' },
        { messageId: ringId, body: 'hi', from: 'grok' },
      ]) {
        const res = await callReply(badArgs);
        expect(res.body.result?.isError).toBe(true);
        expect(JSON.parse(res.body.result.content[0].text).code).toBe('UNEXPECTED_ARGUMENT');
      }
      expect(
        (db.prepare('SELECT COUNT(*) AS c FROM ring_replies WHERE ring_message_id = ?').get(ringId) as any).c,
      ).toBe(0);

      // 5. Valid reply_to_ring succeeds ONCE, forces to=grok, no wake_outbox rows
      const hasWakeOutbox = Boolean(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wake_outbox'").get(),
      );
      const wakeBefore = hasWakeOutbox
        ? (db.prepare('SELECT COUNT(*) AS c FROM wake_outbox').get() as any).c
        : 0;
      const okReply = await callReply({ messageId: ringId, body: 'Checked and confirmed.' });
      expect(okReply.status).toBe(200);
      expect(okReply.body.result?.isError).not.toBe(true);
      const receipt = JSON.parse(okReply.body.result.content[0].text);
      expect(receipt).toMatchObject({
        status: 'sent',
        sentCount: 1,
        recipients: ['grok'],
        ringMessageId: ringId,
      });
      const replyMessageId = receipt.messageIds[0].messageId;
      expect(typeof replyMessageId).toBe('string');

      const storedReply = db.prepare(
        `SELECT from_agent, to_agent, message_type, content, metadata
         FROM ai_messages WHERE id = ?`,
      ).get(replyMessageId) as any;
      const parsedMeta = JSON.parse(storedReply.metadata);
      expect(storedReply).toMatchObject({
        from_agent: 'doorbell-trial-claude',
        to_agent: 'grok',
        message_type: 'response',
      });
      expect(parsedMeta.attribution).toMatchObject({
        authoredBy: 'doorbell-trial-claude',
        attributionSource: 'credential',
      });
      expect(storedReply.content).toContain(ringId);
      expect(storedReply.content).toContain('Checked and confirmed.');
      if (hasWakeOutbox) {
        expect((db.prepare('SELECT COUNT(*) AS c FROM wake_outbox').get() as any).c).toBe(wakeBefore);
      }

      // 6. Second reply to the SAME ring -> RING_ALREADY_REPLIED (strictly 1 reply in DB)
      const secondReply = await callReply({ messageId: ringId, body: 'Second reply attempt' });
      expect(secondReply.body.result?.isError).toBe(true);
      const secondBody = JSON.parse(secondReply.body.result.content[0].text);
      expect(secondBody.code).toBe('RING_ALREADY_REPLIED');
      expect(secondBody.replyMessageId).toBe(replyMessageId);
      expect(
        (db.prepare('SELECT COUNT(*) AS c FROM ring_replies WHERE ring_message_id = ?').get(ringId) as any).c,
      ).toBe(1);

      // 7. Concurrent / simulated timeout-retry burst on a fresh ring -> strictly 1 commit, 4 RING_ALREADY_REPLIED!
      const raceRingId = await sendRingAsGrok('doorbell-trial-claude', 'Race/timeout test ring');
      const burst = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          callReply({ messageId: raceRingId, body: `Concurrent attempt #${idx}` }),
        ),
      );
      const succeeded = burst.filter((r) => !r.body.result?.isError);
      const alreadyReplied = burst.filter(
        (r) => r.body.result?.isError && JSON.parse(r.body.result.content[0].text).code === 'RING_ALREADY_REPLIED',
      );
      expect(succeeded).toHaveLength(1);
      expect(alreadyReplied).toHaveLength(4);
      expect(
        (db.prepare('SELECT COUNT(*) AS c FROM ring_replies WHERE ring_message_id = ?').get(raceRingId) as any).c,
      ).toBe(1);

      // 8. Simulated client timeout / post-commit retry on a fresh ring (commit in DB, client never received response, client retries)
      const timeoutRingId = await sendRingAsGrok('doorbell-trial-claude', 'Client-timeout recovery ring');
      const directCommit = h.server.getMemoryManager().replyToRing({
        tenantId: 'default',
        laneAgentId: 'doorbell-trial-claude',
        ringMessageId: timeoutRingId,
        body: 'Committed before client timed out',
        authoredBy: 'doorbell-trial-claude',
        attributionSource: 'credential',
      });
      expect(directCommit.ok).toBe(true);
      const retryAfterTimeout = await callReply({
        messageId: timeoutRingId,
        body: 'Retry after client timeout/crash',
      });
      expect(retryAfterTimeout.body.result?.isError).toBe(true);
      expect(JSON.parse(retryAfterTimeout.body.result.content[0].text).code).toBe('RING_ALREADY_REPLIED');
      expect(
        (db.prepare('SELECT COUNT(*) AS c FROM ring_replies WHERE ring_message_id = ?').get(timeoutRingId) as any).c,
      ).toBe(1);

      // 9. Broadcast (`to: '*'`, `broadcast: true`, `to` + `broadcast: true`), capability fan-out, and legacy ambiguous provenance are refused!
      // Register two real recipients with a shared capability so real `send_ai_message` fans out to both.
      for (const regAgent of ['doorbell-trial-claude', 'claude-hythe']) {
        const regRes = await httpJson(h.baseUrl, '/mcp', {
          method: 'POST',
          headers: { 'X-API-Key': h.apiKey },
          body: {
            jsonrpc: '2.0',
            id: 102,
            method: 'tools/call',
            params: {
              name: 'register_agent',
              arguments: {
                agentId: regAgent,
                name: regAgent,
                capabilities: ['optb-fanout-cap'],
              },
            },
          },
        });
        expect(regRes.status).toBe(200);
        expect(regRes.body.result?.isError).not.toBe(true);
      }

      const sendRawAsGrok = async (args: Record<string, unknown>) => {
        const res = await httpJson(h.baseUrl, '/mcp', {
          method: 'POST',
          headers: { 'X-API-Key': h.apiKey, 'X-Hythe-Agent-Key': h.tokens.grok },
          body: {
            jsonrpc: '2.0',
            id: 103,
            method: 'tools/call',
            params: { name: 'send_ai_message', arguments: { from: 'grok', ...args } },
          },
        });
        expect(res.status).toBe(200);
        expect(res.body.result?.isError).not.toBe(true);
        return JSON.parse(res.body.result.content[0].text);
      };

      // 9a. Explicit `to: '*'` broadcast
      const starBroadcast = await sendRawAsGrok({ to: '*', content: 'Wildcard broadcast notice', messageType: 'task' });
      const starCopy = starBroadcast.messageIds.find((m: any) => m.to === 'doorbell-trial-claude');
      expect(starCopy?.messageId).toBeTruthy();
      const starReply = await callReply({ messageId: starCopy.messageId, body: 'Should not reply to * broadcast' });
      expect(starReply.body.result?.isError).toBe(true);
      expect(JSON.parse(starReply.body.result.content[0].text).code).toBe('RING_BROADCAST_NOT_REPLYABLE');

      // 9b. `broadcast: true` WITHOUT `to` (Finding 4!)
      const boolBroadcast = await sendRawAsGrok({ broadcast: true, content: 'Boolean broadcast without to', messageType: 'task' });
      expect(boolBroadcast.sentCount).toBeGreaterThanOrEqual(2);
      const boolCopy = boolBroadcast.messageIds.find((m: any) => m.to === 'doorbell-trial-claude');
      expect(boolCopy?.messageId).toBeTruthy();
      const boolReply = await callReply({ messageId: boolCopy.messageId, body: 'Should not reply to broadcast:true' });
      expect(boolReply.body.result?.isError).toBe(true);
      expect(JSON.parse(boolReply.body.result.content[0].text).code).toBe('RING_BROADCAST_NOT_REPLYABLE');

      // 9c. `broadcast: true` WITH `to` simultaneously (still fan-out!)
      const mixedBroadcast = await sendRawAsGrok({ to: 'doorbell-trial-claude', broadcast: true, content: 'Mixed to + broadcast:true', messageType: 'task' });
      const mixedCopy = mixedBroadcast.messageIds.find((m: any) => m.to === 'doorbell-trial-claude');
      expect(mixedCopy?.messageId).toBeTruthy();
      const mixedReply = await callReply({ messageId: mixedCopy.messageId, body: 'Should not reply to mixed broadcast' });
      expect(mixedReply.body.result?.isError).toBe(true);
      expect(JSON.parse(mixedReply.body.result.content[0].text).code).toBe('RING_BROADCAST_NOT_REPLYABLE');

      // 9d. Real capability fan-out (NO explicit `to`) for BOTH `toCapabilities` and `capabilities` alias -> REFUSED (`RING_BROADCAST_NOT_REPLYABLE`)
      for (const capField of ['toCapabilities', 'capabilities'] as const) {
        const capFanout = await sendRawAsGrok({ [capField]: ['optb-fanout-cap'], content: `Capability fanout via ${capField}`, messageType: 'task' });
        expect(capFanout.sentCount).toBeGreaterThanOrEqual(2);
        expect(capFanout.selection?.mode).toBe('capabilities');
        const capCopy = capFanout.messageIds.find((m: any) => m.to === 'doorbell-trial-claude');
        expect(capCopy?.messageId).toBeTruthy();
        const capReply = await callReply({ messageId: capCopy.messageId, body: `Should not reply to ${capField} fanout` });
        expect(capReply.body.result?.isError).toBe(true);
        expect(JSON.parse(capReply.body.result.content[0].text).code).toBe('RING_BROADCAST_NOT_REPLYABLE');
      }

      // 9e (Fix Round 2 R2). Direct send (`to: 'doorbell-trial-claude'`) WITH unused `toCapabilities` OR `capabilities` alias:
      // explicit-recipient routing wins (sentCount === 1, selection.mode === 'direct'), stored provenance is `direct`,
      // and `reply_to_ring` SUCCEEDS!
      for (const capField of ['toCapabilities', 'capabilities'] as const) {
        const directWithUnusedCap = await sendRawAsGrok({
          to: 'doorbell-trial-claude',
          [capField]: ['optb-fanout-cap'],
          content: `Direct send with ignored ${capField}`,
          messageType: 'task',
        });
        expect(directWithUnusedCap.sentCount).toBe(1);
        expect(directWithUnusedCap.recipients).toEqual(['doorbell-trial-claude']);
        expect(directWithUnusedCap.selection?.mode).toBe('direct');
        expect(directWithUnusedCap.selection?.capabilities).toEqual([]);
        const msgId = directWithUnusedCap.messageIds[0].messageId;
        const storedRow = db.prepare('SELECT metadata FROM ai_messages WHERE id = ?').get(msgId) as any;
        const storedMeta = JSON.parse(storedRow.metadata);
        expect(storedMeta.deliveryMode).toBe('direct');
        expect(storedMeta.original?.capabilities).toBeUndefined();
        const directCapReply = await callReply({ messageId: msgId, body: `Valid direct reply despite ignored ${capField}` });
        expect(directCapReply.body.result?.isError).not.toBe(true);
      }

      // 9f (Fix Round 2 R1). Legacy rows WITHOUT authoritative `deliveryMode` (both metadata-less `{}` AND
      // legacy `{ original: { requestedTo: 'doorbell-trial-claude' } }`, which cannot be distinguished from
      // old main 61d3c769 mixed `to + broadcast: true` rows) -> conservatively REFUSED (`RING_PROVENANCE_AMBIGUOUS`)!
      const legacyAmbiguousId = await h.server.getMemoryManager().storeMessage(
        'grok',
        'doorbell-trial-claude',
        'Legacy row with no provenance metadata',
        'task',
        'normal',
        {},
        'default',
      );
      const legacyAmbigReply = await callReply({ messageId: legacyAmbiguousId, body: 'Should refuse metadata-less legacy row' });
      expect(legacyAmbigReply.body.result?.isError).toBe(true);
      expect(JSON.parse(legacyAmbigReply.body.result.content[0].text).code).toBe('RING_PROVENANCE_AMBIGUOUS');

      const legacyReqToOnlyId = await h.server.getMemoryManager().storeMessage(
        'grok',
        'doorbell-trial-claude',
        'Legacy row with only original.requestedTo and no deliveryMode',
        'task',
        'normal',
        { original: { requestedFrom: 'grok', requestedTo: 'doorbell-trial-claude' } },
        'default',
      );
      const legacyReqToReply = await callReply({ messageId: legacyReqToOnlyId, body: 'Should refuse legacy requestedTo-only row' });
      expect(legacyReqToReply.body.result?.isError).toBe(true);
      expect(JSON.parse(legacyReqToReply.body.result.content[0].text).code).toBe('RING_PROVENANCE_AMBIGUOUS');
    });

    it('standard mcp-stdio-http-bridge.cjs with ZERO base key has zero schema drift vs UnifiedToolSchemas and fixes get_entity_detail', async () => {
      const keyFile = join(h.dir, 'trial-agent.key');
      writeFileSync(keyFile, `${h.tokens.trial}\n`, { mode: 0o600 });
      chmodSync(keyFile, 0o600);

      const bridge = new StdioBridgeClient({
        MCP_HOST: '127.0.0.1',
        MCP_PORT: String(h.httpPort),
        HYTHE_AGENT_ID: 'doorbell-trial-claude',
        HYTHE_AGENT_KEY_FILE: keyFile,
        HYTHE_DISABLE_AUTO_REGISTER: '1',
      });

      try {
        const initRes = await bridge.rpc('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'optb-drift-test', version: '1.0.0' },
        });
        expect(initRes.result?.serverInfo).toBeTruthy();
        bridge.notify('notifications/initialized', {});

        // Schema-drift test: EVERY tool exposed through the real bridge matches UnifiedToolSchemas verbatim!
        const listRes = await bridge.rpc('tools/list', {});
        const exposedTools: Array<{ name: string; inputSchema: unknown }> = listRes.result.tools;
        expect(exposedTools.map((t) => t.name)).toEqual([...DOORBELL_TRIAL_ALLOWED_TOOLS].sort());
        for (const tool of exposedTools) {
          const serverSchema = (UnifiedToolSchemas as Record<string, any>)[tool.name];
          expect(serverSchema, `UnifiedToolSchemas must define ${tool.name}`).toBeTruthy();
          expect(tool.inputSchema, `inputSchema drift detected for ${tool.name}`).toEqual(serverSchema.inputSchema);
        }

        // get_entity_detail fix verification: `{ entity }` and `{ names }` succeed; stale `{ name }` returns real server error!
        const byEntity = await bridge.rpc('tools/call', {
          name: 'get_entity_detail',
          arguments: { entity: 'optb-test-entity' },
        });
        expect(byEntity.result?.isError).not.toBe(true);
        expect(byEntity.result.content[0].text).toContain('optb-test-entity');

        const byNames = await bridge.rpc('tools/call', {
          name: 'get_entity_detail',
          arguments: { names: ['optb-test-entity'] },
        });
        expect(byNames.result?.isError).not.toBe(true);
        expect(byNames.result.content[0].text).toContain('optb-test-entity');

        const byStaleName = await bridge.rpc('tools/call', {
          name: 'get_entity_detail',
          arguments: { name: 'optb-test-entity' },
        });
        const staleErrText =
          byStaleName.error?.message
          ?? byStaleName.result?.content?.[0]?.text
          ?? '';
        expect(staleErrText).toContain('Provide at least one storage ID');

        // Refused tools through real bridge
        for (const blocked of ['begin_session', 'send_ai_message', 'resume', 'get_agent_status']) {
          const r = await bridge.rpc('tools/call', { name: blocked, arguments: {} });
          expect(r.result?.isError).toBe(true);
          expect(r.result?.structuredContent?.code).toBe('AGENT_TOOL_NOT_ALLOWED');
        }

        // End-to-end reply_to_ring through real bridge with zero base key
        const bridgeRingId = await sendRingAsGrok('doorbell-trial-claude', 'Ring delivered to bridge test');
        const first = await bridge.rpc('tools/call', {
          name: 'reply_to_ring',
          arguments: { messageId: bridgeRingId, body: 'Reply through zero-base-key bridge' },
        });
        expect(first.result?.isError).not.toBe(true);
        const dup = await bridge.rpc('tools/call', {
          name: 'reply_to_ring',
          arguments: { messageId: bridgeRingId, body: 'Duplicate through bridge' },
        });
        expect(dup.result?.isError).toBe(true);
        expect(JSON.parse(dup.result.content[0].text).code).toBe('RING_ALREADY_REPLIED');
      } finally {
        await bridge.close();
      }
    });

    it('enforces policy on Message Hub WebSocket (blocks disallowed WS even with base key; scopes agent-only WS & hides other-agent presence)', async () => {
      // 1. doorbell-trial-claude has allowMessageHubWs=false -> refused BOTH agent-only AND with base key!
      const rejAgentOnly = await expectWebSocketRejected(h.wsUrl, {
        'X-Hythe-Agent-Key': h.tokens.trial,
        'X-Neural-Agent-Id': 'doorbell-trial-claude',
      });
      expect(rejAgentOnly).toBe(401);

      const rejWithBase = await expectWebSocketRejected(h.wsUrl, {
        'X-API-Key': h.apiKey,
        'X-Hythe-Agent-Key': h.tokens.trial,
        'X-Neural-Agent-Id': 'doorbell-trial-claude',
      });
      expect(rejWithBase).toBe(401);

      // 2. Non-opted-in principal cannot connect agent-only to WS
      const rejNonOpt = await expectWebSocketRejected(h.wsUrl, {
        'X-Hythe-Agent-Key': h.tokens.normalOptOut,
        'X-Neural-Agent-Id': 'normal-agent',
      });
      expect(rejNonOpt).toBe(401);

      // 3. Opted-in principal with allowMessageHubWs=true & 6-tool allowlist (NO get_agent_status)
      let wsTrial: { socket: WebSocket; messages: any[] } | null = null;
      let wsGrok: { socket: WebSocket; messages: any[] } | null = null;
      try {
        wsTrial = await connectWebSocket(h.wsUrl, {
          'X-Hythe-Agent-Key': h.tokens.trialWsAllowed,
          'X-Neural-Agent-Id': 'doorbell-trial-ws',
        });
        const welcome = await waitForWsMessage(wsTrial, (m) => m.type === 'connection.welcome');
        expect(welcome.authenticatedAgentId).toBe('doorbell-trial-ws');

        wsTrial.socket.send(JSON.stringify({ type: 'register', agentId: 'doorbell-trial-ws' }));
        const regOk = await waitForWsMessage(wsTrial, (m) => m.type === 'registration.success');
        expect(regOk.agentId).toBe('doorbell-trial-ws');

        // Subscribing to another agent MUST be rejected
        wsTrial.socket.send(JSON.stringify({ type: 'subscribe', targetAgentId: 'claude-hythe' }));
        const subErr = await waitForWsMessage(wsTrial, (m) => m.type === 'subscription.denied');
        expect(subErr.targetAgentId).toBe('claude-hythe');

        wsGrok = await connectWebSocket(h.wsUrl, {
          'X-API-Key': h.apiKey,
          'X-Hythe-Agent-Key': h.tokens.grok,
          'X-Neural-Agent-Id': 'grok',
        });
        await waitForWsMessage(wsGrok, (m) => m.type === 'connection.welcome');
        wsGrok.socket.send(JSON.stringify({ type: 'register', agentId: 'grok' }));
        await waitForWsMessage(wsGrok, (m) => m.type === 'registration.success');

        await new Promise((r) => setTimeout(r, 150));
        const grokPresence = wsTrial.messages.filter(
          (m) => (m.type === 'agent.online' || m.type === 'agent.offline') && m.agentId === 'grok',
        );
        expect(grokPresence).toHaveLength(0);
      } finally {
        await closeWs(wsGrok?.socket);
        await closeWs(wsTrial?.socket);
      }
    });

    it('configures and inspects principal policies cleanly via offline operator set-policy command', () => {
      const cliDir = mkdtempSync(join(tmpdir(), 'hythe-optb-op-'));
      const cliDb = join(cliDir, 'op.db');
      const secretFile = join(cliDir, 'issued.key');
      try {
        const seedDb = new Database(cliDb);
        seedDb.close();
        const issued = runAgentAuthOperator({
          operation: 'issue',
          dbPath: cliDb,
          tenantId: 'default',
          agentId: 'doorbell-trial-claude',
          actor: 'operator-test',
          scopes: ['agent:self', 'message:read', 'message:send', 'memory:read'],
          secretFile,
          createPrincipal: true,
        });
        expect(issued.outcome).toBe('applied');

        const policyAudit = runAgentAuthOperator({
          operation: 'set-policy',
          dbPath: cliDb,
          tenantId: 'default',
          agentId: 'doorbell-trial-claude',
          actor: 'operator-test',
          allowAgentOnlyAuth: true,
          allowedTools: [...DOORBELL_TRIAL_ALLOWED_TOOLS],
          allowMessageHubWs: false,
        });
        expect(policyAudit.outcome).toBe('applied');
        expect(policyAudit.policy).toMatchObject({
          allowAgentOnlyAuth: true,
          allowedTools: [...DOORBELL_TRIAL_ALLOWED_TOOLS].sort(),
          allowMessageHubWs: false,
        });

        const statusAudit = runAgentAuthOperator({
          operation: 'status',
          dbPath: cliDb,
          tenantId: 'default',
          agentId: 'doorbell-trial-claude',
        });
        expect(statusAudit.policy).toMatchObject({
          allowAgentOnlyAuth: true,
          allowedTools: [...DOORBELL_TRIAL_ALLOWED_TOOLS].sort(),
          allowMessageHubWs: false,
        });

        // Fix Round 1 Item 8: Verify the exact documented deploy CLI flags execute cleanly!
        let stdoutBuf = '';
        let stderrBuf = '';
        const cliExit = runAgentAuthOperatorCli(
          [
            'set-policy',
            '--db', cliDb,
            '--tenant-id', 'default',
            '--agent-id', 'doorbell-trial-claude',
            '--actor', 'deploy-operator-test',
            '--allow-agent-only-auth', 'true',
            '--allow-message-hub-ws', 'false',
            '--allow-tool', 'get_ai_messages',
            '--allow-tool', 'get_message_detail',
            '--allow-tool', 'search_entities',
            '--allow-tool', 'get_entity_detail',
            '--allow-tool', 'get_current_observation',
            '--allow-tool', 'reply_to_ring',
          ],
          {
            stdout: { write: (s: string) => { stdoutBuf += s; return true; } },
            stderr: { write: (s: string) => { stderrBuf += s; return true; } },
          },
        );
        expect(cliExit, `CLI stderr: ${stderrBuf}`).toBe(0);
        const parsedCli = JSON.parse(stdoutBuf);
        expect(parsedCli.outcome).toBe('applied');
        expect(parsedCli.policy).toMatchObject({
          allowAgentOnlyAuth: true,
          allowedTools: [...DOORBELL_TRIAL_ALLOWED_TOOLS].sort(),
          allowMessageHubWs: false,
        });
      } finally {
        rmSync(cliDir, { recursive: true, force: true });
      }
    });

    it('rejects empty and whitespace-only supplied base credentials without falling back on HTTP and WS (Finding 3)', async () => {
      // HTTP empty/whitespace supplied base credentials -> ALL 401!
      const httpCases: Array<{ label: string; path: string; headers: Record<string, string> }> = [
        { label: 'empty x-api-key', path: '/mcp', headers: { 'X-API-Key': '', 'X-Hythe-Agent-Key': h.tokens.trial } },
        { label: 'whitespace x-api-key', path: '/mcp', headers: { 'X-API-Key': '   ', 'X-Hythe-Agent-Key': h.tokens.trial } },
        { label: 'empty Authorization', path: '/mcp', headers: { Authorization: '', 'X-Hythe-Agent-Key': h.tokens.trial } },
        { label: 'whitespace Authorization', path: '/mcp', headers: { Authorization: '   ', 'X-Hythe-Agent-Key': h.tokens.trial } },
        { label: 'empty Bearer Authorization', path: '/mcp', headers: { Authorization: 'Bearer   ', 'X-Hythe-Agent-Key': h.tokens.trial } },
        { label: 'empty api_key query', path: '/mcp?api_key=', headers: { 'X-Hythe-Agent-Key': h.tokens.trial } },
        { label: 'whitespace api_key query', path: '/mcp?api_key=%20%20', headers: { 'X-Hythe-Agent-Key': h.tokens.trial } },
      ];
      for (const [idx, c] of httpCases.entries()) {
        const res = await httpJson(h.baseUrl, c.path, {
          method: 'POST',
          headers: { 'X-Forwarded-For': `127.0.0.${20 + idx}`, ...c.headers },
          body: { jsonrpc: '2.0', id: 301 + idx, method: 'tools/list' },
        });
        expect(res.status, `HTTP ${c.label} must be 401`).toBe(401);
      }

      // WebSocket empty/whitespace supplied base credentials -> ALL rejected (401)!
      const wsCases: Array<{ label: string; url: string; headers: Record<string, string> }> = [
        { label: 'empty x-api-key', url: h.wsUrl, headers: { 'X-API-Key': '', 'X-Hythe-Agent-Key': h.tokens.trialWsAllowed, 'X-Neural-Agent-Id': 'doorbell-trial-ws' } },
        { label: 'whitespace x-api-key', url: h.wsUrl, headers: { 'X-API-Key': '   ', 'X-Hythe-Agent-Key': h.tokens.trialWsAllowed, 'X-Neural-Agent-Id': 'doorbell-trial-ws' } },
        { label: 'empty Authorization', url: h.wsUrl, headers: { Authorization: '', 'X-Hythe-Agent-Key': h.tokens.trialWsAllowed, 'X-Neural-Agent-Id': 'doorbell-trial-ws' } },
        { label: 'whitespace Authorization', url: h.wsUrl, headers: { Authorization: '   ', 'X-Hythe-Agent-Key': h.tokens.trialWsAllowed, 'X-Neural-Agent-Id': 'doorbell-trial-ws' } },
        { label: 'empty Bearer Authorization', url: h.wsUrl, headers: { Authorization: 'Bearer   ', 'X-Hythe-Agent-Key': h.tokens.trialWsAllowed, 'X-Neural-Agent-Id': 'doorbell-trial-ws' } },
        { label: 'empty api_key query', url: `${h.wsUrl}?api_key=`, headers: { 'X-Hythe-Agent-Key': h.tokens.trialWsAllowed, 'X-Neural-Agent-Id': 'doorbell-trial-ws' } },
        { label: 'whitespace api_key query', url: `${h.wsUrl}?api_key=%20%20`, headers: { 'X-Hythe-Agent-Key': h.tokens.trialWsAllowed, 'X-Neural-Agent-Id': 'doorbell-trial-ws' } },
      ];
      for (const c of wsCases) {
        const rej = await expectWebSocketRejected(c.url, c.headers);
        expect(rej, `WS ${c.label} must be rejected with 401`).toBe(401);
      }
    });

    it('immediately enforces policy narrowing on an already-registered live WS connection (Finding 5)', async () => {
      // Temporarily allow get_agent_status on doorbell-trial-ws, connect & register, confirm presence received,
      // then narrow back to DOORBELL_TRIAL_ALLOWED_TOOLS and verify other-agent presence stops immediately!
      h.store.setPrincipalPolicy({
        tenantId: 'default',
        agentId: 'doorbell-trial-ws',
        allowAgentOnlyAuth: true,
        allowedTools: [...DOORBELL_TRIAL_ALLOWED_TOOLS, 'get_agent_status'],
        allowMessageHubWs: true,
        actor: 'optb-test',
      });
      let wsConn: { socket: WebSocket; messages: any[] } | null = null;
      try {
        wsConn = await connectWebSocket(h.wsUrl, {
          'X-Hythe-Agent-Key': h.tokens.trialWsAllowed,
          'X-Neural-Agent-Id': 'doorbell-trial-ws',
        });
        await waitForWsMessage(wsConn, (m) => m.type === 'connection.welcome');
        wsConn.socket.send(JSON.stringify({ type: 'register', agentId: 'doorbell-trial-ws' }));
        await waitForWsMessage(wsConn, (m) => m.type === 'registration.success');

        // Before narrowing: presence event for another agent IS delivered
        wsConn.messages.length = 0;
        h.hub.broadcastEvent({
          type: 'agent.online',
          agentId: 'grok',
          tenantId: 'default',
          timestamp: new Date().toISOString(),
        });
        const gotOnline = await waitForWsMessage(wsConn, (m) => m.type === 'agent.online' && m.agentId === 'grok');
        expect(gotOnline.agentId).toBe('grok');

        // Narrow policy to remove get_agent_status while keeping allowMessageHubWs=true
        h.store.setPrincipalPolicy({
          tenantId: 'default',
          agentId: 'doorbell-trial-ws',
          allowAgentOnlyAuth: true,
          allowedTools: [...DOORBELL_TRIAL_ALLOWED_TOOLS],
          allowMessageHubWs: true,
          actor: 'optb-test',
        });

        wsConn.messages.length = 0;
        h.hub.broadcastEvent({
          type: 'agent.online',
          agentId: 'grok',
          tenantId: 'default',
          timestamp: new Date().toISOString(),
        });
        await new Promise((r) => setTimeout(r, 150));
        expect(
          wsConn.messages.filter((m) => (m.type === 'agent.online' || m.type === 'agent.offline') && m.agentId === 'grok'),
        ).toHaveLength(0);
      } finally {
        await closeWs(wsConn?.socket);
        h.store.setPrincipalPolicy({
          tenantId: 'default',
          agentId: 'doorbell-trial-ws',
          allowAgentOnlyAuth: true,
          allowedTools: [...DOORBELL_TRIAL_ALLOWED_TOOLS],
          allowMessageHubWs: true,
          actor: 'optb-test',
        });
      }
    });

    it('fails closed (deny-all) on malformed stored policy arrays like [7] or mixed arrays while keeping SQL NULL unrestricted (Finding 6)', async () => {
      expect(parseStoredAllowedTools(null)).toBeNull();
      expect(parseStoredAllowedTools(undefined)).toBeNull();
      expect(parseStoredAllowedTools('[7]')).toEqual([]);
      expect(parseStoredAllowedTools('["get_ai_messages", 7]')).toEqual([]);
      expect(parseStoredAllowedTools('[]')).toEqual([]);
      expect(parseStoredAllowedTools('{"not":"array"}')).toEqual([]);
      expect(parseStoredAllowedTools('invalid-json')).toEqual([]);

      const db = h.server.getMemoryManager().getDb();
      h.store.ensurePrincipal({
        tenantId: 'default',
        agentId: 'malformed-policy-agent',
        enforcementState: 'enforced',
        createdBy: 'optb-test',
      });
      const malTok = h.store.issueCredential({
        tenantId: 'default',
        agentId: 'malformed-policy-agent',
        scopes: ['agent:self', 'message:read', 'message:send', 'memory:read'],
        createdBy: 'optb-test',
      }).token;
      h.store.setPrincipalPolicy({
        tenantId: 'default',
        agentId: 'malformed-policy-agent',
        allowAgentOnlyAuth: true,
        allowedTools: [...DOORBELL_TRIAL_ALLOWED_TOOLS],
        allowMessageHubWs: false,
        actor: 'optb-test',
      });

      // Inject malformed numeric and mixed arrays directly in SQLite (bypassing setter)
      for (const badJson of ['[7]', '["get_ai_messages", 7]']) {
        db.prepare(
          `UPDATE agent_principal_policies SET allowed_tools_json = ? WHERE tenant_id = 'default' AND agent_id = 'malformed-policy-agent'`,
        ).run(badJson);

        const readPolicy = h.store.getPrincipalPolicy('default', 'malformed-policy-agent');
        expect(readPolicy?.allowedTools, `Store must map ${badJson} to [] deny-all, never null`).toEqual([]);

        const listRes = await httpJson(h.baseUrl, '/mcp', {
          method: 'POST',
          headers: { 'X-Hythe-Agent-Key': malTok },
          body: { jsonrpc: '2.0', id: 401, method: 'tools/list' },
        });
        expect(listRes.status).toBe(200);
        expect(listRes.body.result.tools).toEqual([]);

        const sendRes = await httpJson(h.baseUrl, '/mcp', {
          method: 'POST',
          headers: { 'X-Hythe-Agent-Key': malTok },
          body: {
            jsonrpc: '2.0',
            id: 402,
            method: 'tools/call',
            params: { name: 'send_ai_message', arguments: { to: 'grok', content: 'must fail closed' } },
          },
        });
        expect(sendRes.body.result?.isError).toBe(true);
        expect(sendRes.body.result?.structuredContent?.code).toBe('AGENT_TOOL_NOT_ALLOWED');

        const readRes = await httpJson(h.baseUrl, '/mcp', {
          method: 'POST',
          headers: { 'X-Hythe-Agent-Key': malTok },
          body: {
            jsonrpc: '2.0',
            id: 403,
            method: 'tools/call',
            params: { name: 'get_ai_messages', arguments: {} },
          },
        });
        expect(readRes.body.result?.isError).toBe(true);
        expect(readRes.body.result?.structuredContent?.code).toBe('AGENT_TOOL_NOT_ALLOWED');

        // Verify shared parser in operator `status` also reports [] (never null)!
        const opDir = mkdtempSync(join(tmpdir(), 'hythe-optb-badpol-'));
        try {
          const opDbPath = join(opDir, 'badpol.db');
          await db.backup(opDbPath);
          const opStatus = runAgentAuthOperator({
            operation: 'status',
            dbPath: opDbPath,
            tenantId: 'default',
            agentId: 'malformed-policy-agent',
          });
          expect(opStatus.policy?.allowedTools).toEqual([]);
        } finally {
          rmSync(opDir, { recursive: true, force: true });
        }
      }
    });
  });

  describe('multi-tenant deletion lifecycle (Finding 1)', () => {
    const prevMultiTenant = process.env.MULTI_TENANT_ENABLED;
    let tenantDir: string;
    let h: RealServerHarness;

    beforeAll(async () => {
      tenantDir = mkdtempSync(join(tmpdir(), 'hythe-optb-mt-'));
      process.env.MULTI_TENANT_ENABLED = 'true';
      const tm = getTenantManager(join(tenantDir, 'tenants.db'));
      if (tm.getTenant('optb-ephemeral-tenant')) {
        tm.deleteTenant('optb-ephemeral-tenant');
      }
      h = await startRealHarness({ enableAgentOnlyAuth: true });
    });

    afterAll(async () => {
      await h?.close();
      try {
        const tm = getTenantManager();
        if (tm.getTenant('optb-ephemeral-tenant')) {
          tm.deleteTenant('optb-ephemeral-tenant');
        }
      } catch {
        // ignore
      }
      if (prevMultiTenant === undefined) delete process.env.MULTI_TENANT_ENABLED;
      else process.env.MULTI_TENANT_ENABLED = prevMultiTenant;
      rmSync(tenantDir, { recursive: true, force: true });
    });

    it('fails closed on HTTP, fresh WS upgrade, and already-connected WS immediately after tenant deletion', async () => {
      const tm = getTenantManager();
      const tenantId = 'optb-ephemeral-tenant';
      tm.createTenant({ id: tenantId, name: 'Ephemeral Option B Tenant' });

      h.store.ensurePrincipal({
        tenantId,
        agentId: 'mt-lane',
        enforcementState: 'enforced',
        createdBy: 'optb-test',
      });
      const mtToken = h.store.issueCredential({
        tenantId,
        agentId: 'mt-lane',
        scopes: ['agent:self', 'message:read', 'message:send', 'memory:read'],
        createdBy: 'optb-test',
      }).token;
      h.store.setPrincipalPolicy({
        tenantId,
        agentId: 'mt-lane',
        allowAgentOnlyAuth: true,
        allowedTools: [...DOORBELL_TRIAL_ALLOWED_TOOLS],
        allowMessageHubWs: true,
        actor: 'optb-test',
      });
      const ringId = await h.server.getMemoryManager().storeMessage(
        'mt-sender',
        'mt-lane',
        'Tenant-scoped synthetic message',
        'task',
        'normal',
        { deliveryMode: 'direct', original: { requestedFrom: 'mt-sender', requestedTo: 'mt-lane', selectionMode: 'direct' } },
        tenantId,
      );

      // Before deletion: HTTP whoami, HTTP MCP read, and WS connection all succeed
      const whoamiBefore = await httpJson(h.baseUrl, '/agent/whoami', {
        headers: { 'X-Hythe-Agent-Key': mtToken, 'X-Hythe-Agent-Id': 'mt-lane' },
      });
      expect(whoamiBefore.status).toBe(200);
      expect(whoamiBefore.body.tenantId).toBe(tenantId);

      const wsConn = await connectWebSocket(h.wsUrl, {
        'X-Hythe-Agent-Key': mtToken,
        'X-Neural-Agent-Id': 'mt-lane',
      });
      try {
        await waitForWsMessage(wsConn, (m) => m.type === 'connection.welcome');
        wsConn.socket.send(JSON.stringify({ type: 'register', agentId: 'mt-lane' }));
        await waitForWsMessage(wsConn, (m) => m.type === 'registration.success');
        wsConn.messages.length = 0;

        // Delete the tenant!
        expect(tm.deleteTenant(tenantId)).toBe(true);
        expect(tm.getTenant(tenantId)).toBeNull();

        // 1. HTTP /agent/whoami -> 401 TENANT_NOT_FOUND
        const whoamiAfter = await httpJson(h.baseUrl, '/agent/whoami', {
          headers: { 'X-Hythe-Agent-Key': mtToken, 'X-Hythe-Agent-Id': 'mt-lane' },
        });
        expect(whoamiAfter.status).toBe(401);
        expect(whoamiAfter.body?.code).toBe('TENANT_NOT_FOUND');

        // 2. HTTP /mcp get_ai_messages -> 401 (deleted tenant's data cannot be read)
        const readAfter = await httpJson(h.baseUrl, '/mcp', {
          method: 'POST',
          headers: { 'X-Hythe-Agent-Key': mtToken, 'X-Hythe-Agent-Id': 'mt-lane' },
          body: {
            jsonrpc: '2.0',
            id: 501,
            method: 'tools/call',
            params: { name: 'get_ai_messages', arguments: { agentId: 'mt-lane', markAsRead: false } },
          },
        });
        expect(readAfter.status).toBe(401);

        // 3. Fresh WS upgrade -> rejected (401)
        const freshWsRej = await expectWebSocketRejected(h.wsUrl, {
          'X-Hythe-Agent-Key': mtToken,
          'X-Neural-Agent-Id': 'mt-lane',
        });
        expect(freshWsRej).toBe(401);

        // 4. Already-connected WS -> closed and receives ZERO mail frames on broadcast!
        h.hub.broadcastEvent({
          type: 'message.new',
          tenantId,
          targetAgentId: 'mt-lane',
          agentId: 'mt-sender',
          messageId: ringId,
          timestamp: new Date().toISOString(),
        });
        await new Promise((r) => setTimeout(r, 120));
        expect(wsConn.socket.readyState).not.toBe(WebSocket.OPEN);
        expect(wsConn.messages.filter((m) => m.messageId === ringId)).toHaveLength(0);
      } finally {
        await closeWs(wsConn.socket);
      }
    });
  });

  describe('legacy main 61d3c769 mixed-broadcast DB handoff regression (Fix Round 2 R1)', () => {
    const LEGACY_BASELINE_COMMIT = '61d3c769caf7d45d0e7f616dcc05d74b28ef765d';

    it('refuses a real historical to + broadcast:true row created by main 61d3c769 (and legacy direct rows lacking deliveryMode) while admitting new direct rows', async () => {
      // Fail loudly with a clear diagnostic when the historical baseline commit is unavailable
      // (e.g. shallow clone without fetch-depth: 0 or stripped source archive). NEVER skip silently.
      try {
        execFileSync('git', ['-C', REPO_ROOT, 'cat-file', '-e', `${LEGACY_BASELINE_COMMIT}^{commit}`], {
          stdio: 'pipe',
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Historical baseline commit ${LEGACY_BASELINE_COMMIT} is unavailable in ${REPO_ROOT} `
          + `(shallow checkout or source archive). This regression test requires full Git history `
          + `(e.g. actions/checkout with fetch-depth: 0) or an explicit fetch of `
          + `${LEGACY_BASELINE_COMMIT}. Underlying git error: ${detail}`,
        );
      }

      const scratch = mkdtempSync(join(tmpdir(), 'hythe-optb-r1-61d3c769-'));
      const oldDir = join(scratch, 'main-61d3c769');
      const dbPath = join(scratch, 'handoff.db');
      const apiKey = `synthetic-r1-handoff-key-${'r'.repeat(36)}`;
      let candidateServer: NeuralMCPServer | null = null;
      let candidateHttp: HttpServer | null = null;

      try {
        // 1. Export exact main 61d3c769 into throwaway scratch and build it (uses existing CI node_modules; zero network installs)
        execFileSync('mkdir', ['-p', oldDir]);
        const archiveBuf = execFileSync('git', ['-C', REPO_ROOT, 'archive', LEGACY_BASELINE_COMMIT], {
          maxBuffer: 64 * 1024 * 1024,
        });
        execFileSync('tar', ['-x', '-C', oldDir], { input: archiveBuf, stdio: ['pipe', 'pipe', 'pipe'] });
        symlinkSync(join(REPO_ROOT, 'node_modules'), join(oldDir, 'node_modules'));
        execFileSync(join(REPO_ROOT, 'node_modules/.bin/tsc'), ['-p', join(oldDir, 'tsconfig.json')], {
          cwd: oldDir,
          stdio: 'pipe',
        });

        // 2. Run REAL main 61d3c769 in a clean child process to create:
        //    (a) a real mixed `to: 'doorbell-trial-claude' + broadcast: true` fan-out row (2 recipients!)
        //    (b) a real legacy direct `to: 'doorbell-trial-claude'` row (no deliveryMode!)
        const oldDriver = `
          import http from 'node:http';
          process.env.API_KEY = ${JSON.stringify(apiKey)};
          process.env.HYTHE_AGENT_AUTH_MODE = 'observe';
          process.env.ENABLE_ADVANCED_MEMORY = 'false';
          process.env.DISABLE_MESSAGE_HUB = 'true';
          const { NeuralMCPServer } = await import(${JSON.stringify(`file://${oldDir}/dist/unified-neural-mcp-server.js`)});
          const srv = new NeuralMCPServer(0, ${JSON.stringify(dbPath)});
          const httpSrv = http.createServer(srv.app);
          await new Promise((r) => httpSrv.listen(0, '127.0.0.1', r));
          const port = httpSrv.address().port;
          const call = async (name, args) => {
            const res = await fetch(\`http://127.0.0.1:\${port}/mcp\`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-API-Key': ${JSON.stringify(apiKey)} },
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
            });
            const body = await res.json();
            return JSON.parse(body.result.content[0].text);
          };
          for (const id of ['doorbell-trial-claude', 'claude-hythe']) {
            await call('register_agent', { agentId: id, name: id, capabilities: ['r1-cap'] });
          }
          const mixed = await call('send_ai_message', {
            from: 'grok',
            to: 'doorbell-trial-claude',
            broadcast: true,
            content: 'Historical main 61d3c769 mixed broadcast',
            messageType: 'task',
          });
          const direct = await call('send_ai_message', {
            from: 'grok',
            to: 'doorbell-trial-claude',
            content: 'Historical main 61d3c769 direct message',
            messageType: 'task',
          });
          await new Promise((r) => httpSrv.close(r));
          await srv.close();
          process.stdout.write(JSON.stringify({
            mixedSentCount: mixed.sentCount,
            mixedSelection: mixed.selection?.mode,
            mixedLaneMsgId: mixed.messageIds.find((m) => m.to === 'doorbell-trial-claude')?.messageId,
            legacyDirectMsgId: direct.messageIds[0]?.messageId,
          }));
        `;
        const oldOut = execFileSync(process.execPath, ['--input-type=module', '-e', oldDriver], {
          cwd: oldDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const oldResult = JSON.parse(oldOut.trim().split('\n').pop()!);
        expect(oldResult.mixedSentCount).toBeGreaterThanOrEqual(2);
        expect(oldResult.mixedSelection).toBe('broadcast');
        expect(oldResult.mixedLaneMsgId).toBeTruthy();
        expect(oldResult.legacyDirectMsgId).toBeTruthy();

        // Confirm main 61d3c769 wrote `original.requestedTo === 'doorbell-trial-claude'` with NO `deliveryMode`
        const inspectDb = new Database(dbPath, { readonly: true });
        const mixedMeta = JSON.parse(
          (inspectDb.prepare('SELECT metadata FROM ai_messages WHERE id = ?').get(oldResult.mixedLaneMsgId) as any).metadata,
        );
        inspectDb.close();
        expect(mixedMeta.original?.requestedTo).toBe('doorbell-trial-claude');
        expect(Object.prototype.hasOwnProperty.call(mixedMeta, 'deliveryMode')).toBe(false);

        // 3. Hand that exact DB to THIS branch's real server with Option B enabled
        process.env.API_KEY = apiKey;
        process.env.HYTHE_AGENT_AUTH_MODE = 'observe';
        process.env.ENABLE_ADVANCED_MEMORY = 'false';
        process.env.DISABLE_MESSAGE_HUB = 'true';
        process.env.HYTHE_ENABLE_AGENT_ONLY_AUTH = '1';

        candidateServer = new NeuralMCPServer(0, dbPath);
        const store: AgentCredentialStore = (candidateServer as any).agentCredentialStore;
        store.ensurePrincipal({ tenantId: 'default', agentId: 'doorbell-trial-claude', enforcementState: 'enforced', createdBy: 'r1-test' });
        const trialTok = store.issueCredential({
          tenantId: 'default',
          agentId: 'doorbell-trial-claude',
          scopes: ['agent:self', 'message:read', 'message:send', 'memory:read'],
          createdBy: 'r1-test',
        }).token;
        store.setPrincipalPolicy({
          tenantId: 'default',
          agentId: 'doorbell-trial-claude',
          allowAgentOnlyAuth: true,
          allowedTools: [...DOORBELL_TRIAL_ALLOWED_TOOLS],
          allowMessageHubWs: false,
          actor: 'r1-test',
        });

        candidateHttp = createHttpServer((candidateServer as any).app);
        await new Promise<void>((resolveListen, reject) => {
          candidateHttp!.once('error', reject);
          candidateHttp!.listen(0, '127.0.0.1', () => resolveListen());
        });
        const baseUrl = `http://127.0.0.1:${(candidateHttp.address() as AddressInfo).port}`;

        const reply = (messageId: string, body: string) =>
          httpJson(baseUrl, '/mcp', {
            method: 'POST',
            headers: { 'X-Hythe-Agent-Key': trialTok, 'X-Hythe-Agent-Id': 'doorbell-trial-claude' },
            body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'reply_to_ring', arguments: { messageId, body } } },
          });

        // Both the historical mixed broadcast AND the historical direct row lacking deliveryMode MUST be refused!
        const mixedReply = await reply(oldResult.mixedLaneMsgId, 'Attempt to reply to old main mixed broadcast');
        expect(mixedReply.body.result?.isError).toBe(true);
        expect(JSON.parse(mixedReply.body.result.content[0].text).code).toBe('RING_PROVENANCE_AMBIGUOUS');

        const legacyDirectReply = await reply(oldResult.legacyDirectMsgId, 'Attempt to reply to legacy direct row');
        expect(legacyDirectReply.body.result?.isError).toBe(true);
        expect(JSON.parse(legacyDirectReply.body.result.content[0].text).code).toBe('RING_PROVENANCE_AMBIGUOUS');

        // A newly created direct message on THIS branch carries `deliveryMode: 'direct'` and succeeds!
        const newSend = await httpJson(baseUrl, '/mcp', {
          method: 'POST',
          headers: { 'X-API-Key': apiKey, 'X-Forwarded-For': '127.0.0.99' },
          body: {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'send_ai_message', arguments: { from: 'grok', to: 'doorbell-trial-claude', content: 'Fresh post-upgrade direct ring', messageType: 'task' } },
          },
        });
        expect(newSend.status, `newSend body: ${JSON.stringify(newSend.body)}`).toBe(200);
        const newMsgId = JSON.parse(newSend.body.result.content[0].text).messageIds[0].messageId;
        const freshReply = await reply(newMsgId, 'Valid reply to fresh post-upgrade direct ring');
        expect(freshReply.body.result?.isError).not.toBe(true);
      } finally {
        if (candidateHttp) await new Promise<void>((r) => candidateHttp!.close(() => r()));
        if (candidateServer) await candidateServer.close();
        rmSync(scratch, { recursive: true, force: true });
      }
    }, 30_000);
  });
});
