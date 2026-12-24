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

export interface TrialSettingsShape {
  permissions?: {
    defaultMode?: string;
    allow?: string[];
    deny?: string[];
  };
}

export interface TrialMcpConfigShape {
  mcpServers?: Record<string, { command?: string; args?: string[] }>;
}

export interface TrialValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * Validates that a dedicated trial lane's settings.json, mcp-config.json, and
 * launch script strictly enforce read-and-reply-only boundaries (no shell,
 * no file writes, no permission bypass, no extra MCP servers).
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
  }
  for (const requiredDenied of REQUIRED_DENIED_TOOLS) {
    if (!deny.includes(requiredDenied)) {
      errors.push(`Required denied tool missing from permissions.deny: ${requiredDenied}`);
    }
  }

  // MCP config must define ONLY the single `hythe` server bound to expectedAgentId
  const servers = input.mcpConfig?.mcpServers ?? {};
  const serverNames = Object.keys(servers);
  if (serverNames.length !== 1 || serverNames[0] !== 'hythe') {
    errors.push(`mcpConfig must contain ONLY the "hythe" server (found: ${serverNames.join(',')})`);
  } else {
    const args = servers.hythe?.args ?? [];
    if (!args.includes(`HYTHE_AGENT_ID=${input.expectedAgentId}`)) {
      errors.push(`mcpConfig hythe server must bind HYTHE_AGENT_ID=${input.expectedAgentId}`);
    }
    if (!args.includes(`HYTHE_EXPECTED_AGENT_ID=${input.expectedAgentId}`)) {
      errors.push(`mcpConfig hythe server must bind HYTHE_EXPECTED_AGENT_ID=${input.expectedAgentId}`);
    }
  }

  // Launch script hard flags check (inspect non-comment executable lines)
  const nonCommentScript = input.launchScript
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  if (/--dangerously-skip-permissions|--allow-dangerously-skip-permissions|bypassPermissions/.test(nonCommentScript)) {
    errors.push('Launch script MUST NOT contain any permission-bypass flag or mode');
  }
  const requiredFlags = [
    '--restricted',
    '--tools ""',
    '--permission-mode dontAsk',
    '--disable-slash-commands',
    '--strict-mcp-config',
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
 * Evaluates a tool invocation against the trial lane's settings.json permission model
 * (`defaultMode: "dontAsk"`, deny overrides allow, anything unlisted auto-denied).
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
