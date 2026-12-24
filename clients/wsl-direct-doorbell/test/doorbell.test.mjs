#!/usr/bin/env node
/**
 * Complete 25-case isolated test suite for Hythe Direct Doorbell (Rev 3).
 *
 * Covers:
 * - All 13 original cases (adapted to Rev 3 native delivery + read-only pane inspection)
 * - All 6 Exchange 2 cases + Case 20 trial bundle validation
 * - Rev 3 regression tests for EVERY review finding F1–F8:
 *   F1: tmux typing removed (validateConfig rejects tmux-fallback; zero send-keys in src/)
 *   F2: trial bundle validation wired into config + startup + runtime channel binding
 *   F3: reply proof requires credential attribution + exact lane author + intended recipient
 *   F4: state-aware assertions + orderly stop() await + real SIGKILL child-process crash tests
 *   F5: real mock pagination + >20 unread catch-up + overflow logging + >20 displaced reply
 *   F6: Claude 2.1.357 binary channel flags + real ClaudeChannelMcpServer mock-stdio push (zero permission relay)
 *   F7: dedupe retention preserves unclear tombstones under age & capacity + freshness upper bound
 *   F8: systemd unit PrivateTmp compatibility with $HOME-based channel socket
 *
 * Runs ONLY on throwaway tmux sockets (NEVER devfleet), with local mock WS/HTTP servers,
 * fake Codex CLI, real ClaudeChannelMcpServer with mock stdio host, and synthetic secrets.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import {
  ClaudeChannelMcpServer,
  isValidFixedRingLine,
} from '../dist/claude-channel-server.js';
import {
  DEFAULT_LANES,
  MAX_ALLOWED_MESSAGE_AGE_MS,
  loadConfigFile,
  normalizeConfig,
} from '../dist/config.js';
import { DurableDedupeStore } from '../dist/dedupe.js';
import { DirectDoorbellService } from '../dist/doorbell-service.js';
import { StructuredLogger } from '../dist/logger.js';
import { TmuxPaneInspector, analyzeCapturedPane } from '../dist/pane.js';
import { LaneRateLimiter } from '../dist/rate-limit.js';
import { readProtectedSecretFile } from '../dist/secrets.js';
import {
  ALLOWED_TRIAL_HYTHE_TOOLS,
  evaluateTrialToolCall,
  loadAndVerifyTrialLaneBundle,
  validateTrialLaneBundle,
} from '../dist/trial-enforcement.js';
import { MockHytheServers } from './mock-hythe.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const FAKE_AGENT_SCRIPT = path.join(__dirname, 'fake-agent.mjs');
const MOCK_CODEX_SCRIPT = path.join(__dirname, 'mock-codex.mjs');
const CRASH_WORKER_SCRIPT = path.join(__dirname, 'crash-worker.mjs');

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
 * Helper: creates an isolated valid restricted trial bundle + binding token + running
 * ClaudeChannelMcpServer wired to mock PassThrough MCP stdio streams.
 */
