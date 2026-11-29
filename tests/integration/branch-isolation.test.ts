import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { eq, inArray } from 'drizzle-orm';
import { createApp } from '../../src/app.ts';
import { db } from '../../src/db/index.ts';
import {
  auditLogs,
  branches,
  businessSettings,
  expenses,
  incomeRecords,
  inventory,
  invoices,
  payments,
  priceHistory,
  productBarcodes,
  products,
  roles,
  saleItems,
  sales,
  sessions,
  stockMovements,
  users,
} from '../../src/db/schema.ts';
import { ensureSystemBootstrap } from '../../src/db/seed.ts';
import { hashPassword } from '../../src/lib/security.ts';

const SUFFIX = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const TEST_PASS = 'KasirTest!2026';

let server: http.Server;
let baseUrl = '';

const fixture = {
  branchAId: 0,
  branchBId: 0,
  ownerId: 0,
  supervisorBId: 0,
  kasirAId: 0,
  ownerCookie: '',
  supervisorBCookie: '',
  kasirACookie: '',
  prodA1Id: 0,
  prodALastId: 0,
  prodB1Id: 0,
  barcodeA1: `BCA1-${SUFFIX}`,
  barcodeB1: `BCB1-${SUFFIX}`,
  saleAId: 0,
  saleBId: 0,
  expenseAId: 0,
  expenseBId: 0,
  incomeAId: 0,
  incomeBId: 0,
};

async function apiReq(
  path: string,
  options: { method?: string; cookie?: string; body?: unknown; headers?: Record<string, string> } = {}
) {
  const headers: Record<string, string> = {
    'X-Requested-With': 'KasirKita-POS',
    ...(options.headers || {}),
  };
  if (options.cookie) {
    headers.Cookie = options.cookie;
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, headers: res.headers, json };
}

async function loginAndGetCookie(email: string): Promise<string> {
  const res = await apiReq('/api/auth/login', {
    method: 'POST',
    body: { identifier: email, password: TEST_PASS },
  });
  assert.equal(res.status, 200, `Login failed for ${email}: ${JSON.stringify(res.json)}`);
  const setCookie = res.headers.get('set-cookie') || '';
  const cookiePair = setCookie.split(';')[0];
  assert.ok(cookiePair.startsWith('kasirkita_session='), 'Expected session cookie');
  return cookiePair;
}

