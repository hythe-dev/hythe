import { ASK_TOMAS_FIRST_LIMITS, READ_AND_REPLY_ONLY_LIMITS } from './config.js';
import type { DoorbellConfig, GateDecision, HytheMessageMetadata, LaneConfig } from './types.js';

const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:-]+$/;

/**
 * Strict Ring Gate: rings ONLY if ALL conditions hold:
 * 1. Target lane is allowlisted and enabled.
 * 2. Message recipient matches target lane.
 * 3. Sender (`authoredBy` / `from`) is allowlisted (and both agree when both present).
 * 4. `attributionSource === "credential"`.
 * 5. `messageType` is `"task"` or `"query"` (never `"response"`, `"info"`, etc.).
 */
export function evaluateRingGate(
  cfg: DoorbellConfig,
  lane: LaneConfig | undefined,
  meta: HytheMessageMetadata,
): GateDecision {
  if (!lane || !lane.enabled) {
    return { allowed: false, reason: 'lane_not_allowlisted' };
  }

  if (!meta.messageId || !SAFE_TOKEN_RE.test(meta.messageId)) {
    return { allowed: false, reason: 'invalid_message_id' };
  }

  if (meta.to !== lane.agentId) {
    return { allowed: false, reason: 'recipient_mismatch' };
  }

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

  if (
    (meta.messageType !== 'task' && meta.messageType !== 'query') ||
    !cfg.allowedMessageTypes.includes(meta.messageType)
  ) {
    return { allowed: false, reason: 'message_type_not_allowed' };
  }

  return { allowed: true, reason: 'allowed', sender: authoredBy };
}

/**
 * Builds the fixed single-line ring text typed into the lane's tmux pane.
 * Contains ONLY messageId, sender, "read it on Hythe, reply on Hythe", and lane limits.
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
    lane.limitsText ??
    (lane.permissionBypassing ? ASK_TOMAS_FIRST_LIMITS : READ_AND_REPLY_ONLY_LIMITS)
  )
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const line = `[HYTHE RING] messageId=${messageId} from=${sender} — read it on Hythe, reply on Hythe. ${limits}`;
  if (/[\r\n\x00-\x1f\x7f]/.test(line)) {
    throw new Error('Formatted ring line must be a single control-free line');
  }
  return line;
}
