import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { branches, businesses } from '../db/schema.ts';
import { isUuid } from './accessMode.ts';

export type EdgeDeploymentIds = { businessId: number; branchId: number };

export async function resolveEdgeDeploymentIds(
  env: NodeJS.ProcessEnv = process.env
): Promise<EdgeDeploymentIds> {
  const businessPublicId = env.BUSINESS_ID?.trim().toLowerCase();
  const branchPublicId = env.BRANCH_ID?.trim().toLowerCase();
  const legacyBusinessId = env.EDGE_BUSINESS_ID ? Number(env.EDGE_BUSINESS_ID) : null;
  const legacyBranchId = env.EDGE_BRANCH_ID ? Number(env.EDGE_BRANCH_ID) : null;

  if (businessPublicId || branchPublicId) {
    if (
      !businessPublicId ||
      !branchPublicId ||
      !isUuid(businessPublicId) ||
      !isUuid(branchPublicId)
    ) {
      throw new Error('BUSINESS_ID dan BRANCH_ID harus berupa UUID dan dikonfigurasi bersamaan.');
    }
    const [branch] = await db
      .select({ businessId: branches.businessId, branchId: branches.id })
      .from(branches)
      .innerJoin(businesses, eq(branches.businessId, businesses.id))
      .where(and(
        eq(businesses.publicId, businessPublicId),
        eq(branches.publicId, branchPublicId),
        eq(branches.isActive, true),
        eq(businesses.isActive, true)
      ))
      .limit(1);
    if (!branch) throw new Error('BUSINESS_ID dan BRANCH_ID tidak cocok dengan cabang aktif di database Edge.');
    if (
      (legacyBusinessId !== null && legacyBusinessId !== branch.businessId) ||
      (legacyBranchId !== null && legacyBranchId !== branch.branchId)
    ) {
      throw new Error('EDGE_BUSINESS_ID/EDGE_BRANCH_ID tidak cocok dengan BUSINESS_ID/BRANCH_ID.');
    }
    return branch;
  }

  if (
    legacyBranchId === null ||
    !Number.isInteger(legacyBranchId) ||
    legacyBranchId <= 0 ||
    (legacyBusinessId !== null && (!Number.isInteger(legacyBusinessId) || legacyBusinessId <= 0))
  ) {
    throw new Error('Konfigurasi Edge memerlukan BUSINESS_ID + BRANCH_ID UUID atau EDGE_BRANCH_ID numerik lama.');
  }

  const [branch] = await db
    .select({ businessId: branches.businessId, branchId: branches.id })
    .from(branches)
    .where(and(eq(branches.id, legacyBranchId), eq(branches.isActive, true)))
    .limit(1);
  if (!branch || (legacyBusinessId !== null && legacyBusinessId !== branch.businessId)) {
    throw new Error('EDGE_BRANCH_ID tidak ditemukan atau tidak cocok dengan EDGE_BUSINESS_ID.');
  }
  return branch;
}

