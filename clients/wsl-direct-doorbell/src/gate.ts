import { ASK_TOMAS_FIRST_LIMITS, READ_AND_REPLY_ONLY_LIMITS } from './config.js';
import type { DoorbellConfig, GateDecision, HytheMessageMetadata, LaneConfig } from './types.js';

const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:-]+$/;

/**
 * Parses Hythe timestamps (`YYYY-MM-DD HH:MM:SS` UTC SQLite format or ISO-8601).
 * Returns epoch ms or null if unparseable (fail closed).
 */
export function parseHytheTimestampMs(raw: string): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  // SQLite datetime('now') produces "YYYY-MM-DD HH:MM:SS" in UTC without Z.
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)) {
    const ms = Date.parse(trimmed.replace(' ', 'T') + 'Z');
    return Number.isFinite(ms) ? ms : null;
  }
  // Require explicit timezone (Z or +/-HH:MM) for ISO-8601 strings so local timezone never skews freshness.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * Strict Pre-Delivery Ring Gate (Exchange 2).
 * Rings ONLY if ALL 7 conditions are deterministically verified; fails closed if any
 * check fails or cannot be determined:
 * 1. Tenant matches configured `tenantId` (must be explicitly known).
 * 2. Target lane is allowlisted & enabled and `to === lane.agentId`.
 * 3. Credential-proven allowed sender (`attributionSource === "credential"`, `authoredBy` in allowlist, agrees with `from`).
 * 4. `messageType` is `"task"` or `"query"` (never `"response"`, `"info"`, etc.).
 * 5. Sent directly (not broadcast, not capability-routed, not forwarded):
 *    `metadata.original.requestedTo === lane.agentId` (non-null, !== "*") and `requestedFrom === authoredBy`.
 * 6. Fresh: timestamp parseable, `now - sentAt <= maxMessageAgeMs`, and not future-skewed beyond `maxFutureSkewMs`.
 * 7. Still active: not superseded (`supersededBy === null`), not archived (`archivedAt === null`),
 *    and active status deterministically confirmed (`isActive === true`).
 */
export function evaluateRingGate(
  cfg: DoorbellConfig,
  lane: LaneConfig | undefined,
  meta: HytheMessageMetadata,
  nowMs: number = Date.now(),
): GateDecision {
  if (!lane || !lane.enabled) {
    return { allowed: false, reason: 'lane_not_allowlisted' };
  }

  if (!meta.messageId || !SAFE_TOKEN_RE.test(meta.messageId)) {
    return { allowed: false, reason: 'invalid_message_id' };
  }

  // 1. Tenant check (fail closed if tenant cannot be determined)
  if (!meta.tenantId || meta.tenantId !== cfg.tenantId) {
    return { allowed: false, reason: 'tenant_mismatch_or_unknown' };
  }

  // 2. Target lane check
  if (meta.to !== lane.agentId) {
    return { allowed: false, reason: 'recipient_mismatch' };
  }

  // 3. Credential-proven allowed sender
  if (meta.attributionSource !== 'credential') {
    return { allowed: false, reason: 'unproven_sender' };
  }

  const authoredBy = (meta.authoredBy || '').trim();
  const from = (meta.from || '').trim();
  if (!authoredBy || !SAFE_TOKEN_RE.test(authoredBy)) {
    return { allowed: false, reason: 'invalid_sender' };
  }
  if (from && from !== authoredBy) {
    return { allowed: false, reason: 'sender_mismatch' };
  }
  if (!cfg.allowedSenders.includes(authoredBy)) {
    return { allowed: false, reason: 'sender_not_allowlisted' };
  }

  // 4. Allowed messageType (task or query ONLY)
  if (
    (meta.messageType !== 'task' && meta.messageType !== 'query') ||
    !cfg.allowedMessageTypes.includes(meta.messageType)
  ) {
    return { allowed: false, reason: 'message_type_not_allowed' };
  }

  // 5. Sent directly (not broadcast, not capability-routed, not forwarded; fail closed if absent)
  if (!meta.requestedTo || meta.requestedTo === '*' || meta.requestedTo !== lane.agentId) {
    return { allowed: false, reason: 'not_direct_message' };
  }
  if (!meta.requestedFrom || meta.requestedFrom !== authoredBy) {
    return { allowed: false, reason: 'forwarded_or_sender_unverified' };
  }

  // 6. Freshness check (fail closed if timestamp missing or unparseable)
  const sentAtMs = parseHytheTimestampMs(meta.timestamp);
  if (sentAtMs === null) {
    return { allowed: false, reason: 'invalid_timestamp' };
  }
  if (nowMs - sentAtMs > cfg.maxMessageAgeMs) {
    return { allowed: false, reason: 'stale_message' };
  }
  if (sentAtMs - nowMs > cfg.maxFutureSkewMs) {
    return { allowed: false, reason: 'future_timestamp' };
  }

  // 7. Still active (not superseded, not archived, deterministically confirmed active)
  if (meta.supersededBy !== null) {
    return { allowed: false, reason: 'message_superseded' };
  }
  if (meta.archivedAt !== null) {
    return { allowed: false, reason: 'message_archived' };
  }
  if (meta.isActive !== true) {
    return { allowed: false, reason: 'active_status_unverified' };
  }

  return { allowed: true, reason: 'allowed', sender: authoredBy };
}

/**
 * Builds the fixed single-line ring text delivered to the lane.
 * Contains ONLY messageId, sender, "read it on Hythe, reply on Hythe", and lane limits.
 * Instructs the lane to cite the messageId in its Hythe reply so success can be verified.
 * NEVER contains any message content or preview.
 */
export function formatRingLine(lane: LaneConfig, messageId: string, sender: string): string {
  if (!SAFE_TOKEN_RE.test(messageId)) {
    throw new Error('Refusing to format ring line with unsafe messageId');
  }
  if (!SAFE_TOKEN_RE.test(sender)) {
    throw new Error('Refusing to format ring line with unsafe sender');
  }

  const limits = (
    lane.deliveryMode === 'claude-channel'
      ? READ_AND_REPLY_ONLY_LIMITS
      : (lane.limitsText ??
        (lane.permissionBypassing ? ASK_TOMAS_FIRST_LIMITS : READ_AND_REPLY_ONLY_LIMITS))
  )
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const line = `[HYTHE RING] messageId=${messageId} from=${sender} — read it on Hythe, reply on Hythe citing ${messageId}. ${limits}`;
  if (/[\r\n\x00-\x1f\x7f]/.test(line)) {
    throw new Error('Formatted ring line must be a single control-free line');
  }
  return line;
}
