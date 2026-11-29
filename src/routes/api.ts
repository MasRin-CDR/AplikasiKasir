import express, { Request, Response } from 'express';
import crypto from 'node:crypto';
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  auditLogs,
  authMagicLinks,
  branches,
  businesses,
  businessSettings,
  branchProductPricing,
  categories,
  cloudMasterOutbox,
  edgeNodes,
  expenses,
  incomeRecords,
  inventory,
  invoices,
  payments,
  permissions,
  priceHistory,
  productBarcodes,
  productImages,
  productAttributeDefinitions,
  productVariants,
  products,
  rolePermissions,
  roles,
  saleItems,
  sales,
  sessions,
  stockMovements,
  syncInbox,
  syncOutbox,
  syncCursors,
  syncConflicts,
  syncDevices,
  units,
  users,
} from '../db/schema.ts';
import { clearDemoData, ensureSystemBootstrap, seedDemoDataInternal } from '../db/seed.ts';
import {
  hashEdgeNodeSecret,
  hashMagicLinkToken,
  hashPassword,
  LoginRateLimiter,
  timingSafeCompare,
  verifyPassword,
} from '../lib/security.ts';
import {
  BranchScope,
  BranchScopeError,
  branchCondition,
  resolveBranchScope,
  resolveWriteBranchId,
} from '../lib/branchScope.ts';
import {
  createClaimOwnerRateLimiter,
  createLoginEndpointLimiter,
  createMagicLinkRateLimiter,
} from '../lib/rateLimit.ts';
import {
  AuthRequest,
  clearSessionCookie,
  createDbSession,
  extractSessionToken,
  isDeviceActor,
  loadUserWithPermissions,
  requireAnyPermission,
  requireEnabledAuth,
  requireAuth,
  requirePermission,
  requireUserAccount,
  resolveDeviceAccessActor,
  revokeDbSession,
} from '../middleware/auth.ts';
import {
  calculateCartTotals,
  calculateFinancialSummary,
  calculatePaymentSummary,
  DateRangePreset,
  generateInvoiceNumber,
  resolveDateRange,
} from '../utils/posMath.ts';
import { broadcastRealtime } from '../lib/realtime.ts';
import { getAuthMode } from '../lib/accessMode.ts';
import { resolveEdgeDeploymentIds } from '../lib/edgeDeployment.ts';

export const apiRouter = express.Router();

const loginEndpointLimiter = createLoginEndpointLimiter();
const claimOwnerLimiter = createClaimOwnerRateLimiter();
const magicLinkLimiter = createMagicLinkRateLimiter();

const accountLoginLimiter = new LoginRateLimiter({
  maxAttempts: 5,
  windowMs: 15 * 60 * 1000,
  lockoutMs: 15 * 60 * 1000,
});

const ipLoginLimiter = new LoginRateLimiter({
  maxAttempts: 25,
  windowMs: 15 * 60 * 1000,
  lockoutMs: 15 * 60 * 1000,
});

function getClientIp(req: Request): string {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.ip || 'unknown';
}

function sanitizeError(res: Response, status: number, message: string, err?: unknown) {
  if (err instanceof BranchScopeError) {
    return res.status(err.status).json({ error: err.message });
  }
  if (err) console.error(message, err);
  return res.status(status).json({ error: message });
}

async function writeAuditLog(params: {
  branchId?: number | null;
  userId?: number | null;
  userName?: string;
  userRole?: string;
  action: string;
  entityType: string;
  entityId?: string | number;
  summary: string;
  beforeJson?: Record<string, unknown> | null;
  afterJson?: Record<string, unknown> | null;
}) {
  await db.insert(auditLogs).values({
    branchId: params.branchId ?? null,
    userId: params.userId ?? null,
    userName: params.userName || 'Sistem',
    userRole: params.userRole || 'SYSTEM',
    action: params.action,
    entityType: params.entityType,
    entityId: String(params.entityId ?? ''),
    summary: params.summary,
    beforeJson: params.beforeJson ?? null,
    afterJson: params.afterJson ?? null,
  });
}

type ApiTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function enqueueEdgeEvent(
  tx: ApiTransaction,
  branchId: number,
  entityType: string,
  payload: Record<string, unknown>,
  mutationId = crypto.randomUUID(),
  actor?: AuthRequest['actor']
) {
  const hasEdgeBranchConfig = Boolean(process.env.BRANCH_ID?.trim() || process.env.EDGE_BRANCH_ID?.trim());
  if (!hasEdgeBranchConfig) return;
  let edgeBranchId: number;
  if (process.env.EDGE_BRANCH_ID?.trim()) {
    edgeBranchId = Number(process.env.EDGE_BRANCH_ID);
    if (!Number.isInteger(edgeBranchId) || edgeBranchId <= 0) {
      throw new Error('EDGE_BRANCH_ID harus berupa ID cabang numerik yang valid.');
    }
  } else if (getAuthMode() === 'disabled' && isDeviceActor(actor)) {
    edgeBranchId = actor.branchId;
  } else {
    edgeBranchId = (await resolveEdgeDeploymentIds()).branchId;
  }
  if (edgeBranchId !== branchId) return;
  const originNodeId = normalizeEdgeNodeId(process.env.EDGE_NODE_ID);
  if (!originNodeId) throw new Error('EDGE_NODE_ID must be configured before accepting offline changes.');
  const [branch] = await tx.select({ businessId: branches.businessId })
    .from(branches).where(eq(branches.id, branchId)).limit(1);
  if (!branch) throw new Error('Edge branch business ownership is missing.');
  const [event] = await tx.insert(syncOutbox).values({
    businessId: branch.businessId,
    branchId,
    originNodeId,
    mutationId,
    entityType,
    eventVersion: 1,
    payloadJson: payload,
  }).returning({ id: syncOutbox.id });
  await tx.update(syncOutbox).set({ sequence: event.id }).where(eq(syncOutbox.id, event.id));
}

async function getBranchSettings(branchId: number) {
  const [branchRow] = await db
    .select()
    .from(businessSettings)
    .where(eq(businessSettings.branchId, branchId))
    .limit(1);
  return branchRow || null;
}

async function getMainBranchDefaultSettings() {
  const rows = await db
    .select({ settings: businessSettings })
    .from(businessSettings)
    .innerJoin(branches, eq(businessSettings.branchId, branches.id))
    .orderBy(desc(branches.isMain), branches.id)
    .limit(1);
  return rows[0]?.settings || null;
}

type MagicLinkEmailConfig = {
  apiKey: string;
  from: string;
  appOrigin: string;
};

function isMagicLinkEmailConfigured(): boolean {
  return Boolean(
    process.env.RESEND_API_KEY?.trim() &&
    process.env.EMAIL_FROM?.trim() &&
    process.env.APP_BASE_URL?.trim()
  );
}

function getMagicLinkEmailConfig(): MagicLinkEmailConfig {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.EMAIL_FROM?.trim();
  const appBaseUrl = process.env.APP_BASE_URL?.trim();
  if (!apiKey || !from || !appBaseUrl) {
    throw new Error('RESEND_API_KEY, EMAIL_FROM, dan APP_BASE_URL wajib dikonfigurasi untuk login tautan email.');
  }

  const parsedUrl = new URL(appBaseUrl);
  if (
    (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') ||
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.pathname !== '/' ||
    parsedUrl.search ||
    parsedUrl.hash ||
    (process.env.NODE_ENV === 'production' && parsedUrl.protocol !== 'https:')
  ) {
    throw new Error('APP_BASE_URL harus berupa origin HTTPS yang valid pada production.');
  }

  return { apiKey, from, appOrigin: parsedUrl.origin };
}

// ---------------------------------------------------------------------------
// AUTH, PERSISTENT SESSIONS & BRANCH CONTEXT
// ---------------------------------------------------------------------------

apiRouter.get('/auth/status', async (req, res) => {
  try {
    await ensureSystemBootstrap();
    if (getAuthMode() === 'disabled') {
      if (!req.headers['x-pos-device-id']) {
        return res.json({
          authMode: 'disabled',
          accessMode: 'OPEN_LAN',
          authenticated: false,
          needsDeviceIdentity: true,
        });
      }
      const actor = await resolveDeviceAccessActor(req);
      if (!actor) {
        return res.status(403).json({
          authMode: 'disabled',
          authenticated: false,
          error: 'Perangkat tidak terikat pada konfigurasi cabang Edge yang aktif.',
        });
      }
      const settings = (await getBranchSettings(actor.branchId)) || (await getMainBranchDefaultSettings());
      return res.json({
        authMode: 'disabled',
        accessMode: 'OPEN_LAN',
        authenticated: false,
        actor,
        settings,
        storeName: settings?.storeName || actor.branchName,
        appName: settings?.appName || 'KasirKita POS',
        logoUrl: settings?.logoUrl || '',
        primaryColor: settings?.primaryColor || '#059669',
      });
    }

    const ownerRole = (await db.select().from(roles).where(eq(roles.code, 'OWNER')).limit(1))[0];
    const ownerUsers = ownerRole
      ? await db
          .select({ id: users.id, passwordHash: users.passwordHash })
          .from(users)
          .where(eq(users.roleId, ownerRole.id))
      : [];

    const hasClaimedOwner = ownerUsers.some((u) => Boolean(u.passwordHash));
    const hasEnvPasscode = Boolean(process.env.ADMIN_PASSCODE && process.env.ADMIN_PASSCODE.trim().length > 0);
    const primaryAdminEmail = process.env.PRIMARY_ADMIN_EMAIL?.trim().toLowerCase() || '';
    const hasPrimaryAdminEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(primaryAdminEmail);
    const magicLinkEnabled = isMagicLinkEmailConfigured();
    const magicOwnerBootstrapEnabled = hasPrimaryAdminEmail && magicLinkEnabled;
    const defaultSettings = await getMainBranchDefaultSettings();

    let authenticatedUser = null;
    let activeSettings = defaultSettings;
    const { rawToken } = extractSessionToken(req);
    if (rawToken) {
      const { hashSessionToken } = await import('../lib/security.ts');
      const tokenHash = hashSessionToken(rawToken);
      const { gt } = await import('drizzle-orm');
      const sessionRows = await db
        .select()
        .from(sessions)
        .where(and(eq(sessions.tokenHash, tokenHash), isNull(sessions.revokedAt), gt(sessions.expiresAt, new Date())))
        .limit(1);
      if (sessionRows[0]) {
        authenticatedUser = await loadUserWithPermissions(sessionRows[0].userId, sessionRows[0].branchId);
        if (authenticatedUser) {
          activeSettings = (await getBranchSettings(authenticatedUser.branchId)) || defaultSettings;
        }
      }
    }

    return res.json({
      authenticated: Boolean(authenticatedUser),
      user: authenticatedUser,
      settings: authenticatedUser ? activeSettings : undefined,
      // Initial setup requires either the legacy activation secret or a verified email bootstrap.
      needsInitialSetup: !hasClaimedOwner && (hasEnvPasscode || magicOwnerBootstrapEnabled),
      hasEnvPasscode,
      magicLinkEnabled,
      magicOwnerBootstrapEnabled,
      storeName: activeSettings?.storeName || 'Toko Nusantara',
      appName: activeSettings?.appName || 'KasirKita POS',
      logoUrl: activeSettings?.logoUrl || '',
      primaryColor: activeSettings?.primaryColor || '#059669',
    });
  } catch (err) {
    if (getAuthMode() === 'disabled') {
      console.error('Gagal memuat status direct access pada Edge.', err);
      return res.status(503).json({
        authMode: 'disabled',
        authenticated: false,
        error: 'Server Edge belum siap. Periksa database dan konfigurasi cabang, lalu coba lagi.',
      });
    }
    return sanitizeError(res, 500, 'Gagal memeriksa status sistem.', err);
  }
});

apiRouter.post('/devices/register', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!isDeviceActor(req.actor)) {
      return res.status(403).json({ error: 'Registrasi perangkat hanya tersedia pada Edge direct access mode.' });
    }

    const actor = req.actor;
    const [registered] = await db.insert(syncDevices).values({
      branchId: actor.branchId,
      deviceId: actor.deviceId,
      deviceName: actor.deviceName,
      deviceType: actor.deviceType,
      edgeNodeId: actor.edgeNodeId,
      lastSeenAt: new Date(),
    }).onConflictDoUpdate({
      target: syncDevices.deviceId,
      set: {
        deviceName: actor.deviceName,
        deviceType: actor.deviceType,
        edgeNodeId: actor.edgeNodeId,
        lastSeenAt: new Date(),
      },
      setWhere: and(
        eq(syncDevices.branchId, actor.branchId),
        isNull(syncDevices.revokedAt)
      ),
    }).returning({ deviceId: syncDevices.deviceId });
    if (!registered) {
      const [existing] = await db.select().from(syncDevices)
        .where(eq(syncDevices.deviceId, actor.deviceId))
        .limit(1);
      if (existing?.revokedAt) {
        return res.status(403).json({ error: 'Perangkat ini telah dinonaktifkan.' });
      }
      if (existing && existing.branchId !== actor.branchId) {
        return res.status(409).json({ error: 'Device ID telah terdaftar pada cabang lain.' });
      }
      return res.status(409).json({ error: 'Registrasi perangkat tidak dapat diperbarui.' });
    }
    return res.json({
      success: true,
      deviceId: actor.deviceId,
      deviceName: actor.deviceName,
      deviceType: actor.deviceType,
      branchId: actor.branchId,
      edgeNodeId: actor.edgeNodeId,
    });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal mendaftarkan perangkat Edge.', err);
  }
});

apiRouter.post('/auth/magic-link/request', magicLinkLimiter, requireEnabledAuth, async (req, res) => {
  try {
    await ensureSystemBootstrap();
    const body = req.body || {};
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (email.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Alamat email tidak valid.' });
    }

    let emailConfig: MagicLinkEmailConfig;
    try {
      emailConfig = getMagicLinkEmailConfig();
    } catch (err) {
      console.error('Email tautan masuk belum dikonfigurasi dengan benar.', err);
      return res.status(503).json({ error: 'Login tautan email belum dikonfigurasi oleh administrator server.' });
    }

    const primaryAdminEmail = process.env.PRIMARY_ADMIN_EMAIL?.trim().toLowerCase();
    const [ownerRole] = await db.select().from(roles).where(eq(roles.code, 'OWNER')).limit(1);
    const ownerRows = ownerRole
      ? await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.roleId, ownerRole.id))
      : [];
    const hasClaimedOwner = ownerRows.some((owner) => Boolean(owner.passwordHash));
    const isInitialOwnerRequest = !hasClaimedOwner && Boolean(primaryAdminEmail) && email === primaryAdminEmail;
    if (isInitialOwnerRequest && name.length < 2) {
      return res.status(400).json({ error: 'Nama Owner minimal 2 karakter.' });
    }

    const [existingUser] = await db
      .select({ id: users.id, isActive: users.isActive })
      .from(users)
      .where(sql`lower(${users.email}) = ${email}`)
      .limit(1);
    const eligible = Boolean(existingUser?.isActive || isInitialOwnerRequest);
    if (eligible) {
      await db.delete(authMagicLinks).where(lt(authMagicLinks.expiresAt, new Date()));
      const rawToken = crypto.randomBytes(32).toString('hex');
      await db.insert(authMagicLinks).values({
        email,
        name: isInitialOwnerRequest ? name : '',
        tokenHash: hashMagicLinkToken(rawToken),
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
      });

      try {
        const confirmUrl = `${emailConfig.appOrigin}/api/auth/magic-link/confirm?token=${encodeURIComponent(rawToken)}`;
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${emailConfig.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: emailConfig.from,
            to: [email],
            subject: 'Tautan masuk KasirKita POS',
            text: `Gunakan tautan ini untuk masuk ke KasirKita POS. Tautan berlaku 15 menit dan hanya dapat digunakan sekali:\n\n${confirmUrl}\n\nJika Anda tidak meminta tautan ini, abaikan email ini.`,
            html: `<p>Gunakan tombol berikut untuk masuk ke KasirKita POS. Tautan berlaku 15 menit dan hanya dapat digunakan sekali.</p><p><a href="${confirmUrl}">Lanjutkan masuk</a></p><p>Jika Anda tidak meminta tautan ini, abaikan email ini.</p>`,
          }),
        });
        if (!response.ok) {
          throw new Error(`Resend gagal mengirim email tautan masuk (HTTP ${response.status}).`);
        }
      } catch (err) {
        await db
          .update(authMagicLinks)
          .set({ usedAt: new Date() })
          .where(eq(authMagicLinks.tokenHash, hashMagicLinkToken(rawToken)));
        console.error('Gagal mengirim tautan masuk melalui Resend.', err);
        return res.status(502).json({ error: 'Email tautan masuk gagal dikirim. Periksa konfigurasi layanan email.' });
      }
    }

    return res.json({
      message: 'Jika email tersebut terdaftar atau merupakan email Owner utama, tautan masuk akan segera dikirim.',
    });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal meminta tautan masuk.', err);
  }
});

apiRouter.get('/auth/magic-link/confirm', requireEnabledAuth, (req, res) => {
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; form-action 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  if (!/^[a-f0-9]{64}$/.test(token)) {
    return res.status(400).type('html').send('<!doctype html><html lang="id"><meta charset="utf-8"><title>Tautan tidak valid</title><p>Tautan masuk tidak valid atau sudah kedaluwarsa. Silakan minta tautan baru.</p><a href="/">Kembali ke KasirKita POS</a></html>');
  }

  return res.type('html').send(`<!doctype html><html lang="id"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Konfirmasi masuk</title><main><h1>Konfirmasi masuk KasirKita POS</h1><p>Tautan hanya dapat digunakan sekali dan berlaku selama 15 menit.</p><form method="post" action="/api/auth/magic-link/verify?token=${token}"><button type="submit">Lanjutkan masuk</button></form></main></html>`);
});

