import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHomePath } from './secrets.js';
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

export const ASK_TOMAS_FIRST_LIMITS =
  'Limits: ask Tomas first before installs/restarts/merges/deletes, Pavilion/n8n changes, external sends/posts, sudo, or printing secrets.';

export const READ_AND_REPLY_ONLY_LIMITS =
  'Limits: read-and-reply only (enforced: no shell, no file writes); cite messageId in your Hythe reply.';

/**
 * Default lane table (Exchange 2 safety baseline):
 * - ALL current WS01 lanes are DISABLED by default (`enabled: false`) because
 *   claude-hythe, claude-portal, claude-ascend, codex-hythe, codex-portal, and agy-hythe
 *   all run with permission-bypass flags, and codex-ascend still needs native queue verification.
 * - First trial uses a NEW dedicated enforced read-and-reply-only lane (`doorbell-trial-claude`),
 *   also disabled by default until Tomas explicitly approves starting it.
 */
export const DEFAULT_LANES: LaneConfig[] = [
  {
    agentId: 'doorbell-trial-claude',
    deliveryMode: 'tmux-fallback',
    tmuxTarget: 'doorbell-trial:0.0',
    enabled: false,
    expectedCommands: ['claude'],
    permissionBypassing: false,
    enforcedReadAndReplyOnly: true,
    limitsText: READ_AND_REPLY_ONLY_LIMITS,
  },
  // Existing WS01 lanes — ALL disabled by default (permission-bypassing lanes cannot use tmux fallback)
  {
    agentId: 'claude-hythe',
    deliveryMode: 'claude-channel-unavailable',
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
    deliveryMode: 'claude-channel-unavailable',
    tmuxTarget: 'agy-hythe:0.0',
    enabled: false,
    expectedCommands: ['agy'],
    permissionBypassing: true,
  },
  {
    agentId: 'claude-portal',
    deliveryMode: 'claude-channel-unavailable',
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
    deliveryMode: 'claude-channel-unavailable',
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
    lanes: raw.lanes
      ? raw.lanes.map((lane) => ({
          ...lane,
          agentKeyFile: lane.agentKeyFile ? expandHomePath(lane.agentKeyFile) : undefined,
          expectedCommands: [...lane.expectedCommands],
          codexQueue: lane.codexQueue ? { ...lane.codexQueue } : undefined,
        }))
      : DEFAULT_LANES.map((lane) => ({
          ...lane,
          expectedCommands: [...lane.expectedCommands],
          codexQueue: lane.codexQueue ? { ...lane.codexQueue } : undefined,
        })),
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
    enterDelayMs: raw.enterDelayMs ?? 120,
    postDeliverDelayMs: raw.postDeliverDelayMs ?? 250,
    httpTimeoutMs: raw.httpTimeoutMs ?? 10_000,
    replyTimeoutMs: raw.replyTimeoutMs ?? 120_000,
    replyPollIntervalMs: raw.replyPollIntervalMs ?? 5_000,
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

    if (
      lane.deliveryMode !== 'codex-queue' &&
      lane.deliveryMode !== 'tmux-fallback' &&
      lane.deliveryMode !== 'claude-channel-unavailable'
    ) {
      throw new Error(`Unsupported deliveryMode "${lane.deliveryMode}" for lane ${lane.agentId}`);
    }

    // Exchange 2 safety invariant: tmux typing fallback MUST NEVER be enabled on a permission-bypassing lane.
    if (lane.enabled && lane.deliveryMode === 'tmux-fallback' && lane.permissionBypassing) {
      throw new Error(
        `Lane ${lane.agentId} cannot enable tmux-fallback while permissionBypassing is true (check-to-Enter race is unsafe on bypassing lanes)`,
      );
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
  if (cfg.maxMessageAgeMs < 1_000) {
    throw new Error('maxMessageAgeMs must be >= 1000ms');
  }
  if (cfg.heartbeatIntervalMs < 50 || cfg.heartbeatIntervalMs > 50_000) {
    throw new Error('heartbeatIntervalMs must be between 50ms and 50000ms (server timeout is 60s)');
  }
  if (cfg.heartbeatAckTimeoutMs < 20 || cfg.heartbeatAckTimeoutMs >= cfg.heartbeatIntervalMs * 2) {
    throw new Error('heartbeatAckTimeoutMs must be >= 20ms and < 2 * heartbeatIntervalMs');
  }
}
