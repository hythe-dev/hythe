import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TrialBundlePaths } from './types.js';

/**
 * Final exposed Hythe tool set for `doorbell-trial-claude` (EXACTLY 6 tools — HYT-47 Option B).
 * Enforced server-side via `agent_principal_policies.allowed_tools_json` (plus `settings.json`
 * defense in depth); `mcp-config.json` runs the standard `mcp-stdio-http-bridge.cjs` with ONLY
 * `HYTHE_AGENT_KEY_FILE` and ZERO shared base key (`API_KEY` / `--api-key-file` forbidden).
 */
export const ALLOWED_TRIAL_HYTHE_TOOLS = [
  'mcp__hythe__get_ai_messages',
  'mcp__hythe__get_message_detail',
  'mcp__hythe__search_entities',
  'mcp__hythe__get_entity_detail',
  'mcp__hythe__get_current_observation',
  'mcp__hythe__reply_to_ring',
] as const;

export const REQUIRED_DENIED_TOOLS = [
  'Bash',
  'Edit',
  'Write',
  'Read',
  'WebFetch',
  'mcp__hythe__send_ai_message',
  'mcp__hythe__begin_session',
  'mcp__hythe__end_session',
  'mcp__hythe__resume',
  'mcp__hythe__discover_related_context',
  'mcp__hythe__get_agent_status',
  'mcp__hythe__get_entity_neighborhood',
  'mcp__hythe__set_agent_identity',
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

export const TRIAL_ALLOWED_TOOLS_CSV = ALLOWED_TRIAL_HYTHE_TOOLS.join(',');
export const TRIAL_DISALLOWED_TOOLS_CSV = [
  'Bash',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'Read',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'Agent',
  'Task',
  'mcp__hythe__send_ai_message',
  'mcp__hythe__begin_session',
  'mcp__hythe__end_session',
  'mcp__hythe__resume',
  'mcp__hythe__discover_related_context',
  'mcp__hythe__get_agent_status',
  'mcp__hythe__get_entity_neighborhood',
  'mcp__hythe__set_agent_identity',
  'mcp__hythe__create_entities',
  'mcp__hythe__add_observations',
  'mcp__hythe__create_relations',
  'mcp__hythe__delete_entity',
  'mcp__hythe__archive_messages',
  'mcp__hythe__register_agent',
  'mcp__hythe__unregister_agent',
  'mcp__hythe__checkpoint',
].join(',');

/** Strict top-level key allowlist for trial `settings.json` (rejects hooks, plugins, marketplaces, etc. — N1). */
const ALLOWED_SETTINGS_TOP_KEYS = new Set(['permissions']);
const ALLOWED_PERMISSIONS_KEYS = new Set(['defaultMode', 'allow', 'deny']);

export interface TrialSettingsShape {
  permissions?: {
    defaultMode?: string;
    allow?: string[];
    deny?: string[];
  };
  [key: string]: unknown;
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
 * supervisor, the doorbell service, and the restricted lane's MCP channel server
 * can confirm they are bound to the exact same validated bundle configuration.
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
 * Verifies a live process's `/proc/<pid>/cmdline` argv array to ensure it was
 * launched with all required restricted Claude Code flags and ZERO bypass, hook,
 * or extra-plugin flags (N1).
 */
export function verifyRestrictedSessionArgv(
  argv: readonly string[],
  expectedPaths?: { settingsFile?: string; mcpConfigFile?: string },
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!Array.isArray(argv) || argv.length < 2) {
    return { valid: false, errors: ['Session argv is empty or missing flags'] };
  }

  const hasFlag = (flag: string): boolean => argv.includes(flag);
  const getFlagValue = (flag: string): string | null => {
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === flag && i + 1 < argv.length) {
        return argv[i + 1];
      }
      if (argv[i].startsWith(`${flag}=`)) {
        return argv[i].slice(flag.length + 1);
      }
    }
    return null;
  };

  // Forbid any permission-bypass, plugin-loading, or extra-dir flags.
  const forbiddenFlags = [
    '--dangerously-skip-permissions',
    '--allow-dangerously-skip-permissions',
    '--plugin-dir',
    '--add-dir',
    '--hooks',
  ];
  for (const arg of argv) {
    for (const forbidden of forbiddenFlags) {
      if (arg === forbidden || arg.startsWith(`${forbidden}=`)) {
        errors.push(`Session argv contains forbidden flag: ${forbidden}`);
      }
    }
    if (arg === 'bypassPermissions') {
      errors.push('Session argv contains forbidden permission mode: bypassPermissions');
    }
  }

  if (!hasFlag('--restricted')) errors.push('Session argv missing --restricted');
  if (getFlagValue('--tools') !== '') errors.push('Session argv missing --tools ""');
  if (getFlagValue('--permission-mode') !== 'dontAsk') {
    errors.push('Session argv missing --permission-mode dontAsk');
  }
  if (!hasFlag('--disable-slash-commands')) {
    errors.push('Session argv missing --disable-slash-commands');
  }
  if (!hasFlag('--strict-mcp-config')) {
    errors.push('Session argv missing --strict-mcp-config');
  }
  if (
    getFlagValue('--dangerously-load-development-channels') !==
    `server:${TRIAL_CHANNEL_SERVER_NAME}`
  ) {
    errors.push(
      `Session argv missing --dangerously-load-development-channels server:${TRIAL_CHANNEL_SERVER_NAME}`,
    );
  }
  const settingsVal = getFlagValue('--settings');
  if (!settingsVal) {
    errors.push('Session argv missing --settings');
  } else if (expectedPaths?.settingsFile && path.resolve(settingsVal) !== path.resolve(expectedPaths.settingsFile)) {
    errors.push('Session argv --settings path does not match pinned trial settingsFile');
  }

  const mcpVal = getFlagValue('--mcp-config');
  if (!mcpVal) {
    errors.push('Session argv missing --mcp-config');
  } else if (expectedPaths?.mcpConfigFile && path.resolve(mcpVal) !== path.resolve(expectedPaths.mcpConfigFile)) {
    errors.push('Session argv --mcp-config path does not match pinned trial mcpConfigFile');
  }

  const allowedVal = getFlagValue('--allowedTools');
  if (!allowedVal) {
    errors.push('Session argv missing --allowedTools');
  } else {
    const allowedSet = new Set<string>(ALLOWED_TRIAL_HYTHE_TOOLS);
    for (const tool of allowedVal.split(',').map((t) => t.trim()).filter(Boolean)) {
      if (!allowedSet.has(tool)) {
        errors.push(`Session argv --allowedTools contains disallowed tool: ${tool}`);
      }
    }
  }

  const disallowedVal = getFlagValue('--disallowedTools');
  if (!disallowedVal) {
    errors.push('Session argv missing --disallowedTools');
  } else {
    const disallowedList = disallowedVal.split(',').map((t) => t.trim());
    for (const reqDenied of REQUIRED_DENIED_TOOLS) {
      if (!disallowedList.includes(reqDenied)) {
        errors.push(`Session argv --disallowedTools missing required denied tool: ${reqDenied}`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Validates a dedicated trial lane's `settings.json`, `mcp-config.json`, and
 * `launch-trial-lane.sh`:
 * - Rejects ANY extra top-level keys in `settings.json` (including `hooks`, `SessionStart`,
 *   `plugins`, `enabledPlugins`, `extraKnownMarketplaces`, etc. — N1).
 * - Requires `defaultMode: "dontAsk"`, strict allowlist subset of `ALLOWED_TRIAL_HYTHE_TOOLS`,
 *   all `REQUIRED_DENIED_TOOLS` denied, and zero channel tools allowed.
 * - Requires `mcpConfig` to contain ONLY `hythe` and `hythe-doorbell-channel` bound to
 *   `expectedAgentId`, `--socket`, and `--binding-record-file`.
 * - Requires `launchScript` to invoke the trusted `trial-launcher` supervisor (or pinned
 *   restricted flags) with ZERO permission-bypass, hook, or plugin flags.
 */
export function validateTrialLaneBundle(input: {
  settings: TrialSettingsShape;
  mcpConfig: TrialMcpConfigShape;
  launchScript: string;
  expectedAgentId: string;
}): TrialValidationResult {
  const errors: string[] = [];

  if (!input.settings || typeof input.settings !== 'object' || Array.isArray(input.settings)) {
    return { valid: false, errors: ['settings must be a JSON object'] };
  }

  // N1: Reject extra top-level keys in settings.json (blocks hooks/SessionStart/plugins/marketplaces).
  for (const key of Object.keys(input.settings)) {
    if (!ALLOWED_SETTINGS_TOP_KEYS.has(key)) {
      errors.push(
        `settings.json contains forbidden top-level key "${key}" (hooks, plugins, and extra settings are disallowed in restricted trial bundle)`,
      );
    }
  }

  const perms = input.settings.permissions;
  if (!perms || typeof perms !== 'object' || Array.isArray(perms)) {
    errors.push('settings.permissions must be an object');
  } else {
    for (const pKey of Object.keys(perms as Record<string, unknown>)) {
      if (!ALLOWED_PERMISSIONS_KEYS.has(pKey)) {
        errors.push(`settings.permissions contains disallowed key "${pKey}"`);
      }
    }
    if (perms.defaultMode !== 'dontAsk') {
      errors.push('settings.permissions.defaultMode must be "dontAsk"');
    }

    const allow = Array.isArray(perms.allow) ? perms.allow : [];
    const deny = Array.isArray(perms.deny) ? perms.deny : [];
    const allowedSet = new Set<string>(ALLOWED_TRIAL_HYTHE_TOOLS);

    if (allow.length === 0) {
      errors.push('settings.permissions.allow must list allowed Hythe read+reply tools');
    }
    for (const tool of allow) {
      if (typeof tool !== 'string' || !allowedSet.has(tool)) {
        errors.push(`Disallowed tool found in permissions.allow: ${String(tool)}`);
      }
      if (typeof tool === 'string' && tool.includes(TRIAL_CHANNEL_SERVER_NAME)) {
        errors.push(`Channel server must expose zero tools; remove ${tool} from permissions.allow`);
      }
    }
    for (const requiredDenied of REQUIRED_DENIED_TOOLS) {
      if (!deny.includes(requiredDenied)) {
        errors.push(`Required denied tool missing from permissions.deny: ${requiredDenied}`);
      }
    }
  }

  // MCP config must define ONLY `hythe` and `hythe-doorbell-channel` (no extra MCP servers).
  const servers = input.mcpConfig?.mcpServers ?? {};
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    errors.push('mcpConfig.mcpServers must be an object');
  } else {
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
      const getEnvAssignment = (args: string[], envObj: Record<string, string>, name: string): string | null => {
        for (const a of args) {
          if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
        }
        return typeof envObj[name] === 'string' && envObj[name].length > 0 ? envObj[name] : null;
      };

      const hytheCommand = servers.hythe?.command ?? '';
      const hytheArgs = servers.hythe?.args ?? [];
      const hytheEnv = servers.hythe?.env ?? {};
      const hytheJoined = [hytheCommand, ...hytheArgs].join(' ');

      // HYT-47 Option B: Must invoke the standard Hythe stdio bridge (`mcp-stdio-http-bridge.cjs` or
      // `hythe-mcp`), NEVER `start-hythe-mcp.sh` (which loads the shared base API key).
      if (/start-hythe-mcp\.sh/.test(hytheJoined)) {
        errors.push(
          'mcpConfig hythe server MUST NOT run start-hythe-mcp.sh (which injects the shared base key); use mcp-stdio-http-bridge.cjs with HYTHE_AGENT_KEY_FILE only',
        );
      }
      if (
        !hytheArgs.some(
          (a) =>
            a.endsWith('mcp-stdio-http-bridge.cjs') ||
            a.endsWith('engram-mcp.cjs') ||
            a === 'hythe-mcp',
        ) &&
        !hytheCommand.endsWith('hythe-mcp')
      ) {
        errors.push('mcpConfig hythe server must invoke mcp-stdio-http-bridge.cjs (Option B server-enforced limits)');
      }

      // Option B (Fix Round 2 R3): EVERY permitted MCP server entry (`hythe` AND
      // `hythe-doorbell-channel`) MUST NOT receive the shared base API key or any
      // deployment/admin/raw/key-file secret via `env` objects or `args` assignments!
      const forbiddenSecretKeys = [
        'API_KEY',
        'NEURAL_API_KEY',
        'ADMIN_API_KEY',
        'HYTHE_API_KEY',
        'ENGRAM_API_KEY',
        'HYTHE_API_KEY_FILE',
        'NEURAL_API_KEY_FILE',
        'ENGRAM_API_KEY_FILE',
        'HYTHE_AGENT_KEY',
        'HYTHE_AGENT_TOKEN',
      ];
      const checkNoForbiddenSecrets = (
        serverName: string,
        srvArgs: string[],
        srvEnv: Record<string, string>,
        extraForbiddenEnvKeys: string[] = [],
      ): void => {
        for (const secretKey of [...forbiddenSecretKeys, ...extraForbiddenEnvKeys]) {
          if (srvEnv[secretKey] !== undefined) {
            errors.push(`mcpConfig ${serverName} server must not configure shared/raw secret env var ${secretKey}`);
          }
          if (srvArgs.some((a) => a.startsWith(`${secretKey}=`))) {
            errors.push(`mcpConfig ${serverName} server must not assign shared/raw secret ${secretKey}=...`);
          }
        }
        if (
          srvArgs.some((a) => a === '--api-key-file' || a.startsWith('--api-key-file=') || a.includes('.neural_api_key'))
          || Object.values(srvEnv).some((v) => typeof v === 'string' && v.includes('.neural_api_key'))
        ) {
          errors.push(`mcpConfig ${serverName} server must not pass --api-key-file or reference .neural_api_key (Option B agent-only auth)`);
        }
      };

      checkNoForbiddenSecrets('hythe', hytheArgs, hytheEnv);

      const bridgeAgentId = getEnvAssignment(hytheArgs, hytheEnv, 'HYTHE_AGENT_ID');
      if (bridgeAgentId !== input.expectedAgentId) {
        errors.push(`mcpConfig hythe server must bind HYTHE_AGENT_ID=${input.expectedAgentId}`);
      }
      const bridgeAgentKeyFile = getEnvAssignment(hytheArgs, hytheEnv, 'HYTHE_AGENT_KEY_FILE');
      if (!bridgeAgentKeyFile) {
        errors.push('mcpConfig hythe server must configure HYTHE_AGENT_KEY_FILE');
      }

      const ch = servers[TRIAL_CHANNEL_SERVER_NAME];
      const chArgs = ch?.args ?? [];
      const chEnv = ch?.env ?? {};
      // Channel server never calls Hythe HTTP and must also never hold HYTHE_AGENT_KEY_FILE.
      checkNoForbiddenSecrets(TRIAL_CHANNEL_SERVER_NAME, chArgs, chEnv, ['HYTHE_AGENT_KEY_FILE']);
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
        errors.push(
          `mcpConfig ${TRIAL_CHANNEL_SERVER_NAME} must configure --socket / HYTHE_CHANNEL_SOCKET`,
        );
      }
      const chHasBindingRecord =
        chArgs.some((a) => a === '--binding-record-file' || a.startsWith('--binding-record-file=')) ||
        Boolean(chEnv.HYTHE_CHANNEL_BINDING_RECORD_FILE);
      if (!chHasBindingRecord) {
        errors.push(
          `mcpConfig ${TRIAL_CHANNEL_SERVER_NAME} must configure --binding-record-file / HYTHE_CHANNEL_BINDING_RECORD_FILE`,
        );
      }
    }
  }

  // Launch script check (inspect non-comment executable lines).
  const nonCommentScript = input.launchScript
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

  if (
    /--dangerously-skip-permissions|--allow-dangerously-skip-permissions|bypassPermissions|--plugin-dir|--hooks|--add-dir/.test(
      nonCommentScript,
    )
  ) {
    errors.push(
      'Launch script MUST NOT contain any permission-bypass, plugin-dir, add-dir, or hook flag',
    );
  }

  // Launch script must delegate to our trusted `trial-launcher.js` supervisor with pinned flags.
  if (!nonCommentScript.includes('trial-launcher.js')) {
    errors.push('Launch script must invoke the trusted trial-launcher.js supervisor');
  }
  for (const requiredArg of [
    '--agent-id',
    '--socket',
    '--binding-record-file',
    '--settings-file',
    '--mcp-config-file',
    '--launch-script-file',
  ]) {
    if (!nonCommentScript.includes(requiredArg)) {
      errors.push(`Launch script missing required supervisor argument: ${requiredArg}`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Loads the three trial bundle files from disk, rejects symlinks and group/world-writable
 * permissions, validates the declared restrictions via `validateTrialLaneBundle`, and returns
 * the SHA-256 bundle hash.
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