apiRouter.post('/auth/magic-link/verify', requireEnabledAuth, async (req, res) => {
  try {
    await ensureSystemBootstrap();
    const rawToken = typeof req.query.token === 'string' ? req.query.token : '';
    if (!/^[a-f0-9]{64}$/.test(rawToken)) {
      return res.status(400).type('html').send('<!doctype html><html lang="id"><meta charset="utf-8"><title>Tautan tidak valid</title><p>Tautan masuk tidak valid atau sudah kedaluwarsa. Silakan minta tautan baru.</p><a href="/">Kembali ke KasirKita POS</a></html>');
    }

    const now = new Date();
    const account = await db.transaction(async (tx) => {
      const [link] = await tx
        .select()
        .from(authMagicLinks)
        .where(and(
          eq(authMagicLinks.tokenHash, hashMagicLinkToken(rawToken)),
          isNull(authMagicLinks.usedAt),
          gt(authMagicLinks.expiresAt, now)
        ))
        .for('update')
        .limit(1);
      if (!link) return null;

      const [consumed] = await tx
        .update(authMagicLinks)
        .set({ usedAt: now })
        .where(and(
          eq(authMagicLinks.id, link.id),
          isNull(authMagicLinks.usedAt),
          gt(authMagicLinks.expiresAt, now)
        ))
        .returning({ id: authMagicLinks.id });
      if (!consumed) return null;

      const [existing] = await tx
        .select({ id: users.id, branchId: users.branchId, isActive: users.isActive, roleCode: roles.code })
        .from(users)
        .innerJoin(roles, eq(users.roleId, roles.id))
        .where(sql`lower(${users.email}) = ${link.email}`)
        .limit(1);
      if (existing) {
        if (!existing.isActive) return null;
        const primaryAdminEmail = process.env.PRIMARY_ADMIN_EMAIL?.trim().toLowerCase();
        if (existing.roleCode !== 'OWNER' && link.email === primaryAdminEmail) {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(902101)`);
          const [ownerRole] = await tx.select().from(roles).where(eq(roles.code, 'OWNER')).limit(1);
          const owners = ownerRole
            ? await tx.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.roleId, ownerRole.id))
            : [];
          if (!ownerRole || owners.some((owner) => Boolean(owner.passwordHash)) || link.name.trim().length < 2) {
            return null;
          }
          const [mainBranch] = await tx
            .select()
            .from(branches)
            .orderBy(desc(branches.isMain), branches.id)
            .limit(1);
          if (!mainBranch) return null;
          await tx
            .update(users)
            .set({
              roleId: ownerRole.id,
              branchId: mainBranch.id,
              passwordHash: hashPassword(crypto.randomBytes(48).toString('base64url')),
              lastLoginAt: now,
            })
            .where(eq(users.id, existing.id));
          await tx.insert(auditLogs).values({
            branchId: mainBranch.id,
            userId: existing.id,
            userName: link.name.trim(),
            userRole: 'OWNER',
            action: 'OWNER_CLAIMED',
            entityType: 'USER',
            entityId: String(existing.id),
            summary: `Aktivasi awal akun Owner melalui tautan email (${link.email})`,
          });
          return { id: existing.id, branchId: mainBranch.id };
        }
        await tx.update(users).set({ lastLoginAt: now }).where(eq(users.id, existing.id));
        return existing;
      }

      const primaryAdminEmail = process.env.PRIMARY_ADMIN_EMAIL?.trim().toLowerCase();
      if (!primaryAdminEmail || link.email !== primaryAdminEmail || link.name.trim().length < 2) return null;

      await tx.execute(sql`SELECT pg_advisory_xact_lock(902101)`);
      const [ownerRole] = await tx.select().from(roles).where(eq(roles.code, 'OWNER')).limit(1);
      const owners = ownerRole
        ? await tx.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.roleId, ownerRole.id))
        : [];
      if (!ownerRole || owners.some((owner) => Boolean(owner.passwordHash))) return null;

      const [mainBranch] = await tx
        .select()
        .from(branches)
        .orderBy(desc(branches.isMain), branches.id)
        .limit(1);
      if (!mainBranch) return null;

      const baseUsername = link.email.split('@')[0].replace(/[^a-z0-9._-]/g, '') || 'owner';
      const [usernameCollision] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.username, baseUsername))
        .limit(1);
      const username = usernameCollision
        ? `owner-${crypto.randomBytes(4).toString('hex')}`
        : baseUsername;
      const [created] = await tx
        .insert(users)
        .values({
          roleId: ownerRole.id,
          branchId: mainBranch.id,
          name: link.name.trim(),
          email: link.email,
          username,
          passwordHash: hashPassword(crypto.randomBytes(48).toString('base64url')),
          isActive: true,
          lastLoginAt: now,
        })
        .returning({ id: users.id, branchId: users.branchId });

      await tx.insert(auditLogs).values({
        branchId: created.branchId,
        userId: created.id,
        userName: link.name.trim(),
        userRole: 'OWNER',
        action: 'OWNER_CLAIMED',
        entityType: 'USER',
        entityId: String(created.id),
        summary: `Aktivasi awal akun Owner melalui tautan email (${link.email})`,
      });
      return created;
    });

    if (!account) {
      return res.status(400).type('html').send('<!doctype html><html lang="id"><meta charset="utf-8"><title>Tautan tidak valid</title><p>Tautan masuk tidak valid, sudah digunakan, atau kedaluwarsa. Silakan minta tautan baru.</p><a href="/">Kembali ke KasirKita POS</a></html>');
    }

    await createDbSession(req, res, account);
    return res.redirect(303, '/');
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memverifikasi tautan masuk.', err);
  }
});

apiRouter.post('/auth/claim-owner', claimOwnerLimiter, requireEnabledAuth, async (req, res) => {
  try {
    await ensureSystemBootstrap();
    const { name, email, password, passcode } = req.body || {};
    if (!name || typeof name !== 'string' || name.trim().length < 2) {
      return res.status(400).json({ error: 'Nama Owner minimal 2 karakter.' });
    }
    if (!email || typeof email !== 'string' || !email.includes('@') || email.trim().length > 160) {
      return res.status(400).json({ error: 'Email Owner tidak valid.' });
    }
    if (!password || typeof password !== 'string' || password.length < 6) {
      return res.status(400).json({ error: 'Kata sandi minimal 6 karakter.' });
    }

    // Return the final-state response before examining the activation secret.
    // This preserves a safe idempotent response for an already-provisioned
    // business and avoids any chance of adding a second Owner.
    const [ownerRoleBeforeClaim] = await db.select().from(roles).where(eq(roles.code, 'OWNER')).limit(1);
    if (ownerRoleBeforeClaim) {
      const claimedOwners = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.roleId, ownerRoleBeforeClaim.id), sql`${users.passwordHash} IS NOT NULL`))
        .limit(1);
      if (claimedOwners.length > 0) {
        return res.status(403).json({ error: 'Akun Owner sudah diklaim. Silakan login seperti biasa.' });
      }
    }

    const configuredPasscode = process.env.ADMIN_PASSCODE?.trim();
    if (!configuredPasscode) {
      return res.status(503).json({
        error: 'Aktivasi Owner belum diizinkan. Administrator server wajib mengatur ADMIN_PASSCODE terlebih dahulu.',
      });
    }
    if (!timingSafeCompare(typeof passcode === 'string' ? passcode : '', configuredPasscode)) {
      return res.status(403).json({ error: 'Kode aktivasi Owner tidak valid.' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const primaryAdminEmail = process.env.PRIMARY_ADMIN_EMAIL?.trim().toLowerCase();
    if (primaryAdminEmail && cleanEmail !== primaryAdminEmail) {
      return res.status(403).json({ error: 'Aktivasi awal hanya diizinkan untuk email Owner utama yang dikonfigurasi.' });
    }
    const passwordHash = hashPassword(password);
    const username = cleanEmail.split('@')[0].replace(/[^a-z0-9._-]/g, '') || 'owner';

    const createdUser = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(902101)`);

      const [ownerRole] = await tx.select().from(roles).where(eq(roles.code, 'OWNER')).limit(1);
      const [mainBranch] = await tx
        .select()
        .from(branches)
        .orderBy(desc(branches.isMain), branches.id)
        .limit(1);
      if (!ownerRole || !mainBranch) {
        throw new Error('SETUP:Inisialisasi peran atau cabang belum siap.');
      }

      const existingOwners = await tx
        .select({ id: users.id, passwordHash: users.passwordHash })
        .from(users)
        .where(eq(users.roleId, ownerRole.id));

      if (existingOwners.length > 0 && existingOwners.some((o) => Boolean(o.passwordHash))) {
        throw new Error('FORBIDDEN:Akun Owner sudah diklaim. Silakan login seperti biasa.');
      }

      const existingByEmail = await tx
        .select({ id: users.id })
        .from(users)
        .where(sql`lower(${users.email}) = ${cleanEmail}`)
        .limit(1);
      if (existingByEmail.length > 0) {
        throw new Error('CONFLICT:Email sudah terdaftar di sistem.');
      }

      const [inserted] = await tx
        .insert(users)
        .values({
          roleId: ownerRole.id,
          branchId: mainBranch.id,
          name: name.trim(),
          email: cleanEmail,
          username,
          passwordHash,
          isActive: true,
          lastLoginAt: new Date(),
        })
        .returning();

      return inserted;
    });

    await writeAuditLog({
      branchId: createdUser.branchId,
      userId: createdUser.id,
      userName: createdUser.name,
      userRole: 'OWNER',
      action: 'OWNER_CLAIMED',
      entityType: 'USER',
      entityId: createdUser.id,
      summary: `Klaim awal akun Owner (${createdUser.email}) berhasil dilakukan`,
    });

    await createDbSession(req, res, { id: createdUser.id, branchId: createdUser.branchId });
    const authUser = await loadUserWithPermissions(createdUser.id, createdUser.branchId);
    const settings = await getBranchSettings(createdUser.branchId);

    return res.status(201).json({ user: authUser, settings });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.startsWith('FORBIDDEN:')) return res.status(403).json({ error: msg.replace('FORBIDDEN:', '') });
    if (msg.startsWith('CONFLICT:')) return res.status(409).json({ error: msg.replace('CONFLICT:', '') });
    if (msg.startsWith('SETUP:')) return res.status(500).json({ error: msg.replace('SETUP:', '') });
    return sanitizeError(res, 500, 'Gagal melakukan setup awal akun Owner.', err);
  }
});

apiRouter.post('/auth/login', loginEndpointLimiter, requireEnabledAuth, async (req, res) => {
  try {
    await ensureSystemBootstrap();
    const { identifier, password } = req.body || {};
    if (!identifier || !password || typeof identifier !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Email/Username dan kata sandi wajib diisi.' });
    }

    const clientIp = getClientIp(req);
    const cleanId = identifier.trim().toLowerCase();
    const accountKey = `${clientIp}:${cleanId}`;

    const ipCheck = ipLoginLimiter.check(clientIp);
    if (!ipCheck.allowed) {
      const mins = Math.max(1, Math.ceil(ipCheck.retryAfterSeconds / 60));
      return res.status(429).json({
        error: `Terlalu banyak percobaan login dari perangkat ini. Coba lagi dalam ${mins} menit.`,
      });
    }

    const accCheck = accountLoginLimiter.check(accountKey);
    if (!accCheck.allowed) {
      const mins = Math.max(1, Math.ceil(accCheck.retryAfterSeconds / 60));
      return res.status(429).json({
        error: `Akun dikunci sementara karena percobaan gagal berulang. Coba lagi dalam ${mins} menit.`,
      });
    }

    const rows = await db
      .select({ user: users })
      .from(users)
      .innerJoin(roles, eq(users.roleId, roles.id))
      .where(sql`lower(${users.email}) = ${cleanId} OR lower(${users.username}) = ${cleanId}`)
      .limit(1);

    const record = rows[0];
    if (!record) {
      ipLoginLimiter.recordFailure(clientIp);
      const resFail = accountLoginLimiter.recordFailure(accountKey);
      if (resFail.locked) {
        return res.status(429).json({
          error: 'Terlalu banyak percobaan gagal. Silakan tunggu 15 menit sebelum mencoba lagi.',
        });
      }
      return res.status(401).json({ error: 'Email/Username atau kata sandi salah.' });
    }

    if (!record.user.isActive) {
      return res.status(403).json({ error: 'Akun Anda sedang dinonaktifkan oleh Owner.' });
    }

    const isHashMatch = record.user.passwordHash
      ? verifyPassword(password, record.user.passwordHash)
      : false;

    if (!isHashMatch) {
      ipLoginLimiter.recordFailure(clientIp);
      const resFail = accountLoginLimiter.recordFailure(accountKey);
      if (resFail.locked) {
        return res.status(429).json({
          error: 'Terlalu banyak percobaan kata sandi salah. Silakan tunggu 15 menit.',
        });
      }
      return res.status(401).json({
        error: `Email/Username atau kata sandi salah. Sisa percobaan: ${resFail.attemptsRemaining}.`,
      });
    }

    accountLoginLimiter.clear(accountKey);
    ipLoginLimiter.clear(clientIp);

    await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, record.user.id));

    await createDbSession(req, res, { id: record.user.id, branchId: record.user.branchId });
    const authUser = await loadUserWithPermissions(record.user.id, record.user.branchId);
    const settings = await getBranchSettings(record.user.branchId);

    return res.json({ user: authUser, settings });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memproses login.', err);
  }
});

apiRouter.post('/auth/logout', requireEnabledAuth, async (req, res) => {
  try {
    const { rawToken } = extractSessionToken(req);
    if (rawToken) {
      await revokeDbSession(rawToken);
    }
    clearSessionCookie(req, res);
    return res.json({ success: true });
  } catch (err) {
    clearSessionCookie(req, res);
    return sanitizeError(res, 500, 'Gagal keluar dari sesi.', err);
  }
});

apiRouter.get('/auth/me', requireAuth, async (req: AuthRequest, res) => {
  try {
    const settings = await getBranchSettings(req.actor!.branchId);
    return res.json({
      user: req.actor,
      settings,
    });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memuat profil sesi.', err);
  }
});

// ---------------------------------------------------------------------------
// BRANCHES (MULTI-BRANCH ISOLATION & OWNER SWITCHING)
// ---------------------------------------------------------------------------

apiRouter.get('/branches', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (req.actor!.roleCode === 'OWNER') {
      const all = await db.select().from(branches).orderBy(branches.id);
      return res.json({ branches: all });
    }
    const mine = await db
      .select()
      .from(branches)
      .where(eq(branches.id, req.actor!.assignedBranchId))
      .limit(1);
    return res.json({ branches: mine });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memuat daftar cabang.', err);
  }
});

apiRouter.post('/branches', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (req.actor!.roleCode !== 'OWNER') {
      return res.status(403).json({ error: 'Hanya Owner yang dapat menambah cabang baru.' });
    }
    const { code, name, address, phone } = req.body || {};
    const cleanCode = String(code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    const cleanName = String(name || '').trim();
    if (!cleanCode || !cleanName) {
      return res.status(400).json({ error: 'Kode cabang dan nama cabang wajib diisi.' });
    }

    const createdBranch = await db.transaction(async (tx) => {
      const [br] = await tx
        .insert(branches)
        .values({
          code: cleanCode,
          name: cleanName,
          address: String(address || '').trim(),
          phone: String(phone || '').trim(),
          isMain: false,
          isActive: true,
        })
        .returning();

      const mainSettings = await getBranchSettings(req.actor!.branchId);
      await tx.insert(businessSettings).values({
        branchId: br.id,
        appName: mainSettings?.appName || 'KasirKita POS',
        storeName: cleanName,
        tagline: mainSettings?.tagline || '',
        logoUrl: mainSettings?.logoUrl || '/src/assets/images/store_logo_mark_1795975726736.jpg',
        primaryColor: mainSettings?.primaryColor || '#059669',
        address: String(address || mainSettings?.address || '').trim(),
        phone: String(phone || mainSettings?.phone || '').trim(),
        email: mainSettings?.email || '',
        currencyCode: mainSettings?.currencyCode || 'IDR',
        locale: mainSettings?.locale || 'id-ID',
        taxEnabled: mainSettings?.taxEnabled ?? false,
        taxName: mainSettings?.taxName || 'PPN',
        taxRate: mainSettings?.taxRate ?? 11,
        allowItemDiscount: mainSettings?.allowItemDiscount ?? true,
        allowCartDiscount: mainSettings?.allowCartDiscount ?? true,
        maxCashierDiscountPct: mainSettings?.maxCashierDiscountPct ?? 15,
        invoicePrefix: `${cleanCode.slice(0, 4)}`,
        receiptPaperSize: mainSettings?.receiptPaperSize || '80mm',
        receiptHeaderNote: mainSettings?.receiptHeaderNote || '',
        receiptFooterText: mainSettings?.receiptFooterText || 'Terima kasih telah berbelanja!',
        showLogoOnReceipt: mainSettings?.showLogoOnReceipt ?? true,
        dataMode: 'production',
      });

      return br;
    });

    await writeAuditLog({
      branchId: createdBranch.id,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'CREATE_BRANCH',
      entityType: 'BRANCH',
      entityId: createdBranch.id,
      summary: `Menambah cabang baru "${createdBranch.name}" (${createdBranch.code})`,
    });

    return res.status(201).json({ branch: createdBranch });
  } catch (err) {
    return sanitizeError(res, 400, 'Kode cabang sudah digunakan atau tidak valid.', err);
  }
});

apiRouter.post('/branches/switch', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (req.actor!.roleCode !== 'OWNER') {
      return res.status(403).json({ error: 'Hanya Owner yang dapat berpindah cabang.' });
    }
    const branchId = Number(req.body?.branchId);
    if (!Number.isInteger(branchId)) {
      return res.status(400).json({ error: 'ID cabang tidak valid.' });
    }
    const [target] = await db
      .select()
      .from(branches)
      .where(and(eq(branches.id, branchId), eq(branches.isActive, true)))
      .limit(1);
    if (!target) {
      return res.status(404).json({ error: 'Cabang tidak ditemukan atau tidak aktif.' });
    }
    if (req.sessionId) {
      await db.update(sessions).set({ branchId: target.id }).where(eq(sessions.id, req.sessionId));
    }
    const updatedUser = await loadUserWithPermissions(req.actor!.id, target.id);
    const settings = await getBranchSettings(target.id);
    return res.json({ user: updatedUser, settings });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal berpindah cabang.', err);
  }
});

// ---------------------------------------------------------------------------
// SETTINGS, CATEGORIES, UNITS, DEMO MODE
// ---------------------------------------------------------------------------

apiRouter.get('/settings', requireAuth, async (req: AuthRequest, res) => {
  try {
    const scope = await resolveBranchScope(req.actor!, req.query.branchId);
    const activeBranchId = scope.allBranches ? req.actor!.branchId : scope.branchId!;
    const settings = await getBranchSettings(activeBranchId);
    const allCats = await db.select().from(categories).orderBy(categories.type, categories.name);
    const allUnits = await db.select().from(units).orderBy(units.name);
    const allBranches =
      req.actor!.roleCode === 'OWNER'
        ? await db.select().from(branches).orderBy(branches.id)
        : await db.select().from(branches).where(eq(branches.id, req.actor!.assignedBranchId));
    const branchSettingsList =
      req.actor!.roleCode === 'OWNER' && scope.allBranches
        ? await db.select().from(businessSettings).orderBy(businessSettings.branchId)
        : settings
          ? [settings]
          : [];
    return res.json({
      settings,
      branchSettingsList,
      scope,
      categories: allCats,
      units: allUnits,
      branches: allBranches,
    });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memuat pengaturan usaha.', err);
  }
});

apiRouter.put('/settings', requireAuth, requirePermission('settings.manage'), async (req: AuthRequest, res) => {
  try {
    const branchId = await resolveWriteBranchId(req.actor!, req.body?.branchId ?? req.query.branchId);
    const current = await getBranchSettings(branchId);
    if (!current) return res.status(404).json({ error: 'Pengaturan cabang belum tersedia.' });

    const body = req.body || {};
    const [updated] = await db
      .update(businessSettings)
      .set({
        appName: typeof body.appName === 'string' && body.appName.trim() ? body.appName.trim() : current.appName,
        storeName: typeof body.storeName === 'string' && body.storeName.trim() ? body.storeName.trim() : current.storeName,
        tagline: typeof body.tagline === 'string' ? body.tagline.trim() : current.tagline,
        logoUrl: typeof body.logoUrl === 'string' ? body.logoUrl.trim() : current.logoUrl,
        primaryColor: typeof body.primaryColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.primaryColor) ? body.primaryColor : current.primaryColor,
        address: typeof body.address === 'string' ? body.address.trim() : current.address,
        phone: typeof body.phone === 'string' ? body.phone.trim() : current.phone,
        email: typeof body.email === 'string' ? body.email.trim() : current.email,
        taxEnabled: typeof body.taxEnabled === 'boolean' ? body.taxEnabled : current.taxEnabled,
        taxName: typeof body.taxName === 'string' && body.taxName.trim() ? body.taxName.trim() : current.taxName,
        taxRate: body.taxRate !== undefined ? Math.max(0, Math.min(50, Number(body.taxRate) || 0)) : current.taxRate,
        allowItemDiscount: typeof body.allowItemDiscount === 'boolean' ? body.allowItemDiscount : current.allowItemDiscount,
        allowCartDiscount: typeof body.allowCartDiscount === 'boolean' ? body.allowCartDiscount : current.allowCartDiscount,
        maxCashierDiscountPct: body.maxCashierDiscountPct !== undefined ? Math.max(0, Math.min(100, Number(body.maxCashierDiscountPct) || 0)) : current.maxCashierDiscountPct,
        invoicePrefix: typeof body.invoicePrefix === 'string' && body.invoicePrefix.trim() ? body.invoicePrefix.trim().toUpperCase().slice(0, 10) : current.invoicePrefix,
        receiptPaperSize: ['58mm', '80mm', 'a4'].includes(body.receiptPaperSize) ? body.receiptPaperSize : current.receiptPaperSize,
        receiptHeaderNote: typeof body.receiptHeaderNote === 'string' ? body.receiptHeaderNote.trim() : current.receiptHeaderNote,
        receiptFooterText: typeof body.receiptFooterText === 'string' ? body.receiptFooterText.trim() : current.receiptFooterText,
        showLogoOnReceipt: typeof body.showLogoOnReceipt === 'boolean' ? body.showLogoOnReceipt : current.showLogoOnReceipt,
        updatedAt: new Date(),
      })
      .where(eq(businessSettings.id, current.id))
      .returning();

    await writeAuditLog({
      branchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'UPDATE_SETTINGS',
      entityType: 'BUSINESS_SETTINGS',
      entityId: updated.id,
      summary: `Mengubah pengaturan usaha (${updated.storeName}, Pajak ${updated.taxEnabled ? `${updated.taxRate}%` : 'Nonaktif'})`,
    });

    return res.json({ settings: updated });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal menyimpan pengaturan usaha.', err);
  }
});

apiRouter.post('/categories', requireAuth, async (req: AuthRequest, res) => {
  try {
    const { name, type, color, description, parentId, sortOrder } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Nama kategori wajib diisi.' });
    }
    const validType = ['product', 'expense', 'income'].includes(type) ? type : 'product';
    if (validType === 'product' && req.actor?.roleCode !== 'OWNER' && !req.actor?.permissions.includes('catalog.manage')) {
      return res.status(403).json({ error: 'Tidak memiliki izin mengelola kategori produk.' });
    }
    if (validType !== 'product' && req.actor?.roleCode !== 'OWNER' && !req.actor?.permissions.includes('finance.manage')) {
      return res.status(403).json({ error: 'Tidak memiliki izin mengelola kategori keuangan.' });
    }

    const [created] = await db
      .insert(categories)
      .values({
        parentId: parentId ? Number(parentId) : null,
        name: name.trim(),
        type: validType,
        color: typeof color === 'string' && color.startsWith('#') ? color : '#059669',
        description: typeof description === 'string' ? description.trim() : '',
        sortOrder: Math.max(0, Math.floor(Number(sortOrder) || 0)),
        isActive: true,
      })
      .returning();

    return res.status(201).json({ category: created });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal menambahkan kategori.', err);
  }
});

apiRouter.delete('/categories/:id', requireAuth, requirePermission('settings.manage'), async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID kategori tidak valid.' });
    await db.update(categories).set({ isActive: false }).where(eq(categories.id, id));
    return res.json({ success: true });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal menonaktifkan kategori.', err);
  }
});

apiRouter.post('/units', requireAuth, requirePermission('catalog.manage'), async (req: AuthRequest, res) => {
  try {
    const { name, symbol } = req.body || {};
    if (!name || !symbol) {
      return res.status(400).json({ error: 'Nama dan simbol satuan wajib diisi.' });
    }
    const [created] = await db
      .insert(units)
      .values({ name: String(name).trim(), symbol: String(symbol).trim() })
      .returning();
    return res.status(201).json({ unit: created });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal menambahkan satuan produk.', err);
  }
});

apiRouter.post('/demo/mode', requireAuth, requirePermission('settings.manage'), async (req: AuthRequest, res) => {
  try {
    const branchId = req.actor!.branchId;
    const { action } = req.body || {};
    if (action === 'clear') {
      await clearDemoData();
      await writeAuditLog({
        branchId,
        userId: req.actor?.id,
        userName: req.actor?.name,
        userRole: req.actor?.roleCode,
        action: 'CLEAR_DEMO_DATA',
        entityType: 'SYSTEM',
        summary: 'Menghapus seluruh data demo untuk masuk ke mode produksi bersih',
      });
      return res.json({ dataMode: 'production', message: 'Data demo berhasil dibersihkan.' });
    }
    if (action === 'reseed') {
      await clearDemoData();
      await seedDemoDataInternal(branchId);
      await db
        .update(businessSettings)
        .set({ dataMode: 'demo', updatedAt: new Date() })
        .where(eq(businessSettings.branchId, branchId));
      return res.json({ dataMode: 'demo', message: 'Data demo berhasil dimuat ulang.' });
    }
    return res.status(400).json({ error: 'Aksi mode data tidak valid.' });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal mengubah mode data demo/produksi.', err);
  }
});

// ---------------------------------------------------------------------------
// PRODUCTS, VARIANTS, BARCODES, PRICE HISTORY & INVENTORY (BRANCH ISOLATED)
// ---------------------------------------------------------------------------

