import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateCartTotals,
  calculateFinancialSummary,
  calculatePaymentSummary,
  generateInvoiceNumber,
  resolveDateRange,
} from './posMath';

test('calculateCartTotals computes discounts, fee, PPN tax, COGS, and gross profit accurately', () => {
  const result = calculateCartTotals(
    [
      { qty: 2, unitPrice: 50000, unitCost: 30000, discountAmount: 5000 }, // 100k - 5k = 95k, COGS = 60k
      { qty: 1, unitPrice: 25000, unitCost: 15000, discountAmount: 0 }, // 25k, COGS = 15k
    ],
    { type: 'percent', value: 10 }, // 10% of 120k = 12k
    2000, // additional fee
    { enabled: true, rate: 11 } // 11% of (120k - 12k + 2k = 110k) = 12,100
  );

  assert.equal(result.subtotal, 125000);
  assert.equal(result.itemDiscountTotal, 5000);
  assert.equal(result.cartDiscountAmount, 12000);
  assert.equal(result.netSalesBeforeTax, 110000);
  assert.equal(result.taxAmount, 12100);
  assert.equal(result.grandTotal, 122100);
  assert.equal(result.cogsTotal, 75000);
  assert.equal(result.grossProfit, 35000); // 110k net revenue - 75k COGS
  assert.equal(result.itemCount, 3);
});

test('calculatePaymentSummary handles split payments and cash change', () => {
  const summary = calculatePaymentSummary(122100, [
    { method: 'QRIS', amount: 50000 },
    { method: 'TUNAI', amount: 100000 },
  ]);

  assert.equal(summary.paidAmount, 150000);
  assert.equal(summary.shortfall, 0);
  assert.equal(summary.changeAmount, 27900);
  assert.equal(summary.isSufficient, true);
  assert.equal(summary.summaryText, 'QRIS + TUNAI');
});

test('calculatePaymentSummary rejects insufficient payment', () => {
  const summary = calculatePaymentSummary(100000, [{ method: 'TUNAI', amount: 75000 }]);
  assert.equal(summary.isSufficient, false);
  assert.equal(summary.shortfall, 25000);
  assert.equal(summary.changeAmount, 0);
});

test('calculateFinancialSummary distinguishes omzet, HPP, gross profit, operating expense, and net profit', () => {
  const fin = calculateFinancialSummary({
    sales: [
      { grandTotal: 111000, taxAmount: 11000, cogsTotal: 60000, status: 'COMPLETED' },
      { grandTotal: 55500, taxAmount: 5500, cogsTotal: 30000, status: 'COMPLETED' },
      { grandTotal: 50000, taxAmount: 0, cogsTotal: 25000, status: 'VOIDED' }, // ignored
    ],
    incomeRecords: [
      { sourceType: 'SALE', amount: 111000 }, // ignored (already counted in sales)
      { sourceType: 'OTHER', amount: 25000 },
    ],
    expenses: [
      { amount: 35000, isCogsRestock: false }, // operating expense
      { amount: 80000, isCogsRestock: true }, // stock purchase (cash out, not operating expense)
    ],
  });

  assert.equal(fin.completedTransactions, 2);
  assert.equal(fin.salesOmzet, 150000); // (111k-11k) + (55.5k-5.5k)
  assert.equal(fin.otherIncome, 25000);
  assert.equal(fin.totalRevenue, 175000);
  assert.equal(fin.totalCogs, 90000);
  assert.equal(fin.grossProfit, 85000); // 175k - 90k
  assert.equal(fin.operatingExpenses, 35000);
  assert.equal(fin.restockExpenses, 80000);
  assert.equal(fin.estimatedNetProfit, 50000); // 85k - 35k
  assert.equal(fin.totalCashIn, 191500); // 166.5k + 25k
  assert.equal(fin.totalCashOut, 115000); // 35k + 80k
  assert.equal(fin.netCashFlow, 76500);
});

test('resolveDateRange and generateInvoiceNumber format Indonesian ranges cleanly', () => {
  const ref = new Date(2026, 10, 29, 10, 0, 0); // 2026-11-29
  assert.deepEqual(resolveDateRange('today', undefined, undefined, ref), {
    startDate: '2026-11-29',
    endDate: '2026-11-29',
    label: 'Hari Ini',
  });
  assert.deepEqual(resolveDateRange('yesterday', undefined, undefined, ref), {
    startDate: '2026-11-28',
    endDate: '2026-11-28',
    label: 'Kemarin',
  });
  assert.equal(generateInvoiceNumber('inv', ref, 42), 'INV-261129-0042');
});
