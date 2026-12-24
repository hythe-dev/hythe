import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHomePath } from './secrets.js';
import { loadAndVerifyTrialLaneBundle } from './trial-enforcement.js';
import type { DoorbellConfig, LaneConfig } from './types.js';

export const BARE_SHELL_COMMANDS = new Set([
  'bash',
  'sh',
  'zsh',
  'dash',
  'fish',
  'ash',
  'csh',
  'tcsh',
  'ksh',
  'login',
  'su',
  'sudo',
]);

export const DEFAULT_ALLOWED_SENDERS = ['claude-desktop-ws01', 'grok'];
export const DEFAULT_ALLOWED_MESSAGE_TYPES = ['task', 'query'];

/** Upper bound on freshness window (7 days) so dedupe retention strictly dominates eligibility (F7). */
export const MAX_ALLOWED_MESSAGE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Upper bound on future clock skew (5 minutes). */
export const MAX_ALLOWED_FUTURE_SKEW_MS = 5 * 60 * 1000;

export const ASK_TOMAS_FIRST_LIMITS =
  'Limits: ask Tomas first before installs/restarts/merges/deletes, Pavilion/n8n changes, external sends/posts, sudo, or printing secrets.';

export const READ_AND_REPLY_ONLY_LIMITS =
  'Limits: read-and-reply trial lane (no shell, no file writes); cite messageId in your Hythe reply.';

/**
 * Default lane table (Rev 4 safety baseline):
 * - tmux typing delivery has been REMOVED entirely (F1).
 * - ALL 8 lanes (including all 7 current WS01 lanes AND `doorbell-trial-claude`) are
 *   DISABLED by default (`enabled: false`).
 * - `doorbell-trial-claude` uses native `claude-channel` bound to a supervisor-owned
 *   per-launch `bindingRecordFile` (ephemeral mutual HMAC + Linux `/proc` restricted-session
 *   lineage verification) and owner-only Unix socket outside `/tmp`.
 * - Codex lanes use `codex-queue` (NEVER `--resume`).
 * - Permission-bypassing Claude lanes and `agy-hythe` are `unavailable`.
 */
export const DEFAULT_LANES: LaneConfig[] = [
  {
    agentId: 'doorbell-trial-claude',
    deliveryMode: 'claude-channel',
    tmuxTarget: 'doorbell-trial:0.0',
    enabled: false,
    expectedCommands: ['claude'],
    permissionBypassing: false,
    enforcedReadAndReplyOnly: true,
    agentKeyFile: '~/.config/hythe/credentials/doorbell-trial-claude.key',
    claudeChannel: {
      socketPath: '~/.local/state/hythe-wsl-direct-doorbell/channels/doorbell-trial-claude.sock',
      bindingRecordFile:
        '~/.local/state/hythe-wsl-direct-doorbell/channels/doorbell-trial-claude.launch.json',
      trialBundle: {
        settingsFile: '~/.config/hythe/doorbell-trial/settings.json',
        mcpConfigFile: '~/.config/hythe/doorbell-trial/mcp-config.json',
        launchScriptFile: '~/.config/hythe/doorbell-trial/launch-trial-lane.sh',
      },
      timeoutMs: 5_000,
    },
    limitsText: READ_AND_REPLY_ONLY_LIMITS,
  },
  // Existing WS01 lanes — ALL disabled by default
  {
    agentId: 'claude-hythe',
    deliveryMode: 'unavailable',
    tmuxTarget: 'claude-hythe:0.0',
    enabled: false,
    expectedCommands: ['claude'],
    permissionBypassing: true,
  },
  {
    agentId: 'codex-hythe',
    deliveryMode: 'codex-queue',
    tmuxTarget: 'codex-hythe:0.0',
    enabled: false,
    expectedCommands: ['codex'],
    permissionBypassing: true,
    codexQueue: { threadId: 'REPLACE_WITH_VERIFIED_CODEX_THREAD_UUID' },
  },
  {
    agentId: 'agy-hythe',
    deliveryMode: 'unavailable',
    tmuxTarget: 'agy-hythe:0.0',
    enabled: false,
    expectedCommands: ['agy'],
    permissionBypassing: true,
  },
  {
    agentId: 'claude-portal',
    deliveryMode: 'unavailable',
    tmuxTarget: 'claude-portal:0.0',
    enabled: false,
    expectedCommands: ['claude'],
    permissionBypassing: true,
    limitsText: `Limits: read-and-reply only; ${ASK_TOMAS_FIRST_LIMITS.replace(/^Limits:\s*/i, '')}`,
  },
  {
    agentId: 'codex-portal',
    deliveryMode: 'codex-queue',
    tmuxTarget: 'codex-portal:0.0',
    enabled: false,
    expectedCommands: ['codex'],
    permissionBypassing: true,
    codexQueue: { threadId: 'REPLACE_WITH_VERIFIED_CODEX_THREAD_UUID' },
    limitsText: `Limits: read-and-reply only; ${ASK_TOMAS_FIRST_LIMITS.replace(/^Limits:\s*/i, '')}`,
  },
  {
    agentId: 'claude-ascend',
    deliveryMode: 'unavailable',
    tmuxTarget: 'ascend-site:0.0',
    enabled: false,
    expectedCommands: ['claude'],
    permissionBypassing: true,
    limitsText: `Limits: read-and-reply only; ${ASK_TOMAS_FIRST_LIMITS.replace(/^Limits:\s*/i, '')}`,
  },
  {
    agentId: 'codex-ascend',
    deliveryMode: 'codex-queue',
    tmuxTarget: 'ascend-site:1.0',
    enabled: false,
    expectedCommands: ['codex'],
    permissionBypassing: false,
    codexQueue: { threadId: 'REPLACE_WITH_VERIFIED_CODEX_THREAD_UUID' },
    limitsText: READ_AND_REPLY_ONLY_LIMITS,
  },
];

