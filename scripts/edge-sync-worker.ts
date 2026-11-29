import 'dotenv/config';
import { and, eq } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import { resolveEdgeDeploymentIds } from '../src/lib/edgeDeployment.ts';
import { syncOutbox } from '../src/db/schema.ts';

const cloudEndpoint = process.env.CLOUD_SYNC_ENDPOINT?.trim();
const secret = process.env.EDGE_SYNC_SECRET?.trim();
const edgeNodeId = (process.env.EDGE_NODE_ID || '').trim().toLowerCase();

if (!cloudEndpoint || !secret || !/^[a-z0-9][a-z0-9_-]{2,63}$/.test(edgeNodeId)) {
  console.error('Konfigurasi EDGE_NODE_ID, CLOUD_SYNC_ENDPOINT, dan EDGE_SYNC_SECRET wajib valid.');
  process.exit(1);
}

const { branchId } = await resolveEdgeDeploymentIds();
const cloudEndpointUrl = cloudEndpoint;
const edgeSyncSecret = secret;

async function flushOnce() {
  const pending = await db
    .select()
    .from(syncOutbox)
    .where(and(eq(syncOutbox.branchId, branchId), eq(syncOutbox.status, 'PENDING')))
    .limit(100);

  let sent = 0;
  for (const event of pending) {
    try {
      const sequence = event.sequence ?? event.id;
      const originNodeId = event.originNodeId || edgeNodeId;
      if (event.sequence === null || event.originNodeId !== originNodeId) {
        await db.update(syncOutbox).set({ sequence, originNodeId })
          .where(eq(syncOutbox.id, event.id));
      }
      const response = await fetch(`${cloudEndpointUrl.replace(/\/$/, '')}/api/sync/push`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Edge-Node-Id': edgeNodeId,
          'X-Edge-Sync-Secret': edgeSyncSecret,
        },
        body: JSON.stringify({
          businessId: event.businessId,
          branchId,
          mutationId: event.mutationId,
          sequence,
          entityType: event.entityType,
          eventVersion: event.eventVersion,
          payload: event.payloadJson,
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error(`Cloud returned ${response.status}`);
      await db
        .update(syncOutbox)
        .set({ status: 'SENT', sentAt: new Date(), attemptCount: event.attemptCount + 1, lastError: '' })
        .where(eq(syncOutbox.id, event.id));
      sent++;
    } catch (err) {
      await db
        .update(syncOutbox)
        .set({
          status: 'PENDING',
          attemptCount: event.attemptCount + 1,
          lastError: err instanceof Error ? err.message : 'Sinkronisasi gagal',
        })
        .where(eq(syncOutbox.id, event.id));
    }
  }
  if (sent > 0) console.log(`Sinkronisasi edge: ${sent} event terkirim.`);

  const awaitingAck = await db.select().from(syncOutbox)
    .where(and(eq(syncOutbox.branchId, branchId), eq(syncOutbox.status, 'SENT')))
    .limit(100);
  let applied = 0;
  for (const event of awaitingAck) {
    try {
      const response = await fetch(
        `${cloudEndpointUrl.replace(/\/$/, '')}/api/sync/events/${encodeURIComponent(event.mutationId)}`,
        {
          headers: {
            'X-Edge-Node-Id': edgeNodeId,
            'X-Edge-Sync-Secret': edgeSyncSecret,
          },
          signal: AbortSignal.timeout(15000),
        }
      );
      if (!response.ok) throw new Error(`Cloud returned ${response.status}`);
      const result = await response.json() as { event?: { status?: string; lastError?: string } };
      if (result.event?.status === 'APPLIED') {
        await db.update(syncOutbox).set({
          status: 'APPLIED',
          acknowledgedAt: new Date(),
          lastError: '',
        }).where(eq(syncOutbox.id, event.id));
        applied++;
      } else if (result.event?.status === 'DEAD_LETTER') {
        await db.update(syncOutbox).set({
          status: 'FAILED',
          lastError: result.event.lastError || 'Cloud moved event to dead letter.',
        }).where(eq(syncOutbox.id, event.id));
      }
    } catch (err) {
      console.error(`Gagal memeriksa acknowledgment event ${event.mutationId}:`, err);
    }
  }
  if (applied > 0) console.log(`Cloud mengonfirmasi ${applied} event telah diterapkan.`);
}

await flushOnce();
setInterval(() => {
  flushOnce().catch((err) => console.error('Sync worker gagal:', err));
}, Number(process.env.SYNC_INTERVAL_MS || 5000));