async function getHydratedProducts(scope: BranchScope, includeArchived = false) {
  const bCond = branchCondition(products.branchId, scope);
  const archCond = includeArchived ? undefined : eq(products.isArchived, false);
  const whereClause = bCond && archCond ? and(bCond, archCond) : bCond || archCond;

  const prodRows = await db
    .select({
      product: products,
      categoryName: categories.name,
      unitSymbol: units.symbol,
      branchName: branches.name,
      branchCode: branches.code,
    })
    .from(products)
    .leftJoin(categories, eq(products.categoryId, categories.id))
    .leftJoin(units, eq(products.unitId, units.id))
    .leftJoin(branches, eq(products.branchId, branches.id))
    .where(whereClause)
    .orderBy(desc(products.id));

  if (prodRows.length === 0) return [];

  const prodIds = prodRows.map((p) => p.product.id);
  const allVariants = await db
    .select()
    .from(productVariants)
    .where(inArray(productVariants.productId, prodIds));
  const allBarcodes = await db
    .select()
    .from(productBarcodes)
    .where(inArray(productBarcodes.productId, prodIds));
  const allImages = await db
    .select()
    .from(productImages)
    .where(inArray(productImages.productId, prodIds));
  const allBranchPricing = await db
    .select()
    .from(branchProductPricing)
    .where(and(inArray(branchProductPricing.productId, prodIds), branchCondition(branchProductPricing.branchId, scope)));
  const invBranchCond = branchCondition(inventory.branchId, scope);
  const allInventory = await db
    .select()
    .from(inventory)
    .where(invBranchCond ? and(invBranchCond, inArray(inventory.productId, prodIds)) : inArray(inventory.productId, prodIds));

  return prodRows.map(({ product, categoryName, unitSymbol, branchName, branchCode }) => {
    const variants = allVariants
      .filter((v) => v.productId === product.id)
      .map((v) => {
        const variantOverride = allBranchPricing.find((pricing) =>
          pricing.productId === product.id &&
          pricing.variantId === v.id &&
          pricing.branchId === targetBranchId
        );
        const inv = allInventory.find(
          (i) => i.branchId === product.branchId && i.productId === product.id && i.variantId === v.id
        );
        const bcs = allBarcodes.filter((b) => b.productId === product.id && b.variantId === v.id);
        return {
          ...v,
          costPrice: variantOverride?.costPrice ?? v.costPrice,
          sellPrice: variantOverride?.sellPrice ?? v.sellPrice,
          stock: inv?.quantity ?? 0,
          barcodes: bcs,
        };
      });

    const baseInv = allInventory.find(
      (i) => i.branchId === product.branchId && i.productId === product.id && i.variantId === null
    );
    const totalStock = variants.length > 0
      ? variants.reduce((sum, v) => sum + v.stock, 0)
      : baseInv?.quantity ?? 0;
    const barcodes = allBarcodes.filter((b) => b.productId === product.id);
    const images = allImages
      .filter((image) => image.productId === product.id)
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.sortOrder - b.sortOrder);
    const targetBranchId = scope.allBranches ? product.branchId : scope.branchId;
    const priceOverride = allBranchPricing.find((pricing) =>
      pricing.productId === product.id &&
      pricing.variantId === null &&
      pricing.branchId === targetBranchId
    );
    const effectiveSellPrice = priceOverride?.sellPrice ?? product.sellPrice;
    const effectiveCostPrice = priceOverride?.costPrice ?? product.costPrice;

    return {
      ...product,
      costPrice: effectiveCostPrice,
      sellPrice: effectiveSellPrice,
      categoryName: categoryName || 'Tanpa Kategori',
      unitSymbol: unitSymbol || 'pcs',
      branchName: branchName || '',
      branchCode: branchCode || '',
      stock: totalStock,
      variants,
      barcodes,
      images,
    };
  });
}

apiRouter.get(
  '/products',
  requireAuth,
  requireAnyPermission(['catalog.view', 'pos.sell']),
  async (req: AuthRequest, res) => {
    try {
      const requestedBranch =
        req.query.branchId !== undefined
          ? req.query.branchId
          : req.actor!.roleCode === 'OWNER'
            ? undefined
            : req.actor!.assignedBranchId;
      const scope = await resolveBranchScope(req.actor!, requestedBranch);
      const includeArchived = req.query.includeArchived === '1';
      let items = await getHydratedProducts(scope, includeArchived);

      const searchQ = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
      const categoryFilter = typeof req.query.categoryId === 'string' ? req.query.categoryId : '';
      const brandFilter = typeof req.query.brand === 'string' ? req.query.brand : '';
      const statusFilter = typeof req.query.status === 'string' ? req.query.status : '';

      if (statusFilter === 'low') {
        items = items.filter((p) => !p.isArchived && p.stock <= p.minStock);
      } else if (statusFilter === 'archived') {
        items = items.filter((p) => p.isArchived);
      } else if (statusFilter === 'active') {
        items = items.filter((p) => !p.isArchived);
      }

      if (categoryFilter && categoryFilter !== 'ALL') {
        items = items.filter((p) => String(p.categoryId) === categoryFilter);
      }
      if (brandFilter && brandFilter !== 'ALL') {
        items = items.filter((p) => p.brand === brandFilter);
      }
      if (searchQ) {
        items = items.filter(
          (p) =>
            p.name.toLowerCase().includes(searchQ) ||
            p.sku.toLowerCase().includes(searchQ) ||
            p.brand.toLowerCase().includes(searchQ) ||
            p.barcodes.some((b) => b.barcode.toLowerCase().includes(searchQ)) ||
            p.variants.some((v) => v.sku.toLowerCase().includes(searchQ) || v.name.toLowerCase().includes(searchQ))
        );
      }

      const total = items.length;
      const pageParam = req.query.page ? Math.max(1, Number(req.query.page) || 1) : null;
      const limitParam = req.query.limit ? Math.min(200, Math.max(1, Number(req.query.limit) || 25)) : null;

      if (pageParam && limitParam) {
        const totalPages = Math.max(1, Math.ceil(total / limitParam));
        const safePage = Math.min(pageParam, totalPages);
        const sliced = items.slice((safePage - 1) * limitParam, safePage * limitParam);
        return res.json({
          products: sliced,
          scope,
          pagination: { page: safePage, limit: limitParam, total, totalPages },
        });
      }

      return res.json({
        products: items,
        scope,
        pagination: { page: 1, limit: total || 1, total, totalPages: 1 },
      });
    } catch (err) {
      return sanitizeError(res, 500, 'Gagal memuat katalog produk.', err);
    }
  }
);

apiRouter.get(
  '/products/barcode/:code',
  requireAuth,
  requireAnyPermission(['pos.sell', 'catalog.view']),
  async (req: AuthRequest, res) => {
    try {
      const scope = await resolveBranchScope(req.actor!, req.query.branchId);
      const bCond = branchCondition(products.branchId, scope);
      const code = String(req.params.code || '').trim();
      if (!code) return res.status(400).json({ error: 'Kode barcode kosong.' });

      const bcRows = await db
        .select({
          productId: productBarcodes.productId,
          variantId: productBarcodes.variantId,
        })
        .from(productBarcodes)
        .innerJoin(products, eq(productBarcodes.productId, products.id))
        .where(bCond ? and(eq(productBarcodes.barcode, code), bCond) : eq(productBarcodes.barcode, code))
        .limit(1);

      let productId = bcRows[0]?.productId;
      let variantId = bcRows[0]?.variantId ?? null;

      if (!productId) {
        const byVariantSku = await db
          .select({
            id: productVariants.id,
            productId: productVariants.productId,
          })
          .from(productVariants)
          .innerJoin(products, eq(productVariants.productId, products.id))
          .where(
            bCond
              ? and(sql`lower(${productVariants.sku}) = ${code.toLowerCase()}`, bCond)
              : sql`lower(${productVariants.sku}) = ${code.toLowerCase()}`
          )
          .limit(1);
        if (byVariantSku[0]) {
          productId = byVariantSku[0].productId;
          variantId = byVariantSku[0].id;
        } else {
          const byProdSku = await db
            .select()
            .from(products)
            .where(
              bCond
                ? and(sql`lower(${products.sku}) = ${code.toLowerCase()}`, bCond)
                : sql`lower(${products.sku}) = ${code.toLowerCase()}`
            )
            .limit(1);
          if (byProdSku[0]) {
            productId = byProdSku[0].id;
          }
        }
      }

      if (!productId) {
        return res.status(404).json({ found: false, barcode: code, error: 'Barcode belum terdaftar di katalog cabang ini.' });
      }

      const hydrated = await getHydratedProducts(scope, false);
      const product = hydrated.find((p) => p.id === productId);
      if (!product || !product.isActive) {
        return res.status(404).json({ found: false, barcode: code, error: 'Produk tidak aktif atau diarsipkan.' });
      }

      return res.json({ found: true, barcode: code, product, variantId });
    } catch (err) {
      return sanitizeError(res, 500, 'Gagal mencari kode barcode.', err);
    }
  }
);

apiRouter.post('/products', requireAuth, requirePermission('catalog.manage'), async (req: AuthRequest, res) => {
  try {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const sku = String(body.sku || '').trim();
    if (!name || !sku) {
      return res.status(400).json({ error: 'Nama produk dan SKU wajib diisi.' });
    }

    const branchId = await resolveWriteBranchId(req.actor!, body.branchId);
    const costPrice = Math.max(0, Math.round(Number(body.costPrice) || 0));
    const sellPrice = Math.max(0, Math.round(Number(body.sellPrice) || 0));
    const minStock = Math.max(0, Math.floor(Number(body.minStock) || 5));
    const initialStock = Math.max(0, Math.floor(Number(body.stock) || 0));
    const variantsInput: Array<{
      name: string;
      sku: string;
      attributes?: Record<string, string>;
      costPrice: number;
      sellPrice: number;
      stock: number;
      barcode?: string;
    }> = Array.isArray(body.variants) ? body.variants : [];

    const createdId = await db.transaction(async (tx) => {
      const [prod] = await tx
        .insert(products)
        .values({
          branchId,
          categoryId: body.categoryId ? Number(body.categoryId) : null,
          subcategoryId: body.subcategoryId ? Number(body.subcategoryId) : null,
          unitId: body.unitId ? Number(body.unitId) : null,
          name,
          sku,
          brand: String(body.brand || 'Umum').trim(),
          description: String(body.description || '').trim(),
          imageUrl: String(body.imageUrl || '').trim(),
          costPrice,
          hpp: body.hpp !== undefined ? Math.max(0, Math.round(Number(body.hpp) || costPrice)) : costPrice,
          sellPrice,
          taxEnabled: body.taxEnabled === true,
          taxRate: body.taxRate !== undefined ? Math.max(0, Number(body.taxRate) || 0) : 0,
          discountEnabled: body.discountEnabled === true,
          discountType: body.discountType === 'percent' ? 'percent' : 'fixed',
          discountValue: body.discountValue !== undefined ? Math.max(0, Number(body.discountValue) || 0) : 0,
          weight: body.weight !== undefined ? Math.max(0, Number(body.weight) || 0) : 0,
          dimensionsJson: body.dimensionsJson && typeof body.dimensionsJson === 'object' ? body.dimensionsJson : {},
          qrCode: typeof body.qrCode === 'string' ? body.qrCode.trim() : '',
          attributesJson: body.attributesJson && typeof body.attributesJson === 'object' ? body.attributesJson : {},
          wholesaleJson: Array.isArray(body.wholesaleJson) ? body.wholesaleJson : [],
          catalogScope: body.catalogScope === 'ALL_BRANCHES' ? 'ALL_BRANCHES' : 'BRANCH',
          minStock,
          hasVariants: variantsInput.length > 0,
          isActive: body.isActive !== false,
          isArchived: false,
          isDemo: false,
        })
        .returning();

      await tx.insert(priceHistory).values({
        branchId,
        productId: prod.id,
        variantId: null,
        userId: req.actor?.id,
        userName: req.actor?.name || 'Sistem',
        oldCostPrice: 0,
        newCostPrice: costPrice,
        oldSellPrice: 0,
        newSellPrice: sellPrice,
        reason: 'Harga awal produk baru',
      });

      if (variantsInput.length > 0) {
        for (const v of variantsInput) {
          const vSku = String(v.sku || `${sku}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`).trim();
          const vCost = Math.max(0, Math.round(Number(v.costPrice) || costPrice));
          const vSell = Math.max(0, Math.round(Number(v.sellPrice) || sellPrice));
          const [variant] = await tx
            .insert(productVariants)
            .values({
              productId: prod.id,
              name: String(v.name || 'Standar').trim(),
              attributesJson: v.attributes || {},
              sku: vSku,
              costPrice: vCost,
              sellPrice: vSell,
              isActive: true,
            })
            .returning();

          const vStock = Math.max(0, Math.floor(Number(v.stock) || 0));
          await tx.insert(inventory).values({
            branchId,
            productId: prod.id,
            variantId: variant.id,
            quantity: vStock,
          });

          if (v.barcode && v.barcode.trim()) {
            await tx.insert(productBarcodes).values({
              productId: prod.id,
              variantId: variant.id,
              barcode: v.barcode.trim(),
              format: v.barcode.trim().length === 13 ? 'EAN13' : 'CODE128',
              isPrimary: true,
            });
          }

          if (vStock > 0) {
            await tx.insert(stockMovements).values({
              branchId,
              productId: prod.id,
              variantId: variant.id,
              userId: req.actor?.id,
              type: 'IN',
              quantityDelta: vStock,
              previousQty: 0,
              newQty: vStock,
              referenceType: 'INITIAL',
              referenceId: vSku,
              note: 'Stok awal produk varian baru',
            });
          }
        }
      } else {
        await tx.insert(inventory).values({
          branchId,
          productId: prod.id,
          variantId: null,
          quantity: initialStock,
        });

        if (body.barcode && String(body.barcode).trim()) {
          const bc = String(body.barcode).trim();
          await tx.insert(productBarcodes).values({
            productId: prod.id,
            variantId: null,
            barcode: bc,
            format: bc.length === 13 ? 'EAN13' : 'CODE128',
            isPrimary: true,
          });
        }

        if (initialStock > 0) {
          await tx.insert(stockMovements).values({
            branchId,
            productId: prod.id,
            variantId: null,
            userId: req.actor?.id,
            type: 'IN',
            quantityDelta: initialStock,
            previousQty: 0,
            newQty: initialStock,
            referenceType: 'INITIAL',
            referenceId: sku,
            note: 'Stok awal produk baru',
          });
        }
      }

      return prod.id;
    });

    await writeAuditLog({
      branchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'CREATE_PRODUCT',
      entityType: 'PRODUCT',
      entityId: createdId,
      summary: `Menambah produk baru "${name}" (SKU: ${sku})`,
    });

    const list = await getHydratedProducts({ allBranches: false, branchId }, false);
    return res.status(201).json({ product: list.find((p) => p.id === createdId) });
  } catch (err: unknown) {
    const msg = err instanceof Error && err.message.includes('unique')
      ? 'SKU atau Barcode sudah digunakan oleh produk lain.'
      : 'Gagal menyimpan produk baru.';
    return sanitizeError(res, 400, msg, err);
  }
});

apiRouter.put('/products/:id', requireAuth, requirePermission('catalog.manage'), async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID produk tidak valid.' });

    const [existing] = await db
      .select()
      .from(products)
      .where(eq(products.id, id))
      .limit(1);
    if (!existing) return res.status(404).json({ error: 'Produk tidak ditemukan.' });
    if (req.actor!.roleCode !== 'OWNER' && existing.branchId !== req.actor!.assignedBranchId) {
      return res.status(403).json({ error: 'Akses ditolak: produk milik cabang lain.' });
    }
    const branchId = existing.branchId;

    const body = req.body || {};
    const newSellPrice = body.sellPrice !== undefined ? Math.max(0, Math.round(Number(body.sellPrice) || 0)) : existing.sellPrice;
    const newCostPrice = body.costPrice !== undefined ? Math.max(0, Math.round(Number(body.costPrice) || 0)) : existing.costPrice;
    const priceReason = typeof body.priceReason === 'string' && body.priceReason.trim()
      ? body.priceReason.trim()
      : 'Pembaruan harga katalog';

    await db.transaction(async (tx) => {
      await tx
        .update(products)
        .set({
          categoryId: body.categoryId !== undefined ? (body.categoryId ? Number(body.categoryId) : null) : existing.categoryId,
          subcategoryId: body.subcategoryId !== undefined ? (body.subcategoryId ? Number(body.subcategoryId) : null) : existing.subcategoryId,
          unitId: body.unitId !== undefined ? (body.unitId ? Number(body.unitId) : null) : existing.unitId,
          name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : existing.name,
          sku: typeof body.sku === 'string' && body.sku.trim() ? body.sku.trim() : existing.sku,
          brand: typeof body.brand === 'string' ? body.brand.trim() : existing.brand,
          description: typeof body.description === 'string' ? body.description.trim() : existing.description,
          imageUrl: typeof body.imageUrl === 'string' ? body.imageUrl.trim() : existing.imageUrl,
          costPrice: newCostPrice,
          hpp: body.hpp !== undefined ? Math.max(0, Math.round(Number(body.hpp) || newCostPrice)) : existing.hpp,
          sellPrice: newSellPrice,
          taxEnabled: typeof body.taxEnabled === 'boolean' ? body.taxEnabled : existing.taxEnabled,
          taxRate: body.taxRate !== undefined ? Math.max(0, Number(body.taxRate) || 0) : existing.taxRate,
          discountEnabled: typeof body.discountEnabled === 'boolean' ? body.discountEnabled : existing.discountEnabled,
          discountType: body.discountType === 'percent' ? 'percent' : body.discountType === 'fixed' ? 'fixed' : existing.discountType,
          discountValue: body.discountValue !== undefined ? Math.max(0, Number(body.discountValue) || 0) : existing.discountValue,
          weight: body.weight !== undefined ? Math.max(0, Number(body.weight) || 0) : existing.weight,
          dimensionsJson: body.dimensionsJson && typeof body.dimensionsJson === 'object' ? body.dimensionsJson : existing.dimensionsJson,
          qrCode: typeof body.qrCode === 'string' ? body.qrCode.trim() : existing.qrCode,
          attributesJson: body.attributesJson && typeof body.attributesJson === 'object' ? body.attributesJson : existing.attributesJson,
          wholesaleJson: Array.isArray(body.wholesaleJson) ? body.wholesaleJson : existing.wholesaleJson,
          catalogScope: body.catalogScope === 'ALL_BRANCHES' ? 'ALL_BRANCHES' : body.catalogScope === 'BRANCH' ? 'BRANCH' : existing.catalogScope,
          minStock: body.minStock !== undefined ? Math.max(0, Math.floor(Number(body.minStock) || 0)) : existing.minStock,
          isActive: typeof body.isActive === 'boolean' ? body.isActive : existing.isActive,
          updatedAt: new Date(),
        })
        .where(and(eq(products.id, id), eq(products.branchId, branchId)));

      if (newCostPrice !== existing.costPrice || newSellPrice !== existing.sellPrice) {
        await tx.insert(priceHistory).values({
          branchId,
          productId: id,
          variantId: null,
          userId: req.actor?.id,
          userName: req.actor?.name || 'Sistem',
          oldCostPrice: existing.costPrice,
          newCostPrice,
          oldSellPrice: existing.sellPrice,
          newSellPrice,
          reason: priceReason,
        });
      }

      if (typeof body.barcode === 'string' && body.barcode.trim()) {
        const bc = body.barcode.trim();
        const existingPrimary = await tx
          .select()
          .from(productBarcodes)
          .where(and(eq(productBarcodes.productId, id), eq(productBarcodes.isPrimary, true)))
          .limit(1);

        if (existingPrimary[0] && existingPrimary[0].variantId === null) {
          await tx
            .update(productBarcodes)
            .set({ barcode: bc })
            .where(eq(productBarcodes.id, existingPrimary[0].id));
        } else if (!existing.hasVariants) {
          await tx
            .insert(productBarcodes)
            .values({
              productId: id,
              variantId: null,
              barcode: bc,
              format: bc.length === 13 ? 'EAN13' : 'CODE128',
              isPrimary: true,
            })
            .onConflictDoNothing();
        }
      }

      if (Array.isArray(body.variants)) {
        for (const v of body.variants) {
          const vCost = Math.max(0, Math.round(Number(v.costPrice) || 0));
          const vSell = Math.max(0, Math.round(Number(v.sellPrice) || 0));
          if (v.id) {
            const [prevVar] = await tx
              .select()
              .from(productVariants)
              .where(and(eq(productVariants.id, Number(v.id)), eq(productVariants.productId, id)))
              .limit(1);
            if (!prevVar) continue;

            await tx
              .update(productVariants)
              .set({
                name: String(v.name || '').trim() || prevVar.name,
                costPrice: vCost,
                sellPrice: vSell,
                isActive: v.isActive !== false,
              })
              .where(and(eq(productVariants.id, prevVar.id), eq(productVariants.productId, id)));

            if (vCost !== prevVar.costPrice || vSell !== prevVar.sellPrice) {
              await tx.insert(priceHistory).values({
                branchId,
                productId: id,
                variantId: prevVar.id,
                userId: req.actor?.id,
                userName: req.actor?.name || 'Sistem',
                oldCostPrice: prevVar.costPrice,
                newCostPrice: vCost,
                oldSellPrice: prevVar.sellPrice,
                newSellPrice: vSell,
                reason: `${priceReason} (${prevVar.name})`,
              });
            }
          } else if (String(v.name || '').trim()) {
            const vSku = String(v.sku || `${existing.sku}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`).trim();
            const [createdVar] = await tx
              .insert(productVariants)
              .values({
                productId: id,
                name: String(v.name).trim(),
                attributesJson: v.attributes || {},
                sku: vSku,
                costPrice: vCost,
                sellPrice: vSell,
                isActive: true,
              })
              .returning();
            await tx.insert(inventory).values({
              branchId,
              productId: id,
              variantId: createdVar.id,
              quantity: Math.max(0, Math.floor(Number(v.stock) || 0)),
            });
            await tx.update(products).set({ hasVariants: true }).where(eq(products.id, id));
          }
        }
      }
    });

    await writeAuditLog({
      branchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'UPDATE_PRODUCT',
      entityType: 'PRODUCT',
      entityId: id,
      summary: `Memperbarui produk "${body.name || existing.name}" (HPP: ${newCostPrice}, Jual: ${newSellPrice})`,
      beforeJson: { costPrice: existing.costPrice, sellPrice: existing.sellPrice, name: existing.name },
      afterJson: { costPrice: newCostPrice, sellPrice: newSellPrice, name: body.name || existing.name },
    });

    const list = await getHydratedProducts({ allBranches: false, branchId }, true);
    return res.json({ product: list.find((p) => p.id === id) });
  } catch (err) {
    return sanitizeError(res, 400, 'Gagal memperbarui produk. Pastikan SKU dan Barcode unik.', err);
  }
});

