import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BARE_SHELL_COMMANDS } from './config.js';
import type { LaneConfig, PaneInspection } from './types.js';

const execFileAsync = promisify(execFile);

const ANSI_STRIP_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const SGR_TOKEN_RE = /\x1b\[([0-9;]*)m/g;

// Matches common CLI agent prompt prefixes (Claude Code `❯`, Codex `›`, generic `>`),
// optionally inside a framed input box (`│ ❯ ...`).
const PROMPT_LINE_STRIPPED_RE = /^\s*(?:[│┃]\s*)?([❯›>])(?:\s|$)/;

// Interactive approval, permission, trust, or confirmation prompts.
const APPROVAL_PROMPT_PATTERNS: RegExp[] = [
  /\bdo\s+you\s+want\s+to\s+proceed\b/i,
  /\ballow\s+once\b/i,
  /\ballow\s+for\s+this\s+session\b/i,
  /\balways\s+allow\b/i,
  /\byes,\s*allow\b/i,
  /\bapprove\s+(?:this|command|tool|edit|write|action)\b/i,
  /\bpress\s+enter\s+to\s+(?:confirm|approve|allow|proceed|continue)\b/i,
  /\besc\s+to\s+cancel\b/i,
  /\bdo\s+you\s+trust\s+(?:this\s+folder|the\s+files)\b/i,
  /\byes,\s*i\s+trust\s+this\s+folder\b/i,
  /\brun\s+this\s+command\?/i,
  /\b(?:allow|approve|deny)\s+(?:bash|shell|edit|write|tool)\b/i,
  /\[\s*[yY]\s*\/\s*[nN]\s*\]/,
  /^\s*[❯›>]?\s*1\.\s*Yes\b/i,
  /^\s*[❯›>]?\s*2\.\s*Yes,\s*(?:allow|and\s+don't\s+ask)/i,
  /^\s*3\.\s*No\b/i,
];

// Active busy indicators (spinner glyphs or live interrupt hints near the bottom of the pane).
const BUSY_PATTERNS: RegExp[] = [
  /\besc\s+to\s+interrupt\b/i,
  /\bctrl\+c\s+to\s+(?:cancel|interrupt)\b/i,
  /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/,
  /^[│┃\s]*[✳✢✶✻✽·]\s+\S+.*(?:…|\.\.\.)\s*$/,
  /^[│┃\s]*(?:Thinking|Working|Running|Generating|Executing)\s*(?:…|\.\.\.)\s*$/i,
];

const BOX_BORDER_ONLY_RE = /^\s*[─━═╭╮╰╯┌┐└┘├┤┬┴┼│┃\s]+\s*$/;
const STATUS_FOOTER_RE =
  /^\s*(?:[│┃]\s*)?(?:bypass\s+permissions|shift\+tab|accept\s+edits|plan\s+mode|auto-accept|context\s+left|\?\s+for\s+shortcuts|\/help|tokens?\b|model:)/i;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_STRIP_RE, '');
}

interface SgrState {
  dim: boolean;
  fgGray: boolean;
}

function applySgrParams(state: SgrState, rawParams: string): void {
  const parts = rawParams === '' ? [0] : rawParams.split(';').map((p) => (p === '' ? 0 : Number(p)));
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i];
    if (code === 0) {
      state.dim = false;
      state.fgGray = false;
    } else if (code === 2) {
      state.dim = true;
    } else if (code === 22) {
      state.dim = false;
    } else if (code === 90) {
      state.fgGray = true;
    } else if (code === 39 || (code >= 30 && code <= 37) || (code >= 91 && code <= 97)) {
      state.fgGray = false;
    } else if (code === 38) {
      const mode = parts[i + 1];
      if (mode === 5 && i + 2 < parts.length) {
        const colorIdx = parts[i + 2];
        state.fgGray = colorIdx === 8 || (colorIdx >= 238 && colorIdx <= 250);
        i += 2;
      } else if (mode === 2 && i + 4 < parts.length) {
        const r = parts[i + 2];
        const g = parts[i + 3];
        const b = parts[i + 4];
        const spread = Math.max(r, g, b) - Math.min(r, g, b);
        const avg = (r + g + b) / 3;
        state.fgGray = spread <= 20 && avg >= 60 && avg <= 180;
        i += 4;
      }
    }
  }
}

