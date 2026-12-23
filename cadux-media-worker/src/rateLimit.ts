/**
 * Isolate-local fixed-window / sliding-counter rate limiter.
 *
 * Note: Cloudflare Workers isolates do not share memory across global edge PoPs.
 * This provides immediate per-isolate burst protection with zero external dependencies
 * and must be paired with Cloudflare WAF / Edge Rate Limiting rules in production.
 */
interface BucketState {
  count: number;
  resetAtMs: number;
}

const MAX_BUCKETS = 4096;
const buckets = new Map<string, BucketState>();

export function clearRateLimitsForTest(): void {
  buckets.clear();
}

export function checkRateLimit(params: {
  key: string;
  limit: number;
  windowMs: number;
  nowMs: number;
}): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
  const { key, limit, windowMs, nowMs } = params;

  if (buckets.size >= MAX_BUCKETS) {
    for (const [k, state] of buckets.entries()) {
      if (state.resetAtMs <= nowMs) {
        buckets.delete(k);
      }
      if (buckets.size < MAX_BUCKETS * 0.75) break;
    }
    if (buckets.size >= MAX_BUCKETS) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey) buckets.delete(oldestKey);
    }
  }

  const existing = buckets.get(key);
  if (!existing || existing.resetAtMs <= nowMs) {
    buckets.set(key, { count: 1, resetAtMs: nowMs + windowMs });
    return { allowed: true, remaining: Math.max(0, limit - 1), retryAfterSeconds: 0 };
  }

  if (existing.count >= limit) {
    const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000));
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }

  existing.count += 1;
  return {
    allowed: true,
    remaining: Math.max(0, limit - existing.count),
    retryAfterSeconds: 0,
  };
}
