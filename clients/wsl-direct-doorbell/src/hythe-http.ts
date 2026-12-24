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

export interface WhoAmIResult {
  tenantId: string;
  agentId: string;
}

export interface ReplyCheckResult {
  replied: boolean;
  replyMessageId?: string;
}

/**
 * Minimal Hythe MCP HTTP client (`POST /mcp` + `GET /agent/whoami`).
 * - Always uses `markAsRead: false` so the doorbell never marks messages read.
 * - Immediately discards message bodies, summaries, and previews; returns safe metadata ONLY.
 * - Cross-checks active (non-archived, non-superseded) status via `get_ai_messages` when
 *   `get_message_detail` omits `archivedAt` / `supersededBy` (as on Hythe origin/main).
 */
export class HytheHttpClient {
  private readonly baseUrl: string;
  private readonly mcpEndpoint: string;
  private readonly timeoutMs: number;
  private rpcId = 1;

  constructor(baseUrl: string, timeoutMs: number = 10_000) {
    const normalized = baseUrl.replace(/\/+$/, '');
    this.baseUrl = normalized.endsWith('/mcp') ? normalized.slice(0, -4) : normalized;
    this.mcpEndpoint = `${this.baseUrl}/mcp`;
    this.timeoutMs = timeoutMs;
  }

