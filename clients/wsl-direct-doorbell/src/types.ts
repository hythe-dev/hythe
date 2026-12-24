export type AttributionSource = 'credential' | 'asserted' | 'server-default' | 'unknown' | string;

export type DeliveryMode = 'codex-queue' | 'tmux-fallback' | 'claude-channel-unavailable';

export interface CodexQueueConfig {
  /** Exact Codex thread UUID or exact session name. Never uses --resume. */
  threadId: string;
  /** Path to codex executable (default: "codex"). */
  codexBin?: string;
  /** Optional remote app-server endpoint (`ws://`, `wss://`, `unix://`). */
  remote?: string;
  /** Optional CODEX_HOME override (useful for isolated testing). */
  codexHome?: string;
  /** Subprocess execution timeout in ms (default: 10000). */
  timeoutMs?: number;
}

export interface LaneConfig {
  /** Hythe agent ID for this lane (e.g. "doorbell-trial-claude"). */
  agentId: string;
  /** Delivery mechanism for this lane. */
  deliveryMode: DeliveryMode;
  /** Target tmux pane (required for tmux-fallback; optional metadata otherwise). */
  tmuxTarget: string;
  /** Whether this lane is enabled for WS subscription and ringing. */
  enabled: boolean;
  /** Expected tmux pane_current_command values (never bare shells). */
  expectedCommands: string[];
  /** True for permission-bypassing lanes (--dangerously-skip-permissions / --dangerously-bypass-approvals-and-sandbox). */
  permissionBypassing: boolean;
  /** True ONLY when the lane has an enforced read-and-reply-only sandbox/tool lock. */
  enforcedReadAndReplyOnly?: boolean;
  /** Configuration for deliveryMode === "codex-queue". */
  codexQueue?: CodexQueueConfig;
  /** Optional per-lane 0400/0600 agent credential key file (sent as x-hythe-agent-key). */
  agentKeyFile?: string;
  /** Optional custom limits suffix override (single-line, no secrets). */
  limitsText?: string;
}

export interface DoorbellConfig {
  /** Expected Hythe tenant ID (default: "default"). Checked pre-delivery and part of dedupe key. */
  tenantId: string;
  /** Message Hub WebSocket URL (e.g. "ws://100.122.194.64:3004"). No query params. */
  messageHubWsUrl: string;
  /** Hythe MCP HTTP base URL (e.g. "http://100.122.194.64:6174"). */
  hytheHttpUrl: string;
  /** Path to mode 0400/0600 base API key file (e.g. "~/.neural_api_key"). */
  apiKeyFile: string;
  /** tmux server socket name passed to `tmux -L <socket>` (production: "devfleet"). */
  tmuxSocket: string;
  /** Path to durable dedupe & reply-state JSON file (survives restarts). */
  dedupeFile: string;
  /** Path to off-switch sentinel file (if present, all deliveries are blocked). */
  offSwitchFile: string;
  /** Optional structured log file path (JSONL). Always logs to stdout when omitted. */
  logFile?: string;
  /** Allowlisted senders (default: ["claude-desktop-ws01", "grok"]). */
  allowedSenders: string[];
  /** Allowlisted message types (default: ["task", "query"]). */
  allowedMessageTypes: string[];
  /** Configured lanes (ALL current lanes disabled by default). */
  lanes: LaneConfig[];
  /** Max rings per hour per lane (default: 6). */
  maxRingsPerHourPerLane: number;
  /** Rate limit window in ms (default: 3600000). */
  rateLimitWindowMs: number;
  /** Maximum message age in ms to accept as fresh (default: 900000 = 15 min). */
  maxMessageAgeMs: number;
  /** Max allowed future clock skew in ms for message timestamps (default: 60000). */
  maxFutureSkewMs: number;
  /** Application heartbeat interval in ms (20000-25000; default: 22000). */
  heartbeatIntervalMs: number;
  /** Max wait in ms for `heartbeat.ack` after sending `heartbeat` before terminating & reconnecting (default: 8000). */
  heartbeatAckTimeoutMs: number;
  /** Wall-clock jump threshold in ms indicating computer sleep/suspend (default: 15000). */
  sleepJumpThresholdMs: number;
  /** Reconnect base delay in ms (default: 1000). */
  reconnectBaseMs: number;
  /** Reconnect max delay in ms (default: 30000). */
  reconnectMaxMs: number;
  /** Poll interval in ms while a ring is pending for a lane (default: 1500). */
  pendingPollIntervalMs: number;
  /** Maximum time in ms to hold a pending ring while busy/half-typed/approval-prompt/off-switch (default: 300000). */
  maxHoldMs: number;
  /** Pause in ms between `send-keys -l` and pre-Enter recheck + `Enter` (default: 120). */
  enterDelayMs: number;
  /** Post-delivery settle delay in ms before evaluating next queued ring (default: 250). */
  postDeliverDelayMs: number;
  /** HTTP request timeout in ms for Hythe MCP calls (default: 10000). */
  httpTimeoutMs: number;
  /** Timeout in ms to wait for the lane to reply on Hythe citing messageId before marking `no_reply` (default: 120000). */
  replyTimeoutMs: number;
  /** Poll interval in ms for checking whether an awaiting_reply ring received a reply on Hythe (default: 5000). */
  replyPollIntervalMs: number;
}

/** Strict metadata-only view of a Hythe message. Content/previews are NEVER stored here. */
export interface HytheMessageMetadata {
  messageId: string;
  tenantId: string | null;
  from: string;
  authoredBy: string;
  to: string;
  messageType: string;
  priority: string;
  attributionSource: AttributionSource;
  timestamp: string;
  readAt: string | null;
  /** `metadata.original.requestedTo` — must equal `to` (not null, not "*") for direct sends. */
  requestedTo: string | null;
  /** `metadata.original.requestedFrom` — must equal `authoredBy` for direct unforwarded sends. */
  requestedFrom: string | null;
  supersededBy: string | null;
  archivedAt: string | null;
  /** Deterministically verified non-archived & non-superseded active state. */
  isActive: boolean | null;
}

export interface GateDecision {
  allowed: boolean;
  reason: string;
  sender?: string;
}

export type PaneVerdict =
  | 'idle'
  | 'busy'
  | 'half_typed_input'
  | 'approval_prompt'
  | 'dead_pane'
  | 'bare_shell'
  | 'unexpected_command'
  | 'copy_mode'
  | 'pane_missing'
  | 'tmux_error';

export interface PaneInspection {
  verdict: PaneVerdict;
  detail: string;
  command?: string;
  paneDead?: boolean;
  ghostTextDetected?: boolean;
}

export type DedupeStatus =
  | 'in_progress'
  | 'unclear'
  | 'awaiting_reply'
  | 'replied'
  | 'no_reply';

export interface DedupeRecord {
  key: string;
  tenantId: string;
  laneId: string;
  messageId: string;
  sender: string;
  status: DedupeStatus;
  updatedAt: number;
  deliveredAt?: number;
  replyMessageId?: string;
  repliedAt?: number;
  reason?: string;
}

export interface PendingRing {
  messageId: string;
  tenantId: string;
  laneId: string;
  sender: string;
  messageType: string;
  line: string;
  enqueuedAt: number;
  source: 'ws' | 'catchup' | 'buffered';
  lastBlockedReason?: string;
}

export type DeliveryOutcome =
  | { status: 'delivered'; detail: string; ghostTextDetected?: boolean }
  | { status: 'hold'; reason: PaneVerdict; detail: string }
  | { status: 'refuse'; reason: string; detail: string; command?: string; paneDead?: boolean }
  | { status: 'unclear'; reason: string; detail: string };
