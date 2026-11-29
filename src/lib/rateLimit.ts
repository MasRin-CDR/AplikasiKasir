import type { Request } from 'express';
import rateLimit, { type RateLimitRequestHandler } from 'express-rate-limit';

function getClientIp(req: Request): string {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.ip || req.socket?.remoteAddress || 'unknown';
}

/**
 * Creates a rate-limiter middleware compatible with both stateful local servers
 * and stateless serverless runtimes. When UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
 * are set in production, a lightweight Redis REST store is used automatically
 * without external native dependencies; otherwise falls back cleanly to in-memory limiting.
 */
function createOptionalUpstashStore(prefix: string, windowMs: number) {
  const restUrl = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const restToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!restUrl || !restToken) {
    return undefined;
  }

  const execRedis = async (command: Array<string | number>) => {
    const res = await fetch(restUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${restToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(command),
    });
    if (!res.ok) {
      throw new Error(`Upstash Redis error: ${res.status}`);
    }
    return (await res.json()) as { result: unknown };
  };

  return {
    prefix,
    async increment(key: string) {
      const fullKey = `${prefix}:${key}`;
      const incr = await execRedis(['INCR', fullKey]);
      const totalHits = Number(incr.result) || 1;
      if (totalHits === 1) {
        await execRedis(['PEXPIRE', fullKey, windowMs]);
      }
      const pttl = await execRedis(['PTTL', fullKey]);
      const ttlMs = Math.max(1000, Number(pttl.result) || windowMs);
      return {
        totalHits,
        resetTime: new Date(Date.now() + ttlMs),
      };
    },
    async decrement(key: string) {
      const fullKey = `${prefix}:${key}`;
      await execRedis(['DECR', fullKey]).catch(() => {});
    },
    async resetKey(key: string) {
      const fullKey = `${prefix}:${key}`;
      await execRedis(['DEL', fullKey]).catch(() => {});
    },
  };
}

export function createLoginEndpointLimiter(): RateLimitRequestHandler {
  const windowMs = Number(process.env.LOGIN_RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000);
  const max = Number(process.env.LOGIN_RATE_LIMIT_MAX || 30);
  return rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => getClientIp(req),
    validate: { xForwardedForHeader: false, ip: false, keyGeneratorIpFallback: false },
    store: createOptionalUpstashStore('rl:login', windowMs),
    message: {
      error: 'Terlalu banyak percobaan login dari alamat jaringan ini. Silakan tunggu beberapa menit.',
    },
  });
}

export function createClaimOwnerRateLimiter(): RateLimitRequestHandler {
  const windowMs = Number(process.env.CLAIM_RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000);
  const max = Number(process.env.CLAIM_RATE_LIMIT_MAX || 10);
  return rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => getClientIp(req),
    validate: { xForwardedForHeader: false, ip: false, keyGeneratorIpFallback: false },
    store: createOptionalUpstashStore('rl:claim', windowMs),
    message: {
      error: 'Terlalu banyak percobaan aktivasi akun Owner. Silakan tunggu beberapa menit.',
    },
  });
}

export function createMagicLinkRateLimiter(): RateLimitRequestHandler {
  const windowMs = Number(process.env.MAGIC_LINK_RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000);
  const max = Number(process.env.MAGIC_LINK_RATE_LIMIT_MAX || 5);
  return rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => getClientIp(req),
    validate: { xForwardedForHeader: false, ip: false, keyGeneratorIpFallback: false },
    store: createOptionalUpstashStore('rl:magic-link', windowMs),
    message: {
      error: 'Terlalu banyak permintaan tautan masuk. Silakan coba lagi beberapa menit.',
    },
  });
}

export function createOpenLanRateLimiter(): RateLimitRequestHandler {
  const windowMs = 60 * 1000;
  const max = 3000;
  return rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => req.socket?.remoteAddress || 'unknown',
    validate: { xForwardedForHeader: false, ip: false, keyGeneratorIpFallback: false },
    message: {
      error: 'Terlalu banyak permintaan dari perangkat ini. Tunggu sebentar lalu coba lagi.',
    },
  });
}
