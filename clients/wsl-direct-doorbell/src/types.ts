export type AttributionSource = 'credential' | 'asserted' | 'server-default' | 'unknown' | string;

export interface LaneConfig {
  /** Hythe agent ID for this lane (e.g. "claude-hythe"). */
  agentId: string;
  /** Target tmux pane (e.g. "claude-hythe:0.0"). */
  tmuxTarget: string;
  /** Whether this lane is enabled for WS subscription and ringing. */
  enabled: boolean;
  /** Expected tmux pane_current_command values (never bare shells). */
  expectedCommands: string[];
  /** True for permission-bypassing lanes (codex-*, agy-hythe, claude-hythe with ccy). */
  permissionBypassing: boolean;
  /** Optional per-lane 0400/0600 agent credential key file (sent as x-hythe-agent-key). */
  agentKeyFile?: string;
  /** Optional custom limits suffix override (single-line, no secrets). */
  limitsText?: string;
}

export interface DoorbellConfig {
  /** Message Hub WebSocket URL (e.g. "ws://100.122.194.64:3004"). No query params. */
  messageHubWsUrl: string;
  /** Hythe MCP HTTP base URL (e.g. "http://100.122.194.64:6174"). */
  hytheHttpUrl: string;
  /** Path to mode 0400/0600 base API key file (e.g. "~/.neural_api_key"). */
  apiKeyFile: string;
  /** tmux server socket name passed to `tmux -L <socket>` (production: "devfleet"). */
  tmuxSocket: string;
  /** Path to durable dedupe JSON file (survives restarts). */
  dedupeFile: string;
  /** Path to off-switch sentinel file (if present, all deliveries are blocked). */
  offSwitchFile: string;
  /** Optional structured log file path (JSONL). Always logs to stdout when omitted. */
  logFile?: string;
  /** Allowlisted senders (default: ["claude-desktop-ws01", "grok"]). */
  allowedSenders: string[];
  /** Allowlisted message types (default: ["task", "query"]). */
  allowedMessageTypes: string[];
  /** Configured lanes (first set enabled, later set disabled by default). */
  lanes: LaneConfig[];
  /** Max rings per hour per lane (default: 6). */
  maxRingsPerHourPerLane: number;
  /** Rate limit window in ms (default: 3600000). */
  rateLimitWindowMs: number;
  /** Application heartbeat interval in ms (20000-25000; default: 22000). */
  heartbeatIntervalMs: number;
  /** Reconnect base delay in ms (default: 1000). */
  reconnectBaseMs: number;
  /** Reconnect max delay in ms (default: 30000). */
  reconnectMaxMs: number;
  /** Poll interval in ms while a ring is pending for a lane (default: 1500). */
  pendingPollIntervalMs: number;
  /** Maximum time in ms to hold a pending ring while busy/half-typed/off-switch (default: 300000). */
  maxHoldMs: number;
  /** Pause in ms between `send-keys -l` and `Enter` (default: 120). */
  enterDelayMs: number;
  /** Post-delivery settle delay in ms before evaluating next queued ring (default: 250). */
  postDeliverDelayMs: number;
  /** HTTP request timeout in ms for Hythe MCP calls (default: 10000). */
  httpTimeoutMs: number;
  /** Whether to run one catch-up inbox read on initial startup connect (default: false; reconnect always runs 1). */
  catchUpOnInitialConnect: boolean;
}

/** Strict metadata-only view of a Hythe message. Content/previews are NEVER stored here. */
export interface HytheMessageMetadata {
  messageId: string;
  from: string;
  authoredBy: string;
  to: string;
  messageType: string;
  priority: string;
  attributionSource: AttributionSource;
  timestamp: string;
  readAt: string | null;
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

export interface PendingRing {
  messageId: string;
  laneId: string;
  sender: string;
  messageType: string;
  line: string;
  enqueuedAt: number;
  source: 'ws' | 'catchup';
  lastBlockedReason?: string;
}
