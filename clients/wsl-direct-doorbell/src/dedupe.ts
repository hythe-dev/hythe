import fs from 'node:fs';
import path from 'node:path';
import { readProcInfo } from './launch-binding.js';
import type { DedupeRecord, DedupeStatus } from './types.js';

/**
 * Exclusive single-instance service lock (`${dedupeFile}.lock`, mode `0600` via `O_CREAT|O_EXCL`)
 * acquired BEFORE loading `DurableDedupeStore` (M3).
 * - Refuses a second concurrent service copy while the lock holder's `(pid, startTimeTicks)` is alive.
 * - Safely recovers a stale lock left behind by a crashed/killed service only after verifying
 *   the lock holder is dead/reused AND confirming `(dev, ino)` before unlink.
 * - `release()` removes ONLY the lock inode created by this instance.
 */
export class ServiceInstanceLock {
  private readonly lockPath: string;
  private ownedInode: { dev: number; ino: number } | null = null;

  constructor(dedupeFilePath: string) {
    this.lockPath = `${path.resolve(dedupeFilePath)}.lock`;
  }

  public getLockPath(): string {
    return this.lockPath;
  }

  public acquire(): void {
    if (this.ownedInode) return;
    const dir = path.dirname(this.lockPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);

    const selfInfo = readProcInfo(process.pid);
    const payload = JSON.stringify({
      pid: process.pid,
      startTimeTicks: selfInfo?.startTimeTicks ?? '',
      createdAt: new Date().toISOString(),
    });

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const fd = fs.openSync(
          this.lockPath,
          fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
          0o600,
        );
        try {
          fs.writeFileSync(fd, payload + '\n', 'utf8');
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        const st = fs.lstatSync(this.lockPath);
        this.ownedInode = { dev: st.dev, ino: st.ino };
        return;
      } catch (err) {
        const e = err as NodeJS.ErrnoException;
        if (e.code !== 'EEXIST') throw err;

        let st: fs.Stats;
        try {
          st = fs.lstatSync(this.lockPath);
        } catch {
          continue; // disappeared concurrently
        }
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(`Refusing to start: lock path is not a regular file (${this.lockPath})`);
        }

        let holderPid = -1;
        let holderTicks = '';
        try {
          const parsed = JSON.parse(fs.readFileSync(this.lockPath, 'utf8')) as {
            pid?: unknown;
            startTimeTicks?: unknown;
          };
          if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid)) {
            holderPid = parsed.pid;
          }
          if (typeof parsed.startTimeTicks === 'string') {
            holderTicks = parsed.startTimeTicks;
          }
        } catch {
          throw new Error(`Another doorbell service instance lock is unreadable (${this.lockPath})`);
        }

        if (holderPid > 0) {
          const holderProc = readProcInfo(holderPid);
          const isAlive =
            holderProc !== null && (!holderTicks || holderProc.startTimeTicks === holderTicks);
          if (isAlive) {
            throw new Error(
              `Another doorbell service instance is already running (PID ${holderPid}, lock ${this.lockPath})`,
            );
          }
        }

        // Confirmed stale lock (holder dead or PID reused) -> verify inode before unlink.
        const recheck = fs.lstatSync(this.lockPath);
        if (recheck.dev === st.dev && recheck.ino === st.ino) {
          try {
            fs.unlinkSync(this.lockPath);
          } catch {
            // another starter cleaned it
          }
        }
      }
    }

    throw new Error(`Failed to acquire exclusive doorbell service lock at ${this.lockPath}`);
  }

  public release(): void {
    if (!this.ownedInode) return;
    const owned = this.ownedInode;
    this.ownedInode = null;
    try {
      const st = fs.lstatSync(this.lockPath);
      if (st.isFile() && st.dev === owned.dev && st.ino === owned.ino) {
        fs.unlinkSync(this.lockPath);
      }
    } catch {
      // already removed
    }
  }
}

interface DedupeFileFormat {
  version: 2;
  entries: Record<string, DedupeRecord>;
}

export const DEFAULT_DEDUPE_MAX_ENTRIES = 10_000;
export const DEFAULT_DEDUPE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export interface DurableDedupeOptions {
  /** Minimum age before a terminal (`replied` / `no_reply`) entry may be time-pruned (default: 30d). */
  retentionMs?: number;
  /**
   * Minimum freshness protection window (`maxMessageAgeMs + maxFutureSkewMs`).
   * Even under capacity pressure (`entries.size > maxEntries`), NO entry younger than
   * `protectedFreshnessMs` may be evicted — guaranteeing a still-eligible ID can never be re-delivered.
   */
  protectedFreshnessMs?: number;
  /** Soft capacity threshold for pruning already-stale `replied` / `no_reply` entries (default: 10000). */
  maxEntries?: number;
}

export function makeDedupeKey(tenantId: string, laneId: string, messageId: string): string {
  return `${tenantId}:${laneId}:${messageId}`;
}