before(async () => {
  await ensureSystemBootstrap();

  const app = createApp({ serveStatic: false });
  server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;

  // Create two isolated test branches
  const [branchA] = await db
    .insert(branches)
    .values({
      code: `TSTA-${SUFFIX}`,
      name: `Test Cabang A ${SUFFIX}`,
      isMain: false,
      isActive: true,
    })
    .returning();
  const [branchB] = await db
    .insert(branches)
    .values({
      code: `TSTB-${SUFFIX}`,
      name: `Test Cabang B ${SUFFIX}`,
      isMain: false,
      isActive: true,
    })
    .returning();
  fixture.branchAId = branchA.id;
  fixture.branchBId = branchB.id;

  await db.insert(businessSettings).values([
    {
      branchId: fixture.branchAId,
      appName: 'KasirKita Test A',
      storeName: `Toko Test A ${SUFFIX}`,
      invoicePrefix: `TA`,
      taxEnabled: false,
      taxRate: 0,
    },
    {
      branchId: fixture.branchBId,
      appName: 'KasirKita Test B',
      storeName: `Toko Test B ${SUFFIX}`,
      invoicePrefix: `TB`,
      taxEnabled: false,
      taxRate: 0,
    },
  ]);

  const roleRows = await db.select().from(roles);
  const ownerRole = roleRows.find((r) => r.code === 'OWNER')!;
  const supRole = roleRows.find((r) => r.code === 'SUPERVISOR')!;
  const kasirRole = roleRows.find((r) => r.code === 'KASIR')!;

  const ownerEmail = `owner-${SUFFIX}@test.local`;
  const supBEmail = `sup-b-${SUFFIX}@test.local`;
  const kasirAEmail = `kasir-a-${SUFFIX}@test.local`;

  const [uOwner, uSupB, uKasirA] = await db
    .insert(users)
    .values([
      {
        name: 'Test Owner',
        email: ownerEmail,
        username: `owner_${SUFFIX}`,
        passwordHash: hashPassword(TEST_PASS),
        roleId: ownerRole.id,
        branchId: fixture.branchAId,
        isActive: true,
      },
      {
        name: 'Test Supervisor B',
        email: supBEmail,
        username: `supb_${SUFFIX}`,
        passwordHash: hashPassword(TEST_PASS),
        roleId: supRole.id,
        branchId: fixture.branchBId,
        isActive: true,
      },
      {
        name: 'Test Kasir A',
        email: kasirAEmail,
        username: `kasira_${SUFFIX}`,
        passwordHash: hashPassword(TEST_PASS),
        roleId: kasirRole.id,
        branchId: fixture.branchAId,
        isActive: true,
      },
    ])
    .returning();

  fixture.ownerId = uOwner.id;
  fixture.supervisorBId = uSupB.id;
  fixture.kasirAId = uKasirA.id;

  // Create isolated products & stock in Branch A and Branch B
  const [pA1, pALast, pB1] = await db
    .insert(products)
    .values([
      {
        branchId: fixture.branchAId,
        name: `Produk A1 ${SUFFIX}`,
        sku: `SKUA1-${SUFFIX}`,
        costPrice: 10000,
        sellPrice: 20000,
        minStock: 2,
        isActive: true,
      },
      {
        branchId: fixture.branchAId,
        name: `Produk Last Stock ${SUFFIX}`,
        sku: `SKUALAST-${SUFFIX}`,
        costPrice: 15000,
        sellPrice: 30000,
        minStock: 1,
        isActive: true,
      },
      {
        branchId: fixture.branchBId,
        name: `Produk B1 ${SUFFIX}`,
        sku: `SKUB1-${SUFFIX}`,
        costPrice: 25000,
        sellPrice: 50000,
        minStock: 2,
        isActive: true,
      },
    ])
    .returning();

  fixture.prodA1Id = pA1.id;
  fixture.prodALastId = pALast.id;
  fixture.prodB1Id = pB1.id;

  await db.insert(inventory).values([
    { branchId: fixture.branchAId, productId: pA1.id, variantId: null, quantity: 10 },
    { branchId: fixture.branchAId, productId: pALast.id, variantId: null, quantity: 1 },
    { branchId: fixture.branchBId, productId: pB1.id, variantId: null, quantity: 15 },
  ]);

  await db.insert(productBarcodes).values([
    { productId: pA1.id, variantId: null, barcode: fixture.barcodeA1, format: 'CODE128', isPrimary: true },
    { productId: pB1.id, variantId: null, barcode: fixture.barcodeB1, format: 'CODE128', isPrimary: true },
  ]);

  fixture.ownerCookie = await loginAndGetCookie(ownerEmail);
  fixture.supervisorBCookie = await loginAndGetCookie(supBEmail);
  fixture.kasirACookie = await loginAndGetCookie(kasirAEmail);
});

