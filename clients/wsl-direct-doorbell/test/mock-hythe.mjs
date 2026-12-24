import http from 'node:http';
import { WebSocketServer } from 'ws';

/**
 * Local isolated mock Message Hub WebSocket + Hythe MCP HTTP server for Rev 3 tests.
 * - Enforces header-only auth (rejects query-string secrets).
 * - Supports `GET /agent/whoami`, `get_message_detail`, and `get_ai_messages` with REAL
 *   Hythe pagination (`limit` capped at 20, `offset`, `hasMore`, `nextOffset`, `totalMessages`).
 * - Supports `markAsRead: false`, `includeArchived`, `includeSuperseded`, `from`, `since`.
 * - Supports dropping `heartbeat.ack` (Hub forgets client without closing socket).
 * - Supports delaying `get_ai_messages` during reconcile to prove WS event buffering.
 */
export class MockHytheServers {
  constructor({ apiKey, agentKeys = {}, tenantId = 'default' }) {
    this.apiKey = apiKey;
    this.agentKeys = agentKeys;
    this.tenantId = tenantId;
    this.messages = new Map();
    this.wsClients = new Map(); // connectionId -> { ws, agentId, heartbeats }
    this.httpCalls = [];
    this.upgradeAuthErrors = [];
    this.dropHeartbeatAckForLanes = new Set();
    this.reconcileDelayMs = 0;
    this.onGetAiMessagesHook = null;
    this.failNextGetMessageDetailCount = 0;
    this.failNextReconcileCount = 0;
    this.failNextWhoAmICount = 0;
    this.failNextSendAiMessageCount = 0;
    this.sentMessages = [];
    this.customMcpToolHandler = null;
    this.wsServer = null;
    this.wsHttpServer = null;
    this.mcpHttpServer = null;
    this.wsPort = 0;
    this.httpPort = 0;
  }

