import { NextFunction, Request, Response } from 'express';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { branches, businesses, permissions, rolePermissions, roles, sessions, users } from '../db/schema.ts';
import { generateOpaqueSessionToken, hashSessionToken } from '../lib/security.ts';
import { getAuthMode, getDirectAccessConfig, isUuid } from '../lib/accessMode.ts';

export const SESSION_COOKIE_NAME = 'kasirkita_session';
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days persistent POS shift/device session

export interface AuthenticatedUser {
  kind?: 'user';
  id: number;
  name: string;
  email: string;
  username: string | null;
  roleId: number;
  roleCode: string;
  roleName: string;
  assignedBranchId: number;
  branchId: number;
  branchName: string;
  permissions: string[];
}

export interface DeviceAccessActor {
  kind: 'device';
  id: null;
  name: string;
  email: '';
  username: null;
  roleId: null;
  roleCode: 'DEVICE';
  roleName: 'Perangkat lokal';
  assignedBranchId: number;
  branchId: number;
  branchName: string;
  branchCode: string;
  permissions: string[];
  deviceId: string;
  deviceName: string;
  deviceType: string;
  edgeNodeId: string;
}

export type RequestActor = AuthenticatedUser | DeviceAccessActor;

export interface AuthRequest extends Request {
  actor?: RequestActor;
  sessionId?: number;
  sessionTokenRaw?: string;
}

const DEVICE_ACCESS_PERMISSIONS = [
  'pos.sell',
  'pos.edit_price',
  'pos.discount',
  'pos.void_sale',
  'pos.refund',
  'catalog.view',
  'catalog.manage',
  'stock.adjust',
  'finance.view',
  'finance.manage',
];

export function isDeviceActor(actor: RequestActor | undefined): actor is DeviceAccessActor {
  return actor?.kind === 'device';
}

export async function resolveDeviceAccessActor(req: Request): Promise<DeviceAccessActor | null> {
  const config = getDirectAccessConfig();
  if (!config) return null;

  const deviceId = String(req.headers['x-pos-device-id'] || '').trim().toLowerCase();
  if (!isUuid(deviceId)) return null;

  const [branch] = await db
    .select({ id: branches.id, name: branches.name, code: branches.code })
    .from(branches)
    .innerJoin(businesses, eq(branches.businessId, businesses.id))
    .where(and(
      eq(branches.publicId, config.branchPublicId),
      eq(businesses.publicId, config.businessPublicId),
      eq(branches.isActive, true),
      eq(businesses.isActive, true)
    ))
    .limit(1);
  if (!branch) return null;

  const deviceTypeValue = String(req.headers['x-pos-device-type'] || 'UNKNOWN').trim().toUpperCase();
  const deviceType = ['ANDROID', 'IOS', 'WINDOWS', 'MACOS', 'LINUX', 'OTHER', 'UNKNOWN'].includes(deviceTypeValue)
    ? deviceTypeValue
    : 'OTHER';
  const rawDeviceName = String(req.headers['x-pos-device-name'] || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const deviceName = (rawDeviceName || `POS-${branch.code}-${deviceId.slice(0, 4).toUpperCase()}`).slice(0, 80);

  return {
    kind: 'device',
    id: null,
    name: deviceName,
    email: '',
    username: null,
    roleId: null,
    roleCode: 'DEVICE',
    roleName: 'Perangkat lokal',
    assignedBranchId: branch.id,
    branchId: branch.id,
    branchName: branch.name,
    branchCode: branch.code,
    permissions: DEVICE_ACCESS_PERMISSIONS,
    deviceId,
    deviceName,
    deviceType,
    edgeNodeId: config.edgeNodeId,
  };
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export function isHttpsRequest(req: Request): boolean {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return req.secure || proto === 'https';
}

export function buildSessionCookieHeader(req: Request, rawToken: string, maxAgeSeconds = SESSION_TTL_SECONDS): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    'HttpOnly',
  ];
  if (isHttpsRequest(req)) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

export function clearSessionCookie(req: Request, res: Response): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'HttpOnly',
  ];
  if (isHttpsRequest(req)) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.append('Set-Cookie', parts.join('; '));
}

export async function createDbSession(
  req: Request,
  res: Response,
  user: { id: number; branchId: number }
): Promise<string> {
  const rawToken = generateOpaqueSessionToken();
  const tokenHash = hashSessionToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);
  const userAgent = String(req.headers['user-agent'] || '').slice(0, 240);

  await db.insert(sessions).values({
    tokenHash,
    userId: user.id,
    branchId: user.branchId,
    userAgent,
    expiresAt,
  });

  res.append('Set-Cookie', buildSessionCookieHeader(req, rawToken, SESSION_TTL_SECONDS));
  return rawToken;
}

export async function revokeDbSession(rawToken: string | undefined): Promise<void> {
  if (!rawToken) return;
  const tokenHash = hashSessionToken(rawToken);
  await db
    .update(sessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(sessions.tokenHash, tokenHash), isNull(sessions.revokedAt)));
}

