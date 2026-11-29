import { and, asc, eq, isNull, lte, or } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  branches,
  cashRegisterEvents,
  categories,
  edgeNodes,
  expenses,
  incomeRecords,
  inventory,
  invoices,
  payments,
  purchases,
  saleItems,
  sales,
  stockMovements,
  syncEventApplications,
  syncInbox,
} from '../db/schema.ts';

const EVENT_VERSION = 1;
const MAX_ATTEMPTS = 8;
const PROCESSING_TIMEOUT_MS = 5 * 60 * 1000;

type InboxEvent = typeof syncInbox.$inferSelect;
type JsonRecord = Record<string, unknown>;

class PermanentSyncError extends Error {}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positiveAmount(record: JsonRecord, key: string): number {
  const amount = finiteNumber(record, key);
  if (amount <= 0) throw new PermanentSyncError(`Payload ${key} must be greater than zero.`);
  return amount;
}

function requiredText(record: JsonRecord, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PermanentSyncError(`Payload ${key} is required.`);
  }
  return value.trim();
}

function finiteNumber(record: JsonRecord, key: string, integer = false): number {
  const value = Number(record[key]);
  if (!Number.isFinite(value) || (integer && !Number.isInteger(value))) {
    throw new PermanentSyncError(`Payload ${key} must be ${integer ? 'an integer' : 'numeric'}.`);
  }
  return value;
}

function optionalNumber(record: JsonRecord, key: string, fallback = 0): number {
  if (record[key] === undefined || record[key] === null) return fallback;
  return finiteNumber(record, key);
}

function eventBody(payload: JsonRecord, field: string): JsonRecord {
  const value = payload[field];
  return isRecord(value) ? value : payload;
}

function normalizeEventType(value: string): string {
  const normalized = value.trim().toLowerCase().replaceAll('_', '.');
  const aliases: Record<string, string> = {
    sale: 'sale.created',
    payment: 'payment.created',
    expense: 'expense.created',
    income: 'income.created',
    purchase: 'purchase.created',
    inventory: 'inventory.adjusted',
    'stock.movement': 'stock.movement.created',
    'cash.register.open': 'cash.register.opened',
    'cash.register.close': 'cash.register.closed',
  };
  return aliases[normalized] || normalized;
}

function toDate(value: unknown, fallback = new Date()): Date {
  if (typeof value !== 'string' && !(value instanceof Date)) return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date;
}

function saleFields(source: JsonRecord, branchId: number, mutationId: string) {
  return {
    clientMutationId: mutationId,
    branchId,
    cashierName: typeof source.cashierName === 'string' ? source.cashierName : 'Kasir',
    invoiceNumber: requiredText(source, 'invoiceNumber'),
    customerName: typeof source.customerName === 'string' ? source.customerName : 'Pelanggan Umum',
    subtotal: optionalNumber(source, 'subtotal'),
    itemDiscountTotal: optionalNumber(source, 'itemDiscountTotal'),
    cartDiscountType: typeof source.cartDiscountType === 'string' ? source.cartDiscountType : 'fixed',
    cartDiscountValue: optionalNumber(source, 'cartDiscountValue'),
    cartDiscountAmount: optionalNumber(source, 'cartDiscountAmount'),
    additionalFee: optionalNumber(source, 'additionalFee'),
    taxAmount: optionalNumber(source, 'taxAmount'),
    grandTotal: positiveAmount(source, 'grandTotal'),
    cogsTotal: optionalNumber(source, 'cogsTotal'),
    grossProfit: optionalNumber(source, 'grossProfit'),
    paidAmount: optionalNumber(source, 'paidAmount'),
    changeAmount: optionalNumber(source, 'changeAmount'),
    status: typeof source.status === 'string' ? source.status : 'COMPLETED',
    paymentSummary: typeof source.paymentSummary === 'string' ? source.paymentSummary : 'Tunai',
    notes: typeof source.notes === 'string' ? source.notes : '',
    soldAt: toDate(source.soldAt),
    createdAt: toDate(source.createdAt),
  };
}

