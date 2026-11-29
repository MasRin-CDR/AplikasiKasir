import { eq, SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { db } from '../db/index.ts';
import { branches } from '../db/schema.ts';
import type { AuthenticatedUser } from '../middleware/auth.ts';

export interface BranchScope {
  allBranches: boolean;
  branchId: number | null;
}

export class BranchScopeError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function resolveBranchScopeSync(
  authUser: Pick<AuthenticatedUser, 'roleCode' | 'assignedBranchId' | 'branchId'>,
  requestedBranchId?: unknown
): BranchScope {
  const lockedBranchId = authUser.assignedBranchId || authUser.branchId;
  if (!Number.isInteger(lockedBranchId) || lockedBranchId <= 0) {
    throw new BranchScopeError(403, 'Akun tidak terikat pada cabang yang valid.');
  }

  if (authUser.roleCode !== 'OWNER') {
    // Non-OWNER roles (SUPERVISOR, KASIR) are strictly locked to their assigned branch;
    // any ?branchId= or body.branchId from the client is ignored.
    return {
      allBranches: false,
      branchId: lockedBranchId,
    };
  }

  if (
    requestedBranchId === undefined ||
    requestedBranchId === null ||
    requestedBranchId === '' ||
    String(requestedBranchId).trim().toUpperCase() === 'ALL'
  ) {
    return {
      allBranches: true,
      branchId: null,
    };
  }

  const parsed = Number(requestedBranchId);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new BranchScopeError(400, 'Parameter branchId tidak valid.');
  }

  return {
    allBranches: false,
    branchId: parsed,
  };
}

export async function resolveBranchScope(
  authUser: Pick<AuthenticatedUser, 'roleCode' | 'assignedBranchId' | 'branchId'>,
  requestedBranchId?: unknown
): Promise<BranchScope> {
  const scope = resolveBranchScopeSync(authUser, requestedBranchId);
  if (!scope.allBranches && scope.branchId && authUser.roleCode === 'OWNER') {
    const [target] = await db
      .select({ id: branches.id, isActive: branches.isActive })
      .from(branches)
      .where(eq(branches.id, scope.branchId))
      .limit(1);
    if (!target || !target.isActive) {
      throw new BranchScopeError(404, 'Cabang yang dipilih tidak ditemukan atau tidak aktif.');
    }
  }
  return scope;
}

export async function resolveWriteBranchId(
  authUser: Pick<AuthenticatedUser, 'roleCode' | 'assignedBranchId' | 'branchId'>,
  requestedBranchId?: unknown
): Promise<number> {
  const lockedBranchId = authUser.assignedBranchId || authUser.branchId;
  if (!Number.isInteger(lockedBranchId) || lockedBranchId <= 0) {
    throw new BranchScopeError(403, 'Akun tidak terikat pada cabang yang valid.');
  }

  if (authUser.roleCode !== 'OWNER') {
    // Non-OWNER writes always target the staff user's assigned branch.
    return lockedBranchId;
  }

  if (
    requestedBranchId === undefined ||
    requestedBranchId === null ||
    requestedBranchId === '' ||
    String(requestedBranchId).trim().toUpperCase() === 'ALL'
  ) {
    return authUser.branchId || lockedBranchId;
  }

  const parsed = Number(requestedBranchId);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new BranchScopeError(400, 'ID cabang tujuan tidak valid.');
  }

  const [target] = await db
    .select({ id: branches.id, isActive: branches.isActive })
    .from(branches)
    .where(eq(branches.id, parsed))
    .limit(1);
  if (!target || !target.isActive) {
    throw new BranchScopeError(404, 'Cabang tujuan tidak ditemukan atau tidak aktif.');
  }
  return target.id;
}

export function branchCondition(column: AnyPgColumn, scope: BranchScope): SQL | undefined {
  if (scope.allBranches || scope.branchId === null) {
    return undefined;
  }
  return eq(column, scope.branchId);
}