const SAFE_ID_RE = /^[A-Za-z0-9_.:-]+$/;

export function defaultStateDir(): string {
  return path.join(os.homedir(), '.local', 'state', 'hythe-wsl-direct-doorbell');
}

export function loadConfigFile(configPath: string): DoorbellConfig {
  const resolved = path.resolve(expandHomePath(configPath));
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8')) as Partial<DoorbellConfig>;
  return normalizeConfig(raw);
}

export function normalizeConfig(raw: Partial<DoorbellConfig>): DoorbellConfig {
  const stateDir = defaultStateDir();
  const normalizeLane = (lane: LaneConfig): LaneConfig => ({
    ...lane,
    agentKeyFile: lane.agentKeyFile ? expandHomePath(lane.agentKeyFile) : undefined,
    expectedCommands: [...lane.expectedCommands],
    codexQueue: lane.codexQueue ? { ...lane.codexQueue } : undefined,
    claudeChannel: lane.claudeChannel
      ? {
          ...lane.claudeChannel,
          socketPath: expandHomePath(lane.claudeChannel.socketPath),
          bindingRecordFile: expandHomePath(lane.claudeChannel.bindingRecordFile),
          expectedSessionExe: lane.claudeChannel.expectedSessionExe
            ? expandHomePath(lane.claudeChannel.expectedSessionExe)
            : undefined,
          trialBundle: {
            settingsFile: expandHomePath(lane.claudeChannel.trialBundle.settingsFile),
            mcpConfigFile: expandHomePath(lane.claudeChannel.trialBundle.mcpConfigFile),
            launchScriptFile: expandHomePath(lane.claudeChannel.trialBundle.launchScriptFile),
          },
        }
      : undefined,
  });

  const cfg: DoorbellConfig = {
    tenantId: raw.tenantId ?? 'default',
    messageHubWsUrl: raw.messageHubWsUrl ?? 'ws://100.122.194.64:3004',
    hytheHttpUrl: raw.hytheHttpUrl ?? 'http://100.122.194.64:6174',
    apiKeyFile: expandHomePath(raw.apiKeyFile ?? '~/.neural_api_key'),
    tmuxSocket: raw.tmuxSocket ?? 'devfleet',
    dedupeFile: expandHomePath(raw.dedupeFile ?? path.join(stateDir, 'dedupe.json')),
    offSwitchFile: expandHomePath(raw.offSwitchFile ?? path.join(stateDir, 'OFF')),
    logFile: raw.logFile ? expandHomePath(raw.logFile) : undefined,
    allowedSenders: raw.allowedSenders ? [...raw.allowedSenders] : [...DEFAULT_ALLOWED_SENDERS],
    allowedMessageTypes: raw.allowedMessageTypes
      ? [...raw.allowedMessageTypes]
      : [...DEFAULT_ALLOWED_MESSAGE_TYPES],
    lanes: raw.lanes ? raw.lanes.map(normalizeLane) : DEFAULT_LANES.map(normalizeLane),
    maxRingsPerHourPerLane: raw.maxRingsPerHourPerLane ?? 6,
    rateLimitWindowMs: raw.rateLimitWindowMs ?? 3_600_000,
    maxMessageAgeMs: raw.maxMessageAgeMs ?? 900_000,
    maxFutureSkewMs: raw.maxFutureSkewMs ?? 60_000,
    heartbeatIntervalMs: raw.heartbeatIntervalMs ?? 22_000,
    heartbeatAckTimeoutMs: raw.heartbeatAckTimeoutMs ?? 8_000,
    sleepJumpThresholdMs: raw.sleepJumpThresholdMs ?? 15_000,
    reconnectBaseMs: raw.reconnectBaseMs ?? 1_000,
    reconnectMaxMs: raw.reconnectMaxMs ?? 30_000,
    pendingPollIntervalMs: raw.pendingPollIntervalMs ?? 1_500,
    maxHoldMs: raw.maxHoldMs ?? 300_000,
    postDeliverDelayMs: raw.postDeliverDelayMs ?? 250,
    httpTimeoutMs: raw.httpTimeoutMs ?? 10_000,
    replyTimeoutMs: raw.replyTimeoutMs ?? 600_000,
    lateReplyWatchMs: raw.lateReplyWatchMs ?? 3_600_000,
    replyPollIntervalMs: raw.replyPollIntervalMs ?? 5_000,
    maxMetadataFetchRetries: raw.maxMetadataFetchRetries ?? 5,
    metadataRetryBaseMs: raw.metadataRetryBaseMs ?? 500,
    metadataRetryMaxMs: raw.metadataRetryMaxMs ?? 10_000,
    maxReconcileRetries: raw.maxReconcileRetries ?? 5,
    reconcileRetryBaseMs: raw.reconcileRetryBaseMs ?? 500,
    reconcileRetryMaxMs: raw.reconcileRetryMaxMs ?? 10_000,
    maxReconcilePages: raw.maxReconcilePages ?? 10,
    maxReplySearchPages: raw.maxReplySearchPages ?? 10,
    dedupeMaxEntries: raw.dedupeMaxEntries ?? 10_000,
  };

  validateConfig(cfg);
  return cfg;
}

