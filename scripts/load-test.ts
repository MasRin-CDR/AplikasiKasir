import http from 'node:http';
import { AddressInfo } from 'node:net';
import dotenv from 'dotenv';
import { eq, inArray } from 'drizzle-orm';
import { createApp } from '../src/app.ts';
import { db } from '../src/db/index.ts';
import {
  auditLogs,
  branches,
  businessSettings,
  incomeRecords,
  inventory,
  invoices,
  payments,
  products,
  roles,
  saleItems,
  sales,
  sessions,
  stockMovements,
  users,
} from '../src/db/schema.ts';
import { ensureSystemBootstrap } from '../src/db/seed.ts';
import { hashPassword } from '../src/lib/security.ts';

dotenv.config();

interface Stats {
  total: number;
  ok: number;
  conflicts: number;
  errors: number;
  latenciesMs: number[];
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function runStage(
  baseUrl: string,
  cookie: string,
  productId: number,
  concurrency: number,
  durationMs: number
) {
  const stats: Stats = { total: 0, ok: 0, conflicts: 0, errors: 0, latenciesMs: [] };
  const deadline = Date.now() + durationMs;

  const worker = async (workerId: number) => {
    let seq = 0;
    while (Date.now() < deadline) {
      seq++;
      const roll = seq % 10;
      const t0 = performance.now();
      try {
        let res: Response;
        if (roll < 5) {
          // 50% catalog read
          res = await fetch(`${baseUrl}/api/products?limit=25`, {
            headers: { Cookie: cookie, 'X-Requested-With': 'KasirKita-POS' },
          });
        } else if (roll < 8) {
          // 30% checkout
          res = await fetch(`${baseUrl}/api/sales`, {
            method: 'POST',
            headers: {
              Cookie: cookie,
              'Content-Type': 'application/json',
              'X-Requested-With': 'KasirKita-POS',
            },
            body: JSON.stringify({
              clientMutationId: `lt-${concurrency}-${workerId}-${seq}-${Date.now()}`,
              items: [{ productId, qty: 1 }],
              payments: [{ method: 'TUNAI', amount: 25000 }],
            }),
          });
        } else {
          // 20% dashboard summary
          res = await fetch(`${baseUrl}/api/dashboard?preset=today`, {
            headers: { Cookie: cookie, 'X-Requested-With': 'KasirKita-POS' },
          });
        }
        await res.arrayBuffer();
        const elapsed = performance.now() - t0;
        stats.total++;
        stats.latenciesMs.push(elapsed);
        if (res.status >= 200 && res.status < 300) stats.ok++;
        else if (res.status === 409) stats.conflicts++;
        else stats.errors++;
      } catch {
        stats.total++;
        stats.errors++;
      }
    }
  };

  const tStart = performance.now();
  await Promise.all(Array.from({ length: concurrency }, (_, idx) => worker(idx + 1)));
  const totalSec = (performance.now() - tStart) / 1000;
  stats.latenciesMs.sort((a, b) => a - b);

  console.log(
    JSON.stringify({
      concurrency,
      durationSec: Number(totalSec.toFixed(2)),
      totalRequests: stats.total,
      ok: stats.ok,
      conflicts: stats.conflicts,
      errors: stats.errors,
      rps: Number((stats.total / Math.max(0.01, totalSec)).toFixed(1)),
      p50Ms: Number(percentile(stats.latenciesMs, 50).toFixed(1)),
      p95Ms: Number(percentile(stats.latenciesMs, 95).toFixed(1)),
      p99Ms: Number(percentile(stats.latenciesMs, 99).toFixed(1)),
    })
  );
}

async function main() {
  const concurrencies = (process.env.LOAD_LEVELS || '10,20,30')
    .split(',')
    .map((n) => Math.max(1, Number(n.trim()) || 10));
  const durationMs = Math.max(2000, Number(process.env.LOAD_DURATION_MS || 4000));
  const suffix = `lt-${Date.now().toString(36)}`;

  await ensureSystemBootstrap();
  const app = createApp({ serveStatic: false });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const [branch] = await db
    .insert(branches)
    .values({ code: `LT-${suffix}`, name: `Load Test ${suffix}`, isMain: false, isActive: true })
    .returning();
  await db.insert(businessSettings).values({
    branchId: branch.id,
    appName: 'KasirKita LoadTest',
    storeName: 'Store LoadTest',
    invoicePrefix: 'LT',
    taxEnabled: false,
    taxRate: 0,
  });

  const ownerRole = (await db.select().from(roles)).find((r) => r.code === 'OWNER')!;
  const email = `load-${suffix}@test.local`;
  const pass = 'LoadTest!2026';
  const [user] = await db
    .insert(users)
    .values({
      name: 'Load Runner',
      email,
      username: `load_${suffix}`,
      passwordHash: hashPassword(pass),
      roleId: ownerRole.id,
      branchId: branch.id,
      isActive: true,
    })
    .returning();

  const [prod] = await db
    .insert(products)
    .values({
      branchId: branch.id,
      name: `Load Item ${suffix}`,
      sku: `SKULT-${suffix}`,
      costPrice: 12000,
      sellPrice: 25000,
      minStock: 10,
      isActive: true,
    })
    .returning();

  await db.insert(inventory).values({
    branchId: branch.id,
    productId: prod.id,
    variantId: null,
    quantity: 50000,
  });

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'KasirKita-POS' },
    body: JSON.stringify({ identifier: email, password: pass }),
  });
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

  try {
    for (const c of concurrencies) {
      await runStage(baseUrl, cookie, prod.id, c, durationMs);
    }

    const [invAfter] = await db
      .select()
      .from(inventory)
      .where(eq(inventory.productId, prod.id))
      .limit(1);
    console.log(`Remaining inventory stock after load test: ${invAfter.quantity} (must be >= 0)`);
    if (invAfter.quantity < 0) {
      throw new Error(`Negative stock detected: ${invAfter.quantity}`);
    }
  } finally {
    const branchSales = await db.select({ id: sales.id }).from(sales).where(eq(sales.branchId, branch.id));
    const saleIds = branchSales.map((s) => s.id);
    await db.delete(sessions).where(eq(sessions.userId, user.id));
    await db.delete(auditLogs).where(eq(auditLogs.branchId, branch.id));
    await db.delete(stockMovements).where(eq(stockMovements.branchId, branch.id));
    await db.delete(incomeRecords).where(eq(incomeRecords.branchId, branch.id));
    if (saleIds.length > 0) {
      await db.delete(payments).where(inArray(payments.saleId, saleIds));
      await db.delete(invoices).where(inArray(invoices.saleId, saleIds));
      await db.delete(saleItems).where(inArray(saleItems.saleId, saleIds));
      await db.delete(sales).where(inArray(sales.id, saleIds));
    }
    await db.delete(inventory).where(eq(inventory.productId, prod.id));
    await db.delete(products).where(eq(products.id, prod.id));
    await db.delete(businessSettings).where(eq(businessSettings.branchId, branch.id));
    await db.delete(users).where(eq(users.id, user.id));
    await db.delete(branches).where(eq(branches.id, branch.id));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Load test failed:', err);
    process.exit(1);
  });