async function createIsolatedTrialChannel({
  dir,
  agentId = 'doorbell-trial-claude',
  initializeMcp = true,
  isBusy = () => false,
}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const socketPath = path.join(dir, `${agentId}.sock`);
  const bindingTokenFile = path.join(dir, 'channel-binding.token');
  const settingsFile = path.join(dir, 'settings.json');
  const mcpConfigFile = path.join(dir, 'mcp-config.json');
  const launchScriptFile = path.join(dir, 'launch-trial-lane.sh');

  const token = `synthetic_binding_token_${crypto.randomBytes(16).toString('hex')}`;
  fs.writeFileSync(bindingTokenFile, token + '\n', { mode: 0o600 });
  fs.chmodSync(bindingTokenFile, 0o600);

  const settingsRaw = fs.readFileSync(path.join(ROOT_DIR, 'trial-lane/settings.json'), 'utf8');
  fs.writeFileSync(settingsFile, settingsRaw, { mode: 0o600 });
  fs.chmodSync(settingsFile, 0o600);

  const mcpObj = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'trial-lane/mcp-config.example.json'), 'utf8'),
  );
  mcpObj.mcpServers.hythe.args = mcpObj.mcpServers.hythe.args.map((a) =>
    a
      .replace(/HYTHE_AGENT_ID=.*/, `HYTHE_AGENT_ID=${agentId}`)
      .replace(/HYTHE_EXPECTED_AGENT_ID=.*/, `HYTHE_EXPECTED_AGENT_ID=${agentId}`),
  );
  mcpObj.mcpServers['hythe-doorbell-channel'].args = [
    'node',
    path.join(ROOT_DIR, 'dist/claude-channel-server.js'),
    '--agent-id',
    agentId,
    '--socket',
    socketPath,
    '--binding-token-file',
    bindingTokenFile,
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

  const stdinStream = new PassThrough();
  const stdoutStream = new PassThrough();
  const mcpFrames = [];
  let buf = '';
  stdoutStream.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) mcpFrames.push(JSON.parse(line));
    }
  });

  const trialBundle = { settingsFile, mcpConfigFile, launchScriptFile };
  const server = new ClaudeChannelMcpServer({
    agentId,
    socketPath,
    bindingTokenFile,
    trialBundle,
    input: stdinStream,
    output: stdoutStream,
    isBusy,
  });
  await server.start();

  if (initializeMcp) {
    stdinStream.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'mock-claude', version: '2.1.357' } },
      }) + '\n',
    );
    const gotInit = await waitFor(() => mcpFrames.some((f) => f.id === 1), 2000);
    assert.ok(gotInit, 'Channel server must respond to MCP initialize');
    stdinStream.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  }

  return {
    agentId,
    socketPath,
    bindingTokenFile,
    token,
    trialBundle,
    server,
    stdinStream,
    stdoutStream,
    mcpFrames,
    getChannelNotifications: () =>
      mcpFrames.filter((f) => f.method === 'notifications/claude/channel'),
    async stop() {
      await server.stop();
      stdinStream.end();
      stdoutStream.end();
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
      replyPollIntervalMs: 50,
      maxReconcilePages: 10,
      maxReplySearchPages: 10,
      dedupeMaxEntries: 10_000,
      ...overrides,
    });
  }

  function makeTrialChannelLane(ch, overrides = {}) {
    return {
      agentId: ch.agentId,
      deliveryMode: 'claude-channel',
      tmuxTarget: 'doorbell-trial:0.0',
      enabled: true,
      expectedCommands: ['claude'],
      permissionBypassing: false,
      enforcedReadAndReplyOnly: true,
      agentKeyFile: trialKeyFile,
      claudeChannel: {
        socketPath: ch.socketPath,
        bindingTokenFile: ch.bindingTokenFile,
        trialBundle: ch.trialBundle,
        timeoutMs: 2000,
      },
      ...overrides,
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
    // CASE 1: idle — native claude-channel + native codex-queue + reply tracking
    // =========================================================================
    await runCase(1, 'idle', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const { lane: codexLane, mockLog: codexLog } = makeCodexLane(caseDir);
      process.env.MOCK_CODEX_LOG = codexLog;
      delete process.env.MOCK_CODEX_MODE;

      // Verify MCP initialize declared ONLY claude/channel (NO permission relay, ZERO tools).
      const initResp = ch.mcpFrames.find((f) => f.id === 1);
      assert.deepEqual(initResp.result.capabilities.experimental, { 'claude/channel': {} });
      assert.equal(initResp.result.capabilities.experimental['claude/channel/permission'], undefined);
      ch.stdinStream.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
      const gotTools = await waitFor(() => ch.mcpFrames.some((f) => f.id === 2), 2000);
      assert.ok(gotTools);
      assert.deepEqual(ch.mcpFrames.find((f) => f.id === 2).result.tools, []);

      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch), codexLane]);
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        const connected = await waitFor(
          () =>
            service.isLaneConnected('doorbell-trial-claude') &&
            !service.isLaneReconciling('doorbell-trial-claude') &&
            service.isLaneConnected('codex-ascend') &&
            !service.isLaneReconciling('codex-ascend'),
        );
        assert.ok(connected, 'Both native lanes must connect and reconcile');

        // 1a. Claude MCP Channel delivery
        mock.addMessage({
          id: 'msg-idle-ch-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });

        // State-aware wait (F4): wait for durable awaiting_reply state, NOT just channel receipt!
        const chAwaiting = await waitFor(
          () => service.getDedupeRecord('doorbell-trial-claude', 'msg-idle-ch-001')?.status === 'awaiting_reply',
        );
        assert.ok(chAwaiting, 'Channel delivery must reach durable awaiting_reply');

        const notes = ch.getChannelNotifications();
        assert.equal(notes.length, 1);
        assert.ok(isValidFixedRingLine(notes[0].params.content, 'msg-idle-ch-001', 'claude-desktop-ws01'));
        assert.ok(!notes[0].params.content.includes('SECRET_BODY'));
        assert.ok(!notes[0].params.content.includes('SECRET_PREVIEW'));
        assert.equal(notes[0].params.meta.message_id, 'msg-idle-ch-001');

        // Credential-proven reply citing messageId -> transitions to replied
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
        const chReplied = await waitFor(
          () => service.getDedupeRecord('doorbell-trial-claude', 'msg-idle-ch-001')?.status === 'replied',
        );
        assert.ok(chReplied, 'Credential-proven reply must confirm replied');

        // 1b. Codex native queue delivery (NEVER passes --resume)
        mock.addMessage({
          id: 'msg-idle-cdx-001',
          from: 'grok',
          authoredBy: 'grok',
          to: 'codex-ascend',
          messageType: 'query',
          attributionSource: 'credential',
        });
        const cdxAwaiting = await waitFor(
          () => service.getDedupeRecord('codex-ascend', 'msg-idle-cdx-001')?.status === 'awaiting_reply',
        );
        assert.ok(cdxAwaiting, 'Codex queue delivery must reach awaiting_reply');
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
        const cdxReplied = await waitFor(
          () => service.getDedupeRecord('codex-ascend', 'msg-idle-cdx-001')?.status === 'replied',
        );
        assert.ok(cdxReplied);

        assert.ok(
          mock.httpCalls.every((c) => c.args.markAsRead === false),
          'Every Hythe read MUST pass markAsRead: false',
        );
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
      let busy = true;
      const ch = await createIsolatedTrialChannel({
        dir: path.join(caseDir, 'ch'),
        isBusy: () => busy,
      });

      // Also verify read-only TmuxPaneInspector classifies throwaway busy pane (zero typing)
      const session = 'doorbell-busy';
      const controlFile = path.join(caseDir, 'ctrl.txt');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'busy', controlFile, receivedLog });

      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)]);
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        const paneReady = await waitFor(async () => {
          const insp = await paneInspector.inspectPane({
            tmuxTarget: `${session}:0.0`,
            expectedCommands: ['claude', 'node'],
          });
          return insp.verdict === 'busy';
        });
        assert.ok(paneReady, 'Read-only pane inspector must classify busy pane');

        assert.ok(
          await waitFor(
            () =>
              service.isLaneConnected('doorbell-trial-claude') &&
              !service.isLaneReconciling('doorbell-trial-claude'),
          ),
        );

        mock.addMessage({
          id: 'msg-busy-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });

        const held = await waitFor(() =>
          caseLogs.some((e) => e.event === 'ring_held' && e.verdict === 'channel_busy'),
        );
        assert.ok(held, 'Busy channel must hold ring without delivering');
        assert.equal(ch.getChannelNotifications().length, 0);

        busy = false;
        const delivered = await waitFor(
          () => service.getDedupeRecord('doorbell-trial-claude', 'msg-busy-001')?.status === 'awaiting_reply',
        );
        assert.ok(delivered, 'Ring must deliver once channel clears busy');
        assert.equal(ch.getChannelNotifications().length, 1);
        assert.equal(readLines(receivedLog).length, 0, 'Zero tmux keystrokes ever sent');
      } finally {
        await service.stop();
        await ch.stop();
        killSessionSafe(session);
      }
    });

    // =========================================================================
    // CASE 3: half-typed input (read-only pane classifier + zero typing)
    // =========================================================================
    await runCase(3, 'half-typed input', async ({ caseDir }) => {
      const session = 'doorbell-half';
      const controlFile = path.join(caseDir, 'ctrl.txt');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'half_typed', controlFile, receivedLog });
      try {
        const detected = await waitFor(async () => {
          const insp = await paneInspector.inspectPane({
            tmuxTarget: `${session}:0.0`,
            expectedCommands: ['claude', 'node'],
          });
          return insp.verdict === 'half_typed_input';
        });
        assert.ok(detected, 'Read-only pane inspector must classify half_typed_input');
        assert.equal(readLines(receivedLog).length, 0, 'Zero tmux typing allowed');
      } finally {
        killSessionSafe(session);
      }
    });

    // =========================================================================
    // CASE 4: ghost text (read-only pane classifier distinguishes dim ANSI ghost text)
    // =========================================================================
    await runCase(4, 'ghost text', async ({ caseDir }) => {
      const session = 'doorbell-ghost';
      const controlFile = path.join(caseDir, 'ctrl.txt');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'ghost', controlFile, receivedLog });
      try {
        const detected = await waitFor(async () => {
          const insp = await paneInspector.inspectPane({
            tmuxTarget: `${session}:0.0`,
            expectedCommands: ['claude', 'node'],
          });
          return insp.verdict === 'idle' && insp.ghostTextDetected === true;
        });
        assert.ok(detected, 'Read-only pane inspector must distinguish ANSI dim ghost text from draft');
        assert.equal(readLines(receivedLog).length, 0);
      } finally {
        killSessionSafe(session);
      }
    });

    // =========================================================================
    // CASE 5: dead pane / dead channel socket
    // =========================================================================
    await runCase(5, 'dead pane', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const lane = makeTrialChannelLane(ch);
      await ch.stop(); // channel socket gone before ring arrives

      const session = 'doorbell-dead';
      tmux('new-session', '-d', '-s', session, 'sh', '-c', 'sleep 0.2');
      tmux('set-option', '-t', session, 'remain-on-exit', 'on');

      const cfg = makeConfig(caseDir, [lane]);
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        const deadSeen = await waitFor(async () => {
          const insp = await paneInspector.inspectPane({
            tmuxTarget: `${session}:0.0`,
            expectedCommands: ['node'],
          });
          return insp.verdict === 'dead_pane' && insp.paneDead === true;
        });
        assert.ok(deadSeen, 'Read-only inspector must classify dead_pane');

        assert.ok(
          await waitFor(
            () =>
              service.isLaneConnected('doorbell-trial-claude') &&
              !service.isLaneReconciling('doorbell-trial-claude'),
          ),
        );
        mock.addMessage({
          id: 'msg-dead-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });

        const refused = await waitFor(() =>
          caseLogs.some(
            (e) =>
              e.event === 'ring_refused_recipient_unsafe' &&
              e.messageId === 'msg-dead-001' &&
              e.verdict === 'channel_socket_missing',
          ),
        );
        assert.ok(refused, 'Missing/dead channel socket must refuse delivery cleanly');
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
        initializeMcp: false, // MCP session not initialized yet
      });
      const cfg = makeConfig(caseDir, [makeTrialChannelLane(ch)]);
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        const bareSeen = await waitFor(async () => {
          const insp = await paneInspector.inspectPane({
            tmuxTarget: `${session}:0.0`,
            expectedCommands: ['node'],
          });
          return insp.verdict === 'bare_shell';
        });
        assert.ok(bareSeen, 'Read-only inspector must classify bare_shell');

        assert.ok(
          await waitFor(
            () =>
              service.isLaneConnected('doorbell-trial-claude') &&
              !service.isLaneReconciling('doorbell-trial-claude'),
          ),
        );
        mock.addMessage({
          id: 'msg-uninit-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        const held = await waitFor(() =>
          caseLogs.some(
            (e) =>
              e.event === 'ring_held' &&
              e.messageId === 'msg-uninit-001' &&
              e.verdict === 'channel_mcp_not_initialized',
          ),
        );
        assert.ok(held, 'Uninitialized MCP channel must hold without pushing');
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
        assert.ok(
          await waitFor(
            () =>
              service.isLaneConnected('doorbell-trial-claude') &&
              !service.isLaneReconciling('doorbell-trial-claude'),
          ),
        );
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

        // Push duplicate WS frame twice
        mock.pushMessageNew(msg);
        mock.pushMessageNew(msg);
        const deduped = await waitFor(() =>
          caseLogs.some((e) => e.event === 'ring_deduped' && e.messageId === 'msg-dup-001'),
        );
        assert.ok(deduped);
        await sleep(150);
        assert.equal(ch.getChannelNotifications().length, 1, 'Duplicate must never be delivered twice');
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
        assert.ok(
          await waitFor(
            () =>
              service.isLaneConnected('doorbell-trial-claude') &&
              !service.isLaneReconciling('doorbell-trial-claude'),
          ),
        );

        mock.reconcileDelayMs = 150;
        let injectedDuringReconcile = false;
        mock.onGetAiMessagesHook = (args) => {
          if (args.unreadOnly === true && !injectedDuringReconcile) {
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

        const bothDone = await waitFor(
          () =>
            service.getDedupeRecord('doorbell-trial-claude', 'msg-missed-001')?.status === 'awaiting_reply' &&
            service.getDedupeRecord('doorbell-trial-claude', 'msg-buffered-002')?.status === 'awaiting_reply',
        );
        assert.ok(bothDone, 'Both catch-up and buffered WS message must deliver once');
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
        assert.ok(
          await waitFor(
            () =>
              service.isLaneConnected('doorbell-trial-claude') &&
              !service.isLaneReconciling('doorbell-trial-claude'),
          ),
        );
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
        const bothDone = await waitFor(
          () =>
            service.getDedupeRecord('doorbell-trial-claude', 'msg-pair-001')?.status === 'awaiting_reply' &&
            service.getDedupeRecord('doorbell-trial-claude', 'msg-pair-002')?.status === 'awaiting_reply',
        );
        assert.ok(bothDone);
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
        assert.ok(
          await waitFor(
            () =>
              service.isLaneConnected('doorbell-trial-claude') &&
              !service.isLaneReconciling('doorbell-trial-claude'),
          ),
        );
        mock.addMessage({
          id: 'msg-unknown-001',
          from: 'stranger-bot',
          authoredBy: 'stranger-bot',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        const rejected = await waitFor(() =>
          caseLogs.some((e) => e.event === 'ring_rejected' && e.reason === 'sender_not_allowlisted'),
        );
        assert.ok(rejected);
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
        assert.ok(
          await waitFor(
            () =>
              service.isLaneConnected('doorbell-trial-claude') &&
              !service.isLaneReconciling('doorbell-trial-claude'),
          ),
        );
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

        const allRejected = await waitFor(
          () =>
            caseLogs.some((e) => e.messageId === 'msg-unproven-001' && e.reason === 'unproven_sender') &&
            caseLogs.some((e) => e.messageId === 'msg-broadcast-002' && e.reason === 'not_direct_message') &&
            caseLogs.some(
              (e) => e.messageId === 'msg-forwarded-003' && e.reason === 'forwarded_or_sender_unverified',
            ),
        );
        assert.ok(allRejected);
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
        assert.ok(
          await waitFor(
            () =>
              service.isLaneConnected('doorbell-trial-claude') &&
              !service.isLaneReconciling('doorbell-trial-claude'),
          ),
        );
        mock.addMessage({
          id: 'msg-resp-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'response',
          attributionSource: 'credential',
        });
        const rejected = await waitFor(() =>
          caseLogs.some((e) => e.event === 'ring_rejected' && e.reason === 'message_type_not_allowed'),
        );
        assert.ok(rejected);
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
        assert.ok(
          await waitFor(
            () =>
              service.isLaneConnected('doorbell-trial-claude') &&
              !service.isLaneReconciling('doorbell-trial-claude'),
          ),
        );
        mock.addMessage({
          id: 'msg-off-001',
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        const blocked = await waitFor(() =>
          caseLogs.some((e) => e.event === 'delivery_blocked_off_switch' && e.messageId === 'msg-off-001'),
        );
        assert.ok(blocked);
        assert.equal(ch.getChannelNotifications().length, 0);

        fs.unlinkSync(cfg.offSwitchFile);
        const delivered = await waitFor(
          () => service.getDedupeRecord('doorbell-trial-claude', 'msg-off-001')?.status === 'awaiting_reply',
        );
        assert.ok(delivered);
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
      // 1. Read-only classifier still recognizes approval prompts
      const session = 'doorbell-approval';
      const controlFile = path.join(caseDir, 'ctrl.txt');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'approval', controlFile, receivedLog });
      try {
        const detected = await waitFor(async () => {
          const insp = await paneInspector.inspectPane({
            tmuxTarget: `${session}:0.0`,
            expectedCommands: ['claude', 'node'],
          });
          return insp.verdict === 'approval_prompt';
        });
        assert.ok(detected, 'Read-only pane inspector must classify approval_prompt');
        assert.equal(
          analyzeCapturedPane('Do you want to proceed?\n❯ 1. Yes\n  2. Yes, allow\n  3. No').verdict,
          'approval_prompt',
        );
        assert.equal(readLines(receivedLog).length, 0);
      } finally {
        killSessionSafe(session);
      }

      // 2. F1 structural guarantee: tmux-fallback CANNOT be enabled on ANY lane,
      //    and zero `send-keys` invocations exist anywhere in src/*.ts!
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
        assert.ok(
          !nonComments.includes('send-keys'),
          `Source file ${f} must contain ZERO tmux send-keys calls`,
        );
      }
    });

    // =========================================================================
    // CASE 15: interruption mid-delivery -> unclear & NEVER auto-resend
    // =========================================================================
    await runCase(15, 'interruption', async ({ caseDir, caseLogs, logger }) => {
      // 15a. Codex subprocess hangs & gets killed by timeout -> unclear, never resend
      const { lane: codexLane, mockLog: codexLog } = makeCodexLane(caseDir, {
        codexQueue: { timeoutMs: 250 },
      });
      process.env.MOCK_CODEX_LOG = codexLog;
      process.env.MOCK_CODEX_MODE = 'hang';

      // 15b. Claude channel socket closes mid-/ring (timeout/hang) -> unclear, never resend
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const chLane = makeTrialChannelLane(ch, {
        claudeChannel: {
          socketPath: ch.socketPath,
          bindingTokenFile: ch.bindingTokenFile,
          trialBundle: ch.trialBundle,
          timeoutMs: 250,
        },
      });

      const cfg = makeConfig(caseDir, [codexLane, chLane]);
      const service = new DirectDoorbellService(cfg, logger, {
        afterMarkInProgressHook: async (laneId, messageId) => {
          if (laneId === 'doorbell-trial-claude' && messageId === 'msg-int-ch-001') {
            // Destroy channel server right after in_progress is fsync'd to simulate transport crash mid-delivery.
            await ch.stop();
          }
        },
      });
      service.start();
      try {
        assert.ok(
          await waitFor(
            () =>
              service.isLaneConnected('codex-ascend') &&
              !service.isLaneReconciling('codex-ascend') &&
              service.isLaneConnected('doorbell-trial-claude') &&
              !service.isLaneReconciling('doorbell-trial-claude'),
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

        const bothUnclear = await waitFor(
          () =>
            service.getDedupeRecord('codex-ascend', 'msg-int-cdx-001')?.status === 'unclear' &&
            service.getDedupeRecord('doorbell-trial-claude', 'msg-int-ch-001')?.status === 'unclear',
        );
        assert.ok(bothUnclear, 'Interrupted deliveries must durably become unclear');

        // Re-push both messages and verify NEVER auto-resent
        delete process.env.MOCK_CODEX_MODE;
        mock.pushMessageNew(cdxMsg);
        mock.pushMessageNew(chMsg);
        const dedupedUnclear = await waitFor(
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
        );
        assert.ok(dedupedUnclear, 'Unclear records must NEVER auto-resend');
        assert.equal(readLines(codexLog).length, 1, 'Codex mock must only be invoked once');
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
        assert.ok(
          await waitFor(
            () =>
              service.isLaneConnected('doorbell-trial-claude') &&
              !service.isLaneReconciling('doorbell-trial-claude'),
          ),
        );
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

        const allRejected = await waitFor(
          () =>
            caseLogs.some((e) => e.messageId === 'msg-stale-001' && e.reason === 'stale_message') &&
            caseLogs.some((e) => e.messageId === 'msg-archived-002' && e.reason === 'message_archived') &&
            caseLogs.some((e) => e.messageId === 'msg-superseded-003' && e.reason === 'message_superseded'),
        );
        assert.ok(allRejected);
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
        assert.ok(
          await waitFor(
            () =>
              service.isLaneConnected('doorbell-trial-claude') &&
              !service.isLaneReconciling('doorbell-trial-claude'),
          ),
        );

        // 17a. Drop heartbeat.ack -> triggers reconnect
        mock.dropHeartbeatAckForLanes.add('doorbell-trial-claude');
        const hbTimedOut = await waitFor(() =>
          caseLogs.some((e) => e.event === 'ws_heartbeat_ack_timeout'),
        );
        assert.ok(hbTimedOut, 'Missing heartbeat.ack must trigger timeout & reconnect');
        mock.dropHeartbeatAckForLanes.delete('doorbell-trial-claude');
        assert.ok(
          await waitFor(
            () =>
              service.isLaneConnected('doorbell-trial-claude') &&
              !service.isLaneReconciling('doorbell-trial-claude'),
          ),
        );

        // 17b. Simulate computer sleep (+60s clock jump) -> reconnect + reconcile delivers missed msg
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
        const delivered = await waitFor(
          () => service.getDedupeRecord('doorbell-trial-claude', 'msg-sleep-001')?.status === 'awaiting_reply',
        );
        assert.ok(delivered, 'Post-sleep reconnect catch-up must deliver missed message once');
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
      // --- Part A: Orderly stop() awaits in-flight delivery & state-aware waiting ---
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
          // Delay 120ms to prove orderly stop() awaits in-flight delivery to awaiting_reply!
          await sleep(120);
        },
      });
      svc1.start();
      try {
        assert.ok(
          await waitFor(
            () =>
              serviceConnected(svc1, 'doorbell-trial-claude'),
          ),
        );
        mock.addMessage({
          id: 'msg-orderly-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
          timestamp: new Date(nowMs).toISOString(),
        });
        // Wait until in_progress is written, then call orderly stop() mid-delivery!
        assert.ok(
          await waitFor(
            () => svc1.getDedupeRecord('doorbell-trial-claude', 'msg-orderly-001')?.status === 'in_progress',
          ),
        );
        await svc1.stop();
        // Orderly stop() MUST have awaited the in-flight delivery through markAwaitingReply!
        const persistedA = JSON.parse(fs.readFileSync(cfgA.dedupeFile, 'utf8'));
        assert.equal(
          persistedA.entries['default:doorbell-trial-claude:msg-orderly-001'].status,
          'awaiting_reply',
          'Orderly stop() must await in-flight delivery to awaiting_reply',
        );

        // Restart and advance clock past replyTimeoutMs -> no_reply WITHOUT resending
        const svc2 = new DirectDoorbellService(cfgA, logger, { nowFn: () => nowMs });
        svc2.start();
        try {
          assert.ok(await waitFor(() => serviceConnected(svc2, 'doorbell-trial-claude')));
          nowMs += 1_000;
          const timedOut = await waitFor(
            () => svc2.getDedupeRecord('doorbell-trial-claude', 'msg-orderly-001')?.status === 'no_reply',
          );
          assert.ok(timedOut, 'Restored awaiting_reply must time out to no_reply without resending');
          assert.equal(ch.getChannelNotifications().length, 1, 'Must NOT resend after restart');
        } finally {
          await svc2.stop();
        }
      } finally {
        await ch.stop();
      }

      // --- Part B: REAL OS SIGKILL during `in_progress` (before delivery completes) ---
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
        assert.ok(await waitFor(() => fs.existsSync(sigFileB), 5000), 'Worker must persist in_progress');

        // Send genuine OS SIGKILL!
        const exitB = new Promise((resolve) => childB.once('exit', (code, signal) => resolve({ code, signal })));
        childB.kill('SIGKILL');
        const resB = await exitB;
        assert.equal(resB.signal, 'SIGKILL', 'Child must terminate via real SIGKILL');

        // Disk state right after SIGKILL must still be in_progress
        const rawB = JSON.parse(fs.readFileSync(dedupeB, 'utf8'));
        assert.equal(rawB.entries['default:doorbell-trial-claude:msg-sigkill-inprog-001'].status, 'in_progress');

        // Fresh recovery instance MUST promote in_progress -> unclear and NEVER resend!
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
          assert.equal(chB.getChannelNotifications().length, 0, 'SIGKILL-recovered unclear must NEVER resend');
        } finally {
          await recoverB.stop();
        }
      } finally {
        if (!childB.killed) childB.kill('SIGKILL');
        await chB.stop();
      }

      // --- Part C: REAL OS SIGKILL AFTER `awaiting_reply` persisted (before reply arrives) ---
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
        assert.ok(await waitFor(() => fs.existsSync(sigFileC), 5000), 'Worker must persist awaiting_reply');

        const exitC = new Promise((resolve) => childC.once('exit', (code, signal) => resolve({ code, signal })));
        childC.kill('SIGKILL');
        const resC = await exitC;
        assert.equal(resC.signal, 'SIGKILL');
        assert.equal(chC.getChannelNotifications().length, 1);

        // Fresh recovery instance restores awaiting_reply without resending, then confirms reply!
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
          const repliedC = await waitFor(
            () => recoverC.getDedupeRecord('doorbell-trial-claude', 'msg-sigkill-await-001')?.status === 'replied',
          );
          assert.ok(repliedC, 'SIGKILL-recovered awaiting_reply must resolve to replied');
          assert.equal(chC.getChannelNotifications().length, 1, 'Must NOT resend after SIGKILL recovery');
        } finally {
          await recoverC.stop();
        }
      } finally {
        if (!childC.killed) childC.kill('SIGKILL');
        await chC.stop();
      }
    });

    // =========================================================================
    // CASE 19: pane reused by another program + unverified/imposter channel peer (F2)
    // =========================================================================
    await runCase(19, 'pane reused by another program / unverified recipient', async ({ caseDir, caseLogs, logger }) => {
      // 19a. Read-only pane inspector flags pane reused by python3
      const session = 'doorbell-reused';
      tmux('new-session', '-d', '-s', session, 'python3', '-c', 'import time; time.sleep(30)');
      try {
        const reused = await waitFor(async () => {
          const insp = await paneInspector.inspectPane({
            tmuxTarget: `${session}:0.0`,
            expectedCommands: ['claude'],
          });
          return insp.verdict === 'unexpected_command' && insp.command === 'python3';
        });
        assert.ok(reused, 'Read-only pane inspector must flag pane reused by python3');
      } finally {
        killSessionSafe(session);
      }

      // 19b. Imposter Unix socket returning wrong bundleHash / permissionRelayEnabled=true MUST be rejected!
      const validCh = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'valid-ch') });
      await validCh.stop();

      const imposterSock = path.join(caseDir, 'valid-ch', 'doorbell-trial-claude.sock');
      const imposterSrv = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            agentId: 'doorbell-trial-claude',
            serverName: 'hythe-doorbell-channel',
            protocol: 'claude/channel',
            mcpInitialized: true,
            permissionRelayEnabled: true, // UNSAFE!
            toolsExposed: 1,
            trialBundleHash: '0'.repeat(64), // WRONG HASH!
            busy: false,
          }),
        );
      });
      await new Promise((r) => imposterSrv.listen(imposterSock, r));
      fs.chmodSync(imposterSock, 0o600);

      const cfg = makeConfig(caseDir, [makeTrialChannelLane(validCh)]);
      const service = new DirectDoorbellService(cfg, logger);
      service.start();
      try {
        assert.ok(await waitFor(() => serviceConnected(service, 'doorbell-trial-claude')));
        mock.addMessage({
          id: 'msg-imposter-001',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        const refused = await waitFor(() =>
          caseLogs.some(
            (e) =>
              e.event === 'ring_refused_recipient_unsafe' &&
              e.messageId === 'msg-imposter-001' &&
              e.verdict === 'channel_recipient_unverified',
          ),
        );
        assert.ok(refused, 'Imposter channel peer with wrong bundle hash must be rejected');

        // 19c. Unsafe socket permissions (0644) must also be rejected!
        fs.chmodSync(imposterSock, 0o644);
        mock.addMessage({
          id: 'msg-badperm-002',
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        const badPermRefused = await waitFor(() =>
          caseLogs.some(
            (e) =>
              e.event === 'ring_refused_recipient_unsafe' &&
              e.messageId === 'msg-badperm-002' &&
              e.verdict === 'channel_socket_unsafe_permissions',
          ),
        );
        assert.ok(badPermRefused, 'Group/world-accessible channel socket must be rejected');
      } finally {
        await service.stop();
        await new Promise((r) => imposterSrv.close(() => r()));
        if (fs.existsSync(imposterSock)) fs.unlinkSync(imposterSock);
      }
    });

    // =========================================================================
    // CASE 20: dedicated trial lane bundle lint, config gating, & Claude binary flags (F2 + F6)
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

      // 1. Valid bundle passes static template lint (NOT runtime Claude proof — clearly stated in docs)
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

      // 2. Tampered bundles fail validation
      const missingChannelFlag = validateTrialLaneBundle({
        settings,
        mcpConfig,
        launchScript: launchScript.replaceAll('--dangerously-load-development-channels server:hythe-doorbell-channel', ''),
        expectedAgentId: 'doorbell-trial-claude',
      });
      assert.equal(missingChannelFlag.valid, false);

      const extraMcp = validateTrialLaneBundle({
        settings,
        mcpConfig: {
          mcpServers: {
            ...mcpConfig.mcpServers,
            evil: { command: 'bash', args: ['-c', 'id'] },
          },
        },
        launchScript,
        expectedAgentId: 'doorbell-trial-claude',
      });
      assert.equal(extraMcp.valid, false);

      // 3. Config gating (F2): validateConfig rejects unverified / non-enforced / bypassing claude-channel lanes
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

        // Tamper settings file on disk -> loadAndVerifyTrialLaneBundle & validateConfig MUST fail!
        const tampered = JSON.parse(fs.readFileSync(ch.trialBundle.settingsFile, 'utf8'));
        tampered.permissions.allow.push('Bash');
        fs.writeFileSync(ch.trialBundle.settingsFile, JSON.stringify(tampered), { mode: 0o600 });
        assert.equal(loadAndVerifyTrialLaneBundle(ch.trialBundle, 'doorbell-trial-claude').valid, false);
        assert.throws(
          () => makeConfig(caseDir, [makeTrialChannelLane(ch)]),
          /failed trial bundle validation/i,
        );
      } finally {
        await ch.stop();
      }

      // 4. Read-only check on local `claude` CLI: help flags + binary literal channel flags (F6)
      const claudeHelp = execFileSync('claude', ['--help'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      for (const flag of ['--restricted', '--tools', '--permission-mode', '--strict-mcp-config', '--settings', '--allowedTools', '--disallowedTools']) {
        assert.ok(claudeHelp.includes(flag), `Installed claude --help must include ${flag}`);
      }
      const claudeRealBin = fs.realpathSync(execFileSync('which', ['claude'], { encoding: 'utf8' }).trim());
      const binBuf = fs.readFileSync(claudeRealBin);
      assert.ok(binBuf.includes('--channels'), 'Installed claude 2.1.357 binary contains --channels');
      assert.ok(
        binBuf.includes('--dangerously-load-development-channels'),
        'Installed claude 2.1.357 binary contains --dangerously-load-development-channels',
      );
    });

    // =========================================================================
    // CASE 21: Reply proof requires credential attribution + exact author + recipient (F3)
    // =========================================================================
    await runCase(21, 'reply attribution negative & positive checks', async ({ caseDir, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      let nowMs = Date.now();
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

        // Negative 1: asserted attribution (even with matching from/authoredBy/citation!)
        mock.addMessage(
          {
            id: 'reply-asserted-1',
            from: 'doorbell-trial-claude',
            authoredBy: 'doorbell-trial-claude',
            to: 'claude-desktop-ws01',
            messageType: 'response',
            attributionSource: 'asserted',
            timestamp: new Date(nowMs + 100).toISOString(),
            content: 'Fake asserted reply citing msg-attr-001',
          },
          { pushWs: false },
        );
        // Negative 2: unknown attribution
        mock.addMessage(
          {
            id: 'reply-unknown-2',
            from: 'doorbell-trial-claude',
            authoredBy: 'doorbell-trial-claude',
            to: 'claude-desktop-ws01',
            messageType: 'response',
            attributionSource: 'unknown',
            timestamp: new Date(nowMs + 110).toISOString(),
            content: 'Fake unknown reply citing msg-attr-001',
          },
          { pushWs: false },
        );
        // Negative 3: mismatched authoredBy (even if list entry looks spoofed and attribution is credential!)
        mock.addMessage(
          {
            id: 'reply-mismatch-3',
            from: 'doorbell-trial-claude',
            authoredBy: 'imposter-lane',
            listAuthoredBy: 'doorbell-trial-claude',
            to: 'claude-desktop-ws01',
            messageType: 'response',
            attributionSource: 'credential',
            timestamp: new Date(nowMs + 120).toISOString(),
            content: 'Mismatched author citing msg-attr-001',
          },
          { pushWs: false },
        );
        // Negative 4: wrong recipient (broadcast requestedTo: '*')
        mock.addMessage(
          {
            id: 'reply-broadcast-4',
            from: 'doorbell-trial-claude',
            authoredBy: 'doorbell-trial-claude',
            to: 'claude-desktop-ws01',
            requestedTo: '*',
            messageType: 'response',
            attributionSource: 'credential',
            timestamp: new Date(nowMs + 130).toISOString(),
            content: 'Broadcast citing msg-attr-001',
          },
          { pushWs: false },
        );

        await sleep(220);
        assert.equal(
          service.getDedupeRecord('doorbell-trial-claude', 'msg-attr-001')?.status,
          'awaiting_reply',
          'Asserted, unknown, mismatched-author, and broadcast replies MUST NOT satisfy reply proof',
        );

        // Positive: genuine credential-proven reply from exact lane to original sender citing messageId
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

        const confirmed = await waitFor(
          () => service.getDedupeRecord('doorbell-trial-claude', 'msg-attr-001')?.status === 'replied',
        );
        assert.ok(confirmed);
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
    // CASE 22: Paginated catch-up reconcile (>20 messages) & overflow reporting (F5)
    // =========================================================================
    await runCase(22, 'paginated catch-up reconcile (>20) and overflow reporting', async ({ caseDir, caseLogs, logger }) => {
      const ch = await createIsolatedTrialChannel({ dir: path.join(caseDir, 'ch') });
      const baseTs = Date.now();

      // Seed 24 ineligible info/response unread messages (newer) + 1 eligible task at position 25 (page 2!)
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
        const delivered = await waitFor(
          () => service.getDedupeRecord('doorbell-trial-claude', 'msg-page2-eligible')?.status === 'awaiting_reply',
        );
        assert.ok(delivered, 'Paginated catch-up must find & deliver eligible message on page 2');
        const reconcileLog = caseLogs.find((e) => e.event === 'connect_reconcile_inbox_read');
        assert.equal(reconcileLog?.pagesFetched, 2);
        assert.equal(reconcileLog?.truncated, false);
        assert.equal(reconcileLog?.count, 25);
      } finally {
        await service.stop();
      }

      // Overflow test: 45 unread messages with maxReconcilePages: 2 -> MUST log connect_reconcile_overflow!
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
        const overflowLogged = await waitFor(() =>
          caseLogs.some(
            (e) =>
              e.event === 'connect_reconcile_overflow' &&
              e.pagesFetched === 2 &&
              e.truncated === true &&
              e.totalReported === 45,
          ),
        );
        assert.ok(overflowLogged, 'Reconcile hitting page cap MUST emit connect_reconcile_overflow');
      } finally {
        await svcOvf.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 23: Paginated displaced reply lookup (>20 newer messages) (F5)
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

        // Put genuine reply earlier, then push 23 newer unrelated messages from same lane so reply is on page 2!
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

        const confirmed = await waitFor(
          () => service.getDedupeRecord('doorbell-trial-claude', 'msg-displaced-001')?.status === 'replied',
        );
        assert.ok(confirmed, 'Paginated reply lookup must locate displaced reply on page 2');
        assert.equal(
          service.getDedupeRecord('doorbell-trial-claude', 'msg-displaced-001')?.replyMessageId,
          'reply-displaced-page2',
        );
        assert.ok(
          caseLogs.some((e) => e.event === 'ring_reply_confirmed' && e.pagesFetched === 2),
        );
      } finally {
        await service.stop();
        await ch.stop();
      }
    });

    // =========================================================================
    // CASE 24: Dedupe retention & unclear tombstone preservation under age + capacity (F7)
    // =========================================================================
    await runCase(24, 'dedupe retention & unclear tombstone preservation', async ({ caseDir }) => {
      // 24a. Freshness upper bound enforced in config
      assert.throws(
        () =>
          makeConfig(caseDir, [], {
            maxMessageAgeMs: MAX_ALLOWED_MESSAGE_AGE_MS + 1,
          }),
        /maxMessageAgeMs must be between/i,
      );

      // 24b. Unclear tombstones survive 45 days AND capacity pressure (maxEntries: 4)
      const dedupePath = path.join(caseDir, 'dedupe-retention.json');
      const protectedFreshnessMs = 15 * 60 * 1000;
      const store = new DurableDedupeStore(dedupePath, {
        retentionMs: 30 * 24 * 60 * 60 * 1000,
        protectedFreshnessMs,
        maxEntries: 4,
      });

      const t0 = 1_700_000_000_000;
      store.markUnclear('default', 'doorbell-trial-claude', 'msg-unclear-forever', 'grok', 'timeout', t0);

      // Add 6 stale replied entries (older than protectedFreshnessMs relative to t1) and 3 fresh replied entries
      const t1 = t0 + 45 * 24 * 60 * 60 * 1000; // +45 days!
      for (let i = 0; i < 6; i++) {
        const staleTs = t1 - 2 * 60 * 60 * 1000 + i * 1000; // 2 hours old (> 15m freshness)
        store.markAwaitingReply('default', 'doorbell-trial-claude', `msg-stale-rep-${i}`, 'grok', staleTs);
        store.markReplied('default', 'doorbell-trial-claude', `msg-stale-rep-${i}`, `r-${i}`, staleTs);
      }
      // Now add 5 brand-new fresh replied entries at t1 (exceeds maxEntries: 4!)
      for (let i = 0; i < 5; i++) {
        store.markAwaitingReply('default', 'doorbell-trial-claude', `msg-fresh-rep-${i}`, 'grok', t1 + i);
        store.markReplied('default', 'doorbell-trial-claude', `msg-fresh-rep-${i}`, `rf-${i}`, t1 + i);
      }

      // Reload from disk to verify durable state
      const reloaded = new DurableDedupeStore(dedupePath, {
        protectedFreshnessMs,
        maxEntries: 4,
      });
      assert.equal(
        reloaded.get('default', 'doorbell-trial-claude', 'msg-unclear-forever')?.status,
        'unclear',
        'Unclear tombstone MUST NEVER be evicted by 45-day age OR capacity cap',
      );
      for (let i = 0; i < 5; i++) {
        assert.equal(
          reloaded.get('default', 'doorbell-trial-claude', `msg-fresh-rep-${i}`)?.status,
          'replied',
          'Still-fresh replied entries must NOT be evicted under capacity pressure',
        );
      }
      // Stale replied entries (> protectedFreshnessMs) WERE evicted under capacity pressure
      assert.equal(
        reloaded.get('default', 'doorbell-trial-claude', 'msg-stale-rep-0'),
        undefined,
        'Already-stale replied entries should be pruned when exceeding maxEntries',
      );
      assert.ok(store.getLastCapacityOverflowProtected() > 4, 'Soft capacity protection must be reported');
    });

    // =========================================================================
    // CASE 25: systemd unit & PrivateTmp/$HOME channel socket check (F8)
    // =========================================================================
    await runCase(25, 'systemd unit & PrivateTmp/$HOME channel socket check', async () => {
      const unitRaw = fs.readFileSync(
        path.join(ROOT_DIR, 'systemd/hythe-wsl-direct-doorbell.service'),
        'utf8',
      );
      assert.ok(unitRaw.includes('PrivateTmp=true'), 'Unit retains PrivateTmp=true');
      assert.ok(unitRaw.includes('NoNewPrivileges=true'));
      assert.ok(unitRaw.includes('no tmux typing'), 'Unit documents tmux typing removal');
      assert.ok(
        unitRaw.includes('.local/state/hythe-wsl-direct-doorbell/') && unitRaw.includes('channels/*.sock'),
        'Unit documents $HOME-based channel socket outside /tmp',
      );
      const trialCfg = exampleCfg.lanes.find((l) => l.agentId === 'doorbell-trial-claude');
      assert.ok(trialCfg?.claudeChannel?.socketPath);
      assert.ok(
        !trialCfg.claudeChannel.socketPath.startsWith('/tmp'),
        'Channel socket MUST live outside /tmp so PrivateTmp=true does not hide it',
      );
    });

    console.log(`\nALL ${results.length}/${results.length} CASES PASSED.`);
  } finally {
    await mock.stop();
    try {
      execFileSync('tmux', ['-L', TEST_SOCKET, 'kill-server'], { stdio: 'ignore' });
    } catch {
      // ignore if server already exited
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
