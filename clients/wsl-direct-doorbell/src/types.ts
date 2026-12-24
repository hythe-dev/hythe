export type AttributionSource = 'credential' | 'asserted' | 'server-default' | 'unknown' | string;

/**
 * Supported delivery mechanisms (Rev 4):
 * - `codex-queue`: native `codex queue --thread <THREAD> --message <TEXT>` (NEVER `--resume`).
 * - `claude-channel`: native Claude Code MCP channel server (`notifications/claude/channel`,
 *   no permission relay, mutual-HMAC + OS `/proc` per-launch restricted-session lineage binding).
 * - `unavailable`: fail-closed placeholder for lanes without a verified safe push mechanism.
 *
 * NOTE (F1): `tmux-fallback` / tmux typing delivery has been REMOVED entirely because
 * the PTY check-to-Enter race cannot be closed and aborted input can remain in the buffer.
 */
export type DeliveryMode = 'codex-queue' | 'claude-channel' | 'unavailable';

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

export interface TrialBundlePaths {
  settingsFile: string;
  mcpConfigFile: string;
  launchScriptFile: string;
}

export interface ClaudeChannelConfig {
  /**
   * Owner-only (`0600` in `0700` dir) Unix domain socket path exposed by the
   * `hythe-doorbell-channel` MCP server running as a verified child of the restricted session.
   * Placed under `~/.local/state/hythe-wsl-direct-doorbell/channels/` (NOT `/tmp`) so
   * `PrivateTmp=true` in the systemd unit does not hide it.
   */
  socketPath: string;
  /**
   * Mode `0600` non-symlink per-launch binding record owned and written by the trusted
   * `trial-launcher` supervisor when it spawns the restricted session, and deleted on exit.
   * Contains the ephemeral `launchId`, 256-bit `sessionSecret` (for mutual HMAC),
   * `sessionPid`, `sessionStartTimeTicks`, `expectedSessionExe`, `socketPath`, and `trialBundleHash`.
   */
  bindingRecordFile: string;
  /** Paths to the restricted trial lane bundle validated before startup and on every delivery. */
  trialBundle: TrialBundlePaths;
  /**
   * Optional expected realpath of the restricted session executable (defaults to resolving
   * `claude` on PATH if omitted; tests pin `process.execPath` for fake-host lineage tests).
   */
  expectedSessionExe?: string;
  /** Request timeout in ms for local Unix socket calls (default: 5000). */
  timeoutMs?: number;
}

export interface LaneConfig {
  /** Hythe agent ID for this lane (e.g. "doorbell-trial-claude"). */
  agentId: string;
  /** Delivery mechanism for this lane (tmux typing is NOT supported). */
  deliveryMode: DeliveryMode;
  /** Informational tmux target metadata (NEVER typed into; read-only diagnostics only). */
  tmuxTarget: string;
  /** Whether this lane is enabled for WS subscription and ringing. */
  enabled: boolean;
  /** Expected foreground process command names (informational / read-only pane inspector). */
  expectedCommands: string[];
  /** True for permission-bypassing lanes (--dangerously-skip-permissions / --dangerously-bypass-approvals-and-sandbox). */
  permissionBypassing: boolean;
  /** True ONLY when the lane requires a validated restricted trial bundle + per-launch lineage binding. */
  enforcedReadAndReplyOnly?: boolean;
  /** Configuration for deliveryMode === "codex-queue". */
  codexQueue?: CodexQueueConfig;
  /** Configuration for deliveryMode === "claude-channel". */
  claudeChannel?: ClaudeChannelConfig;
  /** Optional per-lane 0400/0600 agent credential key file (sent as x-hythe-agent-key). */
  agentKeyFile?: string;
  /** Optional custom limits suffix override (single-line, no secrets; ignored by claude-channel which enforces canonical limits). */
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
  /** Informational tmux socket name for read-only diagnostics (never typed into). */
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
  /** Configured lanes (ALL lanes disabled by default). */
  lanes: LaneConfig[];
  /** Max rings per hour per lane (default: 6). */
  maxRingsPerHourPerLane: number;
  /** Rate limit window in ms (default: 3600000). */
  rateLimitWindowMs: number;
  /** Maximum message age in ms to accept as fresh (default: 900000 = 15 min; capped at 7 days). */
  maxMessageAgeMs: number;
  /** Max allowed future clock skew in ms for message timestamps (default: 60000; capped at 5 min). */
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
  /** Maximum time in ms to hold a pending ring while held/off-switch (default: 300000). */
  maxHoldMs: number;
  /** Post-delivery settle delay in ms before evaluating next queued ring (default: 250). */
  postDeliverDelayMs: number;
  /** HTTP request timeout in ms for Hythe MCP calls (default: 10000). */
  httpTimeoutMs: number;
  /** Timeout in ms to wait for the lane to reply on Hythe citing messageId before marking `no_reply` (default: 600000 = 10 min). */
  replyTimeoutMs: number;
  /** Window in ms after delivery during which a valid late reply still upgrades `no_reply` -> `replied` without resending (default: 3600000 = 60 min). */
  lateReplyWatchMs: number;
  /** Poll interval in ms for checking whether an awaiting_reply/watchable ring received a reply on Hythe (default: 5000). */
  replyPollIntervalMs: number;
  /** Max retries for transient `getMessageMetadata` failures before giving up (default: 5). */
  maxMetadataFetchRetries: number;
  /** Base backoff in ms for metadata fetch retries (default: 500). */
  metadataRetryBaseMs: number;
  /** Max backoff in ms for metadata fetch retries (default: 10000). */
  metadataRetryMaxMs: number;
  /** Max retries for transient connect-time reconcile/`whoami` failures while connected (default: 5). */
  maxReconcileRetries: number;
  /** Base backoff in ms for connect-time reconcile retries (default: 500). */
  reconcileRetryBaseMs: number;
  /** Max backoff in ms for connect-time reconcile retries (default: 10000). */
  reconcileRetryMaxMs: number;
  /** Max 20-message pages to read in a single connect-time reconciliation pass (default: 10 = 200 msgs). */
  maxReconcilePages: number;
  /** Max 20-message pages to search per reply-lookup pass while awaiting_reply (default: 10 = 200 msgs). */
  maxReplySearchPages: number;
  /** Soft capacity threshold for pruning already-stale replied/no_reply dedupe entries (default: 10000). */
  dedupeMaxEntries: number;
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
  lateReply?: boolean;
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

export interface DeliveryContext {
  tenantId: string;
  messageId: string;
  sender: string;
}

export type DeliveryOutcome =
  | { status: 'delivered'; detail: string }
  | { status: 'hold'; reason: string; detail: string }
  | { status: 'refuse'; reason: string; detail: string; command?: string; paneDead?: boolean }
  | { status: 'unclear'; reason: string; detail: string };
