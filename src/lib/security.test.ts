import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateOpaqueSessionToken,
  getAllowedCorsOrigins,
  getSessionSecret,
  hashEdgeNodeSecret,
  hashMagicLinkToken,
  hashPassword,
  hashSessionToken,
  LoginRateLimiter,
  timingSafeCompare,
  verifyPassword,
} from './security.ts';
import { branchCondition, BranchScopeError, resolveBranchScopeSync } from './branchScope.ts';
import { sales } from '../db/schema.ts';

test('hashPassword and verifyPassword use salted scrypt and validate correctly', () => {
  const hashA = hashPassword('KasirAman123');
  const hashB = hashPassword('KasirAman123');

  assert.ok(hashA.startsWith('scrypt:'));
  assert.notEqual(hashA, hashB); // unique random salt per hash
  assert.equal(verifyPassword('KasirAman123', hashA), true);
  assert.equal(verifyPassword('Salah123', hashA), false);
  assert.equal(verifyPassword('KasirAman123', 'invalid-format'), false);
});

test('generateOpaqueSessionToken & hashSessionToken produce deterministic HMAC hashes', () => {
  const token1 = generateOpaqueSessionToken();
  const token2 = generateOpaqueSessionToken();
  assert.equal(token1.length, 64);
  assert.notEqual(token1, token2);

  const digest1 = hashSessionToken(token1);
  const digest2 = hashSessionToken(token1);
  assert.equal(digest1, digest2);
  assert.notEqual(digest1, token1);
});

test('hashMagicLinkToken stores a deterministic digest instead of the usable token', () => {
  const rawToken = generateOpaqueSessionToken();
  const digest = hashMagicLinkToken(rawToken);

  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(digest, hashMagicLinkToken(rawToken));
  assert.notEqual(digest, rawToken);
});

test('hashEdgeNodeSecret binds a credential to its individual Edge node', () => {
  const secret = 'edge-secret-at-least-thirty-two-characters';
  const first = hashEdgeNodeSecret('cabang-jakarta-01', secret);
  assert.equal(first, hashEdgeNodeSecret('cabang-jakarta-01', secret));
  assert.notEqual(first, hashEdgeNodeSecret('cabang-bandung-01', secret));
  assert.notEqual(first, hashEdgeNodeSecret('cabang-jakarta-01', `${secret}-rotated`));
});

test('getSessionSecret enforces explicit secret in production and provides stable dev fallback', () => {
  assert.throws(
    () => getSessionSecret({ NODE_ENV: 'production' }),
    /SESSION_SECRET/
  );
  const prod = getSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: 'super-strong-prod-secret-key' });
  assert.equal(prod, 'super-strong-prod-secret-key');

  const dev1 = getSessionSecret({ NODE_ENV: 'development', SQL_DB_NAME: 'pos_db' });
  const dev2 = getSessionSecret({ NODE_ENV: 'development', SQL_DB_NAME: 'pos_db' });
  assert.equal(dev1, dev2);
});

test('LoginRateLimiter locks out after maxAttempts and resets on clear', () => {
  const limiter = new LoginRateLimiter({ maxAttempts: 3, windowMs: 60000, lockoutMs: 120000 });
  const key = '127.0.0.1:kasir@toko.id';
  const t0 = 1_000_000;

  assert.equal(limiter.check(key, t0).allowed, true);
  assert.equal(limiter.recordFailure(key, t0 + 100).locked, false);
  assert.equal(limiter.recordFailure(key, t0 + 200).locked, false);

  const third = limiter.recordFailure(key, t0 + 300);
  assert.equal(third.locked, true);
  assert.equal(third.attemptsRemaining, 0);

  const blocked = limiter.check(key, t0 + 10_000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds > 0);

  // After lockout expiry it allows again
  assert.equal(limiter.check(key, t0 + 125_000).allowed, true);

  // Explicit clear unlocks immediately
  limiter.recordFailure(key, t0 + 130_000);
  limiter.clear(key);
  assert.equal(limiter.check(key, t0 + 130_500).allowed, true);
});

test('timingSafeCompare validates equal secrets in constant time and rejects mismatches', () => {
  assert.equal(timingSafeCompare('SecretPass-2026!', 'SecretPass-2026!'), true);
  assert.equal(timingSafeCompare('SecretPass-2026!', 'SecretPass-2026?'), false);
  assert.equal(timingSafeCompare('short', 'much-longer-secret'), false);
  assert.equal(timingSafeCompare('', ''), false);
  assert.equal(timingSafeCompare(undefined, 'Secret'), false);
  assert.equal(timingSafeCompare('Secret', null), false);
});

test('getAllowedCorsOrigins parses explicit allowlist without wildcards', () => {
  const origins = getAllowedCorsOrigins({
    CORS_ALLOWED_ORIGINS: 'https://pos.tokonusantara.id/, https://admin.tokonusantara.id, invalid-url',
    APP_BASE_URL: 'https://kasirkita.vercel.app/',
    VERCEL_URL: 'kasirkita-preview.vercel.app',
  });
  assert.deepEqual(origins, [
    'https://pos.tokonusantara.id',
    'https://admin.tokonusantara.id',
    'https://kasirkita.vercel.app',
    'https://kasirkita-preview.vercel.app',
  ]);
});

test('resolveBranchScopeSync enforces strict non-Owner isolation and Owner consolidated/filtered modes', () => {
  const kasir = { roleCode: 'KASIR', assignedBranchId: 2, branchId: 2 };
  const supervisor = { roleCode: 'SUPERVISOR', assignedBranchId: 3, branchId: 3 };
  const owner = { roleCode: 'OWNER', assignedBranchId: 1, branchId: 2 };

  // Non-OWNER ignores ?branchId=1 and ?branchId=ALL
  assert.deepEqual(resolveBranchScopeSync(kasir, '1'), { allBranches: false, branchId: 2 });
  assert.deepEqual(resolveBranchScopeSync(kasir, 'ALL'), { allBranches: false, branchId: 2 });
  assert.deepEqual(resolveBranchScopeSync(supervisor, 1), { allBranches: false, branchId: 3 });
  assert.deepEqual(
    resolveBranchScopeSync({ roleCode: 'DEVICE', assignedBranchId: 17, branchId: 17 }, 99),
    { allBranches: false, branchId: 17 }
  );

  // OWNER defaults to allBranches when omitted or ALL
  assert.deepEqual(resolveBranchScopeSync(owner, undefined), { allBranches: true, branchId: null });
  assert.deepEqual(resolveBranchScopeSync(owner, 'ALL'), { allBranches: true, branchId: null });
  assert.deepEqual(resolveBranchScopeSync(owner, '2'), { allBranches: false, branchId: 2 });

  // Malformed branchId rejected for OWNER
  assert.throws(() => resolveBranchScopeSync(owner, 'abc'), BranchScopeError);
  assert.throws(() => resolveBranchScopeSync(owner, '-5'), BranchScopeError);

  // branchCondition returns undefined for consolidated Owner and SQL predicate for single-branch
  assert.equal(branchCondition(sales.branchId, { allBranches: true, branchId: null }), undefined);
  assert.notEqual(branchCondition(sales.branchId, { allBranches: false, branchId: 2 }), undefined);
});