interface PromptTextAnalysis {
  realTypedText: string;
  ghostText: string;
}

/**
 * Parses a single ANSI-escaped prompt line starting from column 0, skipping the
 * prompt glyph (`❯`, `›`, or `>`) and optional box frame (`│`), and separates
 * real user-typed text from ANSI dim/faint or muted-gray ghost suggestions.
 */
export function parsePromptLineAnsi(ansiLine: string): PromptTextAnalysis {
  const state: SgrState = { dim: false, fgGray: false };
  const onlySgr = ansiLine.replace(
    /\x1b\[[0-9;?]*[ -/]*[@-ln-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g,
    '',
  );

  const trimmedRight = onlySgr.replace(/\s*[│┃]\s*(?:\x1b\[[0-9;]*m\s*)*$/, '');

  let seenPrompt = false;
  let realChars = '';
  let ghostChars = '';

  SGR_TOKEN_RE.lastIndex = 0;
  let idx = 0;
  while (idx < trimmedRight.length) {
    if (trimmedRight[idx] === '\x1b') {
      SGR_TOKEN_RE.lastIndex = idx;
      const m = SGR_TOKEN_RE.exec(trimmedRight);
      if (m && m.index === idx) {
        applySgrParams(state, m[1]);
        idx = SGR_TOKEN_RE.lastIndex;
        continue;
      }
    }

    const ch = trimmedRight[idx];
    idx++;

    if (!seenPrompt) {
      if (ch === '❯' || ch === '›' || ch === '>') {
        seenPrompt = true;
      }
      continue;
    }

    if (state.dim || state.fgGray) {
      ghostChars += ch;
    } else {
      realChars += ch;
    }
  }

  return {
    realTypedText: realChars.trim(),
    ghostText: ghostChars.trim(),
  };
}

export function hasApprovalPrompt(rawAnsiCapture: string): boolean {
  const nonEmpty = rawAnsiCapture
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => stripAnsi(l))
    .filter((l) => l.trim().length > 0);
  const tail = nonEmpty.slice(-14);
  for (const line of tail) {
    for (const pat of APPROVAL_PROMPT_PATTERNS) {
      if (pat.test(line)) return true;
    }
  }
  return false;
}

/**
 * Pure read-only ANSI pane classifier: classifies a captured tmux pane as
 * `idle`, `approval_prompt`, `busy`, or `half_typed_input`, distinguishing
 * ANSI dim/gray ghost text from real user-typed text.
 */
export function analyzeCapturedPane(rawAnsiCapture: string): PaneInspection {
  const rawLines = rawAnsiCapture.replace(/\r/g, '').split('\n');
  const nonEmpty: Array<{ raw: string; stripped: string }> = [];
  for (const raw of rawLines) {
    const stripped = stripAnsi(raw);
    if (stripped.trim().length > 0) {
      nonEmpty.push({ raw, stripped });
    }
  }

  if (nonEmpty.length === 0) {
    return { verdict: 'busy', detail: 'empty_pane_no_prompt' };
  }

  if (hasApprovalPrompt(rawAnsiCapture)) {
    return { verdict: 'approval_prompt', detail: 'approval_or_confirmation_prompt_detected' };
  }

  const tailWindow = nonEmpty.slice(-10);
  for (const entry of tailWindow) {
    for (const pat of BUSY_PATTERNS) {
      if (pat.test(entry.stripped)) {
        return { verdict: 'busy', detail: 'busy_indicator_detected' };
      }
    }
  }

  let promptIdxInTail = -1;
  for (let i = tailWindow.length - 1; i >= 0; i--) {
    if (PROMPT_LINE_STRIPPED_RE.test(tailWindow[i].stripped)) {
      promptIdxInTail = i;
      break;
    }
  }

  if (promptIdxInTail === -1) {
    return { verdict: 'busy', detail: 'no_idle_prompt_in_tail' };
  }

  const promptEntry = tailWindow[promptIdxInTail];
  const analysis = parsePromptLineAnsi(promptEntry.raw);
  if (analysis.realTypedText.length > 0) {
    return {
      verdict: 'half_typed_input',
      detail: 'real_typed_input_on_prompt_line',
      ghostTextDetected: analysis.ghostText.length > 0,
    };
  }

  for (let i = promptIdxInTail + 1; i < tailWindow.length; i++) {
    const line = tailWindow[i];
    if (BOX_BORDER_ONLY_RE.test(line.stripped)) break;
    if (STATUS_FOOTER_RE.test(line.stripped)) break;
    const contAnalysis = parsePromptLineAnsi('❯ ' + line.raw);
    if (contAnalysis.realTypedText.length > 0) {
      return {
        verdict: 'half_typed_input',
        detail: 'real_typed_input_on_continuation_line',
        ghostTextDetected: analysis.ghostText.length > 0 || contAnalysis.ghostText.length > 0,
      };
    }
  }

  return {
    verdict: 'idle',
    detail: analysis.ghostText.length > 0 ? 'idle_with_ghost_text' : 'idle_empty_prompt',
    ghostTextDetected: analysis.ghostText.length > 0,
  };
}

/**
 * Strictly READ-ONLY tmux pane inspector (`display-message` and `capture-pane` ONLY).
 *
 * NOTE (Rev 3 / F1): All tmux typing (`send-keys`, `Enter`, and any cancellation keystrokes)
 * has been REMOVED from this codebase because the PTY check-to-Enter race cannot be closed
 * and aborted lines remain in the terminal buffer.
 */
export class TmuxPaneInspector {
  private readonly socket: string;

  constructor(socket: string) {
    this.socket = socket;
  }

  private async runReadOnlyTmux(args: readonly string[]): Promise<string> {
    const subcommand = args[0];
    if (subcommand !== 'display-message' && subcommand !== 'capture-pane') {
      throw new Error(`Refusing non-read-only tmux subcommand: ${String(subcommand)}`);
    }
    const { stdout } = await execFileAsync('tmux', ['-L', this.socket, ...args], {
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return stdout;
  }

  public async inspectPane(lane: Pick<LaneConfig, 'tmuxTarget' | 'expectedCommands'>): Promise<PaneInspection> {
    let metaOut: string;
    try {
      metaOut = await this.runReadOnlyTmux([
        'display-message',
        '-p',
        '-t',
        lane.tmuxTarget,
        '#{pane_dead}\t#{pane_current_command}\t#{pane_in_mode}',
      ]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/can't find|no server running|not found/i.test(msg)) {
        return { verdict: 'pane_missing', detail: 'tmux_target_not_found' };
      }
      return { verdict: 'tmux_error', detail: 'tmux_inspect_failed' };
    }

    const line = metaOut.replace(/\r?\n$/, '');
    const [paneDeadRaw = '', currentCmdRaw = '', inModeRaw = '0'] = line.split('\t');
    const paneDead = paneDeadRaw.trim() !== '0';
    const command = currentCmdRaw.trim();
    const inMode = inModeRaw.trim() !== '0';

    if (paneDead) {
      return { verdict: 'dead_pane', detail: 'pane_dead_nonzero', command, paneDead: true };
    }
    if (BARE_SHELL_COMMANDS.has(command.toLowerCase())) {
      return { verdict: 'bare_shell', detail: 'pane_running_bare_shell', command, paneDead: false };
    }
    const expectedSet = new Set(lane.expectedCommands.map((c) => c.toLowerCase()));
    if (!expectedSet.has(command.toLowerCase())) {
      return {
        verdict: 'unexpected_command',
        detail: 'pane_command_not_expected',
        command,
        paneDead: false,
      };
    }
    if (inMode) {
      return { verdict: 'copy_mode', detail: 'pane_in_copy_mode', command, paneDead: false };
    }

    let captured: string;
    try {
      captured = await this.runReadOnlyTmux(['capture-pane', '-e', '-p', '-t', lane.tmuxTarget]);
    } catch {
      return { verdict: 'tmux_error', detail: 'tmux_capture_failed', command, paneDead: false };
    }

    const analysis = analyzeCapturedPane(captured);
    return {
      ...analysis,
      command,
      paneDead: false,
    };
  }
}
