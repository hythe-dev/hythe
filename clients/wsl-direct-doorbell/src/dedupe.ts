import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readProcInfo, type FileInodeIdentity } from './launch-binding.js';
import type { DedupeRecord, DedupeStatus } from './types.js';

interface DedupeFileFormat {
  version: 2;
  entries: Record<string, DedupeRecord>;
}

export const DEFAULT_DEDUPE_MAX_ENTRIES = 10_000;
export const DEFAULT_DEDUPE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const DEFAULT_INCOMPLETE_LOCK_GRACE_MS = 1_500;

export interface ServiceInstanceLockOptions {
  /** Grace window before an unreadable/empty lock file may be treated as abandoned (default: 1500ms). */
  incompleteLockGraceMs?: number;
  /** Optional wait budget in ms when waiting for a competing live starter to finish publishing an incomplete lock (default: 2000ms). */
  acquireWaitMs?: number;
  /** Optional fs overrides for injected write/fsync failure tests. */
  fsOps?: {
    writeFileSync?: typeof fs.writeFileSync;
    fsyncSync?: typeof fs.fsyncSync;
  };
}

/**
 * Crash-safe exclusive single-instance service lock (`${dedupeFile}.lock`, mode `0600`)
 * acquired BEFORE loading `DurableDedupeStore` (M3 + V5-2).
 *
 * Crash-safe atomic publication protocol (V5-2):
 * 1. Writes the COMPLETE owner JSON `{ pid, startTimeTicks, createdAt }` to a unique private
 *    temp file (`O_CREAT|O_EXCL`, mode `0600`), calls `fsyncSync`, and closes `fd`.
 * 2. Publishes atomically via `fs.linkSync(tmpPath, lockPath)` (POSIX atomic, fails `EEXIST`
 *    if already present) and unlinks `tmpPath` in `finally` — eliminating any window where our
 *    own lock exists empty or partially written!
 * 3. If an external/crashed process left an unreadable/0-byte lock file behind:
 *    - NEVER deletes it immediately (a competing live starter might still be writing it).
 *    - Waits across `incompleteLockGraceMs`; ONLY if `(dev, ino, size, mtimeMs)` remain
 *      unchanged and unreadable past the grace window AND owned by current UID does it
 *      unlink that exact `(dev, ino)` as abandoned.
 * 4. If a complete valid lock file exists with a live `(pid, startTimeTicks)`, refuses immediately.
 * 5. `release()` unlinks ONLY the exact `(dev, ino)` created by this instance.
 */
export class ServiceInstanceLock {
  private readonly lockPath: string;
  private readonly incompleteLockGraceMs: number;
  private readonly acquireWaitMs: number;
  private readonly fsOps: ServiceInstanceLockOptions['fsOps'];
  private ownedInode: FileInodeIdentity | null = null;

  constructor(dedupeFilePath: string, opts: ServiceInstanceLockOptions = {}) {
    this.lockPath = `${path.resolve(dedupeFilePath)}.lock`;
    this.incompleteLockGraceMs = Math.max(50, opts.incompleteLockGraceMs ?? DEFAULT_INCOMPLETE_LOCK_GRACE_MS);
    this.acquireWaitMs = Math.max(
      this.incompleteLockGraceMs + 250,
      opts.acquireWaitMs ?? 2_500,
    );
    this.fsOps = opts.fsOps;
  }

  public getLockPath(): string {
    return this.lockPath;
  }

  private sleepSync(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
  }

