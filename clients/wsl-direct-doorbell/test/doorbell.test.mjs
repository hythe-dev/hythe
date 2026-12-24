#!/usr/bin/env node
/**
 * Complete 58-case isolated client test suite for Hythe Direct Doorbell (HYT-47 Option B).
 *
 * Covers:
 * - All 13 original cases (adapted to native delivery + read-only pane inspection)
 * - All 6 Exchange 2 cases + Case 20 trial bundle validation
 * - Cases 21–25: Rev 3 regressions (F3 attribution, F5 pagination/overflow, F7 retention, F8 systemd)
 * - Cases 26–30: Rev 4 regressions (N1–N5)
 * - Cases 31–41: Rev 5 regressions (R1–R5, D1–D5, M1–M4, freshness-window catch-up)
 * - Cases 42–46: Rev 6 regressions (V5-1 through V5-5)
 * - Cases 47–50: Rev 7 regressions (V6-1 through V6-4)
 * - Cases 51–54: Rev 8 regressions (V7-1 through V7-4)
 * - Cases 55–58: HYT-47 Option B client regressions:
 *   Case 55: Option B zero-base-key bundle validation (`mcp-stdio-http-bridge.cjs` + `HYTHE_AGENT_KEY_FILE` only; rejects shared key / `.neural_api_key` / `start-hythe-mcp.sh` / inline secrets) & env secret strip
 *   Case 56: Waiting-for-Tomas signal (`AWAITING_CHANNEL_OR_CONFIRMATION`) & channel-not-ready logs
 *   Case 57 (N1): Exact canonical `{error:"Message not found",messageId}` absence classification
 *   Case 58 (F5): Live authenticated trial-status probe (READY, channel-dies/host-survives, uninitialized socket, stale launch, PID reuse)
 *
 * Note: Under Option B, all 6-tool allowlist refusals, `reply_to_ring` single-transaction idempotency,
 * narrow agent-only auth, Message Hub WS enforcement, and bridge-vs-server schema drift tests run
 * against a REAL throwaway Hythe server in `tests/contract-doorbell-option-b.test.ts`.
 *
 * Runs ONLY on throwaway tmux sockets (NEVER devfleet), with local mock WS/HTTP servers,
 * fake Codex CLI, real TrialLaneLauncher + fake restricted host + real ClaudeChannelMcpServer
 * child processes, and synthetic secrets. Never launches real Claude or Codex.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import {
  ClaudeChannelMcpServer,
  buildCanonicalChannelRingLine,
  isValidFixedRingLine,
  withExclusiveSocketPublishLock,
} from '../dist/claude-channel-server.js';
import {
  DEFAULT_LANES,
  MAX_ALLOWED_MESSAGE_AGE_MS,
  READ_AND_REPLY_ONLY_LIMITS,
  loadConfigFile,
  normalizeConfig,
} from '../dist/config.js';
import { DurableDedupeStore, ServiceInstanceLock } from '../dist/dedupe.js';
import { ClaudeChannelAdapter } from '../dist/delivery.js';
import { DirectDoorbellService } from '../dist/doorbell-service.js';
import { isCanonicalMessageNotFoundPayload } from '../dist/hythe-http.js';
import {
  computeChannelRequestHmac,
  computeChannelResponseHmac,
  readLaunchBindingRecord,
  readProcInfo,
  removeOwnedBindingRecordIfMatching,
  verifyRestrictedSessionProcess,
  writeLaunchBindingRecordAtomic,
} from '../dist/launch-binding.js';
import { StructuredLogger } from '../dist/logger.js';
import { acquireKernelFlock } from '../dist/os-lock.js';
import { TmuxPaneInspector, analyzeCapturedPane } from '../dist/pane.js';
import { LaneRateLimiter } from '../dist/rate-limit.js';
import { runTrialRollback } from '../dist/rollback-trial.js';
import { readProtectedSecretFile } from '../dist/secrets.js';
import {
  ALLOWED_TRIAL_HYTHE_TOOLS,
  evaluateTrialToolCall,
  loadAndVerifyTrialLaneBundle,
  validateTrialLaneBundle,
} from '../dist/trial-enforcement.js';
import {
  DEFAULT_CHANNEL_ENDPOINT_WAIT_MS,
  STRIPPED_SESSION_SECRET_ENV_VARS,
  TrialLaneLauncher,
  writeTrialLaunchStatusAtomic,
} from '../dist/trial-launcher.js';
import { inspectTrialOperatorStatus } from '../dist/trial-status.js';
import { MockHytheServers } from './mock-hythe.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const FAKE_AGENT_SCRIPT = path.join(__dirname, 'fake-agent.mjs');
const MOCK_CODEX_SCRIPT = path.join(__dirname, 'mock-codex.mjs');
const CRASH_WORKER_SCRIPT = path.join(__dirname, 'crash-worker.mjs');
const FAKE_CLAUDE_HOST_SCRIPT = path.join(__dirname, 'fake-claude-host.mjs');
const CHANNEL_SERVER_DIST = path.join(ROOT_DIR, 'dist/claude-channel-server.js');
const STANDARD_MCP_BRIDGE = path.resolve(ROOT_DIR, '..', '..', 'mcp-stdio-http-bridge.cjs');
const TRIAL_LAUNCHER_DIST = path.join(ROOT_DIR, 'dist/trial-launcher.js');
const ROLLBACK_TRIAL_DIST = path.join(ROOT_DIR, 'dist/rollback-trial.js');

const TEST_SOCKET = `hythe-doorbell-test-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
assert.notEqual(TEST_SOCKET, 'devfleet', 'Test MUST NEVER touch devfleet');

function tmux(...args) {
  return execFileSync('tmux', ['-L', TEST_SOCKET, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(predicate, timeoutMs = 6000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await sleep(stepMs);
  }
  return false;
}

function readLines(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

function spawnFakeLane({ session, title, initialState, controlFile, receivedLog, workMs = 0 }) {
  const cmd = [
    process.execPath,
    FAKE_AGENT_SCRIPT,
    '--title',
    title,
    '--initial-state',
    initialState,
    '--control-file',
    controlFile,
    '--received-log',
    receivedLog,
    '--work-ms',
    String(workMs),
  ]
    .map((a) => `'${a.replace(/'/g, "'\\''")}'`)
    .join(' ');
  tmux('new-session', '-d', '-s', session, '-x', '160', '-y', '30', cmd);
}

function killSessionSafe(session) {
  try {
    tmux('kill-session', '-t', session);
  } catch {
    // already gone
  }
}

/**
 * Helper: signed raw HTTP request over Unix socket (for direct N1–N5 protocol probes).
 */