apiRouter.get(
  '/products/:id/price-history',
  requireAuth,
  requireAnyPermission(['catalog.view', 'catalog.manage', 'audit.view']),
  async (req: AuthRequest, res) => {
    try {
      const scope = await resolveBranchScope(req.actor!, req.query.branchId);
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID produk tidak valid.' });

      const [prod] = await db.select({ id: products.id, branchId: products.branchId }).from(products).where(eq(products.id, id)).limit(1);
      if (!prod) return res.status(404).json({ error: 'Produk tidak ditemukan.' });
      if (req.actor!.roleCode !== 'OWNER' && prod.branchId !== req.actor!.assignedBranchId) {
        return res.status(403).json({ error: 'Akses ditolak: riwayat harga milik cabang lain.' });
      }
      if (!scope.allBranches && scope.branchId && prod.branchId !== scope.branchId) {
        return res.status(403).json({ error: 'Akses ditolak: produk tidak termasuk dalam filter cabang.' });
      }

      const bCond = branchCondition(priceHistory.branchId, scope);
      const rows = await db
        .select({
          history: priceHistory,
          variantName: productVariants.name,
        })
        .from(priceHistory)
        .leftJoin(productVariants, eq(priceHistory.variantId, productVariants.id))
        .where(bCond ? and(eq(priceHistory.productId, id), bCond) : eq(priceHistory.productId, id))
        .orderBy(desc(priceHistory.createdAt))
        .limit(50);

      return res.json({
        history: rows.map((r) => ({
          ...r.history,
          variantName: r.variantName || '',
        })),
      });
    } catch (err) {
      return sanitizeError(res, 500, 'Gagal memuat riwayat perubahan harga.', err);
    }
  }
);

apiRouter.post('/products/:id/duplicate', requireAuth, requirePermission('catalog.manage'), async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID produk tidak valid.' });
    const [srcRow] = await db.select().from(products).where(eq(products.id, id)).limit(1);
    if (!srcRow) return res.status(404).json({ error: 'Produk sumber tidak ditemukan.' });
    if (req.actor!.roleCode !== 'OWNER' && srcRow.branchId !== req.actor!.assignedBranchId) {
      return res.status(403).json({ error: 'Akses ditolak: produk milik cabang lain.' });
    }
    const branchId = srcRow.branchId;
    const list = await getHydratedProducts({ allBranches: false, branchId }, true);
    const src = list.find((p) => p.id === id);
    if (!src) return res.status(404).json({ error: 'Produk sumber tidak ditemukan di cabang aktif.' });

    const suffix = Math.random().toString(36).slice(2, 6).toUpperCase();
    const newSku = `${src.sku}-COPY-${suffix}`;
    const [dup] = await db
      .insert(products)
      .values({
        branchId,
        categoryId: src.categoryId,
        unitId: src.unitId,
        name: `${src.name} (Salinan)`,
        sku: newSku,
        brand: src.brand,
        description: src.description,
        imageUrl: src.imageUrl,
        costPrice: src.costPrice,
        sellPrice: src.sellPrice,
        minStock: src.minStock,
        hasVariants: false,
        isActive: true,
        isArchived: false,
        isDemo: false,
      })
      .returning();

    await db.insert(inventory).values({
      branchId,
      productId: dup.id,
      variantId: null,
      quantity: 0,
    });

    await writeAuditLog({
      branchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'DUPLICATE_PRODUCT',
      entityType: 'PRODUCT',
      entityId: dup.id,
      summary: `Menduplikasi produk "${src.name}" menjadi "${dup.name}" (${newSku})`,
    });

    const updated = await getHydratedProducts({ allBranches: false, branchId }, false);
    return res.status(201).json({ product: updated.find((p) => p.id === dup.id) });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal menduplikasi produk.', err);
  }
});

apiRouter.post('/products/:id/archive', requireAuth, requirePermission('catalog.manage'), async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID produk tidak valid.' });
    const [existing] = await db.select().from(products).where(eq(products.id, id)).limit(1);
    if (!existing) return res.status(404).json({ error: 'Produk tidak ditemukan.' });
    if (req.actor!.roleCode !== 'OWNER' && existing.branchId !== req.actor!.assignedBranchId) {
      return res.status(403).json({ error: 'Akses ditolak: produk milik cabang lain.' });
    }
    const branchId = existing.branchId;
    const { isArchived } = req.body || {};
    const [updated] = await db
      .update(products)
      .set({ isArchived: Boolean(isArchived), isActive: !isArchived, updatedAt: new Date() })
      .where(and(eq(products.id, id), eq(products.branchId, branchId)))
      .returning();
    if (!updated) return res.status(404).json({ error: 'Produk tidak ditemukan di cabang aktif.' });

    await writeAuditLog({
      branchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: isArchived ? 'ARCHIVE_PRODUCT' : 'RESTORE_PRODUCT',
      entityType: 'PRODUCT',
      entityId: id,
      summary: `${isArchived ? 'Mengarsipkan' : 'Mengaktifkan kembali'} produk "${updated.name}" (#${id})`,
    });
    return res.json({ success: true });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal mengubah status arsip produk.', err);
  }
});

apiRouter.post('/products/barcode-register', requireAuth, requirePermission('catalog.manage'), async (req: AuthRequest, res) => {
  try {
    const { productId, variantId, barcode, format } = req.body || {};
    if (!productId || !barcode || typeof barcode !== 'string') {
      return res.status(400).json({ error: 'Produk dan kode barcode wajib diisi.' });
    }
    const [prod] = await db
      .select({ id: products.id, name: products.name, branchId: products.branchId })
      .from(products)
      .where(eq(products.id, Number(productId)))
      .limit(1);
    if (!prod) {
      return res.status(404).json({ error: 'Produk tidak ditemukan.' });
    }
    if (req.actor!.roleCode !== 'OWNER' && prod.branchId !== req.actor!.assignedBranchId) {
      return res.status(403).json({ error: 'Akses ditolak: produk milik cabang lain.' });
    }
    const branchId = prod.branchId;

    const cleanCode = barcode.trim();
    const [created] = await db
      .insert(productBarcodes)
      .values({
        productId: prod.id,
        variantId: variantId ? Number(variantId) : null,
        barcode: cleanCode,
        format: typeof format === 'string' ? format : 'CODE128',
        isPrimary: false,
      })
      .returning();

    await writeAuditLog({
      branchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'REGISTER_BARCODE',
      entityType: 'PRODUCT',
      entityId: prod.id,
      summary: `Mendaftarkan barcode baru "${cleanCode}" ke produk "${prod.name}"`,
    });

    return res.status(201).json({ barcode: created });
  } catch (err) {
    return sanitizeError(res, 400, 'Barcode tersebut sudah terdaftar pada produk lain.', err);
  }
});

apiRouter.post('/products/import-csv', requireAuth, requirePermission('catalog.manage'), async (req: AuthRequest, res) => {
  try {
    const { rows } = req.body || {};
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ error: 'Tidak ada baris produk untuk diimpor.' });
    }

    const branchId = await resolveWriteBranchId(req.actor!, req.body?.branchId);
    const allCats = await db.select().from(categories).where(eq(categories.type, 'product'));
    const allUnits = await db.select().from(units);
    let importedCount = 0;

    await db.transaction(async (tx) => {
      for (const r of rows) {
        const sku = String(r.sku || '').trim();
        const name = String(r.name || '').trim();
        if (!sku || !name) continue;

        let cat = allCats.find((c) => c.name.toLowerCase() === String(r.category || '').toLowerCase());
        if (!cat && r.category) {
          const [newCat] = await tx
            .insert(categories)
            .values({ name: String(r.category).trim(), type: 'product' })
            .returning();
          allCats.push(newCat);
          cat = newCat;
        }
        let unit = allUnits.find(
          (u) => u.symbol.toLowerCase() === String(r.unit || '').toLowerCase() || u.name.toLowerCase() === String(r.unit || '').toLowerCase()
        );
        if (!unit) unit = allUnits[0];

        const newCost = Math.max(0, Math.round(Number(r.costPrice) || 0));
        const newSell = Math.max(0, Math.round(Number(r.sellPrice) || 0));

        const existing = await tx
          .select()
          .from(products)
          .where(and(eq(products.sku, sku), eq(products.branchId, branchId)))
          .limit(1);

        if (existing[0]) {
          await tx
            .update(products)
            .set({
              name,
              categoryId: cat?.id ?? existing[0].categoryId,
              unitId: unit?.id ?? existing[0].unitId,
              brand: String(r.brand || existing[0].brand),
              costPrice: newCost,
              sellPrice: newSell,
              minStock: Math.max(0, Math.floor(Number(r.minStock) || 5)),
              description: String(r.description || existing[0].description),
              updatedAt: new Date(),
            })
            .where(eq(products.id, existing[0].id));

          if (newCost !== existing[0].costPrice || newSell !== existing[0].sellPrice) {
            await tx.insert(priceHistory).values({
              branchId,
              productId: existing[0].id,
              variantId: null,
              userId: req.actor?.id,
              userName: req.actor?.name || 'Sistem',
              oldCostPrice: existing[0].costPrice,
              newCostPrice: newCost,
              oldSellPrice: existing[0].sellPrice,
              newSellPrice: newSell,
              reason: 'Pembaruan melalui Import CSV',
            });
          }
        } else {
          const [prod] = await tx
            .insert(products)
            .values({
              branchId,
              categoryId: cat?.id ?? null,
              unitId: unit?.id ?? null,
              name,
              sku,
              brand: String(r.brand || 'Umum'),
              costPrice: newCost,
              sellPrice: newSell,
              minStock: Math.max(0, Math.floor(Number(r.minStock) || 5)),
              description: String(r.description || ''),
              isActive: true,
              isDemo: false,
            })
            .returning();

          await tx.insert(inventory).values({
            branchId,
            productId: prod.id,
            variantId: null,
            quantity: Math.max(0, Math.floor(Number(r.stock) || 0)),
          });

          if (r.barcode && String(r.barcode).trim()) {
            await tx
              .insert(productBarcodes)
              .values({
                productId: prod.id,
                variantId: null,
                barcode: String(r.barcode).trim(),
                format: 'EAN13',
                isPrimary: true,
              })
              .onConflictDoNothing();
          }
        }
        importedCount++;
      }
    });

    await writeAuditLog({
      branchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'IMPORT_CSV',
      entityType: 'PRODUCT',
      summary: `Mengimpor ${importedCount} produk dari file CSV`,
    });

    return res.json({ importedCount });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal mengimpor katalog CSV.', err);
  }
});

apiRouter.post('/inventory/adjust', requireAuth, requirePermission('stock.adjust'), async (req: AuthRequest, res) => {
  try {
    const { productId, variantId, type, quantity, note } = req.body || {};
    const pId = Number(productId);
    const vId = variantId ? Number(variantId) : null;
    const qtyInput = Math.floor(Number(quantity) || 0);
    if (!Number.isInteger(pId) || !['IN', 'OUT', 'ADJUSTMENT'].includes(type)) {
      return res.status(400).json({ error: 'Parameter penyesuaian stok tidak valid.' });
    }

    const writeBranchId = await resolveWriteBranchId(req.actor!, req.body?.branchId);
    const result = await db.transaction(async (tx) => {
      const [prod] = await tx
        .select({ id: products.id, name: products.name, branchId: products.branchId })
        .from(products)
        .where(eq(products.id, pId))
        .limit(1);
      if (!prod) {
        throw new Error('NOT_FOUND:Produk tidak ditemukan.');
      }
      if (prod.branchId !== writeBranchId) {
        throw new Error('FORBIDDEN:Akses ditolak: Anda tidak dapat menyesuaikan stok produk cabang lain.');
      }
      if (vId) {
        const [variantRow] = await tx
          .select({ id: productVariants.id })
          .from(productVariants)
          .where(and(eq(productVariants.id, vId), eq(productVariants.productId, pId)))
          .limit(1);
        if (!variantRow) {
          throw new Error('NOT_FOUND:Varian produk tidak ditemukan.');
        }
      }

      const invRows = await tx
        .select()
        .from(inventory)
        .where(
          vId
            ? and(eq(inventory.branchId, writeBranchId), eq(inventory.productId, pId), eq(inventory.variantId, vId))
            : and(eq(inventory.branchId, writeBranchId), eq(inventory.productId, pId), sql`${inventory.variantId} IS NULL`)
        )
        .for('update')
        .limit(1);

      let inv = invRows[0];
      if (!inv) {
        [inv] = await tx
          .insert(inventory)
          .values({ branchId: writeBranchId, productId: pId, variantId: vId, quantity: 0 })
          .returning();
      }

      const prevQty = inv.quantity;
      let newQty = prevQty;
      if (type === 'IN') newQty = prevQty + Math.max(0, qtyInput);
      else if (type === 'OUT') newQty = Math.max(0, prevQty - Math.max(0, qtyInput));
      else newQty = Math.max(0, qtyInput);

      const delta = newQty - prevQty;

      await tx
        .update(inventory)
        .set({ quantity: newQty, updatedAt: new Date() })
        .where(eq(inventory.id, inv.id));

      const [movement] = await tx.insert(stockMovements).values({
        branchId: writeBranchId,
        productId: pId,
        variantId: vId,
        userId: req.actor?.id,
        type,
        quantityDelta: delta,
        previousQty: prevQty,
        newQty,
        referenceType: 'MANUAL',
        referenceId: `ADJ-${Date.now()}`,
        note: String(note || '').trim() || `Penyesuaian stok (${type})`,
      }).returning();
      await enqueueEdgeEvent(tx, writeBranchId, 'INVENTORY_ADJUSTED', { movement }, undefined, req.actor);

      return { productName: prod.name, prevQty, newQty, delta };
    });

    await writeAuditLog({
      branchId: writeBranchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'STOCK_ADJUST',
      entityType: 'INVENTORY',
      entityId: pId,
      summary: `Penyesuaian stok "${result.productName}": ${result.prevQty} -> ${result.newQty} (${result.delta >= 0 ? '+' : ''}${result.delta})`,
    });

    return res.json(result);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.startsWith('FORBIDDEN:')) return res.status(403).json({ error: msg.replace('FORBIDDEN:', '') });
    if (msg.startsWith('NOT_FOUND:')) return res.status(404).json({ error: msg.replace('NOT_FOUND:', '') });
    return sanitizeError(res, 500, 'Gagal memperbarui stok barang.', err);
  }
});

apiRouter.get(
  '/inventory/movements',
  requireAuth,
  requireAnyPermission(['catalog.view', 'stock.adjust', 'audit.view']),
  async (req: AuthRequest, res) => {
    try {
      const scope = await resolveBranchScope(req.actor!, req.query.branchId);
      const bCond = branchCondition(stockMovements.branchId, scope);
      const productId = req.query.productId ? Number(req.query.productId) : null;
      const conds = [];
      if (bCond) conds.push(bCond);
      if (productId) conds.push(eq(stockMovements.productId, productId));
      const whereClause = conds.length > 0 ? and(...conds) : undefined;

      const rows = await db
        .select({
          movement: stockMovements,
          productName: products.name,
          userName: users.name,
          branchName: branches.name,
        })
        .from(stockMovements)
        .leftJoin(products, eq(stockMovements.productId, products.id))
        .leftJoin(users, eq(stockMovements.userId, users.id))
        .leftJoin(branches, eq(stockMovements.branchId, branches.id))
        .where(whereClause)
        .orderBy(desc(stockMovements.createdAt))
        .limit(150);

      return res.json({
        scope,
        movements: rows.map((r) => ({
          ...r.movement,
          productName: r.productName || 'Produk',
          userName: r.userName || 'Sistem',
          branchName: r.branchName || '',
        })),
      });
    } catch (err) {
      return sanitizeError(res, 500, 'Gagal memuat riwayat mutasi stok.', err);
    }
  }
);

// ---------------------------------------------------------------------------
// POS CHECKOUT, OFFLINE SYNC, TRANSACTION HISTORY, VOID & REFUND
// ---------------------------------------------------------------------------

