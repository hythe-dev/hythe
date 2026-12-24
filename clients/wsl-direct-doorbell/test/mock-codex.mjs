#!/usr/bin/env node
/**
 * Isolated fake `codex` CLI binary for testing `CodexQueueAdapter` without touching
 * any real Codex daemon, thread, or lane.
 */
import fs from 'node:fs';

const args = process.argv.slice(2);
const logFile = process.env.MOCK_CODEX_LOG || '';
const mode = process.env.MOCK_CODEX_MODE || 'ok'; // 'ok' | 'missing_thread' | 'hang' | 'fail'

if (args.includes('--resume')) {
  process.stderr.write('FORBIDDEN: --resume must never be passed by doorbell\n');
  process.exit(99);
}

if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify({ args, at: Date.now() }) + '\n', 'utf8');
}

if (mode === 'hang') {
  setTimeout(() => process.exit(0), 30_000);
} else if (mode === 'missing_thread') {
  process.stderr.write(
    'Error: failed to queue session message: thread/queue/add failed: invalid thread-store request: no rollout found for thread id (code -32603)\n',
  );
  process.exit(1);
} else if (mode === 'fail') {
  process.stderr.write('Error: daemon transport interrupted\n');
  process.exit(1);
} else {
  process.stdout.write('Queued message\n');
  process.exit(0);
}