async function applySale(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], event: InboxEvent, type: string) {
  const payload = event.payloadJson;
  if (Object.keys(payload).length === 0) throw new PermanentSyncError('Event payload cannot be empty.');
  const source = eventBody(payload, 'sale');

  if (type !== 'sale.created') {
    const invoiceNumber = requiredText(source, 'invoiceNumber');
    const updates: Partial<typeof sales.$inferInsert> = {};
    if (typeof source.status === 'string') updates.status = source.status;
    if (typeof source.voidReason === 'string' || source.voidReason === null) updates.voidReason = source.voidReason as string | null;
    if (typeof source.voidedByName === 'string' || source.voidedByName === null) updates.voidedByName = source.voidedByName as string | null;
    if (source.voidedAt) updates.voidedAt = toDate(source.voidedAt);
    for (const field of ['grandTotal', 'cogsTotal', 'grossProfit'] as const) {
      if (source[field] !== undefined) updates[field] = finiteNumber(source, field);
    }
    if (typeof source.notes === 'string') updates.notes = source.notes;
    if (Object.keys(updates).length === 0 && !Array.isArray(source.items)) {
      throw new PermanentSyncError('Sale update contains no supported changes.');
    }
    const updated = await tx.update(sales)
      .set(updates)
      .where(and(eq(sales.branchId, event.branchId), eq(sales.invoiceNumber, invoiceNumber)))
      .returning({ id: sales.id });
    if (!updated.length) throw new Error(`Sale ${invoiceNumber} is not available yet.`);
    if (Array.isArray(source.items)) {
      const currentItems = await tx.select().from(saleItems)
        .where(eq(saleItems.saleId, updated[0].id)).orderBy(asc(saleItems.id));
      for (const value of source.items) {
        if (!isRecord(value) || value.itemIndex === undefined || value.refundedQty === undefined) continue;
        const index = finiteNumber(value, 'itemIndex', true);
        const item = currentItems[index];
        if (!item) throw new PermanentSyncError('Refund references a sale item outside this sale.');
        await tx.update(saleItems).set({
          refundedQty: finiteNumber(value, 'refundedQty', true),
        }).where(eq(saleItems.id, item.id));
      }
    }
    return;
  }

  const items = source.items;
  const paymentRows = source.payments;
  if (!Array.isArray(items) || items.length === 0 || !Array.isArray(paymentRows) || paymentRows.length === 0) {
    throw new PermanentSyncError('Sale must contain items and payments.');
  }
  const [sale] = await tx.insert(sales).values(saleFields(source, event.branchId, event.mutationId)).returning();

  const itemRows = items.map((value) => {
    if (!isRecord(value)) throw new PermanentSyncError('Sale item must be an object.');
    return {
      saleId: sale.id,
      productId: value.productId == null ? null : finiteNumber(value, 'productId', true),
      variantId: value.variantId == null ? null : finiteNumber(value, 'variantId', true),
      productName: requiredText(value, 'productName'),
      variantName: typeof value.variantName === 'string' ? value.variantName : '',
      sku: requiredText(value, 'sku'),
      qty: finiteNumber(value, 'qty', true),
      unitCost: optionalNumber(value, 'unitCost'),
      unitPrice: finiteNumber(value, 'unitPrice'),
      discountAmount: optionalNumber(value, 'discountAmount'),
      lineTotal: finiteNumber(value, 'lineTotal'),
      refundedQty: optionalNumber(value, 'refundedQty'),
    };
  });
  if (itemRows.some((item) => item.qty <= 0 || !Number.isInteger(item.qty))) {
    throw new PermanentSyncError('Sale item quantity must be a positive integer.');
  }
  const paymentValues = paymentRows.map((value) => {
    if (!isRecord(value)) throw new PermanentSyncError('Payment must be an object.');
    return {
      saleId: sale.id,
      method: requiredText(value, 'method'),
      amount: positiveAmount(value, 'amount'),
      referenceCode: typeof value.referenceCode === 'string' ? value.referenceCode : '',
      paidAt: toDate(value.paidAt),
    };
  });

  await tx.insert(saleItems).values(itemRows);
  await tx.insert(payments).values(paymentValues);
  const soldAt = sale.soldAt;
  const incomeDate = `${soldAt.getFullYear()}-${String(soldAt.getMonth() + 1).padStart(2, '0')}-${String(soldAt.getDate()).padStart(2, '0')}`;
  const [incomeCategory] = await tx.select({ id: categories.id })
    .from(categories)
    .where(and(
      eq(categories.type, 'income'),
      eq(categories.name, 'Penjualan Produk'),
    )).limit(1);
  await tx.insert(incomeRecords).values({
    branchId: event.branchId,
    categoryId: incomeCategory?.id ?? null,
    saleId: sale.id,
    transactionRef: sale.invoiceNumber,
    incomeDate,
    sourceType: 'SALE',
    description: `Penjualan ${sale.invoiceNumber} (${sale.customerName})`,
    amount: sale.grandTotal,
    paymentMethod: sale.paymentSummary,
    isDemo: false,
  });
  if (isRecord(source.invoice)) {
    const invoice = source.invoice;
    await tx.insert(invoices).values({
      saleId: sale.id,
      invoiceNumber: sale.invoiceNumber,
      paperSize: typeof invoice.paperSize === 'string' ? invoice.paperSize : '80mm',
      reprintCount: optionalNumber(invoice, 'reprintCount'),
      issuedAt: toDate(invoice.issuedAt, sale.createdAt),
      lastPrintedAt: invoice.lastPrintedAt ? toDate(invoice.lastPrintedAt) : null,
      snapshotJson: isRecord(invoice.snapshotJson) ? invoice.snapshotJson : {},
    });
  }
  for (const item of itemRows) {
    if (item.productId === null) continue;
    const [current] = await tx.select().from(inventory).where(and(
      eq(inventory.branchId, event.branchId),
      eq(inventory.productId, item.productId),
      item.variantId === null ? isNull(inventory.variantId) : eq(inventory.variantId, item.variantId)
    )).limit(1);
    if (!current) throw new Error(`Inventory for product ${item.productId} is not synchronized yet.`);
    const nextQty = current.quantity - item.qty;
    await tx.update(inventory).set({ quantity: nextQty, updatedAt: new Date() }).where(eq(inventory.id, current.id));
    await tx.insert(stockMovements).values({
      branchId: event.branchId,
      productId: item.productId,
      variantId: item.variantId,
      type: 'SALE',
      quantityDelta: -item.qty,
      previousQty: current.quantity,
      newQty: nextQty,
      referenceType: 'SALE',
      referenceId: event.mutationId,
      note: `Penjualan ${sale.invoiceNumber} dari Edge`,
    });
  }
}

