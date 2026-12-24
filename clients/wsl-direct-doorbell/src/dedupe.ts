import fs from 'node:fs';
import path from 'node:path';
import type { DedupeRecord, DedupeStatus } from './types.js';

interface DedupeFileFormat {
  version: 2;
  entries: Record<string, DedupeRecord>;
}

const MAX_ENTRIES = 10_000;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export function makeDedupeKey(tenantId: string, laneId: string, messageId: string): string {
  return `${tenantId}:${laneId}:${messageId}`;
}

/**
 * Durable deduplication + delivery/reply state store persisted atomically to disk.
 * - Composite key: `${tenantId}:${laneId}:${messageId}`.
 * - Writes `in_progress` durably BEFORE attempting delivery.
 * - On restart, any leftover `in_progress` entry is promoted to `unclear` and NEVER resent.
 * - Tracks `awaiting_reply` -> `replied` | `no_reply` without ever resending.
 */
export class DurableDedupeStore {
  private readonly filePath: string;
  private entries: Map<string, DedupeRecord> = new Map();
  private unclearPromotedOnLoad = 0;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    this.load();
  }

  public size(): number {
    return this.entries.size;
  }

  public getUnclearPromotedOnLoad(): number {
    return this.unclearPromotedOnLoad;
  }

  public get(tenantId: string, laneId: string, messageId: string): DedupeRecord | undefined {
    return this.entries.get(makeDedupeKey(tenantId, laneId, messageId));
  }

  public has(tenantId: string, laneId: string, messageId: string): boolean {
    return this.entries.has(makeDedupeKey(tenantId, laneId, messageId));
  }

  public listAwaitingReply(laneId?: string): DedupeRecord[] {
    const out: DedupeRecord[] = [];
    for (const rec of this.entries.values()) {
      if (rec.status === 'awaiting_reply' && (!laneId || rec.laneId === laneId)) {
        out.push({ ...rec });
      }
    }
    return out;
  }

  public markInProgress(
    tenantId: string,
    laneId: string,
    messageId: string,
    sender: string,
    nowMs: number = Date.now(),
  ): DedupeRecord {
    const key = makeDedupeKey(tenantId, laneId, messageId);
    const rec: DedupeRecord = {
      key,
      tenantId,
      laneId,
      messageId,
      sender,
      status: 'in_progress',
      updatedAt: nowMs,
    };
    this.entries.set(key, rec);
    this.prune(nowMs);
    this.save();
    return { ...rec };
  }

  public markUnclear(
    tenantId: string,
    laneId: string,
    messageId: string,
    sender: string,
    reason: string,
    nowMs: number = Date.now(),
  ): DedupeRecord {
    const key = makeDedupeKey(tenantId, laneId, messageId);
    const existing = this.entries.get(key);
    const rec: DedupeRecord = {
      key,
      tenantId,
      laneId,
      messageId,
      sender: existing?.sender ?? sender,
      status: 'unclear',
      updatedAt: nowMs,
      reason,
    };
    this.entries.set(key, rec);
    this.prune(nowMs);
    this.save();
    return { ...rec };
  }

  public markAwaitingReply(
    tenantId: string,
    laneId: string,
    messageId: string,
    sender: string,
    nowMs: number = Date.now(),
  ): DedupeRecord {
    const key = makeDedupeKey(tenantId, laneId, messageId);
    const rec: DedupeRecord = {
      key,
      tenantId,
      laneId,
      messageId,
      sender,
      status: 'awaiting_reply',
      updatedAt: nowMs,
      deliveredAt: nowMs,
    };
    this.entries.set(key, rec);
    this.prune(nowMs);
    this.save();
    return { ...rec };
  }

  public markReplied(
    tenantId: string,
    laneId: string,
    messageId: string,
    replyMessageId: string,
    nowMs: number = Date.now(),
  ): DedupeRecord | undefined {
    const key = makeDedupeKey(tenantId, laneId, messageId);
    const existing = this.entries.get(key);
    if (!existing) return undefined;
    const rec: DedupeRecord = {
      ...existing,
      status: 'replied',
      updatedAt: nowMs,
      replyMessageId,
      repliedAt: nowMs,
    };
    this.entries.set(key, rec);
    this.save();
    return { ...rec };
  }

  public markNoReply(
    tenantId: string,
    laneId: string,
    messageId: string,
    nowMs: number = Date.now(),
  ): DedupeRecord | undefined {
    const key = makeDedupeKey(tenantId, laneId, messageId);
    const existing = this.entries.get(key);
    if (!existing) return undefined;
    const rec: DedupeRecord = {
      ...existing,
      status: 'no_reply',
      updatedAt: nowMs,
      reason: 'reply_timeout',
    };
    this.entries.set(key, rec);
    this.save();
    return { ...rec };
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - RETENTION_MS;
    for (const [key, entry] of this.entries) {
      if (entry.status !== 'awaiting_reply' && entry.updatedAt < cutoff) {
        this.entries.delete(key);
      }
    }
    if (this.entries.size > MAX_ENTRIES) {
      const sorted = Array.from(this.entries.entries())
        .filter(([, e]) => e.status !== 'awaiting_reply')
        .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      const dropCount = this.entries.size - MAX_ENTRIES;
      for (let i = 0; i < Math.min(dropCount, sorted.length); i++) {
        this.entries.delete(sorted[i][0]);
      }
    }
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) return;
    const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<DedupeFileFormat>;
    let dirty = false;
    if (raw && raw.entries && typeof raw.entries === 'object') {
      const validStatuses = new Set<DedupeStatus>([
        'in_progress',
        'unclear',
        'awaiting_reply',
        'replied',
        'no_reply',
      ]);
      for (const [key, entry] of Object.entries(raw.entries)) {
        if (
          entry &&
          typeof entry.tenantId === 'string' &&
          typeof entry.laneId === 'string' &&
          typeof entry.messageId === 'string' &&
          typeof entry.updatedAt === 'number' &&
          validStatuses.has(entry.status)
        ) {
          if (entry.status === 'in_progress') {
            // Crash mid-delivery: promote durably to unclear and NEVER auto-resend.
            this.entries.set(key, {
              ...entry,
              key,
              status: 'unclear',
              reason: 'crash_during_delivery',
              updatedAt: Date.now(),
            });
            this.unclearPromotedOnLoad++;
            dirty = true;
          } else {
            this.entries.set(key, { ...entry, key });
          }
        }
      }
    }
    if (dirty) {
      this.save();
    }
  }

  private save(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload: DedupeFileFormat = {
      version: 2,
      entries: Object.fromEntries(this.entries.entries()),
    };
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    const fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC,
      0o600,
    );
    try {
      fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, this.filePath);
    fs.chmodSync(this.filePath, 0o600);
  }
}