  public async whoAmI(auth: HytheHttpAuth): Promise<WhoAmIResult | null> {
    if (!auth.agentKey) return null;
    const headers: Record<string, string> = {
      'x-api-key': auth.apiKey,
      'X-Hythe-Agent-Key': auth.agentKey,
      'X-Hythe-Agent-Id': auth.agentId,
    };
    const response = await fetch(`${this.baseUrl}/agent/whoami`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`Hythe /agent/whoami HTTP ${response.status}`);
    }
    const data = (await response.json()) as Record<string, unknown>;
    if (typeof data.tenantId !== 'string' || typeof data.agentId !== 'string') {
      return null;
    }
    return { tenantId: data.tenantId, agentId: data.agentId };
  }

  public async getMessageMetadata(
    auth: HytheHttpAuth,
    messageId: string,
    verifiedTenantId: string | null,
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

    const detailTenant = typeof rec.tenantId === 'string' && rec.tenantId ? rec.tenantId : null;
    // If both detail and verifiedTenantId exist and disagree, return mismatch cleanly.
    const tenantId =
      detailTenant && verifiedTenantId && detailTenant !== verifiedTenantId
        ? detailTenant
        : (detailTenant ?? verifiedTenantId);

    const metaObj =
      rec.metadata && typeof rec.metadata === 'object'
        ? (rec.metadata as Record<string, unknown>)
        : null;
    const origObj =
      metaObj?.original && typeof metaObj.original === 'object'
        ? (metaObj.original as Record<string, unknown>)
        : null;
    const requestedTo =
      typeof origObj?.requestedTo === 'string' ? origObj.requestedTo : null;
    const requestedFrom =
      typeof origObj?.requestedFrom === 'string' ? origObj.requestedFrom : null;

    let supersededBy: string | null =
      typeof rec.supersededBy === 'string' && rec.supersededBy ? rec.supersededBy : null;
    let archivedAt: string | null =
      typeof rec.archivedAt === 'string' && rec.archivedAt ? rec.archivedAt : null;

    // Cross-check active (non-archived, non-superseded) state via get_ai_messages whenever
    // the detail response does not already prove the message inactive.
    let isActive: boolean | null = null;
    if (supersededBy !== null || archivedAt !== null) {
      isActive = false;
    } else {
      isActive = await this.checkMessageInActiveInbox(auth, id);
    }

    // Deliberately omit content, summary, and full metadata so message text never propagates.
    return {
      messageId: id,
      tenantId,
      from,
      authoredBy,
      to,
      messageType,
      priority,
      attributionSource,
      timestamp,
      readAt,
      requestedTo,
      requestedFrom,
      supersededBy,
      archivedAt,
      isActive,
    };
  }

  /**
   * Verifies that `messageId` exists in the lane's active (non-archived, non-superseded)
   * message set using `get_ai_messages(..., includeArchived: false, includeSuperseded: false, markAsRead: false)`.
   * Fails closed (returns false/null) if absent or if paging cap is reached without finding it.
   */
  private async checkMessageInActiveInbox(
    auth: HytheHttpAuth,
    messageId: string,
  ): Promise<boolean | null> {
    const maxPages = 5;
    let offset = 0;
    for (let page = 0; page < maxPages; page++) {
      const payload = await this.callTool(auth, 'get_ai_messages', {
        agentId: auth.agentId,
        unreadOnly: false,
        includeArchived: false,
        includeSuperseded: false,
        markAsRead: false,
        compact: true,
        limit: 20,
        offset,
      });
      if (!payload || typeof payload !== 'object') return null;
      const rec = payload as Record<string, unknown>;
      if (!Array.isArray(rec.messages)) return null;

      for (const entry of rec.messages) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        if (e.id === messageId) {
          const contentObj =
            e.content && typeof e.content === 'object'
              ? (e.content as Record<string, unknown>)
              : null;
          if (typeof contentObj?.supersededBy === 'string' && contentObj.supersededBy) {
            return false;
          }
          return true;
        }
      }

      const hasMore = rec.hasMore === true;
      const nextOffset = typeof rec.nextOffset === 'number' ? rec.nextOffset : null;
      if (!hasMore || nextOffset === null || nextOffset <= offset) {
        return false;
      }
      offset = nextOffset;
    }
    return null;
  }

  /**
   * Fetches unread active message IDs ONLY (`markAsRead: false`, `includeArchived: false`,
   * `includeSuperseded: false`) for the single post-connect reconciliation pass.
   */
  public async listUnreadMessageIds(auth: HytheHttpAuth, limit: number = 20): Promise<string[]> {
    const payload = await this.callTool(auth, 'get_ai_messages', {
      agentId: auth.agentId,
      unreadOnly: true,
      includeArchived: false,
      includeSuperseded: false,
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

  /**
   * Checks whether `laneId` has sent a reply on Hythe to `originalSender` citing `ringMessageId`
   * after `sinceIso`. Never logs, stores, or returns reply content/summaries — returns only
   * `{ replied, replyMessageId }`.
   */
  public async checkLaneReplyCitingMessage(
    apiKey: string,
    originalSender: string,
    laneId: string,
    ringMessageId: string,
    sinceIso: string,
  ): Promise<ReplyCheckResult> {
    // Query originalSender's inbox filtered by from=laneId with markAsRead=false (deployment key).
    const observerAuth: HytheHttpAuth = { apiKey, agentId: originalSender };
    const payload = await this.callTool(observerAuth, 'get_ai_messages', {
      agentId: originalSender,
      from: laneId,
      unreadOnly: false,
      includeArchived: true,
      includeSuperseded: false,
      markAsRead: false,
      compact: true,
      since: sinceIso,
      limit: 20,
    });
    if (!payload || typeof payload !== 'object') return { replied: false };
    const rec = payload as Record<string, unknown>;
    if (!Array.isArray(rec.messages)) return { replied: false };

    for (const entry of rec.messages) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const replyId = typeof e.id === 'string' ? e.id : '';
      if (!replyId) continue;

      const contentObj =
        e.content && typeof e.content === 'object'
          ? (e.content as Record<string, unknown>)
          : null;
      const summary = typeof contentObj?.summary === 'string' ? contentObj.summary : '';
      if (summary.includes(ringMessageId)) {
        return { replied: true, replyMessageId: replyId };
      }

      // If compact summary truncated before citation, inspect full detail with markAsRead: false
      // solely to evaluate `.includes(ringMessageId)` without retaining or logging any text.
      const detail = await this.callTool(observerAuth, 'get_message_detail', {
        messageId: replyId,
        agentId: originalSender,
        markAsRead: false,
      });
      if (detail && typeof detail === 'object') {
        const d = detail as Record<string, unknown>;
        const body = typeof d.content === 'string' ? d.content : '';
        if (body.includes(ringMessageId)) {
          return { replied: true, replyMessageId: replyId };
        }
      }
    }
    return { replied: false };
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
      throw new Error(
        `Hythe MCP RPC error calling ${toolName}: ${rpc.error.message ?? rpc.error.code}`,
      );
    }
    if (rpc.result?.isError) {
      return null;
    }

    const text = rpc.result?.content?.[0]?.text;
    if (typeof text !== 'string') return null;
    return JSON.parse(text);
  }
}