  async start() {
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
      ws.send(
        JSON.stringify({
          type: 'connection.welcome',
          connectionId: connId,
          authenticatedAgentId: agentId,
          timestamp: new Date().toISOString(),
        }),
      );

      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'register') {
          if (msg.agentId !== agentId) {
            ws.send(JSON.stringify({ type: 'error', code: 'AGENT_IDENTITY_MISMATCH' }));
            return;
          }
          this.wsClients.set(connId, { ws, agentId, heartbeats: 0 });
          ws.send(
            JSON.stringify({
              type: 'registration.success',
              agentId,
              connectionId: connId,
              subscriptions: [agentId],
              timestamp: new Date().toISOString(),
            }),
          );
        } else if (msg.type === 'heartbeat') {
          const entry = this.wsClients.get(connId);
          if (entry) entry.heartbeats++;
          if (!this.dropHeartbeatAckForLanes.has(agentId)) {
            ws.send(JSON.stringify({ type: 'heartbeat.ack', timestamp: new Date().toISOString() }));
          }
        }
      });

      ws.on('close', () => {
        this.wsClients.delete(connId);
      });
    });

    await new Promise((resolve) => this.wsHttpServer.listen(0, '127.0.0.1', resolve));
    this.wsPort = this.wsHttpServer.address().port;

    this.mcpHttpServer = http.createServer((req, res) => {
      if (req.headers['x-api-key'] !== this.apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      if (req.method === 'GET' && req.url === '/agent/whoami') {
        if (this.failNextWhoAmICount > 0) {
          this.failNextWhoAmICount--;
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'injected_whoami_transient_failure' }));
          return;
        }
        const agentKey = req.headers['x-hythe-agent-key'];
        const agentId = req.headers['x-hythe-agent-id'];
        if (!agentKey || typeof agentId !== 'string' || this.agentKeys[agentId] !== agentKey) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            tenantId: this.tenantId,
            agentId,
            credentialId: `cred-${agentId}`,
            scopes: ['agent:self', 'message:read', 'message:send', 'memory:read'],
            authMode: 'observe',
          }),
        );
        return;
      }

      if (req.method !== 'POST' || req.url !== '/mcp') {
        res.writeHead(404);
        res.end();
        return;
      }

      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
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

        if (this.customMcpToolHandler) {
          const custom = await this.customMcpToolHandler({ toolName, args, rpc });
          if (custom) {
            res.writeHead(custom.statusCode ?? 200, { 'Content-Type': 'application/json' });
            res.end(typeof custom.body === 'string' ? custom.body : JSON.stringify(custom.body));
            return;
          }
        }

        let payload;
        if (toolName === 'get_message_detail') {
          if (this.failNextGetMessageDetailCount > 0) {
            this.failNextGetMessageDetailCount--;
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'injected_metadata_transient_failure' }));
            return;
          }
          const msg = this.messages.get(args.messageId);
          if (!msg || msg.to !== args.agentId) {
            payload = { error: 'Message not found', messageId: args.messageId };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpc.id,
                result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: true },
              }),
            );
            return;
          }
          payload = {
            id: msg.id,
            tenantId: msg.tenantId,
            from: msg.from,
            to: msg.detailTo !== undefined ? msg.detailTo : msg.to,
            content: msg.content,
            messageType: msg.messageType,
            priority: msg.priority || 'normal',
            timestamp: msg.timestamp,
            deliveryStatus: 'delivered',
            readAt: msg.readAt ?? null,
            supersededBy: msg.supersededBy ?? null,
            archivedAt: msg.archivedAt ?? null,
            summary: msg.content.slice(0, 80),
            authoredBy: msg.authoredBy !== undefined ? msg.authoredBy : msg.from,
            attributionSource: msg.attributionSource,
            metadata: {
              original: {
                requestedFrom:
                  msg.requestedFrom !== undefined
                    ? msg.requestedFrom
                    : (msg.authoredBy !== undefined ? msg.authoredBy : msg.from),
                requestedTo: msg.requestedTo !== undefined ? msg.requestedTo : msg.to,
              },
            },
          };
        } else if (toolName === 'get_ai_messages') {
          const isCatchupCall = !args.from && (args.unreadOnly === true || Boolean(args.since));
          if (isCatchupCall && this.failNextReconcileCount > 0) {
            this.failNextReconcileCount--;
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'injected_reconcile_transient_failure' }));
            return;
          }
          if (this.onGetAiMessagesHook) {
            this.onGetAiMessagesHook(args);
          }
          if (this.reconcileDelayMs > 0 && isCatchupCall) {
            await new Promise((r) => setTimeout(r, this.reconcileDelayMs));
          }
          const sinceMs = args.since ? Date.parse(args.since) : null;
          const matching = Array.from(this.messages.values())
            .filter((m) => m.to === args.agentId)
            .filter((m) => !args.from || m.from === args.from)
            .filter((m) => !args.unreadOnly || !m.readAt)
            .filter((m) => args.includeArchived === true || !m.archivedAt)
            .filter((m) => args.includeSuperseded === true || !m.supersededBy)
            .filter((m) =>
              sinceMs && Number.isFinite(sinceMs) ? Date.parse(m.timestamp) >= sinceMs : true,
            )
            .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));

          // Honor real Hythe 20-message page cap, offset, hasMore, and nextOffset (F5).
          const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 20;
          const limit = Math.min(20, Math.max(1, Math.floor(rawLimit)));
          const rawOffset = typeof args.offset === 'number' && Number.isFinite(args.offset) ? args.offset : 0;
          const offset = Math.max(0, Math.floor(rawOffset));
          const pageSlice = matching.slice(offset, offset + limit);
          const hasMore = offset + pageSlice.length < matching.length;
          const nextOffset = hasMore ? offset + pageSlice.length : null;

          const mapped = pageSlice.map((m) => ({
            id: m.id,
            type: 'shared',
            content: {
              from: m.from,
              to: m.to,
              messageType: m.messageType,
              priority: m.priority || 'normal',
              timestamp: m.timestamp,
              summary: m.content.slice(0, 120),
              ...(m.supersededBy ? { supersededBy: m.supersededBy } : {}),
            },
            authoredBy: m.listAuthoredBy !== undefined ? m.listAuthoredBy : (m.authoredBy ?? m.from),
            attributionSource:
              m.listAttributionSource !== undefined ? m.listAttributionSource : m.attributionSource,
          }));
          payload = {
            agentId: args.agentId,
            totalMessages: matching.length,
            returnedMessages: mapped.length,
            hasMore,
            nextOffset,
            compact: args.compact !== false,
            messages: mapped,
          };
        } else if (toolName === 'send_ai_message') {
          if (this.failNextSendAiMessageCount > 0) {
            this.failNextSendAiMessageCount--;
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'injected_send_ai_message_failure' }));
            return;
          }
          const replyId = `sent-${this.sentMessages.length + 1}-${Date.now()}`;
          const sentRecord = {
            id: replyId,
            from: args.from,
            authoredBy: req.headers['x-hythe-agent-id'] || args.from,
            to: args.to,
            content: args.content,
            messageType: args.messageType || 'info',
            wakeTarget: args.wakeTarget,
            attributionSource: req.headers['x-hythe-agent-key'] ? 'credential' : 'asserted',
            timestamp: new Date().toISOString(),
          };
          this.sentMessages.push(sentRecord);
          this.addMessage(sentRecord, { pushWs: false });
          // Conforms to real Hythe server receipt (`src/unified-neural-mcp-server.ts:4060-4083`).
          payload = {
            status: 'sent',
            recipients: [sentRecord.to],
            sentCount: 1,
            messageIds: [
              {
                to: sentRecord.to,
                messageId: replyId,
                deliveryStatus: 'queued',
                clientsNotified: 0,
              },
            ],
            selection: {
              mode: 'direct',
              capabilities: [],
              excludeSelf: true,
            },
            delivery: {
              persisted: 1,
              delivered: 0,
              queued: 1,
              clientsNotified: 0,
            },
          };
        } else if (toolName === 'search_entities') {
          payload = { entities: [{ name: 'test-entity', entityType: 'note', query: args.query }] };
        } else if (toolName === 'get_entity_detail') {
          const names = Array.isArray(args.names) ? args.names : [];
          const ids = Array.isArray(args.ids) ? args.ids : [];
          const entity = typeof args.entity === 'string' && args.entity.trim() ? args.entity.trim() : null;
          if (names.length === 0 && ids.length === 0 && !entity) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpc.id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: 'Provide at least one storage ID, entity name, or entity handle.' }],
                },
              }),
            );
            return;
          }
          payload = {
            entities: [{ name: entity ?? names[0] ?? ids[0], entityType: 'note', observations: [] }],
          };
        } else if (toolName === 'get_current_observation') {
          payload = { entityName: args.entityName || args.name, observation: 'current-test-observation' };
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              error: { code: -32601, message: 'unknown tool' },
            }),
          );
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
          }),
        );
      });
    });

    await new Promise((resolve) => this.mcpHttpServer.listen(0, '127.0.0.1', resolve));
    this.httpPort = this.mcpHttpServer.address().port;
  }

  addMessage(msg, { pushWs = true } = {}) {
    const full = {
      tenantId: this.tenantId,
      timestamp: new Date().toISOString(),
      priority: 'normal',
      readAt: null,
      supersededBy: null,
      archivedAt: null,
      content: 'SECRET_BODY_MUST_NEVER_LEAK_INTO_CHANNEL_OR_LOGS',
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
      tenantId: msg.tenantId ?? this.tenantId,
      content: { preview: 'SECRET_PREVIEW_MUST_NEVER_LEAK_INTO_CHANNEL_OR_LOGS' },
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

  getUnreadCatchupCallCount(agentId) {
    return this.httpCalls.filter(
      (c) =>
        c.toolName === 'get_ai_messages' &&
        c.args.unreadOnly === true &&
        (!agentId || c.args.agentId === agentId),
    ).length;
  }

  async stop() {
    for (const client of this.wsClients.values()) {
      try {
        client.ws.terminate();
      } catch {}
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
