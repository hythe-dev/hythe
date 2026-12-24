import { parseHytheTimestampMs } from './gate.js';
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

export interface UnreadReconcileResult {
  ids: string[];
  pagesFetched: number;
  truncated: boolean;
  totalReported: number | null;
}

export type ReplyLookupStatus = 'replied' | 'not_replied' | 'indeterminate';

export interface ReplyCheckResult {
  status: ReplyLookupStatus;
  replied: boolean;
  replyMessageId?: string;
  pagesFetched: number;
  truncated: boolean;
  /** Machine-readable reason when `status === 'indeterminate'` (V6-1). */
  reason?: string;
}

const VALID_ATTRIBUTION_SOURCES = new Set(['credential', 'asserted', 'server-default', 'unknown']);

type StrictToolCallResult =
  | { ok: true; payload: unknown }
  | { ok: false; reason: 'mcp_tool_error' | 'missing_tool_text' | 'invalid_tool_json'; errorText?: string };

/**
 * Minimal Hythe MCP HTTP client (`POST /mcp` + `GET /agent/whoami`).
 * - Always uses `markAsRead: false` so the doorbell never marks messages read.
 * - Immediately discards message bodies, summaries, and previews; returns safe metadata ONLY.
 * - Paginates catch-up reconciliation and reply lookup across Hythe's 20-message page cap
 *   with explicit bounded page limits and overflow reporting (F5).
 * - Requires credential-proven attribution (`attributionSource === "credential"`,
 *   `authoredBy === laneId`, `to === originalSender`) before confirming a reply (F3).
 */
/**
 * Canonical message-not-found classifier (HYT-47 Item 6 / Rev 8 N1).
 * Matches ONLY Hythe's exact structured message-not-found envelope:
 *   `{ error: "Message not found", messageId: <requestedMessageId> }`
 * (see `src/unified-neural-mcp-server.ts:4221`).
 * Broad errors such as `"Backend relation not found"` or mismatched messageIds
 * are NEVER treated as message absence — they propagate as retryable errors.
 */
