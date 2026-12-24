import fs from 'node:fs';
import path from 'node:path';

interface DedupeEntry {
  laneId: string;
  deliveredAt: number;
}

interface DedupeFileFormat {
  version: 1;
  entries: Record<string, DedupeEntry>;
}

const MAX_ENTRIES = 10_000;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/**
 * Durable messageId deduplication store persisted atomically to disk.
 * Survives service restarts so already-delivered rings are never re-typed.
 */
export class DurableDedupeStore {
  private readonly filePath: string;
  private entries: Map<string, DedupeEntry> = new Map();

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    this.load();
  }

  public has(messageId: string): boolean {
    return this.entries.has(messageId);
  }

  public size(): number {
    return this.entries.size;
  }

  public markDelivered(messageId: string, laneId: string, nowMs: number = Date.now()): void {
    this.entries.set(messageId, { laneId, deliveredAt: nowMs });
    this.prune(nowMs);
    this.save();
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - RETENTION_MS;
    for (const [id, entry] of this.entries) {
      if (entry.deliveredAt < cutoff) {
        this.entries.delete(id);
      }
    }
    if (this.entries.size > MAX_ENTRIES) {
      const sorted = Array.from(this.entries.entries()).sort(
        (a, b) => a[1].deliveredAt - b[1].deliveredAt,
      );
      const dropCount = this.entries.size - MAX_ENTRIES;
      for (let i = 0; i < dropCount; i++) {
        this.entries.delete(sorted[i][0]);
      }
    }
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) return;
    const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<DedupeFileFormat>;
    if (raw && raw.entries && typeof raw.entries === 'object') {
      for (const [id, entry] of Object.entries(raw.entries)) {
        if (
          entry &&
          typeof entry.laneId === 'string' &&
          typeof entry.deliveredAt === 'number' &&
          Number.isFinite(entry.deliveredAt)
        ) {
          this.entries.set(id, { laneId: entry.laneId, deliveredAt: entry.deliveredAt });
        }
      }
    }
  }

  private save(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload: DedupeFileFormat = {
      version: 1,
      entries: Object.fromEntries(this.entries.entries()),
    };
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC, 0o600);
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
