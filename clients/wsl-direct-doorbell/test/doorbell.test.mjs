#!/usr/bin/env node
/**
 * Complete 13-case isolated test suite for Hythe Direct Doorbell (WS01 WSL lanes).
 * Runs ONLY on a throwaway tmux socket (NEVER devfleet), with local mock WS/HTTP
 * servers and synthetic throwaway secrets. Cleans up all sockets and temp files.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeConfig } from '../dist/config.js';
import { DirectDoorbellService } from '../dist/doorbell-service.js';
import { StructuredLogger } from '../dist/logger.js';
import { analyzeCapturedPane } from '../dist/pane.js';
import { LaneRateLimiter } from '../dist/rate-limit.js';
import { readProtectedSecretFile } from '../dist/secrets.js';
import { MockHytheServers } from './mock-hythe.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT_SCRIPT = path.join(__dirname, 'fake-agent.mjs');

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

async function waitFor(predicate, timeoutMs = 6000, stepMs = 40) {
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
    // ignore if already dead
  }
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hythe-doorbell-test-'));
  const apiKeyFile = path.join(tmpDir, 'synthetic-api.key');
  const laneKeyFile = path.join(tmpDir, 'synthetic-lane.key');
  const badModeKeyFile = path.join(tmpDir, 'bad-mode.key');
  const symlinkKeyFile = path.join(tmpDir, 'symlink.key');

  const syntheticApiKey = 'synthetic_test_api_key_00000000000000000000000000';
  const syntheticLaneKey = `hya1_${'a'.repeat(24)}_${'B'.repeat(43)}`;

  fs.writeFileSync(apiKeyFile, syntheticApiKey + '\n', { mode: 0o600 });
  fs.chmodSync(apiKeyFile, 0o600);
  fs.writeFileSync(laneKeyFile, syntheticLaneKey + '\n', { mode: 0o400 });
  fs.chmodSync(laneKeyFile, 0o400);
  fs.writeFileSync(badModeKeyFile, syntheticApiKey + '\n', { mode: 0o644 });
  fs.chmodSync(badModeKeyFile, 0o644);
  fs.symlinkSync(apiKeyFile, symlinkKeyFile);

  const mock = new MockHytheServers({
    apiKey: syntheticApiKey,
    agentKeys: { 'claude-hythe': syntheticLaneKey },
  });

  const results = [];
  const allLogs = [];

  try {
    // Pre-check: secret file mode & symlink refusal, rate limiter (6/hr), and gray ghost text
    assert.throws(() => readProtectedSecretFile(badModeKeyFile, 'bad'), /mode 0400 or 0600/);
    assert.throws(() => readProtectedSecretFile(symlinkKeyFile, 'sym'), /symbolic link/);
    assert.equal(readProtectedSecretFile(laneKeyFile, 'lane'), syntheticLaneKey);
    assert.equal(
      analyzeCapturedPane('❯ \x1b[90mAsk anything...\x1b[0m\n').verdict,
      'idle',
    );
    assert.equal(
      analyzeCapturedPane('❯ fix \x1b[2mthe tests\x1b[0m\n').verdict,
      'half_typed_input',
    );
    const rl = new LaneRateLimiter(6, 3_600_000);
    for (let i = 0; i < 6; i++) {
      assert.equal(rl.canRing('claude-hythe', 1000 + i).allowed, true);
      rl.recordRing('claude-hythe', 1000 + i);
    }
    assert.equal(rl.canRing('claude-hythe', 2000).allowed, false);
    assert.equal(rl.canRing('claude-hythe', 1000 + 3_600_001).allowed, true);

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

    function makeService({ caseDir, logger, laneOverrides = {}, cfgOverrides = {} }) {
      const cfg = normalizeConfig({
        messageHubWsUrl: `ws://127.0.0.1:${mock.wsPort}`,
        hytheHttpUrl: `http://127.0.0.1:${mock.httpPort}`,
        apiKeyFile,
        tmuxSocket: TEST_SOCKET,
        dedupeFile: path.join(caseDir, 'dedupe.json'),
        offSwitchFile: path.join(caseDir, 'OFF'),
        allowedSenders: ['claude-desktop-ws01', 'grok'],
        allowedMessageTypes: ['task', 'query'],
        heartbeatIntervalMs: 500,
        reconnectBaseMs: 80,
        reconnectMaxMs: 250,
        pendingPollIntervalMs: 70,
        maxHoldMs: 5000,
        enterDelayMs: 40,
        postDeliverDelayMs: 120,
        lanes: [
          {
            agentId: 'claude-hythe',
            tmuxTarget: 'lane-test:0.0',
            enabled: true,
            expectedCommands: ['claude'],
            permissionBypassing: true,
            agentKeyFile: laneKeyFile,
            ...laneOverrides,
          },
        ],
        ...cfgOverrides,
      });
      return { cfg, service: new DirectDoorbellService(cfg, logger) };
    }

    // 1. idle
    await runCase(1, 'idle', async ({ caseDir, caseLogs, logger }) => {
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
        assert.ok(await waitFor(() => service.isLaneConnected('claude-hythe')), 'WS did not register');
        await sleep(150);

        const msgId = `msg-idle-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'claude-hythe',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(await waitFor(() => readReceivedLines(receivedLog).length === 1), 'Ring not delivered');
        const [line] = readReceivedLines(receivedLog);
        assert.ok(line.includes(msgId), 'Missing messageId');
        assert.ok(line.includes('from=claude-desktop-ws01'), 'Missing sender');
        assert.ok(line.includes('read it on Hythe, reply on Hythe'), 'Missing fixed instruction');
        assert.ok(line.includes('ask Tomas first'), 'Missing permission-bypassing limits');
        assert.ok(!line.includes('SECRET_BODY'), 'Leaked message body into pane');
        assert.ok(!line.includes('SECRET_PREVIEW'), 'Leaked message preview into pane');
        assert.ok(caseLogs.some((l) => l.event === 'ring_delivered' && l.messageId === msgId));
        return `delivered single line with limits; 0 body/preview leakage`;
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
      const { service } = makeService({
        caseDir,
        logger,
        laneOverrides: { tmuxTarget: `${session}:0.0` },
      });
      try {
        service.start();
        assert.ok(await waitFor(() => service.isLaneConnected('claude-hythe')));
        await sleep(150);

        const msgId = `msg-busy-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'grok',
          authoredBy: 'grok',
          to: 'claude-hythe',
          messageType: 'query',
          attributionSource: 'credential',
        });

        assert.ok(
          await waitFor(() => caseLogs.some((l) => l.event === 'ring_held' && l.verdict === 'busy')),
          'Expected ring_held(busy)',
        );
        await sleep(250);
        assert.equal(readReceivedLines(receivedLog).length, 0, 'Must NOT deliver while busy');

        // Transition fake agent to idle
        fs.writeFileSync(controlFile, 'idle\n', 'utf8');
        assert.ok(await waitFor(() => readReceivedLines(receivedLog).length === 1), 'Did not deliver after becoming idle');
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
        cfgOverrides: { maxHoldMs: 350, pendingPollIntervalMs: 60 },
      });
      try {
        service.start();
        assert.ok(await waitFor(() => service.isLaneConnected('claude-hythe')));
        await sleep(150);

        const msgId = `msg-half-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'claude-hythe',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(
          await waitFor(() => caseLogs.some((l) => l.event === 'ring_held' && l.verdict === 'half_typed_input')),
          'Expected ring_held(half_typed_input)',
        );
        assert.ok(
          await waitFor(() => caseLogs.some((l) => l.event === 'ring_hold_expired' && l.reason === 'half_typed_input')),
          'Expected ring_hold_expired(half_typed_input)',
        );
        assert.equal(readReceivedLines(receivedLog).length, 0, 'Must NEVER type over half-typed user input');
        return `detected real typed text, refused to overwrite, expired cleanly`;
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
      const { service } = makeService({
        caseDir,
        logger,
        laneOverrides: { tmuxTarget: `${session}:0.0` },
      });
      try {
        service.start();
        assert.ok(await waitFor(() => service.isLaneConnected('claude-hythe')));
        await sleep(150);

        const msgId = `msg-ghost-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'claude-hythe',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(await waitFor(() => readReceivedLines(receivedLog).length === 1), 'Ghost text should NOT block delivery');
        assert.ok(
          caseLogs.some((l) => l.event === 'ring_delivered' && l.messageId === msgId && l.ghostTextDetected === true),
          'Expected ghostTextDetected=true on delivery log',
        );
        return `ANSI dim suggestion ignored as ghost text; delivered cleanly`;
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
      assert.ok(
        await waitFor(() => tmux('display-message', '-p', '-t', `${session}:0.0`, '#{pane_dead}').trim() === '1'),
        'Pane did not become dead',
      );
      const { service } = makeService({
        caseDir,
        logger,
        laneOverrides: { tmuxTarget: `${session}:0.0` },
      });
      try {
        service.start();
        assert.ok(await waitFor(() => service.isLaneConnected('claude-hythe')));

        const msgId = `msg-dead-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'claude-hythe',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(
          await waitFor(() => caseLogs.some((l) => l.event === 'ring_refused_pane_unsafe' && l.verdict === 'dead_pane')),
          'Expected ring_refused_pane_unsafe(dead_pane)',
        );
        assert.equal(service.getPendingCount('claude-hythe'), 0);
        return `refused dead pane (pane_dead=1) and logged cleanly`;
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
        'Pane did not report bash',
      );
      const { service } = makeService({
        caseDir,
        logger,
        laneOverrides: { tmuxTarget: `${session}:0.0` },
      });
      try {
        service.start();
        assert.ok(await waitFor(() => service.isLaneConnected('claude-hythe')));

        const msgId = `msg-shell-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'grok',
          authoredBy: 'grok',
          to: 'claude-hythe',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(
          await waitFor(() => caseLogs.some((l) => l.event === 'ring_refused_pane_unsafe' && l.verdict === 'bare_shell')),
          'Expected ring_refused_pane_unsafe(bare_shell)',
        );
        assert.equal(service.getPendingCount('claude-hythe'), 0);
        return `refused bare bash pane and logged cleanly`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 7. duplicate (deduped, including across restart)
    await runCase(7, 'duplicate', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case7-dup';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'claude', initialState: 'idle', controlFile, receivedLog });

      const msgId = `msg-dup-${crypto.randomUUID()}`;
      const { service: s1 } = makeService({
        caseDir,
        logger,
        laneOverrides: { tmuxTarget: `${session}:0.0` },
      });
      try {
        s1.start();
        assert.ok(await waitFor(() => s1.isLaneConnected('claude-hythe')));
        await sleep(150);

        const stored = mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'claude-hythe',
          messageType: 'task',
          attributionSource: 'credential',
        });
        assert.ok(await waitFor(() => readReceivedLines(receivedLog).length === 1));

        // Push duplicate while running
        mock.pushMessageNew(stored);
        assert.ok(
          await waitFor(() => caseLogs.some((l) => l.event === 'ring_deduped' && l.messageId === msgId)),
        );
        await s1.stop();

        // Restart fresh service instance pointing to the same durable dedupeFile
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
          assert.ok(await waitFor(() => s2.isLaneConnected('claude-hythe')));
          mock.pushMessageNew(stored);
          assert.ok(
            await waitFor(() => logs2.some((l) => l.event === 'ring_deduped' && l.messageId === msgId)),
            'Duplicate was not deduped after restart',
          );
          await sleep(150);
          assert.equal(readReceivedLines(receivedLog).length, 1, 'Duplicate delivered more than once');
        } finally {
          await s2.stop();
        }
        return `deduped both in-memory and durably across full service restart (1 total delivery)`;
      } finally {
        await s1.stop();
        killSessionSafe(session);
      }
    });

    // 8. disconnect and catch-up (WS drops, message arrives offline, reconnect triggers ONE catch-up read and delivers)
    await runCase(8, 'disconnect and catch-up', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case8-catchup';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      spawnFakeLane({ session, title: 'codex', initialState: 'idle', controlFile, receivedLog });

      const laneId = 'codex-hythe';
      const beforeCalls = mock.getToolCallCount('get_ai_messages', laneId);
      const { service } = makeService({
        caseDir,
        logger,
        laneOverrides: {
          agentId: laneId,
          tmuxTarget: `${session}:0.0`,
          expectedCommands: ['codex'],
          agentKeyFile: undefined,
        },
      });
      try {
        service.start();
        assert.ok(await waitFor(() => service.isLaneConnected(laneId)));
        await sleep(150);
        assert.equal(mock.getToolCallCount('get_ai_messages', laneId), beforeCalls, 'No catch-up before disconnect');

        // Drop WS and enqueue offline message (pushWs: false)
        const offlineMsgId = `msg-offline-${crypto.randomUUID()}`;
        mock.forceDisconnectLane(laneId);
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

        assert.ok(
          await waitFor(() => readReceivedLines(receivedLog).length === 1, 6000),
          'Offline message not delivered after reconnect catch-up',
        );
        assert.ok(readReceivedLines(receivedLog)[0].includes(offlineMsgId));
        assert.ok(
          caseLogs.some((l) => l.event === 'ring_delivered' && l.messageId === offlineMsgId && l.source === 'catchup'),
        );

        // Wait to prove NO periodic scanner fires extra get_ai_messages calls
        await sleep(400);
        const deltaCalls = mock.getToolCallCount('get_ai_messages', laneId) - beforeCalls;
        assert.equal(deltaCalls, 1, `Expected EXACTLY 1 get_ai_messages catch-up read, got ${deltaCalls}`);
        return `reconnected, ran exactly 1 get_ai_messages catch-up read (no periodic scanner), delivered offline ring`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 9. two rings together (both delivered cleanly in order without clobbering)
    await runCase(9, 'two rings together', async ({ caseDir, logger }) => {
      const session = 'case9-two';
      const controlFile = path.join(caseDir, 'control');
      const receivedLog = path.join(caseDir, 'received.log');
      // Fake agent goes busy for 250ms on receiving ring #1 so ring #2 must wait and not clobber
      spawnFakeLane({ session, title: 'agy', initialState: 'idle', controlFile, receivedLog, workMs: 250 });

      const laneId = 'agy-hythe';
      const { service } = makeService({
        caseDir,
        logger,
        laneOverrides: {
          agentId: laneId,
          tmuxTarget: `${session}:0.0`,
          expectedCommands: ['agy'],
          agentKeyFile: undefined,
        },
      });
      try {
        service.start();
        assert.ok(await waitFor(() => service.isLaneConnected(laneId)));
        await sleep(150);

        const m1 = `msg-two-1-${crypto.randomUUID()}`;
        const m2 = `msg-two-2-${crypto.randomUUID()}`;
        mock.addMessage({
          id: m1,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: laneId,
          messageType: 'task',
          attributionSource: 'credential',
        });
        mock.addMessage({
          id: m2,
          from: 'grok',
          authoredBy: 'grok',
          to: laneId,
          messageType: 'query',
          attributionSource: 'credential',
        });

        assert.ok(await waitFor(() => readReceivedLines(receivedLog).length === 2, 6000), 'Both rings not delivered');
        const lines = readReceivedLines(receivedLog);
        assert.equal(lines.length, 2);
        assert.ok(lines[0].includes(m1) && !lines[0].includes(m2), 'Ring 1 clobbered or out of order');
        assert.ok(lines[1].includes(m2) && !lines[1].includes(m1), 'Ring 2 clobbered or out of order');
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
      const { service } = makeService({
        caseDir,
        logger,
        laneOverrides: { tmuxTarget: `${session}:0.0` },
      });
      try {
        service.start();
        assert.ok(await waitFor(() => service.isLaneConnected('claude-hythe')));
        await sleep(100);

        const msgId = `msg-unk-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'rogue-agent',
          authoredBy: 'rogue-agent',
          to: 'claude-hythe',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(
          await waitFor(() =>
            caseLogs.some((l) => l.event === 'ring_rejected' && l.messageId === msgId && l.reason === 'sender_not_allowlisted'),
          ),
        );
        await sleep(150);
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
      const { service } = makeService({
        caseDir,
        logger,
        laneOverrides: { tmuxTarget: `${session}:0.0` },
      });
      try {
        service.start();
        assert.ok(await waitFor(() => service.isLaneConnected('claude-hythe')));
        await sleep(100);

        const msgId = `msg-unproven-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'claude-hythe',
          messageType: 'task',
          attributionSource: 'asserted',
        });

        assert.ok(
          await waitFor(() =>
            caseLogs.some((l) => l.event === 'ring_rejected' && l.messageId === msgId && l.reason === 'unproven_sender'),
          ),
        );
        await sleep(150);
        assert.equal(readReceivedLines(receivedLog).length, 0);
        return `rejected attributionSource="asserted" with 0 deliveries`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 12. response type (messageType === "response", rejected)
    await runCase(12, 'response type', async ({ caseDir, caseLogs, logger }) => {
      const session = 'case12-response';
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
        assert.ok(await waitFor(() => service.isLaneConnected('claude-hythe')));
        await sleep(100);

        const msgId = `msg-resp-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'grok',
          authoredBy: 'grok',
          to: 'claude-hythe',
          messageType: 'response',
          attributionSource: 'credential',
        });

        assert.ok(
          await waitFor(() =>
            caseLogs.some((l) => l.event === 'ring_rejected' && l.messageId === msgId && l.reason === 'message_type_not_allowed'),
          ),
        );
        // Also verify messageType="info" is rejected
        const infoId = `msg-info-${crypto.randomUUID()}`;
        mock.addMessage({
          id: infoId,
          from: 'grok',
          authoredBy: 'grok',
          to: 'claude-hythe',
          messageType: 'info',
          attributionSource: 'credential',
        });
        assert.ok(
          await waitFor(() =>
            caseLogs.some((l) => l.event === 'ring_rejected' && l.messageId === infoId && l.reason === 'message_type_not_allowed'),
          ),
        );
        await sleep(150);
        assert.equal(readReceivedLines(receivedLog).length, 0);
        return `rejected messageType="response" and "info" (anti-loop gate) with 0 deliveries`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // 13. off switch (blocks delivery while on; resumes when cleared)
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
        assert.ok(await waitFor(() => service.isLaneConnected('claude-hythe')));
        await sleep(100);

        const msgId = `msg-off-${crypto.randomUUID()}`;
        mock.addMessage({
          id: msgId,
          from: 'claude-desktop-ws01',
          authoredBy: 'claude-desktop-ws01',
          to: 'claude-hythe',
          messageType: 'task',
          attributionSource: 'credential',
        });

        assert.ok(
          await waitFor(() => caseLogs.some((l) => l.event === 'delivery_blocked_off_switch' && l.messageId === msgId)),
          'Expected delivery_blocked_off_switch',
        );
        await sleep(250);
        assert.equal(readReceivedLines(receivedLog).length, 0, 'Must NOT deliver while OFF switch is present');

        // Clear off switch -> resumes and delivers
        fs.unlinkSync(offSwitchFile);
        assert.ok(await waitFor(() => readReceivedLines(receivedLog).length === 1), 'Did not resume after OFF switch cleared');
        assert.ok(readReceivedLines(receivedLog)[0].includes(msgId));
        return `blocked while OFF sentinel existed; resumed and delivered immediately when cleared`;
      } finally {
        await service.stop();
        killSessionSafe(session);
      }
    });

    // Global cross-cutting assertions across all 13 cases:
    assert.equal(mock.upgradeAuthErrors.length, 0, `Unexpected WS auth errors: ${mock.upgradeAuthErrors}`);
    for (const call of mock.httpCalls) {
      assert.equal(call.headers.hasApiKey, true, 'All MCP HTTP calls must carry x-api-key');
      if (call.toolName === 'get_message_detail' || call.toolName === 'get_ai_messages') {
        assert.equal(call.args.markAsRead, false, `${call.toolName} MUST pass markAsRead: false`);
      }
    }
    const serializedLogs = JSON.stringify(allLogs);
    assert.ok(!serializedLogs.includes('SECRET_PREVIEW'), 'Structured logs MUST NEVER contain content.preview');
    assert.ok(!serializedLogs.includes('SECRET_BODY'), 'Structured logs MUST NEVER contain message content');
    assert.ok(!serializedLogs.includes(syntheticApiKey), 'Structured logs MUST NEVER contain API key');
    assert.ok(!serializedLogs.includes(syntheticLaneKey), 'Structured logs MUST NEVER contain agent key');

    console.log(`\nISOLATED DOORBELL TEST SUITE: ALL ${results.length}/13 CASES PASSED (socket=${TEST_SOCKET})`);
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
  console.error('DOORBELL TEST SUITE FAILED:', err);
  process.exit(1);
});
