import fs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'info' | 'warn' | 'error';

/** Explicit allowlist of safe structured metadata keys (NEVER message content/previews/secrets). */
const ALLOWED_META_KEYS = new Set([
  'tenantId',
  'laneId',
  'tmuxTarget',
  'deliveryMode',
  'messageId',
  'replyMessageId',
  'dedupeKey',
  'sender',
  'messageType',
  'attributionSource',
  'reason',
  'verdict',
  'detail',
  'command',
  'paneDead',
  'ghostTextDetected',
  'attempt',
  'delayMs',
  'jumpMs',
  'pendingCount',
  'bufferedCount',
  'source',
  'stage',
  'code',
  'status',
  'count',
  'pagesFetched',
  'truncated',
  'totalReported',
  'protectedCount',
  'maxEntries',
  'ringsInWindow',
  'maxRings',
  'offSwitchFile',
  'dedupeCount',
  'unclearPromoted',
  'awaitingReplyCount',
  'enabledLanes',
  'error',
]);

export interface StructuredLogEntry {
  ts: string;
  level: LogLevel;
  event: string;
  [key: string]: unknown;
}

export class StructuredLogger {
  private readonly logFile?: string;
  private readonly sink?: (entry: StructuredLogEntry) => void;
  private readonly writeToStdout: boolean;

  constructor(options: {
    logFile?: string;
    sink?: (entry: StructuredLogEntry) => void;
    writeToStdout?: boolean;
  } = {}) {
    this.logFile = options.logFile;
    this.sink = options.sink;
    this.writeToStdout = options.writeToStdout ?? !options.sink;
    if (this.logFile) {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true, mode: 0o700 });
    }
  }

  public log(level: LogLevel, event: string, meta: Record<string, unknown> = {}): void {
    const safe: StructuredLogEntry = {
      ts: new Date().toISOString(),
      level,
      event,
    };
    for (const [k, v] of Object.entries(meta)) {
      if (!ALLOWED_META_KEYS.has(k) || v === undefined) continue;
      safe[k] = sanitizeValue(v);
    }
    const line = JSON.stringify(safe);
    if (this.sink) {
      this.sink(safe);
    }
    if (this.writeToStdout) {
      process.stdout.write(line + '\n');
    }
    if (this.logFile) {
      try {
        fs.appendFileSync(this.logFile, line + '\n', { encoding: 'utf8', mode: 0o600 });
      } catch {
        // Logging failures must not crash the doorbell service.
      }
    }
  }

  public info(event: string, meta?: Record<string, unknown>): void {
    this.log('info', event, meta);
  }

  public warn(event: string, meta?: Record<string, unknown>): void {
    this.log('warn', event, meta);
  }

  public error(event: string, meta?: Record<string, unknown>): void {
    this.log('error', event, meta);
  }
}

function sanitizeValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return value
      .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
      .replace(/hya1_[a-f0-9]{24}_[A-Za-z0-9_-]{43}/g, '[REDACTED_AGENT_KEY]')
      .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, 'Bearer [REDACTED]')
      .slice(0, 240);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map(sanitizeValue);
  }
  return value;
}
