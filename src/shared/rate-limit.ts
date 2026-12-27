import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { AppError } from './errors.js';
import { redis } from './redis.js';

// Count and expiry are set together, so a crash can never leave a counter that lives forever.
redis.defineCommand('countHit', {
  numberOfKeys: 1,
  lua: `
    local count = redis.call('INCR', KEYS[1])
    if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
    return count`,
});
type CountHit = { countHit(key: string, ttlSeconds: number): Promise<number> };

const WINDOW_SECONDS = 60;

/**
 * Fixed-window limit per minute. Signed-in callers are counted by user, not by IP,
 * because a whole office (or a load test) can share one address.
 */
export function rateLimit(name: string, perMinute: number) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!config.rateLimitEnabled) return;
    const caller = request.user?.id ?? request.ip;
    const nowSeconds = Math.floor(Date.now() / 1000);
    const window = Math.floor(nowSeconds / WINDOW_SECONDS);

    let count: number;
    try {
      const key = `limit:${name}:${caller}:${window}`;
      count = await (redis as unknown as CountHit).countHit(key, WINDOW_SECONDS);
    } catch {
      return; // Redis is down. Serving the request matters more than counting it.
    }

    const resetIn = WINDOW_SECONDS - (nowSeconds % WINDOW_SECONDS);
    reply.header('X-RateLimit-Limit', perMinute);
    reply.header('X-RateLimit-Remaining', Math.max(0, perMinute - count));
    reply.header('X-RateLimit-Reset', resetIn);
    if (count > perMinute) {
      reply.header('Retry-After', resetIn);
      throw new AppError(429, 'RATE_LIMITED', `Too many requests. Try again in ${resetIn} s`, {
        limit: perMinute,
        retry_after_seconds: resetIn,
      });
    }
  };
}