export async function loadUserWithPermissions(
  userId: number,
  sessionBranchId?: number
): Promise<AuthenticatedUser | null> {
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      username: users.username,
      roleId: users.roleId,
      branchId: users.branchId,
      isActive: users.isActive,
      roleCode: roles.code,
      roleName: roles.name,
    })
    .from(users)
    .innerJoin(roles, eq(users.roleId, roles.id))
    .where(eq(users.id, userId))
    .limit(1);

  const u = rows[0];
  if (!u || !u.isActive) return null;

  // Only OWNER may operate across switched branches; staff stays strictly isolated in assigned branch
  const effectiveBranchId =
    u.roleCode === 'OWNER' && sessionBranchId && Number.isInteger(sessionBranchId)
      ? sessionBranchId
      : u.branchId;

  const [branchRow] = await db
    .select({ id: branches.id, name: branches.name, isActive: branches.isActive })
    .from(branches)
    .where(eq(branches.id, effectiveBranchId))
    .limit(1);

  const permRows = await db
    .select({ code: permissions.code })
    .from(rolePermissions)
    .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
    .where(and(eq(rolePermissions.roleId, u.roleId), eq(rolePermissions.allowed, true)));

  return {
    id: u.id,
    name: u.name,
    email: u.email,
    username: u.username,
    roleId: u.roleId,
    roleCode: u.roleCode,
    roleName: u.roleName,
    assignedBranchId: u.branchId,
    branchId: branchRow?.id ?? u.branchId,
    branchName: branchRow?.name ?? 'Cabang Utama',
    permissions: permRows.map((p) => p.code),
  };
}

export function extractSessionToken(req: Request): { rawToken: string | null; viaCookie: boolean } {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice('Bearer '.length).trim();
    if (bearer) return { rawToken: bearer, viaCookie: false };
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  if (cookieToken) {
    return { rawToken: cookieToken, viaCookie: true };
  }
  return { rawToken: null, viaCookie: false };
}

export function isSameOriginOrCustomHeader(req: Request): boolean {
  const xrw = String(req.headers['x-requested-with'] || '');
  if (xrw === 'KasirKita-POS') return true;
  const host = String(req.headers.host || '').toLowerCase();
  const origin = String(req.headers.origin || '').toLowerCase();
  if (origin && host) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (originHost === host) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export const requireAuth = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    if (getAuthMode() === 'disabled') {
      const deviceActor = await resolveDeviceAccessActor(req);
      if (!deviceActor) {
        return res.status(403).json({ error: 'Identitas perangkat atau cabang Edge tidak valid.' });
      }
      req.actor = deviceActor;
      return next();
    }

    const { rawToken, viaCookie } = extractSessionToken(req);
    if (!rawToken) {
      return res.status(401).json({ error: 'Sesi tidak ditemukan. Silakan masuk terlebih dahulu.' });
    }

    const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
    if (viaCookie && isMutation && !isSameOriginOrCustomHeader(req)) {
      return res.status(403).json({ error: 'Permintaan tidak terverifikasi (CSRF guard).' });
    }

    const tokenHash = hashSessionToken(rawToken);
    const sessionRows = await db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.tokenHash, tokenHash),
          isNull(sessions.revokedAt),
          gt(sessions.expiresAt, new Date())
        )
      )
      .limit(1);

    const sessionRow = sessionRows[0];
    if (!sessionRow) {
      if (viaCookie) clearSessionCookie(req, res);
      return res.status(401).json({ error: 'Sesi telah berakhir atau tidak valid. Silakan login ulang.' });
    }

    const authUser = await loadUserWithPermissions(sessionRow.userId, sessionRow.branchId);
    if (!authUser) {
      if (viaCookie) clearSessionCookie(req, res);
      return res.status(403).json({ error: 'Akun Anda tidak aktif atau tidak ditemukan.' });
    }

    req.actor = authUser;
    req.sessionId = sessionRow.id;
    req.sessionTokenRaw = rawToken;
    return next();
  } catch (error) {
    console.error('Authentication check failed:', error);
    return res.status(401).json({ error: 'Gagal memverifikasi sesi login.' });
  }
};

export const requirePermission = (permCode: string) => {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.actor) {
      return res.status(401).json({ error: 'Belum terautentikasi.' });
    }
    if (
      req.actor.roleCode === 'OWNER' ||
      (isDeviceActor(req.actor)
        ? DEVICE_ACCESS_PERMISSIONS.includes(permCode)
        : req.actor.permissions.includes(permCode))
    ) {
      return next();
    }
    return res.status(403).json({
      error: `Akses ditolak. Diperlukan hak akses "${permCode}".`,
    });
  };
};

export const requireAnyPermission = (permCodes: string[]) => {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.actor) {
      return res.status(401).json({ error: 'Belum terautentikasi.' });
    }
    if (
      req.actor.roleCode === 'OWNER' ||
      (isDeviceActor(req.actor)
        ? permCodes.some((code) => DEVICE_ACCESS_PERMISSIONS.includes(code))
        : permCodes.some((code) => req.actor!.permissions.includes(code)))
    ) {
      return next();
    }
    return res.status(403).json({
      error: 'Akses ditolak. Hak akses tidak mencukupi.',
    });
  };
};

export const requireEnabledAuth = (_req: Request, res: Response, next: NextFunction) => {
  if (getAuthMode() === 'disabled') {
    return res.status(404).json({ error: 'Autentikasi pengguna dinonaktifkan pada Edge mode.' });
  }
  return next();
};

export const requireUserAccount = (req: AuthRequest, res: Response, next: NextFunction) => {
  if (!req.actor || isDeviceActor(req.actor)) {
    return res.status(403).json({ error: 'Fungsi ini memerlukan akun pengguna yang terautentikasi.' });
  }
  return next();
};