  public acquire(): void {
    if (this.ownedInode) return;
    const dir = path.dirname(this.lockPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);

    const selfInfo = readProcInfo(process.pid);
    const payload =
      JSON.stringify({
        pid: process.pid,
        startTimeTicks: selfInfo?.startTimeTicks ?? '',
        createdAt: new Date().toISOString(),
      }) + '\n';

    const writeFn = this.fsOps?.writeFileSync ?? fs.writeFileSync;
    const fsyncFn = this.fsOps?.fsyncSync ?? fs.fsyncSync;

    // 1. Fully write and fsync owner payload into a unique private temp file FIRST (V5-2).
    const tmpPath = path.join(
      dir,
      `.svc-locktmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
    );
    let fd: number | null = null;
    let tmpInode: FileInodeIdentity;
    try {
      fd = fs.openSync(
        tmpPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600,
      );
      writeFn(fd, payload, 'utf8');
      fsyncFn(fd);
      fs.closeSync(fd);
      fd = null;
      fs.chmodSync(tmpPath, 0o600);
      const tmpStat = fs.lstatSync(tmpPath);
      tmpInode = { dev: tmpStat.dev, ino: tmpStat.ino };
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      throw err;
    }

    const myUid = typeof process.getuid === 'function' ? process.getuid() : -1;
    const deadline = Date.now() + this.acquireWaitMs;
    let observedIncomplete: {
      dev: number;
      ino: number;
      size: number;
      mtimeMs: number;
      firstSeenAt: number;
    } | null = null;

    try {
      while (true) {
        try {
          // Atomic non-overwriting publication of the ALREADY-COMPLETE lock file!
          fs.linkSync(tmpPath, this.lockPath);
          this.ownedInode = tmpInode;
          return;
        } catch (err) {
          const e = err as NodeJS.ErrnoException;
          if (e.code !== 'EEXIST') throw err;
        }

        let st: fs.Stats;
        try {
          st = fs.lstatSync(this.lockPath);
        } catch {
          observedIncomplete = null;
          continue; // disappeared concurrently
        }
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(`Refusing to start: lock path is not a regular file (${this.lockPath})`);
        }
        if (myUid !== -1 && st.uid !== myUid) {
          throw new Error(`Refusing to start: lock path is owned by another UID (${this.lockPath})`);
        }

        let parsedValid = false;
        let holderPid = -1;
        let holderTicks = '';
        try {
          const raw = fs.readFileSync(this.lockPath, 'utf8');
          if (raw.trim().length > 0) {
            const parsed = JSON.parse(raw) as { pid?: unknown; startTimeTicks?: unknown };
            if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
              holderPid = parsed.pid;
              holderTicks = typeof parsed.startTimeTicks === 'string' ? parsed.startTimeTicks : '';
              parsedValid = true;
            }
          }
        } catch {
          parsedValid = false;
        }

        if (parsedValid) {
          observedIncomplete = null;
          const holderProc = readProcInfo(holderPid);
          const isAlive =
            holderProc !== null && (!holderTicks || holderProc.startTimeTicks === holderTicks);
          if (isAlive) {
            throw new Error(
              `Another doorbell service instance is already running (PID ${holderPid}, lock ${this.lockPath})`,
            );
          }
          // Confirmed dead/reused PID -> verify exact inode before unlink.
          try {
            const recheck = fs.lstatSync(this.lockPath);
            if (recheck.dev === st.dev && recheck.ino === st.ino) {
              fs.unlinkSync(this.lockPath);
            }
          } catch {
            // another starter cleaned it
          }
          continue;
        }

        // Unreadable / empty lock file: NEVER steal immediately (live starter may be publishing it).
        const now = Date.now();
        if (
          !observedIncomplete ||
          observedIncomplete.dev !== st.dev ||
          observedIncomplete.ino !== st.ino ||
          observedIncomplete.size !== st.size ||
          observedIncomplete.mtimeMs !== st.mtimeMs
        ) {
          observedIncomplete = {
            dev: st.dev,
            ino: st.ino,
            size: st.size,
            mtimeMs: st.mtimeMs,
            firstSeenAt: now,
          };
        }

        const fileAgeMs = Math.max(now - st.mtimeMs, now - observedIncomplete.firstSeenAt);
        const unchangedAcrossGrace = now - observedIncomplete.firstSeenAt >= this.incompleteLockGraceMs;
        if (unchangedAcrossGrace && fileAgeMs >= this.incompleteLockGraceMs) {
          // Proven abandoned incomplete lock (unchanged across full grace window) -> inode-checked unlink.
          try {
            const recheck = fs.lstatSync(this.lockPath);
            if (
              recheck.dev === st.dev &&
              recheck.ino === st.ino &&
              recheck.size === st.size &&
              recheck.mtimeMs === st.mtimeMs
            ) {
              fs.unlinkSync(this.lockPath);
              observedIncomplete = null;
            }
          } catch {
            // disappeared concurrently
          }
          continue;
        }

        if (now >= deadline) {
          throw new Error(`Another doorbell service instance lock is unreadable (${this.lockPath})`);
        }
        this.sleepSync(25);
      }
    } finally {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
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
  return status === 'unclear' || status === 'in_progress' || status === 'awaiting_reply';
}

/**
 * Durable deduplication + delivery/reply state store persisted atomically to disk.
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

  /**
   * V5-1: Persists a durable suppression record when a catch-up candidate without local
   * history already has credential-proven reply evidence in Hythe (never ringed).
   */
  public markAlreadyReplied(
    tenantId: string,
    laneId: string,
    messageId: string,
    sender: string,
    replyMessageId: string,
    nowMs: number = Date.now(),
  ): DedupeRecord {
    const key = makeDedupeKey(tenantId, laneId, messageId);
    const rec: DedupeRecord = {
      key,
      tenantId,
      laneId,
      messageId,
      sender,
      status: 'replied',
      updatedAt: nowMs,
      replyMessageId,
      repliedAt: nowMs,
      reason: 'already_replied_before_catchup',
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

    for (const [key, entry] of this.entries) {
      if (!isPermanentProtectedStatus(entry.status) && entry.updatedAt < timeCutoff) {
        this.entries.delete(key);
      }
    }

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
