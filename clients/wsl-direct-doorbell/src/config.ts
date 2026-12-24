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
  'Limits: read-and-reply only; ask Tomas first before any external action or state change.';

export const DEFAULT_LANES: LaneConfig[] = [
  // First set (enabled by default)
  {
    agentId: 'claude-hythe',
    tmuxTarget: 'claude-hythe:0.0',
    enabled: true,
    expectedCommands: ['claude'],
    // True when run with ccy; set false in config if running without permission bypass.
    permissionBypassing: true,
  },
  {
    agentId: 'codex-hythe',
    tmuxTarget: 'codex-hythe:0.0',
    enabled: true,
    expectedCommands: ['codex'],
    permissionBypassing: true,
  },
  {
    agentId: 'agy-hythe',
    tmuxTarget: 'agy-hythe:0.0',
    enabled: true,
    expectedCommands: ['agy'],
    permissionBypassing: true,
  },
  // Later set (disabled by default, read-and-reply only)
  {
    agentId: 'claude-portal',
    tmuxTarget: 'claude-portal:0.0',
    enabled: false,
    expectedCommands: ['claude'],
    permissionBypassing: false,
    limitsText: READ_AND_REPLY_ONLY_LIMITS,
  },
  {
    agentId: 'codex-portal',
    tmuxTarget: 'codex-portal:0.0',
    enabled: false,
    expectedCommands: ['codex'],
    permissionBypassing: true,
    limitsText: `Limits: read-and-reply only; ${ASK_TOMAS_FIRST_LIMITS.replace(/^Limits:\s*/i, '')}`,
  },
  {
    agentId: 'claude-ascend',
    tmuxTarget: 'ascend-site:0.0',
    enabled: false,
    expectedCommands: ['claude'],
    permissionBypassing: false,
    limitsText: READ_AND_REPLY_ONLY_LIMITS,
  },
  {
    agentId: 'codex-ascend',
    tmuxTarget: 'ascend-site:1.0',
    enabled: false,
    expectedCommands: ['codex'],
    permissionBypassing: true,
    limitsText: `Limits: read-and-reply only; ${ASK_TOMAS_FIRST_LIMITS.replace(/^Limits:\s*/i, '')}`,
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
        }))
      : DEFAULT_LANES.map((lane) => ({ ...lane, expectedCommands: [...lane.expectedCommands] })),
    maxRingsPerHourPerLane: raw.maxRingsPerHourPerLane ?? 6,
    rateLimitWindowMs: raw.rateLimitWindowMs ?? 3_600_000,
    heartbeatIntervalMs: raw.heartbeatIntervalMs ?? 22_000,
    reconnectBaseMs: raw.reconnectBaseMs ?? 1_000,
    reconnectMaxMs: raw.reconnectMaxMs ?? 30_000,
    pendingPollIntervalMs: raw.pendingPollIntervalMs ?? 1_500,
    maxHoldMs: raw.maxHoldMs ?? 300_000,
    enterDelayMs: raw.enterDelayMs ?? 120,
    postDeliverDelayMs: raw.postDeliverDelayMs ?? 250,
    httpTimeoutMs: raw.httpTimeoutMs ?? 10_000,
    catchUpOnInitialConnect: raw.catchUpOnInitialConnect ?? false,
  };

  validateConfig(cfg);
  return cfg;
}

export function validateConfig(cfg: DoorbellConfig): void {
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
  if (cfg.heartbeatIntervalMs < 50 || cfg.heartbeatIntervalMs > 50_000) {
    throw new Error('heartbeatIntervalMs must be between 50ms and 50000ms (server timeout is 60s)');
  }
}
