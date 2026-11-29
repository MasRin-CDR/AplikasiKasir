import 'dotenv/config';
import { and, eq, gt } from 'drizzle-orm';
import { db, pool } from '../src/db/index.ts';
import {
  branches,
  businessSettings,
  businesses,
  categories,
  cloudMasterOutbox,
  edgeAppliedEvents,
  permissions,
  productBarcodes,
  productVariants,
  products,
  rolePermissions,
  roles,
  syncConflicts,
  syncCursors,
  units,
} from '../src/db/schema.ts';

const cloudEndpoint = process.env.CLOUD_SYNC_ENDPOINT?.trim()?.replace(/\/$/, '');
const secret = process.env.EDGE_SYNC_SECRET?.trim() || '';
const nodeId = (process.env.EDGE_NODE_ID || '').trim().toLowerCase();
const businessId = Number(process.env.EDGE_BUSINESS_ID);
const branchId = Number(process.env.EDGE_BRANCH_ID);
const stream = 'master';
const intervalMs = Number(process.env.EDGE_PULL_INTERVAL_MS || 5000);
const snapshotEntities = [
  'businesses',
  'branches',
  'settings',
  'categories',
  'units',
  'products',
  'variants',
  'barcodes',
  'roles',
  'permissions',
  'rolePermissions',
];

if (!cloudEndpoint || !secret || !/^[a-z0-9][a-z0-9_-]{2,63}$/.test(nodeId) ||
  !Number.isInteger(businessId) || businessId <= 0 ||
  !Number.isInteger(branchId) || branchId <= 0 ||
  !Number.isInteger(intervalMs) || intervalMs < 250) {
  throw new Error('EDGE_NODE_ID, EDGE_BUSINESS_ID, EDGE_BRANCH_ID, CLOUD_SYNC_ENDPOINT, EDGE_SYNC_SECRET and EDGE_PULL_INTERVAL_MS must be valid.');
}

type CloudEvent = {
  eventId: string;
  sequence: number;
  businessId: number;
  branchId: number | null;
  stream: string;
  entityType: string;
  entityId: string;
  eventVersion: number;
  payload: Record<string, unknown>;
};

