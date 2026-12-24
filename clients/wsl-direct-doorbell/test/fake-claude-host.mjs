#!/usr/bin/env node
/**
 * Isolated fake restricted Claude host process for Rev 5 tests (NEVER starts real Claude).
 *
 * Spawned by `TrialLaneLauncher` using `process.execPath` with the exact pinned restricted
 * CLI flags in its real `/proc/<pid>/cmdline`. Immediately spawns `dist/claude-channel-server.js`
 * as its real OS child process over stdio pipes WITHOUT any protective wait for
 * `bindingRecordFile` — proving `ClaudeChannelMcpServer`'s own bounded fail-closed startup
 * barrier (R2) handles fast-host / slow-publication ordering cleanly.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';

function getFlag(name) {
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === name && i + 1 < process.argv.length) return process.argv[i + 1];
    if (process.argv[i].startsWith(`${name}=`)) return process.argv[i].slice(name.length + 1);
  }
  return '';
}

const mcpConfigPath = getFlag('--mcp-config');
const framesLog = process.env.FAKE_HOST_FRAMES_LOG || '';
const cmdFile = process.env.FAKE_HOST_CMD_FILE || '';
const stderrLog = process.env.FAKE_HOST_STDERR_LOG || '';
const handshakeMode = process.env.FAKE_HOST_HANDSHAKE || 'full'; // 'full' | 'init_only' | 'none' | 'initialized_before_init'
const skipSpawnChannel = process.env.FAKE_HOST_SKIP_CHANNEL === '1';
const surviveChannelExit = process.env.FAKE_HOST_SURVIVE_CHANNEL_EXIT === '1';

async function main() {
  if (!mcpConfigPath) {
    process.stderr.write('fake-claude-host missing --mcp-config\n');
    process.exit(2);
  }

  // Optional mode for R1/R2 failure tests where host stays alive without starting a channel server.
  if (skipSpawnChannel) {
    const keepAlive = setInterval(() => {}, 60_000);
    process.on('SIGTERM', () => {
      clearInterval(keepAlive);
      process.exit(0);
    });
    process.on('SIGINT', () => {
      clearInterval(keepAlive);
      process.exit(0);
    });
    await new Promise(() => {});
    return;
  }

  const mcpCfg = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
  const chEntry = mcpCfg?.mcpServers?.['hythe-doorbell-channel'];
  if (!chEntry || !Array.isArray(chEntry.args)) {
    process.stderr.write('fake-claude-host missing hythe-doorbell-channel in mcpConfig\n');
    process.exit(4);
  }

  // Spawn `claude-channel-server.js` IMMEDIATELY (no file wait — exercises R2 real barrier!).
  const serverScriptIdx = chEntry.args.findIndex((a) => a.endsWith('claude-channel-server.js'));
  const serverArgs = chEntry.args.slice(serverScriptIdx);

  const child = spawn(process.execPath, serverArgs, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env },
  });

  if (stderrLog) {
    child.stderr.on('data', (chunk) => {
      fs.appendFileSync(stderrLog, chunk);
    });
  }

  let outBuf = '';
  let initDone = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    outBuf += chunk;
    let idx;
    while ((idx = outBuf.indexOf('\n')) !== -1) {
      const line = outBuf.slice(0, idx).trim();
      outBuf = outBuf.slice(idx + 1);
      if (!line) continue;
      if (framesLog) {
        fs.appendFileSync(framesLog, line + '\n', 'utf8');
      }
      try {
        const msg = JSON.parse(line);
        if (msg && msg.id === 1 && msg.result && !initDone && handshakeMode === 'full') {
          initDone = true;
          child.stdin.write(
            JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
          );
        }
      } catch {
        // ignore non-json
      }
    }
  });

  if (handshakeMode === 'full' || handshakeMode === 'init_only') {
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'fake-restricted-host', version: '0.0.1' },
        },
      }) + '\n',
    );
  } else if (handshakeMode === 'initialized_before_init') {
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
    );
  }

  let processedCmdCount = 0;
  let cmdTimer = null;
  if (cmdFile) {
    cmdTimer = setInterval(() => {
      if (!fs.existsSync(cmdFile)) return;
      const lines = fs
        .readFileSync(cmdFile, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      while (processedCmdCount < lines.length) {
        const cmd = lines[processedCmdCount++];
        if (cmd.startsWith('send_raw:')) {
          child.stdin.write(cmd.slice('send_raw:'.length) + '\n');
        } else if (cmd === 'close_stdin') {
          child.stdin.end();
        } else if (cmd === 'destroy_stdout') {
          child.stdout.destroy();
        } else if (cmd === 'kill_channel') {
          child.kill('SIGKILL');
        }
      }
    }, 20);
  }

  const surviveTimer = surviveChannelExit ? setInterval(() => {}, 60_000) : null;

  const shutdown = () => {
    if (cmdTimer) clearInterval(cmdTimer);
    if (surviveTimer) clearInterval(surviveTimer);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
    setTimeout(() => process.exit(0), 50);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  child.once('exit', (code) => {
    if (cmdTimer) clearInterval(cmdTimer);
    if (stderrLog) {
      fs.appendFileSync(stderrLog, `CHILD_EXIT:${code}\n`, 'utf8');
    }
  });
}

main().catch((err) => {
  process.stderr.write(`fake-claude-host error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