async function applyEvent(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], event: InboxEvent) {
  if (event.eventVersion !== EVENT_VERSION) {
    throw new PermanentSyncError(`Unsupported event version ${event.eventVersion}.`);
  }
  if (!isRecord(event.payloadJson)) throw new PermanentSyncError('Event payload must be a JSON object.');
  const type = normalizeEventType(event.entityType);
  const payload = event.payloadJson;

  switch (type) {
    case 'sale.created':
    case 'sale.updated':
    case 'sale.refunded':
      await applySale(tx, event, type);
      return;
    case 'payment.created': {
      const source = eventBody(payload, 'payment');
      const invoiceNumber = typeof source.invoiceNumber === 'string'
        ? source.invoiceNumber
        : typeof source.saleInvoiceNumber === 'string' ? source.saleInvoiceNumber : '';
      if (!invoiceNumber) throw new PermanentSyncError('Payment invoiceNumber is required.');
      const [sale] = await tx.select().from(sales).where(and(
        eq(sales.branchId, event.branchId),
        eq(sales.invoiceNumber, invoiceNumber)
      )).limit(1);
      if (!sale) throw new Error(`Sale ${invoiceNumber} is not available yet.`);
      await tx.insert(payments).values({
        saleId: sale.id,
        method: requiredText(source, 'method'),
        amount: positiveAmount(source, 'amount'),
        referenceCode: typeof source.referenceCode === 'string' ? source.referenceCode : '',
        paidAt: toDate(source.paidAt),
      });
      return;
    }
    case 'expense.created': {
      const source = eventBody(payload, 'expense');
      await tx.insert(expenses).values({
        branchId: event.branchId,
        categoryId: source.categoryId == null ? null : finiteNumber(source, 'categoryId', true),
        expenseDate: requiredText(source, 'expenseDate'),
        title: requiredText(source, 'title'),
        description: typeof source.description === 'string' ? source.description : '',
        amount: positiveAmount(source, 'amount'),
        paymentMethod: typeof source.paymentMethod === 'string' ? source.paymentMethod : 'TUNAI',
        isCogsRestock: source.isCogsRestock === true,
        attachmentName: typeof source.attachmentName === 'string' ? source.attachmentName : '',
        attachmentDataUrl: typeof source.attachmentDataUrl === 'string' ? source.attachmentDataUrl : '',
      });
      return;
    }
    case 'income.created': {
      const source = eventBody(payload, 'income');
      await tx.insert(incomeRecords).values({
        branchId: event.branchId,
        categoryId: source.categoryId == null ? null : finiteNumber(source, 'categoryId', true),
        transactionRef: requiredText(source, 'transactionRef'),
        incomeDate: requiredText(source, 'incomeDate'),
        sourceType: typeof source.sourceType === 'string' ? source.sourceType : 'MANUAL',
        description: typeof source.description === 'string' ? source.description : '',
        amount: positiveAmount(source, 'amount'),
        paymentMethod: typeof source.paymentMethod === 'string' ? source.paymentMethod : 'TUNAI',
      });
      return;
    }
    case 'inventory.adjusted':
    case 'stock.movement.created': {
      const source = eventBody(payload, 'movement');
      const productId = finiteNumber(source, 'productId', true);
      const variantId = source.variantId == null ? null : finiteNumber(source, 'variantId', true);
      const [current] = await tx.select().from(inventory).where(and(
        eq(inventory.branchId, event.branchId),
        eq(inventory.productId, productId),
        variantId === null ? isNull(inventory.variantId) : eq(inventory.variantId, variantId)
      )).limit(1);
      if (!current) throw new Error(`Inventory for product ${productId} is not synchronized yet.`);
      const delta = type === 'inventory.adjusted' && source.newQty !== undefined
        ? finiteNumber(source, 'newQty', true) - current.quantity
        : finiteNumber(source, 'quantityDelta', true);
      const nextQty = current.quantity + delta;
      await tx.update(inventory).set({ quantity: nextQty, updatedAt: new Date() }).where(eq(inventory.id, current.id));
      await tx.insert(stockMovements).values({
        branchId: event.branchId,
        productId,
        variantId,
        userId: source.userId == null ? null : finiteNumber(source, 'userId', true),
        type: typeof source.type === 'string' ? source.type : 'ADJUSTMENT',
        quantityDelta: delta,
        previousQty: current.quantity,
        newQty: nextQty,
        referenceType: typeof source.referenceType === 'string' ? source.referenceType : type.toUpperCase(),
        referenceId: typeof source.referenceId === 'string' ? source.referenceId : event.mutationId,
        note: typeof source.note === 'string' ? source.note : '',
      });
      return;
    }
    case 'purchase.created':
      await tx.insert(purchases).values({
        eventId: event.mutationId,
        businessId: event.businessId,
        branchId: event.branchId,
        payloadJson: payload,
      });
      return;
    case 'cash.register.opened':
    case 'cash.register.closed':
      await tx.insert(cashRegisterEvents).values({
        eventId: event.mutationId,
        businessId: event.businessId,
        branchId: event.branchId,
        eventType: type,
        payloadJson: payload,
      });
      return;
    default:
      throw new PermanentSyncError(`Unsupported event type ${event.entityType}.`);
  }
}

