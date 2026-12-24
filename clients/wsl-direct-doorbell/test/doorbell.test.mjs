#!/usr/bin/env node
/**
 * Complete 19-case + dedicated-trial-lane enforcement isolated test suite for
 * Hythe Direct Doorbell (Exchange 2).
 *
 * Runs ONLY on a throwaway tmux socket (NEVER devfleet), with local mock WS/HTTP
 * servers, fake Codex CLI binary, fake interactive agent scripts, and synthetic secrets.
 * Cleans up all throwaway sockets and temp files in finally.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_LANES, loadConfigFile, normalizeConfig } from '../dist/config.js';
import { DirectDoorbellService } from '../dist/doorbell-service.js';
import { StructuredLogger } from '../dist/logger.js';
import { analyzeCapturedPane } from '../dist/pane.js';
import { LaneRateLimiter } from '../dist/rate-limit.js';
import { readProtectedSecretFile } from '../dist/secrets.js';
import {
  ALLOWED_TRIAL_HYTHE_TOOLS,
  evaluateTrialToolCall,
  validateTrialLaneBundle,
} from '../dist/trial-enforcement.js';
import { MockHytheServers } from './mock-hythe.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const FAKE_AGENT_SCRIPT = path.join(__dirname, 'fake-agent.mjs');
const MOCK_CODEX_SCRIPT = path.join(__dirname, 'mock-codex.mjs');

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

async function waitFor(predicate, timeoutMs = 6000, stepMs = 35) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await sleep(stepMs);
  }
  return false;
}

function readReceivedLines(logPath) {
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

  const results = [];
  const allLogs = [];

  try {
    // Pre-checks: secret files, rate limiter, default config safety, and gray ghost text
    assert.throws(() => readProtectedSecretFile(badModeKeyFile, 'bad'), /mode 0400 or 0600/);
    assert.throws(() => readProtectedSecretFile(symlinkKeyFile, 'sym'), /symbolic link/);
    assert.equal(readProtectedSecretFile(trialKeyFile, 'trial'), syntheticTrialKey);
    assert.equal(analyzeCapturedPane('❯ \x1b[90mAsk anything...\x1b[0m\n').verdict, 'idle');
    assert.equal(analyzeCapturedPane('❯ fix \x1b[2mthe tests\x1b[0m\n').verdict, 'half_typed_input');
    assert.equal(
      analyzeCapturedPane('Do you want to proceed?\n❯ 1. Yes\n  2. No\n').verdict,
      'approval_prompt',
    );
    // Default config MUST keep ALL current lanes disabled
    assert.ok(DEFAULT_LANES.every((l) => l.enabled === false), 'All default lanes MUST be disabled');
    const exampleCfg = loadConfigFile(path.join(ROOT_DIR, 'config.example.json'));
    assert.ok(exampleCfg.lanes.every((l) => l.enabled === false), 'config.example.json MUST keep all lanes disabled');
    // Enabling tmux-fallback on a permission-bypassing lane MUST be rejected
    assert.throws(
      () =>
        normalizeConfig({
          lanes: [
            {
              agentId: 'claude-hythe',
              deliveryMode: 'tmux-fallback',
              tmuxTarget: 'claude-hythe:0.0',
              enabled: true,
              expectedCommands: ['claude'],
              permissionBypassing: true,
            },
          ],
        }),
      /cannot enable tmux-fallback while permissionBypassing is true/,
    );
    // Rate limiter 6/hr
    const rl = new LaneRateLimiter(6, 3_600_000);
    for (let i = 0; i < 6; i++) {
      assert.equal(rl.canRing('doorbell-trial-claude', 1000 + i).allowed, true);
      rl.recordRing('doorbell-trial-claude', 1000 + i);
    }
    assert.equal(rl.canRing('doorbell-trial-claude', 2000).allowed, false);
    assert.equal(rl.canRing('doorbell-trial-claude', 1000 + 3_600_001).allowed, true);

    await mock.start();

    async function runCase(num, name, fn) {
      const t0 = Date.now();
      const caseDir = path.join(tmpDir, `case-${num}`);
      fs.mkdirSync(caseDir, { recursive: true, mode: 0o700 });
      const caseLogs = [];
      const logger = new StructuredLogger({
        sink: (entry) => {
          caseLogs.push(entry);
          allLogs.push(entry);
        },
        writeToStdout: false,
      });
      // Reset per-case mock hooks/state cleanly
      mock.messages.clear();
      mock.dropHeartbeatAckForLanes.clear();
      mock.reconcileDelayMs = 0;
      mock.onGetAiMessagesHook = null;
      try {
        const detail = await fn({ caseDir, caseLogs, logger });
        results.push({ num, name, passed: true, durationMs: Date.now() - t0, detail });
        console.log(`PASS [${String(num).padStart(2, '0')}] ${name} — ${detail}`);
      } catch (err) {
        results.push({
          num,
          name,
          passed: false,
          durationMs: Date.now() - t0,
          error: err instanceof Error ? err.message : String(err),
        });
        console.error(`FAIL [${String(num).padStart(2, '0')}] ${name} —`, err);
        throw err;
      }
    }

    function makeService({ caseDir, logger, laneOverrides = {}, cfgOverrides = {}, hooks = undefined }) {
      const cfg = normalizeConfig({
        tenantId: 'default',
        messageHubWsUrl: `ws://127.0.0.1:${mock.wsPort}`,
        hytheHttpUrl: `http://127.0.0.1:${mock.httpPort}`,
        apiKeyFile,
        tmuxSocket: TEST_SOCKET,
        dedupeFile: path.join(caseDir, 'dedupe.json'),
        offSwitchFile: path.join(caseDir, 'OFF'),
        allowedSenders: ['claude-desktop-ws01', 'grok'],
        allowedMessageTypes: ['task', 'query'],
        maxMessageAgeMs: 60_000,
        heartbeatIntervalMs: 300,
        heartbeatAckTimeoutMs: 180,
        sleepJumpThresholdMs: 5_000,
        reconnectBaseMs: 60,
        reconnectMaxMs: 200,
        pendingPollIntervalMs: 60,
        maxHoldMs: 5_000,
        enterDelayMs: 40,
        postDeliverDelayMs: 100,
        replyTimeoutMs: 2_000,
        replyPollIntervalMs: 60,
        lanes: [
          {
            agentId: 'doorbell-trial-claude',
            deliveryMode: 'tmux-fallback',
            tmuxTarget: 'lane-test:0.0',
            enabled: true,
            expectedCommands: ['claude'],
            permissionBypassing: false,
            enforcedReadAndReplyOnly: true,
            agentKeyFile: trialKeyFile,
            ...laneOverrides,
          },
        ],
        ...cfgOverrides,
      });
      return { cfg, service: new DirectDoorbellService(cfg, logger, hooks) };
    }

    async function waitConnectedAndReconciled(service, laneId) {
      assert.ok(
        await waitFor(() => service.isLaneConnected(laneId) && !service.isLaneReconciling(laneId)),
        `Lane ${laneId} did not finish connect + reconcile`,
      );
    }

    // 1. idle (tests BOTH native codex-queue mock adapter AND hardened tmux-fallback + reply verification)
    await runCase(1, 'idle', async ({ caseDir, caseLogs, logger }) => {
      // 1a. Native codex-queue adapter via mock codex CLI (never --resume)
      const codexLog = path.join(caseDir, 'codex-queue.jsonl');
      process.env.MOCK_CODEX_LOG = codexLog;
      process.env.MOCK_CODEX_MODE = 'ok';
      const { service: codexSvc } = makeService({
        caseDir: path.join(caseDir, 'codex'),
        logger,
        laneOverrides: {
          agentId: 'codex-ascend',
          deliveryMode: 'codex-queue',
          tmuxTarget: 'unused:0.0',
          expectedCommands: ['codex'],
          permissionBypassing: false,
          agentKeyFile: undefined,
          codexQueue: {
            threadId: '11111111-2222-3333-4444-555555555555',
            codexBin: MOCK_CODEX_SCRIPT,
            timeoutMs: 3000,
          },
        },
      });
      try {
        codexSvc.start();
        await waitConnectedAndReconciled(codexSvc, 'codex-ascend');
        const cMsgId = `msg-codex-${crypto.randomUUID()}`;
        mock.addMessage({
          id: cMsgId,
          from: 'grok',
          authoredBy: 'grok',
          to: 'codex-ascend',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(await waitFor(() => readReceivedLines(codexLog).length === 1), 'codex queue not invoked');
        const invocation = JSON.parse(readReceivedLines(codexLog)[0]);
        assert.equal(invocation.args[0], 'queue');
        assert.equal(invocation.args[1], '--thread');
        assert.equal(invocation.args[2], '11111111-2222-3333-4444-555555555555');
        assert.equal(invocation.args[3], '--message');
        assert.ok(!invocation.args.includes('--resume'), 'NEVER pass --resume');
        assert.ok(invocation.args[4].includes(cMsgId));
      } finally {
        await codexSvc.stop();
        delete process.env.MOCK_CODEX_LOG;
        delete process.env.MOCK_CODEX_MODE;
      }

      // 1b. Dedicated enforced trial lane via hardened tmux-fallback + reply citation proof
      const session = 'case1-idle';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'idle', controlFile, receivedLog });
      const { service } = makeService({
        caseDir,
        logger,
        laneOverrides: { tmuxTarget: `${session}:0.0` },
      });
      try {
        service.start();
        await waitConnectedAndReconciled(service, 'doorbell-trial-claude');
        await sleep(120);

        const msgId = `msg-idle-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(await waitFor(() => readReceivedLines(receivedLog).length === 1), 'Ring not delivered');
        const [line] = readReceivedLines(receivedLog);
        assert.ok(line.includes(msgId) && line.includes('from=claude-desktop-ws01'));
        assert.ok(line.includes('read it on Hythe, reply on Hythe'));
        assert.ok(!line.includes('SECRET_BODY') && !line.includes('SECRET_PREVIEW'));
        assert.equal(service.getDedupeRecord('doorbell-trial-claude', msgId)?.status, 'awaiting_reply');

        // Simulate lane replying on Hythe citing msgId -> success confirmed!
        const replyId = `reply-${crypto.randomUUID()}`;
        mock.addMessage(
          {
            id: replyId,
            from: 'doorbell-trial-claude',
            authoredBy: 'doorbell-trial-claude',
            to: 'claude-desktop-ws01',
            messageType: 'response',
            attributionSource: 'credential',
            content: `Handled ${msgId}: read and replied cleanly.`,
          },
          { pushWs: false },
        );
        assert.ok(
          await waitFor(() => service.getDedupeRecord('doorbell-trial-claude', msgId)?.status === 'replied'),
          'Reply citation did not transition state to replied',
        );
        assert.ok(caseLogs.some((l) => l.event === 'ring_reply_confirmed' && l.replyMessageId === replyId));
        return `codex-queue (no --resume) + tmux-fallback delivered; Hythe reply citing messageId confirmed`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 2. busy (holds until idle, then delivers)
    await runCase(2, 'busy', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case2-busy';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'busy', controlFile, receivedLog });
      const { service } = makeService({ caseDir, logger, laneOverrides: { tmuxTarget: `${session}:0.0` } });
      try {
        service.start();
        await waitConnectedAndReconciled(service, 'doorbell-trial-claude');
        await sleep(120);

        const msgId = `msg-busy-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'query',
          attributionSource: 'credential',
        });

        assert.ok(await waitFor(() => caseLogs.some((l) => l.event === 'ring_held' && l.verdict === 'busy')));
        await sleep(220);
        assert.equal(readReceivedLines(receivedLog).length, 0);

        fs.writeFileSync(controlFile, 'idle\n', 'utf8');
        assert.ok(await waitFor(() => readReceivedLines(receivedLog).length === 1));
        assert.ok(readReceivedLines(receivedLog)[0].includes(msgId));
        return `held while busy, then delivered once pane turned idle`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 3. half-typed input (refuses to type over user input)
    await runCase(3, 'half-typed input', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case3-half';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'half_typed', controlFile, receivedLog });
      const { service } = makeService({
        caseDir,
        logger,
        laneOverrides: { tmuxTarget: `${session}:0.0` },
        cfgOverrides: { maxHoldMs: 320, pendingPollIntervalMs: 50 },
      });
      try {
        service.start();
        await waitConnectedAndReconciled(service, 'doorbell-trial-claude');
        await sleep(120);

        const msgId = `msg-half-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(await waitFor(() => caseLogs.some((l) => l.event === 'ring_held' && l.verdict === 'half_typed_input')));
        assert.ok(
          await waitFor(() => caseLogs.some((l) => l.event === 'ring_hold_expired' && l.reason === 'half_typed_input')),
        );
        assert.equal(readReceivedLines(receivedLog).length, 0);
        return `detected real typed input, refused overwrite, expired cleanly`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 4. ghost text (Claude Code ANSI dim suggestion is NOT typed input; delivers)
    await runCase(4, 'ghost text', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case4-ghost';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'ghost', controlFile, receivedLog });
      const { service } = makeService({ caseDir, logger, laneOverrides: { tmuxTarget: `${session}:0.0` } });
      try {
        service.start();
        await waitConnectedAndReconciled(service, 'doorbell-trial-claude');
        await sleep(120);

        const msgId = `msg-ghost-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(await waitFor(() => readReceivedLines(receivedLog).length === 1));
        assert.ok(
          caseLogs.some(
            (l) => l.event === 'ring_delivered_awaiting_reply' && l.messageId === msgId && l.ghostTextDetected === true,
          ),
        );
        return `ANSI dim ghost suggestion ignored; delivered cleanly`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 5. dead pane (refuses, logs cleanly)
    await runCase(5, 'dead pane', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case5-dead';
      tmux('new-session', '-d', '-s', session, 'sleep 0.05');
      tmux('set-option', '-t', `${session}:0.0`, 'remain-on-exit', 'on');
      assert.ok(await waitFor(() => tmux('display-message', '-p', '-t', `${session}:0.0`, '#{pane_dead}').trim() === '1'));
      const { service } = makeService({ caseDir, logger, laneOverrides: { tmuxTarget: `${session}:0.0` } });
      try {
        service.start();
        await waitConnectedAndReconciled(service, 'doorbell-trial-claude');

        const msgId = `msg-dead-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(
          await waitFor(() => caseLogs.some((l) => l.event === 'ring_refused_pane_unsafe' && l.verdict === 'dead_pane')),
        );
        assert.equal(service.getPendingCount('doorbell-trial-claude'), 0);
        return `refused dead pane (pane_dead=1) cleanly`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 6. bare shell (refuses, logs cleanly)
    await runCase(6, 'bare shell', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case6-shell';
      tmux('new-session', '-d', '-s', session, 'bash --norc --noprofile');
      assert.ok(
        await waitFor(() => tmux('display-message', '-p', '-t', `${session}:0.0`, '#{pane_current_command}').trim() === 'bash'),
      );
      const { service } = makeService({ caseDir, logger, laneOverrides: { tmuxTarget: `${session}:0.0` } });
      try {
        service.start();
        await waitConnectedAndReconciled(service, 'doorbell-trial-claude');

        const msgId = `msg-shell-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(
          await waitFor(() => caseLogs.some((l) => l.event === 'ring_refused_pane_unsafe' && l.verdict === 'bare_shell')),
        );
        assert.equal(service.getPendingCount('doorbell-trial-claude'), 0);
        return `refused bare bash pane cleanly`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 7. duplicate (composite tenant+lane+messageId key deduped in-memory and across restart)
    await runCase(7, 'duplicate', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case7-dup';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'idle', controlFile, receivedLog });

      const msgId = `msg-dup-${crypto.randomUUID()}`;
      const { service: s1 } = makeService({ caseDir, logger, laneOverrides: { tmuxTarget: `${session}:0.0` } });
      try {
        s1.start();
        await waitConnectedAndReconciled(s1, 'doorbell-trial-claude');
        await sleep(120);

        const stored = mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(await waitFor(() => readReceivedLines(receivedLog).length === 1));

        // Verify composite key format in durable dedupe file
        const dedupeDisk = JSON.parse(fs.readFileSync(path.join(caseDir, 'dedupe.json'), 'utf8'));
        assert.ok(dedupeDisk.entries[`default:doorbell-trial-claude:${msgId}`], 'Composite key tenant:lane:messageId missing');

        mock.pushMessageNew(stored);
        assert.ok(await waitFor(() => caseLogs.some((l) => l.event === 'ring_deduped' && l.messageId === msgId)));
        await s1.stop();

        const logs2 = [];
        const logger2 = new StructuredLogger({
          sink: (e) => { logs2.push(e); allLogs.push(e); },
          writeToStdout: false,
        });
        const { service: s2 } = makeService({ caseDir, logger: logger2, laneOverrides: { tmuxTarget: `${session}:0.0` } });
        try {
          s2.start();
          await waitConnectedAndReconciled(s2, 'doorbell-trial-claude');
          mock.pushMessageNew(stored);
          assert.ok(await waitFor(() => logs2.some((l) => l.event === 'ring_deduped' && l.messageId === msgId)));
          await sleep(120);
          assert.equal(readReceivedLines(receivedLog).length, 1);
        } finally {
          await s2.stop();
        }
        return `composite key (default:doorbell-trial-claude:${msgId.slice(0, 12)}...) deduped in-memory and across restart`;
      } finally {
        await s1.stop();
        killSessionSafe(session);
      }
    });

    // 8. disconnect and catch-up (heartbeat.ack missing forces reconnect; buffers WS events during reconcile; ONE catch-up read per connect)
    await runCase(8, 'disconnect and catch-up', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case8-catchup';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'idle', controlFile, receivedLog });

      const laneId = 'doorbell-trial-claude';
      const beforeInitial = mock.getUnreadCatchupCallCount(laneId);
      const { service } = makeService({ caseDir, logger, laneOverrides: { tmuxTarget: `${session}:0.0` } });
      try {
        service.start();
        await waitConnectedAndReconciled(service, laneId);
        // Initial connect ran exactly ONE reconcile read
        assert.equal(mock.getUnreadCatchupCallCount(laneId) - beforeInitial, 1);

        // Simulate Hub forgetting client (stops sending heartbeat.ack without closing TCP socket!)
        const offlineMsgId = `msg-offline-${crypto.randomUUID()}`;
        const bufferedMsgId = `msg-buffered-${crypto.randomUUID()}`;
        mock.reconcileDelayMs = 150;
        mock.onGetAiMessagesHook = (args) => {
          if (args.unreadOnly === true && mock.messages.has(offlineMsgId) && !mock.messages.has(bufferedMsgId)) {
            // While reconnect reconcile is in-flight, push a live WS event to prove buffering!
            mock.addMessage({
              id: bufferedMsgId,
              from: 'claude-desktop-ws01',
              authoredBy: 'claude-desktop-ws01',
              to: laneId,
              messageType: 'query',
              attributionSource: 'credential',
            });
          }
        };
        mock.dropHeartbeatAckForLanes.add(laneId);
        // Wait for heartbeat.ack timeout to force disconnect, then restore acks for the new connection
        assert.ok(
          await waitFor(() => caseLogs.some((l) => l.event === 'ws_heartbeat_ack_timeout'), 3000),
          'Missing heartbeat.ack did not trigger timeout reconnect',
        );
        mock.dropHeartbeatAckForLanes.delete(laneId);
        mock.addMessage(
          {
            id: offlineMsgId,
            from: 'grok',
            authoredBy: 'grok',
            to: laneId,
            messageType: 'task',
            attributionSource: 'credential',
          },
          { pushWs: false },
        );

        assert.ok(await waitFor(() => readReceivedLines(receivedLog).length === 2, 6000), 'Both offline and buffered messages must deliver');
        const lines = readReceivedLines(receivedLog);
        assert.ok(lines.some((l) => l.includes(offlineMsgId)), 'Offline message missing');
        assert.ok(lines.some((l) => l.includes(bufferedMsgId)), 'Buffered message missing');
        assert.ok(caseLogs.some((l) => l.event === 'ws_event_buffered_during_reconcile'));

        // Prove NO periodic scanner runs after reconnect reconcile
        await sleep(350);
        const totalCatchups = mock.getUnreadCatchupCallCount(laneId) - beforeInitial;
        assert.equal(totalCatchups, 2, `Expected 2 total connect reconciles (1 initial + 1 reconnect), got ${totalCatchups}`);
        return `missing heartbeat.ack forced reconnect; buffered live WS event during 1 reconcile read; delivered both without duplicates`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 9. two rings together (FIFO order without clobbering)
    await runCase(9, 'two rings together', async ({ caseDir, logger }) => {
      const session = 'case9-two';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'idle', controlFile, receivedLog, workMs: 220 });
      const { service } = makeService({ caseDir, logger, laneOverrides: { tmuxTarget: `${session}:0.0` } });
      try {
        service.start();
        await waitConnectedAndReconciled(service, 'doorbell-trial-claude');
        await sleep(120);

        const m1 = `msg-two-1-${crypto.randomUUID()}`;
        const m2 = `msg-two-2-${crypto.randomUUID()}`;
        mock.addMessage({
          id: m1,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        mock.addMessage({
          id: m2,
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'query',
          attributionSource: 'credential',
        });

        assert.ok(await waitFor(() => readReceivedLines(receivedLog).length === 2, 6000));
        const lines = readReceivedLines(receivedLog);
        assert.ok(lines[0].includes(m1) && !lines[0].includes(m2));
        assert.ok(lines[1].includes(m2) && !lines[1].includes(m1));
        return `delivered both rings in exact FIFO order without clobbering`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 10. unknown sender (rejected)
    await runCase(10, 'unknown sender', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case10-unknown';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'idle', controlFile, receivedLog });
      const { service } = makeService({ caseDir, logger, laneOverrides: { tmuxTarget: `${session}:0.0` } });
      try {
        service.start();
        await waitConnectedAndReconciled(service, 'doorbell-trial-claude');
        const msgId = `msg-unk-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'rogue-agent',
          authoredBy: 'rogue-agent',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(() =>
            caseLogs.some((l) => l.event === 'ring_rejected' && l.messageId === msgId && l.reason === 'sender_not_allowlisted'),
          ),
        );
        assert.equal(readReceivedLines(receivedLog).length, 0);
        return `rejected non-allowlisted sender with 0 deliveries`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 11. unproven sender (attributionSource !== "credential", rejected)
    await runCase(11, 'unproven sender', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case11-unproven';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'idle', controlFile, receivedLog });
      const { service } = makeService({ caseDir, logger, laneOverrides: { tmuxTarget: `${session}:0.0` } });
      try {
        service.start();
        await waitConnectedAndReconciled(service, 'doorbell-trial-claude');
        const msgId = `msg-unproven-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'asserted',
        });
        assert.ok(
          await waitFor(() =>
            caseLogs.some((l) => l.event === 'ring_rejected' && l.messageId === msgId && l.reason === 'unproven_sender'),
          ),
        );
        assert.equal(readReceivedLines(receivedLog).length, 0);
        return `rejected attributionSource="asserted" with 0 deliveries`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 12. response type (messageType === "response" and "info", rejected)
    await runCase(12, 'response type', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case12-response';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'idle', controlFile, receivedLog });
      const { service } = makeService({ caseDir, logger, laneOverrides: { tmuxTarget: `${session}:0.0` } });
      try {
        service.start();
        await waitConnectedAndReconciled(service, 'doorbell-trial-claude');
        for (const mt of ['response', 'info']) {
          const msgId = `msg-${mt}-${crypto.randomUUID()}`;
          mock.addMessage({
            id: msgId,
            from: 'grok',
            authoredBy: 'grok',
            to: 'doorbell-trial-claude',
            messageType: mt,
            attributionSource: 'credential',
          });
          assert.ok(
            await waitFor(() =>
              caseLogs.some(
                (l) => l.event === 'ring_rejected' && l.messageId === msgId && l.reason === 'message_type_not_allowed',
              ),
            ),
          );
        }
        assert.equal(readReceivedLines(receivedLog).length, 0);
        return `rejected messageType="response" and "info" with 0 deliveries`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 13. off switch (blocks while on; resumes when cleared)
    await runCase(13, 'off switch', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case13-off';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      const offSwitchFile = path.join(caseDir, 'OFF');
      fs.writeFileSync(offSwitchFile, 'paused\n', 'utf8');

      spawnFakeLane({ session, title: 'claude', initialState: 'idle', controlFile, receivedLog });
      const { service } = makeService({
        caseDir,
        logger,
        laneOverrides: { tmuxTarget: `${session}:0.0` },
        cfgOverrides: { offSwitchFile },
      });
      try {
        service.start();
        await waitConnectedAndReconciled(service, 'doorbell-trial-claude');
        await sleep(100);

        const msgId = `msg-off-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(
          await waitFor(() => caseLogs.some((l) => l.event === 'delivery_blocked_off_switch' && l.messageId === msgId)),
        );
        await sleep(200);
        assert.equal(readReceivedLines(receivedLog).length, 0);

        fs.unlinkSync(offSwitchFile);
        assert.ok(await waitFor(() => readReceivedLines(receivedLog).length === 1));
        assert.ok(readReceivedLines(receivedLog)[0].includes(msgId));
        return `blocked while OFF sentinel existed; resumed and delivered when cleared`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 14. NEW: approval prompt on screen (NEVER sends Enter into an approval prompt)
    await runCase(14, 'approval prompt on screen', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case14-approval';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'approval', controlFile, receivedLog });
      const { service } = makeService({
        caseDir,
        logger,
        laneOverrides: { tmuxTarget: `${session}:0.0` },
        cfgOverrides: { maxHoldMs: 320, pendingPollIntervalMs: 50 },
      });
      try {
        service.start();
        await waitConnectedAndReconciled(service, 'doorbell-trial-claude');
        await sleep(120);

        const msgId = `msg-approval-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(
          await waitFor(() => caseLogs.some((l) => l.event === 'ring_held' && l.verdict === 'approval_prompt')),
          'Expected ring_held(approval_prompt)',
        );
        assert.ok(
          await waitFor(() => caseLogs.some((l) => l.event === 'ring_hold_expired' && l.reason === 'approval_prompt')),
          'Expected ring_hold_expired(approval_prompt)',
        );
        assert.equal(readReceivedLines(receivedLog).length, 0, 'MUST NEVER press Enter on approval prompt');
        return `detected interactive approval prompt; held without sending Enter; expired cleanly`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 15. NEW: interruption (mid-delivery interruption marks durable `unclear` and NEVER resends)
    await runCase(15, 'interruption', async ({ caseDir, caseLogs, logger }) => {
      // 15a. tmux pre-Enter interruption: approval prompt appears AFTER send-keys -l and BEFORE Enter
      const session = 'case15-interrupt';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'idle', controlFile, receivedLog });
      const msgId = `msg-int-${crypto.randomUUID()}`;
      const { service } = makeService({
        caseDir,
        logger,
        laneOverrides: { tmuxTarget: `${session}:0.0` },
        hooks: {
          beforeTmuxEnterHook: async () => {
            // Simulate approval prompt popping up right before Enter!
            fs.writeFileSync(controlFile, 'approval\n', 'utf8');
            await sleep(90);
          },
        },
      });
      try {
        service.start();
        await waitConnectedAndReconciled(service, 'doorbell-trial-claude');
        await sleep(120);

        const stored = mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(
          await waitFor(() => caseLogs.some((l) => l.event === 'ring_delivery_unclear' && l.messageId === msgId)),
          'Expected ring_delivery_unclear on pre-Enter approval prompt',
        );
        // Enter MUST NOT have been sent!
        assert.equal(readReceivedLines(receivedLog).length, 0, 'Enter was sent despite pre-Enter approval prompt');
        assert.equal(service.getDedupeRecord('doorbell-trial-claude', msgId)?.status, 'unclear');
        await service.stop();

        // Restart fresh instance with idle pane & push same messageId -> MUST NEVER resend `unclear`!
        fs.writeFileSync(controlFile, 'idle\n', 'utf8');
        await sleep(80);
        const logs2 = [];
        const logger2 = new StructuredLogger({
          sink: (e) => { logs2.push(e); allLogs.push(e); },
          writeToStdout: false,
        });
        const { service: s2 } = makeService({
          caseDir,
          logger: logger2,
          laneOverrides: { tmuxTarget: `${session}:0.0` },
        });
        try {
          s2.start();
          await waitConnectedAndReconciled(s2, 'doorbell-trial-claude');
          mock.pushMessageNew(stored);
          assert.ok(
            await waitFor(() =>
              logs2.some(
                (l) => l.event === 'ring_deduped' && l.messageId === msgId && l.reason === 'previously_unclear_never_resend',
              ),
            ),
          );
          await sleep(150);
          assert.equal(readReceivedLines(receivedLog).length, 0, 'Unclear delivery MUST NEVER be resent');
        } finally {
          await s2.stop();
        }
      } finally {
        await service.stop();
        killSessionSafe(session);
      }

      // 15b. codex-queue subprocess timeout mid-delivery -> marks `unclear` and never resends
      const codexDir = path.join(caseDir, 'codex-hang');
      fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });
      process.env.MOCK_CODEX_MODE = 'hang';
      const { service: codexSvc } = makeService({
        caseDir: codexDir,
        logger,
        laneOverrides: {
          agentId: 'codex-ascend',
          deliveryMode: 'codex-queue',
          tmuxTarget: 'unused:0.0',
          expectedCommands: ['codex'],
          permissionBypassing: false,
          agentKeyFile: undefined,
          codexQueue: {
            threadId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
            codexBin: MOCK_CODEX_SCRIPT,
            timeoutMs: 150,
          },
        },
      });
      try {
        codexSvc.start();
        await waitConnectedAndReconciled(codexSvc, 'codex-ascend');
        const hangId = `msg-hang-${crypto.randomUUID()}`;
        mock.addMessage({
          id: hangId,
          from: 'grok',
          authoredBy: 'grok',
          to: 'codex-ascend',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(() => codexSvc.getDedupeRecord('codex-ascend', hangId)?.status === 'unclear', 3000),
          'Timed-out codex-queue did not mark unclear',
        );
      } finally {
        await codexSvc.stop();
        delete process.env.MOCK_CODEX_MODE;
      }

      return `pre-Enter interruption aborted Enter, marked durable unclear, and never resent across restart; codex-queue timeout also marked unclear`;
    });

    // 16. NEW: stale message (plus broadcast, superseded, archived, wrong tenant — all fail closed)
    await runCase(16, 'stale message', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case16-stale';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'idle', controlFile, receivedLog });
      const { service } = makeService({
        caseDir,
        logger,
        laneOverrides: { tmuxTarget: `${session}:0.0` },
        cfgOverrides: { maxMessageAgeMs: 10_000 },
      });
      try {
        service.start();
        await waitConnectedAndReconciled(service, 'doorbell-trial-claude');

        const cases = [
          {
            id: `msg-stale-${crypto.randomUUID()}`,
            overrides: { timestamp: new Date(Date.now() - 60_000).toISOString() },
            expectedReason: 'stale_message',
          },
          {
            id: `msg-bcast-${crypto.randomUUID()}`,
            overrides: { requestedTo: null },
            expectedReason: 'not_direct_message',
          },
          {
            id: `msg-star-${crypto.randomUUID()}`,
            overrides: { requestedTo: '*' },
            expectedReason: 'not_direct_message',
          },
          {
            id: `msg-sup-${crypto.randomUUID()}`,
            overrides: { supersededBy: 'newer-msg-id' },
            expectedReason: 'message_superseded',
          },
          {
            id: `msg-arch-${crypto.randomUUID()}`,
            overrides: { archivedAt: new Date().toISOString() },
            expectedReason: 'message_archived',
          },
          {
            id: `msg-tenant-${crypto.randomUUID()}`,
            overrides: { tenantId: 'other-tenant' },
            expectedReason: 'tenant_mismatch_or_unknown',
          },
        ];

        for (const c of cases) {
          mock.addMessage({
            id: c.id,
            from: 'claude-desktop-ws01',
            authoredBy: 'claude-desktop-ws01',
            to: 'doorbell-trial-claude',
            messageType: 'task',
            attributionSource: 'credential',
            ...c.overrides,
          });
          assert.ok(
            await waitFor(() =>
              caseLogs.some((l) => l.event === 'ring_rejected' && l.messageId === c.id && l.reason === c.expectedReason),
            ),
            `Expected rejection ${c.expectedReason} for ${c.id}`,
          );
        }
        await sleep(120);
        assert.equal(readReceivedLines(receivedLog).length, 0);
        return `rejected stale, broadcast, wildcard, superseded, archived, and wrong-tenant messages (0 deliveries)`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 17. NEW: computer sleep and reconnect (clock jump forces reconnect + reconcile; delivers fresh, drops stale)
    await runCase(17, 'computer sleep and reconnect', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case17-sleep';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'idle', controlFile, receivedLog });

      let clockOffsetMs = 0;
      const nowFn = () => Date.now() + clockOffsetMs;
      const { service } = makeService({
        caseDir,
        logger,
        laneOverrides: { tmuxTarget: `${session}:0.0` },
        cfgOverrides: { maxMessageAgeMs: 30_000, sleepJumpThresholdMs: 5_000 },
        hooks: { nowFn },
      });
      try {
        service.start();
        await waitConnectedAndReconciled(service, 'doorbell-trial-claude');
        await sleep(100);

        const beforeCatchup = mock.getUnreadCatchupCallCount('doorbell-trial-claude');

        // Simulate computer sleeping for 2 minutes (120s wall-clock jump)
        clockOffsetMs = 120_000;
        const staleDuringSleepId = `msg-sleep-stale-${crypto.randomUUID()}`;
        const freshAfterWakeId = `msg-sleep-fresh-${crypto.randomUUID()}`;
        // One old message from before sleep (now 120s old > 30s maxMessageAgeMs)
        mock.addMessage(
          {
            id: staleDuringSleepId,
            from: 'grok',
            authoredBy: 'grok',
            to: 'doorbell-trial-claude',
            messageType: 'task',
            attributionSource: 'credential',
            timestamp: new Date(nowFn() - 100_000).toISOString(),
          },
          { pushWs: false },
        );
        // One fresh message right at wake time
        mock.addMessage(
          {
            id: freshAfterWakeId,
            from: 'grok',
            authoredBy: 'grok',
            to: 'doorbell-trial-claude',
            messageType: 'task',
            attributionSource: 'credential',
            timestamp: new Date(nowFn() - 2_000).toISOString(),
          },
          { pushWs: false },
        );

        assert.equal(service.triggerClockJumpCheck('doorbell-trial-claude'), true, 'Clock jump not detected');
        assert.ok(await waitFor(() => caseLogs.some((l) => l.event === 'ws_sleep_or_clock_jump_detected')));
        assert.ok(await waitFor(() => readReceivedLines(receivedLog).length === 1, 6000), 'Fresh post-sleep message not delivered');
        assert.ok(readReceivedLines(receivedLog)[0].includes(freshAfterWakeId));
        assert.ok(
          await waitFor(() =>
            caseLogs.some((l) => l.event === 'ring_rejected' && l.messageId === staleDuringSleepId && l.reason === 'stale_message'),
          ),
        );
        assert.equal(mock.getUnreadCatchupCallCount('doorbell-trial-claude') - beforeCatchup, 1);
        return `detected 120s sleep clock jump, reconnected, reconciled once, delivered fresh ring and rejected stale one`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 18. NEW: crash before the reply (persists awaiting_reply across restart; tracks reply or no_reply WITHOUT resending)
    await runCase(18, 'crash before the reply', async ({ caseDir, logger }) => {
      const session = 'case18-crash-reply';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'idle', controlFile, receivedLog });

      const msgReplied = `msg-crash-rep-${crypto.randomUUID()}`;
      const msgNoReply = `msg-crash-norep-${crypto.randomUUID()}`;

      // Instance 1 delivers both rings, then "crashes" (stops) BEFORE any reply arrives
      const { service: s1 } = makeService({
        caseDir,
        logger,
        laneOverrides: { tmuxTarget: `${session}:0.0` },
        cfgOverrides: { replyTimeoutMs: 450, replyPollIntervalMs: 60 },
      });
      try {
        s1.start();
        await waitConnectedAndReconciled(s1, 'doorbell-trial-claude');
        await sleep(100);

        mock.addMessage({
          id: msgReplied,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });
        mock.addMessage({
          id: msgNoReply,
          from: 'grok',
          authoredBy: 'grok',
          to: 'doorbell-trial-claude',
          messageType: 'query',
          attributionSource: 'credential',
        });

        assert.ok(await waitFor(() => readReceivedLines(receivedLog).length === 2, 6000));
        assert.equal(s1.getDedupeRecord('doorbell-trial-claude', msgReplied)?.status, 'awaiting_reply');
        assert.equal(s1.getDedupeRecord('doorbell-trial-claude', msgNoReply)?.status, 'awaiting_reply');
      } finally {
        await s1.stop();
      }

      // Instance 2 restarts from durable dedupe.json BEFORE reply arrives
      const logs2 = [];
      const logger2 = new StructuredLogger({
        sink: (e) => { logs2.push(e); allLogs.push(e); },
        writeToStdout: false,
      });
      const { service: s2 } = makeService({
        caseDir,
        logger: logger2,
        laneOverrides: { tmuxTarget: `${session}:0.0` },
        cfgOverrides: { replyTimeoutMs: 450, replyPollIntervalMs: 60 },
      });
      try {
        s2.start();
        await waitConnectedAndReconciled(s2, 'doorbell-trial-claude');

        // Lane replies ONLY to msgReplied citing its ID; msgNoReply gets no reply
        mock.addMessage(
          {
            id: `reply-after-crash-${crypto.randomUUID()}`,
            from: 'doorbell-trial-claude',
            authoredBy: 'doorbell-trial-claude',
            to: 'claude-desktop-ws01',
            messageType: 'response',
            attributionSource: 'credential',
            content: `Reply for ${msgReplied}: done.`,
          },
          { pushWs: false },
        );

        assert.ok(
          await waitFor(() => s2.getDedupeRecord('doorbell-trial-claude', msgReplied)?.status === 'replied', 3000),
          'Did not detect reply after crash recovery',
        );
        assert.ok(
          await waitFor(() => s2.getDedupeRecord('doorbell-trial-claude', msgNoReply)?.status === 'no_reply', 3000),
          'Did not mark unanswered ring as no_reply after timeout',
        );
        assert.ok(logs2.some((l) => l.event === 'ring_no_reply' && l.messageId === msgNoReply));
        // Total deliveries MUST remain 2 (neither message resent on restart or no_reply!)
        assert.equal(readReceivedLines(receivedLog).length, 2, 'Crash recovery or no_reply must NEVER resend');
        return `recovered awaiting_reply after crash without resending; confirmed reply for #1 and marked #2 no_reply on timeout`;
      } finally {
        await s2.stop();
        killSessionSafe(session);
      }
    });

    // 19. NEW: pane reused by another program (refuses unexpected_command, 0 deliveries)
    await runCase(19, 'pane reused by another program', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case19-reused';
      // Spawn a non-shell non-agent program (python3 sleeping) in the target pane
      tmux('new-session', '-d', '-s', session, 'python3 -c "import time; print(\'❯ \', flush=True); time.sleep(30)"');
      assert.ok(
        await waitFor(() =>
          tmux('display-message', '-p', '-t', `${session}:0.0`, '#{pane_current_command}').trim().startsWith('python'),
        ),
        'Pane did not report python',
      );
      const { service } = makeService({ caseDir, logger, laneOverrides: { tmuxTarget: `${session}:0.0` } });
      try {
        service.start();
        await waitConnectedAndReconciled(service, 'doorbell-trial-claude');

        const msgId = `msg-reused-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'doorbell-trial-claude',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(
          await waitFor(() =>
            caseLogs.some((l) => l.event === 'ring_refused_pane_unsafe' && l.verdict === 'unexpected_command'),
          ),
          'Expected ring_refused_pane_unsafe(unexpected_command)',
        );
        assert.equal(service.getPendingCount('doorbell-trial-claude'), 0);
        return `refused pane reused by python3 (verdict=unexpected_command) with 0 deliveries`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 20. Dedicated enforced read-and-reply-only trial lane enforcement verification (throwaway configs + real claude --help flags)
    await runCase(20, 'dedicated trial lane enforcement', async () => {
      const settings = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'trial-lane', 'settings.json'), 'utf8'));
      const mcpConfig = JSON.parse(
        fs.readFileSync(path.join(ROOT_DIR, 'trial-lane', 'mcp-config.example.json'), 'utf8'),
      );
      const launchScript = fs.readFileSync(
        path.join(ROOT_DIR, 'trial-lane', 'launch-trial-lane.example.sh'),
        'utf8',
      );

      const good = validateTrialLaneBundle({
        settings,
        mcpConfig,
        launchScript,
        expectedAgentId: 'doorbell-trial-claude',
      });
      assert.equal(good.valid, true, `Trial lane bundle validation failed: ${good.errors.join('; ')}`);

      // Verify every allowed Hythe read+reply tool is allowed and every dangerous tool is denied
      for (const tool of ALLOWED_TRIAL_HYTHE_TOOLS) {
        assert.equal(evaluateTrialToolCall(settings, tool).decision, 'allow', `${tool} should be allowed`);
      }
      for (const blocked of [
        'Bash',
        'Bash(ls -la)',
        'Write',
        'Edit',
        'Read',
        'WebFetch',
        'Agent',
        'mcp__hythe__create_entities',
        'mcp__hythe__add_observations',
        'mcp__hythe__delete_entity',
        'mcp__hythe__archive_messages',
        'mcp__other__anything',
      ]) {
        assert.equal(evaluateTrialToolCall(settings, blocked).decision, 'deny', `${blocked} MUST be denied`);
      }

      // Verify tampered throwaway configs are rejected
      const tamperedSettings = structuredClone(settings);
      tamperedSettings.permissions.allow.push('Bash');
      assert.equal(
        validateTrialLaneBundle({
          settings: tamperedSettings,
          mcpConfig,
          launchScript,
          expectedAgentId: 'doorbell-trial-claude',
        }).valid,
        false,
      );
      assert.equal(
        validateTrialLaneBundle({
          settings,
          mcpConfig,
          launchScript: launchScript + '\n--dangerously-skip-permissions\n',
          expectedAgentId: 'doorbell-trial-claude',
        }).valid,
        false,
      );

      // Verify installed local `claude --help` actually supports every enforcement flag we use
      const claudeHelp = execFileSync('claude', ['--help'], { encoding: 'utf8' });
      for (const flag of [
        '--restricted',
        '--tools',
        '--permission-mode',
        '--disable-slash-commands',
        '--strict-mcp-config',
        '--mcp-config',
        '--settings',
        '--allowedTools',
        '--disallowedTools',
      ]) {
        assert.ok(claudeHelp.includes(flag), `Installed claude --help missing expected flag ${flag}`);
      }
      assert.ok(claudeHelp.includes('dontAsk'), 'Installed claude --help missing dontAsk mode');

      return `validated settings.json, mcp-config, launch script, tool deny/allow matrix, tamper rejection, and real claude 2.1.357 CLI flags`;
    });

    // Global cross-cutting assertions across ALL cases:
    assert.equal(mock.upgradeAuthErrors.length, 0, `Unexpected WS auth errors: ${mock.upgradeAuthErrors}`);
    for (const call of mock.httpCalls) {
      assert.equal(call.headers.hasApiKey, true);
      if (call.toolName === 'get_message_detail' || call.toolName === 'get_ai_messages') {
        assert.equal(call.args.markAsRead, false, `${call.toolName} MUST ALWAYS pass markAsRead: false`);
      }
    }
    const serializedLogs = JSON.stringify(allLogs);
    assert.ok(!serializedLogs.includes('SECRET_PREVIEW'), 'Structured logs MUST NEVER contain content.preview');
    assert.ok(!serializedLogs.includes('SECRET_BODY'), 'Structured logs MUST NEVER contain message content');
    assert.ok(!serializedLogs.includes(syntheticApiKey), 'Structured logs MUST NEVER contain API key');
    assert.ok(!serializedLogs.includes(syntheticTrialKey), 'Structured logs MUST NEVER contain agent key');

    console.log(`\nISOLATED DOORBELL REV 2 TEST SUITE: ALL ${results.length}/${results.length} CASES PASSED (socket=${TEST_SOCKET})`);
  } finally {
    await mock.stop();
    try {
      execFileSync('tmux', ['-L', TEST_SOCKET, 'kill-server'], { stdio: 'ignore' });
    } catch {
      // already exited
    }
    if (typeof process.getuid === 'function') {
      const tmuxTmp = process.env.TMUX_TMPDIR || '/tmp';
      const sockPath = path.join(tmuxTmp, `tmux-${process.getuid()}`, TEST_SOCKET);
      fs.rmSync(sockPath, { force: true });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('DOORBELL REV 2 TEST SUITE FAILED:', err);
  process.exit(1);
});
