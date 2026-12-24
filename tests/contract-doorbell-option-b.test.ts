import Database from 'better-sqlite3';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  DOORBELL_TRIAL_ALLOWED_TOOLS,
  type AgentCredentialStore,
} from '../src/agent-auth/index.js';
import { runAgentAuthOperator } from '../src/agent-auth/operator.js';
import { MessageHubWebSocketServer } from '../src/message-hub/websocket-server.js';
import { UnifiedToolSchemas } from '../src/shared/toolSchemas.js';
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

      // 2. Ring addressed to a different principal (`claude-hythe`) -> RING_NOT_ADDRESSED_TO_PRINCIPAL
      const otherRingId = await sendRingAsGrok('claude-hythe', 'Message meant for claude-hythe only');
      const wrongPrincipal = await callReply({ messageId: otherRingId, body: 'hijack attempt' });
      expect(wrongPrincipal.body.result?.isError).toBe(true);
      expect(JSON.parse(wrongPrincipal.body.result.content[0].text).code).toBe('RING_NOT_ADDRESSED_TO_PRINCIPAL');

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

      // 9. Broadcast (`*`) and archived rings are refused
      const broadcastRes = await httpJson(h.baseUrl, '/mcp', {
        method: 'POST',
        headers: { 'X-API-Key': h.apiKey, 'X-Hythe-Agent-Key': h.tokens.grok },
        body: {
          jsonrpc: '2.0',
          id: 101,
          method: 'tools/call',
          params: {
            name: 'send_ai_message',
            arguments: { from: 'grok', to: '*', content: 'Broadcast notice', messageType: 'info' },
          },
        },
      });
      const broadcastId = JSON.parse(broadcastRes.body.result.content[0].text).messageIds?.[0]?.messageId;
      if (broadcastId) {
        const bReply = await callReply({ messageId: broadcastId, body: 'Should not reply to broadcast' });
        expect(bReply.body.result?.isError).toBe(true);
        expect(['RING_NOT_ADDRESSED_TO_PRINCIPAL', 'RING_BROADCAST_FORBIDDEN']).toContain(
          JSON.parse(bReply.body.result.content[0].text).code,
        );
      }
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
      } finally {
        rmSync(cliDir, { recursive: true, force: true });
      }
    });
  });
});
