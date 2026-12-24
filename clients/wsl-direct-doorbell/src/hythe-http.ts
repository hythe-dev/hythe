import type { HytheMessageMetadata } from './types.js';

interface McpToolCallResponse {
  result?: {
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
  };
  error?: { code?: number; message?: string };
}

export interface HytheHttpAuth {
  apiKey: string;
  agentId: string;
  agentKey?: string;
}

/**
 * Minimal Hythe MCP HTTP client (`POST /mcp`).
 * Always uses `markAsRead: false` so the doorbell never consumes unread state before the lane reads it.
 * Immediately discards message bodies, summaries, and previews, returning metadata ONLY.
 */
export class HytheHttpClient {
  private readonly mcpEndpoint: string;
  private readonly timeoutMs: number;
  private rpcId = 1;

  constructor(baseUrl: string, timeoutMs: number = 10_000) {
    const normalized = baseUrl.replace(/\/+$/, '');
    this.mcpEndpoint = normalized.endsWith('/mcp') ? normalized : `${normalized}/mcp`;
    this.timeoutMs = timeoutMs;
  }

  public async getMessageMetadata(
    auth: HytheHttpAuth,
    messageId: string,
  ): Promise<HytheMessageMetadata | null> {
    const payload = await this.callTool(auth, 'get_message_detail', {
      messageId,
      agentId: auth.agentId,
      markAsRead: false,
    });
    if (!payload || typeof payload !== 'object') return null;
    const rec = payload as Record<string, unknown>;
    if (typeof rec.error === 'string') return null;

    const id = typeof rec.id === 'string' ? rec.id : messageId;
    const from = typeof rec.from === 'string' ? rec.from : '';
    const authoredBy = typeof rec.authoredBy === 'string' ? rec.authoredBy : from;
    const to = typeof rec.to === 'string' ? rec.to : '';
    const messageType = typeof rec.messageType === 'string' ? rec.messageType : '';
    const priority = typeof rec.priority === 'string' ? rec.priority : 'normal';
    const attributionSource =
      typeof rec.attributionSource === 'string' ? rec.attributionSource : 'unknown';
    const timestamp = typeof rec.timestamp === 'string' ? rec.timestamp : '';
    const readAt = typeof rec.readAt === 'string' ? rec.readAt : null;

    // Deliberately omit content, summary, and metadata so message text never propagates.
    return {
      messageId: id,
      from,
      authoredBy,
      to,
      messageType,
      priority,
      attributionSource,
      timestamp,
      readAt,
    };
  }

  /**
   * Fetches unread message IDs ONLY (markAsRead: false, compact: true) for the single
   * post-reconnect catch-up pass. Never returns message text or summaries.
   */
  public async listUnreadMessageIds(auth: HytheHttpAuth, limit: number = 20): Promise<string[]> {
    const payload = await this.callTool(auth, 'get_ai_messages', {
      agentId: auth.agentId,
      unreadOnly: true,
      markAsRead: false,
      compact: true,
      limit,
    });
    if (!payload || typeof payload !== 'object') return [];
    const rec = payload as Record<string, unknown>;
    if (!Array.isArray(rec.messages)) return [];

    const ids: string[] = [];
    for (const entry of rec.messages) {
      if (entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string') {
        ids.push((entry as { id: string }).id);
      }
    }
    return ids;
  }

  private async callTool(
    auth: HytheHttpAuth,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-api-key': auth.apiKey,
    };
    if (auth.agentKey) {
      headers['X-Hythe-Agent-Key'] = auth.agentKey;
      headers['X-Hythe-Agent-Id'] = auth.agentId;
    }

    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: this.rpcId++,
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: args,
      },
    });

    const response = await fetch(this.mcpEndpoint, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      throw new Error(`Hythe MCP HTTP ${response.status} calling ${toolName}`);
    }

    const rpc = (await response.json()) as McpToolCallResponse;
    if (rpc.error) {
      throw new Error(`Hythe MCP RPC error calling ${toolName}: ${rpc.error.message ?? rpc.error.code}`);
    }
    if (rpc.result?.isError) {
      return null;
    }

    const text = rpc.result?.content?.[0]?.text;
    if (typeof text !== 'string') return null;
    return JSON.parse(text);
  }
}
