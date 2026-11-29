import 'dotenv/config';
import { pool } from '../src/db/index.ts';
import { processInboxBatch } from '../src/services/cloudSyncConsumer.ts';

const intervalMs = Number(process.env.CLOUD_SYNC_POLL_INTERVAL_MS || 2000);
const batchSize = Number(process.env.CLOUD_SYNC_BATCH_SIZE || 25);
if (!Number.isInteger(intervalMs) || intervalMs < 250 || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 500) {
  throw new Error('CLOUD_SYNC_POLL_INTERVAL_MS (>=250) or CLOUD_SYNC_BATCH_SIZE (1..500) is invalid.');
}

let stopping = false;
let timer: ReturnType<typeof setTimeout> | undefined;

async function poll() {
  if (stopping) return;
  try {
    const result = await processInboxBatch(batchSize);
    if (result.applied || result.failed) {
      console.log(`Cloud sync consumer: ${result.applied} applied, ${result.failed} failed.`);
    }
  } catch (error) {
    console.error('Cloud sync consumer polling failed:', error);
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
    console.error('Cloud sync consumer shutdown failed:', error);
    process.exitCode = 1;
  }
}

process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
void poll();
