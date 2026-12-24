import http from 'node:http';
import { WebSocketServer } from 'ws';

/**
 * Local isolated mock Message Hub WebSocket + Hythe MCP HTTP server for tests.
 * Enforces header-only auth (rejects query-string secrets) and asserts markAsRead === false.
 */
export class MockHytheServers {
  constructor({ apiKey, agentKeys = {} }) {
    this.apiKey = apiKey;
    this.agentKeys = agentKeys;
    this.messages = new Map();
    this.wsClients = new Map(); // connectionId -> { ws, agentId, heartbeats }
    this.httpCalls = [];
    this.upgradeAuthErrors = [];
    this.wsServer = null;
    this.wsHttpServer = null;
    this.mcpHttpServer = null;
    this.wsPort = 0;
    this.httpPort = 0;
  }

  async start() {
    // 1. Mock Message Hub WebSocket server
    this.wsHttpServer = http.createServer();
    this.wsServer = new WebSocketServer({
      server: this.wsHttpServer,
      verifyClient: ({ req }) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (Array.from(url.searchParams.keys()).length > 0) {
          this.upgradeAuthErrors.push('query_params_forbidden');
          return false;
        }
        const key = req.headers['x-api-key'];
        const agentId = req.headers['x-neural-agent-id'];
        if (key !== this.apiKey || typeof agentId !== 'string' || !agentId) {
          this.upgradeAuthErrors.push('bad_base_headers');
          return false;
        }
        if (this.agentKeys[agentId]) {
          if (req.headers['x-hythe-agent-key'] !== this.agentKeys[agentId]) {
            this.upgradeAuthErrors.push('bad_agent_key');
            return false;
          }
        }
        req._mockAgentId = agentId;
        return true;
      },
    });

    let seq = 1;
    this.wsServer.on('connection', (ws, req) => {
      const connId = `mock_${seq++}`;
      const agentId = req._mockAgentId;
      ws.send(JSON.stringify({
        type: 'connection.welcome',
        connectionId: connId,
        authenticatedAgentId: agentId,
        timestamp: new Date().toISOString(),
      }));

      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'register') {
          if (msg.agentId !== agentId) {
            ws.send(JSON.stringify({ type: 'error', code: 'AGENT_IDENTITY_MISMATCH' }));
            return;
          }
          this.wsClients.set(connId, { ws, agentId, heartbeats: 0 });
          ws.send(JSON.stringify({
            type: 'registration.success',
            agentId,
            connectionId: connId,
            subscriptions: [agentId],
            timestamp: new Date().toISOString(),
          }));
        } else if (msg.type === 'heartbeat') {
          const entry = this.wsClients.get(connId);
          if (entry) entry.heartbeats++;
          ws.send(JSON.stringify({ type: 'heartbeat.ack', timestamp: new Date().toISOString() }));
        }
      });

      ws.on('close', () => {
        this.wsClients.delete(connId);
      });
    });

    await new Promise((resolve) => this.wsHttpServer.listen(0, '127.0.0.1', resolve));
    this.wsPort = this.wsHttpServer.address().port;

    // 2. Mock Hythe MCP HTTP server (`POST /mcp`)
    this.mcpHttpServer = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/mcp') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.headers['x-api-key'] !== this.apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const toolName = rpc?.params?.name;
        const args = rpc?.params?.arguments || {};
        this.httpCalls.push({
          toolName,
          args,
          headers: {
            hasApiKey: req.headers['x-api-key'] === this.apiKey,
            agentKey: req.headers['x-hythe-agent-key'],
            agentIdHeader: req.headers['x-hythe-agent-id'],
          },
        });

        let payload;
        if (toolName === 'get_message_detail') {
          const msg = this.messages.get(args.messageId);
          if (!msg || msg.to !== args.agentId) {
            payload = { error: 'Message not found', messageId: args.messageId };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: true },
            }));
            return;
          }
          payload = {
            id: msg.id,
            from: msg.from,
            to: msg.to,
            content: msg.content,
            messageType: msg.messageType,
            priority: msg.priority || 'normal',
            timestamp: msg.timestamp,
            deliveryStatus: 'delivered',
            readAt: msg.readAt ?? null,
            summary: msg.content.slice(0, 80),
            authoredBy: msg.authoredBy ?? msg.from,
            attributionSource: msg.attributionSource,
            metadata: {},
          };
        } else if (toolName === 'get_ai_messages') {
          const matching = Array.from(this.messages.values())
            .filter((m) => m.to === args.agentId && (!args.unreadOnly || !m.readAt))
            .map((m) => ({
              id: m.id,
              type: 'shared',
              content: {
                from: m.from,
                to: m.to,
                messageType: m.messageType,
                priority: m.priority || 'normal',
                timestamp: m.timestamp,
                summary: m.content.slice(0, 80),
              },
              authoredBy: m.authoredBy ?? m.from,
              attributionSource: m.attributionSource,
            }));
          payload = {
            agentId: args.agentId,
            totalMessages: matching.length,
            returnedMessages: matching.length,
            hasMore: false,
            nextOffset: null,
            compact: args.compact !== false,
            messages: matching,
          };
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'unknown tool' } }));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
        }));
      });
    });

    await new Promise((resolve) => this.mcpHttpServer.listen(0, '127.0.0.1', resolve));
    this.httpPort = this.mcpHttpServer.address().port;
  }

  addMessage(msg, { pushWs = true } = {}) {
    const full = {
      timestamp: new Date().toISOString(),
      priority: 'normal',
      readAt: null,
      content: 'SECRET_BODY_MUST_NEVER_LEAK_INTO_PANE_OR_LOGS',
      ...msg,
    };
    this.messages.set(full.id, full);
    if (pushWs) {
      this.pushMessageNew(full);
    }
    return full;
  }

  pushMessageNew(msg) {
    const frame = JSON.stringify({
      type: 'message.new',
      messageId: msg.id,
      agentId: msg.from,
      targetAgentId: msg.to,
      tenantId: 'default',
      content: { preview: 'SECRET_PREVIEW_MUST_NEVER_LEAK_INTO_PANE_OR_LOGS' },
      timestamp: new Date().toISOString(),
    });
    for (const client of this.wsClients.values()) {
      if (client.agentId === msg.to && client.ws.readyState === 1) {
        client.ws.send(frame);
      }
    }
  }

  forceDisconnectLane(agentId) {
    for (const client of this.wsClients.values()) {
      if (client.agentId === agentId) {
        client.ws.terminate();
      }
    }
  }

  getToolCallCount(toolName, agentId) {
    return this.httpCalls.filter(
      (c) => c.toolName === toolName && (!agentId || c.args.agentId === agentId),
    ).length;
  }

  async stop() {
    for (const client of this.wsClients.values()) {
      try { client.ws.terminate(); } catch {}
    }
    this.wsClients.clear();
    if (this.wsServer) {
      await new Promise((r) => this.wsServer.close(() => r()));
    }
    if (this.wsHttpServer) {
      await new Promise((r) => this.wsHttpServer.close(() => r()));
    }
    if (this.mcpHttpServer) {
      await new Promise((r) => this.mcpHttpServer.close(() => r()));
    }
  }
}