function toCamelCaseRecord(input: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [
    key.replace(/_([a-z])/g, (_match, char: string) => char.toUpperCase()),
    value,
  ]));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function applyRecord(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], entityType: string, operation: string, input: unknown) {
  if (!isRecord(input)) throw new Error('Master event record is invalid.');
  const record = toCamelCaseRecord(input);
  const id = Number(record.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Master event entity ID is invalid.');
  const remove = operation === 'DELETE';

  switch (entityType) {
    case 'businesses': {
      if (remove) await tx.delete(businesses).where(eq(businesses.id, id));
      else {
        const row = record as typeof businesses.$inferInsert;
        const { id: _id, ...set } = row;
        await tx.insert(businesses).values(row).onConflictDoUpdate({ target: businesses.id, set });
      }
      return;
    }
    case 'branches': {
      if (remove) await tx.delete(branches).where(eq(branches.id, id));
      else {
        const row = record as typeof branches.$inferInsert;
        const { id: _id, ...set } = row;
        await tx.insert(branches).values(row).onConflictDoUpdate({ target: branches.id, set });
      }
      return;
    }
    case 'business_settings': {
      if (remove) await tx.delete(businessSettings).where(eq(businessSettings.id, id));
      else {
        const row = record as typeof businessSettings.$inferInsert;
        const { id: _id, ...set } = row;
        await tx.insert(businessSettings).values(row).onConflictDoUpdate({ target: businessSettings.id, set });
      }
      return;
    }
    case 'categories': {
      if (remove) await tx.delete(categories).where(eq(categories.id, id));
      else {
        const row = record as typeof categories.$inferInsert;
        const { id: _id, ...set } = row;
        await tx.insert(categories).values(row).onConflictDoUpdate({ target: categories.id, set });
      }
      return;
    }
    case 'units': {
      if (remove) await tx.delete(units).where(eq(units.id, id));
      else {
        const row = record as typeof units.$inferInsert;
        const { id: _id, ...set } = row;
        await tx.insert(units).values(row).onConflictDoUpdate({ target: units.id, set });
      }
      return;
    }
    case 'products': {
      if (remove) await tx.delete(products).where(eq(products.id, id));
      else {
        const row = record as typeof products.$inferInsert;
        const { id: _id, ...set } = row;
        await tx.insert(products).values(row).onConflictDoUpdate({ target: products.id, set });
      }
      return;
    }
    case 'product_variants': {
      if (remove) await tx.delete(productVariants).where(eq(productVariants.id, id));
      else {
        const row = record as typeof productVariants.$inferInsert;
        const { id: _id, ...set } = row;
        await tx.insert(productVariants).values(row).onConflictDoUpdate({ target: productVariants.id, set });
      }
      return;
    }
    case 'product_barcodes': {
      if (remove) await tx.delete(productBarcodes).where(eq(productBarcodes.id, id));
      else {
        const row = record as typeof productBarcodes.$inferInsert;
        const { id: _id, ...set } = row;
        await tx.insert(productBarcodes).values(row).onConflictDoUpdate({ target: productBarcodes.id, set });
      }
      return;
    }
    case 'roles': {
      if (remove) await tx.delete(roles).where(eq(roles.id, id));
      else {
        const row = record as typeof roles.$inferInsert;
        const { id: _id, ...set } = row;
        await tx.insert(roles).values(row).onConflictDoUpdate({ target: roles.id, set });
      }
      return;
    }
    case 'permissions': {
      if (remove) await tx.delete(permissions).where(eq(permissions.id, id));
      else {
        const row = record as typeof permissions.$inferInsert;
        const { id: _id, ...set } = row;
        await tx.insert(permissions).values(row).onConflictDoUpdate({ target: permissions.id, set });
      }
      return;
    }
    case 'role_permissions': {
      if (remove) await tx.delete(rolePermissions).where(eq(rolePermissions.id, id));
      else {
        const row = record as typeof rolePermissions.$inferInsert;
        const { id: _id, ...set } = row;
        await tx.insert(rolePermissions).values(row).onConflictDoUpdate({ target: rolePermissions.id, set });
      }
      return;
    }
    default:
      throw new Error(`Unsupported master entity ${entityType}.`);
  }
}

async function request(path: string, init: RequestInit = {}) {
  const response = await fetch(`${cloudEndpoint}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'X-Edge-Node-Id': nodeId,
      'X-Edge-Sync-Secret': secret,
      ...init.headers,
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`Cloud sync returned HTTP ${response.status}: ${await response.text()}`);
  return response.json() as Promise<Record<string, unknown>>;
}

async function fetchSnapshotPage(entity: string, after: number) {
  const query = new URLSearchParams({
    nodeId, businessId: String(businessId), branchId: String(branchId),
    entity, after: String(after), limit: '200',
  });
  return request(`/api/sync/v1/snapshot?${query.toString()}`) as Promise<{
    data: unknown[];
    next: number | null;
    snapshotSequence: number;
  }>;
}

async function ensureInitialSnapshot() {
  const [cursor] = await db.select().from(syncCursors).where(and(
    eq(syncCursors.nodeId, nodeId), eq(syncCursors.stream, stream)
  )).limit(1);
  if (cursor?.initialSyncState === 'COMPLETE') return;

  let snapshotSequence = cursor?.snapshotSequence ?? 0;
  for (const entity of snapshotEntities) {
    let after = 0;
    while (true) {
      const page = await fetchSnapshotPage(entity, after);
      if (!snapshotSequence) snapshotSequence = page.snapshotSequence;
      const records = page.data;
      await db.transaction(async (tx) => {
        for (const value of records) {
          if (!isRecord(value)) throw new Error(`Invalid ${entity} snapshot row.`);
          await applyRecord(tx, entity === 'settings' ? 'business_settings'
            : entity === 'variants' ? 'product_variants' : entity === 'barcodes' ? 'product_barcodes'
              : entity === 'rolePermissions' ? 'role_permissions' : entity, 'INSERT', value);
        }
        await tx.insert(syncCursors).values({
          nodeId, businessId, branchId, stream,
          snapshotSequence,
          lastPulledSequence: snapshotSequence,
          lastAppliedSequence: snapshotSequence,
          initialSyncState: 'IN_PROGRESS',
        }).onConflictDoUpdate({
          target: [syncCursors.nodeId, syncCursors.stream],
          set: { snapshotSequence, initialSyncState: 'IN_PROGRESS', updatedAt: new Date() },
        });
      });
      if (page.next === null) break;
      after = page.next;
    }
  }
  await db.insert(syncCursors).values({
    nodeId, businessId, branchId, stream,
    snapshotSequence,
    lastPulledSequence: snapshotSequence,
    lastAppliedSequence: snapshotSequence,
    initialSyncState: 'COMPLETE',
    lastSuccessfulAt: new Date(),
  }).onConflictDoUpdate({
    target: [syncCursors.nodeId, syncCursors.stream],
    set: {
      snapshotSequence,
      lastPulledSequence: snapshotSequence,
      lastAppliedSequence: snapshotSequence,
      initialSyncState: 'COMPLETE',
      lastSuccessfulAt: new Date(),
      updatedAt: new Date(),
    },
  });
  console.log(`Initial master snapshot completed at sequence ${snapshotSequence}.`);
}

async function applyPulledEvent(event: CloudEvent): Promise<'APPLIED' | 'CONFLICT'> {
  if (event.businessId !== businessId || (event.branchId !== null && event.branchId !== branchId) ||
    event.stream !== stream || !Number.isSafeInteger(event.sequence) || event.sequence <= 0 ||
    !event.eventId || !isRecord(event.payload)) {
    throw new Error(`Invalid cloud event envelope (${event.eventId || 'unknown'}).`);
  }
  if (event.eventVersion !== 1) {
    await recordConflict(event, `Unsupported master event version ${event.eventVersion}.`);
    return 'CONFLICT';
  }
  const data = event.payload;
  const record = data.record;
  const operation = data.operation;
  if (!isRecord(record) || (operation !== 'INSERT' && operation !== 'UPDATE' && operation !== 'DELETE')) {
    await recordConflict(event, 'Invalid master event payload.');
    return 'CONFLICT';
  }

  await db.transaction(async (tx) => {
    const [existing] = await tx.select({ eventId: edgeAppliedEvents.eventId })
      .from(edgeAppliedEvents).where(eq(edgeAppliedEvents.eventId, event.eventId)).limit(1);
    if (!existing) {
      await applyRecord(tx, event.entityType, operation, record);
      await tx.insert(edgeAppliedEvents).values({
        eventId: event.eventId,
        stream,
        sequence: event.sequence,
      });
    }
    await tx.insert(syncCursors).values({
      nodeId, businessId, branchId, stream,
      lastPulledSequence: event.sequence,
      lastAppliedSequence: event.sequence,
      initialSyncState: 'COMPLETE',
      lastSuccessfulAt: new Date(),
    }).onConflictDoUpdate({
      target: [syncCursors.nodeId, syncCursors.stream],
      set: {
        lastPulledSequence: event.sequence,
        lastAppliedSequence: event.sequence,
        lastSuccessfulAt: new Date(),
        updatedAt: new Date(),
      },
    });
  });
  return 'APPLIED';
}

async function recordConflict(event: CloudEvent, reason: string) {
  await db.transaction(async (tx) => {
    await tx.insert(syncConflicts).values({
      businessId,
      branchId,
      nodeId,
      eventId: event.eventId,
      direction: 'CLOUD_TO_EDGE',
      reason,
      payloadJson: event.payload,
    });
    await tx.insert(syncCursors).values({
      nodeId, businessId, branchId, stream,
      lastPulledSequence: event.sequence,
      lastAppliedSequence: event.sequence,
      initialSyncState: 'COMPLETE',
    }).onConflictDoUpdate({
      target: [syncCursors.nodeId, syncCursors.stream],
      set: {
        lastPulledSequence: event.sequence,
        lastAppliedSequence: event.sequence,
        updatedAt: new Date(),
      },
    });
  });
}

async function pullOnce() {
  await ensureInitialSnapshot();
  const [cursor] = await db.select().from(syncCursors).where(and(
    eq(syncCursors.nodeId, nodeId), eq(syncCursors.stream, stream)
  )).limit(1);
  const after = cursor?.lastAppliedSequence ?? 0;
  const query = new URLSearchParams({
    nodeId, businessId: String(businessId), branchId: String(branchId),
    stream, after: String(after), limit: '100',
  });
  const batch = await request(`/api/sync/v1/pull?${query.toString()}`) as {
    events: CloudEvent[];
  };
  if (!Array.isArray(batch.events) || batch.events.length === 0) return;

  const appliedIds: string[] = [];
  const conflictIds: string[] = [];
  let lastSequence = after;
  for (const event of batch.events) {
    try {
      const result = await applyPulledEvent(event);
      (result === 'APPLIED' ? appliedIds : conflictIds).push(event.eventId);
      lastSequence = event.sequence;
    } catch (error) {
      console.error(`Edge master event ${event.eventId} failed; cursor not advanced:`, error);
      break;
    }
  }
  if (appliedIds.length || conflictIds.length) {
    await request('/api/sync/v1/ack', {
      method: 'POST',
      body: JSON.stringify({
        nodeId, businessId, branchId, stream,
        eventIds: appliedIds,
        conflictEventIds: conflictIds,
        sequence: lastSequence,
      }),
    });
    console.log(`Edge master sync applied ${appliedIds.length}, conflicted ${conflictIds.length}.`);
  }
}

let stopping = false;
let timer: ReturnType<typeof setTimeout> | undefined;
async function poll() {
  if (stopping) return;
  try {
    await pullOnce();
  } catch (error) {
    console.error('Edge master sync polling failed:', error);
  } finally {
    if (!stopping) timer = setTimeout(poll, intervalMs);
  }
}
async function shutdown() {
  stopping = true;
  if (timer) clearTimeout(timer);
  try {
    await pool.end();
  } catch (error) {
    console.error('Edge master sync shutdown failed:', error);
    process.exitCode = 1;
  }
}

process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
void poll();
