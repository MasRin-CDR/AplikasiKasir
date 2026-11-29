export interface CartCalcItem {
  qty: number;
  unitPrice: number;
  unitCost: number;
  discountAmount?: number;
}

export interface CartDiscountInput {
  type: 'fixed' | 'percent';
  value: number;
}

export interface TaxConfigInput {
  enabled: boolean;
  rate: number;
}

export interface CartTotalsResult {
  subtotal: number;
  itemDiscountTotal: number;
  cartDiscountAmount: number;
  netSalesBeforeTax: number;
  taxAmount: number;
  grandTotal: number;
  cogsTotal: number;
  grossProfit: number;
  itemCount: number;
}

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.min(max, Math.max(min, val));
}

export function calculateCartTotals(
  items: CartCalcItem[],
  cartDiscount: CartDiscountInput = { type: 'fixed', value: 0 },
  additionalFee = 0,
  taxConfig: TaxConfigInput = { enabled: false, rate: 0 }
): CartTotalsResult {
  let subtotal = 0;
  let itemDiscountTotal = 0;
  let cogsTotal = 0;
  let itemCount = 0;

  for (const item of items) {
    const qty = Math.max(0, Math.floor(Number(item.qty) || 0));
    const unitPrice = Math.max(0, Math.round(Number(item.unitPrice) || 0));
    const unitCost = Math.max(0, Math.round(Number(item.unitCost) || 0));
    const grossLine = unitPrice * qty;
    const itemDiscount = Math.round(clamp(Number(item.discountAmount) || 0, 0, grossLine));

    subtotal += grossLine;
    itemDiscountTotal += itemDiscount;
    cogsTotal += unitCost * qty;
    itemCount += qty;
  }

  const afterItemDiscounts = Math.max(0, subtotal - itemDiscountTotal);
  const rawDiscountVal = Number(cartDiscount?.value) || 0;
  const cartDiscountAmount =
    cartDiscount?.type === 'percent'
      ? Math.round(afterItemDiscounts * (clamp(rawDiscountVal, 0, 100) / 100))
      : Math.round(clamp(rawDiscountVal, 0, afterItemDiscounts));

  const fee = Math.max(0, Math.round(Number(additionalFee) || 0));
  const netSalesBeforeTax = Math.max(0, afterItemDiscounts - cartDiscountAmount) + fee;
  const taxRate = taxConfig?.enabled ? Math.max(0, Number(taxConfig.rate) || 0) : 0;
  const taxAmount = Math.round(netSalesBeforeTax * (taxRate / 100));
  const grandTotal = netSalesBeforeTax + taxAmount;
  const grossProfit = netSalesBeforeTax - cogsTotal;

  return {
    subtotal,
    itemDiscountTotal,
    cartDiscountAmount,
    netSalesBeforeTax,
    taxAmount,
    grandTotal,
    cogsTotal,
    grossProfit,
    itemCount,
  };
}

export interface PaymentEntryInput {
  method: string;
  amount: number;
  referenceCode?: string;
}

export interface PaymentSummaryResult {
  paidAmount: number;
  shortfall: number;
  changeAmount: number;
  isSufficient: boolean;
  summaryText: string;
}

export function calculatePaymentSummary(
  grandTotal: number,
  payments: PaymentEntryInput[]
): PaymentSummaryResult {
  const validPayments = payments
    .map((p) => ({
      method: p.method || 'TUNAI',
      amount: Math.max(0, Math.round(Number(p.amount) || 0)),
    }))
    .filter((p) => p.amount > 0);

  const paidAmount = validPayments.reduce((acc, p) => acc + p.amount, 0);
  const target = Math.max(0, Math.round(Number(grandTotal) || 0));
  const shortfall = Math.max(0, target - paidAmount);
  const changeAmount = Math.max(0, paidAmount - target);
  const isSufficient = paidAmount >= target && validPayments.length > 0;

  const uniqueMethods = Array.from(new Set(validPayments.map((p) => p.method)));
  const summaryText = uniqueMethods.length > 0 ? uniqueMethods.join(' + ') : 'Tunai';

  return {
    paidAmount,
    shortfall,
    changeAmount,
    isSufficient,
    summaryText,
  };
}

export interface SaleFinancialRow {
  grandTotal: number;
  taxAmount: number;
  cogsTotal: number;
  status: string;
}

export interface IncomeFinancialRow {
  sourceType: string;
  amount: number;
}

export interface ExpenseFinancialRow {
  amount: number;
  isCogsRestock?: boolean;
}