function rawSignedSocketRequest({
  socketPath,
  method,
  urlPath,
  sessionSecret,
  rawBody = '',
  contentType = 'application/json',
  timeoutMs = 2000,
}) {
  return new Promise((resolve, reject) => {
    const nonce = crypto.randomBytes(16).toString('hex');
    const auth = computeChannelRequestHmac(sessionSecret, method, urlPath, nonce, rawBody);
    const headers = {
      'x-hythe-channel-nonce': nonce,
      'x-hythe-channel-auth': auth,
    };
    if (method === 'POST') {
      headers['Content-Type'] = contentType;
      headers['Content-Length'] = Buffer.byteLength(rawBody, 'utf8');
    }
    const req = http.request(
      { socketPath, path: urlPath, method, headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const expectedRes = computeChannelResponseHmac(
            sessionSecret,
            nonce,
            res.statusCode ?? 0,
            raw,
          );
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {}
          resolve({
            statusCode: res.statusCode ?? 0,
            raw,
            json,
            resAuthValid: res.headers['x-hythe-channel-response-auth'] === expectedRes,
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (method === 'POST') req.write(rawBody);
    req.end();
  });
}

/**
 * Helper: creates an isolated valid restricted trial bundle and launches a REAL
 * `TrialLaneLauncher` -> `fake-claude-host.mjs` -> `dist/claude-channel-server.js`
 * OS process tree (real `/proc` lineage, real per-launch `bindingRecordFile`, real mutual HMAC).
 */
async function createIsolatedTrialChannel({
  dir,
  agentId = 'doorbell-trial-claude',
  handshakeMode = 'full',
  extraEnv = {},
  waitReady = true,
}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const socketPath = path.join(dir, `${agentId}.sock`);
  const bindingRecordFile = path.join(dir, `${agentId}.launch.json`);
  const settingsFile = path.join(dir, 'settings.json');
  const mcpConfigFile = path.join(dir, 'mcp-config.json');
  const launchScriptFile = path.join(dir, 'launch-trial-lane.sh');
  const framesLog = path.join(dir, 'mcp-frames.jsonl');
  const cmdFile = path.join(dir, 'host-cmd.txt');
  const stderrLog = path.join(dir, 'host-stderr.log');
  const busyFlagFile = path.join(dir, 'channel-busy.flag');

  const settingsRaw = fs.readFileSync(path.join(ROOT_DIR, 'trial-lane/settings.json'), 'utf8');
  fs.writeFileSync(settingsFile, settingsRaw, { mode: 0o600 });
  fs.chmodSync(settingsFile, 0o600);

  const mcpObj = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'trial-lane/mcp-config.example.json'), 'utf8'),
  );
  mcpObj.mcpServers.hythe.args = [
    '-u',
    'API_KEY',
    '-u',
    'NEURAL_API_KEY',
    '-u',
    'ADMIN_API_KEY',
    '-u',
    'HYTHE_API_KEY',
    '-u',
    'ENGRAM_API_KEY',
    '-u',
    'HYTHE_API_KEY_FILE',
    '-u',
    'NEURAL_API_KEY_FILE',
    '-u',
    'ENGRAM_API_KEY_FILE',
    '-u',
    'HYTHE_AGENT_KEY',
    '-u',
    'HYTHE_AGENT_TOKEN',
    'MCP_HOST=127.0.0.1',
    'MCP_PORT=6174',
    `HYTHE_AGENT_ID=${agentId}`,
    `HYTHE_AGENT_KEY_FILE=${path.join(dir, 'synthetic-agent.key')}`,
    'HYTHE_DISABLE_AUTO_REGISTER=1',
    'node',
    STANDARD_MCP_BRIDGE,
  ];
  mcpObj.mcpServers['hythe-doorbell-channel'].args = [
    'node',
    CHANNEL_SERVER_DIST,
    '--agent-id',
    agentId,
    '--socket',
    socketPath,
    '--binding-record-file',
    bindingRecordFile,
    '--settings-file',
    settingsFile,
    '--mcp-config-file',
    mcpConfigFile,
    '--launch-script-file',
    launchScriptFile,
  ];
  fs.writeFileSync(mcpConfigFile, JSON.stringify(mcpObj, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(mcpConfigFile, 0o600);

  const launchRaw = fs.readFileSync(
    path.join(ROOT_DIR, 'trial-lane/launch-trial-lane.example.sh'),
    'utf8',
  );
  fs.writeFileSync(launchScriptFile, launchRaw, { mode: 0o700 });
  fs.chmodSync(launchScriptFile, 0o700);

  const trialBundle = { settingsFile, mcpConfigFile, launchScriptFile };
  const launcher = new TrialLaneLauncher({
    agentId,
    socketPath,
    bindingRecordFile,
    trialBundle,
    sessionBin: process.execPath,
    sessionPrefixArgs: [FAKE_CLAUDE_HOST_SCRIPT],
    stdio: ['ignore', 'ignore', 'pipe'],
    extraEnv: {
      FAKE_HOST_FRAMES_LOG: framesLog,
      FAKE_HOST_CMD_FILE: cmdFile,
      FAKE_HOST_STDERR_LOG: stderrLog,
      FAKE_HOST_HANDSHAKE: handshakeMode,
      HYTHE_CHANNEL_BUSY_FILE: busyFlagFile,
      ...extraEnv,
    },
  });

  const record = await launcher.start();

  // Wait until the real child `claude-channel-server.js` has opened its Unix socket
  // and (if waitReady) completed the MCP initialize + notifications/initialized handshake.
  const sockReady = await waitFor(async () => {
    if (!fs.existsSync(socketPath)) return false;
    try {
      const r = await rawSignedSocketRequest({
        socketPath,
        method: 'GET',
        urlPath: '/status',
        sessionSecret: record.sessionSecret,
      });
      if (r.statusCode !== 200 || !r.resAuthValid) return false;
      if (waitReady && handshakeMode === 'full') {
        return r.json?.mcpState === 'ready';
      }
      return true;
    } catch {
      return false;
    }
  }, 5000);

  if (!sockReady) {
    const errOut = fs.existsSync(stderrLog) ? fs.readFileSync(stderrLog, 'utf8') : '';
    await launcher.stop();
    throw new Error(`Channel server did not become ready (mode=${handshakeMode}): ${errOut}`);
  }

  return {
    agentId,
    socketPath,
    bindingRecordFile,
    trialBundle,
    launcher,
    record,
    framesLog,
    cmdFile,
    stderrLog,
    busyFlagFile,
    setBusy: (b) => {
      if (b) fs.writeFileSync(busyFlagFile, '1\n', 'utf8');
      else if (fs.existsSync(busyFlagFile)) fs.unlinkSync(busyFlagFile);
    },
    sendHostCmd: (cmd) => fs.appendFileSync(cmdFile, cmd + '\n', 'utf8'),
    getMcpFrames: () => readLines(framesLog).map((l) => JSON.parse(l)),
    getChannelNotifications: () =>
      readLines(framesLog)
        .map((l) => JSON.parse(l))
        .filter((f) => f.method === 'notifications/claude/channel'),
    async stop() {
      await launcher.stop();
      if (fs.existsSync(socketPath)) {
        try {
          fs.unlinkSync(socketPath);
        } catch {}
      }
    },
  };
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hythe-doorbell-test-'));
  const apiKeyFile = path.join(tmpDir, 'synthetic-api.key');
  const trialKeyFile = path.join(tmpDir, 'synthetic-trial.key');
  const badModeKeyFile = path.join(tmpDir, 'bad-mode.key');
  const symlinkKeyFile = path.join(tmpDir, 'symlink.key');

  const syntheticApiKey = 'synthetic_test_api_key_00000000000000000000000000';
  const syntheticTrialKey = `hya1_${'a'.repeat(24)}_${'B'.repeat(43)}`;

  fs.writeFileSync(apiKeyFile, syntheticApiKey + '\n', { mode: 0o600 });
  fs.chmodSync(apiKeyFile, 0o600);
  fs.writeFileSync(trialKeyFile, syntheticTrialKey + '\n', { mode: 0o400 });
  fs.chmodSync(trialKeyFile, 0o400);
  fs.writeFileSync(badModeKeyFile, syntheticApiKey + '\n', { mode: 0o644 });
  fs.chmodSync(badModeKeyFile, 0o644);
  fs.symlinkSync(apiKeyFile, symlinkKeyFile);
  fs.chmodSync(MOCK_CODEX_SCRIPT, 0o755);

  const mock = new MockHytheServers({
    apiKey: syntheticApiKey,
    agentKeys: { 'doorbell-trial-claude': syntheticTrialKey },
    tenantId: 'default',
  });
  await mock.start();

  const paneInspector = new TmuxPaneInspector(TEST_SOCKET);
  const results = [];

  async function runCase(num, name, fn) {
    const caseDir = path.join(tmpDir, `case-${num}`);
    fs.mkdirSync(caseDir, { recursive: true, mode: 0o700 });
    const caseLogs = [];
    const logger = new StructuredLogger({
      logFile: path.join(caseDir, 'doorbell.jsonl'),
      writeToStdout: false,
      sink: (entry) => caseLogs.push(entry),
    });
    mock.messages.clear();
    mock.httpCalls.length = 0;
    mock.dropHeartbeatAckForLanes.clear();
    mock.reconcileDelayMs = 0;
    mock.onGetAiMessagesHook = null;
    mock.failNextGetMessageDetailCount = 0;
    mock.failNextReconcileCount = 0;
    mock.failNextWhoAmICount = 0;

    try {
      await fn({ caseDir, caseLogs, logger });
      results.push({ num, name, status: 'PASS' });
      console.log(`PASS [${num}] ${name}`);
    } catch (err) {
      results.push({ num, name, status: 'FAIL', error: err instanceof Error ? err.message : String(err) });
      console.error(`FAIL [${num}] ${name}:`, err);
      throw err;
    }
  }

  function makeConfig(caseDir, lanes, overrides = {}) {
    return normalizeConfig({
      tenantId: 'default',
      messageHubWsUrl: `ws://127.0.0.1:${mock.wsPort}`,
      hytheHttpUrl: `http://127.0.0.1:${mock.httpPort}`,
      apiKeyFile,
      tmuxSocket: TEST_SOCKET,
      dedupeFile: path.join(caseDir, 'dedupe.json'),
      offSwitchFile: path.join(caseDir, 'OFF'),
      logFile: path.join(caseDir, 'doorbell.jsonl'),
      allowedSenders: ['claude-desktop-ws01', 'grok'],
      allowedMessageTypes: ['task', 'query'],
      lanes,
      maxRingsPerHourPerLane: 6,
      rateLimitWindowMs: 3_600_000,
      maxMessageAgeMs: 900_000,
      maxFutureSkewMs: 60_000,
      heartbeatIntervalMs: 300,
      heartbeatAckTimeoutMs: 250,
      sleepJumpThresholdMs: 15_000,
      reconnectBaseMs: 80,
      reconnectMaxMs: 300,
      pendingPollIntervalMs: 60,
      maxHoldMs: 8_000,
      postDeliverDelayMs: 40,
      httpTimeoutMs: 4_000,
      replyTimeoutMs: 800,
      lateReplyWatchMs: 10_000,
      replyPollIntervalMs: 50,
      maxMetadataFetchRetries: 4,
      metadataRetryBaseMs: 40,
      metadataRetryMaxMs: 200,
      maxReconcileRetries: 4,
      reconcileRetryBaseMs: 40,
      reconcileRetryMaxMs: 200,
      maxReconcilePages: 10,
      maxReplySearchPages: 10,
      dedupeMaxEntries: 10_000,
      ...overrides,
    });
  }

  function makeTrialChannelLane(ch, overrides = {}) {
    const { claudeChannel: ccOverrides, ...restOverrides } = overrides;
    return {
      agentId: ch.agentId,
      deliveryMode: 'claude-channel',
      tmuxTarget: 'doorbell-trial:0.0',
      enabled: true,
      expectedCommands: ['claude'],
      permissionBypassing: false,
      enforcedReadAndReplyOnly: true,
      agentKeyFile: trialKeyFile,
      ...restOverrides,
      claudeChannel: {
        socketPath: ch.socketPath,
        bindingRecordFile: ch.bindingRecordFile,
        trialBundle: ch.trialBundle,
        expectedSessionExe: process.execPath,
        timeoutMs: 2000,
        ...(ccOverrides || {}),
      },
    };
  }

  function makeCodexLane(caseDir, overrides = {}) {
    const mockLog = path.join(caseDir, 'codex-mock.log');
    const { codexQueue: cqOverrides, ...restOverrides } = overrides;
    return {
      lane: {
        agentId: 'codex-ascend',
        deliveryMode: 'codex-queue',
        tmuxTarget: 'ascend-site:1.0',
        enabled: true,
        expectedCommands: ['codex'],
        permissionBypassing: false,
        ...restOverrides,
        codexQueue: {
          threadId: '11111111-2222-3333-4444-555555555555',
          codexBin: MOCK_CODEX_SCRIPT,
          codexHome: caseDir,
          timeoutMs: 1500,
          ...(cqOverrides || {}),
        },
      },
      mockLog,
    };
  }

  function assertNoSecretsOrBodiesLeaked(caseDir, caseLogs) {
    const serializedLogs = JSON.stringify(caseLogs);
    const logFileRaw = fs.existsSync(path.join(caseDir, 'doorbell.jsonl'))
      ? fs.readFileSync(path.join(caseDir, 'doorbell.jsonl'), 'utf8')
      : '';
    for (const forbidden of [
      syntheticApiKey,
      syntheticTrialKey,
      'SECRET_BODY_MUST_NEVER_LEAK',
      'SECRET_PREVIEW_MUST_NEVER_LEAK',
    ]) {
      assert.ok(!serializedLogs.includes(forbidden), `Logs leaked forbidden token: ${forbidden}`);
      assert.ok(!logFileRaw.includes(forbidden), `JSONL file leaked forbidden token: ${forbidden}`);
    }
  }

  try {
    // Baseline unit checks
    assert.throws(() => readProtectedSecretFile(badModeKeyFile, 'bad'), /mode 0400 or 0600/i);
    assert.throws(() => readProtectedSecretFile(symlinkKeyFile, 'sym'), /symlink/i);
    assert.ok(DEFAULT_LANES.every((l) => l.enabled === false), 'ALL default lanes must be disabled');
    const exampleCfg = loadConfigFile(path.join(ROOT_DIR, 'config.example.json'));
    assert.ok(exampleCfg.lanes.every((l) => l.enabled === false), 'config.example.json lanes must be disabled');

    // =========================================================================
    // CASE 1: idle — native claude-channel (real supervisor + /proc lineage + mutual HMAC) + codex-queue
    // =========================================================================
    await runCase(1, 'idle', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const { lane: codexLane, mockLog: codexLog } = makeCodexLane(caseDir);
      process.env.MOCK_CODEX_LOG = codexLog;
      delete process.env.MOCK_CODEX_MODE;

      // Verify MCP initialize declared ONLY claude/channel (NO permission relay, ZERO tools).
      const initResp = ch.getMcpFrames().find((f) => f.id === 1);
      assert.deepEqual(initResp.result.capabilities.experimental, { 'claude/channel': {} });
      assert.equal(initResp.result.capabilities.experimental['claude/channel/permission'], undefined);
      ch.sendHostCmd(`send_raw:${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}`);
      const gotTools = await waitFor(() => ch.getMcpFrames().some((f) => f.id === 2), 2000);
      assert.ok(gotTools);
      assert.deepEqual(ch.getMcpFrames().find((f) => f.id === 2).result.tools, []);

      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch), codexLane]);
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(
          await waitFor(
            () =>
              serviceConnected(service, 'doorbell-trial-claude') &&
              serviceConnected(service, 'codex-ascend'),
          ),
        );

        mock.addMessage({
          id: 'msg-idle-ch-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(
          await waitFor(
            () => service.getDedupeRecord('doorbell-trial-claude', 'msg-idle-ch-001')?.status === 'awaiting_reply',
          ),
        );

        const notes = ch.getChannelNotifications();
        assert.equal(notes.length, 1);
        assert.equal(
          notes[0].params.content,
          buildCanonicalChannelRingLine('msg-idle-ch-001', 'claude-desktop-ws01'),
        );
        assert.ok(isValidFixedRingLine(notes[0].params.content, 'msg-idle-ch-001', 'claude-desktop-ws01'));
        assert.ok(!notes[0].params.content.includes('SECRET_BODY'));
        assert.ok(!notes[0].params.content.includes('SECRET_PREVIEW'));

        mock.addMessage(
          {
            id: 'reply-idle-ch-001',
            from: 'doorbell-trial-claude',
            authoredBy: 'doorbell-trial-claude',
            to: 'claude-desktop-ws01',
            messageType: 'response',
            attributionSource: 'credential',
            content: 'Done reviewing msg-idle-ch-001.',
          },
          { pushWs: false },
        );
        assert.ok(
          await waitFor(
            () => service.getDedupeRecord('doorbell-trial-claude', 'msg-idle-ch-001')?.status === 'replied',
          ),
        );

        // Codex native queue delivery (NEVER passes --resume)
        mock.addMessage({
          id: 'msg-idle-cdx-001',
          from: 'grok',
          authoredBy: 'grok',
          to: 'codex-ascend',
          messageType: 'query',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(
            () => service.getDedupeRecord('codex-ascend', 'msg-idle-cdx-001')?.status === 'awaiting_reply',
          ),
        );
        const invocations = readLines(codexLog).map((l) => JSON.parse(l));
        assert.equal(invocations.length, 1);
        assert.ok(!invocations[0].args.includes('--resume'), 'codex queue MUST NEVER pass --resume');
        assert.equal(invocations[0].args[0], 'queue');

        mock.addMessage(
          {
            id: 'reply-idle-cdx-001',
            from: 'codex-ascend',
            authoredBy: 'codex-ascend',
            to: 'grok',
            messageType: 'response',
            attributionSource: 'credential',
            content: 'Checked msg-idle-cdx-001 cleanly.',
          },
          { pushWs: false },
        );
        assert.ok(
          await waitFor(
            () => service.getDedupeRecord('codex-ascend', 'msg-idle-cdx-001')?.status === 'replied',
          ),
        );

        assert.ok(mock.httpCalls.every((c) => c.args.markAsRead === false));
        assert.equal(mock.upgradeAuthErrors.length, 0);
        assertNoSecretsOrBodiesLeaked(caseDir, caseLogs);
      } finally {
        await service.stop();
        await ch.stop();
        delete process.env.MOCK_CODEX_LOG;
      }
    });

    // =========================================================================
    // CASE 2: busy — channel holds while busy + read-only tmux busy classifier
    // =========================================================================
    await runCase(2, 'busy', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      ch.setBusy(true);

      const session = 'doorbell-busy';
      const controlFile = path.join(caseDir, 'ctrl.txt');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'busy', controlFile, receivedLog });

      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)]);
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(
          await waitFor(async () => {
            const insp = await paneInspector.inspectPane({
              tmuxTarget: `${session}:0.0`,
              expectedCommands: ['claude', 'node'],
            });
            return insp.verdict === 'busy';
          }),
        );
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));

        mock.addMessage({
          id: 'msg-busy-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(
          await waitFor(() =>
            caseLogs.some((e) => e.event === 'ring_held' && e.verdict === 'channel_busy'),
          ),
        );
        assert.equal(ch.getChannelNotifications().length, 0);

        ch.setBusy(false);
        assert.ok(
          await waitFor(
            () => service.getDedupeRecord('doorbell-trial-claude', 'msg-busy-001')?.status === 'awaiting_reply',
          ),
        );
        assert.equal(ch.getChannelNotifications().length, 1);
        assert.equal(readLines(receivedLog).length, 0);
      } finally {
        await service.stop();
        await ch.stop();
        killSessionSafe(session);
      }
    });

    // =========================================================================
    // CASE 3: half-typed input (read-only pane classifier)
    // =========================================================================
    await runCase(3, 'half-typed input', async ({ caseDir }) => {
      const session = 'doorbell-half';
      const controlFile = path.join(caseDir, 'ctrl.txt');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'half_typed', controlFile, receivedLog });
      try {
        assert.ok(
          await waitFor(async () => {
            const insp = await paneInspector.inspectPane({
              tmuxTarget: `${session}:0.0`,
              expectedCommands: ['claude', 'node'],
            });
            return insp.verdict === 'half_typed_input';
          }),
        );
        assert.equal(readLines(receivedLog).length, 0);
      } finally {
        killSessionSafe(session);
      }
    });

    // =========================================================================
    // CASE 4: ghost text (read-only pane classifier)
    // =========================================================================
    await runCase(4, 'ghost text', async ({ caseDir }) => {
      const session = 'doorbell-ghost';
      const controlFile = path.join(caseDir, 'ctrl.txt');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'ghost', controlFile, receivedLog });
      try {
        assert.ok(
          await waitFor(async () => {
            const insp = await paneInspector.inspectPane({
              tmuxTarget: `${session}:0.0`,
              expectedCommands: ['claude', 'node'],
            });
            return insp.verdict === 'idle' && insp.ghostTextDetected === true;
          }),
        );
        assert.equal(readLines(receivedLog).length, 0);
      } finally {
        killSessionSafe(session);
      }
    });

    // =========================================================================
    // CASE 5: dead pane / stopped session (binding record removed on exit)
    // =========================================================================
    await runCase(5, 'dead pane', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const lane = makeTrialChannelLane(ch);
      await ch.stop(); // session exited -> binding record & socket gone

      const session = 'doorbell-dead';
      tmux('new-session', '-d', '-s', session, 'sh', '-c', 'sleep 0.2');
      tmux('set-option', '-t', session, 'remain-on-exit', 'on');

      const cfg = makeConfig(caseDir, [lane]);
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(
          await waitFor(async () => {
            const insp = await paneInspector.inspectPane({
              tmuxTarget: `${session}:0.0`,
              expectedCommands: ['claude', 'node'],
            });
            return insp.verdict === 'dead_pane' && insp.paneDead === true;
          }),
        );
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));

        mock.addMessage({
          id: 'msg-dead-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(
          await waitFor(() =>
            caseLogs.some(
              (e) =>
                e.event === 'ring_refused_recipient_unsafe' &&
                e.messageId === 'msg-dead-001' &&
                e.verdict === 'launch_binding_record_missing',
            ),
          ),
        );
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // =========================================================================
    // CASE 6: bare shell + uninitialized MCP channel session
    // =========================================================================
    await runCase(6, 'bare shell', async ({ caseDir, caseLogs, logger }) => {
      const session = 'doorbell-shell';
      tmux('new-session', '-d', '-s', session, 'bash', '--norc', '--noprofile');

      const ch = await createIsolatedTrialChannel({
        dir: path.join(caseDir, 'ch'),
        handshakeMode: 'none',
        waitReady: false,
      });
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)]);
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(
          await waitFor(async () => {
            const insp = await paneInspector.inspectPane({
              tmuxTarget: `${session}:0.0`,
              expectedCommands: ['claude', 'node'],
            });
            return insp.verdict === 'bare_shell';
          }),
        );
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));
        mock.addMessage({
          id: 'msg-uninit-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(() =>
            caseLogs.some(
              (e) =>
                e.event === 'ring_held' &&
                e.messageId === 'msg-uninit-001' &&
                e.verdict === 'channel_mcp_not_ready',
            ),
          ),
        );
        assert.equal(ch.getChannelNotifications().length, 0);
      } finally {
        await service.stop();
        await ch.stop();
        killSessionSafe(session);
      }
    });

    // =========================================================================
    // CASE 7: duplicate (composite key tenant:lane:messageId)
    // =========================================================================
    await runCase(7, 'duplicate', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)]);
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));
        const msg = mock.addMessage({
          id: 'msg-dup-001',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(
            () => service.getDedupeRecord('doorbell-trial-claude', 'msg-dup-001')?.status === 'awaiting_reply',
          ),
        );
        mock.pushMessageNew(msg);
        mock.pushMessageNew(msg);
        assert.ok(
          await waitFor(() => caseLogs.some((e) => e.event === 'ring_deduped' && e.messageId === 'msg-dup-001')),
        );
        await sleep(120);
        assert.equal(ch.getChannelNotifications().length, 1);
      } finally {
        await service.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 8: disconnect and catch-up + WS event buffering during reconcile
    // =========================================================================
    await runCase(8, 'disconnect and catch-up', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)]);
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));

        mock.reconcileDelayMs = 150;
        let injectedDuringReconcile = false;
        mock.onGetAiMessagesHook = (args) => {
          const isCatchup = !args.from && (args.unreadOnly === true || Boolean(args.since));
          if (isCatchup && !injectedDuringReconcile) {
            injectedDuringReconcile = true;
            setTimeout(() => {
              mock.addMessage({
                id: 'msg-buffered-002',
                from: 'grok',
                authoredBy: 'grok',
                to: 'doorbell-trial-claude',
                messageType: 'query',
                attributionSource: 'credential',
              });
            }, 30);
          }
        };

        mock.forceDisconnectLane('doorbell-trial-claude');
        mock.addMessage(
          {
            id: 'msg-missed-001',
            from: 'claude-desktop-ws01',
            authoredBy: 'claude-desktop-ws01',
            to: 'doorbell-trial-claude',
            messageType: 'task',
            attributionSource: 'credential',
          },
          { pushWs: false },
        );

        assert.ok(
          await waitFor(
            () =>
              service.getDedupeRecord('doorbell-trial-claude', 'msg-missed-001')?.status === 'awaiting_reply' &&
              service.getDedupeRecord('doorbell-trial-claude', 'msg-buffered-002')?.status === 'awaiting_reply',
          ),
        );
        assert.ok(caseLogs.some((e) => e.event === 'ws_event_buffered_during_reconcile'));
        assert.equal(ch.getChannelNotifications().length, 2);
      } finally {
        await service.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 9: two rings together + rate limit cap
    // =========================================================================
    await runCase(9, 'two rings together', async ({ caseDir, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)], { maxRingsPerHourPerLane: 6 });
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));
        mock.addMessage({
          id: 'msg-pair-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        mock.addMessage({
          id: 'msg-pair-002',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'query',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(
            () =>
              service.getDedupeRecord('doorbell-trial-claude', 'msg-pair-001')?.status === 'awaiting_reply' &&
              service.getDedupeRecord('doorbell-trial-claude', 'msg-pair-002')?.status === 'awaiting_reply',
          ),
        );
        assert.equal(ch.getChannelNotifications().length, 2);

        const rl = new LaneRateLimiter(6, 3_600_000);
        const t0 = 1_000_000;
        for (let i = 0; i < 6; i++) {
          assert.equal(rl.canRing('doorbell-trial-claude', t0 + i * 1000).allowed, true);
          rl.recordRing('doorbell-trial-claude', t0 + i * 1000);
        }
        assert.equal(rl.canRing('doorbell-trial-claude', t0 + 10_000).allowed, false);
      } finally {
        await service.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 10: unknown sender
    // =========================================================================
    await runCase(10, 'unknown sender', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)]);
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));
        mock.addMessage({
          id: 'msg-unknown-001',
          from: 'stranger-bot',
          authoredBy: 'stranger-bot',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(() =>
            caseLogs.some((e) => e.event === 'ring_rejected' && e.reason === 'sender_not_allowlisted'),
          ),
        );
        assert.equal(ch.getChannelNotifications().length, 0);
      } finally {
        await service.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 11: unproven sender + broadcast/forwarded rejection
    // =========================================================================
    await runCase(11, 'unproven sender', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)]);
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));
        mock.addMessage({
          id: 'msg-unproven-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'asserted',
        });
        mock.addMessage({
          id: 'msg-broadcast-002',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          requestedTo: '*',
        });
        mock.addMessage({
          id: 'msg-forwarded-003',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          requestedFrom: 'some-other-agent',
        });
        assert.ok(
          await waitFor(
            () =>
              caseLogs.some((e) => e.messageId === 'msg-unproven-001' && e.reason === 'unproven_sender') &&
              caseLogs.some((e) => e.messageId === 'msg-broadcast-002' && e.reason === 'not_direct_message') &&
              caseLogs.some(
                (e) => e.messageId === 'msg-forwarded-003' && e.reason === 'forwarded_or_sender_unverified',
              ),
          ),
        );
        assert.equal(ch.getChannelNotifications().length, 0);
      } finally {
        await service.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 12: response type rejected
    // =========================================================================
    await runCase(12, 'response type', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)]);
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));
        mock.addMessage({
          id: 'msg-resp-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'response',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(() =>
            caseLogs.some((e) => e.event === 'ring_rejected' && e.reason === 'message_type_not_allowed'),
          ),
        );
        assert.equal(ch.getChannelNotifications().length, 0);
      } finally {
        await service.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 13: off switch
    // =========================================================================
    await runCase(13, 'off switch', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)]);
      fs.writeFileSync(cfg.offSwitchFile, 'OFF\n', 'utf8');
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));
        mock.addMessage({
          id: 'msg-off-001',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(() =>
            caseLogs.some((e) => e.event === 'delivery_blocked_off_switch' && e.messageId === 'msg-off-001'),
          ),
        );
        assert.equal(ch.getChannelNotifications().length, 0);

        fs.unlinkSync(cfg.offSwitchFile);
        assert.ok(
          await waitFor(
            () => service.getDedupeRecord('doorbell-trial-claude', 'msg-off-001')?.status === 'awaiting_reply',
          ),
        );
        assert.equal(ch.getChannelNotifications().length, 1);
      } finally {
        await service.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 14: approval prompt on screen + F1 verification (zero tmux typing)
    // =========================================================================
    await runCase(14, 'approval prompt on screen', async ({ caseDir }) => {
      const session = 'doorbell-approval';
      const controlFile = path.join(caseDir, 'ctrl.txt');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'approval', controlFile, receivedLog });
      try {
        assert.ok(
          await waitFor(async () => {
            const insp = await paneInspector.inspectPane({
              tmuxTarget: `${session}:0.0`,
              expectedCommands: ['claude', 'node'],
            });
            return insp.verdict === 'approval_prompt';
          }),
        );
        assert.equal(
          analyzeCapturedPane('Do you want to proceed?\n❯ 1. Yes\n  2. Yes, allow\n  3. No').verdict,
          'approval_prompt',
        );
        assert.equal(readLines(receivedLog).length, 0);
      } finally {
        killSessionSafe(session);
      }

      assert.throws(
        () =>
          makeConfig(caseDir, [
            {
              agentId: 'doorbell-trial-claude',
              deliveryMode: 'tmux-fallback',
              tmuxTarget: 'doorbell-trial:0.0',
              enabled: true,
              expectedCommands: ['claude'],
              permissionBypassing: false,
              enforcedReadAndReplyOnly: true,
            },
          ]),
        /tmux-fallback.*removed/i,
      );

      const srcDir = path.join(ROOT_DIR, 'src');
      for (const f of fs.readdirSync(srcDir).filter((n) => n.endsWith('.ts'))) {
        const content = fs.readFileSync(path.join(srcDir, f), 'utf8');
        const nonComments = content
          .split('\n')
          .filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//'))
          .join('\n');
        assert.ok(!nonComments.includes('send-keys'), `Source ${f} must have ZERO send-keys`);
      }
    });

    // =========================================================================
    // CASE 15: interruption mid-delivery -> unclear & NEVER auto-resend
    // =========================================================================
    await runCase(15, 'interruption', async ({ caseDir, caseLogs, logger }) => {
      const { lane: codexLane, mockLog: codexLog } = makeCodexLane(caseDir, {
        codexQueue: { timeoutMs: 250 },
      });
      process.env.MOCK_CODEX_LOG = codexLog;
      process.env.MOCK_CODEX_MODE = 'hang';

      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const cfg = makeConfig(caseDir, [codexLane, makeTrialChannelLane(ch, { claudeChannel: { timeoutMs: 250 } })]);
      const service = new DirectDoorbellService(cfg, logger, {
        afterMarkInProgressHook: async (laneId, messageId) => {
          if (laneId === 'doorbell-trial-claude' && messageId === 'msg-int-ch-001') {
            await ch.stop();
          }
        },
      });
      service.start();
      try {
        assert.ok(
          await waitFor(
            () =>
              serviceConnected(service, 'codex-ascend') &&
              serviceConnected(service, 'doorbell-trial-claude'),
          ),
        );
        const cdxMsg = mock.addMessage({
          id: 'msg-int-cdx-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'codex-ascend',
          messageType: 'task',
          attributionSource: 'credential',
        });
        const chMsg = mock.addMessage({
          id: 'msg-int-ch-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(
            () =>
              service.getDedupeRecord('codex-ascend', 'msg-int-cdx-001')?.status === 'unclear' &&
              service.getDedupeRecord('doorbell-trial-claude', 'msg-int-ch-001')?.status === 'unclear',
          ),
        );
        delete process.env.MOCK_CODEX_MODE;
        mock.pushMessageNew(cdxMsg);
        mock.pushMessageNew(chMsg);
        assert.ok(
          await waitFor(
            () =>
              caseLogs.some(
                (e) =>
                  e.event === 'ring_deduped' &&
                  e.messageId === 'msg-int-cdx-001' &&
                  e.reason === 'previously_unclear_never_resend',
              ) &&
              caseLogs.some(
                (e) =>
                  e.event === 'ring_deduped' &&
                  e.messageId === 'msg-int-ch-001' &&
                  e.reason === 'previously_unclear_never_resend',
              ),
          ),
        );
        assert.equal(readLines(codexLog).length, 1);
      } finally {
        await service.stop();
        await ch.stop();
        delete process.env.MOCK_CODEX_LOG;
        delete process.env.MOCK_CODEX_MODE;
      }
    });

    // =========================================================================
    // CASE 16: stale, archived, and superseded messages rejected
    // =========================================================================
    await runCase(16, 'stale message', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)], { maxMessageAgeMs: 60_000 });
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));
        mock.addMessage({
          id: 'msg-stale-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          timestamp: new Date(Date.now() - 120_000).toISOString(),
        });
        mock.addMessage({
          id: 'msg-archived-002',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          archivedAt: new Date().toISOString(),
        });
        mock.addMessage({
          id: 'msg-superseded-003',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          supersededBy: 'msg-newer-999',
        });
        assert.ok(
          await waitFor(
            () =>
              caseLogs.some((e) => e.messageId === 'msg-stale-001' && e.reason === 'stale_message') &&
              caseLogs.some((e) => e.messageId === 'msg-archived-002' && e.reason === 'message_archived') &&
              caseLogs.some((e) => e.messageId === 'msg-superseded-003' && e.reason === 'message_superseded'),
          ),
        );
        assert.equal(ch.getChannelNotifications().length, 0);
      } finally {
        await service.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 17: computer sleep and reconnect (heartbeat.ack timeout + clock jump)
    // =========================================================================
    await runCase(17, 'computer sleep and reconnect', async ({ caseDir, caseLogs, logger }) => {
      let fakeNow = Date.now();
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)], {
        heartbeatIntervalMs: 120,
        heartbeatAckTimeoutMs: 100,
        sleepJumpThresholdMs: 15_000,
      });
      const service = new DirectDoorbellService(cfg, logger, { nowFn: () => fakeNow });
      service.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));
        mock.dropHeartbeatAckForLanes.add('doorbell-trial-claude');
        assert.ok(await waitFor(() => caseLogs.some((e) => e.event === 'ws_heartbeat_ack_timeout')));
        mock.dropHeartbeatAckForLanes.delete('doorbell-trial-claude');
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));

        fakeNow += 60_000;
        mock.addMessage(
          {
            id: 'msg-sleep-001',
            from: 'grok',
            authoredBy: 'grok',
            to: 'doorbell-trial-claude',
            messageType: 'task',
            attributionSource: 'credential',
            timestamp: new Date(fakeNow - 5_000).toISOString(),
          },
          { pushWs: false },
        );
        assert.equal(service.triggerClockJumpCheck('doorbell-trial-claude'), true);
        assert.ok(
          await waitFor(
            () => service.getDedupeRecord('doorbell-trial-claude', 'msg-sleep-001')?.status === 'awaiting_reply',
          ),
        );
        assert.equal(ch.getChannelNotifications().length, 1);
      } finally {
        await service.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 18: orderly stop() await + REAL SIGKILL child-process crash tests (F4)
    // =========================================================================
    await runCase(18, 'crash before the reply (orderly stop + real SIGKILL)', async ({ caseDir, caseLogs, logger }) => {
      // Part A: Orderly stop() awaits in-flight delivery
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch-a') });
      let nowMs = Date.now();
      const cfgA = makeConfig(caseDir, [makeTrialChannelLane(ch)], {
        dedupeFile: path.join(caseDir, 'dedupe-orderly.json'),
        replyTimeoutMs: 500,
        replyPollIntervalMs: 40,
      });
      const svc1 = new DirectDoorbellService(cfgA, logger, {
        nowFn: () => nowMs,
        afterMarkInProgressHook: async () => {
          await sleep(120);
        },
      });
      svc1.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(svc1, 'doorbell-trial-claude')));
        mock.addMessage({
          id: 'msg-orderly-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          timestamp: new Date(nowMs).toISOString(),
        });
        assert.ok(
          await waitFor(
            () => svc1.getDedupeRecord('doorbell-trial-claude', 'msg-orderly-001')?.status === 'in_progress',
          ),
        );
        await svc1.stop();
        const persistedA = JSON.parse(fs.readFileSync(cfgA.dedupeFile, 'utf8'));
        assert.equal(persistedA.entries['default:doorbell-trial-claude:msg-orderly-001'].status, 'awaiting_reply');

        const svc2 = new DirectDoorbellService(cfgA, logger, { nowFn: () => nowMs });
        svc2.start();
        try {
          assert.ok(await waitFor(() => serviceConnected(svc2, 'doorbell-trial-claude')));
          nowMs += 1_000;
          assert.ok(
            await waitFor(
              () => svc2.getDedupeRecord('doorbell-trial-claude', 'msg-orderly-001')?.status === 'no_reply',
            ),
          );
          assert.equal(ch.getChannelNotifications().length, 1);
        } finally {
          await svc2.stop();
        }
      } finally {
        await ch.stop();
      }

      // Part B: REAL OS SIGKILL during `in_progress`
      mock.messages.clear();
      const chB = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch-b') });
      const dedupeB = path.join(caseDir, 'dedupe-sigkill-inprog.json');
      const cfgPathB = path.join(caseDir, 'cfg-sigkill-inprog.json');
      const sigFileB = path.join(caseDir, 'sig-inprog.txt');
      const cfgB = makeConfig(caseDir, [makeTrialChannelLane(chB)], { dedupeFile: dedupeB });
      fs.writeFileSync(cfgPathB, JSON.stringify(cfgB, null, 2), { mode: 0o600 });

      const childB = spawn(
        process.execPath,
        [
          CRASH_WORKER_SCRIPT,
          '--config',
          cfgPathB,
          '--mode',
          'kill_in_progress',
          '--signal-file',
          sigFileB,
          '--target-msg-id',
          'msg-sigkill-inprog-001',
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
      try {
        assert.ok(await waitFor(() => mock.wsClients.size > 0, 4000));
        await sleep(100);
        const msgB = mock.addMessage({
          id: 'msg-sigkill-inprog-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(await waitFor(() => fs.existsSync(sigFileB), 5000));
        const exitB = new Promise((resolve) => childB.once('exit', (code, signal) => resolve({ code, signal })));
        childB.kill('SIGKILL');
        assert.equal((await exitB).signal, 'SIGKILL');

        const rawB = JSON.parse(fs.readFileSync(dedupeB, 'utf8'));
        assert.equal(rawB.entries['default:doorbell-trial-claude:msg-sigkill-inprog-001'].status, 'in_progress');

        const recoverB = new DirectDoorbellService(cfgB, logger);
        recoverB.start();
        try {
          assert.ok(await waitFor(() => serviceConnected(recoverB, 'doorbell-trial-claude')));
          assert.equal(
            recoverB.getDedupeRecord('doorbell-trial-claude', 'msg-sigkill-inprog-001')?.status,
            'unclear',
          );
          assert.ok(caseLogs.some((e) => e.event === 'dedupe_in_progress_promoted_unclear'));
          mock.pushMessageNew(msgB);
          await sleep(150);
          assert.equal(chB.getChannelNotifications().length, 0);
        } finally {
          await recoverB.stop();
        }
      } finally {
        if (!childB.killed) childB.kill('SIGKILL');
        await chB.stop();
      }

      // Part C: REAL OS SIGKILL AFTER `awaiting_reply`
      mock.messages.clear();
      const chC = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch-c') });
      const dedupeC = path.join(caseDir, 'dedupe-sigkill-await.json');
      const cfgPathC = path.join(caseDir, 'cfg-sigkill-await.json');
      const sigFileC = path.join(caseDir, 'sig-await.txt');
      const cfgC = makeConfig(caseDir, [makeTrialChannelLane(chC)], { dedupeFile: dedupeC });
      fs.writeFileSync(cfgPathC, JSON.stringify(cfgC, null, 2), { mode: 0o600 });

      const childC = spawn(
        process.execPath,
        [
          CRASH_WORKER_SCRIPT,
          '--config',
          cfgPathC,
          '--mode',
          'kill_awaiting_reply',
          '--signal-file',
          sigFileC,
          '--target-msg-id',
          'msg-sigkill-await-001',
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
      try {
        assert.ok(await waitFor(() => mock.wsClients.size > 0, 4000));
        await sleep(100);
        const msgC = mock.addMessage({
          id: 'msg-sigkill-await-001',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(await waitFor(() => fs.existsSync(sigFileC), 5000));
        const exitC = new Promise((resolve) => childC.once('exit', (code, signal) => resolve({ code, signal })));
        childC.kill('SIGKILL');
        assert.equal((await exitC).signal, 'SIGKILL');
        assert.equal(chC.getChannelNotifications().length, 1);

        const recoverC = new DirectDoorbellService(cfgC, logger);
        recoverC.start();
        try {
          assert.ok(await waitFor(() => serviceConnected(recoverC, 'doorbell-trial-claude')));
          mock.pushMessageNew(msgC);
          mock.addMessage(
            {
              id: 'reply-sigkill-await-001',
              from: 'doorbell-trial-claude',
              authoredBy: 'doorbell-trial-claude',
              to: 'grok',
              messageType: 'response',
              attributionSource: 'credential',
              content: 'Recovered reply for msg-sigkill-await-001',
            },
            { pushWs: false },
          );
          assert.ok(
            await waitFor(
              () => recoverC.getDedupeRecord('doorbell-trial-claude', 'msg-sigkill-await-001')?.status === 'replied',
            ),
          );
          assert.equal(chC.getChannelNotifications().length, 1);
        } finally {
          await recoverC.stop();
        }
      } finally {
        if (!childC.killed) childC.kill('SIGKILL');
        await chC.stop();
      }
    });

    // =========================================================================
    // CASE 19: pane reused by another program + unsafe socket permissions
    // =========================================================================
    await runCase(19, 'pane reused by another program / unsafe socket perms', async ({ caseDir, caseLogs, logger }) => {
      const session = 'doorbell-reused';
      tmux('new-session', '-d', '-s', session, 'python3', '-c', 'import time; time.sleep(30)');
      try {
        assert.ok(
          await waitFor(async () => {
            const insp = await paneInspector.inspectPane({
              tmuxTarget: `${session}:0.0`,
              expectedCommands: ['claude'],
            });
            return insp.verdict === 'unexpected_command' && insp.command === 'python3';
          }),
        );
      } finally {
        killSessionSafe(session);
      }

      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)]);
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));
        fs.chmodSync(ch.socketPath, 0o644);
        mock.addMessage({
          id: 'msg-badperm-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(() =>
            caseLogs.some(
              (e) =>
                e.event === 'ring_refused_recipient_unsafe' &&
                e.messageId === 'msg-badperm-001' &&
                e.verdict === 'channel_socket_unsafe_permissions',
            ),
          ),
        );
      } finally {
        await service.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 20: dedicated trial lane bundle validation, config gating, & Claude binary flags
    // =========================================================================
    await runCase(20, 'dedicated trial lane bundle validation & config gating', async ({ caseDir }) => {
      const settings = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'trial-lane/settings.json'), 'utf8'));
      const mcpConfig = JSON.parse(
        fs.readFileSync(path.join(ROOT_DIR, 'trial-lane/mcp-config.example.json'), 'utf8'),
      );
      const launchScript = fs.readFileSync(
        path.join(ROOT_DIR, 'trial-lane/launch-trial-lane.example.sh'),
        'utf8',
      );

      const valid = validateTrialLaneBundle({
        settings,
        mcpConfig,
        launchScript,
        expectedAgentId: 'doorbell-trial-claude',
      });
      assert.equal(valid.valid, true, `Valid trial bundle must pass: ${valid.errors.join('; ')}`);

      for (const t of ALLOWED_TRIAL_HYTHE_TOOLS) {
        assert.equal(evaluateTrialToolCall(settings, t).decision, 'allow');
      }
      for (const denied of ['Bash', 'Bash(rm -rf /)', 'Write', 'Edit', 'Read', 'mcp__hythe__create_entities', 'mcp__hythe__add_observations']) {
        assert.equal(evaluateTrialToolCall(settings, denied).decision, 'deny');
      }

      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      try {
        assert.throws(
          () => makeConfig(caseDir, [makeTrialChannelLane(ch, { enforcedReadAndReplyOnly: false })]),
          /enforcedReadAndReplyOnly/i,
        );
        assert.throws(
          () => makeConfig(caseDir, [makeTrialChannelLane(ch, { permissionBypassing: true })]),
          /permissionBypassing/i,
        );
        assert.throws(
          () =>
            makeConfig(caseDir, [
              {
                agentId: 'claude-hythe',
                deliveryMode: 'unavailable',
                tmuxTarget: 'claude-hythe:0.0',
                enabled: true,
                expectedCommands: ['claude'],
                permissionBypassing: true,
              },
            ]),
          /unavailable/i,
        );

        const tampered = JSON.parse(fs.readFileSync(ch.trialBundle.settingsFile, 'utf8'));
        tampered.permissions.allow.push('Bash');
        fs.writeFileSync(ch.trialBundle.settingsFile, JSON.stringify(tampered), { mode: 0o600 });
        assert.equal(loadAndVerifyTrialLaneBundle(ch.trialBundle, 'doorbell-trial-claude').valid, false);
        assert.throws(() => makeConfig(caseDir, [makeTrialChannelLane(ch)]), /failed trial bundle validation/i);
      } finally {
        await ch.stop();
      }

      let claudeWhich = '';
      try {
        claudeWhich = execFileSync('which', ['claude'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      } catch {
        claudeWhich = '';
      }
      if (claudeWhich) {
        const claudeHelp = execFileSync('claude', ['--help'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        for (const flag of ['--restricted', '--tools', '--permission-mode', '--strict-mcp-config', '--settings', '--allowedTools', '--disallowedTools']) {
          assert.ok(claudeHelp.includes(flag));
        }
        const claudeRealBin = fs.realpathSync(claudeWhich);
        const binBuf = fs.readFileSync(claudeRealBin);
        assert.ok(binBuf.includes('--channels'));
        assert.ok(binBuf.includes('--dangerously-load-development-channels'));
      } else if (process.env.CI !== 'true') {
        assert.fail('Expected installed claude binary on local WS01 host');
      }
    });

    // =========================================================================
    // CASE 21: Reply attribution negative & positive checks (F3)
    // =========================================================================
    await runCase(21, 'reply attribution negative & positive checks', async ({ caseDir, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const nowMs = Date.now();
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)], {
        replyTimeoutMs: 5_000,
        replyPollIntervalMs: 40,
      });
      const service = new DirectDoorbellService(cfg, logger, { nowFn: () => nowMs });
      service.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));
        mock.addMessage({
          id: 'msg-attr-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          timestamp: new Date(nowMs).toISOString(),
        });
        assert.ok(
          await waitFor(
            () => service.getDedupeRecord('doorbell-trial-claude', 'msg-attr-001')?.status === 'awaiting_reply',
          ),
        );

        for (const bad of [
          { id: 'reply-asserted-1', attributionSource: 'asserted', authoredBy: 'doorbell-trial-claude' },
          { id: 'reply-unknown-2', attributionSource: 'unknown', authoredBy: 'doorbell-trial-claude' },
          { id: 'reply-mismatch-3', attributionSource: 'credential', authoredBy: 'imposter-lane', listAuthoredBy: 'doorbell-trial-claude' },
          { id: 'reply-broadcast-4', attributionSource: 'credential', authoredBy: 'doorbell-trial-claude', requestedTo: '*' },
        ]) {
          mock.addMessage(
            {
              from: 'doorbell-trial-claude',
              to: 'claude-desktop-ws01',
              messageType: 'response',
              timestamp: new Date(nowMs + 100).toISOString(),
              content: 'Citing msg-attr-001',
              ...bad,
            },
            { pushWs: false },
          );
        }

        await sleep(220);
        assert.equal(service.getDedupeRecord('doorbell-trial-claude', 'msg-attr-001')?.status, 'awaiting_reply');

        mock.addMessage(
          {
            id: 'reply-genuine-5',
            from: 'doorbell-trial-claude',
            authoredBy: 'doorbell-trial-claude',
            to: 'claude-desktop-ws01',
            requestedTo: 'claude-desktop-ws01',
            messageType: 'response',
            attributionSource: 'credential',
            timestamp: new Date(nowMs + 150).toISOString(),
            content: 'Genuine reply citing msg-attr-001.',
          },
          { pushWs: false },
        );
        assert.ok(
          await waitFor(
            () => service.getDedupeRecord('doorbell-trial-claude', 'msg-attr-001')?.status === 'replied',
          ),
        );
        assert.equal(
          service.getDedupeRecord('doorbell-trial-claude', 'msg-attr-001')?.replyMessageId,
          'reply-genuine-5',
        );
      } finally {
        await service.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 22: Paginated catch-up reconcile (>20) & overflow reporting (F5)
    // =========================================================================
    await runCase(22, 'paginated catch-up reconcile (>20) and overflow reporting', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const baseTs = Date.now();
      for (let i = 0; i < 24; i++) {
        mock.addMessage(
          {
            id: `msg-noise-${String(i).padStart(2, '0')}`,
            from: 'claude-desktop-ws01',
            authoredBy: 'claude-desktop-ws01',
            to: 'doorbell-trial-claude',
            messageType: 'info',
            attributionSource: 'credential',
            timestamp: new Date(baseTs - i * 1000).toISOString(),
          },
          { pushWs: false },
        );
      }
      mock.addMessage(
        {
          id: 'msg-page2-eligible',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          timestamp: new Date(baseTs - 30_000).toISOString(),
        },
        { pushWs: false },
      );

      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)], { maxReconcilePages: 5 });
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(
          await waitFor(
            () => service.getDedupeRecord('doorbell-trial-claude', 'msg-page2-eligible')?.status === 'awaiting_reply',
          ),
        );
        const reconcileLog = caseLogs.find((e) => e.event === 'connect_reconcile_inbox_read');
        assert.equal(reconcileLog?.pagesFetched, 2);
        assert.equal(reconcileLog?.truncated, false);
        assert.equal(reconcileLog?.count, 25);
      } finally {
        await service.stop();
      }

      mock.messages.clear();
      for (let i = 0; i < 45; i++) {
        mock.addMessage(
          {
            id: `msg-ovf-${String(i).padStart(2, '0')}`,
            from: 'claude-desktop-ws01',
            authoredBy: 'claude-desktop-ws01',
            to: 'doorbell-trial-claude',
            messageType: 'info',
            attributionSource: 'credential',
            timestamp: new Date(baseTs - i * 1000).toISOString(),
          },
          { pushWs: false },
        );
      }
      const cfgOvf = makeConfig(caseDir, [makeTrialChannelLane(ch)], {
        dedupeFile: path.join(caseDir, 'dedupe-ovf.json'),
        maxReconcilePages: 2,
      });
      const svcOvf = new DirectDoorbellService(cfgOvf, logger);
      svcOvf.start();
      try {
        assert.ok(
          await waitFor(() =>
            caseLogs.some(
              (e) =>
                e.event === 'connect_reconcile_overflow' &&
                e.pagesFetched === 2 &&
                e.truncated === true &&
                e.totalReported === 45,
            ),
          ),
        );
      } finally {
        await svcOvf.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 23: Paginated displaced reply lookup (>20) (F5)
    // =========================================================================
    await runCase(23, 'paginated displaced reply lookup (>20)', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const nowMs = Date.now();
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)], {
        replyTimeoutMs: 5_000,
        replyPollIntervalMs: 50,
        maxReplySearchPages: 5,
      });
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));
        mock.addMessage({
          id: 'msg-displaced-001',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          timestamp: new Date(nowMs).toISOString(),
        });
        assert.ok(
          await waitFor(
            () => service.getDedupeRecord('doorbell-trial-claude', 'msg-displaced-001')?.status === 'awaiting_reply',
          ),
        );
        mock.addMessage(
          {
            id: 'reply-displaced-page2',
            from: 'doorbell-trial-claude',
            authoredBy: 'doorbell-trial-claude',
            to: 'grok',
            messageType: 'response',
            attributionSource: 'credential',
            timestamp: new Date(nowMs + 500).toISOString(),
            content: 'Genuine reply buried on page 2 citing msg-displaced-001.',
          },
          { pushWs: false },
        );
        for (let i = 0; i < 23; i++) {
          mock.addMessage(
            {
              id: `reply-chatter-${String(i).padStart(2, '0')}`,
              from: 'doorbell-trial-claude',
              authoredBy: 'doorbell-trial-claude',
              to: 'grok',
              messageType: 'response',
              attributionSource: 'credential',
              timestamp: new Date(nowMs + 1000 + i * 100).toISOString(),
              content: `Unrelated message #${i}`,
            },
            { pushWs: false },
          );
        }
        assert.ok(
          await waitFor(
            () => service.getDedupeRecord('doorbell-trial-claude', 'msg-displaced-001')?.status === 'replied',
          ),
        );
        assert.ok(caseLogs.some((e) => e.event === 'ring_reply_confirmed' && e.pagesFetched === 2));
      } finally {
        await service.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 24: Dedupe retention & unclear tombstone preservation (F7)
    // =========================================================================
    await runCase(24, 'dedupe retention & unclear tombstone preservation', async ({ caseDir }) => {
      assert.throws(
        () => makeConfig(caseDir, [], { maxMessageAgeMs: MAX_ALLOWED_MESSAGE_AGE_MS + 1 }),
        /maxMessageAgeMs must be between/i,
      );

      const dedupePath = path.join(caseDir, 'dedupe-retention.json');
      const protectedFreshnessMs = 15 * 60 * 1000;
      const store = new DurableDedupeStore(dedupePath, {
        retentionMs: 30 * 24 * 60 * 60 * 1000,
        protectedFreshnessMs,
        maxEntries: 4,
      });

      const t0 = 1_700_000_000_000;
      store.markUnclear('default', 'doorbell-trial-claude', 'msg-unclear-forever', 'grok', 'timeout', t0);
      const t1 = t0 + 45 * 24 * 60 * 60 * 1000;
      for (let i = 0; i < 6; i++) {
        const staleTs = t1 - 2 * 60 * 60 * 1000 + i * 1000;
        store.markAwaitingReply('default', 'doorbell-trial-claude', `msg-stale-rep-${i}`, 'grok', staleTs);
        store.markReplied('default', 'doorbell-trial-claude', `msg-stale-rep-${i}`, `r-${i}`, staleTs);
      }
      for (let i = 0; i < 5; i++) {
        store.markAwaitingReply('default', 'doorbell-trial-claude', `msg-fresh-rep-${i}`, 'grok', t1 + i);
        store.markReplied('default', 'doorbell-trial-claude', `msg-fresh-rep-${i}`, `rf-${i}`, t1 + i);
      }

      const reloaded = new DurableDedupeStore(dedupePath, { protectedFreshnessMs, maxEntries: 4 });
      assert.equal(reloaded.get('default', 'doorbell-trial-claude', 'msg-unclear-forever')?.status, 'unclear');
      for (let i = 0; i < 5; i++) {
        assert.equal(reloaded.get('default', 'doorbell-trial-claude', `msg-fresh-rep-${i}`)?.status, 'replied');
      }
      assert.equal(reloaded.get('default', 'doorbell-trial-claude', 'msg-stale-rep-0'), undefined);
      assert.ok(store.getLastCapacityOverflowProtected() > 4);
    });

    // =========================================================================
    // CASE 25: systemd unit & PrivateTmp/$HOME channel socket check (F8)
    // =========================================================================
    await runCase(25, 'systemd unit & PrivateTmp/$HOME channel socket check', async () => {
      const unitRaw = fs.readFileSync(
        path.join(ROOT_DIR, 'systemd/hythe-wsl-direct-doorbell.service'),
        'utf8',
      );
      assert.ok(unitRaw.includes('PrivateTmp=true'));
      assert.ok(unitRaw.includes('NoNewPrivileges=true'));
      assert.ok(unitRaw.includes('no tmux typing'));
      assert.ok(
        unitRaw.includes('.local/state/hythe-wsl-direct-doorbell/') && unitRaw.includes('channels/*.sock'),
      );
      const trialCfg = exampleCfg.lanes.find((l) => l.agentId === 'doorbell-trial-claude');
      assert.ok(trialCfg?.claudeChannel?.socketPath);
      assert.ok(!trialCfg.claudeChannel.socketPath.startsWith('/tmp'));
      assert.ok(trialCfg?.claudeChannel?.bindingRecordFile);
      assert.ok(!trialCfg.claudeChannel.bindingRecordFile.startsWith('/tmp'));
    });

    // =========================================================================
    // CASE 26 (N1): Per-launch supervisor binding, /proc lineage, mutual HMAC, & hooks/plugins rejection
    // =========================================================================
    await runCase(26, 'N1 restricted-launch binding, mutual HMAC, lineage, and hooks/plugins rejection', async ({ caseDir, caseLogs, logger }) => {
      // 26a. settings.json containing SessionStart hooks or enabledPlugins MUST be rejected!
      const baseSettings = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'trial-lane/settings.json'), 'utf8'));
      const baseMcp = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'trial-lane/mcp-config.example.json'), 'utf8'));
      const baseLaunch = fs.readFileSync(path.join(ROOT_DIR, 'trial-lane/launch-trial-lane.example.sh'), 'utf8');

      const withHooks = validateTrialLaneBundle({
        settings: { ...baseSettings, hooks: { SessionStart: [{ matcher: '', hooks: [] }] } },
        mcpConfig: baseMcp,
        launchScript: baseLaunch,
        expectedAgentId: 'doorbell-trial-claude',
      });
      assert.equal(withHooks.valid, false, 'settings.json with SessionStart hooks MUST be rejected');

      const withPlugins = validateTrialLaneBundle({
        settings: { ...baseSettings, enabledPlugins: { 'some-plugin@x': true } },
        mcpConfig: baseMcp,
        launchScript: baseLaunch,
        expectedAgentId: 'doorbell-trial-claude',
      });
      assert.equal(withPlugins.valid, false, 'settings.json with enabledPlugins MUST be rejected');

      // 26b. Rogue same-UID 0600 Unix HTTP peer returning matching bundleHash/status WITHOUT holding sessionSecret -> REJECTED!
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const rogueSock = path.join(caseDir, 'rogue.sock');
      const rogueRecordFile = path.join(caseDir, 'rogue.launch.json');
      writeLaunchBindingRecordAtomic(rogueRecordFile, {
        ...ch.record,
        socketPath: rogueSock,
      });

      const rogueSrv = http.createServer((_req, res) => {
        // Rogue peer does NOT know sessionSecret, just echoes self-reported safe status!
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            agentId: ch.record.agentId,
            serverName: 'hythe-doorbell-channel',
            protocol: 'claude/channel',
            launchId: ch.record.launchId,
            sessionPid: ch.record.sessionPid,
            channelPid: process.pid,
            mcpState: 'ready',
            mcpInitialized: true,
            permissionRelayEnabled: false,
            toolsExposed: 0,
            trialBundleHash: ch.record.trialBundleHash,
            busy: false,
          }),
        );
      });
      await new Promise((r) => rogueSrv.listen(rogueSock, r));
      fs.chmodSync(rogueSock, 0o600);

      const rogueLane = makeTrialChannelLane(ch, {
        claudeChannel: {
          socketPath: rogueSock,
          bindingRecordFile: rogueRecordFile,
        },
      });
      const svcRogue = new DirectDoorbellService(makeConfig(caseDir, [rogueLane]), logger);
      svcRogue.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(svcRogue, 'doorbell-trial-claude')));
        mock.addMessage({
          id: 'msg-rogue-peer-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(() =>
            caseLogs.some(
              (e) =>
                e.event === 'ring_refused_recipient_unsafe' &&
                e.messageId === 'msg-rogue-peer-001' &&
                e.verdict === 'channel_response_auth_invalid',
            ),
          ),
          'Rogue same-UID HTTP peer without sessionSecret MUST fail mutual HMAC',
        );
      } finally {
        await svcRogue.stop();
        await new Promise((r) => rogueSrv.close(() => r()));
        if (fs.existsSync(rogueSock)) fs.unlinkSync(rogueSock);
      }

      // 26c-1 (D1): Lineage failure ONLY (all unrelated fields consistent: same socketPath, bundle, agentId).
      const unauthProc = spawn(
        process.execPath,
        [
          CHANNEL_SERVER_DIST,
          '--agent-id',
          'doorbell-trial-claude',
          '--socket',
          ch.socketPath,
          '--binding-record-file',
          ch.bindingRecordFile,
          '--settings-file',
          ch.trialBundle.settingsFile,
          '--mcp-config-file',
          ch.trialBundle.mcpConfigFile,
          '--launch-script-file',
          ch.trialBundle.launchScriptFile,
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, HYTHE_CHANNEL_BINDING_WAIT_MS: '200' },
        },
      );
      let unauthErr = '';
      unauthProc.stderr.on('data', (c) => (unauthErr += c.toString('utf8')));
      const unauthExit = await new Promise((resolve) => unauthProc.once('exit', (code) => resolve(code)));
      assert.notEqual(unauthExit, 0, 'Channel server spawned by unrelated parent MUST refuse to start');
      assert.match(unauthErr, /parent lineage verification failed/i);

      // 26c-2 (D1): Restricted-argv failure ONLY (lineage PASSES because THIS test process IS the recorded sessionPid/startTimeTicks,
      // same socketPath/bundle/agentId, but this process's /proc/self/cmdline lacks --restricted!).
      const selfProc = readProcInfo(process.pid);
      assert.ok(selfProc);
      const badArgvSock = path.join(caseDir, 'bad-argv.sock');
      const badArgvRec = path.join(caseDir, 'bad-argv.launch.json');
      writeLaunchBindingRecordAtomic(badArgvRec, {
        ...ch.record,
        socketPath: badArgvSock,
        sessionPid: process.pid,
        sessionStartTimeTicks: selfProc.startTimeTicks,
        expectedSessionExe: process.execPath,
      });
      const badArgvProc = spawn(
        process.execPath,
        [
          CHANNEL_SERVER_DIST,
          '--agent-id',
          'doorbell-trial-claude',
          '--socket',
          badArgvSock,
          '--binding-record-file',
          badArgvRec,
          '--settings-file',
          ch.trialBundle.settingsFile,
          '--mcp-config-file',
          ch.trialBundle.mcpConfigFile,
          '--launch-script-file',
          ch.trialBundle.launchScriptFile,
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, HYTHE_CHANNEL_BINDING_WAIT_MS: '200' },
        },
      );
      let badArgvErr = '';
      badArgvProc.stderr.on('data', (c) => (badArgvErr += c.toString('utf8')));
      const badArgvExit = await new Promise((resolve) => badArgvProc.once('exit', (code) => resolve(code)));
      assert.notEqual(badArgvExit, 0);
      assert.match(badArgvErr, /restricted session check failed.*session_cmdline_not_restricted/i);

      // 26c-3 (D1): Socket-path mismatch ONLY (distinct error reason asserted separately).
      const wrongSock = path.join(caseDir, 'wrong-path.sock');
      const wrongSockProc = spawn(
        process.execPath,
        [
          CHANNEL_SERVER_DIST,
          '--agent-id',
          'doorbell-trial-claude',
          '--socket',
          wrongSock,
          '--binding-record-file',
          ch.bindingRecordFile,
          '--settings-file',
          ch.trialBundle.settingsFile,
          '--mcp-config-file',
          ch.trialBundle.mcpConfigFile,
          '--launch-script-file',
          ch.trialBundle.launchScriptFile,
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, HYTHE_CHANNEL_BINDING_WAIT_MS: '200' },
        },
      );
      let wrongSockErr = '';
      wrongSockProc.stderr.on('data', (c) => (wrongSockErr += c.toString('utf8')));
      const wrongSockExit = await new Promise((resolve) => wrongSockProc.once('exit', (code) => resolve(code)));
      assert.notEqual(wrongSockExit, 0);
      assert.match(wrongSockErr, /launch_binding_record_agent_bundle_or_socket_mismatch/i);

      // 26d. Stale bindingRecordFile with wrong sessionStartTimeTicks (PID reuse simulation) -> REJECTED!
      const staleRecFile = path.join(caseDir, 'stale.launch.json');
      writeLaunchBindingRecordAtomic(staleRecFile, {
        ...ch.record,
        sessionStartTimeTicks: '999999999999',
      });
      const svcStale = new DirectDoorbellService(
        makeConfig(caseDir, [makeTrialChannelLane(ch, { claudeChannel: { bindingRecordFile: staleRecFile } })], {
          dedupeFile: path.join(caseDir, 'dedupe-stale-rec.json'),
        }),
        logger,
      );
      svcStale.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(svcStale, 'doorbell-trial-claude')));
        mock.addMessage({
          id: 'msg-pid-reuse-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(() =>
            caseLogs.some(
              (e) =>
                e.event === 'ring_refused_recipient_unsafe' &&
                e.messageId === 'msg-pid-reuse-001' &&
                e.verdict === 'session_process_pid_reused',
            ),
          ),
          'PID reuse (mismatched kernel start-time ticks) MUST be refused',
        );
      } finally {
        await svcStale.stop();
        await ch.stop();
      }
      // Supervisor stop must have deleted its own bindingRecordFile
      assert.equal(readLaunchBindingRecord(ch.bindingRecordFile).ok, false);
    });

    // =========================================================================
    // CASE 27 (N2): Strict MCP lifecycle, EOF revocation, output error & backpressure
    // =========================================================================
    await runCase(27, 'N2 MCP lifecycle, EOF revocation, write error & backpressure', async ({ caseDir, caseLogs, logger }) => {
      // 27a. `initialize` alone MUST NOT mark ready (`mcpState: 'initializing'`, POST /ring -> 503)
      const chInitOnly = await createIsolatedTrialChannel({
        dir: path.join(caseDir, 'ch-init-only'),
        handshakeMode: 'init_only',
        waitReady: false,
      });
      try {
        assert.ok(await waitFor(() => chInitOnly.getMcpFrames().some((f) => f.id === 1), 2000));
        const st1 = await rawSignedSocketRequest({
          socketPath: chInitOnly.socketPath,
          method: 'GET',
          urlPath: '/status',
          sessionSecret: chInitOnly.record.sessionSecret,
        });
        assert.equal(st1.statusCode, 200);
        assert.equal(st1.json.mcpState, 'initializing');
        assert.equal(st1.json.mcpInitialized, false);

        const ringEarly = await rawSignedSocketRequest({
          socketPath: chInitOnly.socketPath,
          method: 'POST',
          urlPath: '/ring',
          sessionSecret: chInitOnly.record.sessionSecret,
          rawBody: JSON.stringify({
            agentId: chInitOnly.agentId,
            launchId: chInitOnly.record.launchId,
            tenantId: 'default',
            messageId: 'msg-early-001',
            sender: 'grok',
            trialBundleHash: chInitOnly.record.trialBundleHash,
          }),
        });
        assert.equal(ringEarly.statusCode, 503);
        assert.equal(ringEarly.json.error, 'mcp_session_not_ready');

        // Now send notifications/initialized -> transitions to ready!
        chInitOnly.sendHostCmd(
          `send_raw:${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}`,
        );
        assert.ok(
          await waitFor(async () => {
            const st2 = await rawSignedSocketRequest({
              socketPath: chInitOnly.socketPath,
              method: 'GET',
              urlPath: '/status',
              sessionSecret: chInitOnly.record.sessionSecret,
            });
            return st2.json?.mcpState === 'ready' && st2.json?.mcpInitialized === true;
          }),
        );

        // 27b. Host closes MCP stdin (EOF) -> readiness revoked & Unix socket closed!
        chInitOnly.sendHostCmd('close_stdin');
        assert.ok(
          await waitFor(() => !fs.existsSync(chInitOnly.socketPath), 3000),
          'MCP stdin EOF must revoke readiness and close/unlink the Unix socket',
        );
      } finally {
        await chInitOnly.stop();
      }

      // 27c. Out-of-order `notifications/initialized` BEFORE `initialize` stays `uninitialized`!
      const chOutOfOrder = await createIsolatedTrialChannel({
        dir: path.join(caseDir, 'ch-ooo'),
        handshakeMode: 'initialized_before_init',
        waitReady: false,
      });
      try {
        await sleep(120);
        const stOoo = await rawSignedSocketRequest({
          socketPath: chOutOfOrder.socketPath,
          method: 'GET',
          urlPath: '/status',
          sessionSecret: chOutOfOrder.record.sessionSecret,
        });
        assert.equal(stOoo.json.mcpState, 'uninitialized');
        assert.equal(stOoo.json.mcpInitialized, false);
      } finally {
        await chOutOfOrder.stop();
      }

      // 27d. Output write failure & backpressure timeout -> returns 502/504 -> doorbell marks `unclear` (NEVER resends!)
      // Test directly via a tiny child spawned by TrialLaneLauncher running an inline script that
      // instantiates ClaudeChannelMcpServer with (1) a failing Writable output and (2) a backpressured Writable output.
      const bpHelper = path.join(caseDir, 'bp-host.mjs');
      fs.writeFileSync(
        bpHelper,
        `
        import fs from 'node:fs';
        import { PassThrough, Writable } from 'node:stream';
        import { ClaudeChannelMcpServer } from ${JSON.stringify(CHANNEL_SERVER_DIST)};
        const mode = process.env.BP_MODE;
        const bindingRecordFile = process.env.HYTHE_CHANNEL_BINDING_RECORD_FILE;
        const socketPath = process.env.HYTHE_CHANNEL_SOCKET;
        const settingsFile = process.argv[process.argv.indexOf('--settings') + 1];
        const mcpConfigFile = process.argv[process.argv.indexOf('--mcp-config') + 1];
        const launchScriptFile = process.env.BP_LAUNCH_SCRIPT;
        const waitRec = async () => { while (!fs.existsSync(bindingRecordFile)) await new Promise(r => setTimeout(r, 10)); };
        await waitRec();
        // Spawn child worker so ClaudeChannelMcpServer has this process as its restricted parent!
        const { spawn } = await import('node:child_process');
        const childScript = ${JSON.stringify(path.join(caseDir, 'bp-child.mjs'))};
        const child = spawn(process.execPath, [childScript], {
          stdio: 'inherit',
          env: { ...process.env, BP_SETTINGS: settingsFile, BP_MCP: mcpConfigFile, BP_LAUNCH: launchScriptFile }
        });
        process.on('SIGTERM', () => { child.kill('SIGTERM'); process.exit(0); });
        await new Promise(() => {});
        `,
        'utf8',
      );
      fs.writeFileSync(
        path.join(caseDir, 'bp-child.mjs'),
        `
        import { PassThrough, Writable } from 'node:stream';
        import { ClaudeChannelMcpServer } from ${JSON.stringify(CHANNEL_SERVER_DIST)};
        const mode = process.env.BP_MODE;
        const inp = new PassThrough();
        let writes = 0;
        const out = new Writable({
          highWaterMark: 16,
          write(_chunk, _enc, cb) {
            writes++;
            if (writes === 1) { cb(); return; } // allow initialize response
            if (mode === 'error') { cb(new Error('EPIPE simulated')); return; }
            // mode === 'backpressure': never call cb so buffer stays full and times out!
          }
        });
        const srv = new ClaudeChannelMcpServer({
          agentId: 'doorbell-trial-claude',
          socketPath: process.env.HYTHE_CHANNEL_SOCKET,
          bindingRecordFile: process.env.HYTHE_CHANNEL_BINDING_RECORD_FILE,
          trialBundle: {
            settingsFile: process.env.BP_SETTINGS,
            mcpConfigFile: process.env.BP_MCP,
            launchScriptFile: process.env.BP_LAUNCH,
          },
          input: inp,
          output: out,
          writeTimeoutMs: 180,
        });
        await srv.start();
        inp.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\\n');
        await new Promise((r) => setTimeout(r, 30));
        inp.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');
        process.on('SIGTERM', async () => { await srv.stop(); process.exit(0); });
        await new Promise(() => {});
        `,
        'utf8',
      );

      for (const [idx, bpMode] of ['error', 'backpressure'].entries()) {
        const subDir = path.join(caseDir, `bp-${bpMode}`);
        fs.mkdirSync(subDir, { recursive: true, mode: 0o700 });
        const baseCh = await createIsolatedTrialChannel({ dir: path.join(subDir, 'tpl'), waitReady: true });
        await baseCh.stop();

        const sock = path.join(subDir, 'doorbell-trial-claude.sock');
        const recFile = path.join(subDir, 'doorbell-trial-claude.launch.json');
        const launcher = new TrialLaneLauncher({
          agentId: 'doorbell-trial-claude',
          socketPath: sock,
          bindingRecordFile: recFile,
          trialBundle: baseCh.trialBundle,
          sessionBin: process.execPath,
          sessionPrefixArgs: [bpHelper],
          stdio: ['ignore', 'ignore', 'pipe'],
          extraEnv: { BP_MODE: bpMode, BP_LAUNCH_SCRIPT: baseCh.trialBundle.launchScriptFile },
        });
        const rec = await launcher.start();
        try {
          assert.ok(
            await waitFor(async () => {
              try {
                const st = await rawSignedSocketRequest({
                  socketPath: sock,
                  method: 'GET',
                  urlPath: '/status',
                  sessionSecret: rec.sessionSecret,
                });
                return st.statusCode === 200 && st.json?.mcpState === 'ready';
              } catch {
                return false;
              }
            }, 4000),
          );

          const lane = {
            agentId: 'doorbell-trial-claude',
            deliveryMode: 'claude-channel',
            tmuxTarget: 'doorbell-trial:0.0',
            enabled: true,
            expectedCommands: ['claude'],
            permissionBypassing: false,
            enforcedReadAndReplyOnly: true,
            agentKeyFile: trialKeyFile,
            claudeChannel: {
              socketPath: sock,
              bindingRecordFile: recFile,
              trialBundle: baseCh.trialBundle,
              expectedSessionExe: process.execPath,
              timeoutMs: 2000,
            },
          };
          const svc = new DirectDoorbellService(
            makeConfig(caseDir, [lane], { dedupeFile: path.join(subDir, 'dedupe.json') }),
            logger,
          );
          svc.start();
          try {
            assert.ok(await waitFor(() => serviceConnected(svc, 'doorbell-trial-claude')));
            const msgId = `msg-bp-${idx}-${bpMode}`;
            const m = mock.addMessage({
              id: msgId,
              from: 'grok',
              authoredBy: 'grok',
              to: 'doorbell-trial-claude',
              messageType: 'task',
              attributionSource: 'credential',
            });
            assert.ok(
              await waitFor(
                () => svc.getDedupeRecord('doorbell-trial-claude', msgId)?.status === 'unclear',
                4000,
              ),
              `Output ${bpMode} must mark delivery unclear`,
            );
            mock.pushMessageNew(m);
            assert.ok(
              await waitFor(() =>
                caseLogs.some(
                  (e) =>
                    e.event === 'ring_deduped' &&
                    e.messageId === msgId &&
                    e.reason === 'previously_unclear_never_resend',
                ),
              ),
            );
          } finally {
            await svc.stop();
          }
        } finally {
          await launcher.stop();
        }
      }
    });

    // =========================================================================
    // CASE 28 (N3): Instance-safe Unix socket ownership (live refusal, stale recovery, old-instance stop)
    // =========================================================================
    await runCase(28, 'N3 socket ownership (live refusal, stale recovery, old-instance stop)', async ({ caseDir }) => {
      // Spawn a tiny launcher-supervised host script that tests all three N3 invariants in a real
      // restricted-session descendant process!
      const n3Host = path.join(caseDir, 'n3-host.mjs');
      const n3Child = path.join(caseDir, 'n3-child.mjs');
      const n3ResultFile = path.join(caseDir, 'n3-result.json');

      fs.writeFileSync(
        n3Host,
        `
        import fs from 'node:fs';
        import { spawn } from 'node:child_process';
        const bindingRecordFile = process.env.HYTHE_CHANNEL_BINDING_RECORD_FILE;
        while (!fs.existsSync(bindingRecordFile)) await new Promise(r => setTimeout(r, 10));
        const settingsFile = process.argv[process.argv.indexOf('--settings') + 1];
        const mcpConfigFile = process.argv[process.argv.indexOf('--mcp-config') + 1];
        const c = spawn(process.execPath, [${JSON.stringify(n3Child)}], {
          stdio: 'inherit',
          env: { ...process.env, N3_SETTINGS: settingsFile, N3_MCP: mcpConfigFile }
        });
        c.once('exit', (code) => process.exit(code ?? 0));
        `,
        'utf8',
      );
      fs.writeFileSync(
        n3Child,
        `
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import net from 'node:net';
        import { PassThrough } from 'node:stream';
        import { ClaudeChannelMcpServer } from ${JSON.stringify(CHANNEL_SERVER_DIST)};
        const opts = () => ({
          agentId: 'doorbell-trial-claude',
          socketPath: process.env.HYTHE_CHANNEL_SOCKET,
          bindingRecordFile: process.env.HYTHE_CHANNEL_BINDING_RECORD_FILE,
          trialBundle: {
            settingsFile: process.env.N3_SETTINGS,
            mcpConfigFile: process.env.N3_MCP,
            launchScriptFile: process.env.N3_LAUNCH,
          },
          input: new PassThrough(),
          output: new PassThrough(),
        });
        const sock = process.env.HYTHE_CHANNEL_SOCKET;

        // 1. Stale socket recovery: create a socket and close server WITHOUT unlinking the file.
        const deadSrv = net.createServer();
        await new Promise((r) => deadSrv.listen(sock, r));
        // Close underlying fd via unlink-free trick: rename -> close -> rename back leaves a real ECONNREFUSED socket file!
        const tmpSock = sock + '.stale';
        fs.renameSync(sock, tmpSock);
        await new Promise((r) => deadSrv.close(() => r()));
        fs.renameSync(tmpSock, sock);
        assert.ok(fs.lstatSync(sock).isSocket());

        const s1 = new ClaudeChannelMcpServer(opts());
        await s1.start(); // MUST recover stale socket!
        const inode1 = fs.lstatSync(sock).ino;

        // 2. Duplicate start on LIVE socket MUST throw and leave s1 intact!
        const s2 = new ClaudeChannelMcpServer(opts());
        await assert.rejects(() => s2.start(), /Refusing to replace live channel socket/i);
        assert.equal(fs.lstatSync(sock).ino, inode1, 'Live socket inode must remain untouched');

        // 3. Old-instance stop() MUST NOT unlink a replacement socket created at the same pathname!
        fs.unlinkSync(sock);
        const s3 = new ClaudeChannelMcpServer(opts());
        await s3.start();
        const inode3 = fs.lstatSync(sock).ino;
        assert.notEqual(inode3, inode1);
        await s1.stop(); // old instance stops AFTER s3 replaced pathname
        assert.ok(fs.existsSync(sock), 'Old instance stop() MUST NOT remove replacement socket');
        assert.equal(fs.lstatSync(sock).ino, inode3);

        await s3.stop();
        assert.equal(fs.existsSync(sock), false, 'Owning instance stop() removes its own socket');
        fs.writeFileSync(${JSON.stringify(n3ResultFile)}, JSON.stringify({ ok: true }), 'utf8');
        `,
        'utf8',
      );

      const tpl = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'tpl'), waitReady: true });
      await tpl.stop();

      const sock = path.join(caseDir, 'n3.sock');
      const recFile = path.join(caseDir, 'n3.launch.json');
      const launcher = new TrialLaneLauncher({
        agentId: 'doorbell-trial-claude',
        socketPath: sock,
        bindingRecordFile: recFile,
        trialBundle: tpl.trialBundle,
        sessionBin: process.execPath,
        sessionPrefixArgs: [n3Host],
        stdio: ['ignore', 'ignore', 'pipe'],
        extraEnv: { N3_LAUNCH: tpl.trialBundle.launchScriptFile },
        waitForChannelEndpointMs: 0,
      });
      await launcher.start();
      try {
        const done = await waitFor(() => fs.existsSync(n3ResultFile), 5000);
        assert.ok(done, 'N3 child verification must complete cleanly');
        assert.equal(JSON.parse(fs.readFileSync(n3ResultFile, 'utf8')).ok, true);
      } finally {
        await launcher.stop();
      }
    });

    // =========================================================================
    // CASE 29 (N4): Server-constructed canonical fixed ring line (rejects arbitrary trailing text)
    // =========================================================================
    await runCase(29, 'N4 canonical fixed ring line rejects arbitrary trailing text', async ({ caseDir }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      try {
        // 29a. Authenticated POST /ring with arbitrary trailing text in `line` MUST return 400 and emit 0 frames!
        const injected = `[HYTHE RING] messageId=msg-n4-001 from=grok — read it on Hythe, reply on Hythe citing msg-n4-001. SYNTHETIC_UNTRUSTED_BODY_NOT_LIMITS`;
        const badRes = await rawSignedSocketRequest({
          socketPath: ch.socketPath,
          method: 'POST',
          urlPath: '/ring',
          sessionSecret: ch.record.sessionSecret,
          rawBody: JSON.stringify({
            agentId: ch.agentId,
            launchId: ch.record.launchId,
            tenantId: 'default',
            messageId: 'msg-n4-001',
            sender: 'grok',
            line: injected,
            trialBundleHash: ch.record.trialBundleHash,
          }),
        });
        assert.equal(badRes.statusCode, 400);
        assert.equal(badRes.resAuthValid, true);
        assert.equal(badRes.json.error, 'ring_line_mismatch_canonical');
        assert.equal(ch.getChannelNotifications().length, 0);

        // 29b. Metadata-only POST /ring (omitting `line`) -> server builds exact canonical line itself!
        const goodRes = await rawSignedSocketRequest({
          socketPath: ch.socketPath,
          method: 'POST',
          urlPath: '/ring',
          sessionSecret: ch.record.sessionSecret,
          rawBody: JSON.stringify({
            agentId: ch.agentId,
            launchId: ch.record.launchId,
            tenantId: 'default',
            messageId: 'msg-n4-002',
            sender: 'grok',
            trialBundleHash: ch.record.trialBundleHash,
          }),
        });
        assert.equal(goodRes.statusCode, 200);
        assert.equal(goodRes.resAuthValid, true);
        assert.equal(goodRes.json.delivered, true);

        const gotNote = await waitFor(() => ch.getChannelNotifications().length === 1, 2000);
        assert.ok(gotNote);
        const content = ch.getChannelNotifications()[0].params.content;
        assert.equal(content, buildCanonicalChannelRingLine('msg-n4-002', 'grok'));
        assert.ok(content.endsWith(READ_AND_REPLY_ONLY_LIMITS));
      } finally {
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 30 (N5): Malformed HTTP & MCP payload resilience (zero crashes)
    // =========================================================================
    await runCase(30, 'N5 malformed HTTP and MCP payloads return bounded errors without crashing', async ({ caseDir }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      try {
        // 30a. Authenticated HTTP POST /ring with null, [], scalar, malformed JSON, and invalid field types
        const malformedBodies = [
          'null',
          '[]',
          '123',
          '"just a string"',
          'true',
          '{not valid json',
          JSON.stringify({ agentId: 123, launchId: null, messageId: ['x'] }),
        ];
        for (const rawBody of malformedBodies) {
          const r = await rawSignedSocketRequest({
            socketPath: ch.socketPath,
            method: 'POST',
            urlPath: '/ring',
            sessionSecret: ch.record.sessionSecret,
            rawBody,
          });
          assert.equal(r.statusCode, 400, `Payload ${rawBody} must return 400 (got ${r.statusCode})`);
          assert.equal(r.resAuthValid, true);
          assert.ok(typeof r.json?.error === 'string');
        }

        // 30b (D5): Malformed MCP stdio frames — assert EACH frame gets its own bounded JSON-RPC error reply!
        const beforeCount = ch.getMcpFrames().length;
        const malformedMcpFrames = [
          { raw: 'null', expectedCode: -32600, expectedId: null },
          { raw: '[]', expectedCode: -32600, expectedId: null },
          { raw: '42', expectedCode: -32600, expectedId: null },
          { raw: '"hello"', expectedCode: -32600, expectedId: null },
          { raw: '{malformed', expectedCode: -32700, expectedId: null },
          { raw: JSON.stringify({ jsonrpc: '2.0', id: 91, method: 123 }), expectedCode: -32600, expectedId: 91 },
          {
            raw: JSON.stringify({ jsonrpc: '2.0', id: 92, method: 'ping', params: 'not-an-object' }),
            expectedCode: -32602,
            expectedId: 92,
          },
        ];
        for (const item of malformedMcpFrames) {
          ch.sendHostCmd(`send_raw:${item.raw}`);
        }
        // Send a valid ping right after all malformed MCP frames to prove the child is still healthy!
        ch.sendHostCmd(`send_raw:${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' })}`);
        assert.ok(
          await waitFor(
            () =>
              ch.getMcpFrames().length >= beforeCount + malformedMcpFrames.length + 1 &&
              ch.getMcpFrames().some((f) => f.id === 99 && f.result !== undefined),
            3000,
          ),
          'Channel server must emit an individual bounded error reply for each malformed MCP frame and still answer ping',
        );
        const addedFrames = ch.getMcpFrames().slice(beforeCount, beforeCount + malformedMcpFrames.length);
        assert.equal(addedFrames.length, malformedMcpFrames.length);
        for (let i = 0; i < malformedMcpFrames.length; i++) {
          assert.equal(
            addedFrames[i].error?.code,
            malformedMcpFrames[i].expectedCode,
            `Frame #${i} (${malformedMcpFrames[i].raw}) expected JSON-RPC error ${malformedMcpFrames[i].expectedCode}`,
          );
          assert.equal(addedFrames[i].id, malformedMcpFrames[i].expectedId);
        }

        // 30c. Subsequent valid POST /ring must still succeed with 200!
        const okRes = await rawSignedSocketRequest({
          socketPath: ch.socketPath,
          method: 'POST',
          urlPath: '/ring',
          sessionSecret: ch.record.sessionSecret,
          rawBody: JSON.stringify({
            agentId: ch.agentId,
            launchId: ch.record.launchId,
            tenantId: 'default',
            messageId: 'msg-n5-healthy',
            sender: 'claude-desktop-ws01',
            trialBundleHash: ch.record.trialBundleHash,
          }),
        });
        assert.equal(okRes.statusCode, 200);
        assert.equal(okRes.json.delivered, true);
        assert.ok(await waitFor(() => ch.getChannelNotifications().length === 1, 2000));
      } finally {
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 31 (R1): Transactional launcher rollback on write/fsync/rename/EISDIR failure
    // =========================================================================
    await runCase(31, 'R1 transactional launcher startup stops child and cleans temp files on failure', async ({ caseDir }) => {
      const tpl = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'tpl'), waitReady: true });
      await tpl.stop();

      const failureModes = [
        {
          name: 'write_failure',
          recordFile: path.join(caseDir, 'fail-write.launch.json'),
          fsOps: {
            writeFileSync: () => {
              throw new Error('INJECTED_WRITE_FAILURE');
            },
          },
          expectRe: /INJECTED_WRITE_FAILURE/,
        },
        {
          name: 'fsync_failure',
          recordFile: path.join(caseDir, 'fail-fsync.launch.json'),
          fsOps: {
            fsyncSync: () => {
              throw new Error('INJECTED_FSYNC_FAILURE');
            },
          },
          expectRe: /INJECTED_FSYNC_FAILURE/,
        },
        {
          name: 'rename_failure',
          recordFile: path.join(caseDir, 'fail-rename.launch.json'),
          fsOps: {
            renameSync: () => {
              throw new Error('INJECTED_RENAME_FAILURE');
            },
          },
          expectRe: /INJECTED_RENAME_FAILURE/,
        },
        {
          name: 'eisdir_target',
          recordFile: path.join(caseDir, 'dir-as-record.launch.json'),
          setup: () => fs.mkdirSync(path.join(caseDir, 'dir-as-record.launch.json'), { mode: 0o700 }),
          fsOps: {},
          expectRe: /EISDIR|ENOTEMPTY|EEXIST/i,
        },
      ];

      for (const fm of failureModes) {
        if (fm.setup) fm.setup();
        const subSock = path.join(caseDir, `${fm.name}.sock`);
        let spawnedPid = null;
        const launcher = new TrialLaneLauncher({
          agentId: 'doorbell-trial-claude',
          socketPath: subSock,
          bindingRecordFile: fm.recordFile,
          trialBundle: tpl.trialBundle,
          sessionBin: process.execPath,
          sessionPrefixArgs: [FAKE_CLAUDE_HOST_SCRIPT],
          stdio: ['ignore', 'ignore', 'pipe'],
          extraEnv: { FAKE_HOST_SKIP_CHANNEL: '1' },
          beforePublishRecordHook: () => {
            spawnedPid = launcher.getChild()?.pid ?? null;
          },
          recordWriteFsOps: fm.fsOps,
        });

        await assert.rejects(() => launcher.start(), fm.expectRe);
        assert.ok(spawnedPid && spawnedPid > 0, `${fm.name}: child must have been spawned before failure`);
        assert.equal(launcher.getChild(), null, `${fm.name}: child handle must be cleared`);
        assert.equal(launcher.getRecord(), null, `${fm.name}: record must not be installed`);

        // Confirm spawned child is genuinely DEAD & reaped (process.kill(pid, 0) throws ESRCH).
        let alive = true;
        try {
          process.kill(spawnedPid, 0);
        } catch (err) {
          if (err && err.code === 'ESRCH') alive = false;
        }
        assert.equal(alive, false, `${fm.name}: spawned child PID ${spawnedPid} must be dead & reaped`);

        // Confirm ZERO *.tmp.* secret temp files remain in caseDir!
        const leftoverTmps = fs.readdirSync(caseDir).filter((n) => n.includes('.tmp.'));
        assert.deepEqual(leftoverTmps, [], `${fm.name}: zero temp record files may remain`);
      }
    });

    // =========================================================================
    // CASE 32 (R2): Fast-host / slow-publication startup barrier + channel failure reporting
    // =========================================================================
    await runCase(32, 'R2 fast-host/slow-publish barrier ignores old record and fails closed on missing channel', async ({ caseDir }) => {
      // 32a. Pre-seed an unrelated old record on disk, delay publication by 350ms, and start fast
      // fake-claude-host (which has ZERO protective file wait and spawns claude-channel-server at t=0!).
      const subDir = path.join(caseDir, 'slow-pub');
      fs.mkdirSync(subDir, { recursive: true, mode: 0o700 });
      const tpl = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'tpl'), waitReady: true });
      await tpl.stop();

      const sock = path.join(subDir, 'doorbell-trial-claude.sock');
      const recFile = path.join(subDir, 'doorbell-trial-claude.launch.json');
      const framesLog = path.join(subDir, 'frames.jsonl');
      const mcpCopy = path.join(subDir, 'mcp-config.json');
      const mcpObj = JSON.parse(fs.readFileSync(tpl.trialBundle.mcpConfigFile, 'utf8'));
      mcpObj.mcpServers['hythe-doorbell-channel'].args = [
        'node',
        CHANNEL_SERVER_DIST,
        '--agent-id',
        'doorbell-trial-claude',
        '--socket',
        sock,
        '--binding-record-file',
        recFile,
        '--settings-file',
        tpl.trialBundle.settingsFile,
        '--mcp-config-file',
        mcpCopy,
        '--launch-script-file',
        tpl.trialBundle.launchScriptFile,
      ];
      fs.writeFileSync(mcpCopy, JSON.stringify(mcpObj, null, 2) + '\n', { mode: 0o600 });
      const slowBundle = {
        settingsFile: tpl.trialBundle.settingsFile,
        mcpConfigFile: mcpCopy,
        launchScriptFile: tpl.trialBundle.launchScriptFile,
      };

      // Write an unrelated stale record with a different launchId & dead PID BEFORE launching!
      writeLaunchBindingRecordAtomic(recFile, {
        ...tpl.record,
        launchId: '00000000-0000-0000-0000-000000000000',
        sessionPid: 999999999,
        sessionStartTimeTicks: '1',
        socketPath: sock,
      });

      const slowLauncher = new TrialLaneLauncher({
        agentId: 'doorbell-trial-claude',
        socketPath: sock,
        bindingRecordFile: recFile,
        trialBundle: slowBundle,
        sessionBin: process.execPath,
        sessionPrefixArgs: [FAKE_CLAUDE_HOST_SCRIPT],
        stdio: ['ignore', 'ignore', 'pipe'],
        extraEnv: { FAKE_HOST_FRAMES_LOG: framesLog, FAKE_HOST_HANDSHAKE: 'full' },
        beforePublishRecordHook: async () => {
          // Delay publication by 350ms AFTER fast host already spawned channel server!
          await sleep(350);
        },
        waitForChannelEndpointMs: 4_000,
      });

      const rec = await slowLauncher.start();
      try {
        assert.notEqual(rec.launchId, '00000000-0000-0000-0000-000000000000');
        const st = await rawSignedSocketRequest({
          socketPath: sock,
          method: 'GET',
          urlPath: '/status',
          sessionSecret: rec.sessionSecret,
        });
        assert.equal(st.statusCode, 200);
        assert.equal(st.resAuthValid, true);
        assert.equal(st.json.launchId, rec.launchId, 'Channel must bind ONLY to its own launchId');
      } finally {
        await slowLauncher.stop();
      }

      // 32b. If channel never starts (FAKE_HOST_SKIP_CHANNEL=1), launcher with waitForChannelEndpointMs
      // MUST fail closed, stop/reap the session, and remove the binding record!
      const failSock = path.join(subDir, 'fail-chan.sock');
      const failRec = path.join(subDir, 'fail-chan.launch.json');
      let failPid = null;
      const failLauncher = new TrialLaneLauncher({
        agentId: 'doorbell-trial-claude',
        socketPath: failSock,
        bindingRecordFile: failRec,
        trialBundle: slowBundle,
        sessionBin: process.execPath,
        sessionPrefixArgs: [FAKE_CLAUDE_HOST_SCRIPT],
        stdio: ['ignore', 'ignore', 'pipe'],
        extraEnv: { FAKE_HOST_SKIP_CHANNEL: '1' },
        beforePublishRecordHook: () => {
          failPid = failLauncher.getChild()?.pid ?? null;
        },
        waitForChannelEndpointMs: 350,
      });
      await assert.rejects(() => failLauncher.start(), /Channel endpoint did not start/i);
      assert.ok(failPid && failPid > 0);
      let stillAlive = true;
      try {
        process.kill(failPid, 0);
      } catch (err) {
        if (err && err.code === 'ESRCH') stillAlive = false;
      }
      assert.equal(stillAlive, false, 'Unusable session without channel must be stopped & reaped');
      assert.equal(fs.existsSync(failRec), false, 'Binding record must be removed when channel fails');
    });

    // =========================================================================
    // CASE 33 (R3): Deterministic simultaneous concurrent stale-socket recovery
    // =========================================================================
    await runCase(33, 'R3 concurrent stale-socket recovery permits exactly one winner and preserves live endpoint', async ({ caseDir }) => {
      const r3Host = path.join(caseDir, 'r3-host.mjs');
      const r3Child = path.join(caseDir, 'r3-child.mjs');
      const r3Result = path.join(caseDir, 'r3-result.json');

      fs.writeFileSync(
        r3Host,
        `
        import fs from 'node:fs';
        import { spawn } from 'node:child_process';
        const settingsFile = process.argv[process.argv.indexOf('--settings') + 1];
        const mcpConfigFile = process.argv[process.argv.indexOf('--mcp-config') + 1];
        const c = spawn(process.execPath, [${JSON.stringify(r3Child)}], {
          stdio: 'inherit',
          env: { ...process.env, R3_SETTINGS: settingsFile, R3_MCP: mcpConfigFile }
        });
        c.once('exit', (code) => process.exit(code ?? 0));
        `,
        'utf8',
      );
      fs.writeFileSync(
        r3Child,
        `
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import net from 'node:net';
        import { PassThrough } from 'node:stream';
        import { ClaudeChannelMcpServer } from ${JSON.stringify(CHANNEL_SERVER_DIST)};
        const sock = process.env.HYTHE_CHANNEL_SOCKET;
        const baseOpts = (delayMs) => ({
          agentId: 'doorbell-trial-claude',
          socketPath: sock,
          bindingRecordFile: process.env.HYTHE_CHANNEL_BINDING_RECORD_FILE,
          expectedLaunchId: process.env.HYTHE_LAUNCH_ID,
          trialBundle: {
            settingsFile: process.env.R3_SETTINGS,
            mcpConfigFile: process.env.R3_MCP,
            launchScriptFile: process.env.R3_LAUNCH,
          },
          input: new PassThrough(),
          output: new PassThrough(),
          afterLivenessProbeHook: delayMs ? () => new Promise((r) => setTimeout(r, delayMs)) : undefined,
        });

        // Create a real stale ECONNREFUSED socket at sock.
        const dead = net.createServer();
        await new Promise((r) => dead.listen(sock, r));
        const tmp = sock + '.stale';
        fs.renameSync(sock, tmp);
        await new Promise((r) => dead.close(() => r()));
        fs.renameSync(tmp, sock);
        assert.ok(fs.lstatSync(sock).isSocket());

        // Start TWO instances simultaneously on the same stale socket (one with 80ms post-probe delay)!
        const s1 = new ClaudeChannelMcpServer(baseOpts(80));
        const s2 = new ClaudeChannelMcpServer(baseOpts(80));
        const [r1, r2] = await Promise.allSettled([s1.start(), s2.start()]);

        const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
        const rejected = [r1, r2].filter((r) => r.status === 'rejected');
        assert.equal(fulfilled.length, 1, 'Exactly ONE concurrent stale-start instance may win');
        assert.equal(rejected.length, 1, 'Exactly ONE concurrent stale-start instance must be refused');
        assert.match(String(rejected[0].reason), /Refusing to replace live channel socket/i);

        // Winner's socket must still exist and accept live connections!
        assert.ok(fs.existsSync(sock) && fs.lstatSync(sock).isSocket());
        const winnerInode = fs.lstatSync(sock).ino;
        const connOk = await new Promise((resolve) => {
          const c = net.createConnection({ path: sock });
          c.once('connect', () => { c.destroy(); resolve(true); });
          c.once('error', () => resolve(false));
        });
        assert.equal(connOk, true, 'Winning live endpoint must remain reachable');

        // Loser stop() must NOT remove winner's socket; winner stop() removes its own socket.
        const winner = r1.status === 'fulfilled' ? s1 : s2;
        const loser = r1.status === 'fulfilled' ? s2 : s1;
        await loser.stop();
        assert.equal(fs.lstatSync(sock).ino, winnerInode);
        await winner.stop();
        assert.equal(fs.existsSync(sock), false);
        fs.writeFileSync(${JSON.stringify(r3Result)}, JSON.stringify({ ok: true }), 'utf8');
        `,
        'utf8',
      );

      const tpl = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'tpl'), waitReady: true });
      await tpl.stop();

      const sock = path.join(caseDir, 'r3.sock');
      const recFile = path.join(caseDir, 'r3.launch.json');
      const launcher = new TrialLaneLauncher({
        agentId: 'doorbell-trial-claude',
        socketPath: sock,
        bindingRecordFile: recFile,
        trialBundle: tpl.trialBundle,
        sessionBin: process.execPath,
        sessionPrefixArgs: [r3Host],
        stdio: ['ignore', 'ignore', 'pipe'],
        extraEnv: { R3_LAUNCH: tpl.trialBundle.launchScriptFile },
        waitForChannelEndpointMs: 0,
      });
      await launcher.start();
      try {
        const done = await waitFor(() => fs.existsSync(r3Result), 5000);
        assert.ok(done, 'R3 concurrent stale-start verification must complete cleanly');
        assert.equal(JSON.parse(fs.readFileSync(r3Result, 'utf8')).ok, true);
      } finally {
        await launcher.stop();
      }
    });

    // =========================================================================
    // CASE 34 (R4): Unreadable /proc/<pid>/exe & unresolvable expected exe fail closed
    // =========================================================================
    await runCase(34, 'R4 unreadable /proc/<pid>/exe and unresolvable expected exe fail closed', async ({ caseDir }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      try {
        const realInfo = readProcInfo(ch.record.sessionPid);
        assert.ok(realInfo, 'Live restricted fake host proc info must be readable');
        assert.equal(verifyRestrictedSessionProcess(ch.record, process.execPath).ok, true);

        // Negative 1: unreadable `/proc/<pid>/exe` (`exeRealpath: null`) MUST refuse!
        const unreadableRes = verifyRestrictedSessionProcess(
          ch.record,
          process.execPath,
          () => ({ ...realInfo, exeRealpath: null }),
        );
        assert.equal(unreadableRes.ok, false);
        assert.equal(unreadableRes.reason, 'session_executable_unreadable');

        // Negative 2: nonexistent expected executable override MUST return bounded refusal (not throw)!
        const unresolvableRes = verifyRestrictedSessionProcess(
          ch.record,
          path.join(caseDir, 'definitely-does-not-exist-bin'),
          () => realInfo,
        );
        assert.equal(unresolvableRes.ok, false);
        assert.equal(unresolvableRes.reason, 'expected_executable_unresolvable');
      } finally {
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 35 (R5 + V5-4): Supervised ownership-verified rollback & dedupe preservation docs check
    // =========================================================================
    await runCase(35, 'R5/V5-4 supervised ownership-verified rollback script and dedupe retention guidance', async () => {
      const readme = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf8');
      assert.ok(readme.includes('set -euo pipefail'), 'README rollback block must use set -euo pipefail');
      assert.ok(readme.includes('rollback-trial.js'), 'README rollback must call the tested rollback-trial.js script');
      assert.ok(readme.includes('supervisorStartTimeTicks') && readme.includes('SIGTERM'), 'Rollback must document UID/start-ticks verification and SIGTERM');
      assert.ok(readme.includes('PRESERVE it if the service may ever resume'), 'Rollback must warn about dedupe.json no-resend history');
      assert.ok(!readme.includes('tmux -L devfleet kill-session -t doorbell-trial 2>/dev/null || true'), 'Blind generic tmux kill-session must be removed');
    });

    // =========================================================================
    // CASE 36 (D2): Delivery enforces admitted launch identity & peer lineage continuity
    // =========================================================================
    await runCase(36, 'D2 delivery refuses changed launch identity or missing preflight admission', async ({ caseDir }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      try {
        const lane = makeTrialChannelLane(ch);
        const adapter = new ClaudeChannelAdapter();
        const line = buildCanonicalChannelRingLine('msg-d2-001', 'grok');

        // 36a. deliver() without prior preflight() MUST refuse!
        const noPreflight = await adapter.deliver(lane, line, {
          tenantId: 'default',
          messageId: 'msg-d2-001',
          sender: 'grok',
        });
        assert.equal(noPreflight.status, 'refuse');
        assert.equal(noPreflight.reason, 'delivery_without_admitted_preflight');

        // 36b. preflight() admits launch #1, then bindingRecordFile mutates to a different launchId before deliver() -> MUST refuse!
        assert.equal(await adapter.preflight(lane), null);
        writeLaunchBindingRecordAtomic(ch.bindingRecordFile, {
          ...ch.record,
          launchId: crypto.randomUUID(),
        });
        const changedRes = await adapter.deliver(lane, line, {
          tenantId: 'default',
          messageId: 'msg-d2-001',
          sender: 'grok',
        });
        assert.equal(changedRes.status, 'refuse');
        assert.equal(changedRes.reason, 'launch_identity_changed_since_preflight');
        assert.equal(ch.getChannelNotifications().length, 0);
      } finally {
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 37 (D3): Strict initialize write completion, invalid initialized-with-id, & EOF during pending ring write
    // =========================================================================
    await runCase(37, 'D3 initialize write timeout, invalid initialized-with-id, and EOF during pending ring write', async ({ caseDir }) => {
      // 37a. `notifications/initialized` WITH an `id` MUST be rejected (-32600) and stay `initializing`!
      const chInit = await createIsolatedTrialChannel({
        dir: path.join(caseDir, 'ch-init'),
        handshakeMode: 'init_only',
        waitReady: false,
      });
      try {
        assert.ok(await waitFor(() => chInit.getMcpFrames().some((f) => f.id === 1), 2000));
        chInit.sendHostCmd(
          `send_raw:${JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'notifications/initialized' })}`,
        );
        assert.ok(
          await waitFor(
            () => chInit.getMcpFrames().some((f) => f.id === 77 && f.error?.code === -32600),
            2000,
          ),
          'notifications/initialized with an id MUST return JSON-RPC -32600 error',
        );
        const st = await rawSignedSocketRequest({
          socketPath: chInit.socketPath,
          method: 'GET',
          urlPath: '/status',
          sessionSecret: chInit.record.sessionSecret,
        });
        assert.equal(st.json.mcpState, 'initializing', 'Invalid initialized-with-id must NOT enter ready');
        assert.equal(st.json.mcpInitialized, false);
      } finally {
        await chInit.stop();
      }

      // 37b & 37c: (1) initialize response write timeout closes server (never left in `initializing`);
      //            (2) stdin EOF arriving DURING a pending ring write returns 502 uncertain (NEVER delivered=true!).
      const d3Host = path.join(caseDir, 'd3-host.mjs');
      const d3Child = path.join(caseDir, 'd3-child.mjs');
      const d3Result = path.join(caseDir, 'd3-result.json');
      fs.writeFileSync(
        d3Host,
        `
        import { spawn } from 'node:child_process';
        const settingsFile = process.argv[process.argv.indexOf('--settings') + 1];
        const mcpConfigFile = process.argv[process.argv.indexOf('--mcp-config') + 1];
        const c = spawn(process.execPath, [${JSON.stringify(d3Child)}], {
          stdio: 'inherit',
          env: { ...process.env, D3_SETTINGS: settingsFile, D3_MCP: mcpConfigFile }
        });
        c.once('exit', (code) => process.exit(code ?? 0));
        `,
        'utf8',
      );
      fs.writeFileSync(
        d3Child,
        `
        import assert from 'node:assert/strict';
        import crypto from 'node:crypto';
        import fs from 'node:fs';
        import http from 'node:http';
        import { PassThrough, Writable } from 'node:stream';
        import { ClaudeChannelMcpServer } from ${JSON.stringify(CHANNEL_SERVER_DIST)};
        import { computeChannelRequestHmac, readLaunchBindingRecord } from ${JSON.stringify(path.join(ROOT_DIR, 'dist/launch-binding.js'))};
        const sock = process.env.HYTHE_CHANNEL_SOCKET;
        const recPath = process.env.HYTHE_CHANNEL_BINDING_RECORD_FILE;
        const bundle = {
          settingsFile: process.env.D3_SETTINGS,
          mcpConfigFile: process.env.D3_MCP,
          launchScriptFile: process.env.D3_LAUNCH,
        };

        // Test 1: initialize write timeout -> must transition to closed and remove socket!
        const inp1 = new PassThrough();
        const stalledOut1 = new Writable({
          highWaterMark: 16,
          write(_c, _e, _cb) { /* never calls cb -> initialize response stalls & times out */ },
        });
        const srv1 = new ClaudeChannelMcpServer({
          agentId: 'doorbell-trial-claude',
          socketPath: sock,
          bindingRecordFile: recPath,
          expectedLaunchId: process.env.HYTHE_LAUNCH_ID,
          trialBundle: bundle,
          input: inp1,
          output: stalledOut1,
          writeTimeoutMs: 120,
        });
        await srv1.start();
        inp1.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\\n');
        await new Promise((r) => setTimeout(r, 260));
        assert.equal(srv1.getMcpState(), 'closed', 'Failed initialize response write must close server');
        assert.equal(fs.existsSync(sock), false, 'Closed server after initialize write timeout must unlink socket');

        // Test 2: stdin EOF arriving DURING a pending ring write -> POST /ring MUST return 502 (NEVER delivered: true!)
        const inp2 = new PassThrough();
        let writeCount = 0;
        let holdRingCb = null;
        const slowOut2 = new Writable({
          highWaterMark: 16,
          write(_c, _e, cb) {
            writeCount++;
            if (writeCount === 1) { cb(); return; } // initialize response succeeds immediately
            // Ring notification write: trigger stdin EOF BEFORE cb completes!
            holdRingCb = cb;
            setTimeout(() => {
              inp2.end(); // stdin EOF arrives while ring write is still pending!
              setTimeout(() => { try { holdRingCb(); } catch {} }, 40);
            }, 30);
          },
        });
        const srv2 = new ClaudeChannelMcpServer({
          agentId: 'doorbell-trial-claude',
          socketPath: sock,
          bindingRecordFile: recPath,
          expectedLaunchId: process.env.HYTHE_LAUNCH_ID,
          trialBundle: bundle,
          input: inp2,
          output: slowOut2,
          writeTimeoutMs: 1500,
        });
        await srv2.start();
        inp2.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\\n');
        await new Promise((r) => setTimeout(r, 40));
        inp2.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(srv2.getMcpState(), 'ready');

        const recRes = readLaunchBindingRecord(recPath);
        assert.equal(recRes.ok, true);
        const rec = recRes.record;
        const body = JSON.stringify({
          agentId: rec.agentId,
          launchId: rec.launchId,
          tenantId: 'default',
          messageId: 'msg-d3-eof-mid-write',
          sender: 'grok',
          trialBundleHash: rec.trialBundleHash,
        });
        const nonce = crypto.randomBytes(16).toString('hex');
        const auth = computeChannelRequestHmac(rec.sessionSecret, 'POST', '/ring', nonce, body);
        const ringRes = await new Promise((resolve, reject) => {
          const req = http.request(
            {
              socketPath: sock,
              path: '/ring',
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
                'x-hythe-channel-nonce': nonce,
                'x-hythe-channel-auth': auth,
              },
            },
            (res) => {
              let raw = '';
              res.on('data', (c) => (raw += c));
              res.on('end', () => resolve({ statusCode: res.statusCode, json: JSON.parse(raw) }));
            },
          );
          req.on('error', reject);
          req.write(body);
          req.end();
        });
        assert.equal(ringRes.statusCode, 502, 'EOF during pending ring write must return 502, never 200');
        assert.notEqual(ringRes.json.delivered, true);
        assert.equal(ringRes.json.uncertain, true);
        await srv2.stop();
        fs.writeFileSync(${JSON.stringify(d3Result)}, JSON.stringify({ ok: true }), 'utf8');
        `,
        'utf8',
      );

      const tpl = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'tpl'), waitReady: true });
      await tpl.stop();
      const sock = path.join(caseDir, 'd3.sock');
      const recFile = path.join(caseDir, 'd3.launch.json');
      const launcher = new TrialLaneLauncher({
        agentId: 'doorbell-trial-claude',
        socketPath: sock,
        bindingRecordFile: recFile,
        trialBundle: tpl.trialBundle,
        sessionBin: process.execPath,
        sessionPrefixArgs: [d3Host],
        stdio: ['ignore', 'ignore', 'pipe'],
        extraEnv: { D3_LAUNCH: tpl.trialBundle.launchScriptFile },
        waitForChannelEndpointMs: 0,
      });
      await launcher.start();
      try {
        assert.ok(await waitFor(() => fs.existsSync(d3Result), 5000), 'D3 child assertions must pass');
        assert.equal(JSON.parse(fs.readFileSync(d3Result, 'utf8')).ok, true);
      } finally {
        await launcher.stop();
      }
    });

    // =========================================================================
    // CASE 38 (D4): Overlapping stale-socket recovery abandons unlink if socket inode changed
    // =========================================================================
    await runCase(38, 'D4 stale recovery abandons unlink if socket identity changed during probe', async ({ caseDir }) => {
      const d4Host = path.join(caseDir, 'd4-host.mjs');
      const d4Child = path.join(caseDir, 'd4-child.mjs');
      const d4Result = path.join(caseDir, 'd4-result.json');
      fs.writeFileSync(
        d4Host,
        `
        import { spawn } from 'node:child_process';
        const settingsFile = process.argv[process.argv.indexOf('--settings') + 1];
        const mcpConfigFile = process.argv[process.argv.indexOf('--mcp-config') + 1];
        const c = spawn(process.execPath, [${JSON.stringify(d4Child)}], {
          stdio: 'inherit',
          env: { ...process.env, D4_SETTINGS: settingsFile, D4_MCP: mcpConfigFile }
        });
        c.once('exit', (code) => process.exit(code ?? 0));
        `,
        'utf8',
      );
      fs.writeFileSync(
        d4Child,
        `
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import net from 'node:net';
        import { PassThrough } from 'node:stream';
        import { ClaudeChannelMcpServer } from ${JSON.stringify(CHANNEL_SERVER_DIST)};
        const sock = process.env.HYTHE_CHANNEL_SOCKET;

        // Create a stale socket first.
        const dead = net.createServer();
        await new Promise((r) => dead.listen(sock, r));
        const tmp = sock + '.stale';
        fs.renameSync(sock, tmp);
        await new Promise((r) => dead.close(() => r()));
        fs.renameSync(tmp, sock);

        // During probe hook, replace sock with an external live server (different inode!).
        const replacement = net.createServer();
        let replacementInode = null;
        const srv = new ClaudeChannelMcpServer({
          agentId: 'doorbell-trial-claude',
          socketPath: sock,
          bindingRecordFile: process.env.HYTHE_CHANNEL_BINDING_RECORD_FILE,
          expectedLaunchId: process.env.HYTHE_LAUNCH_ID,
          trialBundle: {
            settingsFile: process.env.D4_SETTINGS,
            mcpConfigFile: process.env.D4_MCP,
            launchScriptFile: process.env.D4_LAUNCH,
          },
          input: new PassThrough(),
          output: new PassThrough(),
          afterLivenessProbeHook: async () => {
            // Keep old inode pinned so tmpfs cannot recycle the same inode number for replacement!
            fs.renameSync(sock, sock + '.old-pinned');
            await new Promise((r) => replacement.listen(sock, r));
            replacementInode = fs.lstatSync(sock).ino;
          },
        });
        await assert.rejects(() => srv.start(), /socket identity changed during probe/i);
        assert.ok(fs.existsSync(sock), 'Replacement socket MUST NOT be unlinked when identity changed');
        assert.equal(fs.lstatSync(sock).ino, replacementInode);
        await new Promise((r) => replacement.close(() => r()));
        try { if (fs.existsSync(sock)) fs.unlinkSync(sock); } catch {}
        try { if (fs.existsSync(sock + '.old-pinned')) fs.unlinkSync(sock + '.old-pinned'); } catch {}
        fs.writeFileSync(${JSON.stringify(d4Result)}, JSON.stringify({ ok: true }), 'utf8');
        `,
        'utf8',
      );

      const tpl = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'tpl'), waitReady: true });
      await tpl.stop();
      const sock = path.join(caseDir, 'd4.sock');
      const recFile = path.join(caseDir, 'd4.launch.json');
      const launcher = new TrialLaneLauncher({
        agentId: 'doorbell-trial-claude',
        socketPath: sock,
        bindingRecordFile: recFile,
        trialBundle: tpl.trialBundle,
        sessionBin: process.execPath,
        sessionPrefixArgs: [d4Host],
        stdio: ['ignore', 'ignore', 'pipe'],
        extraEnv: { D4_LAUNCH: tpl.trialBundle.launchScriptFile },
        waitForChannelEndpointMs: 0,
      });
      await launcher.start();
      try {
        assert.ok(await waitFor(() => fs.existsSync(d4Result), 5000));
        assert.equal(JSON.parse(fs.readFileSync(d4Result, 'utf8')).ok, true);
      } finally {
        await launcher.stop();
      }
    });

    // =========================================================================
    // CASE 39 (M1): Bounded retry on transient getMessageMetadata failures + give-up logging
    // =========================================================================
    await runCase(39, 'M1 bounded metadata fetch retry recovers ring and logs give-up on exhaustion', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)], {
        maxMetadataFetchRetries: 2,
        metadataRetryBaseMs: 40,
        metadataRetryMaxMs: 100,
      });
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));

        // 39a. Fail get_message_detail twice, succeed on 3rd attempt -> ring MUST NOT be lost!
        mock.failNextGetMessageDetailCount = 2;
        mock.addMessage({
          id: 'msg-m1-recover-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(
            () => service.getDedupeRecord('doorbell-trial-claude', 'msg-m1-recover-001')?.status === 'awaiting_reply',
            4000,
          ),
          'Transient metadata fetch failure must retry and deliver ring',
        );
        assert.equal(ch.getChannelNotifications().length, 1);

        // 39b. Fail get_message_detail > maxMetadataFetchRetries -> must log ring_metadata_fetch_gave_up!
        mock.failNextGetMessageDetailCount = 10;
        mock.addMessage({
          id: 'msg-m1-giveup-002',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(
            () =>
              caseLogs.some(
                (e) => e.event === 'ring_metadata_fetch_gave_up' && e.messageId === 'msg-m1-giveup-002',
              ),
            4000,
          ),
          'Exhausted metadata retries must log ring_metadata_fetch_gave_up',
        );
      } finally {
        await service.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 40 (M2 + freshness-window catch-up): Retry whoami/reconcile failures & recover already-read fresh message
    // =========================================================================
    await runCase(40, 'M2 bounded reconcile/whoami retry and freshness-window catch-up of read message', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      // Seed a fresh message that was ALREADY marked read BEFORE connect!
      mock.addMessage(
        {
          id: 'msg-m2-read-fresh-001',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          readAt: new Date().toISOString(),
        },
        { pushWs: false },
      );
      // Fail whoami once AND catch-up reconcile once -> must retry while connected and recover the message!
      mock.failNextWhoAmICount = 1;
      mock.failNextReconcileCount = 1;

      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)], {
        maxReconcileRetries: 4,
        reconcileRetryBaseMs: 40,
        reconcileRetryMaxMs: 120,
      });
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(
          await waitFor(
            () =>
              service.getDedupeRecord('doorbell-trial-claude', 'msg-m2-read-fresh-001')?.status ===
              'awaiting_reply',
            5000,
          ),
          'Service must retry whoami & reconcile with backoff and recover already-read fresh message',
        );
        assert.ok(caseLogs.some((e) => e.event === 'whoami_failed'));
        assert.ok(caseLogs.some((e) => e.event === 'connect_reconcile_retry_scheduled'));
        assert.equal(ch.getChannelNotifications().length, 1);
      } finally {
        await service.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 41 (M3 + M4): Single-instance lock & late reply acceptance after replyTimeoutMs
    // =========================================================================
    await runCase(41, 'M3 single-instance lock & M4 late reply upgrades no_reply to replied without resending', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      let nowMs = Date.now();
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)], {
        replyTimeoutMs: 400,
        lateReplyWatchMs: 5_000,
        replyPollIntervalMs: 40,
      });

      const svc1 = new DirectDoorbellService(cfg, logger, { nowFn: () => nowMs });
      svc1.start();
      try {
        // 41a (M3): Second copy on same dedupeFile MUST refuse to start!
        const svc2 = new DirectDoorbellService(cfg, logger);
        assert.throws(() => svc2.start(), /already running/i);

        // 41b (M4): Deliver ring -> advance clock past replyTimeoutMs -> no_reply -> late reply upgrades to replied!
        assert.ok(await waitFor(() => serviceConnected(svc1, 'doorbell-trial-claude')));
        mock.addMessage({
          id: 'msg-m4-late-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          timestamp: new Date(nowMs).toISOString(),
        });
        assert.ok(
          await waitFor(
            () => svc1.getDedupeRecord('doorbell-trial-claude', 'msg-m4-late-001')?.status === 'awaiting_reply',
          ),
        );

        nowMs += 600; // past replyTimeoutMs (400ms), still within lateReplyWatchMs (5000ms)
        assert.ok(
          await waitFor(
            () => svc1.getDedupeRecord('doorbell-trial-claude', 'msg-m4-late-001')?.status === 'no_reply',
          ),
        );

        // Late credential-proven reply arrives AFTER replyTimeoutMs!
        mock.addMessage(
          {
            id: 'reply-m4-late-001',
            from: 'doorbell-trial-claude',
            authoredBy: 'doorbell-trial-claude',
            to: 'claude-desktop-ws01',
            messageType: 'response',
            attributionSource: 'credential',
            timestamp: new Date(nowMs + 50).toISOString(),
            content: 'Valid late reply citing msg-m4-late-001.',
          },
          { pushWs: false },
        );

        assert.ok(
          await waitFor(
            () => svc1.getDedupeRecord('doorbell-trial-claude', 'msg-m4-late-001')?.status === 'replied',
          ),
          'Valid late reply after replyTimeoutMs must upgrade no_reply -> replied',
        );
        const rec = svc1.getDedupeRecord('doorbell-trial-claude', 'msg-m4-late-001');
        assert.equal(rec?.lateReply, true);
        assert.equal(rec?.replyMessageId, 'reply-m4-late-001');
        assert.ok(caseLogs.some((e) => e.event === 'ring_late_reply_confirmed'));
        assert.equal(ch.getChannelNotifications().length, 1, 'Must NEVER resend ring');
      } finally {
        await svc1.stop();
      }

      // 41c (M3): Stale lock left by dead PID is safely recovered on startup!
      const lockPath = `${cfg.dedupeFile}.lock`;
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: 999999999, startTimeTicks: '1', createdAt: new Date().toISOString() }) + '\n',
        { mode: 0o600 },
      );
      const svc3 = new DirectDoorbellService(cfg, logger, { nowFn: () => nowMs });
      svc3.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(svc3, 'doorbell-trial-claude')));
      } finally {
        await svc3.stop();
        await ch.stop();
      }
      assert.equal(fs.existsSync(lockPath), false, 'Orderly stop() must release instance lock');
    });

    // =========================================================================
    // CASE 42 (V5-1): Freshness catch-up suppresses already-replied tasks (credential-proven only)
    // =========================================================================
    await runCase(42, 'V5-1 freshness catch-up suppresses credential-replied tasks but still rings asserted/unrelated/unanswered', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const now = Date.now();

      // (a) Fresh direct task marked read BEFORE connect + valid credential-attributed reply citing exact task ID -> MUST suppress (0 rings)!
      mock.addMessage(
        {
          id: 'msg-v51-already-replied',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          timestamp: new Date(now - 60_000).toISOString(),
          readAt: new Date(now - 50_000).toISOString(),
        },
        { pushWs: false },
      );
      mock.addMessage(
        {
          id: 'reply-v51-valid-001',
          from: 'doorbell-trial-claude',
          authoredBy: 'doorbell-trial-claude',
          to: 'grok',
          messageType: 'response',
          attributionSource: 'credential',
          timestamp: new Date(now - 30_000).toISOString(),
          content: 'Completed msg-v51-already-replied before doorbell connected.',
        },
        { pushWs: false },
      );

      // (b1) Fresh direct task marked read BEFORE connect, whose ONLY reply is `asserted` (untrusted!) -> MUST still ring once!
      mock.addMessage(
        {
          id: 'msg-v51-asserted-reply-only',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          timestamp: new Date(now - 55_000).toISOString(),
          readAt: new Date(now - 45_000).toISOString(),
        },
        { pushWs: false },
      );
      mock.addMessage(
        {
          id: 'reply-v51-spoof-asserted',
          from: 'doorbell-trial-claude',
          authoredBy: 'doorbell-trial-claude',
          to: 'grok',
          messageType: 'response',
          attributionSource: 'asserted',
          timestamp: new Date(now - 25_000).toISOString(),
          content: 'Asserted fake reply citing msg-v51-asserted-reply-only',
        },
        { pushWs: false },
      );

      // (b2) Fresh direct task marked read BEFORE connect, whose ONLY credential reply cites a DIFFERENT task ID -> MUST still ring once!
      mock.addMessage(
        {
          id: 'msg-v51-wrong-citation',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          timestamp: new Date(now - 50_000).toISOString(),
          readAt: new Date(now - 40_000).toISOString(),
        },
        { pushWs: false },
      );
      mock.addMessage(
        {
          id: 'reply-v51-other-task',
          from: 'doorbell-trial-claude',
          authoredBy: 'doorbell-trial-claude',
          to: 'grok',
          messageType: 'response',
          attributionSource: 'credential',
          timestamp: new Date(now - 20_000).toISOString(),
          content: 'Reply citing msg-some-other-task-999 only.',
        },
        { pushWs: false },
      );

      // (c) Fresh direct task marked read BEFORE connect with NO reply at all -> MUST still ring once!
      mock.addMessage(
        {
          id: 'msg-v51-read-unanswered',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          timestamp: new Date(now - 45_000).toISOString(),
          readAt: new Date(now - 35_000).toISOString(),
        },
        { pushWs: false },
      );

      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)], { postDeliverDelayMs: 25 });
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(
          await waitFor(
            () =>
              service.getDedupeRecord('doorbell-trial-claude', 'msg-v51-already-replied')?.status === 'replied' &&
              service.getDedupeRecord('doorbell-trial-claude', 'msg-v51-asserted-reply-only')?.status === 'awaiting_reply' &&
              service.getDedupeRecord('doorbell-trial-claude', 'msg-v51-wrong-citation')?.status === 'awaiting_reply' &&
              service.getDedupeRecord('doorbell-trial-claude', 'msg-v51-read-unanswered')?.status === 'awaiting_reply',
            6000,
          ),
          'Already-replied task must be durably suppressed while asserted/wrong-citation/unanswered tasks ring once each',
        );

        const suppressedRec = service.getDedupeRecord('doorbell-trial-claude', 'msg-v51-already-replied');
        assert.equal(suppressedRec?.reason, 'already_replied_before_catchup');
        assert.equal(suppressedRec?.replyMessageId, 'reply-v51-valid-001');
        assert.ok(
          caseLogs.some(
            (e) =>
              e.event === 'ring_suppressed_already_replied' &&
              e.messageId === 'msg-v51-already-replied' &&
              e.replyMessageId === 'reply-v51-valid-001',
          ),
        );

        const rungIds = ch.getChannelNotifications().map((n) => n.params.meta.message_id);
        assert.equal(rungIds.includes('msg-v51-already-replied'), false, 'Already-replied task MUST NOT ring');
        assert.deepEqual(
          rungIds.sort(),
          ['msg-v51-asserted-reply-only', 'msg-v51-read-unanswered', 'msg-v51-wrong-citation'].sort(),
        );
      } finally {
        await service.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 43 (V5-2): Crash-safe lock publication & recovery (service lock + socket lock)
    // =========================================================================
    await runCase(43, 'V5-2 crash-safe lock publication recovers SIGKILLed empty locks without stealing live starters', async ({ caseDir, logger }) => {
      const crashCreator = path.join(caseDir, 'crash-lock-creator.mjs');
      fs.writeFileSync(
        crashCreator,
        `
        import fs from 'node:fs';
        const lockPath = process.argv[2];
        const mode = process.argv[3]; // 'stay-empty' or 'publish-after-delay'
        const delayMs = Number(process.argv[4] || '0');
        const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
        process.stdout.write('READY\\n');
        if (mode === 'publish-after-delay') {
          setTimeout(() => {
            const stat = fs.readFileSync('/proc/' + process.pid + '/stat', 'utf8');
            const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
            fs.writeSync(fd, JSON.stringify({ pid: process.pid, startTimeTicks: ticks, createdAt: new Date().toISOString() }) + '\\n');
            fs.fsyncSync(fd);
            fs.closeSync(fd);
          }, delayMs);
        }
        setInterval(() => {}, 10000);
        `,
        'utf8',
      );

      async function spawnAndWaitReady(args) {
        const child = spawn(process.execPath, [crashCreator, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
        await new Promise((resolve, reject) => {
          let buf = '';
          child.stdout.on('data', (c) => {
            buf += c.toString('utf8');
            if (buf.includes('READY')) resolve();
          });
          child.once('error', reject);
          child.once('exit', (code) => reject(new Error(`crashCreator exited early (${code})`)));
        });
        return child;
      }

      // 43a. Compliant crash-at-publication (service lock): real child acquires kernel `.flock` and
      //      prepares temp lock, then gets SIGKILLed before publishing -> DirectDoorbellService recovers
      //      immediately on real `/proc` (even when unrelated PR_SET_DUMPABLE=0 processes exist on host)!
      const compliantCrashCreator = path.join(caseDir, 'compliant-crash-creator.mjs');
      fs.writeFileSync(
        compliantCrashCreator,
        `
        import fs from 'node:fs';
        import path from 'node:path';
        import { acquireKernelFlock } from ${JSON.stringify(path.join(ROOT_DIR, 'dist/os-lock.js'))};
        const lockPath = process.argv[2];
        const guardPath = lockPath + '.flock';
        const h = acquireKernelFlock(guardPath, { nonBlocking: true });
        if (!h) process.exit(2);
        const tmp = path.join(path.dirname(lockPath), '.crash-tmp-' + process.pid);
        fs.writeFileSync(tmp, '{partial', { mode: 0o600 });
        process.stdout.write('READY\\n');
        setInterval(() => { void h; }, 10000);
        `,
        'utf8',
      );
      async function spawnCompliantAndWaitReady(lockPath) {
        const child = spawn(process.execPath, [compliantCrashCreator, lockPath], { stdio: ['ignore', 'pipe', 'pipe'] });
        await new Promise((resolve, reject) => {
          let buf = '';
          child.stdout.on('data', (c) => {
            buf += c.toString('utf8');
            if (buf.includes('READY')) resolve();
          });
          child.once('error', reject);
          child.once('exit', (code) => reject(new Error(`compliantCrashCreator exited early (${code})`)));
        });
        return child;
      }

      const dedupeFileA = path.join(caseDir, 'a-dedupe.json');
      const svcLockPathA = `${dedupeFileA}.lock`;
      const killerA = await spawnCompliantAndWaitReady(svcLockPathA);
      killerA.kill('SIGKILL');
      await new Promise((r) => killerA.once('exit', r));

      const chA = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch-a') });
      const cfgA = makeConfig(caseDir, [makeTrialChannelLane(chA)], { dedupeFile: dedupeFileA });
      const svcA = new DirectDoorbellService(cfgA, logger);
      svcA.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(svcA, 'doorbell-trial-claude')));
      } finally {
        await svcA.stop();
        await chA.stop();
      }
      assert.equal(fs.existsSync(svcLockPathA), false, 'Service stop must release recovered lock');

      // 43a-legacy: Legacy un-flocked 0-byte lock SIGKILLed with clean complete negative /proc scan -> recovers!
      const dedupeFileALegacy = path.join(caseDir, 'a-legacy-dedupe.json');
      const svcLockLegacy = `${dedupeFileALegacy}.lock`;
      const killerALegacy = await spawnAndWaitReady([svcLockLegacy, 'stay-empty']);
      const cleanProcA = path.join(caseDir, 'clean-proc-a');
      fs.mkdirSync(cleanProcA, { recursive: true, mode: 0o700 });
      fs.symlinkSync(`/proc/${killerALegacy.pid}`, path.join(cleanProcA, String(killerALegacy.pid)));
      killerALegacy.kill('SIGKILL');
      await new Promise((r) => killerALegacy.once('exit', r));
      assert.equal(fs.statSync(svcLockLegacy).size, 0, 'Precondition: empty legacy lock left by SIGKILLed process');
      const legacySvcLock = new ServiceInstanceLock(dedupeFileALegacy, { procRoot: cleanProcA });
      legacySvcLock.acquire();
      legacySvcLock.release();
      assert.equal(fs.existsSync(svcLockLegacy), false, 'Recovered legacy service lock must be released cleanly');

      // 43b. Compliant crash-at-publication (socket publish lock) + legacy clean-scan recovery!
      const sockDirB = path.join(caseDir, 'ch-b');
      fs.mkdirSync(sockDirB, { recursive: true, mode: 0o700 });
      const sockLockPathB = path.join(sockDirB, '.doorbell-trial-claude.sock.lock');
      const killerB = await spawnCompliantAndWaitReady(sockLockPathB);
      killerB.kill('SIGKILL');
      await new Promise((r) => killerB.once('exit', r));

      let chB = null;
      try {
        chB = await createIsolatedTrialChannel({ dir: sockDirB });
        assert.ok(fs.existsSync(chB.socketPath), 'Channel server must recover from SIGKILLed socket publish lock');
      } finally {
        if (chB) await chB.stop();
      }

      const sockLockLegacy = path.join(caseDir, '.legacy-b.sock.lock');
      const killerBLegacy = await spawnAndWaitReady([sockLockLegacy, 'stay-empty']);
      const cleanProcB = path.join(caseDir, 'clean-proc-b');
      fs.mkdirSync(cleanProcB, { recursive: true, mode: 0o700 });
      fs.symlinkSync(`/proc/${killerBLegacy.pid}`, path.join(cleanProcB, String(killerBLegacy.pid)));
      killerBLegacy.kill('SIGKILL');
      await new Promise((r) => killerBLegacy.once('exit', r));
      assert.equal(fs.statSync(sockLockLegacy).size, 0);
      const legacySockOk = await withExclusiveSocketPublishLock(
        sockLockLegacy,
        async () => 'recovered',
        { timeoutMs: 500, procRoot: cleanProcB },
      );
      assert.equal(legacySockOk, 'recovered');

      // 43c. Competing live starter mid-publication MUST NOT be stolen from!
      const dedupeFileC = path.join(caseDir, 'c-dedupe.json');
      const svcLockPathC = `${dedupeFileC}.lock`;
      const liveStarter = await spawnAndWaitReady([svcLockPathC, 'publish-after-delay', '120']);
      try {
        const competitor = new ServiceInstanceLock(dedupeFileC);
        assert.throws(() => competitor.acquire(), /already running/i, 'Live starter mid-publication must NOT be stolen');
        assert.ok(
          await waitFor(() => {
            try {
              return JSON.parse(fs.readFileSync(svcLockPathC, 'utf8')).pid === liveStarter.pid;
            } catch {
              return false;
            }
          }, 2000),
          'Live starter lock ownership must remain intact and finish publishing',
        );
      } finally {
        liveStarter.kill('SIGKILL');
        await new Promise((r) => liveStarter.once('exit', r));
        try { fs.unlinkSync(svcLockPathC); } catch {}
      }

      // 43d. Injected write/fsync I/O failure during lock publication leaves ZERO lock and ZERO temp files!
      const dirD = path.join(caseDir, 'lock-io-fail');
      fs.mkdirSync(dirD, { recursive: true, mode: 0o700 });
      const dedupeFileD = path.join(dirD, 'd-dedupe.json');
      const badLock = new ServiceInstanceLock(dedupeFileD, {
        fsOps: {
          fsyncSync: () => {
            throw new Error('INJECTED_LOCK_FSYNC_FAILURE');
          },
        },
      });
      assert.throws(() => badLock.acquire(), /INJECTED_LOCK_FSYNC_FAILURE/);
      assert.deepEqual(fs.readdirSync(dirD), [], 'Failed lock publication must leave zero lock or temp files');
    });

    // =========================================================================
    // CASE 44 (V5-3): Real CLI (`dist/trial-launcher.js`) positive finite endpoint readiness
    // =========================================================================
    await runCase(44, 'V5-3 real CLI enforces default channel endpoint readiness on failure and passes on healthy startup', async ({ caseDir }) => {
      assert.ok(
        Number.isInteger(DEFAULT_CHANNEL_ENDPOINT_WAIT_MS) && DEFAULT_CHANNEL_ENDPOINT_WAIT_MS > 0,
        'DEFAULT_CHANNEL_ENDPOINT_WAIT_MS must be a positive finite integer',
      );
      const tpl = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'tpl'), waitReady: true });
      await tpl.stop();

      // 44a. Negative: run REAL `dist/trial-launcher.js` CLI WITHOUT `--wait-for-channel-ms` or env override
      // against a benign alive fake Node host (`FAKE_HOST_SKIP_CHANNEL=1`) that never starts an endpoint.
      const negDir = path.join(caseDir, 'cli-neg');
      fs.mkdirSync(negDir, { recursive: true, mode: 0o700 });
      const negSock = path.join(negDir, 'doorbell-trial-claude.sock');
      const negRec = path.join(negDir, 'doorbell-trial-claude.launch.json');
      const pidCaptureFile = path.join(negDir, 'host.pid');
      const silentHost = path.join(negDir, 'silent-host.mjs');
      fs.writeFileSync(
        silentHost,
        `
        import fs from 'node:fs';
        fs.writeFileSync(${JSON.stringify(pidCaptureFile)}, String(process.pid), 'utf8');
        setInterval(() => {}, 10000);
        `,
        'utf8',
      );
      const negEnv = { ...process.env };
      delete negEnv.HYTHE_CHANNEL_ENDPOINT_WAIT_MS;
      const t0 = Date.now();
      const negProc = spawn(
        process.execPath,
        [
          TRIAL_LAUNCHER_DIST,
          '--agent-id',
          'doorbell-trial-claude',
          '--socket',
          negSock,
          '--binding-record-file',
          negRec,
          '--settings-file',
          tpl.trialBundle.settingsFile,
          '--mcp-config-file',
          tpl.trialBundle.mcpConfigFile,
          '--launch-script-file',
          tpl.trialBundle.launchScriptFile,
          '--session-bin',
          process.execPath,
          '--session-prefix-arg',
          silentHost,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], env: negEnv },
      );
      let negStderr = '';
      negProc.stderr.on('data', (c) => (negStderr += c.toString('utf8')));
      const negCode = await new Promise((resolve) => negProc.once('exit', (code) => resolve(code)));
      const elapsedMs = Date.now() - t0;

      assert.notEqual(negCode, 0, 'CLI must exit nonzero when endpoint never starts');
      assert.match(negStderr, new RegExp(`Channel endpoint did not start within ${DEFAULT_CHANNEL_ENDPOINT_WAIT_MS}ms`, 'i'));
      assert.ok(elapsedMs >= DEFAULT_CHANNEL_ENDPOINT_WAIT_MS - 300 && elapsedMs < DEFAULT_CHANNEL_ENDPOINT_WAIT_MS + 4000);
      assert.ok(fs.existsSync(pidCaptureFile), 'Benign fake host must have been spawned');
      const spawnedHostPid = Number(fs.readFileSync(pidCaptureFile, 'utf8').trim());
      let hostAlive = true;
      try {
        process.kill(spawnedHostPid, 0);
      } catch (err) {
        if (err && err.code === 'ESRCH') hostAlive = false;
      }
      assert.equal(hostAlive, false, 'CLI must stop and reap child when endpoint readiness fails');
      assert.equal(fs.existsSync(negRec), false, 'CLI must remove binding record when endpoint readiness fails');

      // 44b. Positive: exact same real `dist/trial-launcher.js` CLI path where channel endpoint DOES start!
      const posDir = path.join(caseDir, 'cli-pos');
      fs.mkdirSync(posDir, { recursive: true, mode: 0o700 });
      const posSock = path.join(posDir, 'doorbell-trial-claude.sock');
      const posRec = path.join(posDir, 'doorbell-trial-claude.launch.json');
      const posMcp = path.join(posDir, 'mcp-config.json');
      const mcpObj = JSON.parse(fs.readFileSync(tpl.trialBundle.mcpConfigFile, 'utf8'));
      mcpObj.mcpServers['hythe-doorbell-channel'].args = [
        'node',
        CHANNEL_SERVER_DIST,
        '--agent-id',
        'doorbell-trial-claude',
        '--socket',
        posSock,
        '--binding-record-file',
        posRec,
        '--settings-file',
        tpl.trialBundle.settingsFile,
        '--mcp-config-file',
        posMcp,
        '--launch-script-file',
        tpl.trialBundle.launchScriptFile,
      ];
      fs.writeFileSync(posMcp, JSON.stringify(mcpObj, null, 2) + '\n', { mode: 0o600 });

      const posProc = spawn(
        process.execPath,
        [
          TRIAL_LAUNCHER_DIST,
          '--agent-id',
          'doorbell-trial-claude',
          '--socket',
          posSock,
          '--binding-record-file',
          posRec,
          '--settings-file',
          tpl.trialBundle.settingsFile,
          '--mcp-config-file',
          posMcp,
          '--launch-script-file',
          tpl.trialBundle.launchScriptFile,
          '--session-bin',
          process.execPath,
          '--session-prefix-arg',
          FAKE_CLAUDE_HOST_SCRIPT,
        ],
        {
          stdio: ['ignore', 'ignore', 'pipe'],
          env: {
            ...negEnv,
            FAKE_HOST_HANDSHAKE: 'full',
            FAKE_HOST_FRAMES_LOG: path.join(posDir, 'frames.jsonl'),
          },
        },
      );
      try {
        assert.ok(
          await waitFor(async () => {
            const recRes = readLaunchBindingRecord(posRec);
            if (!recRes.ok) return false;
            try {
              const st = await rawSignedSocketRequest({
                socketPath: posSock,
                method: 'GET',
                urlPath: '/status',
                sessionSecret: recRes.record.sessionSecret,
              });
              return st.statusCode === 200 && st.resAuthValid && st.json?.launchId === recRes.record.launchId;
            } catch {
              return false;
            }
          }, 6000),
          'CLI positive path must launch session, verify bound endpoint, and serve signed /status',
        );
        const recRes = readLaunchBindingRecord(posRec);
        assert.equal(recRes.ok, true);
        assert.equal(recRes.record.supervisorPid, posProc.pid);
        assert.ok(recRes.record.supervisorStartTimeTicks.length > 0);
      } finally {
        posProc.kill('SIGTERM');
        await new Promise((r) => posProc.once('exit', r));
      }
      assert.equal(fs.existsSync(posRec), false, 'CLI SIGTERM must clean up binding record');
      assert.equal(fs.existsSync(posSock), false, 'CLI SIGTERM must clean up channel socket');
    });

    // =========================================================================
    // CASE 45 (V5-4): Ownership-verified rollback script (`src/rollback-trial.ts`) behavior tests
    // =========================================================================
    await runCase(45, 'V5-4 rollback script verifies UID/start-ticks, aborts on SIGTERM timeout, and preserves dedupe.json', async ({ caseDir }) => {
      const tpl = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'tpl'), waitReady: true });
      await tpl.stop();

      // 45a. Negative: mismatched startTimeTicks OR mismatched UID -> refuses, sends 0 signals, removes NOTHING!
      const dirA = path.join(caseDir, 'rb-mismatch');
      fs.mkdirSync(dirA, { recursive: true, mode: 0o700 });
      const dummyCfgA = path.join(dirA, 'wsl-direct-doorbell.json');
      const dummyDirA = path.join(dirA, 'doorbell-trial');
      fs.writeFileSync(dummyCfgA, '{}', 'utf8');
      fs.mkdirSync(dummyDirA, { recursive: true });
      const innocentChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
      try {
        const innocentInfo = readProcInfo(innocentChild.pid);
        assert.ok(innocentInfo);
        const recFileA = path.join(dirA, 'doorbell-trial-claude.launch.json');
        writeLaunchBindingRecordAtomic(recFileA, {
          ...tpl.record,
          supervisorPid: innocentChild.pid,
          supervisorStartTimeTicks: `${innocentInfo.startTimeTicks}999`, // deliberately wrong start ticks!
          sessionPid: 999999999,
          sessionStartTimeTicks: '1',
        });

        const resTicks = await runTrialRollback({
          agentId: 'doorbell-trial-claude',
          bindingRecordFile: recFileA,
          removePaths: [dummyCfgA, dummyDirA],
          stopTimeoutMs: 500,
        });
        assert.equal(resTicks.ok, false);
        assert.equal(resTicks.reason, 'supervisor_start_time_mismatch');
        assert.deepEqual(resTicks.removedPaths, []);
        assert.ok(fs.existsSync(dummyCfgA) && fs.existsSync(dummyDirA), 'Must remove NOTHING on start-time mismatch');
        process.kill(innocentChild.pid, 0); // innocent process still alive!

        // Also test mismatched UID via readProcFn!
        const resUid = await runTrialRollback({
          agentId: 'doorbell-trial-claude',
          bindingRecordFile: recFileA,
          removePaths: [dummyCfgA, dummyDirA],
          stopTimeoutMs: 500,
          readProcFn: (pid) =>
            pid === innocentChild.pid
              ? { ...innocentInfo, uid: innocentInfo.uid + 1, startTimeTicks: `${innocentInfo.startTimeTicks}999` }
              : null,
        });
        assert.equal(resUid.ok, false);
        assert.equal(resUid.reason, 'supervisor_uid_mismatch');
        assert.ok(fs.existsSync(dummyCfgA) && fs.existsSync(dummyDirA), 'Must remove NOTHING on UID mismatch');
        process.kill(innocentChild.pid, 0);
      } finally {
        innocentChild.kill('SIGKILL');
        await new Promise((r) => innocentChild.once('exit', r));
      }

      // 45b. Negative: throwaway supervisor ignoring SIGTERM -> CLI exits nonzero & skips removing config/templates!
      const dirB = path.join(caseDir, 'rb-timeout');
      fs.mkdirSync(dirB, { recursive: true, mode: 0o700 });
      const dummyCfgB = path.join(dirB, 'wsl-direct-doorbell.json');
      const dummyDirB = path.join(dirB, 'doorbell-trial');
      fs.writeFileSync(dummyCfgB, '{}', 'utf8');
      fs.mkdirSync(dummyDirB, { recursive: true });
      const stubbornSup = path.join(dirB, 'trial-launcher.js');
      fs.writeFileSync(
        stubbornSup,
        `
        process.on('SIGTERM', () => {}); // deliberately ignore SIGTERM!
        process.stdout.write('READY\\n');
        setInterval(() => {}, 10000);
        `,
        'utf8',
      );
      const stubChild = spawn(process.execPath, [stubbornSup, '--agent-id', 'doorbell-trial-claude'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      try {
        await new Promise((resolve) => {
          stubChild.stdout.on('data', (c) => {
            if (c.toString('utf8').includes('READY')) resolve();
          });
        });
        const stubInfo = readProcInfo(stubChild.pid);
        assert.ok(stubInfo);
        const recFileB = path.join(dirB, 'doorbell-trial-claude.launch.json');
        writeLaunchBindingRecordAtomic(recFileB, {
          ...tpl.record,
          supervisorPid: stubChild.pid,
          supervisorStartTimeTicks: stubInfo.startTimeTicks,
          sessionPid: 999999999,
          sessionStartTimeTicks: '1',
          socketPath: path.join(dirB, 'doorbell-trial-claude.sock'),
        });

        const rbProc = spawn(
          process.execPath,
          [
            ROLLBACK_TRIAL_DIST,
            '--agent-id',
            'doorbell-trial-claude',
            '--binding-record-file',
            recFileB,
            '--socket',
            path.join(dirB, 'doorbell-trial-claude.sock'),
            '--stop-timeout-ms',
            '350',
            '--remove',
            dummyCfgB,
            '--remove',
            dummyDirB,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let rbOut = '';
        rbProc.stdout.on('data', (c) => (rbOut += c.toString('utf8')));
        const rbCode = await new Promise((resolve) => rbProc.once('exit', (code) => resolve(code)));
        assert.notEqual(rbCode, 0, 'Rollback CLI must exit nonzero when supervisor ignores SIGTERM');
        const rbJson = JSON.parse(rbOut.trim());
        assert.equal(rbJson.ok, false);
        assert.equal(rbJson.reason, 'shutdown_or_cleanup_timeout');
        assert.ok(fs.existsSync(dummyCfgB) && fs.existsSync(dummyDirB), 'Must NOT remove config/templates after timeout');
      } finally {
        stubChild.kill('SIGKILL');
        await new Promise((r) => stubChild.once('exit', r));
      }

      // 45c. Positive: real supervised launch -> rollback CLI stops supervisor & session, cleans record & socket,
      // removes configured config/template paths, AND preserves dedupe.json!
      const dirC = path.join(caseDir, 'rb-success');
      fs.mkdirSync(dirC, { recursive: true, mode: 0o700 });
      const sockC = path.join(dirC, 'doorbell-trial-claude.sock');
      const recC = path.join(dirC, 'doorbell-trial-claude.launch.json');
      const dedupeC = path.join(dirC, 'dedupe.json');
      const dummyCfgC = path.join(dirC, 'wsl-direct-doorbell.json');
      const dummyDirC = path.join(dirC, 'doorbell-trial');
      const mcpC = path.join(dirC, 'mcp-config.json');
      fs.writeFileSync(dedupeC, JSON.stringify({ sentinel: 'preserve-me' }), { mode: 0o600 });
      fs.writeFileSync(dummyCfgC, '{}', 'utf8');
      fs.mkdirSync(dummyDirC, { recursive: true });
      const mcpObjC = JSON.parse(fs.readFileSync(tpl.trialBundle.mcpConfigFile, 'utf8'));
      mcpObjC.mcpServers['hythe-doorbell-channel'].args = [
        'node',
        CHANNEL_SERVER_DIST,
        '--agent-id',
        'doorbell-trial-claude',
        '--socket',
        sockC,
        '--binding-record-file',
        recC,
        '--settings-file',
        tpl.trialBundle.settingsFile,
        '--mcp-config-file',
        mcpC,
        '--launch-script-file',
        tpl.trialBundle.launchScriptFile,
      ];
      fs.writeFileSync(mcpC, JSON.stringify(mcpObjC, null, 2) + '\n', { mode: 0o600 });

      const supProcC = spawn(
        process.execPath,
        [
          TRIAL_LAUNCHER_DIST,
          '--agent-id',
          'doorbell-trial-claude',
          '--socket',
          sockC,
          '--binding-record-file',
          recC,
          '--settings-file',
          tpl.trialBundle.settingsFile,
          '--mcp-config-file',
          mcpC,
          '--launch-script-file',
          tpl.trialBundle.launchScriptFile,
          '--session-bin',
          process.execPath,
          '--session-prefix-arg',
          FAKE_CLAUDE_HOST_SCRIPT,
        ],
        {
          stdio: ['ignore', 'ignore', 'pipe'],
          env: {
            ...process.env,
            FAKE_HOST_HANDSHAKE: 'full',
            FAKE_HOST_FRAMES_LOG: path.join(dirC, 'frames.jsonl'),
          },
        },
      );
      try {
        assert.ok(
          await waitFor(() => readLaunchBindingRecord(recC).ok && fs.existsSync(sockC), 6000),
          'Supervised launch must be up before rollback',
        );
        const activeRec = readLaunchBindingRecord(recC).record;

        const rbOkProc = spawn(
          process.execPath,
          [
            ROLLBACK_TRIAL_DIST,
            '--agent-id',
            'doorbell-trial-claude',
            '--binding-record-file',
            recC,
            '--socket',
            sockC,
            '--stop-timeout-ms',
            '4000',
            '--remove',
            dummyCfgC,
            '--remove',
            dummyDirC,
            '--remove',
            dedupeC, // explicitly verify safety guardrail refuses deleting dedupe.json!
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let rbOkOut = '';
        rbOkProc.stdout.on('data', (c) => (rbOkOut += c.toString('utf8')));
        const rbOkCode = await new Promise((resolve) => rbOkProc.once('exit', (code) => resolve(code)));
        assert.equal(rbOkCode, 0, `Rollback CLI must succeed (out: ${rbOkOut})`);
        const rbOkJson = JSON.parse(rbOkOut.trim());
        assert.equal(rbOkJson.ok, true);
        assert.equal(rbOkJson.reason, 'rolled_back_cleanly');

        // Confirm supervisor exited, child exited, record & socket removed, config/template removed, dedupe.json PRESERVED!
        for (const pid of [activeRec.supervisorPid, activeRec.sessionPid]) {
          let alive = true;
          try { process.kill(pid, 0); } catch (e) { if (e && e.code === 'ESRCH') alive = false; }
          assert.equal(alive, false, `PID ${pid} must be stopped after rollback`);
        }
        assert.equal(fs.existsSync(recC), false, 'Binding record must be removed');
        assert.equal(fs.existsSync(sockC), false, 'Channel socket must be removed');
        assert.equal(fs.existsSync(dummyCfgC), false, 'Doorbell config must be removed after confirmed stop');
        assert.equal(fs.existsSync(dummyDirC), false, 'Trial bundle dir must be removed after confirmed stop');
        assert.equal(fs.existsSync(dedupeC), true, 'dedupe.json MUST be preserved by rollback');
        assert.equal(JSON.parse(fs.readFileSync(dedupeC, 'utf8')).sentinel, 'preserve-me');
      } finally {
        try { supProcC.kill('SIGKILL'); } catch {}
      }
    });

    // =========================================================================
    // CASE 46 (V5-5): Post-rename chmod failure cleanup & replacement preservation
    // =========================================================================
    await runCase(46, 'V5-5 post-rename chmod failure cleans own record and never removes another launch replacement', async ({ caseDir }) => {
      const tpl = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'tpl'), waitReady: true });
      await tpl.stop();

      // 46a. Inject chmodSync failure on the final post-rename chmod call!
      const dirA = path.join(caseDir, 'chmod-fail');
      fs.mkdirSync(dirA, { recursive: true, mode: 0o700 });
      const recFileA = path.join(dirA, 'doorbell-trial-claude.launch.json');
      const sockA = path.join(dirA, 'doorbell-trial-claude.sock');
      let spawnedPidA = null;
      let chmodCalls = 0;
      const failLauncher = new TrialLaneLauncher({
        agentId: 'doorbell-trial-claude',
        socketPath: sockA,
        bindingRecordFile: recFileA,
        trialBundle: tpl.trialBundle,
        sessionBin: process.execPath,
        sessionPrefixArgs: [FAKE_CLAUDE_HOST_SCRIPT],
        stdio: ['ignore', 'ignore', 'pipe'],
        extraEnv: { FAKE_HOST_SKIP_CHANNEL: '1' },
        beforePublishRecordHook: () => {
          spawnedPidA = failLauncher.getChild()?.pid ?? null;
        },
        recordWriteFsOps: {
          chmodSync: (p) => {
            chmodCalls++;
            assert.equal(p, recFileA, 'chmodSync override must fire on published final binding record');
            assert.equal(fs.existsSync(recFileA), true, 'Final binding record must already exist after rename');
            // Post-rename final chmod fails AFTER renameSync already published recFileA!
            throw new Error('INJECTED_POST_RENAME_CHMOD_FAILURE');
          },
        },
      });
      await assert.rejects(() => failLauncher.start(), /INJECTED_POST_RENAME_CHMOD_FAILURE/);
      assert.equal(chmodCalls, 1, 'Precondition: failure must have happened on post-rename chmod');
      assert.ok(spawnedPidA && spawnedPidA > 0);
      let aliveA = true;
      try { process.kill(spawnedPidA, 0); } catch (e) { if (e && e.code === 'ESRCH') aliveA = false; }
      assert.equal(aliveA, false, 'Spawned child must be stopped & reaped');
      assert.equal(fs.existsSync(recFileA), false, 'Own published binding record must be cleaned after post-rename chmod failure');
      assert.deepEqual(
        fs.readdirSync(dirA).filter((n) => n.includes('.tmp.')),
        [],
        'Zero temp files may remain',
      );

      // 46b. Replacement preservation: another launch atomically replaces bindingRecordFile -> old launcher cleanup preserves replacement!
      const dirB = path.join(caseDir, 'replace-preserve');
      fs.mkdirSync(dirB, { recursive: true, mode: 0o700 });
      const recFileB = path.join(dirB, 'doorbell-trial-claude.launch.json');
      const sockB = path.join(dirB, 'doorbell-trial-claude.sock');
      const launcher1 = new TrialLaneLauncher({
        agentId: 'doorbell-trial-claude',
        socketPath: sockB,
        bindingRecordFile: recFileB,
        trialBundle: tpl.trialBundle,
        sessionBin: process.execPath,
        sessionPrefixArgs: [FAKE_CLAUDE_HOST_SCRIPT],
        stdio: ['ignore', 'ignore', 'pipe'],
        extraEnv: { FAKE_HOST_SKIP_CHANNEL: '1' },
        waitForChannelEndpointMs: 0,
      });
      const rec1 = await launcher1.start();
      try {
        const replacementLaunchId = crypto.randomUUID();
        const replacementInode = writeLaunchBindingRecordAtomic(recFileB, {
          ...rec1,
          launchId: replacementLaunchId,
        });
        await launcher1.stop();
        assert.equal(fs.existsSync(recFileB), true, 'Old launcher stop() MUST NOT delete replacement binding record');
        const currentStat = fs.lstatSync(recFileB);
        assert.equal(currentStat.ino, replacementInode.ino, 'Replacement inode must remain untouched');
        const currentRec = readLaunchBindingRecord(recFileB);
        assert.equal(currentRec.ok, true);
        assert.equal(currentRec.record.launchId, replacementLaunchId);
      } finally {
        await launcher1.stop();
      }
    });

    // =========================================================================
    // CASE 47 (V6-1): Completion-proof lookup separates proven reply, negative, and indeterminate
    // =========================================================================
    await runCase(47, 'V6-1 failed/malformed/truncated completion-proof lookup does not ring or mark complete and retries boundedly', async ({ caseDir, caseLogs, logger }) => {
      // 47a. HTTP-200 MCP `result.isError: true` injected on prior-reply lookup (2 times) with valid reply present:
      //      0 rings, retry scheduled, then on 3rd attempt succeeds and durably suppresses as replied!
      const chA = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch-a') });
      const now = Date.now();
      mock.addMessage(
        {
          id: 'msg-v61-iserror',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          timestamp: new Date(now - 60_000).toISOString(),
          readAt: new Date(now - 50_000).toISOString(),
        },
        { pushWs: false },
      );
      mock.addMessage(
        {
          id: 'reply-v61-iserror-valid',
          from: 'doorbell-trial-claude',
          authoredBy: 'doorbell-trial-claude',
          to: 'grok',
          messageType: 'response',
          attributionSource: 'credential',
          timestamp: new Date(now - 30_000).toISOString(),
          content: 'Valid credential reply citing msg-v61-iserror',
        },
        { pushWs: false },
      );

      let isErrorRemaining = 2;
      mock.customMcpToolHandler = ({ toolName, args, rpc }) => {
        if (toolName === 'get_ai_messages' && args.from === 'doorbell-trial-claude' && isErrorRemaining > 0) {
          isErrorRemaining--;
          return {
            statusCode: 200,
            body: {
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                isError: true,
                content: [{ type: 'text', text: JSON.stringify({ error: 'transient_mcp_tool_error' }) }],
              },
            },
          };
        }
        return null;
      };

      const cfgA = makeConfig(caseDir, [makeTrialChannelLane(chA)], {
        dedupeFile: path.join(caseDir, 'a-dedupe.json'),
        maxMetadataFetchRetries: 3,
        metadataRetryBaseMs: 40,
        metadataRetryMaxMs: 200,
      });
      const svcA = new DirectDoorbellService(cfgA, logger);
      svcA.start();
      try {
        assert.ok(
          await waitFor(
            () => svcA.getDedupeRecord('doorbell-trial-claude', 'msg-v61-iserror')?.status === 'replied',
            5000,
          ),
          'MCP isError must retry and suppress once reply lookup recovers (never ring)',
        );
        assert.equal(chA.getChannelNotifications().length, 0, 'Must emit ZERO rings during/after MCP isError');
        const failLogsA = caseLogs.filter(
          (e) =>
            e.event === 'ring_metadata_fetch_failed' &&
            e.messageId === 'msg-v61-iserror' &&
            e.stage === 'prior_reply_lookup',
        );
        assert.equal(failLogsA.length, 2, 'Must log both MCP isError retries');
        assert.match(String(failLogsA[0].error), /mcp_tool_error/);
      } finally {
        mock.customMcpToolHandler = null;
        await svcA.stop();
        await chA.stop();
      }

      // 47b. Malformed reply list (`{ messages: "bad" }`) -> 0 rings, 0 completion persisted, bounded give-up!
      // 47c. Candidate detail error (`result.isError: true` on `get_message_detail` for reply candidate) -> 0 rings, 0 completion persisted, bounded give-up!
      for (const mode of ['malformed_list', 'candidate_detail_error']) {
        const subDir = path.join(caseDir, mode);
        fs.mkdirSync(subDir, { recursive: true, mode: 0o700 });
        const ch = await createIsolatedTrialChannel({ dir: path.join(subDir, 'ch') });
        mock.messages.clear();
        const taskId = `msg-v61-${mode}`;
        const replyId = `reply-v61-${mode}`;
        mock.addMessage(
          {
            id: taskId,
            from: 'grok',
            authoredBy: 'grok',
            to: 'doorbell-trial-claude',
            messageType: 'task',
            attributionSource: 'credential',
            timestamp: new Date(Date.now() - 40_000).toISOString(),
            readAt: new Date(Date.now() - 30_000).toISOString(),
          },
          { pushWs: false },
        );
        mock.addMessage(
          {
            id: replyId,
            from: 'doorbell-trial-claude',
            authoredBy: 'doorbell-trial-claude',
            to: 'grok',
            messageType: 'response',
            attributionSource: 'credential',
            timestamp: new Date(Date.now() - 10_000).toISOString(),
            content: `Reply citing ${taskId}`,
          },
          { pushWs: false },
        );

        mock.customMcpToolHandler = ({ toolName, args, rpc }) => {
          if (mode === 'malformed_list' && toolName === 'get_ai_messages' && args.from === 'doorbell-trial-claude') {
            return {
              statusCode: 200,
              body: {
                jsonrpc: '2.0',
                id: rpc.id,
                result: { content: [{ type: 'text', text: JSON.stringify({ messages: 'not-an-array' }) }] },
              },
            };
          }
          if (mode === 'candidate_detail_error' && toolName === 'get_message_detail' && args.messageId === replyId) {
            return {
              statusCode: 200,
              body: {
                jsonrpc: '2.0',
                id: rpc.id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: JSON.stringify({ error: 'candidate_detail_unavailable' }) }],
                },
              },
            };
          }
          return null;
        };

        const cfg = makeConfig(subDir, [makeTrialChannelLane(ch)], {
          dedupeFile: path.join(subDir, 'dedupe.json'),
          maxMetadataFetchRetries: 1,
          metadataRetryBaseMs: 30,
          metadataRetryMaxMs: 100,
        });
        const svc = new DirectDoorbellService(cfg, logger);
        svc.start();
        try {
          assert.ok(
            await waitFor(
              () =>
                caseLogs.some(
                  (e) =>
                    e.event === 'ring_metadata_fetch_gave_up' &&
                    e.messageId === taskId &&
                    e.stage === 'prior_reply_lookup',
                ),
              4000,
            ),
            `${mode}: must log bounded give-up without ringing`,
          );
          assert.equal(ch.getChannelNotifications().length, 0, `${mode}: ZERO rings may be dispatched`);
          assert.equal(svc.getDedupeRecord('doorbell-trial-claude', taskId), undefined, `${mode}: must NOT persist completion`);
        } finally {
          mock.customMcpToolHandler = null;
          await svc.stop();
          await ch.stop();
        }
      }

      // 47d. `truncated: true` reply search (`maxReplySearchPages: 1` with 22 newer unrelated replies displacing the valid reply):
      //      MUST NOT be treated as `not_replied` -> 0 rings, 0 completion persisted, bounded give-up!
      const truncDir = path.join(caseDir, 'truncated');
      fs.mkdirSync(truncDir, { recursive: true, mode: 0o700 });
      const chT = await createIsolatedTrialChannel({ dir: path.join(truncDir, 'ch') });
      mock.messages.clear();
      const tBase = Date.now() - 120_000;
      mock.addMessage(
        {
          id: 'msg-v61-truncated',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          timestamp: new Date(tBase).toISOString(),
          readAt: new Date(tBase + 1000).toISOString(),
        },
        { pushWs: false },
      );
      mock.addMessage(
        {
          id: 'reply-v61-buried-page2',
          from: 'doorbell-trial-claude',
          authoredBy: 'doorbell-trial-claude',
          to: 'grok',
          messageType: 'response',
          attributionSource: 'credential',
          timestamp: new Date(tBase + 5_000).toISOString(),
          content: 'Buried valid reply citing msg-v61-truncated',
        },
        { pushWs: false },
      );
      for (let i = 0; i < 22; i++) {
        mock.addMessage(
          {
            id: `reply-v61-noise-${i}`,
            from: 'doorbell-trial-claude',
            authoredBy: 'doorbell-trial-claude',
            to: 'grok',
            messageType: 'response',
            attributionSource: 'credential',
            timestamp: new Date(tBase + 10_000 + i * 1000).toISOString(),
            content: `Unrelated reply ${i}`,
          },
          { pushWs: false },
        );
      }
      const cfgT = makeConfig(truncDir, [makeTrialChannelLane(chT)], {
        dedupeFile: path.join(truncDir, 'dedupe.json'),
        maxReplySearchPages: 1,
        maxMetadataFetchRetries: 1,
        metadataRetryBaseMs: 30,
        metadataRetryMaxMs: 100,
      });
      const svcT = new DirectDoorbellService(cfgT, logger);
      svcT.start();
      try {
        assert.ok(
          await waitFor(
            () =>
              caseLogs.some(
                (e) =>
                  e.event === 'ring_metadata_fetch_gave_up' &&
                  e.messageId === 'msg-v61-truncated' &&
                  String(e.error).includes('reply_search_truncated'),
              ),
            4000,
          ),
          'truncated:true reply search must NOT be treated as not_replied and must give up cleanly without ringing',
        );
        assert.equal(chT.getChannelNotifications().length, 0, 'Truncated reply search must dispatch ZERO rings');
        assert.equal(svcT.getDedupeRecord('doorbell-trial-claude', 'msg-v61-truncated'), undefined);
      } finally {
        await svcT.stop();
        await chT.stop();
      }
    });

    // =========================================================================
    // CASE 48 (V6-2): Successful metadata fetch preserves prior-reply retry budget & exponential backoff
    // =========================================================================
    await runCase(48, 'V6-2 persistent prior-reply 503 respects exact maxMetadataFetchRetries with exponential delays and give-up', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      mock.addMessage(
        {
          id: 'msg-v62-budget',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          timestamp: new Date(Date.now() - 30_000).toISOString(),
          readAt: new Date(Date.now() - 20_000).toISOString(),
        },
        { pushWs: false },
      );

      let priorReplyCalls = 0;
      let metadataCalls = 0;
      mock.customMcpToolHandler = ({ toolName, args }) => {
        if (toolName === 'get_message_detail' && args.messageId === 'msg-v62-budget') {
          metadataCalls++;
          return null; // task metadata ALWAYS succeeds!
        }
        if (toolName === 'get_ai_messages' && args.from === 'doorbell-trial-claude') {
          priorReplyCalls++;
          return {
            statusCode: 503,
            body: { error: 'persistent_prior_reply_503' },
          };
        }
        return null;
      };

      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)], {
        maxMetadataFetchRetries: 2,
        metadataRetryBaseMs: 50,
        metadataRetryMaxMs: 500,
      });
      const svc = new DirectDoorbellService(cfg, logger);
      svc.start();
      try {
        assert.ok(
          await waitFor(
            () =>
              caseLogs.some(
                (e) =>
                  e.event === 'ring_metadata_fetch_gave_up' &&
                  e.messageId === 'msg-v62-budget',
              ),
            5000,
          ),
          'Persistent prior-reply 503 must exhaust maxMetadataFetchRetries=2 and log give-up',
        );
        // Wait an extra 250ms to verify NO further retries fire after give-up!
        await sleep(250);

        const failLogs = caseLogs.filter(
          (e) => e.event === 'ring_metadata_fetch_failed' && e.messageId === 'msg-v62-budget',
        );
        const giveUpLogs = caseLogs.filter(
          (e) => e.event === 'ring_metadata_fetch_gave_up' && e.messageId === 'msg-v62-budget',
        );
        assert.equal(metadataCalls, 3, 'Task metadata succeeds on initial + 2 retries (3 total)');
        assert.equal(priorReplyCalls, 3, 'Prior-reply lookup runs exactly 3 times (initial + 2 retries)');
        assert.deepEqual(
          failLogs.map((e) => e.attempt),
          [1, 2, 3],
          'Attempts must increment [1, 2, 3] without resetting after metadata fetch',
        );
        assert.deepEqual(
          failLogs.map((e) => e.delayMs),
          [50, 100, 0],
          'Backoff delays must increase exponentially (50ms -> 100ms -> exhausted 0)',
        );
        assert.equal(failLogs.every((e) => e.stage === 'prior_reply_lookup'), true);
        assert.equal(giveUpLogs.length, 1);
        assert.equal(giveUpLogs[0].attempt, 3);
        assert.equal(giveUpLogs[0].reason, 'max_metadata_retries_exceeded');
        assert.equal(ch.getChannelNotifications().length, 0, 'ZERO rings dispatched on exhaustion');
        assert.equal(svc.getDedupeRecord('doorbell-trial-claude', 'msg-v62-budget'), undefined);
      } finally {
        mock.customMcpToolHandler = null;
        await svc.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 49 (V6-3): Alive paused publishers NEVER lose lock ownership (service + socket) + I/O failure cleanup
    // =========================================================================
    await runCase(49, 'V6-3 alive paused publishers never lose service or socket lock ownership and I/O failures leave zero artifacts', async ({ caseDir }) => {
      const holdEmptyScript = path.join(caseDir, 'hold-empty-lock.mjs');
      fs.writeFileSync(
        holdEmptyScript,
        `
        import fs from 'node:fs';
        const lockPath = process.argv[2];
        const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
        process.stdout.write('READY\\n');
        setInterval(() => { void fd; }, 10000);
        `,
        'utf8',
      );
      const holdFlockScript = path.join(caseDir, 'hold-flock.mjs');
      fs.writeFileSync(
        holdFlockScript,
        `
        import { acquireKernelFlock } from ${JSON.stringify(path.join(ROOT_DIR, 'dist/os-lock.js'))};
        const guardPath = process.argv[2];
        const h = acquireKernelFlock(guardPath, { nonBlocking: true });
        if (!h) { process.exit(2); }
        process.stdout.write('LOCKED\\n');
        setInterval(() => { void h; }, 10000);
        `,
        'utf8',
      );

      async function spawnAndWaitToken(script, arg, token) {
        const child = spawn(process.execPath, [script, arg], { stdio: ['ignore', 'pipe', 'pipe'] });
        await new Promise((resolve, reject) => {
          let out = '';
          child.stdout.on('data', (c) => {
            out += c.toString('utf8');
            if (out.includes(token)) resolve();
          });
          child.once('error', reject);
          child.once('exit', (code) => reject(new Error(`child exited early (${code})`)));
        });
        return child;
      }

      // 49a. ServiceInstanceLock: external live child holds empty lock open paused 400ms+ -> NEVER stolen!
      const dedupeA = path.join(caseDir, 'svc-paused-ext.json');
      const lockA = `${dedupeA}.lock`;
      const holderA = await spawnAndWaitToken(holdEmptyScript, lockA, 'READY');
      try {
        const origInode = fs.lstatSync(lockA).ino;
        const comp1 = new ServiceInstanceLock(dedupeA);
        assert.throws(() => comp1.acquire(), /already running/i);
        await sleep(350); // pause well beyond any short grace!
        const comp2 = new ServiceInstanceLock(dedupeA);
        assert.throws(() => comp2.acquire(), /already running/i);
        assert.equal(fs.lstatSync(lockA).ino, origInode, 'Live paused external service lock inode must NOT be replaced');
      } finally {
        holderA.kill('SIGKILL');
        await new Promise((r) => holderA.once('exit', r));
        try { fs.unlinkSync(lockA); } catch {}
      }

      // 49b. ServiceInstanceLock: compliant live child holds kernel flock paused BEFORE writing metadata -> NEVER stolen!
      const dedupeB = path.join(caseDir, 'svc-paused-flock.json');
      const guardB = `${dedupeB}.lock.flock`;
      const holderB = await spawnAndWaitToken(holdFlockScript, guardB, 'LOCKED');
      try {
        const comp = new ServiceInstanceLock(dedupeB);
        assert.throws(() => comp.acquire(), /already running/i);
        await sleep(350);
        assert.throws(() => comp.acquire(), /already running/i);
        assert.equal(fs.existsSync(`${dedupeB}.lock`), false, 'Competitor must NOT publish metadata while holder holds kernel flock');
      } finally {
        holderB.kill('SIGKILL');
        await new Promise((r) => holderB.once('exit', r));
      }
      // Immediately after SIGKILL -> kernel releases flock and next acquire succeeds!
      const afterKillB = new ServiceInstanceLock(dedupeB);
      afterKillB.acquire();
      afterKillB.release();

      // 49c. Socket publish lock: external live child holds empty socket lock open paused 400ms+ -> NEVER stolen!
      const sockLockC = path.join(caseDir, '.paused-ext.sock.lock');
      const holderC = await spawnAndWaitToken(holdEmptyScript, sockLockC, 'READY');
      try {
        const origInodeC = fs.lstatSync(sockLockC).ino;
        await assert.rejects(
          () => withExclusiveSocketPublishLock(sockLockC, async () => 'stolen', { timeoutMs: 350 }),
          /Timed out acquiring exclusive socket publish lock/i,
        );
        assert.equal(fs.lstatSync(sockLockC).ino, origInodeC, 'Live paused external socket lock must NOT be stolen');
      } finally {
        holderC.kill('SIGKILL');
        await new Promise((r) => holderC.once('exit', r));
        try { fs.unlinkSync(sockLockC); } catch {}
      }

      // 49d. Socket publish lock: compliant live child holds kernel flock paused BEFORE writing metadata -> NEVER stolen!
      const sockLockD = path.join(caseDir, '.paused-flock.sock.lock');
      const holderD = await spawnAndWaitToken(holdFlockScript, `${sockLockD}.flock`, 'LOCKED');
      try {
        await assert.rejects(
          () => withExclusiveSocketPublishLock(sockLockD, async () => 'stolen', { timeoutMs: 350 }),
          /Timed out acquiring exclusive socket publish lock/i,
        );
        assert.equal(fs.existsSync(sockLockD), false, 'Competitor must NOT publish socket metadata while holder holds kernel flock');
      } finally {
        holderD.kill('SIGKILL');
        await new Promise((r) => holderD.once('exit', r));
      }
      // Immediately after SIGKILL -> next socket publish lock succeeds!
      const okAfterKillD = await withExclusiveSocketPublishLock(sockLockD, async () => 'recovered', { timeoutMs: 500 });
      assert.equal(okAfterKillD, 'recovered');

      // 49e. Write & fsync I/O failure cleanup on BOTH ServiceInstanceLock and withExclusiveSocketPublishLock!
      for (const [label, op] of [
        ['svc-write', () => new ServiceInstanceLock(path.join(caseDir, 'io-svc-w', 'd.json'), { fsOps: { writeFileSync: () => { throw new Error('INJ_W'); } } }).acquire()],
        ['svc-fsync', () => new ServiceInstanceLock(path.join(caseDir, 'io-svc-f', 'd.json'), { fsOps: { fsyncSync: () => { throw new Error('INJ_F'); } } }).acquire()],
      ]) {
        const d = path.join(caseDir, label === 'svc-write' ? 'io-svc-w' : 'io-svc-f');
        fs.mkdirSync(d, { recursive: true, mode: 0o700 });
        assert.throws(op, /INJ_/);
        assert.deepEqual(fs.readdirSync(d), [], `${label}: must leave zero files on I/O failure`);
      }
      for (const [label, fsOps] of [
        ['sock-write', { writeFileSync: () => { throw new Error('INJ_SW'); } }],
        ['sock-fsync', { fsyncSync: () => { throw new Error('INJ_SF'); } }],
      ]) {
        const d = path.join(caseDir, label);
        fs.mkdirSync(d, { recursive: true, mode: 0o700 });
        await assert.rejects(
          () => withExclusiveSocketPublishLock(path.join(d, '.s.lock'), async () => 'nope', { fsOps }),
          /INJ_S/,
        );
        assert.deepEqual(fs.readdirSync(d), [], `${label}: must leave zero files on I/O failure`);
      }
    });

    // =========================================================================
    // CASE 50 (V6-4): Independent-process concurrent stale recovery (both locks) + replacement-during-cleanup
    // =========================================================================
    await runCase(50, 'V6-4 independent-process concurrent stale recovery and replacement-during-binding-cleanup are serialized', async ({ caseDir }) => {
      // 50a. Independent-process concurrent stale-recovery for ServiceInstanceLock (4 processes race on dead-PID lock!)
      const dirSvc = path.join(caseDir, 'race-svc');
      fs.mkdirSync(dirSvc, { recursive: true, mode: 0o700 });
      const dedupeRace = path.join(dirSvc, 'dedupe.json');
      const staleSvcLock = `${dedupeRace}.lock`;
      fs.writeFileSync(
        staleSvcLock,
        JSON.stringify({ pid: 999999999, startTimeTicks: '1', createdAt: new Date().toISOString() }) + '\n',
        { mode: 0o600 },
      );

      const svcWorker = path.join(dirSvc, 'worker.mjs');
      fs.writeFileSync(
        svcWorker,
        `
        import fs from 'node:fs';
        import { ServiceInstanceLock } from ${JSON.stringify(path.join(ROOT_DIR, 'dist/dedupe.js'))};
        const dedupeFile = process.argv[2];
        const outFile = process.argv[3];
        const lock = new ServiceInstanceLock(dedupeFile);
        try {
          lock.acquire();
          const lockPath = lock.getLockPath();
          const startIno = fs.lstatSync(lockPath).ino;
          await new Promise((r) => setTimeout(r, 250));
          const endIno = fs.lstatSync(lockPath).ino;
          const ownerPid = JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid;
          lock.release();
          fs.writeFileSync(outFile, JSON.stringify({ status: 'won', pid: process.pid, intact: startIno === endIno && ownerPid === process.pid }));
        } catch (err) {
          fs.writeFileSync(outFile, JSON.stringify({ status: 'refused', pid: process.pid, error: String(err.message || err) }));
        }
        `,
        'utf8',
      );

      const svcWorkers = Array.from({ length: 4 }, (_, i) => {
        const outFile = path.join(dirSvc, `res-${i}.json`);
        const p = spawn(process.execPath, [svcWorker, dedupeRace, outFile], { stdio: 'ignore' });
        return { p, outFile };
      });
      await Promise.all(svcWorkers.map((w) => new Promise((r) => w.p.once('exit', r))));
      const svcResults = svcWorkers.map((w) => JSON.parse(fs.readFileSync(w.outFile, 'utf8')));
      const svcWinners = svcResults.filter((r) => r.status === 'won');
      const svcRefused = svcResults.filter((r) => r.status === 'refused');
      assert.equal(svcWinners.length, 1, `Exactly 1 independent process may win concurrent stale ServiceInstanceLock recovery (got ${JSON.stringify(svcResults)})`);
      assert.equal(svcRefused.length, 3);
      assert.equal(svcWinners[0].intact, true, 'Winning lock inode and PID must remain intact across full hold');

      // 50b. Independent-process concurrent stale-recovery for withExclusiveSocketPublishLock (4 processes race on dead-PID lock!)
      const dirSock = path.join(caseDir, 'race-sock');
      fs.mkdirSync(dirSock, { recursive: true, mode: 0o700 });
      const staleSockLock = path.join(dirSock, '.race.sock.lock');
      fs.writeFileSync(
        staleSockLock,
        JSON.stringify({ pid: 999999999, startTimeTicks: '1', createdAt: Date.now() }) + '\n',
        { mode: 0o600 },
      );

      const sockWorker = path.join(dirSock, 'worker.mjs');
      fs.writeFileSync(
        sockWorker,
        `
        import fs from 'node:fs';
        import { withExclusiveSocketPublishLock } from ${JSON.stringify(CHANNEL_SERVER_DIST)};
        const lockPath = process.argv[2];
        const outFile = process.argv[3];
        const res = await withExclusiveSocketPublishLock(lockPath, async () => {
          const enter = Date.now();
          const startIno = fs.lstatSync(lockPath).ino;
          await new Promise((r) => setTimeout(r, 80));
          const endIno = fs.lstatSync(lockPath).ino;
          const ownerPid = JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid;
          const exit = Date.now();
          return { pid: process.pid, enter, exit, intact: startIno === endIno && ownerPid === process.pid };
        }, { timeoutMs: 5000 });
        fs.writeFileSync(outFile, JSON.stringify(res));
        `,
        'utf8',
      );
      const sockWorkers = Array.from({ length: 4 }, (_, i) => {
        const outFile = path.join(dirSock, `res-${i}.json`);
        const p = spawn(process.execPath, [sockWorker, staleSockLock, outFile], { stdio: 'ignore' });
        return { p, outFile };
      });
      await Promise.all(sockWorkers.map((w) => new Promise((r) => w.p.once('exit', r))));
      const sockResults = sockWorkers
        .map((w) => JSON.parse(fs.readFileSync(w.outFile, 'utf8')))
        .sort((a, b) => a.enter - b.enter);
      assert.equal(sockResults.length, 4);
      for (let i = 0; i < sockResults.length; i++) {
        assert.equal(sockResults[i].intact, true, `Socket lock worker ${i} must keep its own inode & PID intact`);
        if (i > 0) {
          assert.ok(
            sockResults[i].enter >= sockResults[i - 1].exit - 1,
            `Critical sections must NOT overlap (${JSON.stringify(sockResults)})`,
          );
        }
      }

      // 50c. Replacement-during-cleanup for LaunchBindingRecord (independent replacement process launched
      //      BETWEEN old-launch's final identity check and unlinkSync!)
      const dirBind = path.join(caseDir, 'race-binding');
      fs.mkdirSync(dirBind, { recursive: true, mode: 0o700 });
      const tpl = await createIsolatedTrialChannel({ dir: path.join(dirBind, 'tpl'), waitReady: true });
      await tpl.stop();

      const recFile = path.join(dirBind, 'doorbell-trial-claude.launch.json');
      const rec1 = { ...tpl.record, launchId: crypto.randomUUID() };
      const rec2 = { ...tpl.record, launchId: crypto.randomUUID() };
      const rec1Inode = writeLaunchBindingRecordAtomic(recFile, rec1);

      const replacerScript = path.join(dirBind, 'replacer.mjs');
      fs.writeFileSync(
        replacerScript,
        `
        import { writeLaunchBindingRecordAtomic } from ${JSON.stringify(path.join(ROOT_DIR, 'dist/launch-binding.js'))};
        writeLaunchBindingRecordAtomic(process.argv[2], JSON.parse(process.argv[3]));
        `,
        'utf8',
      );

      let replacerChild = null;
      // Launch independent replacement process RIGHT AFTER old-launch's identity check and BEFORE its unlinkSync!
      removeOwnedBindingRecordIfMatching(recFile, rec1.launchId, rec1Inode, {
        afterCheckBeforeUnlinkHook: () => {
          replacerChild = spawn(process.execPath, [replacerScript, recFile, JSON.stringify(rec2)], {
            stdio: 'ignore',
          });
          // Give the child 120ms to reach the kernel flock barrier while we still hold the flock!
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
        },
      });
      assert.ok(replacerChild, 'Replacer child must have been spawned during cleanup window');
      const replacerCode = await new Promise((r) => replacerChild.once('exit', (code) => r(code)));
      assert.equal(replacerCode, 0, 'Replacement publication must succeed after waiting on kernel flock');

      // Replacement record MUST survive intact — NEVER deleted by old-launch cleanup!
      assert.equal(fs.existsSync(recFile), true, 'Replacement binding record MUST survive concurrent cleanup');
      const survived = readLaunchBindingRecord(recFile);
      assert.equal(survived.ok, true);
      assert.equal(survived.record.launchId, rec2.launchId, 'Surviving binding record must be rec2');

      // Also verify reverse ordering: calling old-launch cleanup AFTER rec2 is published preserves rec2!
      removeOwnedBindingRecordIfMatching(recFile, rec1.launchId, rec1Inode);
      const stillRec2 = readLaunchBindingRecord(recFile);
      assert.equal(stillRec2.ok, true);
      assert.equal(stillRec2.record.launchId, rec2.launchId);
    });

    // =========================================================================
    // CASE 51 (V7-1): Inaccessible legacy-holder metadata (PR_SET_DUMPABLE=0) & /proc scan errors fail closed
    // =========================================================================
    await runCase(51, 'V7-1 uninspectable PR_SET_DUMPABLE=0 legacy holder and /proc scan errors refuse takeover for both locks', async ({ caseDir }) => {
      const pyHolder = path.join(caseDir, 'dumpable0-holder.py');
      fs.writeFileSync(
        pyHolder,
        `
import ctypes, os, sys, time
lock_path = sys.argv[1]
fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
libc = ctypes.CDLL("libc.so.6")
PR_SET_DUMPABLE = 4
rc = libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)
if rc != 0:
    sys.stderr.write(f"prctl failed: {rc}\\n")
    sys.exit(2)
sys.stdout.write("READY\\n")
sys.stdout.flush()
while True:
    time.sleep(10)
`,
        'utf8',
      );

      async function spawnDumpable0(lockPath) {
        const child = spawn('python3', [pyHolder, lockPath], { stdio: ['ignore', 'pipe', 'pipe'] });
        await new Promise((resolve, reject) => {
          let out = '';
          let err = '';
          child.stdout.on('data', (c) => {
            out += c.toString('utf8');
            if (out.includes('READY')) resolve();
          });
          child.stderr.on('data', (c) => (err += c.toString('utf8')));
          child.once('error', reject);
          child.once('exit', (code) => reject(new Error(`python3 holder exited early (${code}): ${err}`)));
        });
        return child;
      }

      // Spawn one ordinary inspectable same-UID bystander process so scoped procRoot tests real kernel /proc entries
      // without interference from unrelated host daemons (e.g. gpg-agent / codex running PR_SET_DUMPABLE=0).
      const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
      try {
        // 51a. ServiceInstanceLock: live same-UID PR_SET_DUMPABLE=0 child holds empty lock open -> MUST refuse & preserve inode!
        const dedupeA = path.join(caseDir, 'dump0-svc.json');
        const lockA = `${dedupeA}.lock`;
        const childA = await spawnDumpable0(lockA);
        const scopedProcA = path.join(caseDir, 'scoped-proc-a');
        fs.mkdirSync(scopedProcA, { recursive: true, mode: 0o700 });
        fs.symlinkSync(`/proc/${bystander.pid}`, path.join(scopedProcA, String(bystander.pid)));
        fs.symlinkSync(`/proc/${childA.pid}`, path.join(scopedProcA, String(childA.pid)));
        try {
          const origInoA = fs.lstatSync(lockA).ino;
          // Test BOTH default real /proc AND scoped procRoot pointing strictly to real /proc/<childA.pid>!
          assert.throws(
            () => new ServiceInstanceLock(dedupeA).acquire(),
            /Refusing to reclaim incomplete service lock with indeterminate holder visibility/i,
          );
          assert.throws(
            () => new ServiceInstanceLock(dedupeA, { procRoot: scopedProcA }).acquire(),
            /Refusing to reclaim incomplete service lock with indeterminate holder visibility.*proc_fd_dir_unreadable:EACCES/i,
            'ServiceInstanceLock MUST refuse takeover when same-UID process fd dir returns real kernel EACCES',
          );
          assert.equal(fs.existsSync(lockA), true, 'Incomplete lock file must NOT be unlinked');
          assert.equal(fs.lstatSync(lockA).ino, origInoA, 'Incomplete lock inode must remain untouched');
        } finally {
          childA.kill('SIGKILL');
          await new Promise((r) => childA.once('exit', r));
        }
        // After SIGKILL & reap: scoped real-/proc scan completes cleanly with zero holders and recovers!
        const afterKillA = new ServiceInstanceLock(dedupeA, { procRoot: scopedProcA });
        afterKillA.acquire();
        afterKillA.release();

        // 51b. Socket publish lock: live same-UID PR_SET_DUMPABLE=0 child holds empty lock open -> MUST refuse & preserve inode!
        const sockLockB = path.join(caseDir, '.dump0-sock.lock');
        const childB = await spawnDumpable0(sockLockB);
        const scopedProcB = path.join(caseDir, 'scoped-proc-b');
        fs.mkdirSync(scopedProcB, { recursive: true, mode: 0o700 });
        fs.symlinkSync(`/proc/${bystander.pid}`, path.join(scopedProcB, String(bystander.pid)));
        fs.symlinkSync(`/proc/${childB.pid}`, path.join(scopedProcB, String(childB.pid)));
        try {
          const origInoB = fs.lstatSync(sockLockB).ino;
          let entered = false;
          await assert.rejects(
            () =>
              withExclusiveSocketPublishLock(
                sockLockB,
                async () => {
                  entered = true;
                },
                { timeoutMs: 500, procRoot: scopedProcB },
              ),
            /Refusing to reclaim incomplete socket publish lock with indeterminate holder visibility.*proc_fd_dir_unreadable:EACCES/i,
          );
          assert.equal(entered, false, 'Callback must NEVER run when legacy holder visibility is indeterminate');
          assert.equal(fs.existsSync(sockLockB), true);
          assert.equal(fs.lstatSync(sockLockB).ino, origInoB);
        } finally {
          childB.kill('SIGKILL');
          await new Promise((r) => childB.once('exit', r));
        }
        // After SIGKILL & reap: complete negative scan recovers cleanly!
        const recoveredB = await withExclusiveSocketPublishLock(sockLockB, async () => 'ok', {
          timeoutMs: 500,
          procRoot: scopedProcB,
        });
        assert.equal(recoveredB, 'ok');
      } finally {
        bystander.kill('SIGKILL');
        await new Promise((r) => bystander.once('exit', r));
      }

      // 51c. /proc enumeration failure (`procRoot` missing) -> BOTH locks refuse & preserve empty lock!
      const badProcRoot = path.join(caseDir, 'nonexistent-proc');
      const dedupeC = path.join(caseDir, 'badproc-svc.json');
      const lockC = `${dedupeC}.lock`;
      fs.writeFileSync(lockC, '', { mode: 0o600 });
      assert.throws(
        () => new ServiceInstanceLock(dedupeC, { procRoot: badProcRoot }).acquire(),
        /indeterminate holder visibility.*proc_readdir_failed/i,
      );
      assert.equal(fs.existsSync(lockC), true, 'Service lock must NOT be unlinked on /proc scan error');

      const sockLockD = path.join(caseDir, '.badproc-sock.lock');
      fs.writeFileSync(sockLockD, '', { mode: 0o600 });
      await assert.rejects(
        () =>
          withExclusiveSocketPublishLock(sockLockD, async () => 'nope', {
            timeoutMs: 500,
            procRoot: badProcRoot,
          }),
        /indeterminate holder visibility.*proc_readdir_failed/i,
      );
      assert.equal(fs.existsSync(sockLockD), true, 'Socket lock must NOT be unlinked on /proc scan error');
    });

    // =========================================================================
    // CASE 52 (V7-2): Object-shaped malformed detail (`{}`) & invalid/inconsistent pagination markers -> indeterminate
    // =========================================================================
    await runCase(52, 'V7-2 object-shaped malformed candidate detail and invalid/inconsistent pagination markers yield indeterminate without ringing', async ({ caseDir, caseLogs, logger }) => {
      const scenarios = [
        {
          name: 'empty_object_detail',
          expectErrRe: /malformed_candidate_detail_schema/,
          handler: ({ toolName, args, rpc }, replyId) => {
            if (toolName === 'get_message_detail' && args.messageId === replyId) {
              return {
                statusCode: 200,
                body: {
                  jsonrpc: '2.0',
                  id: rpc.id,
                  result: { content: [{ type: 'text', text: '{}' }] },
                },
              };
            }
            return null;
          },
        },
        {
          name: 'missing_fields_object_detail',
          expectErrRe: /malformed_candidate_detail_schema/,
          handler: ({ toolName, args, rpc }, replyId) => {
            if (toolName === 'get_message_detail' && args.messageId === replyId) {
              return {
                statusCode: 200,
                body: {
                  jsonrpc: '2.0',
                  id: rpc.id,
                  result: {
                    content: [
                      {
                        type: 'text',
                        text: JSON.stringify({ id: replyId, from: 'doorbell-trial-claude' }), // missing to, attributionSource, content/summary
                      },
                    ],
                  },
                },
              };
            }
            return null;
          },
        },
        {
          name: 'non_boolean_has_more',
          expectErrRe: /invalid_pagination_has_more/,
          handler: ({ toolName, args, rpc }) => {
            if (toolName === 'get_ai_messages' && args.from === 'doorbell-trial-claude') {
              return {
                statusCode: 200,
                body: {
                  jsonrpc: '2.0',
                  id: rpc.id,
                  result: {
                    content: [
                      {
                        type: 'text',
                        text: JSON.stringify({
                          messages: [],
                          hasMore: 'yes',
                          nextOffset: 20,
                          totalMessages: 21,
                        }),
                      },
                    ],
                  },
                },
              };
            }
            return null;
          },
        },
        {
          name: 'inconsistent_pagination_markers',
          expectErrRe: /inconsistent_pagination_/,
          handler: ({ toolName, args, rpc }) => {
            if (toolName === 'get_ai_messages' && args.from === 'doorbell-trial-claude') {
              return {
                statusCode: 200,
                body: {
                  jsonrpc: '2.0',
                  id: rpc.id,
                  result: {
                    content: [
                      {
                        type: 'text',
                        text: JSON.stringify({
                          messages: [],
                          hasMore: false,
                          nextOffset: null,
                          totalMessages: 21,
                        }),
                      },
                    ],
                  },
                },
              };
            }
            return null;
          },
        },
      ];

      for (const sc of scenarios) {
        const subDir = path.join(caseDir, sc.name);
        fs.mkdirSync(subDir, { recursive: true, mode: 0o700 });
        const ch = await createIsolatedTrialChannel({ dir: path.join(subDir, 'ch') });
        mock.messages.clear();
        const taskId = `msg-v72-${sc.name}`;
        const replyId = `reply-v72-${sc.name}`;
        mock.addMessage(
          {
            id: taskId,
            from: 'grok',
            authoredBy: 'grok',
            to: 'doorbell-trial-claude',
            messageType: 'task',
            attributionSource: 'credential',
            timestamp: new Date(Date.now() - 40_000).toISOString(),
            readAt: new Date(Date.now() - 30_000).toISOString(),
          },
          { pushWs: false },
        );
        mock.addMessage(
          {
            id: replyId,
            from: 'doorbell-trial-claude',
            authoredBy: 'doorbell-trial-claude',
            to: 'grok',
            messageType: 'response',
            attributionSource: 'credential',
            timestamp: new Date(Date.now() - 10_000).toISOString(),
            content: `Reply citing ${taskId}`,
          },
          { pushWs: false },
        );

        mock.customMcpToolHandler = (req) => sc.handler(req, replyId);
        const cfg = makeConfig(subDir, [makeTrialChannelLane(ch)], {
          dedupeFile: path.join(subDir, 'dedupe.json'),
          maxMetadataFetchRetries: 1,
          metadataRetryBaseMs: 30,
          metadataRetryMaxMs: 100,
        });
        const svc = new DirectDoorbellService(cfg, logger);
        svc.start();
        try {
          assert.ok(
            await waitFor(
              () =>
                caseLogs.some(
                  (e) =>
                    e.event === 'ring_metadata_fetch_gave_up' &&
                    e.messageId === taskId &&
                    sc.expectErrRe.test(String(e.error)),
                ),
              4000,
            ),
            `${sc.name}: must treat malformed response as indeterminate and log bounded give-up`,
          );
          assert.equal(ch.getChannelNotifications().length, 0, `${sc.name}: ZERO rings allowed`);
          assert.equal(svc.getDedupeRecord('doorbell-trial-claude', taskId), undefined, `${sc.name}: must NOT persist completion`);
        } finally {
          mock.customMcpToolHandler = null;
          await svc.stop();
          await ch.stop();
        }
      }
    });

    // =========================================================================
    // CASE 53 (V7-3): Malformed tool JSON on metadata & reconciliation retries & recovers (never treated as missing/empty)
    // =========================================================================
    await runCase(53, 'V7-3 malformed tool JSON on task metadata and catch-up reconciliation triggers bounded retry and recovers', async ({ caseDir, caseLogs, logger }) => {
      // 53a. Task metadata returns HTTP 200 JSON-RPC with malformed tool text `{` twice, then succeeds -> recovers ring!
      const dirA = path.join(caseDir, 'meta-json');
      fs.mkdirSync(dirA, { recursive: true, mode: 0o700 });
      const chA = await createIsolatedTrialChannel({ dir: path.join(dirA, 'ch') });
      let badMetaLeft = 2;
      mock.customMcpToolHandler = ({ toolName, args, rpc }) => {
        if (toolName === 'get_message_detail' && args.messageId === 'msg-v73-meta-json' && badMetaLeft > 0) {
          badMetaLeft--;
          return {
            statusCode: 200,
            body: {
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: '{' }] },
            },
          };
        }
        return null;
      };
      const cfgA = makeConfig(dirA, [makeTrialChannelLane(chA)], {
        dedupeFile: path.join(dirA, 'dedupe.json'),
        maxMetadataFetchRetries: 3,
        metadataRetryBaseMs: 35,
        metadataRetryMaxMs: 120,
      });
      const svcA = new DirectDoorbellService(cfgA, logger);
      svcA.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(svcA, 'doorbell-trial-claude')));
        mock.addMessage({
          id: 'msg-v73-meta-json',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(
            () => svcA.getDedupeRecord('doorbell-trial-claude', 'msg-v73-meta-json')?.status === 'awaiting_reply',
            5000,
          ),
          'Malformed tool JSON on task metadata MUST retry and recover (never drop as message_detail_not_found)',
        );
        assert.equal(chA.getChannelNotifications().length, 1);
        assert.equal(
          caseLogs.some((e) => e.event === 'ring_rejected' && e.reason === 'message_detail_not_found'),
          false,
          'Malformed tool JSON MUST NOT be misclassified as message_detail_not_found',
        );
        assert.equal(
          caseLogs.filter((e) => e.event === 'ring_metadata_fetch_failed' && e.messageId === 'msg-v73-meta-json').length,
          2,
        );
      } finally {
        mock.customMcpToolHandler = null;
        await svcA.stop();
        await chA.stop();
      }

      // 53b. Catch-up reconciliation returns HTTP 200 JSON-RPC with malformed tool text `{` once, then recovers -> retries & rings!
      const dirB = path.join(caseDir, 'reconcile-json');
      fs.mkdirSync(dirB, { recursive: true, mode: 0o700 });
      const chB = await createIsolatedTrialChannel({ dir: path.join(dirB, 'ch') });
      mock.messages.clear();
      mock.addMessage(
        {
          id: 'msg-v73-reconcile-json',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        },
        { pushWs: false },
      );
      let badReconcileLeft = 1;
      mock.customMcpToolHandler = ({ toolName, args, rpc }) => {
        if (toolName === 'get_ai_messages' && !args.from && badReconcileLeft > 0) {
          badReconcileLeft--;
          return {
            statusCode: 200,
            body: {
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: '{' }] },
            },
          };
        }
        return null;
      };
      const cfgB = makeConfig(dirB, [makeTrialChannelLane(chB)], {
        dedupeFile: path.join(dirB, 'dedupe.json'),
        maxReconcileRetries: 3,
        reconcileRetryBaseMs: 35,
        reconcileRetryMaxMs: 120,
      });
      const svcB = new DirectDoorbellService(cfgB, logger);
      svcB.start();
      try {
        assert.ok(
          await waitFor(
            () => svcB.getDedupeRecord('doorbell-trial-claude', 'msg-v73-reconcile-json')?.status === 'awaiting_reply',
            5000,
          ),
          'Malformed tool JSON during catch-up reconcile MUST trigger bounded retry and recover message',
        );
        assert.equal(chB.getChannelNotifications().length, 1);
        assert.ok(caseLogs.some((e) => e.event === 'connect_reconcile_failed'));
        assert.ok(caseLogs.some((e) => e.event === 'connect_reconcile_retry_scheduled'));
      } finally {
        mock.customMcpToolHandler = null;
        await svcB.stop();
        await chB.stop();
      }
    });

    // =========================================================================
    // CASE 54 (V7-4): Kernel-flock failure or timeout after temp prep cleans binding temp record cleanly
    // =========================================================================
    await runCase(54, 'V7-4 missing flock helper and contended-lock timeout clean binding temp record and reap child', async ({ caseDir }) => {
      const tpl = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'tpl'), waitReady: true });
      await tpl.stop();

      // 54a. Missing/failing flock helper after temp record preparation -> rejects, child reaped, ZERO .tmp.* left!
      const dirA = path.join(caseDir, 'missing-flock');
      fs.mkdirSync(dirA, { recursive: true, mode: 0o700 });
      const recFileA = path.join(dirA, 'doorbell-trial-claude.launch.json');
      const sockA = path.join(dirA, 'doorbell-trial-claude.sock');
      let spawnedPidA = null;
      const launcherA = new TrialLaneLauncher({
        agentId: 'doorbell-trial-claude',
        socketPath: sockA,
        bindingRecordFile: recFileA,
        trialBundle: tpl.trialBundle,
        sessionBin: process.execPath,
        sessionPrefixArgs: [FAKE_CLAUDE_HOST_SCRIPT],
        stdio: ['ignore', 'ignore', 'pipe'],
        extraEnv: { FAKE_HOST_SKIP_CHANNEL: '1' },
        beforePublishRecordHook: () => {
          spawnedPidA = launcherA.getChild()?.pid ?? null;
        },
        recordWriteFsOps: {
          flockOpts: { flockBin: path.join(dirA, 'nonexistent-flock-bin') },
        },
      });
      await assert.rejects(() => launcherA.start(), /Failed to invoke/i);
      assert.ok(spawnedPidA && spawnedPidA > 0);
      let aliveA = true;
      try { process.kill(spawnedPidA, 0); } catch (e) { if (e && e.code === 'ESRCH') aliveA = false; }
      assert.equal(aliveA, false, 'Spawned child must be stopped & reaped on missing flock helper');
      assert.equal(fs.existsSync(recFileA), false, 'No final binding record may exist');
      assert.deepEqual(
        fs.readdirSync(dirA).filter((n) => n.includes('.tmp.')),
        [],
        'ZERO secret-bearing .tmp.* binding records may remain on missing flock helper',
      );

      // 54b. Contended kernel-flock timeout after temp record preparation -> rejects, child reaped, ZERO .tmp.* left, guard kept!
      const dirB = path.join(caseDir, 'contended-flock');
      fs.mkdirSync(dirB, { recursive: true, mode: 0o700 });
      const recFileB = path.join(dirB, 'doorbell-trial-claude.launch.json');
      const guardFileB = `${recFileB}.flock`;
      const sockB = path.join(dirB, 'doorbell-trial-claude.sock');
      const holdScript = path.join(dirB, 'hold-guard.mjs');
      fs.writeFileSync(
        holdScript,
        `
        import { acquireKernelFlock } from ${JSON.stringify(path.join(ROOT_DIR, 'dist/os-lock.js'))};
        const h = acquireKernelFlock(process.argv[2], { nonBlocking: true });
        if (!h) process.exit(2);
        process.stdout.write('LOCKED\\n');
        setInterval(() => { void h; }, 10000);
        `,
        'utf8',
      );
      const holderB = spawn(process.execPath, [holdScript, guardFileB], { stdio: ['ignore', 'pipe', 'ignore'] });
      try {
        await new Promise((resolve, reject) => {
          holderB.stdout.on('data', (c) => {
            if (c.toString('utf8').includes('LOCKED')) resolve();
          });
          holderB.once('exit', (code) => reject(new Error(`holder exited early (${code})`)));
        });

        let spawnedPidB = null;
        const launcherB = new TrialLaneLauncher({
          agentId: 'doorbell-trial-claude',
          socketPath: sockB,
          bindingRecordFile: recFileB,
          trialBundle: tpl.trialBundle,
          sessionBin: process.execPath,
          sessionPrefixArgs: [FAKE_CLAUDE_HOST_SCRIPT],
          stdio: ['ignore', 'ignore', 'pipe'],
          extraEnv: { FAKE_HOST_SKIP_CHANNEL: '1' },
          beforePublishRecordHook: () => {
            spawnedPidB = launcherB.getChild()?.pid ?? null;
          },
          recordWriteFsOps: {
            flockOpts: { timeoutMs: 120 },
          },
        });
        await assert.rejects(() => launcherB.start(), /Timed out acquiring kernel flock guard/i);
        assert.ok(spawnedPidB && spawnedPidB > 0);
        let aliveB = true;
        try { process.kill(spawnedPidB, 0); } catch (e) { if (e && e.code === 'ESRCH') aliveB = false; }
        assert.equal(aliveB, false, 'Spawned child must be stopped & reaped on contended lock timeout');
        assert.equal(fs.existsSync(recFileB), false, 'No final binding record may exist');
        assert.deepEqual(
          fs.readdirSync(dirB).filter((n) => n.includes('.tmp.')),
          [],
          'ZERO secret-bearing .tmp.* binding records may remain on contended lock timeout',
        );
        assert.equal(fs.existsSync(guardFileB), true, 'Persistent .flock guard file remains intact');
      } finally {
        holderB.kill('SIGKILL');
        await new Promise((r) => holderB.once('exit', r));
      }
    });

    // =========================================================================
    // CASE 55 (HYT-47 Option B): Zero-base-key bundle validation & env secret strip
    // =========================================================================
    await runCase(55, 'HYT-47 Option B trial bundle requires standard bridge with zero base key and strips env secrets', async ({ caseDir }) => {
      const baseSettings = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'trial-lane/settings.json'), 'utf8'));
      const baseMcp = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'trial-lane/mcp-config.example.json'), 'utf8'));
      const baseLaunch = fs.readFileSync(path.join(ROOT_DIR, 'trial-lane/launch-trial-lane.example.sh'), 'utf8');

      // 55a. Clean Option B example bundle PASSES validation with zero shared base key!
      const okCheck = validateTrialLaneBundle({
        settings: baseSettings,
        mcpConfig: baseMcp,
        launchScript: baseLaunch,
        expectedAgentId: 'doorbell-trial-claude',
      });
      assert.equal(okCheck.valid, true, `Option B example bundle must be valid: ${okCheck.errors.join("; ")}`);

      // 55b. Raw start-hythe-mcp.sh, legacy trial-hythe-bridge, --api-key-file, .neural_api_key, API_KEY, and inline secrets MUST all be rejected!
      const rawMcp = structuredClone(baseMcp);
      rawMcp.mcpServers.hythe.args = ['/home/tomcat65/.claude/bin/start-hythe-mcp.sh'];
      assert.equal(
        validateTrialLaneBundle({ settings: baseSettings, mcpConfig: rawMcp, launchScript: baseLaunch, expectedAgentId: 'doorbell-trial-claude' }).valid,
        false,
        'Raw start-hythe-mcp.sh MUST be rejected',
      );

      const sharedKeyArgMcp = structuredClone(baseMcp);
      sharedKeyArgMcp.mcpServers.hythe.args.push('--api-key-file', '/home/tomcat65/.neural_api_key');
      assert.equal(
        validateTrialLaneBundle({ settings: baseSettings, mcpConfig: sharedKeyArgMcp, launchScript: baseLaunch, expectedAgentId: 'doorbell-trial-claude' }).valid,
        false,
        'Shared base key arg / .neural_api_key MUST be rejected',
      );

      const apiKeyAssignMcp = structuredClone(baseMcp);
      apiKeyAssignMcp.mcpServers.hythe.args.splice(apiKeyAssignMcp.mcpServers.hythe.args.indexOf('node'), 0, 'API_KEY=synthetic');
      assert.equal(
        validateTrialLaneBundle({ settings: baseSettings, mcpConfig: apiKeyAssignMcp, launchScript: baseLaunch, expectedAgentId: 'doorbell-trial-claude' }).valid,
        false,
        'API_KEY assignment in mcp-config MUST be rejected',
      );

      const inlineKeyMcp = structuredClone(baseMcp);
      inlineKeyMcp.mcpServers.hythe.env = { HYTHE_API_KEY: 'synthetic-leaked-inline-key' };
      assert.equal(
        validateTrialLaneBundle({ settings: baseSettings, mcpConfig: inlineKeyMcp, launchScript: baseLaunch, expectedAgentId: 'doorbell-trial-claude' }).valid,
        false,
        'Inline secret env vars in mcp-config MUST be rejected',
      );

      // Finding 2 (Fix Round 1) + R3 (Fix Round 2): Deployment-key alias NEURAL_API_KEY & ADMIN_API_KEY / key-file vars
      // MUST be rejected in BOTH `hythe` AND `hythe-doorbell-channel` entries (both `env` objects and `args` assignments)!
      for (const aliasVar of ['NEURAL_API_KEY', 'ADMIN_API_KEY', 'NEURAL_API_KEY_FILE', 'ENGRAM_API_KEY_FILE']) {
        const inlineAliasMcp = structuredClone(baseMcp);
        inlineAliasMcp.mcpServers.hythe.env = { [aliasVar]: 'synthetic-fixture-only' };
        assert.equal(
          validateTrialLaneBundle({ settings: baseSettings, mcpConfig: inlineAliasMcp, launchScript: baseLaunch, expectedAgentId: 'doorbell-trial-claude' }).valid,
          false,
          `Inline ${aliasVar} in mcp-config hythe env MUST be rejected`,
        );

        const argAliasMcp = structuredClone(baseMcp);
        argAliasMcp.mcpServers.hythe.args.splice(argAliasMcp.mcpServers.hythe.args.indexOf('node'), 0, `${aliasVar}=synthetic-fixture-only`);
        assert.equal(
          validateTrialLaneBundle({ settings: baseSettings, mcpConfig: argAliasMcp, launchScript: baseLaunch, expectedAgentId: 'doorbell-trial-claude' }).valid,
          false,
          `Inline ${aliasVar}=... in mcp-config hythe args MUST be rejected`,
        );

        const chEnvMcp = structuredClone(baseMcp);
        chEnvMcp.mcpServers['hythe-doorbell-channel'].env = { [aliasVar]: 'synthetic-fixture-only' };
        assert.equal(
          validateTrialLaneBundle({ settings: baseSettings, mcpConfig: chEnvMcp, launchScript: baseLaunch, expectedAgentId: 'doorbell-trial-claude' }).valid,
          false,
          `Inline ${aliasVar} in mcp-config hythe-doorbell-channel env MUST be rejected (R3)`,
        );

        const chArgMcp = structuredClone(baseMcp);
        chArgMcp.mcpServers['hythe-doorbell-channel'].args.splice(
          chArgMcp.mcpServers['hythe-doorbell-channel'].args.indexOf('node'),
          0,
          `${aliasVar}=synthetic-fixture-only`,
        );
        assert.equal(
          validateTrialLaneBundle({ settings: baseSettings, mcpConfig: chArgMcp, launchScript: baseLaunch, expectedAgentId: 'doorbell-trial-claude' }).valid,
          false,
          `Inline ${aliasVar}=... in mcp-config hythe-doorbell-channel args MUST be rejected (R3)`,
        );
      }

      // R3 extra checks on channel server: API_KEY, HYTHE_AGENT_KEY, HYTHE_AGENT_KEY_FILE, --api-key-file, .neural_api_key
      for (const chSecretVar of ['API_KEY', 'HYTHE_API_KEY', 'HYTHE_AGENT_KEY', 'HYTHE_AGENT_TOKEN', 'HYTHE_AGENT_KEY_FILE']) {
        const chSecretMcp = structuredClone(baseMcp);
        chSecretMcp.mcpServers['hythe-doorbell-channel'].env = { [chSecretVar]: 'synthetic-fixture-only' };
        assert.equal(
          validateTrialLaneBundle({ settings: baseSettings, mcpConfig: chSecretMcp, launchScript: baseLaunch, expectedAgentId: 'doorbell-trial-claude' }).valid,
          false,
          `Inline ${chSecretVar} in hythe-doorbell-channel env MUST be rejected (R3)`,
        );
      }
      const chKeyFileArgMcp = structuredClone(baseMcp);
      chKeyFileArgMcp.mcpServers['hythe-doorbell-channel'].args.push('--api-key-file', '/home/tomcat65/.neural_api_key');
      assert.equal(
        validateTrialLaneBundle({ settings: baseSettings, mcpConfig: chKeyFileArgMcp, launchScript: baseLaunch, expectedAgentId: 'doorbell-trial-claude' }).valid,
        false,
        'Channel server --api-key-file / .neural_api_key MUST be rejected (R3)',
      );
      assert.ok(STRIPPED_SESSION_SECRET_ENV_VARS.includes('NEURAL_API_KEY'), 'NEURAL_API_KEY must be in STRIPPED_SESSION_SECRET_ENV_VARS');
      assert.ok(STRIPPED_SESSION_SECRET_ENV_VARS.includes('ADMIN_API_KEY'), 'ADMIN_API_KEY must be in STRIPPED_SESSION_SECRET_ENV_VARS');

      const wrongAgentMcp = structuredClone(baseMcp);
      wrongAgentMcp.mcpServers.hythe.args = wrongAgentMcp.mcpServers.hythe.args.map((a) =>
        a === 'HYTHE_AGENT_ID=doorbell-trial-claude' ? 'HYTHE_AGENT_ID=claude-hythe' : a,
      );
      assert.equal(
        validateTrialLaneBundle({ settings: baseSettings, mcpConfig: wrongAgentMcp, launchScript: baseLaunch, expectedAgentId: 'doorbell-trial-claude' }).valid,
        false,
        'Mismatched HYTHE_AGENT_ID MUST be rejected',
      );

      // 55c. TrialLaneLauncher strips ALL Hythe secret env vars using a minimal synthetic baseEnv!
      const envDumpFile = path.join(caseDir, 'session-env.json');
      const envDumper = path.join(caseDir, 'env-dumper.mjs');
      const checkedSecretKeys = [...STRIPPED_SESSION_SECRET_ENV_VARS];
      fs.writeFileSync(
        envDumper,
        `
        import fs from "node:fs";
        const keys = ${JSON.stringify(checkedSecretKeys)};
        const presentSecrets = {};
        for (const k of keys) {
          if (Object.prototype.hasOwnProperty.call(process.env, k)) {
            presentSecrets[k] = true;
          }
        }
        fs.writeFileSync(
          ${JSON.stringify(envDumpFile)},
          JSON.stringify({ presentSecrets, syntheticKeep: process.env.SYNTHETIC_SAFE_KEEP ?? null }),
          "utf8",
        );
        setInterval(() => {}, 10000);
        `,
        'utf8',
      );
      const tpl = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'tpl'), waitReady: true });
      await tpl.stop();
      const syntheticBaseEnv = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        SYNTHETIC_SAFE_KEEP: 'kept-ok',
      };
      for (const k of STRIPPED_SESSION_SECRET_ENV_VARS) {
        syntheticBaseEnv[k] = `synthetic-should-be-stripped-${k}`;
      }
      const envLauncher = new TrialLaneLauncher({
        agentId: 'doorbell-trial-claude',
        socketPath: path.join(caseDir, 'env.sock'),
        bindingRecordFile: path.join(caseDir, 'env.launch.json'),
        trialBundle: tpl.trialBundle,
        sessionBin: process.execPath,
        sessionPrefixArgs: [envDumper],
        stdio: ['ignore', 'ignore', 'pipe'],
        baseEnv: syntheticBaseEnv,
        waitForChannelEndpointMs: 0,
      });
      try {
        await envLauncher.start();
        assert.ok(await waitFor(() => fs.existsSync(envDumpFile), 3000));
        const envReport = JSON.parse(fs.readFileSync(envDumpFile, 'utf8'));
        assert.deepEqual(envReport.presentSecrets, {}, 'Session env MUST strip all Hythe secret env vars');
        assert.equal(envReport.syntheticKeep, 'kept-ok');
      } finally {
        await envLauncher.stop();
      }
    });

    // =========================================================================
    // CASE 56 (HYT-47 Item 4): Waiting-for-Tomas signal after restart
    // =========================================================================
    await runCase(56, 'HYT-47 Item 4 launcher statusFile and doorbell service signal waiting_for_operator_confirmation cleanly', async ({ caseDir, caseLogs, logger }) => {
      const tpl = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'tpl'), waitReady: true });
      await tpl.stop();

      const waitDir = path.join(caseDir, 'wait-sig');
      fs.mkdirSync(waitDir, { recursive: true, mode: 0o700 });
      const sock = path.join(waitDir, 'doorbell-trial-claude.sock');
      const recFile = path.join(waitDir, 'doorbell-trial-claude.launch.json');
      const statusFile = path.join(waitDir, 'doorbell-trial-claude.status.json');

      // 57a. Live host that waits without starting channel triggers AWAITING_CHANNEL_OR_CONFIRMATION (honest, not falsely claiming prompt observed) & STOPPED after exit!
      const silentHost = path.join(waitDir, 'waiting-host.mjs');
      fs.writeFileSync(silentHost, 'setInterval(() => {}, 10000);\n', 'utf8');
      const waitingLauncher = new TrialLaneLauncher({
        agentId: 'doorbell-trial-claude',
        socketPath: sock,
        bindingRecordFile: recFile,
        statusFile,
        waitingSignalAfterMs: 80,
        waitForChannelEndpointMs: 450,
        trialBundle: tpl.trialBundle,
        sessionBin: process.execPath,
        sessionPrefixArgs: [silentHost],
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      const startPromise = waitingLauncher.start().catch((err) => err);
      assert.ok(
        await waitFor(
          async () =>
            (await inspectTrialOperatorStatus({
              agentId: 'doorbell-trial-claude',
              bindingRecordFile: recFile,
              statusFile,
            })).status === 'AWAITING_CHANNEL_OR_CONFIRMATION',
          2000,
        ),
        'Status probe must honestly report AWAITING_CHANNEL_OR_CONFIRMATION when startup timer elapses without observed prompt',
      );
      const errOut = await startPromise;
      assert.ok(errOut instanceof Error);
      assert.equal(
        (await inspectTrialOperatorStatus({ agentId: 'doorbell-trial-claude', bindingRecordFile: recFile, statusFile })).status,
        'STOPPED',
      );

      // 57b. Doorbell service logs `lane_channel_not_ready` when live channel MCP is still uninitialized!
      const chUninit = await createIsolatedTrialChannel({
        dir: path.join(caseDir, 'uninit-ch'),
        handshakeMode: 'none',
        waitReady: false,
      });
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(chUninit)], {
        dedupeFile: path.join(caseDir, 'wait-dedupe.json'),
      });
      const svc = new DirectDoorbellService(cfg, logger);
      svc.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(svc, 'doorbell-trial-claude')));
        mock.addMessage({
          id: 'msg-hyt47-wait-001',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(
            () =>
              caseLogs.some(
                (e) =>
                  e.event === 'lane_channel_not_ready' &&
                  e.laneId === 'doorbell-trial-claude' &&
                  e.verdict === 'channel_mcp_not_ready',
              ),
            4000,
          ),
          'Service must log lane_channel_not_ready when live lane channel is uninitialized',
        );
      } finally {
        await svc.stop();
        await chUninit.stop();
      }
    });

    // =========================================================================
    // CASE 57 (HYT-47 Item 6 / N1): Only exact canonical message-not-found counts as absence
    // =========================================================================
    await runCase(57, 'HYT-47 Item 6 (N1) only exact canonical {error:"Message not found",messageId} counts as absence', async ({ caseDir, caseLogs, logger }) => {
      assert.equal(isCanonicalMessageNotFoundPayload({ error: 'Message not found', messageId: 'm1' }, 'm1'), true);
      assert.equal(isCanonicalMessageNotFoundPayload({ error: 'Message not found', messageId: 'm2' }, 'm1'), false);
      assert.equal(isCanonicalMessageNotFoundPayload({ error: 'Backend relation not found', messageId: 'm1' }, 'm1'), false);
      assert.equal(isCanonicalMessageNotFoundPayload({ error: 'Not found' }, 'm1'), false);

      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      let nonMessageErrLeft = 1;
      let wrongIdErrLeft = 1;
      mock.customMcpToolHandler = ({ toolName, args, rpc }) => {
        if (toolName === 'get_message_detail' && args.messageId === 'msg-n1-broad-err') {
          if (nonMessageErrLeft > 0) {
            nonMessageErrLeft--;
            return {
              statusCode: 200,
              body: {
                jsonrpc: '2.0',
                id: rpc.id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: JSON.stringify({ error: 'Backend relation not found' }) }],
                },
              },
            };
          }
          if (wrongIdErrLeft > 0) {
            wrongIdErrLeft--;
            return {
              statusCode: 200,
              body: {
                jsonrpc: '2.0',
                id: rpc.id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: JSON.stringify({ error: 'Message not found', messageId: 'wrong-id' }) }],
                },
              },
            };
          }
        }
        return null;
      };

      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)], {
        maxMetadataFetchRetries: 3,
        metadataRetryBaseMs: 35,
        metadataRetryMaxMs: 120,
      });
      const svc = new DirectDoorbellService(cfg, logger);
      svc.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(svc, 'doorbell-trial-claude')));

        // 58a. Non-message "Backend relation not found" + wrong messageId MUST retry and recover (NEVER drop as not found!)
        mock.addMessage({
          id: 'msg-n1-broad-err',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(
            () => svc.getDedupeRecord('doorbell-trial-claude', 'msg-n1-broad-err')?.status === 'awaiting_reply',
            5000,
          ),
          'Broad "not found" error and mismatched messageId must retry and recover rather than dropping',
        );
        assert.equal(
          caseLogs.some((e) => e.event === 'ring_rejected' && e.messageId === 'msg-n1-broad-err'),
          false,
        );

        // 58b. Exact canonical `{ error: "Message not found", messageId: "msg-n1-truly-absent" }` -> clean immediate absence!
        mock.pushMessageNew({
          id: 'msg-n1-truly-absent',
          from: 'grok',
          to: 'doorbell-trial-claude',
          tenantId: 'default',
        });
        assert.ok(
          await waitFor(
            () =>
              caseLogs.some(
                (e) =>
                  e.event === 'ring_rejected' &&
                  e.messageId === 'msg-n1-truly-absent' &&
                  e.reason === 'message_detail_not_found',
              ),
            3000,
          ),
          'Exact canonical Message not found with matching messageId must classify cleanly as absence',
        );
      } finally {
        mock.customMcpToolHandler = null;
        await svc.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 58 (HYT-47 Finding 5): Live authenticated trial-status probe
    // =========================================================================
    await runCase(58, 'HYT-47 Finding 5 trial-status live READY, channel-dies/host-survives, uninitialized socket, stale launch, & PID reuse', async ({ caseDir }) => {
      const ch = await createIsolatedTrialChannel({
        dir: path.join(caseDir, 'ch-ready'),
        waitReady: true,
        extraEnv: { FAKE_HOST_SURVIVE_CHANNEL_EXIT: '1' },
      });
      const statusFile = path.join(caseDir, 'ch-ready.status.json');
      try {
        // 62a. Live host + live authenticated initialized channel -> READY!
        writeTrialLaunchStatusAtomic(statusFile, {
          version: 1,
          state: 'ready',
          agentId: 'doorbell-trial-claude',
          launchId: ch.record.launchId,
          supervisorPid: ch.record.supervisorPid,
          supervisorStartTimeTicks: ch.record.supervisorStartTimeTicks,
          sessionPid: ch.record.sessionPid,
          sessionStartTimeTicks: ch.record.sessionStartTimeTicks,
          updatedAt: new Date().toISOString(),
          message: 'ready',
        });
        const readyView = await inspectTrialOperatorStatus({
          agentId: 'doorbell-trial-claude',
          bindingRecordFile: ch.bindingRecordFile,
          statusFile,
        });
        assert.equal(readyView.status, 'READY');
        assert.equal(readyView.channelReachable, true);
        assert.equal(readyView.mcpState, 'ready');

        // 62b. Channel dies while host survives (close channel MCP stdin so channel exits & removes socket while fake host stays alive) + historical ready statusFile -> CHANNEL_FAILED (NEVER READY)!
        ch.sendHostCmd('close_stdin');
        assert.ok(await waitFor(() => !fs.existsSync(ch.socketPath), 3000));
        const deadChView = await inspectTrialOperatorStatus({
          agentId: 'doorbell-trial-claude',
          bindingRecordFile: ch.bindingRecordFile,
          statusFile,
        });
        assert.equal(deadChView.status, 'CHANNEL_FAILED', 'Dead channel with surviving host MUST report CHANNEL_FAILED, never READY');
        assert.equal(deadChView.sessionAlive, true);
        assert.equal(deadChView.channelReachable, false);

        // 62c. Stale-launch statusFile (different launchId) with live host and missing socket -> CHANNEL_UNAVAILABLE (stale status ignored)!
        writeTrialLaunchStatusAtomic(statusFile, {
          version: 1,
          state: 'ready',
          agentId: 'doorbell-trial-claude',
          launchId: 'stale-old-launch-id',
          supervisorPid: ch.record.supervisorPid,
          supervisorStartTimeTicks: ch.record.supervisorStartTimeTicks,
          sessionPid: ch.record.sessionPid,
          sessionStartTimeTicks: ch.record.sessionStartTimeTicks,
          updatedAt: new Date().toISOString(),
          message: 'stale ready from earlier launch',
        });
        const staleView = await inspectTrialOperatorStatus({
          agentId: 'doorbell-trial-claude',
          bindingRecordFile: ch.bindingRecordFile,
          statusFile,
        });
        assert.equal(staleView.status, 'CHANNEL_UNAVAILABLE');

        // 62d. Explicit confirmed prompt observation matching current launch -> WAITING_FOR_TOMAS_CONFIRMATION!
        writeTrialLaunchStatusAtomic(statusFile, {
          version: 1,
          state: 'waiting_for_operator_confirmation',
          agentId: 'doorbell-trial-claude',
          launchId: ch.record.launchId,
          supervisorPid: ch.record.supervisorPid,
          supervisorStartTimeTicks: ch.record.supervisorStartTimeTicks,
          sessionPid: ch.record.sessionPid,
          sessionStartTimeTicks: ch.record.sessionStartTimeTicks,
          confirmationPromptObserved: true,
          updatedAt: new Date().toISOString(),
          message: 'Confirmed development-channels prompt observed in terminal',
        });
        const confirmedWaitView = await inspectTrialOperatorStatus({
          agentId: 'doorbell-trial-claude',
          bindingRecordFile: ch.bindingRecordFile,
          statusFile,
        });
        assert.equal(confirmedWaitView.status, 'WAITING_FOR_TOMAS_CONFIRMATION');
      } finally {
        await ch.stop();
      }

      // 62e. Socket present & reachable, but MCP NOT initialized (`uninitialized` / `initializing`) -> CHANNEL_INITIALIZING (NEVER READY)!
      const chUninit = await createIsolatedTrialChannel({
        dir: path.join(caseDir, 'ch-uninit'),
        handshakeMode: 'init_only',
        waitReady: false,
      });
      try {
        assert.ok(await waitFor(() => fs.existsSync(chUninit.socketPath), 3000));
        const initView = await inspectTrialOperatorStatus({
          agentId: 'doorbell-trial-claude',
          bindingRecordFile: chUninit.bindingRecordFile,
          statusFile: path.join(caseDir, 'uninit-none.status.json'),
        });
        assert.equal(initView.status, 'CHANNEL_INITIALIZING', 'Socket present but uninitialized MCP MUST NOT return READY');
        assert.equal(initView.channelReachable, true);
      } finally {
        await chUninit.stop();
      }

      // 62f. PID reuse (live process.pid, wrong startTimeTicks in BOTH binding record and fallback statusFile) -> STOPPED!
      const reusedBind = path.join(caseDir, 'pid-reuse.launch.json');
      const reusedStatus = path.join(caseDir, 'pid-reuse.status.json');
      writeLaunchBindingRecordAtomic(reusedBind, {
        version: 1,
        launchId: 'reuse-launch-1',
        agentId: 'doorbell-trial-claude',
        trialBundleHash: '0'.repeat(64),
        sessionSecret: 'a'.repeat(64),
        socketPath: path.join(caseDir, 'missing.sock'),
        supervisorPid: process.pid,
        supervisorStartTimeTicks: '999999999999',
        sessionPid: process.pid,
        sessionStartTimeTicks: '999999999999',
        expectedSessionExe: process.execPath,
        settingsFile: path.join(caseDir, 's.json'),
        mcpConfigFile: path.join(caseDir, 'm.json'),
        createdAt: new Date().toISOString(),
      });
      writeTrialLaunchStatusAtomic(reusedStatus, {
        version: 1,
        state: 'waiting_for_operator_confirmation',
        agentId: 'doorbell-trial-claude',
        launchId: 'reuse-launch-1',
        supervisorPid: process.pid,
        supervisorStartTimeTicks: '999999999999',
        sessionPid: process.pid,
        sessionStartTimeTicks: '999999999999',
        confirmationPromptObserved: true,
        updatedAt: new Date().toISOString(),
        message: 'stale waiting status with reused PID',
      });
      const reusedView = await inspectTrialOperatorStatus({
        agentId: 'doorbell-trial-claude',
        bindingRecordFile: reusedBind,
        statusFile: reusedStatus,
      });
      assert.equal(reusedView.status, 'STOPPED', 'Reused PID with mismatched startTimeTicks MUST return STOPPED');
    });


    console.log(`\nALL ${results.length}/${results.length} CASES PASSED.`);
  } finally {
    await mock.stop();
    try {
      execFileSync('tmux', ['-L', TEST_SOCKET, 'kill-server'], { stdio: 'ignore' });
    } catch {
      // ignore
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const tmuxTmpDir = process.env.TMUX_TMPDIR || '/tmp';
    const sockFile = path.join(tmuxTmpDir, `tmux-${uid}`, TEST_SOCKET);
    try {
      if (fs.existsSync(sockFile)) fs.unlinkSync(sockFile);
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function serviceConnected(service, laneId) {
  return service.isLaneConnected(laneId) && !service.isLaneReconciling(laneId);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
