/**
 * Sliding-window per-lane rate limiter (default: max 6 rings/hour per lane).
 */
export class LaneRateLimiter {
  private readonly maxRings: number;
  private readonly windowMs: number;
  private readonly timestampsByLane: Map<string, number[]> = new Map();

  constructor(maxRings: number, windowMs: number) {
    this.maxRings = maxRings;
    this.windowMs = windowMs;
  }

  public canRing(laneId: string, nowMs: number = Date.now()): { allowed: boolean; count: number } {
    const recent = this.pruneAndGet(laneId, nowMs);
    return { allowed: recent.length < this.maxRings, count: recent.length };
  }

  public recordRing(laneId: string, nowMs: number = Date.now()): number {
    const recent = this.pruneAndGet(laneId, nowMs);
    recent.push(nowMs);
    this.timestampsByLane.set(laneId, recent);
    return recent.length;
  }

  private pruneAndGet(laneId: string, nowMs: number): number[] {
    const cutoff = nowMs - this.windowMs;
    const list = (this.timestampsByLane.get(laneId) ?? []).filter((ts) => ts > cutoff);
    this.timestampsByLane.set(laneId, list);
    return list;
  }
}
