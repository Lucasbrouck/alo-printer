export interface RateLimitResult {
  allowed: boolean;
  retryAfterMs?: number;
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number
  ) {}

  consume(key: string, now = Date.now()): RateLimitResult {
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);

    if (recent.length >= this.maxRequests) {
      const oldest = recent[0]!;
      const retryAfterMs = Math.max(100, oldest + this.windowMs - now);
      this.hits.set(key, recent);
      return { allowed: false, retryAfterMs };
    }

    recent.push(now);
    this.hits.set(key, recent);
    return { allowed: true };
  }
}