export function isCanonicalMessageNotFoundPayload(
  payload: unknown,
  requestedMessageId: string,
): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  const rec = payload as Record<string, unknown>;
  return rec.error === 'Message not found' && rec.messageId === requestedMessageId;
}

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
    const call = await this.callToolStrict(auth, 'get_message_detail', {
      messageId,
      agentId: auth.agentId,
      markAsRead: false,
    });
    if (!call.ok) {
      // V7-3 + HYT-47 Item 6 (N1): Reserve null (message_detail_not_found) strictly for
      // Hythe's canonical `{ error: "Message not found", messageId: <requested> }` response!
      if (call.reason === 'mcp_tool_error' && call.errorText) {
        try {
          const parsedErr: unknown = JSON.parse(call.errorText);
          if (isCanonicalMessageNotFoundPayload(parsedErr, messageId)) {
            return null;
          }
        } catch {
          // Non-JSON tool error text is NOT canonical absence -> propagate as retryable error.
        }
      }
      throw new Error(
        `Hythe get_message_detail failed (${call.reason})${call.errorText ? `: ${call.errorText.slice(0, 120)}` : ''}`,
      );
    }
    const payload = call.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Hythe get_message_detail returned malformed non-object payload');
    }
    const rec = payload as Record<string, unknown>;
    if (typeof rec.error === 'string') {
      if (isCanonicalMessageNotFoundPayload(rec, messageId)) return null;
      throw new Error(`Hythe get_message_detail error: ${rec.error}`);
    }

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

    const supersededBy: string | null =
      typeof rec.supersededBy === 'string' && rec.supersededBy ? rec.supersededBy : null;
    const archivedAt: string | null =
      typeof rec.archivedAt === 'string' && rec.archivedAt ? rec.archivedAt : null;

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
   * ONE bounded paginated reconciliation pass on connect (`markAsRead: false`,
   * `includeArchived: false`, `includeSuperseded: false`).
   * Reconciles by freshness window (`sinceIso` with `unreadOnly: false`) so messages
   * marked read before being rung are still recovered and deduplicated by `DurableDedupeStore`.
   * Walks Hythe's 20-message pages up to `maxPages` and reports `truncated: true`
   * if `hasMore` remains true at the cap (never silently truncates — F5).
   */
  public async listUnreadMessageIds(
    auth: HytheHttpAuth,
    opts: { maxPages?: number; pageSize?: number; sinceIso?: string; unreadOnly?: boolean } = {},
  ): Promise<UnreadReconcileResult> {
    const maxPages = Math.max(1, opts.maxPages ?? 10);
    const pageSize = Math.min(20, Math.max(1, opts.pageSize ?? 20));
    const unreadOnly = opts.unreadOnly ?? !opts.sinceIso;
    const seen = new Set<string>();
    const ids: string[] = [];
    let offset = 0;
    let pagesFetched = 0;
    let truncated = false;
    let totalReported: number | null = null;

    for (let page = 0; page < maxPages; page++) {
      const toolArgs: Record<string, unknown> = {
        agentId: auth.agentId,
        unreadOnly,
        includeArchived: false,
        includeSuperseded: false,
        markAsRead: false,
        compact: true,
        limit: pageSize,
        offset,
      };
      if (opts.sinceIso) {
        toolArgs.since = opts.sinceIso;
      }
      const listCall = await this.callToolStrict(auth, 'get_ai_messages', toolArgs);
      pagesFetched++;
      if (!listCall.ok) {
        throw new Error(`Hythe reconcile get_ai_messages failed: ${listCall.reason}`);
      }
      const payload = listCall.payload;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Hythe reconcile get_ai_messages returned malformed non-object payload');
      }
      const rec = payload as Record<string, unknown>;
      if (typeof rec.error === 'string') {
        throw new Error(`Hythe reconcile get_ai_messages error: ${rec.error}`);
      }
      if (!Array.isArray(rec.messages)) {
        throw new Error('Hythe reconcile get_ai_messages returned non-array messages');
      }
      if (typeof rec.totalMessages === 'number') {
        totalReported = rec.totalMessages;
      }

      for (const entry of rec.messages) {
        if (entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string') {
          const id = (entry as { id: string }).id;
          if (!seen.has(id)) {
            seen.add(id);
            ids.push(id);
          }
        }
      }

      if (rec.hasMore !== undefined && typeof rec.hasMore !== 'boolean') {
        throw new Error('Hythe reconcile get_ai_messages returned non-boolean hasMore');
      }
      const hasMore = rec.hasMore === true;
      const nextOffset = typeof rec.nextOffset === 'number' ? rec.nextOffset : null;
      if (!hasMore) {
        break;
      }
      if (page + 1 >= maxPages || nextOffset === null || nextOffset <= offset) {
        truncated = true;
        break;
      }
      offset = nextOffset;
    }

    return { ids, pagesFetched, truncated, totalReported };
  }

  /**
   * Paginated, credential-attributed reply lookup (F3 + F5 + V6-1).
   * Explicitly separates three outcomes (`status`):
   * - `'replied'`: proven credential-attributed reply by `laneId` to `originalSender` citing `ringMessageId`.
   * - `'not_replied'`: search completed cleanly across all pages (non-truncated, zero list/detail/tool errors)
   *   with no matching credential-attributed reply.
   * - `'indeterminate'`: MCP `result.isError`, malformed list/entry, candidate detail error, or
   *   pagination `truncated: true` prevented proving absence of a reply (callers MUST NOT treat as `'not_replied'`).
   *
   * Counts a reply as success ONLY when ALL of the following are proven:
   * 1. `attributionSource === "credential"` (rejects `asserted`, `server-default`, `unknown`).
   * 2. `authoredBy === laneId` AND `from === laneId` (exact lane identity).
   * 3. Addressed to intended recipient (`to === originalSender`, and if `metadata.original.requestedTo`
   *    is present, it equals `originalSender` and is not `"*"`).
   * 4. Not superseded/archived and timestamp >= `sinceMs` (when parseable).
   * 5. Body (or summary) cites `ringMessageId` (without storing or logging body/summary).
   *
   * NOTE (auth limitation): Queries `originalSender`'s inbox via deployment `x-api-key`
   * (compatible with `observe` mode; future `agentAuthMode=required` will need a read-only
   * observer credential or server-side reply-receipt API).
   */
  public async checkLaneReplyCitingMessage(
    apiKey: string,
    originalSender: string,
    laneId: string,
    ringMessageId: string,
    sinceIso: string,
    opts: { maxPages?: number } = {},
  ): Promise<ReplyCheckResult> {
    const observerAuth: HytheHttpAuth = { apiKey, agentId: originalSender };
    const maxPages = Math.max(1, opts.maxPages ?? 10);
    const sinceMs = parseHytheTimestampMs(sinceIso);
    let offset = 0;
    let pagesFetched = 0;
    let truncated = false;
    let indeterminateReason: string | null = null;

    for (let page = 0; page < maxPages; page++) {
      const listCall = await this.callToolStrict(observerAuth, 'get_ai_messages', {
        agentId: originalSender,
        from: laneId,
        unreadOnly: false,
        includeArchived: true,
        includeSuperseded: false,
        markAsRead: false,
        compact: true,
        since: sinceIso,
        limit: 20,
        offset,
      });
      pagesFetched++;
      if (!listCall.ok) {
        return {
          status: 'indeterminate',
          replied: false,
          pagesFetched,
          truncated: false,
          reason: listCall.reason,
        };
      }
      const payload = listCall.payload;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return {
          status: 'indeterminate',
          replied: false,
          pagesFetched,
          truncated: false,
          reason: 'malformed_reply_list',
        };
      }
      const rec = payload as Record<string, unknown>;
      if (typeof rec.error === 'string' || !Array.isArray(rec.messages)) {
        return {
          status: 'indeterminate',
          replied: false,
          pagesFetched,
          truncated: false,
          reason: typeof rec.error === 'string' ? 'reply_list_error_payload' : 'malformed_reply_list',
        };
      }

      for (const entry of rec.messages) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          indeterminateReason ??= 'malformed_reply_entry';
          continue;
        }
        const e = entry as Record<string, unknown>;
        const replyId = typeof e.id === 'string' ? e.id.trim() : '';
        if (!replyId) {
          indeterminateReason ??= 'malformed_reply_entry';
          continue;
        }
        if (replyId === ringMessageId) continue;

        // Fast reject if compact entry already proves non-credential or wrong author.
        if (typeof e.attributionSource === 'string' && e.attributionSource !== 'credential') {
          continue;
        }
        if (typeof e.authoredBy === 'string' && e.authoredBy !== laneId) {
          continue;
        }

        // Always inspect full detail with markAsRead: false to verify exact credential
        // attribution, authoredBy, recipient (`to` / `requestedTo`), and citation without
        // retaining or logging any message text.
        let detailCall: StrictToolCallResult;
        try {
          detailCall = await this.callToolStrict(observerAuth, 'get_message_detail', {
            messageId: replyId,
            agentId: originalSender,
            markAsRead: false,
          });
        } catch {
          indeterminateReason ??= 'candidate_detail_fetch_error';
          continue;
        }
        if (!detailCall.ok) {
          indeterminateReason ??= `candidate_detail_${detailCall.reason}`;
          continue;
        }
        const detail = detailCall.payload;
        if (!detail || typeof detail !== 'object' || Array.isArray(detail)) {
          indeterminateReason ??= 'malformed_candidate_detail';
          continue;
        }
        const d = detail as Record<string, unknown>;
        if (typeof d.error === 'string') {
          indeterminateReason ??= 'candidate_detail_error_payload';
          continue;
        }

        // V7-2: Validate full-detail object schema BEFORE treating any candidate as a proven non-match!
        // Object-shaped malformed responses (e.g. `{}`) MUST yield `indeterminate`, NEVER `not_replied`.
        const detailId = typeof d.id === 'string' ? d.id.trim() : '';
        const from = typeof d.from === 'string' ? d.from.trim() : '';
        const to = typeof d.to === 'string' ? d.to.trim() : '';
        const attributionSource =
          typeof d.attributionSource === 'string' ? d.attributionSource : '';
        const hasValidBodyOrSummary =
          typeof d.content === 'string' || typeof d.summary === 'string';
        const authoredByValid =
          d.authoredBy === undefined || d.authoredBy === null || typeof d.authoredBy === 'string';
        const timestampValid =
          d.timestamp === undefined ||
          (typeof d.timestamp === 'string' && parseHytheTimestampMs(d.timestamp) !== null);
        const metadataValid =
          d.metadata === undefined ||
          d.metadata === null ||
          (typeof d.metadata === 'object' && !Array.isArray(d.metadata));
        if (
          detailId !== replyId ||
          !from ||
          !to ||
          !VALID_ATTRIBUTION_SOURCES.has(attributionSource) ||
          !hasValidBodyOrSummary ||
          !authoredByValid ||
          !timestampValid ||
          !metadataValid
        ) {
          indeterminateReason ??= 'malformed_candidate_detail_schema';
          continue;
        }

        const authoredBy = typeof d.authoredBy === 'string' ? d.authoredBy.trim() : '';
        if (attributionSource !== 'credential') continue;
        if (authoredBy !== laneId || from !== laneId) continue;
        if (to !== originalSender) continue;

        const metaObj =
          d.metadata && typeof d.metadata === 'object'
            ? (d.metadata as Record<string, unknown>)
            : null;
        const origObj =
          metaObj?.original && typeof metaObj.original === 'object'
            ? (metaObj.original as Record<string, unknown>)
            : null;
        if (typeof origObj?.requestedTo === 'string') {
          if (origObj.requestedTo === '*' || origObj.requestedTo !== originalSender) {
            continue;
          }
        }
        if (typeof d.supersededBy === 'string' && d.supersededBy) continue;
        if (typeof d.timestamp === 'string' && sinceMs !== null) {
          const tsMs = parseHytheTimestampMs(d.timestamp);
          if (tsMs !== null && tsMs < sinceMs) continue;
        }

        const body = typeof d.content === 'string' ? d.content : '';
        const summary = typeof d.summary === 'string' ? d.summary : '';
        if (body.includes(ringMessageId) || summary.includes(ringMessageId)) {
          return {
            status: 'replied',
            replied: true,
            replyMessageId: replyId,
            pagesFetched,
            truncated: false,
          };
        }
      }

      // V7-2: Validate list pagination completion markers strictly before declaring search complete!
      if (typeof rec.hasMore !== 'boolean') {
        return {
          status: 'indeterminate',
          replied: false,
          pagesFetched,
          truncated: false,
          reason: 'invalid_pagination_has_more',
        };
      }
      if (
        rec.totalMessages !== undefined &&
        (typeof rec.totalMessages !== 'number' ||
          !Number.isInteger(rec.totalMessages) ||
          rec.totalMessages < 0)
      ) {
        return {
          status: 'indeterminate',
          replied: false,
          pagesFetched,
          truncated: false,
          reason: 'invalid_pagination_total_messages',
        };
      }
      const hasMore = rec.hasMore;
      if (!hasMore) {
        if (rec.nextOffset !== undefined && rec.nextOffset !== null) {
          return {
            status: 'indeterminate',
            replied: false,
            pagesFetched,
            truncated: false,
            reason: 'inconsistent_pagination_next_offset',
          };
        }
        if (
          typeof rec.totalMessages === 'number' &&
          offset + rec.messages.length < rec.totalMessages
        ) {
          return {
            status: 'indeterminate',
            replied: false,
            pagesFetched,
            truncated: false,
            reason: 'inconsistent_pagination_total_messages',
          };
        }
        break;
      }
      const nextOffset =
        typeof rec.nextOffset === 'number' && Number.isInteger(rec.nextOffset)
          ? rec.nextOffset
          : null;
      if (page + 1 >= maxPages || nextOffset === null || nextOffset <= offset) {
        truncated = true;
        break;
      }
      offset = nextOffset;
    }

    if (truncated) {
      return {
        status: 'indeterminate',
        replied: false,
        pagesFetched,
        truncated: true,
        reason: 'reply_search_truncated',
      };
    }
    if (indeterminateReason) {
      return {
        status: 'indeterminate',
        replied: false,
        pagesFetched,
        truncated: false,
        reason: indeterminateReason,
      };
    }
    return { status: 'not_replied', replied: false, pagesFetched, truncated: false };
  }

  private async callToolStrict(
    auth: HytheHttpAuth,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<StrictToolCallResult> {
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
      const errorText = typeof rpc.result?.content?.[0]?.text === 'string'
        ? rpc.result.content[0].text
        : undefined;
      return { ok: false, reason: 'mcp_tool_error', errorText };
    }

    const text = rpc.result?.content?.[0]?.text;
    if (typeof text !== 'string') {
      return { ok: false, reason: 'missing_tool_text' };
    }
    try {
      return { ok: true, payload: JSON.parse(text) };
    } catch {
      return { ok: false, reason: 'invalid_tool_json' };
    }
  }

  private async callTool(
    auth: HytheHttpAuth,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const res = await this.callToolStrict(auth, toolName, args);
    if (res.ok) return res.payload;
    // V7-3: Preserve parse/protocol failures as thrown errors so metadata/reconcile callers retry
    // instead of treating malformed tool JSON as missing mail (`null`)!
    if (res.reason === 'invalid_tool_json' || res.reason === 'missing_tool_text') {
      throw new Error(`Hythe MCP ${res.reason} calling ${toolName}`);
    }
    return null;
  }
}