async function applyClaimedEvent(event: InboxEvent) {
  await db.transaction(async (tx) => {
    const [alreadyApplied] = await tx.select({ eventId: syncEventApplications.eventId })
      .from(syncEventApplications)
      .where(eq(syncEventApplications.eventId, event.mutationId))
      .limit(1);
    if (!alreadyApplied) {
      await applyEvent(tx, event);
      await tx.insert(syncEventApplications).values({
        eventId: event.mutationId,
        businessId: event.businessId,
        branchId: event.branchId,
      });
    }

    await tx.update(syncInbox).set({
      status: 'APPLIED',
      processedAt: new Date(),
      processingStartedAt: null,
      nextAttemptAt: null,
      lastError: '',
    }).where(eq(syncInbox.id, event.id));
    if (event.originNodeId && event.sequence !== null) {
      await tx.update(edgeNodes).set({
        lastAppliedSequence: event.sequence,
      }).where(and(
        eq(edgeNodes.nodeId, event.originNodeId),
        eq(edgeNodes.businessId, event.businessId),
        eq(edgeNodes.branchId, event.branchId),
      ));
    }
  });
}

async function claimNextEvent(): Promise<InboxEvent | null> {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - PROCESSING_TIMEOUT_MS);
  const [candidate] = await db.select().from(syncInbox).where(or(
    and(eq(syncInbox.status, 'PENDING'), or(isNull(syncInbox.nextAttemptAt), lte(syncInbox.nextAttemptAt, now))),
    and(eq(syncInbox.status, 'PROCESSING'), lte(syncInbox.processingStartedAt, staleBefore))
  )).orderBy(syncInbox.receivedAt).limit(1);
  if (!candidate) return null;

  const [claimed] = await db.update(syncInbox).set({
    status: 'PROCESSING',
    processingStartedAt: now,
    attemptCount: candidate.attemptCount + 1,
  }).where(and(
    eq(syncInbox.id, candidate.id),
    or(
      and(eq(syncInbox.status, 'PENDING'), or(isNull(syncInbox.nextAttemptAt), lte(syncInbox.nextAttemptAt, now))),
      and(eq(syncInbox.status, 'PROCESSING'), lte(syncInbox.processingStartedAt, staleBefore))
    )
  )).returning();
  return claimed || null;
}

