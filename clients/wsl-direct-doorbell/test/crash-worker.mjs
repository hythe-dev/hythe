#!/usr/bin/env node
/**
 * Isolated child-process worker for real `SIGKILL` persistence-boundary crash tests (F4).
 *
 * Modes (via --mode):
 * - `kill_in_progress`: runs DirectDoorbellService; once `in_progress` is fsync'd to disk,
 *   writes a sentinel signal file and stalls before adapter delivery finishes so the parent
 *   test can terminate this process with a genuine OS `SIGKILL`.
 * - `kill_awaiting_reply`: runs DirectDoorbellService; once `awaiting_reply` is fsync'd to disk,
 *   writes a sentinel signal file and stalls so the parent can terminate with `SIGKILL`.
 */
import fs from 'node:fs';
import { loadConfigFile } from '../dist/config.js';
import { DirectDoorbellService } from '../dist/doorbell-service.js';
import { StructuredLogger } from '../dist/logger.js';

function getArg(name) {
  const idx = process.argv.indexOf(name);
  if (idx === -1 || !process.argv[idx + 1]) {
    throw new Error(`Missing required arg ${name}`);
  }
  return process.argv[idx + 1];
}

const configPath = getArg('--config');
const mode = getArg('--mode');
const signalFile = getArg('--signal-file');
const targetMsgId = getArg('--target-msg-id');

const cfg = loadConfigFile(configPath);
const logger = new StructuredLogger({ logFile: cfg.logFile, writeToStdout: false });

const hooks = {};
if (mode === 'kill_in_progress') {
  hooks.afterMarkInProgressHook = async (_laneId, messageId) => {
    if (messageId === targetMsgId) {
      fs.writeFileSync(signalFile, `in_progress:${messageId}\n`, 'utf8');
      // Stall indefinitely so parent delivers genuine SIGKILL while in_progress is on disk.
      await new Promise(() => {});
    }
  };
} else if (mode === 'kill_awaiting_reply') {
  hooks.afterMarkAwaitingReplyHook = async (_laneId, messageId) => {
    if (messageId === targetMsgId) {
      fs.writeFileSync(signalFile, `awaiting_reply:${messageId}\n`, 'utf8');
      // Stall indefinitely so parent delivers genuine SIGKILL while awaiting_reply is on disk.
      await new Promise(() => {});
    }
  };
} else {
  throw new Error(`Unknown crash-worker mode: ${mode}`);
}

const service = new DirectDoorbellService(cfg, logger, hooks);
service.start();