apiRouter.post('/sales', requireAuth, requirePermission('pos.sell'), async (req: AuthRequest, res) => {
  try {
    const body = req.body || {};
    const branchId = await resolveWriteBranchId(req.actor!, body.branchId);
    const clientMutationId =
      typeof body.clientMutationId === 'string' && body.clientMutationId.trim()
        ? body.clientMutationId.trim()
        : crypto.randomUUID();

    if (clientMutationId.length > 128) {
      return res.status(400).json({ error: 'clientMutationId tidak valid.' });
    }

    if (clientMutationId) {
      const existingSale = await db
        .select()
        .from(sales)
        .where(eq(sales.clientMutationId, clientMutationId))
        .limit(1);
      if (existingSale[0]) {
        if (existingSale[0].branchId !== branchId) {
          return res.status(403).json({ error: 'Akses ditolak: mutasi offline berasal dari cabang lain.' });
        }
        const [items, pays, [inv]] = await Promise.all([
          db.select().from(saleItems).where(eq(saleItems.saleId, existingSale[0].id)),
          db.select().from(payments).where(eq(payments.saleId, existingSale[0].id)),
          db.select().from(invoices).where(eq(invoices.saleId, existingSale[0].id)).limit(1),
        ]);
        return res.json({
          sale: { ...existingSale[0], items, payments: pays, invoice: inv || null },
          alreadySynced: true,
        });
      }
    }

    const itemsInput: Array<{
      productId: number;
      variantId?: number | null;
      qty: number;
      unitPrice?: number;
      discountAmount?: number;
    }> = Array.isArray(body.items) ? body.items : [];

    if (itemsInput.length === 0) {
      return res.status(400).json({ error: 'Keranjang belanja masih kosong.' });
    }

    const paymentsInput: Array<{ method: string; amount: number; referenceCode?: string }> =
      Array.isArray(body.payments) ? body.payments : [];

    if (paymentsInput.length === 0) {
      return res.status(400).json({ error: 'Metode pembayaran belum dipilih.' });
    }

    const settings = await getBranchSettings(branchId);
    const canEditPrice =
      req.actor!.roleCode === 'OWNER' || req.actor!.permissions.includes('pos.edit_price');
    const canDiscount =
      req.actor!.roleCode === 'OWNER' || req.actor!.permissions.includes('pos.discount');

    const cartDiscountType = body.cartDiscountType === 'percent' ? 'percent' : 'fixed';
    const cartDiscountValue = Math.max(0, Number(body.cartDiscountValue) || 0);
    const additionalFee = Math.max(0, Math.round(Number(body.additionalFee) || 0));

    if ((cartDiscountValue > 0 || itemsInput.some((i) => (Number(i.discountAmount) || 0) > 0)) && !canDiscount) {
      return res.status(403).json({ error: 'Akun Anda tidak memiliki izin memberikan diskon.' });
    }

    if (
      req.actor!.roleCode === 'KASIR' &&
      cartDiscountType === 'percent' &&
      settings &&
      cartDiscountValue > settings.maxCashierDiscountPct
    ) {
      return res.status(403).json({
        error: `Diskon kasir melebihi batas maksimal (${settings.maxCashierDiscountPct}%). Hubungi Supervisor.`,
      });
    }

    const createdSale = await db.transaction(async (tx) => {
      // Advisory lock per branch for sequential invoice generation & clean concurrency
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${910000 + branchId})`);

      const resolvedLines: Array<{
        productId: number;
        variantId: number | null;
        productName: string;
        variantName: string;
        sku: string;
        qty: number;
        unitCost: number;
        unitPrice: number;
        discountAmount: number;
        lineTotal: number;
        invId: number;
        prevQty: number;
      }> = [];

      // Merge duplicate line requests onto the same inventory check so total requested qty doesn't exceed locked stock
      const requestedStockTotal = new Map<string, number>();

      for (const item of itemsInput) {
        const pId = Number(item.productId);
        const vId = item.variantId ? Number(item.variantId) : null;
        const qty = Math.floor(Number(item.qty) || 0);
        if (!Number.isInteger(pId) || qty <= 0) {
          throw new Error('VALIDATION:Jumlah barang harus lebih dari 0.');
        }

        const [prod] = await tx
          .select()
          .from(products)
          .where(eq(products.id, pId))
          .limit(1);
        if (!prod) {
          throw new Error(`VALIDATION:Produk #${pId} tidak ditemukan.`);
        }
        if (prod.branchId !== branchId) {
          throw new Error(`FORBIDDEN:Akses ditolak: produk "${prod.name}" milik cabang lain.`);
        }
        if (!prod.isActive || prod.isArchived) {
          throw new Error(`VALIDATION:Produk "${prod.name}" sedang nonaktif atau diarsipkan.`);
        }

        let variantName = '';
        let sku = prod.sku;
        let catalogCost = prod.costPrice;
        let catalogPrice = prod.sellPrice;

        if (vId) {
          const [variant] = await tx
            .select()
            .from(productVariants)
            .where(and(eq(productVariants.id, vId), eq(productVariants.productId, pId)))
            .limit(1);
          if (!variant) throw new Error('VALIDATION:Varian produk tidak ditemukan.');
          variantName = variant.name;
          sku = variant.sku;
          catalogCost = variant.costPrice;
          catalogPrice = variant.sellPrice;
        }

        const requestedPrice =
          item.unitPrice !== undefined ? Math.max(0, Math.round(Number(item.unitPrice))) : catalogPrice;
        const unitPrice = requestedPrice !== catalogPrice && canEditPrice ? requestedPrice : catalogPrice;
        if (requestedPrice !== catalogPrice && !canEditPrice) {
          throw new Error('PERMISSION:Akun Anda tidak diizinkan mengubah harga jual produk.');
        }

        const invRows = await tx
          .select()
          .from(inventory)
          .where(
            vId
              ? and(eq(inventory.branchId, branchId), eq(inventory.productId, pId), eq(inventory.variantId, vId))
              : and(eq(inventory.branchId, branchId), eq(inventory.productId, pId), sql`${inventory.variantId} IS NULL`)
          )
          .for('update')
          .limit(1);

        const inv = invRows[0];
        const stockKey = `${pId}-${vId ?? 'base'}`;
        const prevRequested = requestedStockTotal.get(stockKey) || 0;
        const cumulativeQty = prevRequested + qty;
        if (!inv || inv.quantity < cumulativeQty) {
          throw new Error(
            `CONFLICT:Stok "${prod.name}${variantName ? ` (${variantName})` : ''}" tidak mencukupi (tersedia ${inv?.quantity ?? 0}, diminta ${cumulativeQty}).`
          );
        }
        requestedStockTotal.set(stockKey, cumulativeQty);

        const disc = Math.max(0, Math.min(unitPrice * qty, Math.round(Number(item.discountAmount) || 0)));
        resolvedLines.push({
          productId: pId,
          variantId: vId,
          productName: prod.name,
          variantName,
          sku,
          qty,
          unitCost: catalogCost,
          unitPrice,
          discountAmount: disc,
          lineTotal: unitPrice * qty - disc,
          invId: inv.id,
          prevQty: inv.quantity - prevRequested,
        });
      }

      const totals = calculateCartTotals(
        resolvedLines.map((l) => ({
          qty: l.qty,
          unitPrice: l.unitPrice,
          unitCost: l.unitCost,
          discountAmount: l.discountAmount,
        })),
        { type: cartDiscountType, value: cartDiscountValue },
        additionalFee,
        { enabled: Boolean(settings?.taxEnabled), rate: settings?.taxRate ?? 0 }
      );

      const paySummary = calculatePaymentSummary(totals.grandTotal, paymentsInput);
      if (!paySummary.isSufficient) {
        throw new Error(
          `VALIDATION:Jumlah pembayaran kurang sebesar Rp ${paySummary.shortfall.toLocaleString('id-ID')}.`
        );
      }

      const countRows = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(sales)
        .where(eq(sales.branchId, branchId));
      let nextSeq = (countRows[0]?.count ?? 0) + 1;
      const now = body.soldAt ? new Date(body.soldAt) : new Date();
      let invoiceNumber = generateInvoiceNumber(settings?.invoicePrefix || 'INV', now, nextSeq);

      // Guaranteed collision-free invoice sequence
      for (let attempt = 0; attempt < 5; attempt++) {
        const dupInv = await tx
          .select({ id: sales.id })
          .from(sales)
          .where(eq(sales.invoiceNumber, invoiceNumber))
          .limit(1);
        if (dupInv.length === 0) break;
        nextSeq++;
        invoiceNumber = generateInvoiceNumber(settings?.invoicePrefix || 'INV', now, nextSeq);
      }
      const finalDupCheck = await tx
        .select({ id: sales.id })
        .from(sales)
        .where(eq(sales.invoiceNumber, invoiceNumber))
        .limit(1);
      if (finalDupCheck.length > 0) {
        invoiceNumber = `${invoiceNumber}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
      }

      const [sale] = await tx
        .insert(sales)
        .values({
          clientMutationId,
          branchId,
          cashierId: req.actor?.id ?? null,
          cashierName: req.actor?.name || 'Kasir',
          deviceId: isDeviceActor(req.actor) ? req.actor.deviceId : null,
          deviceName: isDeviceActor(req.actor) ? req.actor.deviceName : 'Perangkat tidak diketahui',
          edgeNodeId: isDeviceActor(req.actor) ? req.actor.edgeNodeId : null,
          invoiceNumber,
          customerName: String(body.customerName || 'Pelanggan Umum').trim() || 'Pelanggan Umum',
          subtotal: totals.subtotal,
          itemDiscountTotal: totals.itemDiscountTotal,
          cartDiscountType,
          cartDiscountValue,
          cartDiscountAmount: totals.cartDiscountAmount,
          additionalFee,
          taxAmount: totals.taxAmount,
          grandTotal: totals.grandTotal,
          cogsTotal: totals.cogsTotal,
          grossProfit: totals.grossProfit,
          paidAmount: paySummary.paidAmount,
          changeAmount: paySummary.changeAmount,
          status: 'COMPLETED',
          paymentSummary: paySummary.summaryText,
          notes: String(body.notes || '').trim(),
          isDemo: false,
          soldAt: now,
        })
        .returning();

      for (const line of resolvedLines) {
        await tx.insert(saleItems).values({
          saleId: sale.id,
          productId: line.productId,
          variantId: line.variantId,
          productName: line.productName,
          variantName: line.variantName,
          sku: line.sku,
          qty: line.qty,
          unitCost: line.unitCost,
          unitPrice: line.unitPrice,
          discountAmount: line.discountAmount,
          lineTotal: line.lineTotal,
          refundedQty: 0,
        });

        const newQty = line.prevQty - line.qty;
        await tx
          .update(inventory)
          .set({ quantity: newQty, updatedAt: new Date() })
          .where(eq(inventory.id, line.invId));

        await tx.insert(stockMovements).values({
          branchId,
          productId: line.productId,
          variantId: line.variantId,
          userId: req.actor?.id,
          type: 'SALE',
          quantityDelta: -line.qty,
          previousQty: line.prevQty,
          newQty,
          referenceType: 'SALE',
          referenceId: invoiceNumber,
          note: `Penjualan ${invoiceNumber}`,
        });
      }

      for (const p of paymentsInput) {
        const amt = Math.max(0, Math.round(Number(p.amount) || 0));
        if (amt <= 0) continue;
        await tx.insert(payments).values({
          saleId: sale.id,
          method: String(p.method || 'TUNAI').toUpperCase(),
          amount: amt,
          referenceCode: String(p.referenceCode || '').trim(),
          paidAt: now,
        });
      }

      const [invRecord] = await tx
        .insert(invoices)
        .values({
          saleId: sale.id,
          invoiceNumber,
          paperSize: settings?.receiptPaperSize || '80mm',
          reprintCount: 0,
          issuedAt: now,
          snapshotJson: {
            invoiceNumber,
            grandTotal: totals.grandTotal,
            storeName: settings?.storeName,
          },
        })
        .returning();

      const saleCat = (
        await tx
          .select()
          .from(categories)
          .where(and(eq(categories.type, 'income'), eq(categories.name, 'Penjualan Produk')))
          .limit(1)
      )[0];

      const incomeDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      await tx.insert(incomeRecords).values({
        branchId,
        categoryId: saleCat?.id ?? null,
        userId: req.actor?.id,
        saleId: sale.id,
        transactionRef: invoiceNumber,
        incomeDate,
        sourceType: 'SALE',
        description: `Penjualan ${invoiceNumber} (${sale.customerName})`,
        amount: totals.grandTotal,
        paymentMethod: paySummary.summaryText,
        isDemo: false,
      });

      const insertedItems = await tx.select().from(saleItems).where(eq(saleItems.saleId, sale.id)).orderBy(asc(saleItems.id));
      const insertedPayments = await tx.select().from(payments).where(eq(payments.saleId, sale.id)).orderBy(asc(payments.id));
      const completedSale = { ...sale, items: insertedItems, payments: insertedPayments, invoice: invRecord };

      // On an Edge node, the business transaction and its replication intent
      // must commit together. If this insert fails, the entire sale rolls back
      // rather than silently creating a sale that can never reach the Cloud.
      await enqueueEdgeEvent(tx, branchId, 'SALE_CREATED', { sale: completedSale }, clientMutationId, req.actor);

      return completedSale;
    });

    await writeAuditLog({
      branchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'CREATE_SALE',
      entityType: 'SALE',
      entityId: createdSale.id,
      summary: `Transaksi ${createdSale.invoiceNumber} senilai Rp ${createdSale.grandTotal.toLocaleString('id-ID')} (${createdSale.paymentSummary})`,
    });

    broadcastRealtime({
      type: 'sale.created',
      branchId,
      invoiceNumber: createdSale.invoiceNumber,
      timestamp: new Date().toISOString(),
    });

    return res.status(201).json({ sale: createdSale, alreadySynced: false });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.startsWith('VALIDATION:')) return res.status(400).json({ error: msg.replace('VALIDATION:', '') });
    if (msg.startsWith('FORBIDDEN:') || msg.startsWith('PERMISSION:')) {
      return res.status(403).json({ error: msg.replace(/^(FORBIDDEN|PERMISSION):/, '') });
    }
    if (msg.startsWith('CONFLICT:')) return res.status(409).json({ error: msg.replace('CONFLICT:', '') });
    return sanitizeError(res, 500, 'Gagal menyimpan transaksi penjualan.', err);
  }
});

apiRouter.get(
  '/sales',
  requireAuth,
  requireAnyPermission(['pos.sell', 'finance.view', 'pos.void_sale', 'pos.refund']),
  async (req: AuthRequest, res) => {
    try {
      const scope = await resolveBranchScope(req.actor!, req.query.branchId);
      const bCond = branchCondition(sales.branchId, scope);
      const { startDate, endDate, paymentMethod, cashier, status, search } = req.query;
      const conditions = [];
      if (bCond) conditions.push(bCond);

      if (typeof startDate === 'string' && startDate) {
        conditions.push(gte(sales.soldAt, new Date(`${startDate}T00:00:00`)));
      }
      if (typeof endDate === 'string' && endDate) {
        conditions.push(lte(sales.soldAt, new Date(`${endDate}T23:59:59.999`)));
      }
      if (typeof status === 'string' && status && status !== 'ALL') {
        conditions.push(eq(sales.status, status));
      }

      const saleRows = await db
        .select({
          sale: sales,
          branchName: branches.name,
          branchCode: branches.code,
        })
        .from(sales)
        .leftJoin(branches, eq(sales.branchId, branches.id))
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(sales.soldAt))
        .limit(300);

      if (saleRows.length === 0) {
        return res.json({ scope, sales: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 1 } });
      }

      const saleIds = saleRows.map((r) => r.sale.id);
      const [allItems, allPayments, allInvoices] = await Promise.all([
        db.select().from(saleItems).where(inArray(saleItems.saleId, saleIds)),
        db.select().from(payments).where(inArray(payments.saleId, saleIds)),
        db.select().from(invoices).where(inArray(invoices.saleId, saleIds)),
      ]);

      let hydrated = saleRows.map((r) => ({
        ...r.sale,
        branchName: r.branchName || '',
        branchCode: r.branchCode || '',
        items: allItems.filter((i) => i.saleId === r.sale.id),
        payments: allPayments.filter((p) => p.saleId === r.sale.id),
        invoice: allInvoices.find((inv) => inv.saleId === r.sale.id) ?? null,
      }));

      if (typeof paymentMethod === 'string' && paymentMethod && paymentMethod !== 'ALL') {
        hydrated = hydrated.filter(
          (s) =>
            s.payments.some((p) => p.method === paymentMethod) ||
            s.paymentSummary.toUpperCase().includes(paymentMethod.toUpperCase())
        );
      }
      if (typeof cashier === 'string' && cashier && cashier !== 'ALL') {
        hydrated = hydrated.filter((s) => s.cashierName.toLowerCase() === cashier.toLowerCase());
      }
      if (typeof search === 'string' && search.trim()) {
        const q = search.trim().toLowerCase();
        hydrated = hydrated.filter(
          (s) =>
            s.invoiceNumber.toLowerCase().includes(q) ||
            s.customerName.toLowerCase().includes(q) ||
            s.branchName.toLowerCase().includes(q) ||
            s.items.some((it) => it.productName.toLowerCase().includes(q) || it.sku.toLowerCase().includes(q))
        );
      }

      const total = hydrated.length;
      const pageParam = req.query.page ? Math.max(1, Number(req.query.page) || 1) : 1;
      const limitParam = req.query.limit ? Math.min(200, Math.max(1, Number(req.query.limit) || 25)) : 200;
      const totalPages = Math.max(1, Math.ceil(total / limitParam));
      const safePage = Math.min(pageParam, totalPages);
      const paged = req.query.page
        ? hydrated.slice((safePage - 1) * limitParam, safePage * limitParam)
        : hydrated;

      return res.json({
        scope,
        sales: paged,
        pagination: { page: safePage, limit: limitParam, total, totalPages },
      });
    } catch (err) {
      return sanitizeError(res, 500, 'Gagal memuat riwayat transaksi.', err);
    }
  }
);

apiRouter.post('/sales/:id/reprint', requireAuth, requirePermission('pos.sell'), async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'ID transaksi tidak valid.' });
    }
    const [saleRow] = await db
      .select({ id: sales.id, branchId: sales.branchId })
      .from(sales)
      .where(eq(sales.id, id))
      .limit(1);
    if (!saleRow) return res.status(404).json({ error: 'Transaksi tidak ditemukan.' });

    if (req.actor!.roleCode !== 'OWNER' && saleRow.branchId !== req.actor!.assignedBranchId) {
      return res.status(403).json({ error: 'Akses ditolak: Anda tidak dapat mencetak ulang transaksi cabang lain.' });
    }

    const [inv] = await db.select().from(invoices).where(eq(invoices.saleId, id)).limit(1);
    if (!inv) return res.status(404).json({ error: 'Invoice tidak ditemukan.' });
    const [updated] = await db
      .update(invoices)
      .set({ reprintCount: inv.reprintCount + 1, lastPrintedAt: new Date() })
      .where(eq(invoices.id, inv.id))
      .returning();
    return res.json({ invoice: updated });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal mencatat cetak ulang nota.', err);
  }
});

apiRouter.post('/sales/:id/void', requireAuth, requirePermission('pos.void_sale'), async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'ID transaksi tidak valid.' });
    }
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Alasan pembatalan wajib diisi.' });

    const [sale] = await db.select().from(sales).where(eq(sales.id, id)).limit(1);
    if (!sale) return res.status(404).json({ error: 'Transaksi tidak ditemukan.' });

    if (req.actor!.roleCode !== 'OWNER' && sale.branchId !== req.actor!.assignedBranchId) {
      return res.status(403).json({ error: 'Akses ditolak: Anda tidak dapat membatalkan transaksi cabang lain.' });
    }
    if (sale.status === 'VOIDED') return res.status(400).json({ error: 'Transaksi sudah dibatalkan.' });

    const saleBranchId = sale.branchId;
    await db.transaction(async (tx) => {
      const items = await tx.select().from(saleItems).where(eq(saleItems.saleId, id));
      for (const item of items) {
        const remainingToRestore = item.qty - item.refundedQty;
        if (!item.productId || remainingToRestore <= 0) continue;

        const invRows = await tx
          .select()
          .from(inventory)
          .where(
            item.variantId
              ? and(eq(inventory.branchId, saleBranchId), eq(inventory.productId, item.productId), eq(inventory.variantId, item.variantId))
              : and(eq(inventory.branchId, saleBranchId), eq(inventory.productId, item.productId), sql`${inventory.variantId} IS NULL`)
          )
          .for('update')
          .limit(1);
        if (invRows[0]) {
          const prevQty = invRows[0].quantity;
          const newQty = prevQty + remainingToRestore;
          await tx.update(inventory).set({ quantity: newQty, updatedAt: new Date() }).where(eq(inventory.id, invRows[0].id));
          const [movement] = await tx.insert(stockMovements).values({
            branchId: saleBranchId,
            productId: item.productId,
            variantId: item.variantId,
            userId: req.actor?.id,
            type: 'VOID',
            quantityDelta: remainingToRestore,
            previousQty: prevQty,
            newQty,
            referenceType: 'VOID',
            referenceId: sale.invoiceNumber,
            note: `Pembatalan ${sale.invoiceNumber}: ${reason}`,
          }).returning();
          await enqueueEdgeEvent(tx, saleBranchId, 'STOCK_MOVEMENT_CREATED', { movement }, undefined, req.actor);
        }
      }

      const [updatedSale] = await tx
        .update(sales)
        .set({
          status: 'VOIDED',
          voidReason: reason,
          voidedByName: req.actor?.name || 'Supervisor',
          voidedAt: new Date(),
        })
        .where(eq(sales.id, id))
        .returning();
      await enqueueEdgeEvent(tx, saleBranchId, 'SALE_UPDATED', { sale: updatedSale }, undefined, req.actor);
    });

    await writeAuditLog({
      branchId: saleBranchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'VOID_SALE',
      entityType: 'SALE',
      entityId: id,
      summary: `Membatalkan transaksi ${sale.invoiceNumber}: ${reason}`,
    });

    return res.json({ success: true });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal membatalkan transaksi.', err);
  }
});

apiRouter.post('/sales/:id/refund', requireAuth, requirePermission('pos.refund'), async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'ID transaksi tidak valid.' });
    }
    const { items: refundItems, reason } = req.body || {};
    if (!Array.isArray(refundItems) || refundItems.length === 0) {
      return res.status(400).json({ error: 'Pilih minimal 1 item untuk direfund.' });
    }

    const [sale] = await db.select().from(sales).where(eq(sales.id, id)).limit(1);
    if (!sale) return res.status(404).json({ error: 'Transaksi tidak ditemukan.' });

    if (req.actor!.roleCode !== 'OWNER' && sale.branchId !== req.actor!.assignedBranchId) {
      return res.status(403).json({ error: 'Akses ditolak: Anda tidak dapat merefund transaksi cabang lain.' });
    }
    if (sale.status === 'VOIDED' || sale.status === 'REFUNDED') {
      return res.status(400).json({ error: 'Transaksi tidak dapat direfund lagi.' });
    }

    const saleBranchId = sale.branchId;
    let refundTotalAmount = 0;
    await db.transaction(async (tx) => {
      const currentItems = await tx.select().from(saleItems).where(eq(saleItems.saleId, id));
      let refundCogs = 0;

      for (const reqItem of refundItems) {
        const saleItem = currentItems.find((ci) => ci.id === Number(reqItem.saleItemId));
        if (!saleItem) continue;
        const maxRefundable = saleItem.qty - saleItem.refundedQty;
        const qtyToRefund = Math.min(maxRefundable, Math.max(0, Math.floor(Number(reqItem.qty) || 0)));
        if (qtyToRefund <= 0) continue;

        const perUnitNet = Math.round(saleItem.lineTotal / saleItem.qty);
        refundTotalAmount += perUnitNet * qtyToRefund;
        refundCogs += saleItem.unitCost * qtyToRefund;

        await tx
          .update(saleItems)
          .set({ refundedQty: saleItem.refundedQty + qtyToRefund })
          .where(eq(saleItems.id, saleItem.id));

        if (saleItem.productId) {
          const invRows = await tx
            .select()
            .from(inventory)
            .where(
              saleItem.variantId
                ? and(eq(inventory.branchId, saleBranchId), eq(inventory.productId, saleItem.productId), eq(inventory.variantId, saleItem.variantId))
                : and(eq(inventory.branchId, saleBranchId), eq(inventory.productId, saleItem.productId), sql`${inventory.variantId} IS NULL`)
            )
            .for('update')
            .limit(1);
          if (invRows[0]) {
            const prevQty = invRows[0].quantity;
            const newQty = prevQty + qtyToRefund;
            await tx.update(inventory).set({ quantity: newQty, updatedAt: new Date() }).where(eq(inventory.id, invRows[0].id));
            const [movement] = await tx.insert(stockMovements).values({
              branchId: saleBranchId,
              productId: saleItem.productId,
              variantId: saleItem.variantId,
              userId: req.actor?.id,
              type: 'REFUND',
              quantityDelta: qtyToRefund,
              previousQty: prevQty,
              newQty,
              referenceType: 'REFUND',
              referenceId: sale.invoiceNumber,
              note: `Retur ${qtyToRefund}x ${saleItem.productName}: ${reason || 'Pengembalian barang'}`,
            }).returning();
            await enqueueEdgeEvent(tx, saleBranchId, 'STOCK_MOVEMENT_CREATED', { movement }, undefined, req.actor);
          }
        }
      }

      if (refundTotalAmount <= 0) {
        throw new Error('VALIDATION:Tidak ada kuantitas valid untuk direfund.');
      }

      const refreshedItems = await tx.select().from(saleItems).where(eq(saleItems.saleId, id)).orderBy(asc(saleItems.id));
      const allFullyRefunded = refreshedItems.every((ri) => ri.refundedQty >= ri.qty);

      const newGrand = Math.max(0, sale.grandTotal - refundTotalAmount);
      const newCogs = Math.max(0, sale.cogsTotal - refundCogs);
      const newGross = Math.max(0, newGrand - sale.taxAmount - newCogs);

      const [updatedSale] = await tx
        .update(sales)
        .set({
          grandTotal: newGrand,
          cogsTotal: newCogs,
          grossProfit: newGross,
          status: allFullyRefunded ? 'REFUNDED' : 'PARTIAL_REFUND',
          notes: `${sale.notes ? sale.notes + ' | ' : ''}Refund Rp ${refundTotalAmount.toLocaleString('id-ID')}: ${reason || '-'}`,
        })
        .where(eq(sales.id, id))
        .returning();
      await enqueueEdgeEvent(tx, saleBranchId, 'SALE_REFUNDED', {
        sale: updatedSale,
        items: refreshedItems.map((item, itemIndex) => ({ itemIndex, refundedQty: item.refundedQty })),
      }, undefined, req.actor);
    });

    await writeAuditLog({
      branchId: saleBranchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'REFUND_SALE',
      entityType: 'SALE',
      entityId: id,
      summary: `Memproses refund ${sale.invoiceNumber} senilai Rp ${refundTotalAmount.toLocaleString('id-ID')}`,
    });

    return res.json({ success: true, refundTotalAmount });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.startsWith('VALIDATION:')) return res.status(400).json({ error: msg.replace('VALIDATION:', '') });
    return sanitizeError(res, 500, 'Gagal memproses refund transaksi.', err);
  }
});

// ---------------------------------------------------------------------------
// DASHBOARD & FINANCIAL REPORTS (BRANCH ISOLATED & PERMISSION GUARDED)
// ---------------------------------------------------------------------------

apiRouter.get('/dashboard', requireAuth, requirePermission('finance.view'), async (req: AuthRequest, res) => {
  try {
    const scope = await resolveBranchScope(req.actor!, req.query.branchId);
    const salesBranchCond = branchCondition(sales.branchId, scope);
    const incomeBranchCond = branchCondition(incomeRecords.branchId, scope);
    const expenseBranchCond = branchCondition(expenses.branchId, scope);

    const preset = (req.query.preset as DateRangePreset) || 'today';
    const { startDate, endDate, label } = resolveDateRange(
      preset,
      req.query.startDate as string | undefined,
      req.query.endDate as string | undefined
    );

    const startTs = new Date(`${startDate}T00:00:00`);
    const endTs = new Date(`${endDate}T23:59:59.999`);

    const periodSalesRows = await db
      .select({
        sale: sales,
        branchName: branches.name,
        branchCode: branches.code,
      })
      .from(sales)
      .leftJoin(branches, eq(sales.branchId, branches.id))
      .where(
        salesBranchCond
          ? and(salesBranchCond, gte(sales.soldAt, startTs), lte(sales.soldAt, endTs))
          : and(gte(sales.soldAt, startTs), lte(sales.soldAt, endTs))
      )
      .orderBy(desc(sales.soldAt));

    const periodSales = periodSalesRows.map((r) => ({
      ...r.sale,
      branchName: r.branchName || '',
      branchCode: r.branchCode || '',
    }));

    const periodIncomes = await db
      .select()
      .from(incomeRecords)
      .where(
        incomeBranchCond
          ? and(incomeBranchCond, gte(incomeRecords.incomeDate, startDate), lte(incomeRecords.incomeDate, endDate))
          : and(gte(incomeRecords.incomeDate, startDate), lte(incomeRecords.incomeDate, endDate))
      );

    const periodExpenses = await db
      .select()
      .from(expenses)
      .where(
        expenseBranchCond
          ? and(expenseBranchCond, gte(expenses.expenseDate, startDate), lte(expenses.expenseDate, endDate))
          : and(gte(expenses.expenseDate, startDate), lte(expenses.expenseDate, endDate))
      );

    const summary = calculateFinancialSummary({
      sales: periodSales,
      incomeRecords: periodIncomes,
      expenses: periodExpenses,
    });

    const hydratedProducts = await getHydratedProducts(scope, false);
    const lowStockProducts = hydratedProducts
      .filter((p) => p.isActive && p.stock <= p.minStock)
      .sort((a, b) => a.stock - b.stock)
      .slice(0, 8);

    const completedSaleIds = periodSales
      .filter((s) => s.status !== 'VOIDED' && s.status !== 'REFUNDED')
      .map((s) => s.id);

    const bestSellersMap = new Map<string, { name: string; sku: string; qty: number; revenue: number }>();
    if (completedSaleIds.length > 0) {
      const items = await db
        .select()
        .from(saleItems)
        .where(inArray(saleItems.saleId, completedSaleIds));
      for (const it of items) {
        const netQty = it.qty - it.refundedQty;
        if (netQty <= 0) continue;
        const key = `${it.productId}-${it.variantId ?? 'base'}`;
        const prev = bestSellersMap.get(key) || {
          name: it.variantName ? `${it.productName} (${it.variantName})` : it.productName,
          sku: it.sku,
          qty: 0,
          revenue: 0,
        };
        prev.qty += netQty;
        prev.revenue += it.lineTotal;
        bestSellersMap.set(key, prev);
      }
    }
    const topProducts = Array.from(bestSellersMap.values())
      .sort((a, b) => b.qty - a.qty)
      .slice(0, 5);

    const chartMap = new Map<string, { date: string; income: number; expense: number }>();
    const rangeStart = new Date(startTs);
    const diffDays = Math.min(30, Math.max(6, Math.ceil((endTs.getTime() - startTs.getTime()) / 86400000)));
    const chartStart =
      diffDays === 6 && startDate === endDate
        ? new Date(endTs.getFullYear(), endTs.getMonth(), endTs.getDate() - 6)
        : rangeStart;

    for (let d = new Date(chartStart); d <= endTs; d.setDate(d.getDate() + 1)) {
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      chartMap.set(key, { date: key, income: 0, expense: 0 });
    }

    const chartStartStr = `${chartStart.getFullYear()}-${String(chartStart.getMonth() + 1).padStart(2, '0')}-${String(chartStart.getDate()).padStart(2, '0')}`;
    const [chartSales, chartExpenses, chartOtherIncome] = await Promise.all([
      db
        .select()
        .from(sales)
        .where(
          salesBranchCond
            ? and(salesBranchCond, gte(sales.soldAt, chartStart), lte(sales.soldAt, endTs))
            : and(gte(sales.soldAt, chartStart), lte(sales.soldAt, endTs))
        ),
      db
        .select()
        .from(expenses)
        .where(
          expenseBranchCond
            ? and(expenseBranchCond, gte(expenses.expenseDate, chartStartStr), lte(expenses.expenseDate, endDate))
            : and(gte(expenses.expenseDate, chartStartStr), lte(expenses.expenseDate, endDate))
        ),
      db
        .select()
        .from(incomeRecords)
        .where(
          incomeBranchCond
            ? and(incomeBranchCond, gte(incomeRecords.incomeDate, chartStartStr), lte(incomeRecords.incomeDate, endDate))
            : and(gte(incomeRecords.incomeDate, chartStartStr), lte(incomeRecords.incomeDate, endDate))
        ),
    ]);

    for (const s of chartSales) {
      if (s.status === 'VOIDED' || s.status === 'REFUNDED') continue;
      const d = new Date(s.soldAt);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const slot = chartMap.get(key);
      if (slot) slot.income += s.grandTotal - s.taxAmount;
    }
    for (const inc of chartOtherIncome) {
      if (inc.sourceType === 'SALE') continue;
      const slot = chartMap.get(inc.incomeDate);
      if (slot) slot.income += inc.amount;
    }
    for (const exp of chartExpenses) {
      const slot = chartMap.get(exp.expenseDate);
      if (slot) slot.expense += exp.amount;
    }

    return res.json({
      scope,
      range: { startDate, endDate, label },
      summary,
      productCount: hydratedProducts.length,
      lowStockProducts,
      topProducts,
      chartSeries: Array.from(chartMap.values()),
      recentSales: periodSales.slice(0, 8),
    });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memuat ringkasan dashboard.', err);
  }
});

apiRouter.get('/finance/summary', requireAuth, requirePermission('finance.view'), async (req: AuthRequest, res) => {
  try {
    const scope = await resolveBranchScope(req.actor!, req.query.branchId);
    const salesBranchCond = branchCondition(sales.branchId, scope);
    const incomeBranchCond = branchCondition(incomeRecords.branchId, scope);
    const expenseBranchCond = branchCondition(expenses.branchId, scope);

    const preset = (req.query.preset as DateRangePreset) || 'thisMonth';
    const { startDate, endDate, label } = resolveDateRange(
      preset,
      req.query.startDate as string | undefined,
      req.query.endDate as string | undefined
    );

    const startTs = new Date(`${startDate}T00:00:00`);
    const endTs = new Date(`${endDate}T23:59:59.999`);

    const spanMs = Math.max(86400000, endTs.getTime() - startTs.getTime());
    const prevEndTs = new Date(startTs.getTime() - 1);
    const prevStartTs = new Date(prevEndTs.getTime() - spanMs);
    const fmt = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const prevStartStr = fmt(prevStartTs);
    const prevEndStr = fmt(prevEndTs);

    const [curSales, curIncomes, curExpenses, prevSales, prevIncomes, prevExpenses, allCats, allBranches] = await Promise.all([
      db
        .select()
        .from(sales)
        .where(
          salesBranchCond
            ? and(salesBranchCond, gte(sales.soldAt, startTs), lte(sales.soldAt, endTs))
            : and(gte(sales.soldAt, startTs), lte(sales.soldAt, endTs))
        ),
      db
        .select()
        .from(incomeRecords)
        .where(
          incomeBranchCond
            ? and(incomeBranchCond, gte(incomeRecords.incomeDate, startDate), lte(incomeRecords.incomeDate, endDate))
            : and(gte(incomeRecords.incomeDate, startDate), lte(incomeRecords.incomeDate, endDate))
        )
        .orderBy(desc(incomeRecords.incomeDate)),
      db
        .select()
        .from(expenses)
        .where(
          expenseBranchCond
            ? and(expenseBranchCond, gte(expenses.expenseDate, startDate), lte(expenses.expenseDate, endDate))
            : and(gte(expenses.expenseDate, startDate), lte(expenses.expenseDate, endDate))
        )
        .orderBy(desc(expenses.expenseDate)),
      db
        .select()
        .from(sales)
        .where(
          salesBranchCond
            ? and(salesBranchCond, gte(sales.soldAt, prevStartTs), lte(sales.soldAt, prevEndTs))
            : and(gte(sales.soldAt, prevStartTs), lte(sales.soldAt, prevEndTs))
        ),
      db
        .select()
        .from(incomeRecords)
        .where(
          incomeBranchCond
            ? and(incomeBranchCond, gte(incomeRecords.incomeDate, prevStartStr), lte(incomeRecords.incomeDate, prevEndStr))
            : and(gte(incomeRecords.incomeDate, prevStartStr), lte(incomeRecords.incomeDate, prevEndStr))
        ),
      db
        .select()
        .from(expenses)
        .where(
          expenseBranchCond
            ? and(expenseBranchCond, gte(expenses.expenseDate, prevStartStr), lte(expenses.expenseDate, prevEndStr))
            : and(gte(expenses.expenseDate, prevStartStr), lte(expenses.expenseDate, prevEndStr))
        ),
      db.select().from(categories),
      db.select({ id: branches.id, name: branches.name, code: branches.code }).from(branches),
    ]);

    const current = calculateFinancialSummary({
      sales: curSales,
      incomeRecords: curIncomes,
      expenses: curExpenses,
    });
    const previous = calculateFinancialSummary({
      sales: prevSales,
      incomeRecords: prevIncomes,
      expenses: prevExpenses,
    });

    const catNameMap = new Map(allCats.map((c) => [c.id, c.name]));
    const branchMap = new Map(allBranches.map((b) => [b.id, b]));

    const expenseByCat = new Map<string, number>();
    for (const e of curExpenses) {
      const catName = (e.categoryId && catNameMap.get(e.categoryId)) || 'Pengeluaran Lainnya';
      expenseByCat.set(catName, (expenseByCat.get(catName) || 0) + e.amount);
    }

    const incomeByCat = new Map<string, number>();
    if (current.salesOmzet > 0) {
      incomeByCat.set('Penjualan Produk (Net)', current.salesOmzet);
    }
    for (const inc of curIncomes) {
      if (inc.sourceType === 'SALE') continue;
      const catName = (inc.categoryId && catNameMap.get(inc.categoryId)) || 'Pendapatan Lainnya';
      incomeByCat.set(catName, (incomeByCat.get(catName) || 0) + inc.amount);
    }

    return res.json({
      scope,
      range: { startDate, endDate, label },
      current,
      previous,
      expenseBreakdown: Array.from(expenseByCat.entries()).map(([category, amount]) => ({ category, amount })),
      incomeBreakdown: Array.from(incomeByCat.entries()).map(([category, amount]) => ({ category, amount })),
      incomes: curIncomes.map((i) => ({
        ...i,
        branchName: branchMap.get(i.branchId)?.name || '',
        branchCode: branchMap.get(i.branchId)?.code || '',
        categoryName: (i.categoryId && catNameMap.get(i.categoryId)) || 'Pendapatan',
      })),
      expenses: curExpenses.map((e) => ({
        ...e,
        branchName: branchMap.get(e.branchId)?.name || '',
        branchCode: branchMap.get(e.branchId)?.code || '',
        categoryName: (e.categoryId && catNameMap.get(e.categoryId)) || 'Pengeluaran',
      })),
    });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memuat laporan keuangan.', err);
  }
});

apiRouter.get('/finance/expenses', requireAuth, requirePermission('finance.view'), async (req: AuthRequest, res) => {
  try {
    const scope = await resolveBranchScope(req.actor!, req.query.branchId);
    const bCond = branchCondition(expenses.branchId, scope);
    const conditions = [];
    if (bCond) conditions.push(bCond);
    if (typeof req.query.startDate === 'string' && req.query.startDate) {
      conditions.push(gte(expenses.expenseDate, req.query.startDate));
    }
    if (typeof req.query.endDate === 'string' && req.query.endDate) {
      conditions.push(lte(expenses.expenseDate, req.query.endDate));
    }

    const rows = await db
      .select({
        expense: expenses,
        categoryName: categories.name,
        branchName: branches.name,
        branchCode: branches.code,
      })
      .from(expenses)
      .leftJoin(categories, eq(expenses.categoryId, categories.id))
      .leftJoin(branches, eq(expenses.branchId, branches.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(expenses.expenseDate), desc(expenses.id))
      .limit(300);

    return res.json({
      scope,
      expenses: rows.map((r) => ({
        ...r.expense,
        categoryName: r.categoryName || 'Pengeluaran',
        branchName: r.branchName || '',
        branchCode: r.branchCode || '',
      })),
    });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memuat daftar pengeluaran.', err);
  }
});

apiRouter.get('/finance/income', requireAuth, requirePermission('finance.view'), async (req: AuthRequest, res) => {
  try {
    const scope = await resolveBranchScope(req.actor!, req.query.branchId);
    const bCond = branchCondition(incomeRecords.branchId, scope);
    const conditions = [];
    if (bCond) conditions.push(bCond);
    if (typeof req.query.startDate === 'string' && req.query.startDate) {
      conditions.push(gte(incomeRecords.incomeDate, req.query.startDate));
    }
    if (typeof req.query.endDate === 'string' && req.query.endDate) {
      conditions.push(lte(incomeRecords.incomeDate, req.query.endDate));
    }

    const rows = await db
      .select({
        income: incomeRecords,
        categoryName: categories.name,
        branchName: branches.name,
        branchCode: branches.code,
      })
      .from(incomeRecords)
      .leftJoin(categories, eq(incomeRecords.categoryId, categories.id))
      .leftJoin(branches, eq(incomeRecords.branchId, branches.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(incomeRecords.incomeDate), desc(incomeRecords.id))
      .limit(300);

    return res.json({
      scope,
      incomes: rows.map((r) => ({
        ...r.income,
        categoryName: r.categoryName || 'Pendapatan',
        branchName: r.branchName || '',
        branchCode: r.branchCode || '',
      })),
    });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memuat daftar pemasukan.', err);
  }
});

apiRouter.post('/finance/income', requireAuth, requirePermission('finance.manage'), async (req: AuthRequest, res) => {
  try {
    const branchId = await resolveWriteBranchId(req.actor!, req.body?.branchId);
    const { categoryId, incomeDate, sourceType, description, amount, paymentMethod } = req.body || {};
    const numAmount = Math.round(Number(amount) || 0);
    if (numAmount <= 0 || !description) {
      return res.status(400).json({ error: 'Nominal dan keterangan pemasukan wajib diisi.' });
    }
    const created = await db.transaction(async (tx) => {
      const [income] = await tx.insert(incomeRecords).values({
        branchId,
        categoryId: categoryId ? Number(categoryId) : null,
        userId: req.actor?.id,
        transactionRef: `INC-${Date.now().toString().slice(-6)}`,
        incomeDate: String(incomeDate || new Date().toISOString().slice(0, 10)),
        sourceType: sourceType === 'OTHER' ? 'OTHER' : 'MANUAL',
        description: String(description).trim(),
        amount: numAmount,
        paymentMethod: String(paymentMethod || 'TUNAI').toUpperCase(),
      }).returning();
      await enqueueEdgeEvent(tx, branchId, 'INCOME_CREATED', { income }, undefined, req.actor);
      return income;
    });

    await writeAuditLog({
      branchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'CREATE_INCOME',
      entityType: 'INCOME',
      entityId: created.id,
      summary: `Mencatat pemasukan manual Rp ${numAmount.toLocaleString('id-ID')}: ${created.description}`,
    });

    return res.status(201).json({ income: created });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal mencatat pemasukan.', err);
  }
});

apiRouter.post('/finance/expenses', requireAuth, requirePermission('finance.manage'), async (req: AuthRequest, res) => {
  try {
    const branchId = await resolveWriteBranchId(req.actor!, req.body?.branchId);
    const { categoryId, expenseDate, title, description, amount, paymentMethod, attachmentName, attachmentDataUrl } =
      req.body || {};
    const numAmount = Math.round(Number(amount) || 0);
    if (numAmount <= 0 || !title) {
      return res.status(400).json({ error: 'Judul pengeluaran dan nominal wajib diisi.' });
    }

    let isCogsRestock = false;
    if (categoryId) {
      const [cat] = await db.select().from(categories).where(eq(categories.id, Number(categoryId))).limit(1);
      if (cat && cat.name.toLowerCase().includes('stok')) {
        isCogsRestock = true;
      }
    }

    const created = await db.transaction(async (tx) => {
      const [expense] = await tx.insert(expenses).values({
        branchId,
        categoryId: categoryId ? Number(categoryId) : null,
        userId: req.actor?.id,
        expenseDate: String(expenseDate || new Date().toISOString().slice(0, 10)),
        title: String(title).trim(),
        description: String(description || '').trim(),
        amount: numAmount,
        paymentMethod: String(paymentMethod || 'TUNAI').toUpperCase(),
        isCogsRestock,
        attachmentName: String(attachmentName || '').slice(0, 120),
        attachmentDataUrl:
          typeof attachmentDataUrl === 'string' && attachmentDataUrl.startsWith('data:image/')
            ? attachmentDataUrl.slice(0, 500000)
            : '',
      }).returning();
      await enqueueEdgeEvent(tx, branchId, 'EXPENSE_CREATED', { expense }, undefined, req.actor);
      return expense;
    });

    await writeAuditLog({
      branchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'CREATE_EXPENSE',
      entityType: 'EXPENSE',
      entityId: created.id,
      summary: `Mencatat pengeluaran "${created.title}" senilai Rp ${numAmount.toLocaleString('id-ID')}`,
    });

    return res.status(201).json({ expense: created });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal mencatat pengeluaran.', err);
  }
});

apiRouter.delete('/finance/expenses/:id', requireAuth, requirePermission('finance.manage'), async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'ID pengeluaran tidak valid.' });
    }
    const [existing] = await db.select().from(expenses).where(eq(expenses.id, id)).limit(1);
    if (!existing) return res.status(404).json({ error: 'Data pengeluaran tidak ditemukan.' });

    if (req.actor!.roleCode !== 'OWNER' && existing.branchId !== req.actor!.assignedBranchId) {
      return res.status(403).json({ error: 'Akses ditolak: Anda tidak dapat menghapus pengeluaran cabang lain.' });
    }

    await db.delete(expenses).where(eq(expenses.id, id));
    await writeAuditLog({
      branchId: existing.branchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'DELETE_EXPENSE',
      entityType: 'EXPENSE',
      entityId: id,
      summary: `Menghapus pengeluaran "${existing.title}" senilai Rp ${existing.amount.toLocaleString('id-ID')}`,
    });
    return res.json({ success: true });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal menghapus pengeluaran.', err);
  }
});

apiRouter.delete('/finance/income/:id', requireAuth, requirePermission('finance.manage'), async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'ID pemasukan tidak valid.' });
    }
    const [existing] = await db.select().from(incomeRecords).where(eq(incomeRecords.id, id)).limit(1);
    if (!existing) return res.status(404).json({ error: 'Data pemasukan tidak ditemukan.' });

    if (req.actor!.roleCode !== 'OWNER' && existing.branchId !== req.actor!.assignedBranchId) {
      return res.status(403).json({ error: 'Akses ditolak: Anda tidak dapat menghapus pemasukan cabang lain.' });
    }
    if (existing.sourceType === 'SALE') {
      return res.status(400).json({ error: 'Pemasukan dari transaksi POS hanya dapat dibatalkan melalui Void/Refund.' });
    }
    await db.delete(incomeRecords).where(eq(incomeRecords.id, id));
    return res.json({ success: true });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal menghapus pemasukan manual.', err);
  }
});

// ---------------------------------------------------------------------------
// USERS, ROLES, PERMISSIONS & AUDIT LOGS
// ---------------------------------------------------------------------------

apiRouter.get('/users', requireAuth, requirePermission('users.manage'), async (req: AuthRequest, res) => {
  try {
    const scope = await resolveBranchScope(
      req.actor!,
      req.actor!.roleCode === 'OWNER'
        ? (req.query.allBranches === '1' ? 'ALL' : req.query.branchId ?? req.actor!.branchId)
        : undefined
    );
    const uCond = branchCondition(users.branchId, scope);

    const userRows = await db
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        username: users.username,
        roleId: users.roleId,
        branchId: users.branchId,
        branchName: branches.name,
        isActive: users.isActive,
        lastLoginAt: users.lastLoginAt,
        createdAt: users.createdAt,
        roleCode: roles.code,
        roleName: roles.name,
      })
      .from(users)
      .innerJoin(roles, eq(users.roleId, roles.id))
      .innerJoin(branches, eq(users.branchId, branches.id))
      .where(uCond)
      .orderBy(users.id);

    const allRoles = await db.select().from(roles).orderBy(roles.id);
    const allPerms = await db.select().from(permissions).orderBy(permissions.id);
    const allRolePerms = await db.select().from(rolePermissions);

    return res.json({
      scope,
      users: userRows,
      roles: allRoles,
      permissions: allPerms,
      rolePermissions: allRolePerms,
    });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memuat daftar pengguna dan hak akses.', err);
  }
});

apiRouter.post('/users', requireAuth, requirePermission('users.manage'), async (req: AuthRequest, res) => {
  try {
    const { name, email, username, password, roleId, branchId: reqBranchId } = req.body || {};
    if (!name || !email || !password || !roleId) {
      return res.status(400).json({ error: 'Nama, email, kata sandi, dan peran wajib diisi.' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ error: 'Kata sandi minimal 6 karakter.' });
    }

    const [targetRole] = await db.select().from(roles).where(eq(roles.id, Number(roleId))).limit(1);
    if (!targetRole) {
      return res.status(400).json({ error: 'Peran pengguna tidak valid.' });
    }
    if (targetRole.code === 'OWNER' && req.actor!.roleCode !== 'OWNER') {
      return res.status(403).json({ error: 'Hanya Owner yang dapat membuat akun Owner lain.' });
    }

    const assignedBranchId = await resolveWriteBranchId(req.actor!, reqBranchId);

    const cleanEmail = String(email).trim().toLowerCase();
    const cleanUsername = String(username || cleanEmail.split('@')[0]).trim().toLowerCase();
    const [created] = await db
      .insert(users)
      .values({
        name: String(name).trim(),
        email: cleanEmail,
        username: cleanUsername,
        passwordHash: hashPassword(String(password)),
        roleId: targetRole.id,
        branchId: assignedBranchId,
        isActive: true,
      })
      .returning({
        id: users.id,
        name: users.name,
        email: users.email,
        username: users.username,
        roleId: users.roleId,
        branchId: users.branchId,
        isActive: users.isActive,
      });

    await writeAuditLog({
      branchId: assignedBranchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'CREATE_USER',
      entityType: 'USER',
      entityId: created.id,
      summary: `Menambah akun staf "${created.name}" (${created.email})`,
    });

    return res.status(201).json({ user: created });
  } catch (err) {
    if (err instanceof BranchScopeError) return sanitizeError(res, err.status, err.message, err);
    return sanitizeError(res, 400, 'Email atau username sudah terdaftar.', err);
  }
});

apiRouter.put('/users/:id', requireAuth, requirePermission('users.manage'), async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'ID pengguna tidak valid.' });
    }
    const { name, roleId, isActive, newPassword } = req.body || {};

    const [existing] = await db.select().from(users).where(eq(users.id, id)).limit(1);
    if (!existing) return res.status(404).json({ error: 'Pengguna tidak ditemukan.' });

    if (req.actor!.roleCode !== 'OWNER' && existing.branchId !== req.actor!.assignedBranchId) {
      return res.status(403).json({ error: 'Akses ditolak: Anda tidak dapat mengelola pengguna cabang lain.' });
    }

    const [targetRole] = roleId
      ? await db.select().from(roles).where(eq(roles.id, Number(roleId))).limit(1)
      : [null];

    if (targetRole?.code === 'OWNER' && req.actor!.roleCode !== 'OWNER') {
      return res.status(403).json({ error: 'Hanya Owner yang dapat menetapkan peran Owner.' });
    }

    const updates: Partial<typeof users.$inferInsert> = {
      name: typeof name === 'string' && name.trim() ? name.trim() : existing.name,
      roleId: targetRole ? targetRole.id : existing.roleId,
      isActive: typeof isActive === 'boolean' ? isActive : existing.isActive,
      updatedAt: new Date(),
    };
    const passwordChanged = typeof newPassword === 'string' && newPassword.length >= 6;
    if (passwordChanged) {
      updates.passwordHash = hashPassword(newPassword);
    }

    await db.update(users).set(updates).where(eq(users.id, id));

    // Revoke active sessions if deactivated or password reset
    if (updates.isActive === false || passwordChanged) {
      await db
        .update(sessions)
        .set({ revokedAt: new Date() })
        .where(and(eq(sessions.userId, id), isNull(sessions.revokedAt)));
    }

    await writeAuditLog({
      branchId: existing.branchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'UPDATE_USER',
      entityType: 'USER',
      entityId: id,
      summary: `Memperbarui akun "${updates.name}" (Aktif: ${updates.isActive})`,
    });

    return res.json({ success: true });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memperbarui data pengguna.', err);
  }
});

apiRouter.put('/roles/:roleId/permissions', requireAuth, requirePermission('users.manage'), async (req: AuthRequest, res) => {
  try {
    if (req.actor!.roleCode !== 'OWNER') {
      return res.status(403).json({ error: 'Hanya Owner yang dapat mengubah matriks hak akses peran.' });
    }
    const roleId = Number(req.params.roleId);
    const { permissionId, allowed } = req.body || {};
    const [role] = await db.select().from(roles).where(eq(roles.id, roleId)).limit(1);
    if (!role) return res.status(404).json({ error: 'Peran tidak ditemukan.' });
    if (role.code === 'OWNER') {
      return res.status(400).json({ error: 'Hak akses Owner selalu penuh dan tidak dapat dibatasi.' });
    }

    await db
      .insert(rolePermissions)
      .values({
        roleId,
        permissionId: Number(permissionId),
        allowed: Boolean(allowed),
      })
      .onConflictDoUpdate({
        target: [rolePermissions.roleId, rolePermissions.permissionId],
        set: { allowed: Boolean(allowed) },
      });

    await writeAuditLog({
      branchId: req.actor!.branchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'UPDATE_ROLE_PERMISSION',
      entityType: 'ROLE',
      entityId: roleId,
      summary: `Mengubah hak akses peran ${role.name} (permission #${permissionId} = ${Boolean(allowed)})`,
    });

    return res.json({ success: true });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memperbarui hak akses peran.', err);
  }
});

