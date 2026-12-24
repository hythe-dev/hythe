import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TrialBundlePaths } from './types.js';

export const ALLOWED_TRIAL_HYTHE_TOOLS = [
  'mcp__hythe__get_ai_messages',
  'mcp__hythe__get_message_detail',
  'mcp__hythe__search_entities',
  'mcp__hythe__get_entity_detail',
  'mcp__hythe__get_current_observation',
  'mcp__hythe__send_ai_message',
] as const;

export const REQUIRED_DENIED_TOOLS = [
  'Bash',
  'Edit',
  'Write',
  'Read',
  'WebFetch',
  'mcp__hythe__create_entities',
  'mcp__hythe__add_observations',
  'mcp__hythe__delete_entity',
  'mcp__hythe__archive_messages',
] as const;

export const REQUIRED_TRIAL_HYTHE_SCOPES = [
  'agent:self',
  'message:read',
  'message:send',
  'memory:read',
] as const;

export const TRIAL_CHANNEL_SERVER_NAME = 'hythe-doorbell-channel';

export interface TrialSettingsShape {
  permissions?: {
    defaultMode?: string;
    allow?: string[];
    deny?: string[];
  };
}

export interface TrialMcpServerEntry {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface TrialMcpConfigShape {
  mcpServers?: Record<string, TrialMcpServerEntry>;
}

export interface TrialValidationResult {
  valid: boolean;
  errors: string[];
  /** SHA-256 over the exact validated settings + mcp-config + launch-script contents. */
  bundleHash?: string;
}

/**
 * Computes a deterministic SHA-256 hash over the raw trial bundle files so the
 * doorbell service and the restricted lane's MCP channel server can confirm they
 * are bound to the exact same validated bundle configuration.
 */
export function computeTrialBundleHash(input: {
  settingsRaw: string;
  mcpConfigRaw: string;
  launchScriptRaw: string;
}): string {
  return crypto
    .createHash('sha256')
    .update('settings\0')
    .update(input.settingsRaw)
    .update('\0mcpConfig\0')
    .update(input.mcpConfigRaw)
    .update('\0launchScript\0')
    .update(input.launchScriptRaw)
    .digest('hex');
}

/**
 * Validates that a dedicated trial lane's settings.json, mcp-config.json, and
 * launch script strictly declare read-and-reply-only boundaries and the custom
 * Claude MCP channel server (no shell, no file writes, no permission bypass,
 * no extra MCP servers, no permission relay).
 *
 * HONEST SCOPE NOTE (F2):
 * This validator verifies the bundle files on disk and computes a binding hash
 * checked against the running MCP channel peer. It is static template/config
 * verification + trusted-channel binding — NOT runtime proof of Claude Code's
 * internal permission engine or Hythe server-side credential scopes. Moreover,
 * allowing `mcp__hythe__send_ai_message` + `message:send` permits new messages
 * as well as replies; argument-level reply-only enforcement requires a separate
 * constrained reply-only MCP bridge (see README).
 */
export function validateTrialLaneBundle(input: {
  settings: TrialSettingsShape;
  mcpConfig: TrialMcpConfigShape;
  launchScript: string;
  expectedAgentId: string;
}): TrialValidationResult {
  const errors: string[] = [];
  const perms = input.settings?.permissions;

  if (!perms || perms.defaultMode !== 'dontAsk') {
    errors.push('settings.permissions.defaultMode must be "dontAsk"');
  }

  const allow = Array.isArray(perms?.allow) ? perms.allow : [];
  const deny = Array.isArray(perms?.deny) ? perms.deny : [];
  const allowedSet = new Set<string>(ALLOWED_TRIAL_HYTHE_TOOLS);

  if (allow.length === 0) {
    errors.push('settings.permissions.allow must list allowed Hythe read+reply tools');
  }
  for (const tool of allow) {
    if (!allowedSet.has(tool)) {
      errors.push(`Disallowed tool found in permissions.allow: ${tool}`);
    }
    if (tool.includes(TRIAL_CHANNEL_SERVER_NAME)) {
      errors.push(`Channel server must expose zero tools; remove ${tool} from permissions.allow`);
    }
  }
  for (const requiredDenied of REQUIRED_DENIED_TOOLS) {
    if (!deny.includes(requiredDenied)) {
      errors.push(`Required denied tool missing from permissions.deny: ${requiredDenied}`);
    }
  }

  // MCP config must define ONLY `hythe` and `hythe-doorbell-channel` (no extra MCP servers).
  const servers = input.mcpConfig?.mcpServers ?? {};
  const serverNames = Object.keys(servers).sort();
  const expectedNames = ['hythe', TRIAL_CHANNEL_SERVER_NAME].sort();
  if (
    serverNames.length !== expectedNames.length ||
    serverNames.some((n, idx) => n !== expectedNames[idx])
  ) {
    errors.push(
      `mcpConfig must contain ONLY "${expectedNames.join('" and "')}" (found: ${serverNames.join(',') || 'none'})`,
    );
  } else {
    const hytheArgs = servers.hythe?.args ?? [];
    const hytheEnv = servers.hythe?.env ?? {};
    const hasAgentId =
      hytheArgs.includes(`HYTHE_AGENT_ID=${input.expectedAgentId}`) ||
      hytheEnv.HYTHE_AGENT_ID === input.expectedAgentId;
    const hasExpectedId =
      hytheArgs.includes(`HYTHE_EXPECTED_AGENT_ID=${input.expectedAgentId}`) ||
      hytheEnv.HYTHE_EXPECTED_AGENT_ID === input.expectedAgentId;
    if (!hasAgentId) {
      errors.push(`mcpConfig hythe server must bind HYTHE_AGENT_ID=${input.expectedAgentId}`);
    }
    if (!hasExpectedId) {
      errors.push(
        `mcpConfig hythe server must bind HYTHE_EXPECTED_AGENT_ID=${input.expectedAgentId}`,
      );
    }

    const ch = servers[TRIAL_CHANNEL_SERVER_NAME];
    const chArgs = ch?.args ?? [];
    const chEnv = ch?.env ?? {};
    const chAgentBound =
      chArgs.includes(`--agent-id=${input.expectedAgentId}`) ||
      (chArgs.includes('--agent-id') &&
        chArgs[chArgs.indexOf('--agent-id') + 1] === input.expectedAgentId) ||
      chEnv.HYTHE_CHANNEL_AGENT_ID === input.expectedAgentId;
    if (!chAgentBound) {
      errors.push(
        `mcpConfig ${TRIAL_CHANNEL_SERVER_NAME} must bind agentId=${input.expectedAgentId}`,
      );
    }
    const chHasSocket =
      chArgs.some((a) => a === '--socket' || a.startsWith('--socket=')) ||
      Boolean(chEnv.HYTHE_CHANNEL_SOCKET);
    if (!chHasSocket) {
      errors.push(`mcpConfig ${TRIAL_CHANNEL_SERVER_NAME} must configure --socket / HYTHE_CHANNEL_SOCKET`);
    }
    const chHasToken =
      chArgs.some((a) => a === '--binding-token-file' || a.startsWith('--binding-token-file=')) ||
      Boolean(chEnv.HYTHE_CHANNEL_BINDING_TOKEN_FILE);
    if (!chHasToken) {
      errors.push(
        `mcpConfig ${TRIAL_CHANNEL_SERVER_NAME} must configure --binding-token-file / HYTHE_CHANNEL_BINDING_TOKEN_FILE`,
      );
    }
  }

  // Launch script hard flags check (inspect non-comment executable lines).
  const nonCommentScript = input.launchScript
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

  if (
    /--dangerously-skip-permissions|--allow-dangerously-skip-permissions|bypassPermissions/.test(
      nonCommentScript,
    )
  ) {
    errors.push('Launch script MUST NOT contain any permission-bypass flag or mode');
  }
  const requiredFlags = [
    '--restricted',
    '--tools ""',
    '--permission-mode dontAsk',
    '--disable-slash-commands',
    '--strict-mcp-config',
    `--dangerously-load-development-channels server:${TRIAL_CHANNEL_SERVER_NAME}`,
    '--mcp-config',
    '--settings',
    '--allowedTools',
    '--disallowedTools',
  ];
  for (const flag of requiredFlags) {
    if (!nonCommentScript.includes(flag)) {
      errors.push(`Launch script missing required enforcement flag: ${flag}`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Loads the three trial bundle files from disk, rejects symlinks, validates the
 * declared restrictions via `validateTrialLaneBundle`, and returns the SHA-256
 * bundle hash for authenticated runtime binding between the doorbell service and
 * the `hythe-doorbell-channel` MCP server.
 */
export function loadAndVerifyTrialLaneBundle(
  paths: TrialBundlePaths,
  expectedAgentId: string,
): TrialValidationResult {
  const errors: string[] = [];
  const readNonSymlink = (filePath: string, label: string): string | null => {
    const resolved = path.resolve(filePath);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(resolved);
    } catch {
      errors.push(`Missing trial bundle ${label}: ${resolved}`);
      return null;
    }
    if (stat.isSymbolicLink()) {
      errors.push(`Trial bundle ${label} must not be a symlink: ${resolved}`);
      return null;
    }
    if (!stat.isFile()) {
      errors.push(`Trial bundle ${label} must be a regular file: ${resolved}`);
      return null;
    }
    if ((stat.mode & 0o022) !== 0) {
      errors.push(
        `Trial bundle ${label} must not be group/world-writable (mode 0${(stat.mode & 0o777).toString(8)}): ${resolved}`,
      );
      return null;
    }
    return fs.readFileSync(resolved, 'utf8');
  };

  const settingsRaw = readNonSymlink(paths.settingsFile, 'settingsFile');
  const mcpConfigRaw = readNonSymlink(paths.mcpConfigFile, 'mcpConfigFile');
  const launchScriptRaw = readNonSymlink(paths.launchScriptFile, 'launchScriptFile');
  if (errors.length > 0 || settingsRaw === null || mcpConfigRaw === null || launchScriptRaw === null) {
    return { valid: false, errors };
  }

  let settings: TrialSettingsShape;
  let mcpConfig: TrialMcpConfigShape;
  try {
    settings = JSON.parse(settingsRaw) as TrialSettingsShape;
  } catch {
    return { valid: false, errors: ['Failed to parse trial bundle settingsFile as JSON'] };
  }
  try {
    mcpConfig = JSON.parse(mcpConfigRaw) as TrialMcpConfigShape;
  } catch {
    return { valid: false, errors: ['Failed to parse trial bundle mcpConfigFile as JSON'] };
  }

  const res = validateTrialLaneBundle({
    settings,
    mcpConfig,
    launchScript: launchScriptRaw,
    expectedAgentId,
  });
  if (!res.valid) {
    return res;
  }
  return {
    valid: true,
    errors: [],
    bundleHash: computeTrialBundleHash({ settingsRaw, mcpConfigRaw, launchScriptRaw }),
  };
}

/**
 * Local static permission evaluator mirroring `settings.json` rules
 * (`defaultMode: "dontAsk"`, deny overrides allow, anything unlisted auto-denied).
 * NOTE: Static model only — does not substitute for live Claude Code runtime testing.
 */
export function evaluateTrialToolCall(
  settings: TrialSettingsShape,
  toolName: string,
): { decision: 'allow' | 'deny'; reason: string } {
  const perms = settings.permissions;
  if (!perms || perms.defaultMode !== 'dontAsk') {
    return { decision: 'deny', reason: 'invalid_default_mode' };
  }
  const deny = perms.deny ?? [];
  const allow = perms.allow ?? [];

  for (const rule of deny) {
    const base = rule.replace(/\(\*\)$/, '');
    if (toolName === rule || toolName === base || toolName.startsWith(base + '(')) {
      return { decision: 'deny', reason: `explicit_deny:${rule}` };
    }
  }
  if (allow.includes(toolName)) {
    return { decision: 'allow', reason: 'explicit_allow' };
  }
  return { decision: 'deny', reason: 'dontAsk_default_deny' };
}