async function failEvent(event: InboxEvent, error: unknown) {
  const message = error instanceof Error ? error.message : 'Unknown sync consumer failure.';
  const permanent = error instanceof PermanentSyncError;
  const deadLetter = permanent || event.attemptCount >= MAX_ATTEMPTS;
  const delaySeconds = Math.min(300, 2 ** Math.min(event.attemptCount, 8));
  console.error('Cloud sync event failed', {
    eventId: event.mutationId,
    nodeId: event.originNodeId,
    branchId: event.branchId,
    attempt: event.attemptCount,
    deadLetter,
    error: message,
  });
  await db.update(syncInbox).set({
    status: deadLetter ? 'DEAD_LETTER' : 'PENDING',
    processingStartedAt: null,
    nextAttemptAt: deadLetter ? null : new Date(Date.now() + delaySeconds * 1000),
    lastError: message.slice(0, 1000),
    deadLetteredAt: deadLetter ? new Date() : null,
  }).where(eq(syncInbox.id, event.id));
}

export async function processInboxBatch(batchSize = 25): Promise<{ applied: number; failed: number }> {
  const recoveryCutoff = new Date(Date.now() - PROCESSING_TIMEOUT_MS);
  const stuck = await db.update(syncInbox).set({
    status: 'PENDING',
    processingStartedAt: null,
    nextAttemptAt: new Date(),
    lastError: 'Recovered after processing timeout.',
  }).where(and(
    eq(syncInbox.status, 'PROCESSING'),
    lte(syncInbox.processingStartedAt, recoveryCutoff)
  )).returning({ id: syncInbox.id });

  let applied = 0;
  let failed = 0;
  for (let index = 0; index < batchSize; index++) {
    const event = await claimNextEvent();
    if (!event) break;
    try {
      if (!Number.isInteger(event.businessId) || !Number.isInteger(event.branchId)) {
        throw new PermanentSyncError('Business and branch identifiers must be valid integers.');
      }
      const [branch] = await db.select().from(branches).where(and(
        eq(branches.id, event.branchId),
        eq(branches.businessId, event.businessId),
        eq(branches.isActive, true)
      )).limit(1);
      if (!branch) throw new PermanentSyncError('Event business/branch ownership validation failed.');
      if (!event.originNodeId) throw new PermanentSyncError('Event origin node is missing.');
      {
        const [node] = await db.select().from(edgeNodes).where(and(
          eq(edgeNodes.nodeId, event.originNodeId),
          eq(edgeNodes.businessId, event.businessId),
          eq(edgeNodes.branchId, event.branchId),
          eq(edgeNodes.isActive, true),
          isNull(edgeNodes.revokedAt)
        )).limit(1);
        if (!node) throw new PermanentSyncError('Event origin node is not active for this branch.');
        if (event.sequence === null || !Number.isSafeInteger(event.sequence) || event.sequence <= 0) {
          throw new PermanentSyncError('Event sequence is missing or invalid.');
        }
        if (event.sequence > node.lastAppliedSequence + 1) {
          throw new Error(`Sequence gap: expected ${node.lastAppliedSequence + 1}, received ${event.sequence}.`);
        }
        if (event.sequence <= node.lastAppliedSequence) {
          const [application] = await db.select({ eventId: syncEventApplications.eventId })
            .from(syncEventApplications).where(eq(syncEventApplications.eventId, event.mutationId)).limit(1);
          if (!application) throw new PermanentSyncError('Event sequence was already passed by this origin node.');
        }
      }
      await applyClaimedEvent(event);
      applied++;
    } catch (error) {
      await failEvent(event, error);
      failed++;
    }
  }
  if (stuck.length) console.warn(`Recovered ${stuck.length} timed-out sync event(s).`);
  return { applied, failed };
}