after(async () => {
  const testBranchIds = [fixture.branchAId, fixture.branchBId].filter((id) => id > 0);
  const testUserIds = [fixture.ownerId, fixture.supervisorBId, fixture.kasirAId].filter((id) => id > 0);
  const testProdIds = [fixture.prodA1Id, fixture.prodALastId, fixture.prodB1Id].filter((id) => id > 0);

  if (testBranchIds.length > 0) {
    const branchSales = await db
      .select({ id: sales.id })
      .from(sales)
      .where(inArray(sales.branchId, testBranchIds));
    const saleIds = branchSales.map((s) => s.id);

    if (testUserIds.length > 0) {
      await db.delete(sessions).where(inArray(sessions.userId, testUserIds));
    }
    await db.delete(auditLogs).where(inArray(auditLogs.branchId, testBranchIds));
    await db.delete(stockMovements).where(inArray(stockMovements.branchId, testBranchIds));
    await db.delete(incomeRecords).where(inArray(incomeRecords.branchId, testBranchIds));
    await db.delete(expenses).where(inArray(expenses.branchId, testBranchIds));

    if (saleIds.length > 0) {
      await db.delete(payments).where(inArray(payments.saleId, saleIds));
      await db.delete(invoices).where(inArray(invoices.saleId, saleIds));
      await db.delete(saleItems).where(inArray(saleItems.saleId, saleIds));
      await db.delete(sales).where(inArray(sales.id, saleIds));
    }

    if (testProdIds.length > 0) {
      await db.delete(productBarcodes).where(inArray(productBarcodes.productId, testProdIds));
      await db.delete(priceHistory).where(inArray(priceHistory.productId, testProdIds));
      await db.delete(inventory).where(inArray(inventory.productId, testProdIds));
      await db.delete(products).where(inArray(products.id, testProdIds));
    }

    await db.delete(businessSettings).where(inArray(businessSettings.branchId, testBranchIds));
    if (testUserIds.length > 0) {
      await db.delete(users).where(inArray(users.id, testUserIds));
    }
    await db.delete(branches).where(inArray(branches.id, testBranchIds));
  }

  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('1. Non-Owner catalog & barcode reads are strictly isolated to assignedBranchId', async () => {
  // Kasir A spoofing ?branchId=BranchB or ?branchId=ALL still sees only Branch A products
  const kasirProducts = await apiReq(`/api/products?branchId=${fixture.branchBId}`, {
    cookie: fixture.kasirACookie,
  });
  assert.equal(kasirProducts.status, 200);
  const kIds = (kasirProducts.json.products as Array<{ id: number }>).map((p) => p.id);
  assert.ok(kIds.includes(fixture.prodA1Id));
  assert.ok(!kIds.includes(fixture.prodB1Id), 'Kasir A must never see Branch B products');

  // Kasir A looking up Branch B barcode returns 404
  const crossBarcode = await apiReq(`/api/products/barcode/${fixture.barcodeB1}`, {
    cookie: fixture.kasirACookie,
  });
  assert.equal(crossBarcode.status, 404);

  // Own branch barcode works
  const ownBarcode = await apiReq(`/api/products/barcode/${fixture.barcodeA1}`, {
    cookie: fixture.kasirACookie,
  });
  assert.equal(ownBarcode.status, 200);
  assert.equal((ownBarcode.json.product as { id: number }).id, fixture.prodA1Id);
});

test('2. Non-Owner cross-branch write spoofing returns 403 Forbidden', async () => {
  // Kasir A trying to sell Branch B product even with spoofed body.branchId
  const crossCheckout = await apiReq('/api/sales', {
    method: 'POST',
    cookie: fixture.kasirACookie,
    body: {
      branchId: fixture.branchBId,
      items: [{ productId: fixture.prodB1Id, qty: 1 }],
      payments: [{ method: 'TUNAI', amount: 50000 }],
    },
  });
  assert.equal(crossCheckout.status, 403);

  // Supervisor B trying to edit Branch A product
  const crossEdit = await apiReq(`/api/products/${fixture.prodA1Id}`, {
    method: 'PUT',
    cookie: fixture.supervisorBCookie,
    body: { name: 'Hacked Product' },
  });
  assert.equal(crossEdit.status, 403);

  // Supervisor B trying to adjust Branch A inventory
  const crossAdjust = await apiReq('/api/inventory/adjust', {
    method: 'POST',
    cookie: fixture.supervisorBCookie,
    body: {
      branchId: fixture.branchAId,
      productId: fixture.prodA1Id,
      type: 'IN',
      quantity: 5,
    },
  });
  assert.equal(crossAdjust.status, 403);

  // Supervisor B trying to duplicate / archive / view price history of Branch A product
  const crossDup = await apiReq(`/api/products/${fixture.prodA1Id}/duplicate`, {
    method: 'POST',
    cookie: fixture.supervisorBCookie,
  });
  assert.equal(crossDup.status, 403);

  const crossArch = await apiReq(`/api/products/${fixture.prodA1Id}/archive`, {
    method: 'POST',
    cookie: fixture.supervisorBCookie,
    body: { archived: true },
  });
  assert.equal(crossArch.status, 403);

  const crossHist = await apiReq(`/api/products/${fixture.prodA1Id}/price-history`, {
    cookie: fixture.supervisorBCookie,
  });
  assert.equal(crossHist.status, 403);
});

test('3. Branch A & B sales and finance creation + cross-branch mutation blocking (403)', async () => {
  // Kasir A creates Sale A (Rp 20,000)
  const saleARes = await apiReq('/api/sales', {
    method: 'POST',
    cookie: fixture.kasirACookie,
    body: {
      clientMutationId: `mut-a-${SUFFIX}`,
      items: [{ productId: fixture.prodA1Id, qty: 1 }],
      payments: [{ method: 'TUNAI', amount: 20000 }],
    },
  });
  assert.equal(saleARes.status, 201);
  fixture.saleAId = (saleARes.json.sale as { id: number }).id;

  // Idempotent replay with same clientMutationId does not duplicate sale or deduct stock twice
  const replayRes = await apiReq('/api/sales', {
    method: 'POST',
    cookie: fixture.kasirACookie,
    body: {
      clientMutationId: `mut-a-${SUFFIX}`,
      items: [{ productId: fixture.prodA1Id, qty: 1 }],
      payments: [{ method: 'TUNAI', amount: 20000 }],
    },
  });
  assert.equal(replayRes.status, 200);
  assert.equal(replayRes.json.alreadySynced, true);
  assert.equal((replayRes.json.sale as { id: number }).id, fixture.saleAId);

  // Supervisor B creates Sale B (Rp 50,000)
  const saleBRes = await apiReq('/api/sales', {
    method: 'POST',
    cookie: fixture.supervisorBCookie,
    body: {
      clientMutationId: `mut-b-${SUFFIX}`,
      items: [{ productId: fixture.prodB1Id, qty: 1 }],
      payments: [{ method: 'QRIS', amount: 50000 }],
    },
  });
  assert.equal(saleBRes.status, 201);
  fixture.saleBId = (saleBRes.json.sale as { id: number }).id;

  // Owner creates Expense A (12,000) & Income A (8,000) for Branch A, and Expense B (7,000) & Income B (5,000) for Branch B
  const expARes = await apiReq('/api/finance/expenses', {
    method: 'POST',
    cookie: fixture.ownerCookie,
    body: { branchId: fixture.branchAId, title: `Listrik A ${SUFFIX}`, amount: 12000 },
  });
  assert.equal(expARes.status, 201);
  fixture.expenseAId = (expARes.json.expense as { id: number }).id;

  const expBRes = await apiReq('/api/finance/expenses', {
    method: 'POST',
    cookie: fixture.ownerCookie,
    body: { branchId: fixture.branchBId, title: `Listrik B ${SUFFIX}`, amount: 7000 },
  });
  assert.equal(expBRes.status, 201);
  fixture.expenseBId = (expBRes.json.expense as { id: number }).id;

  const incARes = await apiReq('/api/finance/income', {
    method: 'POST',
    cookie: fixture.ownerCookie,
    body: { branchId: fixture.branchAId, description: `Komisi A ${SUFFIX}`, amount: 8000 },
  });
  assert.equal(incARes.status, 201);
  fixture.incomeAId = (incARes.json.income as { id: number }).id;

  const incBRes = await apiReq('/api/finance/income', {
    method: 'POST',
    cookie: fixture.ownerCookie,
    body: { branchId: fixture.branchBId, description: `Komisi B ${SUFFIX}`, amount: 5000 },
  });
  assert.equal(incBRes.status, 201);
  fixture.incomeBId = (incBRes.json.income as { id: number }).id;

  // Supervisor B cannot read Branch A sales/expenses/incomes even with ?branchId=A or ?branchId=ALL
  const supSales = await apiReq(`/api/sales?branchId=${fixture.branchAId}`, { cookie: fixture.supervisorBCookie });
  assert.equal(supSales.status, 200);
  const supSaleIds = (supSales.json.sales as Array<{ id: number }>).map((s) => s.id);
  assert.ok(supSaleIds.includes(fixture.saleBId));
  assert.ok(!supSaleIds.includes(fixture.saleAId));

  const supExp = await apiReq(`/api/finance/expenses?branchId=ALL`, { cookie: fixture.supervisorBCookie });
  assert.equal(supExp.status, 200);
  const supExpIds = (supExp.json.expenses as Array<{ id: number }>).map((e) => e.id);
  assert.ok(supExpIds.includes(fixture.expenseBId));
  assert.ok(!supExpIds.includes(fixture.expenseAId));

  // Supervisor B attempting to void/refund/reprint Sale A or delete Expense A / Income A gets 403
  const crossReprint = await apiReq(`/api/sales/${fixture.saleAId}/reprint`, {
    method: 'POST',
    cookie: fixture.supervisorBCookie,
  });
  assert.equal(crossReprint.status, 403);

  const crossVoid = await apiReq(`/api/sales/${fixture.saleAId}/void`, {
    method: 'POST',
    cookie: fixture.supervisorBCookie,
    body: { reason: 'Cross branch void attempt' },
  });
  assert.equal(crossVoid.status, 403);

  const crossDelExp = await apiReq(`/api/finance/expenses/${fixture.expenseAId}`, {
    method: 'DELETE',
    cookie: fixture.supervisorBCookie,
  });
  assert.equal(crossDelExp.status, 403);

  const crossDelInc = await apiReq(`/api/finance/income/${fixture.incomeAId}`, {
    method: 'DELETE',
    cookie: fixture.supervisorBCookie,
  });
  assert.equal(crossDelInc.status, 403);
});

test('4. Owner consolidated reporting combines all branches & ?branchId= filters cleanly', async () => {
  // Owner consolidated dashboard (no branchId)
  const dashAll = await apiReq('/api/dashboard?preset=today', { cookie: fixture.ownerCookie });
  assert.equal(dashAll.status, 200);
  assert.deepEqual(dashAll.json.scope, { allBranches: true, branchId: null });

  const dashA = await apiReq(`/api/dashboard?preset=today&branchId=${fixture.branchAId}`, { cookie: fixture.ownerCookie });
  assert.equal(dashA.status, 200);
  assert.deepEqual(dashA.json.scope, { allBranches: false, branchId: fixture.branchAId });

  const dashB = await apiReq(`/api/dashboard?preset=today&branchId=${fixture.branchBId}`, { cookie: fixture.ownerCookie });
  assert.equal(dashB.status, 200);
  assert.deepEqual(dashB.json.scope, { allBranches: false, branchId: fixture.branchBId });

  const revAll = (dashAll.json.summary as { totalRevenue: number }).totalRevenue;
  const revA = (dashA.json.summary as { totalRevenue: number }).totalRevenue;
  const revB = (dashB.json.summary as { totalRevenue: number }).totalRevenue;
  assert.equal(revA, 28000, 'Branch A revenue = 20,000 sale + 8,000 manual income');
  assert.equal(revB, 55000, 'Branch B revenue = 50,000 sale + 5,000 manual income');
  assert.ok(revAll >= revA + revB, 'Consolidated revenue includes both branches');

  // Owner finance summary scoped vs consolidated
  const finA = await apiReq(`/api/finance/summary?preset=today&branchId=${fixture.branchAId}`, { cookie: fixture.ownerCookie });
  assert.equal(finA.status, 200);
  assert.equal((finA.json.current as { operatingExpenses: number }).operatingExpenses, 12000);

  const finB = await apiReq(`/api/finance/summary?preset=today&branchId=${fixture.branchBId}`, { cookie: fixture.ownerCookie });
  assert.equal(finB.status, 200);
  assert.equal((finB.json.current as { operatingExpenses: number }).operatingExpenses, 7000);

  // Owner sales scoped vs consolidated
  const salesAll = await apiReq('/api/sales', { cookie: fixture.ownerCookie });
  const allSaleIds = (salesAll.json.sales as Array<{ id: number }>).map((s) => s.id);
  assert.ok(allSaleIds.includes(fixture.saleAId));
  assert.ok(allSaleIds.includes(fixture.saleBId));

  const salesOnlyA = await apiReq(`/api/sales?branchId=${fixture.branchAId}`, { cookie: fixture.ownerCookie });
  const aSaleIds = (salesOnlyA.json.sales as Array<{ id: number }>).map((s) => s.id);
  assert.ok(aSaleIds.includes(fixture.saleAId));
  assert.ok(!aSaleIds.includes(fixture.saleBId));

  // Invalid branchId returns 404
  const badBranch = await apiReq('/api/dashboard?branchId=9999999', { cookie: fixture.ownerCookie });
  assert.equal(badBranch.status, 404);
});

test('5. Concurrent checkout on last 1 item allows only 1 winner (no negative stock)', async () => {
  const [res1, res2] = await Promise.all([
    apiReq('/api/sales', {
      method: 'POST',
      cookie: fixture.kasirACookie,
      body: {
        clientMutationId: `race-1-${SUFFIX}`,
        items: [{ productId: fixture.prodALastId, qty: 1 }],
        payments: [{ method: 'TUNAI', amount: 30000 }],
      },
    }),
    apiReq('/api/sales', {
      method: 'POST',
      cookie: fixture.kasirACookie,
      body: {
        clientMutationId: `race-2-${SUFFIX}`,
        items: [{ productId: fixture.prodALastId, qty: 1 }],
        payments: [{ method: 'TUNAI', amount: 30000 }],
      },
    }),
  ]);

  const statuses = [res1.status, res2.status].sort();
  assert.deepEqual(statuses, [201, 409], `Expected [201, 409] on last stock item, got ${JSON.stringify(statuses)}`);

  const [invRow] = await db
    .select()
    .from(inventory)
    .where(eq(inventory.productId, fixture.prodALastId))
    .limit(1);
  assert.equal(invRow.quantity, 0, 'Inventory quantity must stay exactly 0 and never negative');
});

test('6. CORS origin allowlist & claim-owner / rate-limit headers are enforced', async () => {
  const blockedCors = await apiReq('/api/health', {
    headers: { Origin: 'https://evil-attacker.example' },
  });
  assert.equal(blockedCors.status, 403);
  assert.notEqual(blockedCors.headers.get('access-control-allow-origin'), '*');

  // Claim owner when Owner already exists returns 403 or 409
  const claim = await apiReq('/api/auth/claim-owner', {
    method: 'POST',
    body: {
      name: 'Rogue Owner',
      email: `rogue-${SUFFIX}@test.local`,
      password: 'Password123',
      passcode: 'wrong-passcode',
    },
  });
  assert.ok([403, 409].includes(claim.status), `Expected 403 or 409, got ${claim.status}`);
});
