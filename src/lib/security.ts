import crypto from 'node:crypto';

export function getSessionSecret(env: NodeJS.ProcessEnv = process.env): string {
  const envSecret = env.SESSION_SECRET?.trim();
  if (envSecret && envSecret.length >= 16) {
    return envSecret;
  }
  if (env.NODE_ENV === 'production') {
    throw new Error('SESSION_SECRET wajib dikonfigurasi (minimal 16 karakter) pada mode produksi.');
  }
  // Stable dev-only key so dev server restarts do not prematurely invalidate local DB sessions.
  const devSeed = env.SQL_DB_NAME || 'kasirkita_pos_dev';
  return crypto.createHash('sha256').update(`kasirkita-dev-secret:${devSeed}`).digest('hex');
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.startsWith('scrypt:')) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3) return false;
  const [, salt, originalHex] = parts;
  if (!salt || !originalHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

export function generateOpaqueSessionToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function hashSessionToken(rawToken: string): string {
  return crypto
    .createHmac('sha256', getSessionSecret())
    .update(rawToken)
    .digest('hex');
}

export function hashMagicLinkToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

/**
 * Returns the value stored for an Edge node credential.  The raw secret never
 * needs to be stored in PostgreSQL and is tied to one node identifier, so a
 * credential copied from one branch cannot be replayed as another node.
 */
export function hashEdgeNodeSecret(nodeId: string, rawSecret: string): string {
  return crypto
    .createHmac('sha256', getSessionSecret())
    .update(`edge-node:${nodeId}:${rawSecret}`)
    .digest('hex');
}

export interface SessionTokenPayload {
  userId: number;
  email: string;
  roleCode: string;
  exp: number;
}

export function signSessionToken(
  payload: Omit<SessionTokenPayload, 'exp'>,
  ttlSeconds = 60 * 60 * 12
): string {
  const fullPayload: SessionTokenPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifySessionToken(token: string): SessionTokenPayload | null {
  if (!token || !token.includes('.')) return null;
  const [encoded, sig] = token.split('.');
  if (!encoded || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionTokenPayload;
    if (!parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export interface LoginRateLimitEntry {
  failures: number;
  firstFailureAt: number;
  lockedUntil: number;
}

export class LoginRateLimiter {
  private readonly store = new Map<string, LoginRateLimitEntry>();
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly lockoutMs: number;

  constructor(options?: { maxAttempts?: number; windowMs?: number; lockoutMs?: number }) {
    this.maxAttempts = options?.maxAttempts ?? 5;
    this.windowMs = options?.windowMs ?? 15 * 60 * 1000;
    this.lockoutMs = options?.lockoutMs ?? 15 * 60 * 1000;
  }

  check(key: string, now = Date.now()): { allowed: boolean; retryAfterSeconds: number } {
    const entry = this.store.get(key);
    if (!entry) return { allowed: true, retryAfterSeconds: 0 };

    if (entry.lockedUntil > now) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000)),
      };
    }

    if (now - entry.firstFailureAt > this.windowMs) {
      this.store.delete(key);
      return { allowed: true, retryAfterSeconds: 0 };
    }

    return { allowed: true, retryAfterSeconds: 0 };
  }

  recordFailure(key: string, now = Date.now()): { locked: boolean; attemptsRemaining: number; retryAfterSeconds: number } {
    const existing = this.store.get(key);
    if (!existing || now - existing.firstFailureAt > this.windowMs) {
      this.store.set(key, { failures: 1, firstFailureAt: now, lockedUntil: 0 });
      return {
        locked: false,
        attemptsRemaining: Math.max(0, this.maxAttempts - 1),
        retryAfterSeconds: 0,
      };
    }

    const nextFailures = existing.failures + 1;
    if (nextFailures >= this.maxAttempts) {
      const lockedUntil = now + this.lockoutMs;
      this.store.set(key, {
        failures: nextFailures,
        firstFailureAt: existing.firstFailureAt,
        lockedUntil,
      });
      return {
        locked: true,
        attemptsRemaining: 0,
        retryAfterSeconds: Math.ceil(this.lockoutMs / 1000),
      };
    }

    this.store.set(key, {
      failures: nextFailures,
      firstFailureAt: existing.firstFailureAt,
      lockedUntil: 0,
    });
    return {
      locked: false,
      attemptsRemaining: Math.max(0, this.maxAttempts - nextFailures),
      retryAfterSeconds: 0,
    };
  }

  clear(key: string): void {
    this.store.delete(key);
  }
}

export function timingSafeCompare(a: string | undefined | null, b: string | undefined | null): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false;
  }
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  const lengthMatch = a.length === b.length;
  return crypto.timingSafeEqual(digestA, digestB) && lengthMatch;
}

export function getAllowedCorsOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const origins = new Set<string>();
  const rawList = [
    env.CORS_ALLOWED_ORIGINS,
    env.APP_BASE_URL,
    env.APP_URL,
    env.VERCEL_URL ? `https://${env.VERCEL_URL}` : '',
    env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : '',
  ]
    .filter(Boolean)
    .join(',');

  for (const part of rawList.split(',')) {
    const trimmed = part.trim().replace(/\/+$/, '');
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        origins.add(parsed.origin);
      }
    } catch {
      // ignore malformed origins
    }
  }

  return Array.from(origins);
}

export function validateProductionSecurityConfig(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV === 'production') {
    getSessionSecret(env);
  }
}