apiRouter.get('/audit-logs', requireAuth, requirePermission('audit.view'), async (req: AuthRequest, res) => {
  try {
    const scope = await resolveBranchScope(req.actor!, req.query.branchId);
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));

    const whereCond = branchCondition(auditLogs.branchId, scope);

    const countRes = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(auditLogs)
      .where(whereCond);
    const total = countRes[0]?.count ?? 0;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);

    const rows = await db
      .select({
        log: auditLogs,
        branchName: branches.name,
      })
      .from(auditLogs)
      .leftJoin(branches, eq(auditLogs.branchId, branches.id))
      .where(whereCond)
      .orderBy(desc(auditLogs.createdAt))
      .limit(limit)
      .offset((safePage - 1) * limit);

    return res.json({
      scope,
      logs: rows.map((r) => ({
        ...r.log,
        branchName: r.branchName || '',
      })),
      pagination: { page: safePage, limit, total, totalPages },
    });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memuat log audit.', err);
  }
});

// ---------------------------------------------------------------------------
// CUSTOM CATALOG: SUBCATEGORIES, ATTRIBUTES, IMAGES, AND BRANCH PRICES
// ---------------------------------------------------------------------------

apiRouter.get('/catalog/attributes', requireAuth, async (_req, res) => {
  try {
    const rows = await db.select().from(productAttributeDefinitions)
      .where(eq(productAttributeDefinitions.isActive, true))
      .orderBy(productAttributeDefinitions.sortOrder, productAttributeDefinitions.name);
    return res.json({ attributes: rows });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memuat atribut produk.', err);
  }
});

