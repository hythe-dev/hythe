#!/usr/bin/env node
/**
 * Fake interactive CLI agent for isolated tmux doorbell testing.
 * Renders realistic idle, busy, half-typed, and ANSI dim ghost-text states.
 * Never touches real lanes or production secrets.
 */
import fs from 'node:fs';
import readline from 'node:readline';

function getArg(flag, fallback = '') {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1] !== undefined) return process.argv[idx + 1];
  return fallback;
}

const title = getArg('--title', 'claude');
const controlFile = getArg('--control-file', '');
const receivedLog = getArg('--received-log', '');
const workMs = Number(getArg('--work-ms', '0'));
let state = getArg('--initial-state', 'idle');

// Set /proc/<pid>/comm so tmux #{pane_current_command} reports the expected agent name.
process.title = title;

function render(currentState) {
  // Clear screen + move cursor home
  process.stdout.write('\x1b[2J\x1b[H');
  process.stdout.write(`Fake ${title} session (isolated test)\n`);
  process.stdout.write('────────────────────────────────────────\n');
  if (currentState === 'idle') {
    process.stdout.write('❯ ');
  } else if (currentState === 'ghost') {
    // Claude Code-style ANSI dim/faint ghost suggestion after the prompt glyph
    process.stdout.write('❯ \x1b[2mTry "refactor src/auth.ts"\x1b[0m\r\x1b[2C');
  } else if (currentState === 'half_typed') {
    // Real user-typed non-dim text in the input box
    process.stdout.write('❯ please check the deploy');
  } else if (currentState === 'busy') {
    process.stdout.write('⠋ Working on task... (esc to interrupt)\n');
  } else {
    process.stdout.write('❯ ');
  }
}

render(state);

let pollTimer = null;
if (controlFile) {
  pollTimer = setInterval(() => {
    try {
      if (!fs.existsSync(controlFile)) return;
      const next = fs.readFileSync(controlFile, 'utf8').trim();
      if (next && next !== state) {
        state = next;
        render(state);
      }
    } catch {
      // ignore transient read error
    }
  }, 40);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const trimmed = line.replace(/\r$/, '');
  if (!trimmed) return;
  if (receivedLog) {
    fs.appendFileSync(receivedLog, trimmed + '\n', 'utf8');
  }
  if (workMs > 0) {
    state = 'busy';
    render('busy');
    setTimeout(() => {
      state = 'idle';
      render('idle');
    }, workMs);
  } else {
    render(state === 'ghost' ? 'idle' : state);
  }
});

process.on('SIGTERM', () => {
  if (pollTimer) clearInterval(pollTimer);
  rl.close();
  process.exit(0);
});