function isPermanentProtectedStatus(status: DedupeStatus): boolean {
  // F7 invariant: `unclear`, `in_progress`, and `awaiting_reply` tombstones are NEVER evicted
  // by age OR capacity. Only already-stale `replied` / `no_reply` entries can ever be pruned.
  return status === 'unclear' || status === 'in_progress' || status === 'awaiting_reply';
}

/**
 * Durable deduplication + delivery/reply state store persisted atomically to disk.
 * - Composite key: `${tenantId}:${laneId}:${messageId}`.
 * - Writes `in_progress` durably (`tmp` + `fsync` + `rename`, mode `0600`) BEFORE delivery.
 * - On restart, any leftover `in_progress` entry is promoted to `unclear` and NEVER resent.
 * - Retention invariant (F7):
 *   1. `unclear`, `in_progress`, and `awaiting_reply` entries are NEVER evicted by age or cap.
 *   2. `replied` and `no_reply` entries are NEVER evicted while `nowMs - updatedAt <= protectedFreshnessMs`
 *      (`maxMessageAgeMs + maxFutureSkewMs`), and time-pruning uses `Math.max(retentionMs, protectedFreshnessMs + 1d)`.
 *   3. If non-evictable entries exceed `maxEntries`, soft overflow is preserved rather than
 *      dropping a no-resend tombstone or still-eligible entry (`capacityProtectedOverflow` reports it).
 */
export class DurableDedupeStore {
  private readonly filePath: string;
  private readonly retentionMs: number;
  private readonly protectedFreshnessMs: number;
  private readonly maxEntries: number;
  private entries: Map<string, DedupeRecord> = new Map();
  private unclearPromotedOnLoad = 0;
  private lastCapacityOverflowProtected = 0;

  constructor(filePath: string, opts: DurableDedupeOptions = {}) {
    this.filePath = path.resolve(filePath);
    this.protectedFreshnessMs = Math.max(0, opts.protectedFreshnessMs ?? 960_000);
    this.retentionMs = Math.max(
      opts.retentionMs ?? DEFAULT_DEDUPE_RETENTION_MS,
      this.protectedFreshnessMs + 24 * 60 * 60 * 1000,
    );
    this.maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_DEDUPE_MAX_ENTRIES);
    this.load();
  }

  public size(): number {
    return this.entries.size;
  }

  public getUnclearPromotedOnLoad(): number {
    return this.unclearPromotedOnLoad;
  }

  public getLastCapacityOverflowProtected(): number {
    return this.lastCapacityOverflowProtected;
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

  /**
   * M4: Returns all `awaiting_reply` records PLUS `no_reply` records still within
   * `lateReplyWatchMs` of `deliveredAt` so valid late replies still upgrade to `replied`
   * without ever resending.
   */
  public listWatchableForReply(nowMs: number, lateReplyWatchMs: number, laneId?: string): DedupeRecord[] {
    const out: DedupeRecord[] = [];
    for (const rec of this.entries.values()) {
      if (laneId && rec.laneId !== laneId) continue;
      if (rec.status === 'awaiting_reply') {
        out.push({ ...rec });
      } else if (rec.status === 'no_reply') {
        const deliveredAt = rec.deliveredAt ?? rec.updatedAt;
        if (nowMs - deliveredAt <= lateReplyWatchMs) {
          out.push({ ...rec });
        }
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
    const wasNoReply = existing.status === 'no_reply';
    const rec: DedupeRecord = {
      ...existing,
      status: 'replied',
      updatedAt: nowMs,
      replyMessageId,
      repliedAt: nowMs,
      ...(wasNoReply ? { lateReply: true } : {}),
    };
    this.entries.set(key, rec);
    this.prune(nowMs);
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
    this.prune(nowMs);
    this.save();
    return { ...rec };
  }

  private prune(nowMs: number): void {
    const timeCutoff = nowMs - this.retentionMs;
    const freshnessCutoff = nowMs - this.protectedFreshnessMs;

    // 1. Time-based pruning: ONLY evict terminal `replied`/`no_reply` older than `retentionMs`.
    //    `unclear`, `in_progress`, and `awaiting_reply` are NEVER evicted.
    for (const [key, entry] of this.entries) {
      if (!isPermanentProtectedStatus(entry.status) && entry.updatedAt < timeCutoff) {
        this.entries.delete(key);
      }
    }

    // 2. Capacity pruning: ONLY evict `replied`/`no_reply` entries that are ALSO strictly older
    //    than `protectedFreshnessMs` (guaranteed to fail the freshness gate even if re-seen).
    //    Never evict `unclear` tombstones or still-fresh entries.
    if (this.entries.size > this.maxEntries) {
      const evictable = Array.from(this.entries.entries())
        .filter(([, e]) => !isPermanentProtectedStatus(e.status) && e.updatedAt < freshnessCutoff)
        .sort((a, b) => a[1].updatedAt - b[1].updatedAt);

      const dropCount = this.entries.size - this.maxEntries;
      for (let i = 0; i < Math.min(dropCount, evictable.length); i++) {
        this.entries.delete(evictable[i][0]);
      }
    }

    this.lastCapacityOverflowProtected =
      this.entries.size > this.maxEntries ? this.entries.size : 0;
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