apiRouter.post('/catalog/attributes', requireAuth, requirePermission('catalog.manage'), async (req: AuthRequest, res) => {
  try {
    if (req.actor!.roleCode !== 'OWNER' && req.actor!.roleCode !== 'ADMINISTRATOR') {
      return res.status(403).json({ error: 'Hanya Owner atau Administrator yang dapat mengelola atribut katalog.' });
    }
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const code = typeof req.body?.code === 'string'
      ? req.body.code.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
      : '';
    if (!name || !code) return res.status(400).json({ error: 'Nama dan kode atribut wajib diisi.' });
    const options = Array.isArray(req.body?.options)
      ? req.body.options.map((item: unknown) => String(item).trim()).filter(Boolean).slice(0, 100)
      : [];
    const [created] = await db.insert(productAttributeDefinitions).values({
      name,
      code,
      inputType: ['text', 'number', 'select', 'boolean'].includes(req.body?.inputType) ? req.body.inputType : 'text',
      optionsJson: options,
      isActive: req.body?.isActive !== false,
      sortOrder: Math.max(0, Math.floor(Number(req.body?.sortOrder) || 0)),
    }).returning();
    return res.status(201).json({ attribute: created });
  } catch (err) {
    return sanitizeError(res, 400, 'Gagal menyimpan atribut produk. Pastikan kode atribut unik.', err);
  }
});

apiRouter.put('/categories/:id/config', requireAuth, requirePermission('settings.manage'), async (req: AuthRequest, res) => {
  try {
    if (req.actor!.roleCode !== 'OWNER' && req.actor!.roleCode !== 'ADMINISTRATOR') {
      return res.status(403).json({ error: 'Hanya Owner atau Administrator yang dapat mengubah konfigurasi kategori.' });
    }
    const id = Number(req.params.id);
    const parentId = req.body?.parentId === null || req.body?.parentId === '' ? null : Number(req.body?.parentId);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'ID kategori tidak valid.' });
    if (parentId !== null && (!Number.isInteger(parentId) || parentId <= 0 || parentId === id)) {
      return res.status(400).json({ error: 'Subkategori tidak valid.' });
    }
    const [updated] = await db.update(categories).set({
      parentId,
      name: typeof req.body?.name === 'string' && req.body.name.trim() ? req.body.name.trim() : undefined,
      sortOrder: req.body?.sortOrder !== undefined ? Math.max(0, Math.floor(Number(req.body.sortOrder) || 0)) : undefined,
      isActive: typeof req.body?.isActive === 'boolean' ? req.body.isActive : undefined,
    }).where(eq(categories.id, id)).returning();
    if (!updated) return res.status(404).json({ error: 'Kategori tidak ditemukan.' });
    return res.json({ category: updated });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memperbarui kategori.', err);
  }
});

apiRouter.put('/products/:id/branch-prices', requireAuth, requirePermission('catalog.manage'), async (req: AuthRequest, res) => {
  try {
    if (req.actor!.roleCode !== 'OWNER' && req.actor!.roleCode !== 'ADMINISTRATOR') {
      return res.status(403).json({ error: 'Hanya Owner atau Administrator yang dapat mengatur harga cabang.' });
    }
    const productId = Number(req.params.id);
    const [product] = await db.select().from(products).where(eq(products.id, productId)).limit(1);
    if (!product) return res.status(404).json({ error: 'Produk tidak ditemukan.' });
    const prices = Array.isArray(req.body?.prices) ? req.body.prices : [];
    if (prices.length === 0) return res.status(400).json({ error: 'Daftar harga cabang kosong.' });
    const saved = await db.transaction(async (tx) => {
      const rows = [];
      for (const item of prices) {
        const branchId = Number(item.branchId);
        const variantId = item.variantId === null || item.variantId === undefined ? null : Number(item.variantId);
        const costPrice = Math.max(0, Math.round(Number(item.costPrice) || 0));
        const sellPrice = Math.max(0, Math.round(Number(item.sellPrice) || 0));
        if (!Number.isInteger(branchId) || branchId <= 0) throw new Error('VALIDATION:branchId harga cabang tidak valid.');
        const [branch] = await tx.select({ id: branches.id }).from(branches).where(eq(branches.id, branchId)).limit(1);
        if (!branch) throw new Error('VALIDATION:Cabang harga tidak ditemukan.');
        if (variantId !== null) {
          const [variant] = await tx.select({ id: productVariants.id })
            .from(productVariants).where(and(eq(productVariants.id, variantId), eq(productVariants.productId, productId))).limit(1);
          if (!variant) throw new Error('VALIDATION:Varian tidak termasuk produk ini.');
        }
        const [row] = await tx.insert(branchProductPricing).values({
          branchId,
          productId,
          variantId,
          costPrice,
          sellPrice,
          isActive: item.isActive !== false,
        }).onConflictDoUpdate({
          target: [branchProductPricing.branchId, branchProductPricing.productId, branchProductPricing.variantId],
          set: { costPrice, sellPrice, isActive: item.isActive !== false, updatedAt: new Date() },
        }).returning();
        rows.push(row);
      }
      return rows;
    });
    return res.json({ prices: saved });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : '';
    if (message.startsWith('VALIDATION:')) return res.status(400).json({ error: message.replace('VALIDATION:', '') });
    return sanitizeError(res, 500, 'Gagal menyimpan harga cabang.', err);
  }
});

function validateProductImage(dataUrl: string) {
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) throw new Error('VALIDATION:Hanya JPG, PNG, atau WebP yang didukung.');
  const mimeType = match[1];
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length < 32) throw new Error('VALIDATION:Berkas gambar terlalu kecil atau rusak.');
  if (buffer.length > 5 * 1024 * 1024) throw new Error('VALIDATION:Ukuran gambar maksimal 5 MB.');
  const isJpeg = mimeType === 'image/jpeg' && buffer[0] === 0xff && buffer[1] === 0xd8;
  const isPng = mimeType === 'image/png' &&
    buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const isWebp = mimeType === 'image/webp' &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  if (!isJpeg && !isPng && !isWebp) throw new Error('VALIDATION:Signature file tidak sesuai dengan tipe gambar.');
  return { buffer, mimeType };
}

apiRouter.post('/products/:id/images', requireAuth, requirePermission('catalog.manage'), async (req: AuthRequest, res) => {
  try {
    const productId = Number(req.params.id);
    const [product] = await db.select().from(products).where(eq(products.id, productId)).limit(1);
    if (!product) return res.status(404).json({ error: 'Produk tidak ditemukan.' });
    if (req.actor!.roleCode !== 'OWNER' && product.branchId !== req.actor!.assignedBranchId) {
      return res.status(403).json({ error: 'Gambar produk cabang lain tidak dapat diubah.' });
    }
    if (!req.body?.dataUrl || typeof req.body.dataUrl !== 'string') {
      return res.status(400).json({ error: 'File gambar wajib dikirim.' });
    }
    const { buffer, mimeType } = validateProductImage(req.body.dataUrl);
    const supabaseUrl = process.env.SUPABASE_URL?.trim()?.replace(/\/$/, '');
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    const bucket = process.env.SUPABASE_PRODUCT_BUCKET?.trim() || 'product-images';
    if (!supabaseUrl || !serviceRoleKey) {
      return res.status(503).json({
        error: 'Object storage permanen belum dikonfigurasi. Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, dan SUPABASE_PRODUCT_BUCKET.',
      });
    }
    const variantId = req.body?.variantId ? Number(req.body.variantId) : null;
    if (variantId !== null) {
      const [variant] = await db.select({ id: productVariants.id })
        .from(productVariants).where(and(eq(productVariants.id, variantId), eq(productVariants.productId, productId))).limit(1);
      if (!variant) return res.status(400).json({ error: 'Varian tidak termasuk produk ini.' });
    }
    const extension = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
    const storageKey = `products/${productId}/${variantId ? `variants/${variantId}/` : ''}${crypto.randomUUID()}.${extension}`;
    const upload = await fetch(`${supabaseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${storageKey.split('/').map(encodeURIComponent).join('/')}`, {
      method: 'POST',
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        'Content-Type': mimeType,
        'x-upsert': 'false',
      },
      body: buffer,
      signal: AbortSignal.timeout(30000),
    });
    if (!upload.ok) {
      const details = await upload.text();
      throw new Error(`OBJECT_STORAGE:${upload.status}:${details.slice(0, 300)}`);
    }
    const publicBase = `${supabaseUrl}/storage/v1/object/public/${bucket}`;
    const imageUrl = `${publicBase}/${storageKey.split('/').map(encodeURIComponent).join('/')}`;
    const existingImages = await db.select({ sortOrder: productImages.sortOrder })
      .from(productImages).where(eq(productImages.productId, productId)).orderBy(desc(productImages.sortOrder)).limit(1);
    const sortOrder = (existingImages[0]?.sortOrder ?? -1) + 1;
    const isPrimary = req.body?.isPrimary === true || existingImages.length === 0;
    if (isPrimary) {
      await db.update(productImages).set({ isPrimary: false })
        .where(and(
          eq(productImages.productId, productId),
          variantId === null ? isNull(productImages.variantId) : eq(productImages.variantId, variantId),
        ));
    }
    const [image] = await db.insert(productImages).values({
      productId,
      variantId,
      storageKey,
      imageUrl,
      isPrimary,
      sortOrder,
      mimeType,
    }).returning();
    if (isPrimary && variantId === null) {
      await db.update(products).set({ imageUrl, updatedAt: new Date() }).where(eq(products.id, productId));
    }
    return res.status(201).json({ image });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : '';
    if (message.startsWith('VALIDATION:')) return res.status(400).json({ error: message.replace('VALIDATION:', '') });
    if (message.startsWith('OBJECT_STORAGE:')) return res.status(502).json({ error: 'Gagal mengunggah gambar ke object storage permanen.' });
    return sanitizeError(res, 500, 'Gagal menyimpan gambar produk.', err);
  }
});

apiRouter.delete('/products/:id/images/:imageId', requireAuth, requirePermission('catalog.manage'), async (req: AuthRequest, res) => {
  try {
    const productId = Number(req.params.id);
    const [product] = await db.select().from(products).where(eq(products.id, productId)).limit(1);
    if (!product) return res.status(404).json({ error: 'Produk tidak ditemukan.' });
    if (req.actor!.roleCode !== 'OWNER' && product.branchId !== req.actor!.assignedBranchId) {
      return res.status(403).json({ error: 'Gambar produk cabang lain tidak dapat dihapus.' });
    }
    const [image] = await db.select().from(productImages)
      .where(and(eq(productImages.id, req.params.imageId), eq(productImages.productId, productId))).limit(1);
    if (!image) return res.status(404).json({ error: 'Gambar produk tidak ditemukan.' });
    const supabaseUrl = process.env.SUPABASE_URL?.trim()?.replace(/\/$/, '');
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    const bucket = process.env.SUPABASE_PRODUCT_BUCKET?.trim() || 'product-images';
    if (supabaseUrl && serviceRoleKey) {
      await fetch(`${supabaseUrl}/storage/v1/object/${bucket}`, {
        method: 'DELETE',
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ prefixes: [image.storageKey] }),
        signal: AbortSignal.timeout(30000),
      }).catch(() => null);
    }
    await db.delete(productImages).where(eq(productImages.id, image.id));
    if (image.isPrimary && image.variantId === null) {
      const [replacement] = await db.select().from(productImages)
        .where(eq(productImages.productId, productId)).orderBy(asc(productImages.sortOrder)).limit(1);
      await db.update(products).set({
        imageUrl: replacement?.imageUrl || '',
        updatedAt: new Date(),
      }).where(eq(products.id, productId));
    }
    return res.json({ success: true });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal menghapus gambar produk.', err);
  }
});

// ---------------------------------------------------------------------------
// HYBRID EDGE-CLOUD SYNC
// ---------------------------------------------------------------------------

function isOwner(req: AuthRequest): boolean {
  return req.actor?.roleCode === 'OWNER';
}

function normalizeEdgeNodeId(value: unknown): string | null {
  const nodeId = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[a-z0-9][a-z0-9_-]{2,63}$/.test(nodeId) ? nodeId : null;
}

async function authenticateEdgeNode(req: Request) {
  const nodeId = normalizeEdgeNodeId(req.headers['x-edge-node-id']);
  const secret = String(req.headers['x-edge-sync-secret'] || '');
  if (!nodeId || secret.length < 32) return null;

  const [node] = await db.select().from(edgeNodes).where(eq(edgeNodes.nodeId, nodeId)).limit(1);
  if (!node || !node.isActive || node.revokedAt) return null;
  if (!timingSafeCompare(hashEdgeNodeSecret(nodeId, secret), node.secretHash)) return null;
  return node;
}

apiRouter.get('/sync/health', async (_req, res) => {
  try {
    const hasEdgeBranchConfig = Boolean(process.env.BRANCH_ID?.trim() || process.env.EDGE_BRANCH_ID?.trim());
    const edgeDeployment = hasEdgeBranchConfig ? await resolveEdgeDeploymentIds() : null;
    return res.json({
      status: 'ok',
      mode: edgeDeployment ? 'EDGE' : 'CLOUD',
      branchId: edgeDeployment?.branchId ?? null,
      nodeId: process.env.EDGE_NODE_ID || null,
    });
  } catch (err) {
    return sanitizeError(res, 503, 'Konfigurasi Edge tidak valid.', err);
  }
});

apiRouter.get('/edge-nodes', requireAuth, requirePermission('settings.manage'), async (req: AuthRequest, res) => {
  try {
    if (!isOwner(req)) return res.status(403).json({ error: 'Hanya Owner yang dapat melihat Edge Node.' });
    const rows = await db
      .select({
        nodeId: edgeNodes.nodeId,
        branchId: edgeNodes.branchId,
        branchName: branches.name,
        branchPublicId: branches.publicId,
        businessPublicId: businesses.publicId,
        name: edgeNodes.name,
        isActive: edgeNodes.isActive,
        lastSeenAt: edgeNodes.lastSeenAt,
        revokedAt: edgeNodes.revokedAt,
        createdAt: edgeNodes.createdAt,
      })
      .from(edgeNodes)
      .innerJoin(branches, eq(edgeNodes.branchId, branches.id))
      .innerJoin(businesses, eq(edgeNodes.businessId, businesses.id))
      .orderBy(desc(edgeNodes.createdAt));
    return res.json({ nodes: rows });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memuat Edge Node.', err);
  }
});