export interface FinancialSummaryResult {
  salesOmzet: number;
  otherIncome: number;
  totalRevenue: number;
  totalTaxCollected: number;
  totalCogs: number;
  grossProfit: number;
  grossMarginPct: number;
  operatingExpenses: number;
  restockExpenses: number;
  totalCashIn: number;
  totalCashOut: number;
  estimatedNetProfit: number;
  netCashFlow: number;
  completedTransactions: number;
}

export function calculateFinancialSummary(input: {
  sales: SaleFinancialRow[];
  incomeRecords: IncomeFinancialRow[];
  expenses: ExpenseFinancialRow[];
}): FinancialSummaryResult {
  let salesOmzet = 0;
  let totalTaxCollected = 0;
  let totalCogs = 0;
  let totalCashInFromSales = 0;
  let completedTransactions = 0;

  for (const sale of input.sales) {
    if (sale.status === 'VOIDED' || sale.status === 'REFUNDED') continue;
    completedTransactions += 1;
    const grand = Math.round(Number(sale.grandTotal) || 0);
    const tax = Math.round(Number(sale.taxAmount) || 0);
    const cogs = Math.round(Number(sale.cogsTotal) || 0);
    totalCashInFromSales += grand;
    totalTaxCollected += tax;
    salesOmzet += grand - tax;
    totalCogs += cogs;
  }

  let otherIncome = 0;
  for (const inc of input.incomeRecords) {
    if (inc.sourceType === 'SALE') continue;
    otherIncome += Math.round(Number(inc.amount) || 0);
  }

  let operatingExpenses = 0;
  let restockExpenses = 0;
  for (const exp of input.expenses) {
    const amt = Math.round(Number(exp.amount) || 0);
    if (exp.isCogsRestock) {
      restockExpenses += amt;
    } else {
      operatingExpenses += amt;
    }
  }

  const totalRevenue = salesOmzet + otherIncome;
  const grossProfit = totalRevenue - totalCogs;
  const grossMarginPct = totalRevenue > 0 ? Number(((grossProfit / totalRevenue) * 100).toFixed(1)) : 0;
  const estimatedNetProfit = grossProfit - operatingExpenses;
  const totalCashIn = totalCashInFromSales + otherIncome;
  const totalCashOut = operatingExpenses + restockExpenses;
  const netCashFlow = totalCashIn - totalCashOut;

  return {
    salesOmzet,
    otherIncome,
    totalRevenue,
    totalTaxCollected,
    totalCogs,
    grossProfit,
    grossMarginPct,
    operatingExpenses,
    restockExpenses,
    totalCashIn,
    totalCashOut,
    estimatedNetProfit,
    netCashFlow,
    completedTransactions,
  };
}

export type DateRangePreset =
  | 'today'
  | 'yesterday'
  | 'last7days'
  | 'thisMonth'
  | 'lastMonth'
  | 'custom';

export function resolveDateRange(
  preset: DateRangePreset,
  customStart?: string,
  customEnd?: string,
  now: Date = new Date()
): { startDate: string; endDate: string; label: string } {
  const fmt = (d: Date) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  switch (preset) {
    case 'today': {
      const s = fmt(today);
      return { startDate: s, endDate: s, label: 'Hari Ini' };
    }
    case 'yesterday': {
      const yest = new Date(today);
      yest.setDate(yest.getDate() - 1);
      const s = fmt(yest);
      return { startDate: s, endDate: s, label: 'Kemarin' };
    }
    case 'last7days': {
      const start = new Date(today);
      start.setDate(start.getDate() - 6);
      return { startDate: fmt(start), endDate: fmt(today), label: '7 Hari Terakhir' };
    }
    case 'thisMonth': {
      const start = new Date(today.getFullYear(), today.getMonth(), 1);
      return { startDate: fmt(start), endDate: fmt(today), label: 'Bulan Ini' };
    }
    case 'lastMonth': {
      const start = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      const end = new Date(today.getFullYear(), today.getMonth(), 0);
      return { startDate: fmt(start), endDate: fmt(end), label: 'Bulan Sebelumnya' };
    }
    case 'custom': {
      const s = customStart || fmt(today);
      const e = customEnd || s;
      return {
        startDate: s <= e ? s : e,
        endDate: s <= e ? e : s,
        label: 'Rentang Khusus',
      };
    }
  }
}

export function generateInvoiceNumber(prefix: string, date: Date, sequence: number): string {
  const cleanPrefix = (prefix || 'INV').replace(/[^A-Z0-9-]/gi, '').toUpperCase() || 'INV';
  const y = String(date.getFullYear()).slice(-2);
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const seq = String(Math.max(1, sequence)).padStart(4, '0');
  return `${cleanPrefix}-${y}${m}${d}-${seq}`;
}