export function validateConfig(cfg: DoorbellConfig): void {
  if (!cfg.tenantId || !SAFE_ID_RE.test(cfg.tenantId)) {
    throw new Error(`Invalid tenantId: ${cfg.tenantId}`);
  }

  const wsUrl = new URL(cfg.messageHubWsUrl);
  if (wsUrl.protocol !== 'ws:' && wsUrl.protocol !== 'wss:') {
    throw new Error(`messageHubWsUrl must use ws: or wss: (got ${wsUrl.protocol})`);
  }
  if (wsUrl.search) {
    throw new Error('messageHubWsUrl must not include query parameters; use auth headers only');
  }

  const httpUrl = new URL(cfg.hytheHttpUrl);
  if (httpUrl.protocol !== 'http:' && httpUrl.protocol !== 'https:') {
    throw new Error(`hytheHttpUrl must use http: or https: (got ${httpUrl.protocol})`);
  }
  if (httpUrl.search) {
    throw new Error('hytheHttpUrl must not include query parameters');
  }

  if (!cfg.tmuxSocket || !SAFE_ID_RE.test(cfg.tmuxSocket)) {
    throw new Error('tmuxSocket must be a safe identifier');
  }

  if (cfg.allowedSenders.length === 0) {
    throw new Error('allowedSenders must not be empty');
  }

  for (const mt of cfg.allowedMessageTypes) {
    if (mt !== 'task' && mt !== 'query') {
      throw new Error(`allowedMessageTypes may only include "task" or "query" (got "${mt}")`);
    }
  }
  if (cfg.allowedMessageTypes.length === 0) {
    throw new Error('allowedMessageTypes must include at least one of "task" or "query"');
  }

  const seenLanes = new Set<string>();
  for (const lane of cfg.lanes) {
    if (!lane.agentId || !SAFE_ID_RE.test(lane.agentId)) {
      throw new Error(`Invalid lane agentId: ${lane.agentId}`);
    }
    if (seenLanes.has(lane.agentId)) {
      throw new Error(`Duplicate lane agentId: ${lane.agentId}`);
    }
    seenLanes.add(lane.agentId);

    const modeRaw = lane.deliveryMode as string;
    if (modeRaw === 'tmux-fallback') {
      throw new Error(
        `Lane ${lane.agentId}: deliveryMode "tmux-fallback" has been removed (PTY check-to-Enter race cannot be closed; use native claude-channel or codex-queue)`,
      );
    }
    if (
      lane.deliveryMode !== 'codex-queue' &&
      lane.deliveryMode !== 'claude-channel' &&
      lane.deliveryMode !== 'unavailable'
    ) {
      throw new Error(`Unsupported deliveryMode "${modeRaw}" for lane ${lane.agentId}`);
    }

    if (lane.enabled && lane.deliveryMode === 'unavailable') {
      throw new Error(`Lane ${lane.agentId} cannot be enabled while deliveryMode is "unavailable"`);
    }

    if (lane.enabled && lane.deliveryMode === 'claude-channel') {
      if (lane.permissionBypassing) {
        throw new Error(
          `Lane ${lane.agentId} cannot enable claude-channel while permissionBypassing is true`,
        );
      }
      if (!lane.enforcedReadAndReplyOnly) {
        throw new Error(
          `Lane ${lane.agentId} cannot enable claude-channel without enforcedReadAndReplyOnly: true`,
        );
      }
      if (
        !lane.claudeChannel?.socketPath ||
        !lane.claudeChannel?.bindingRecordFile ||
        !lane.claudeChannel?.trialBundle
      ) {
        throw new Error(
          `Enabled claude-channel lane ${lane.agentId} requires claudeChannel.{socketPath, bindingRecordFile, trialBundle}`,
        );
      }
      const bundle = loadAndVerifyTrialLaneBundle(lane.claudeChannel.trialBundle, lane.agentId);
      if (!bundle.valid) {
        throw new Error(
          `Enabled claude-channel lane ${lane.agentId} failed trial bundle validation: ${bundle.errors.join('; ')}`,
        );
      }
    }

    if (lane.enabled && lane.deliveryMode === 'codex-queue') {
      const tid = lane.codexQueue?.threadId?.trim();
      if (!tid || tid.startsWith('REPLACE_WITH_')) {
        throw new Error(`Enabled codex-queue lane ${lane.agentId} requires a concrete codexQueue.threadId`);
      }
    }

    if (!lane.tmuxTarget || /[\r\n\0]/.test(lane.tmuxTarget)) {
      throw new Error(`Invalid tmuxTarget for lane ${lane.agentId}`);
    }
    if (!Array.isArray(lane.expectedCommands) || lane.expectedCommands.length === 0) {
      throw new Error(`Lane ${lane.agentId} must declare expectedCommands`);
    }
    for (const cmd of lane.expectedCommands) {
      if (BARE_SHELL_COMMANDS.has(cmd.toLowerCase())) {
        throw new Error(`Lane ${lane.agentId} cannot allow bare shell "${cmd}" in expectedCommands`);
      }
    }
  }

  if (cfg.maxRingsPerHourPerLane < 1) {
    throw new Error('maxRingsPerHourPerLane must be >= 1');
  }
  if (cfg.maxMessageAgeMs < 1_000 || cfg.maxMessageAgeMs > MAX_ALLOWED_MESSAGE_AGE_MS) {
    throw new Error(
      `maxMessageAgeMs must be between 1000ms and ${MAX_ALLOWED_MESSAGE_AGE_MS}ms (7 days)`,
    );
  }
  if (cfg.maxFutureSkewMs < 0 || cfg.maxFutureSkewMs > MAX_ALLOWED_FUTURE_SKEW_MS) {
    throw new Error(
      `maxFutureSkewMs must be between 0ms and ${MAX_ALLOWED_FUTURE_SKEW_MS}ms (5 minutes)`,
    );
  }
  if (cfg.heartbeatIntervalMs < 50 || cfg.heartbeatIntervalMs > 50_000) {
    throw new Error('heartbeatIntervalMs must be between 50ms and 50000ms (server timeout is 60s)');
  }
  if (cfg.heartbeatAckTimeoutMs < 20 || cfg.heartbeatAckTimeoutMs >= cfg.heartbeatIntervalMs * 2) {
    throw new Error('heartbeatAckTimeoutMs must be >= 20ms and < 2 * heartbeatIntervalMs');
  }
  if (
    !Number.isInteger(cfg.maxReconcilePages) ||
    cfg.maxReconcilePages < 1 ||
    cfg.maxReconcilePages > 50
  ) {
    throw new Error('maxReconcilePages must be an integer between 1 and 50');
  }
  if (
    !Number.isInteger(cfg.maxReplySearchPages) ||
    cfg.maxReplySearchPages < 1 ||
    cfg.maxReplySearchPages > 50
  ) {
    throw new Error('maxReplySearchPages must be an integer between 1 and 50');
  }
  if (!Number.isInteger(cfg.dedupeMaxEntries) || cfg.dedupeMaxEntries < 1) {
    throw new Error('dedupeMaxEntries must be an integer >= 1');
  }
  if (cfg.lateReplyWatchMs < cfg.replyTimeoutMs) {
    throw new Error('lateReplyWatchMs must be >= replyTimeoutMs');
  }
  if (!Number.isInteger(cfg.maxMetadataFetchRetries) || cfg.maxMetadataFetchRetries < 0) {
    throw new Error('maxMetadataFetchRetries must be an integer >= 0');
  }
  if (!Number.isInteger(cfg.maxReconcileRetries) || cfg.maxReconcileRetries < 0) {
    throw new Error('maxReconcileRetries must be an integer >= 0');
  }
}