apiRouter.post('/edge-nodes', requireAuth, requirePermission('settings.manage'), async (req: AuthRequest, res) => {
  try {
    if (!isOwner(req)) return res.status(403).json({ error: 'Hanya Owner yang dapat mendaftarkan Edge Node.' });
    const nodeId = normalizeEdgeNodeId(req.body?.nodeId);
    const branchId = Number(req.body?.branchId);
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 120) : '';
    const secret = typeof req.body?.secret === 'string' ? req.body.secret.trim() : '';
    if (!nodeId || !Number.isInteger(branchId) || branchId <= 0 || !name || secret.length < 32) {
      return res.status(400).json({
        error: 'nodeId (3–64 karakter), cabang, nama, dan secret minimal 32 karakter wajib valid.',
      });
    }
    const [branch] = await db
      .select({
        id: branches.id,
        businessId: branches.businessId,
        branchPublicId: branches.publicId,
        businessPublicId: businesses.publicId,
        isActive: branches.isActive,
      })
      .from(branches)
      .innerJoin(businesses, eq(branches.businessId, businesses.id))
      .where(eq(branches.id, branchId))
      .limit(1);
    if (!branch || !branch.isActive) return res.status(404).json({ error: 'Cabang Edge Node tidak ditemukan atau tidak aktif.' });

    const [node] = await db
      .insert(edgeNodes)
      .values({ nodeId, businessId: branch.businessId, branchId, name, secretHash: hashEdgeNodeSecret(nodeId, secret) })
      .returning({ nodeId: edgeNodes.nodeId, branchId: edgeNodes.branchId, name: edgeNodes.name, createdAt: edgeNodes.createdAt });
    await writeAuditLog({
      branchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'EDGE_NODE_REGISTERED',
      entityType: 'EDGE_NODE',
      entityId: nodeId,
      summary: `Edge Node ${name} (${nodeId}) didaftarkan untuk cabang #${branchId}.`,
    });
    return res.status(201).json({
      node,
      edgeConfig: {
        BUSINESS_ID: branch.businessPublicId,
        BRANCH_ID: branch.branchPublicId,
        EDGE_NODE_ID: nodeId,
      },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : '';
    if (message.includes('unique')) return res.status(409).json({ error: 'nodeId Edge Node sudah terdaftar.' });
    return sanitizeError(res, 500, 'Gagal mendaftarkan Edge Node.', err);
  }
});

apiRouter.post('/edge-nodes/:nodeId/revoke', requireAuth, requirePermission('settings.manage'), async (req: AuthRequest, res) => {
  try {
    if (!isOwner(req)) return res.status(403).json({ error: 'Hanya Owner yang dapat mencabut Edge Node.' });
    const nodeId = normalizeEdgeNodeId(req.params.nodeId);
    if (!nodeId) return res.status(400).json({ error: 'nodeId Edge Node tidak valid.' });
    const [node] = await db
      .update(edgeNodes)
      .set({ isActive: false, revokedAt: new Date() })
      .where(eq(edgeNodes.nodeId, nodeId))
      .returning({ nodeId: edgeNodes.nodeId, branchId: edgeNodes.branchId, name: edgeNodes.name });
    if (!node) return res.status(404).json({ error: 'Edge Node tidak ditemukan.' });
    await writeAuditLog({
      branchId: node.branchId,
      userId: req.actor?.id,
      userName: req.actor?.name,
      userRole: req.actor?.roleCode,
      action: 'EDGE_NODE_REVOKED',
      entityType: 'EDGE_NODE',
      entityId: node.nodeId,
      summary: `Akses Edge Node ${node.name} (${node.nodeId}) dicabut.`,
    });
    return res.json({ success: true });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal mencabut Edge Node.', err);
  }
});

apiRouter.post('/sync/push', async (req, res) => {
  try {
    const edgeNode = await authenticateEdgeNode(req);
    if (!edgeNode) {
      return res.status(401).json({ error: 'Kredensial Edge Node tidak valid atau telah dicabut.' });
    }
    const branchId = Number(req.body?.branchId);
    const businessId = Number(req.body?.businessId);
    const mutationId =
      typeof req.body?.mutationId === 'string' ? req.body.mutationId.trim() : '';
    const sequence = Number(req.body?.sequence);
    const eventVersion = Number(req.body?.eventVersion ?? 1);
    const entityType =
      typeof req.body?.entityType === 'string' ? req.body.entityType.trim().toUpperCase() : '';
    const payload =
      req.body?.payload && typeof req.body.payload === 'object' && !Array.isArray(req.body.payload)
        ? req.body.payload as Record<string, unknown>
        : null;
    if (!Number.isInteger(branchId) || branchId <= 0) {
      return res.status(400).json({ error: 'branchId sinkronisasi tidak valid.' });
    }
    if (edgeNode.branchId !== branchId) {
      return res.status(403).json({ error: 'Edge Node tidak terdaftar untuk cabang pada event ini.' });
    }
    if (!Number.isInteger(businessId) || businessId !== edgeNode.businessId) {
      return res.status(403).json({ error: 'Business ID event tidak sesuai dengan Edge Node.' });
    }
    if (!Number.isSafeInteger(sequence) || sequence <= 0) {
      return res.status(400).json({ error: 'Sequence event tidak valid.' });
    }
    if (eventVersion !== 1) {
      return res.status(400).json({ error: 'Versi event tidak didukung.' });
    }
    if (!mutationId || mutationId.length > 128 || !entityType || !payload) {
      return res.status(400).json({ error: 'Payload sinkronisasi tidak lengkap.' });
    }
    const [branch] = await db.select().from(branches).where(and(
      eq(branches.id, branchId),
      eq(branches.businessId, businessId)
    )).limit(1);
    if (!branch || !branch.isActive) {
      return res.status(404).json({ error: 'Cabang sinkronisasi tidak ditemukan.' });
    }

    const inserted = await db.transaction(async (tx) => {
      const [currentNode] = await tx.select().from(edgeNodes)
        .where(eq(edgeNodes.id, edgeNode.id)).limit(1);
      if (!currentNode || sequence <= currentNode.lastReceivedSequence) {
        const [sameEvent] = await tx.select({ id: syncInbox.id }).from(syncInbox)
          .where(eq(syncInbox.mutationId, mutationId)).limit(1);
        if (sameEvent) return [];
        throw new Error('SEQUENCE_CONFLICT');
      }
      const received = await tx
        .insert(syncInbox)
        .values({
          businessId,
          branchId,
          originNodeId: edgeNode.nodeId,
          sequence,
          mutationId,
          entityType,
          eventVersion,
          payloadJson: payload,
        })
        .onConflictDoNothing()
        .returning({ id: syncInbox.id });
      if (!received.length) {
        const [sameEvent] = await tx.select({ id: syncInbox.id }).from(syncInbox)
          .where(eq(syncInbox.mutationId, mutationId)).limit(1);
        if (!sameEvent) throw new Error('SEQUENCE_CONFLICT');
      } else {
        await tx.update(edgeNodes).set({
          lastSeenAt: new Date(),
          lastReceivedSequence: sql`greatest(${edgeNodes.lastReceivedSequence}, ${sequence})`,
        }).where(eq(edgeNodes.id, edgeNode.id));
      }
      return received;
    });

    broadcastRealtime({
      type: 'sync.received',
      branchId,
      mutationId,
      entityType,
      timestamp: new Date().toISOString(),
    });
    return res.status(inserted.length ? 202 : 200).json({
      accepted: true,
      duplicate: inserted.length === 0,
      mutationId,
      status: inserted.length ? 'RECEIVED' : 'PENDING',
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'SEQUENCE_CONFLICT') {
      return res.status(409).json({ error: 'Sequence duplikat atau di luar urutan Edge Node.' });
    }
    return sanitizeError(res, 500, 'Gagal menerima event sinkronisasi edge.', err);
  }
});

apiRouter.get('/sync/events/:mutationId', async (req, res) => {
  try {
    const edgeNode = await authenticateEdgeNode(req);
    if (!edgeNode) return res.status(401).json({ error: 'Kredensial Edge Node tidak valid atau telah dicabut.' });
    const [event] = await db.select({
      mutationId: syncInbox.mutationId,
      branchId: syncInbox.branchId,
      status: syncInbox.status,
      processedAt: syncInbox.processedAt,
      lastError: syncInbox.lastError,
    }).from(syncInbox).where(and(
      eq(syncInbox.mutationId, req.params.mutationId),
      eq(syncInbox.originNodeId, edgeNode.nodeId),
      eq(syncInbox.businessId, edgeNode.businessId),
      eq(syncInbox.branchId, edgeNode.branchId),
    )).limit(1);
    if (!event) return res.status(404).json({ error: 'Event sinkronisasi tidak ditemukan.' });
    return res.json({ event });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memuat status event sinkronisasi.', err);
  }
});

apiRouter.get('/sync/v1/pull', async (req, res) => {
  try {
    const edgeNode = await authenticateEdgeNode(req);
    if (!edgeNode) return res.status(401).json({ error: 'Kredensial Edge Node tidak valid atau telah dicabut.' });

    const nodeId = normalizeEdgeNodeId(req.query.nodeId);
    const businessId = Number(req.query.businessId);
    const branchId = Number(req.query.branchId);
    const stream = typeof req.query.stream === 'string' ? req.query.stream : 'master';
    const after = Number(req.query.after ?? 0);
    const limit = Number(req.query.limit ?? 100);
    if (
      nodeId !== edgeNode.nodeId ||
      businessId !== edgeNode.businessId ||
      branchId !== edgeNode.branchId
    ) {
      return res.status(403).json({ error: 'Node, business, atau branch tidak sesuai dengan kredensial.' });
    }
    if (stream !== 'master' || !Number.isSafeInteger(after) || after < 0 ||
      !Number.isInteger(limit) || limit < 1 || limit > 500) {
      return res.status(400).json({ error: 'Parameter stream, after, atau limit tidak valid.' });
    }
    const [branch] = await db.select({ id: branches.id }).from(branches).where(and(
      eq(branches.id, branchId),
      eq(branches.businessId, businessId),
      eq(branches.isActive, true)
    )).limit(1);
    if (!branch) return res.status(404).json({ error: 'Cabang tidak ditemukan atau tidak aktif.' });

    const events = await db.select().from(cloudMasterOutbox).where(and(
      eq(cloudMasterOutbox.businessId, businessId),
      eq(cloudMasterOutbox.stream, stream),
      gt(cloudMasterOutbox.sequence, after),
      or(isNull(cloudMasterOutbox.branchId), eq(cloudMasterOutbox.branchId, branchId))
    )).orderBy(asc(cloudMasterOutbox.sequence)).limit(limit);
    const nextCursor = events.length ? events[events.length - 1].sequence : after;
    await db.insert(syncCursors).values({
      nodeId,
      businessId,
      branchId,
      stream,
      lastPulledSequence: nextCursor,
    }).onConflictDoUpdate({
      target: [syncCursors.nodeId, syncCursors.stream],
      set: {
        lastPulledSequence: sql`greatest(${syncCursors.lastPulledSequence}, ${nextCursor})`,
        updatedAt: new Date(),
      },
    });
    await db.update(edgeNodes).set({ lastSeenAt: new Date() }).where(eq(edgeNodes.id, edgeNode.id));
    return res.json({
      events: events.map((event) => ({
        eventId: event.eventId,
        sequence: event.sequence,
        businessId: event.businessId,
        branchId: event.branchId,
        stream: event.stream,
        entityType: event.entityType,
        entityId: event.entityId,
        eventVersion: event.eventVersion,
        payload: event.payloadJson,
        createdAt: event.createdAt,
      })),
      after,
      nextCursor,
      hasMore: events.length === limit,
    });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal mengambil event master dari Cloud.', err);
  }
});

apiRouter.post('/sync/v1/ack', async (req, res) => {
  try {
    const edgeNode = await authenticateEdgeNode(req);
    if (!edgeNode) return res.status(401).json({ error: 'Kredensial Edge Node tidak valid atau telah dicabut.' });
    const { nodeId, businessId, branchId, stream } = req.body || {};
    const normalizedNodeId = normalizeEdgeNodeId(nodeId);
    const ackStream = typeof stream === 'string' ? stream : 'master';
    const eventIds: string[] = Array.isArray(req.body?.eventIds)
      ? req.body.eventIds.filter((value: unknown): value is string => typeof value === 'string' && value.length <= 64)
      : [];
    const conflictEventIds: string[] = Array.isArray(req.body?.conflictEventIds)
      ? req.body.conflictEventIds.filter((value: unknown): value is string => typeof value === 'string' && value.length <= 64)
      : [];
    const sequence = Number(req.body?.sequence);
    if (
      normalizedNodeId !== edgeNode.nodeId ||
      Number(businessId) !== edgeNode.businessId ||
      Number(branchId) !== edgeNode.branchId ||
      ackStream !== 'master' ||
      !Number.isSafeInteger(sequence) || sequence < 0 ||
      eventIds.length + conflictEventIds.length > 500 ||
      eventIds.length + conflictEventIds.length === 0 ||
      new Set([...eventIds, ...conflictEventIds]).size !== eventIds.length + conflictEventIds.length
    ) {
      return res.status(400).json({ error: 'Acknowledgment tidak valid.' });
    }
    const allAcknowledgedIds = [...eventIds, ...conflictEventIds];
    if (allAcknowledgedIds.length) {
      const acknowledged = await db.select()
        .from(cloudMasterOutbox).where(and(
          inArray(cloudMasterOutbox.eventId, allAcknowledgedIds),
          eq(cloudMasterOutbox.businessId, edgeNode.businessId),
          eq(cloudMasterOutbox.stream, ackStream),
          or(isNull(cloudMasterOutbox.branchId), eq(cloudMasterOutbox.branchId, edgeNode.branchId))
        ));
      if (acknowledged.length !== allAcknowledgedIds.length) {
        return res.status(403).json({ error: 'Acknowledgment berisi event di luar cakupan Edge Node.' });
      }
      const highestAcknowledged = Math.max(...acknowledged.map((event) => event.sequence));
      if (highestAcknowledged !== sequence) {
        return res.status(400).json({ error: 'Sequence acknowledgment harus cocok dengan event terakhir yang diproses.' });
      }
      const conflictRows = acknowledged.filter((event) => conflictEventIds.includes(event.eventId));
      if (conflictRows.length) {
        await db.insert(syncConflicts).values(conflictRows.map((event) => ({
          businessId: edgeNode.businessId,
          branchId: edgeNode.branchId,
          nodeId: edgeNode.nodeId,
          eventId: event.eventId,
          direction: 'CLOUD_TO_EDGE',
          reason: 'Edge could not apply this master event; see local conflict record.',
          payloadJson: event.payloadJson,
        }))).onConflictDoNothing();
      }
    }
    await db.insert(syncCursors).values({
      nodeId: edgeNode.nodeId,
      businessId: edgeNode.businessId,
      branchId: edgeNode.branchId,
      stream: ackStream,
      lastPulledSequence: sequence,
      lastAppliedSequence: sequence,
      lastSuccessfulAt: new Date(),
      updatedAt: new Date(),
    }).onConflictDoUpdate({
      target: [syncCursors.nodeId, syncCursors.stream],
      set: {
        lastPulledSequence: sql`greatest(${syncCursors.lastPulledSequence}, ${sequence})`,
        lastAppliedSequence: sql`greatest(${syncCursors.lastAppliedSequence}, ${sequence})`,
        lastSuccessfulAt: new Date(),
        updatedAt: new Date(),
      },
    });
    return res.json({ acknowledged: eventIds.length, conflicts: conflictEventIds.length, sequence });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal mencatat acknowledgment Edge.', err);
  }
});

apiRouter.get('/sync/v1/snapshot', async (req, res) => {
  try {
    const edgeNode = await authenticateEdgeNode(req);
    if (!edgeNode) return res.status(401).json({ error: 'Kredensial Edge Node tidak valid atau telah dicabut.' });
    if (
      normalizeEdgeNodeId(req.query.nodeId) !== edgeNode.nodeId ||
      Number(req.query.businessId) !== edgeNode.businessId ||
      Number(req.query.branchId) !== edgeNode.branchId
    ) {
      return res.status(403).json({ error: 'Node, business, atau branch tidak sesuai dengan kredensial.' });
    }
    const entity = typeof req.query.entity === 'string' ? req.query.entity : '';
    const after = Number(req.query.after ?? 0);
    const limit = Number(req.query.limit ?? 200);
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500) {
      return res.status(400).json({ error: 'Parameter paginasi snapshot tidak valid.' });
    }

    const [snapshot] = await db.select({ sequence: sql<number>`coalesce(max(${cloudMasterOutbox.sequence}), 0)` })
      .from(cloudMasterOutbox).where(eq(cloudMasterOutbox.businessId, edgeNode.businessId));
    const takePage = <T extends { id: number }>(rows: T[]) => ({
      data: rows,
      next: rows.length === limit ? rows[rows.length - 1].id : null,
    });
    let page: { data: unknown[]; next: number | null };
    switch (entity) {
      case 'businesses':
        page = takePage(await db.select().from(businesses).where(and(
          eq(businesses.id, edgeNode.businessId), gt(businesses.id, after)
        )).orderBy(asc(businesses.id)).limit(limit));
        break;
      case 'branches':
        page = takePage(await db.select().from(branches).where(and(
          eq(branches.id, edgeNode.branchId), gt(branches.id, after)
        )).orderBy(asc(branches.id)).limit(limit));
        break;
      case 'settings':
        page = takePage(await db.select().from(businessSettings)
          .where(and(eq(businessSettings.branchId, edgeNode.branchId), gt(businessSettings.id, after)))
          .orderBy(asc(businessSettings.id)).limit(limit));
        break;
      case 'categories':
        page = takePage(await db.select().from(categories).where(gt(categories.id, after)).orderBy(asc(categories.id)).limit(limit));
        break;
      case 'units':
        page = takePage(await db.select().from(units).where(gt(units.id, after)).orderBy(asc(units.id)).limit(limit));
        break;
      case 'products':
        page = takePage(await db.select().from(products).where(and(eq(products.branchId, edgeNode.branchId), gt(products.id, after)))
          .orderBy(asc(products.id)).limit(limit));
        break;
      case 'variants':
        page = takePage(await db.select({ id: productVariants.id, productId: productVariants.productId, name: productVariants.name,
          attributesJson: productVariants.attributesJson, sku: productVariants.sku, costPrice: productVariants.costPrice,
          sellPrice: productVariants.sellPrice, isActive: productVariants.isActive, createdAt: productVariants.createdAt })
          .from(productVariants).innerJoin(products, eq(productVariants.productId, products.id))
          .where(and(eq(products.branchId, edgeNode.branchId), gt(productVariants.id, after)))
          .orderBy(asc(productVariants.id)).limit(limit));
        break;
      case 'barcodes':
        page = takePage(await db.select({ id: productBarcodes.id, productId: productBarcodes.productId,
          variantId: productBarcodes.variantId, barcode: productBarcodes.barcode, format: productBarcodes.format,
          isPrimary: productBarcodes.isPrimary, createdAt: productBarcodes.createdAt })
          .from(productBarcodes).innerJoin(products, eq(productBarcodes.productId, products.id))
          .where(and(eq(products.branchId, edgeNode.branchId), gt(productBarcodes.id, after)))
          .orderBy(asc(productBarcodes.id)).limit(limit));
        break;
      case 'roles':
        page = takePage(await db.select().from(roles).where(gt(roles.id, after)).orderBy(asc(roles.id)).limit(limit));
        break;
      case 'permissions':
        page = takePage(await db.select().from(permissions).where(gt(permissions.id, after)).orderBy(asc(permissions.id)).limit(limit));
        break;
      case 'rolePermissions':
        page = takePage(await db.select().from(rolePermissions).where(gt(rolePermissions.id, after)).orderBy(asc(rolePermissions.id)).limit(limit));
        break;
      default:
        return res.status(400).json({ error: 'Entity snapshot tidak dikenal.' });
    }
    return res.json({
      entity,
      data: page.data,
      next: page.next,
      snapshotSequence: Number(snapshot?.sequence || 0),
      complete: page.next === null,
    });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal mengambil snapshot master.', err);
  }
});

apiRouter.get('/sync/status', requireAuth, requireUserAccount, async (req: AuthRequest, res) => {
  try {
    const scope = await resolveBranchScope(req.actor!, req.query.branchId);
    const branchFilter = branchCondition(syncInbox.branchId, scope);
    const [inboxEvents, outboxEvents, nodes, devices, cursors, conflicts] = await Promise.all([
      db.select().from(syncInbox).where(branchFilter).orderBy(desc(syncInbox.receivedAt)).limit(500),
      db.select().from(syncOutbox).where(branchCondition(syncOutbox.branchId, scope))
        .orderBy(desc(syncOutbox.createdAt)).limit(500),
      db.select({
        nodeId: edgeNodes.nodeId,
        businessId: edgeNodes.businessId,
        branchId: edgeNodes.branchId,
        branchName: branches.name,
        name: edgeNodes.name,
        lastReceivedSequence: edgeNodes.lastReceivedSequence,
        lastAppliedSequence: edgeNodes.lastAppliedSequence,
        lastSeenAt: edgeNodes.lastSeenAt,
      }).from(edgeNodes).innerJoin(branches, eq(edgeNodes.branchId, branches.id))
        .where(branchCondition(edgeNodes.branchId, scope)),
      db.select().from(syncDevices).where(branchCondition(syncDevices.branchId, scope)),
      db.select().from(syncCursors).where(branchCondition(syncCursors.branchId, scope)),
      db.select().from(syncConflicts).where(branchCondition(syncConflicts.branchId, scope))
        .orderBy(desc(syncConflicts.createdAt)).limit(500),
    ]);
    const countByStatus = (events: Array<{ status: string }>) =>
      events.reduce<Record<string, number>>((counts, event) => {
        counts[event.status] = (counts[event.status] || 0) + 1;
        return counts;
      }, {});
    return res.json({
      uploads: {
        pending: outboxEvents.filter((event) => event.status === 'PENDING').length,
        received: inboxEvents.filter((event) => event.status !== 'APPLIED').length,
        applied: inboxEvents.filter((event) => event.status === 'APPLIED').length,
        failed: inboxEvents.filter((event) => event.status === 'DEAD_LETTER').length,
        byStatus: countByStatus(inboxEvents),
      },
      downloads: {
        pending: cursors.reduce((sum, cursor) =>
          sum + Math.max(0, cursor.lastPulledSequence - cursor.lastAppliedSequence), 0),
        cursors,
      },
      nodes,
      devices,
      conflicts,
      events: {
        inbox: inboxEvents,
        outbox: outboxEvents,
      },
    });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memuat status sinkronisasi.', err);
  }
});

apiRouter.get('/sync/outbox', requireAuth, requireUserAccount, async (req: AuthRequest, res) => {
  try {
    const scope = await resolveBranchScope(req.actor!, req.query.branchId);
    const whereCond = branchCondition(syncOutbox.branchId, scope);
    const rows = await db
      .select()
      .from(syncOutbox)
      .where(and(whereCond, eq(syncOutbox.status, 'PENDING')))
      .orderBy(syncOutbox.createdAt)
      .limit(500);
    return res.json({ events: rows });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memuat antrean sinkronisasi.', err);
  }
});

apiRouter.post('/sync/outbox/:mutationId/ack', requireAuth, requireUserAccount, async (req: AuthRequest, res) => {
  try {
    const scope = await resolveBranchScope(req.actor!, req.body?.branchId);
    const [event] = await db
      .select()
      .from(syncOutbox)
      .where(and(eq(syncOutbox.mutationId, req.params.mutationId), branchCondition(syncOutbox.branchId, scope)))
      .limit(1);
    if (!event) return res.status(404).json({ error: 'Event sinkronisasi tidak ditemukan.' });
    const succeeded = req.body?.succeeded !== false;
    await db
      .update(syncOutbox)
      .set(
        succeeded
          ? { status: 'SENT', sentAt: new Date(), attemptCount: event.attemptCount + 1, lastError: '' }
          : {
              status: 'PENDING',
              attemptCount: event.attemptCount + 1,
              lastError: String(req.body?.error || 'Sinkronisasi gagal.').slice(0, 500),
            }
      )
      .where(eq(syncOutbox.id, event.id));
    broadcastRealtime({
      type: succeeded ? 'sync.sent' : 'sync.failed',
      branchId: event.branchId,
      mutationId: event.mutationId,
      timestamp: new Date().toISOString(),
    });
    return res.json({ success: true });
  } catch (err) {
    return sanitizeError(res, 500, 'Gagal memperbarui status sinkronisasi.', err);
  }
});
