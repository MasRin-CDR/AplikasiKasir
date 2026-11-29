import { eq } from 'drizzle-orm';
import { db } from './index.ts';
import {
  auditLogs,
  branches,
  businessSettings,
  categories,
  expenses,
  incomeRecords,
  inventory,
  invoices,
  payments,
  permissions,
  productBarcodes,
  productVariants,
  products,
  rolePermissions,
  roles,
  saleItems,
  sales,
  stockMovements,
  units,
} from './schema.ts';

const DEFAULT_PERMISSIONS = [
  { code: 'pos.sell', module: 'Kasir', label: 'Melakukan transaksi penjualan', description: 'Membuka kasir, scan barcode, menerima pembayaran, dan cetak nota.' },
  { code: 'pos.edit_price', module: 'Kasir', label: 'Ubah harga saat transaksi', description: 'Mengubah harga satuan item di keranjang kasir.' },
  { code: 'pos.discount', module: 'Kasir', label: 'Berikan diskon transaksi', description: 'Memberikan diskon item maupun diskon total keranjang.' },
  { code: 'pos.void_sale', module: 'Transaksi', label: 'Batalkan (Void) transaksi', description: 'Membatalkan transaksi selesai dan mengembalikan stok.' },
  { code: 'pos.refund', module: 'Transaksi', label: 'Proses refund / retur barang', description: 'Melakukan pengembalian barang dan mencatat pengembalian dana.' },
  { code: 'catalog.view', module: 'Produk', label: 'Lihat katalog produk', description: 'Melihat daftar produk, varian, dan stok.' },
  { code: 'catalog.manage', module: 'Produk', label: 'Kelola katalog & harga', description: 'Tambah, ubah, duplikasi, arsip, import/export produk.' },
  { code: 'stock.adjust', module: 'Produk', label: 'Sesuaikan stok barang', description: 'Melakukan stok opname, tambah stok masuk, dan koreksi stok.' },
  { code: 'finance.view', module: 'Keuangan', label: 'Lihat dashboard & laporan keuangan', description: 'Melihat omzet, HPP, laba kotor, laba bersih, dan arus kas.' },
  { code: 'finance.manage', module: 'Keuangan', label: 'Catat pemasukan & pengeluaran', description: 'Menambah dan mengelola catatan keuangan manual.' },
  { code: 'users.manage', module: 'Pengguna', label: 'Kelola pengguna & hak akses', description: 'Menambah staf kasir/supervisor dan mengatur izin peran.' },
  { code: 'settings.manage', module: 'Pengaturan', label: 'Ubah pengaturan usaha & nota', description: 'Mengubah nama toko, logo, pajak PPN, printer, dan mode data.' },
  { code: 'audit.view', module: 'Audit', label: 'Lihat log aktivitas (Audit Trail)', description: 'Menelusuri riwayat perubahan harga, stok, void, dan pengeluaran.' },
];

const ROLE_PERMISSION_DEFAULTS: Record<string, string[]> = {
  OWNER: DEFAULT_PERMISSIONS.map((p) => p.code),
  SUPERVISOR: [
    'pos.sell',
    'pos.edit_price',
    'pos.discount',
    'pos.void_sale',
    'pos.refund',
    'catalog.view',
    'catalog.manage',
    'stock.adjust',
    'finance.view',
    'finance.manage',
    'audit.view',
  ],
  KASIR: ['pos.sell', 'pos.discount', 'catalog.view'],
};

let bootstrapPromise: Promise<void> | null = null;

export async function ensureSystemBootstrap(): Promise<void> {
  if (!bootstrapPromise) {
    bootstrapPromise = runBootstrap().catch((err) => {
      bootstrapPromise = null;
      throw err;
    });
  }
  return bootstrapPromise;
}

async function runBootstrap(): Promise<void> {
  // 1. Ensure main branch
  let branchRows = await db.select().from(branches).limit(1);
  if (branchRows.length === 0) {
    branchRows = await db
      .insert(branches)
      .values({
        code: 'PUSAT',
        name: 'Cabang Utama — Toko Nusantara',
        address: 'Jl. Merdeka Raya No. 88, Jakarta Pusat',
        phone: '021-5550188',
        isMain: true,
        isActive: true,
      })
      .returning();
  }
  const mainBranch = branchRows[0];

  // 2. Ensure roles
  const existingRoles = await db.select().from(roles);
  const roleMap = new Map(existingRoles.map((r) => [r.code, r]));

  for (const rDef of [
    { code: 'OWNER', name: 'Owner / Administrator', description: 'Akses penuh ke seluruh fitur, keuangan, pengguna, dan pengaturan usaha.' },
    { code: 'SUPERVISOR', name: 'Supervisor', description: 'Mengawasi transaksi, persetujuan void/refund, manajemen stok, dan laporan keuangan.' },
    { code: 'KASIR', name: 'Kasir', description: 'Melakukan transaksi penjualan, scan barcode, dan mencetak nota pelanggan.' },
  ]) {
    if (!roleMap.has(rDef.code)) {
      const [created] = await db.insert(roles).values({ ...rDef, isSystem: true }).returning();
      roleMap.set(rDef.code, created);
    }
  }

  // 3. Ensure permissions & role_permissions
  const existingPerms = await db.select().from(permissions);
  const permMap = new Map(existingPerms.map((p) => [p.code, p]));
  for (const pDef of DEFAULT_PERMISSIONS) {
    if (!permMap.has(pDef.code)) {
      const [created] = await db.insert(permissions).values(pDef).returning();
      permMap.set(pDef.code, created);
    }
  }

  const existingRolePerms = await db.select().from(rolePermissions);
  if (existingRolePerms.length === 0) {
    for (const [roleCode, allowedCodes] of Object.entries(ROLE_PERMISSION_DEFAULTS)) {
      const role = roleMap.get(roleCode);
      if (!role) continue;
      for (const pDef of DEFAULT_PERMISSIONS) {
        const perm = permMap.get(pDef.code);
        if (!perm) continue;
        await db
          .insert(rolePermissions)
          .values({
            roleId: role.id,
            permissionId: perm.id,
            allowed: allowedCodes.includes(pDef.code),
          })
          .onConflictDoNothing();
      }
    }
  }

  // 4. Ensure businessSettings
  const existingSettings = await db.select().from(businessSettings).limit(1);
  if (existingSettings.length === 0) {
    await db.insert(businessSettings).values({
      branchId: mainBranch.id,
      appName: 'KasirKita POS',
      storeName: 'Toko Nusantara',
      tagline: 'Ritel Modern, Kopi & Elektronik Harian',
      logoUrl: '/src/assets/images/store_logo_mark_1795975726736.jpg',
      primaryColor: '#059669',
      address: 'Jl. Merdeka Raya No. 88, Jakarta Pusat',
      phone: '021-5550188',
      email: 'halo@tokonusantara.id',
      currencyCode: 'IDR',
      locale: 'id-ID',
      taxEnabled: false,
      taxName: 'PPN',
      taxRate: 11,
      allowItemDiscount: true,
      allowCartDiscount: true,
      maxCashierDiscountPct: 15,
      invoicePrefix: 'INV',
      receiptPaperSize: '80mm',
      receiptHeaderNote: 'Barang Terjamin Asli · Harga Sudah Termasuk Kualitas Terbaik',
      receiptFooterText: 'Terima kasih telah berbelanja di Toko Nusantara! Struk ini adalah bukti pembayaran yang sah.',
      showLogoOnReceipt: true,
      dataMode: 'demo',
    });
  }

  // 5. Ensure categories & units
  const existingCats = await db.select().from(categories);
  if (existingCats.length === 0) {
    await db.insert(categories).values([
      { name: 'Minuman & Kopi', type: 'product', color: '#059669', description: 'Kopi, teh artisan, dan minuman siap saji' },
      { name: 'Elektronik & Aksesoris', type: 'product', color: '#2563EB', description: 'Perangkat audio, kabel data, dan gadget' },
      { name: 'Perlengkapan Harian', type: 'product', color: '#0D9488', description: 'Tumbler, peralatan kerja, dan kebutuhan rumah' },
      { name: 'Makanan Ringan', type: 'product', color: '#D97706', description: 'Snack, roti artisan, dan camilan' },
      { name: 'Pembelian Stok Barang', type: 'expense', color: '#0284C7', description: 'Kulakan dan restock barang dagangan' },
      { name: 'Operasional', type: 'expense', color: '#64748B', description: 'Kemasan, kantong belanja, dan alat tulis' },
      { name: 'Listrik & Internet', type: 'expense', color: '#D97706', description: 'Tagihan PLN, Wi-Fi toko, dan pulsa kasir' },
      { name: 'Transportasi', type: 'expense', color: '#EA580C', description: 'Ongkos kirim kurir dan BBM operasional' },
      { name: 'Gaji Karyawan', type: 'expense', color: '#7C3AED', description: 'Upah harian, bulanan, dan bonus kasir' },
      { name: 'Perawatan & Perbaikan', type: 'expense', color: '#DC2626', description: 'Servis AC, printer kasir, dan pemeliharaan toko' },
      { name: 'Pengeluaran Lainnya', type: 'expense', color: '#475569', description: 'Biaya tak terduga lainnya' },
      { name: 'Penjualan Produk', type: 'income', color: '#059669', description: 'Pendapatan otomatis dari transaksi POS' },
      { name: 'Jasa & Layanan', type: 'income', color: '#0284C7', description: 'Jasa bungkus kado, instalasi, atau pengiriman' },
      { name: 'Pendapatan Lainnya', type: 'income', color: '#16A34A', description: 'Pemasukan non-penjualan langsung' },
    ]);
  }

  const existingUnits = await db.select().from(units);
  if (existingUnits.length === 0) {
    await db.insert(units).values([
      { name: 'Pcs', symbol: 'pcs' },
      { name: 'Botol', symbol: 'btl' },
      { name: 'Pouch', symbol: 'pouch' },
      { name: 'Dus', symbol: 'dus' },
      { name: 'Kilogram', symbol: 'kg' },
      { name: 'Paket', symbol: 'pkt' },
    ]);
  }

  // 6. Seed Demo Catalog + Demo Sales/Expenses if products table is empty
  const existingProducts = await db.select().from(products).limit(1);
  if (existingProducts.length === 0) {
    await seedDemoDataInternal(mainBranch.id);
  }
}

export async function seedDemoDataInternal(branchId?: number): Promise<void> {
  const mainBranch = branchId
    ? { id: branchId }
    : (await db.select().from(branches).limit(1))[0];
  if (!mainBranch) return;

  const allCats = await db.select().from(categories);
  const allUnits = await db.select().from(units);
  const catByName = (name: string) => allCats.find((c) => c.name === name)?.id ?? allCats[0]?.id ?? null;
  const unitBySym = (sym: string) => allUnits.find((u) => u.symbol === sym)?.id ?? allUnits[0]?.id ?? null;

  const demoCatalog = [
    {
      name: 'Kopi Arabika Gayo Reserve 250g',
      sku: 'KOP-GAYO-250',
      brand: 'Terra Nova Roasters',
      category: 'Minuman & Kopi',
      unit: 'pouch',
      imageUrl: '/src/assets/images/prod_kopi_arabika_1795975727699.jpg',
      costPrice: 58000,
      sellPrice: 95000,
      minStock: 8,
      barcode: '8991001001018',
      stock: 28,
      description: 'Biji kopi Arabika Gayo panggang medium dengan aroma cokelat dan karamel.',
      variants: [
        { name: 'Biji Utuh (Whole Bean)', sku: 'KOP-GAYO-250-WB', attrs: { Bentuk: 'Biji Utuh', Berat: '250g' }, cost: 58000, sell: 95000, stock: 18, barcode: '8991001001018' },
        { name: 'Giling Halus (Espresso)', sku: 'KOP-GAYO-250-GR', attrs: { Bentuk: 'Giling Halus', Berat: '250g' }, cost: 60000, sell: 98000, stock: 10, barcode: '8991001001025' },
      ],
    },
    {
      name: 'Earbuds Nirkabel ANC Pro',
      sku: 'ELK-EBD-PRO',
      brand: 'SoundCore ID',
      category: 'Elektronik & Aksesoris',
      unit: 'pcs',
      imageUrl: '/src/assets/images/prod_earbuds_pro_1795975727126.jpg',
      costPrice: 215000,
      sellPrice: 349000,
      minStock: 5,
      barcode: '8991002002014',
      stock: 14,
      description: 'TWS Bluetooth 5.3 dengan Active Noise Cancelling dan baterai hingga 28 jam.',
    },
    {
      name: 'Matcha Oat Latte Botol 250ml',
      sku: 'MIN-MTC-250',
      brand: 'Daily Matcha',
      category: 'Minuman & Kopi',
      unit: 'btl',
      imageUrl: '/src/assets/images/prod_teh_matcha_1795975727452.jpg',
      costPrice: 14000,
      sellPrice: 28000,
      minStock: 12,
      barcode: '8991001003012',
      stock: 9, // Low stock!
      description: 'Minuman matcha Uji Jepang dicampur susu oat nabati siap minum.',
    },
    {
      name: 'Kabel Data USB-C Braided 60W 1.5m',
      sku: 'ELK-USBC-60W',
      brand: 'Anker Nusantara',
      category: 'Elektronik & Aksesoris',
      unit: 'pcs',
      imageUrl: '/src/assets/images/prod_kabel_usbc_1795975728217.jpg',
      costPrice: 48000,
      sellPrice: 89000,
      minStock: 10,
      barcode: '8991002004018',
      stock: 42,
      description: 'Kabel pengisian cepat PD 60W bahan nilon kepang tahan tekukan.',
    },
    {
      name: 'Tumbler Vakum Stainless 600ml',
      sku: 'PRL-TMB-600',
      brand: 'Nordic Hydrate',
      category: 'Perlengkapan Harian',
      unit: 'pcs',
      imageUrl: '/src/assets/images/prod_tumbler_inox_1795975728719.jpg',
      costPrice: 82000,
      sellPrice: 145000,
      minStock: 6,
      barcode: '8991003005014',
      stock: 4, // Low stock!
      description: 'Botol minum insulasi ganda tahan dingin 24 jam dan panas 12 jam.',
      variants: [
        { name: 'Slate Forest 600ml', sku: 'PRL-TMB-600-SF', attrs: { Warna: 'Slate Forest', Kapasitas: '600ml' }, cost: 82000, sell: 145000, stock: 3, barcode: '8991003005014' },
        { name: 'Hitam Matte 600ml', sku: 'PRL-TMB-600-BK', attrs: { Warna: 'Hitam Matte', Kapasitas: '600ml' }, cost: 82000, sell: 145000, stock: 1, barcode: '8991003005021' },
      ],
    },
    {
      name: 'Teh Hitam Melati Nusantara Box',
      sku: 'MIN-TEH-MLT',
      brand: 'Sari Pertiwi',
      category: 'Minuman & Kopi',
      unit: 'dus',
      imageUrl: '',
      costPrice: 18500,
      sellPrice: 32000,
      minStock: 10,
      barcode: '8991001006013',
      stock: 35,
      description: 'Teh celup aromatik melati asli Pekalongan isi 25 kantong.',
    },
    {
      name: 'Adapter Charger GaN Dual Port 45W',
      sku: 'ELK-GAN-45W',
      brand: 'VoltEdge',
      category: 'Elektronik & Aksesoris',
      unit: 'pcs',
      imageUrl: '',
      costPrice: 135000,
      sellPrice: 229000,
      minStock: 5,
      barcode: '8991002007019',
      stock: 19,
      description: 'Kepala charger ringkas teknologi GaN dengan 2 port USB-C Power Delivery.',
    },
    {
      name: 'Kripik Tempe Sagu Renyah 150g',
      sku: 'MKN-TMP-150',
      brand: 'Dapur Lestari',
      category: 'Makanan Ringan',
      unit: 'pouch',
      imageUrl: '',
      costPrice: 11000,
      sellPrice: 22000,
      minStock: 15,
      barcode: '8991004008013',
      stock: 54,
      description: 'Camilan gurih daun jeruk tanpa bahan pengawet kemasan zip-lock.',
    },
    {
      name: 'Buku Catatan Hardcover Dotted A5',
      sku: 'PRL-NTB-A5',
      brand: 'Kertas Karya',
      category: 'Perlengkapan Harian',
      unit: 'pcs',
      imageUrl: '',
      costPrice: 29000,
      sellPrice: 55000,
      minStock: 8,
      barcode: '8991003009012',
      stock: 26,
      description: 'Buku catatan 192 halaman kertas 100gsm ramah tinta pena.',
    },
    {
      name: 'Granola Madu & Kacang Mete 300g',
      sku: 'MKN-GRN-300',
      brand: 'Lumbung Sehat',
      category: 'Makanan Ringan',
      unit: 'pouch',
      imageUrl: '',
      costPrice: 36000,
      sellPrice: 64000,
      minStock: 8,
      barcode: '8991004010016',
      stock: 22,
      description: 'Sereal panggang gandum utuh dengan madu hutan dan mete Sulawesi.',
    },
  ];

  const createdProductRefs: Array<{
    productId: number;
    variantId: number | null;
    name: string;
    variantName: string;
    sku: string;
    costPrice: number;
    sellPrice: number;
  }> = [];

  for (const item of demoCatalog) {
    const [prod] = await db
      .insert(products)
      .values({
        branchId: mainBranch.id,
        categoryId: catByName(item.category),
        unitId: unitBySym(item.unit),
        name: item.name,
        sku: item.sku,
        brand: item.brand,
        description: item.description,
        imageUrl: item.imageUrl,
        costPrice: item.costPrice,
        sellPrice: item.sellPrice,
        minStock: item.minStock,
        hasVariants: Boolean(item.variants && item.variants.length > 0),
        isActive: true,
        isArchived: false,
        isDemo: true,
      })
      .onConflictDoNothing()
      .returning();

    if (!prod) continue;

    if (item.variants && item.variants.length > 0) {
      for (const v of item.variants) {
        const [variant] = await db
          .insert(productVariants)
          .values({
            productId: prod.id,
            name: v.name,
            attributesJson: v.attrs,
            sku: v.sku,
            costPrice: v.cost,
            sellPrice: v.sell,
            isActive: true,
          })
          .returning();

        await db
          .insert(productBarcodes)
          .values({
            productId: prod.id,
            variantId: variant.id,
            barcode: v.barcode,
            format: 'EAN13',
            isPrimary: true,
          })
          .onConflictDoNothing();

        await db.insert(inventory).values({
          branchId: mainBranch.id,
          productId: prod.id,
          variantId: variant.id,
          quantity: v.stock,
        });

        createdProductRefs.push({
          productId: prod.id,
          variantId: variant.id,
          name: prod.name,
          variantName: variant.name,
          sku: variant.sku,
          costPrice: variant.costPrice,
          sellPrice: variant.sellPrice,
        });
      }
    } else {
      await db
        .insert(productBarcodes)
        .values({
          productId: prod.id,
          variantId: null,
          barcode: item.barcode,
          format: 'EAN13',
          isPrimary: true,
        })
        .onConflictDoNothing();

      await db.insert(inventory).values({
        branchId: mainBranch.id,
        productId: prod.id,
        variantId: null,
        quantity: item.stock,
      });

      createdProductRefs.push({
        productId: prod.id,
        variantId: null,
        name: prod.name,
        variantName: '',
        sku: prod.sku,
        costPrice: prod.costPrice,
        sellPrice: prod.sellPrice,
      });
    }
  }

  if (createdProductRefs.length === 0) return;

  // Seed historical demo transactions (today + past 5 days) so Dashboard & Finance charts are rich immediately
  const now = new Date();
  const sampleSalesDefs = [
    { daysAgo: 0, hour: 9, min: 15, customer: 'Bapak Hendra', method: 'QRIS', items: [{ idx: 0, qty: 2 }, { idx: 3, qty: 3 }] },
    { daysAgo: 0, hour: 10, min: 42, customer: 'Ibu Sari Dewi', method: 'TUNAI', items: [{ idx: 2, qty: 1 }, { idx: 5, qty: 2 }] },
    { daysAgo: 1, hour: 14, min: 20, customer: 'Raka Pratama', method: 'TRANSFER', items: [{ idx: 4, qty: 2 }, { idx: 8, qty: 1 }] },
    { daysAgo: 2, hour: 16, min: 5, customer: 'Pelanggan Umum', method: 'QRIS', items: [{ idx: 1, qty: 1 }, { idx: 9, qty: 4 }] },
    { daysAgo: 3, hour: 11, min: 30, customer: 'Kafe Melati', method: 'KARTU', items: [{ idx: 0, qty: 3 }, { idx: 3, qty: 4 }, { idx: 7, qty: 2 }] },
    { daysAgo: 5, hour: 15, min: 10, customer: 'Studio Kreatif', method: 'TRANSFER', items: [{ idx: 6, qty: 2 }, { idx: 10, qty: 2 }] },
  ];

  for (let i = 0; i < sampleSalesDefs.length; i++) {
    const def = sampleSalesDefs[i];
    const soldAt = new Date(now);
    soldAt.setDate(soldAt.getDate() - def.daysAgo);
    soldAt.setHours(def.hour, def.min, 0, 0);

    const invNum = `INV-DEMO-${String(i + 1).padStart(4, '0')}`;
    let subtotal = 0;
    let cogsTotal = 0;
    const lines = def.items
      .filter((it) => createdProductRefs[it.idx])
      .map((it) => {
        const ref = createdProductRefs[it.idx];
        const lineTotal = ref.sellPrice * it.qty;
        subtotal += lineTotal;
        cogsTotal += ref.costPrice * it.qty;
        return { ...ref, qty: it.qty, lineTotal };
      });

    if (lines.length === 0) continue;

    const taxAmount = 0;
    const grandTotal = subtotal + taxAmount;
    const grossProfit = subtotal - cogsTotal;

    const [sale] = await db
      .insert(sales)
      .values({
        clientMutationId: `demo-seed-sale-${i + 1}`,
        branchId: mainBranch.id,
        cashierName: 'Kasir Demo',
        invoiceNumber: invNum,
        customerName: def.customer,
        subtotal,
        itemDiscountTotal: 0,
        cartDiscountType: 'fixed',
        cartDiscountValue: 0,
        cartDiscountAmount: 0,
        additionalFee: 0,
        taxAmount,
        grandTotal,
        cogsTotal,
        grossProfit,
        paidAmount: grandTotal,
        changeAmount: 0,
        status: 'COMPLETED',
        paymentSummary: def.method,
        isDemo: true,
        soldAt,
        createdAt: soldAt,
      })
      .onConflictDoNothing()
      .returning();

    if (!sale) continue;

    for (const line of lines) {
      await db.insert(saleItems).values({
        saleId: sale.id,
        productId: line.productId,
        variantId: line.variantId,
        productName: line.name,
        variantName: line.variantName,
        sku: line.sku,
        qty: line.qty,
        unitCost: line.costPrice,
        unitPrice: line.sellPrice,
        discountAmount: 0,
        lineTotal: line.lineTotal,
        refundedQty: 0,
      });
    }

    await db.insert(payments).values({
      saleId: sale.id,
      method: def.method,
      amount: grandTotal,
      referenceCode: def.method === 'TUNAI' ? '' : `REF-${1001 + i}`,
      paidAt: soldAt,
    });

    await db.insert(invoices).values({
      saleId: sale.id,
      invoiceNumber: invNum,
      paperSize: '80mm',
      reprintCount: 0,
      issuedAt: soldAt,
      snapshotJson: { invoiceNumber: invNum, grandTotal },
    });

    const dateStr = `${soldAt.getFullYear()}-${String(soldAt.getMonth() + 1).padStart(2, '0')}-${String(soldAt.getDate()).padStart(2, '0')}`;
    await db.insert(incomeRecords).values({
      branchId: mainBranch.id,
      categoryId: catByName('Penjualan Produk'),
      saleId: sale.id,
      transactionRef: invNum,
      incomeDate: dateStr,
      sourceType: 'SALE',
      description: `Penjualan ${invNum} (${def.customer})`,
      amount: grandTotal,
      paymentMethod: def.method,
      isDemo: true,
      createdAt: soldAt,
    });
  }

  // Seed demo expenses & manual income
  const fmtDate = (daysAgo: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() - daysAgo);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  await db.insert(expenses).values([
    {
      branchId: mainBranch.id,
      categoryId: catByName('Listrik & Internet'),
      expenseDate: fmtDate(0),
      title: 'Pembayaran Internet Fiber Toko',
      description: 'Paket bisnis 100Mbps bulan berjalan',
      amount: 385000,
      paymentMethod: 'TRANSFER',
      isCogsRestock: false,
      isDemo: true,
    },
    {
      branchId: mainBranch.id,
      categoryId: catByName('Operasional'),
      expenseDate: fmtDate(0),
      title: 'Kertas Struk Thermal 80mm (10 Roll)',
      description: 'Kebutuhan cetak nota kasir',
      amount: 95000,
      paymentMethod: 'TUNAI',
      isCogsRestock: false,
      isDemo: true,
    },
    {
      branchId: mainBranch.id,
      categoryId: catByName('Pembelian Stok Barang'),
      expenseDate: fmtDate(2),
      title: 'Restock Biji Kopi & Matcha',
      description: 'Pembelian persediaan ke supplier roastery',
      amount: 1250000,
      paymentMethod: 'TRANSFER',
      isCogsRestock: true,
      isDemo: true,
    },
    {
      branchId: mainBranch.id,
      categoryId: catByName('Transportasi'),
      expenseDate: fmtDate(4),
      title: 'Ongkos Kirim Ekspedisi Barang',
      description: 'Pengiriman stok aksesoris dari gudang pusat',
      amount: 145000,
      paymentMethod: 'QRIS',
      isCogsRestock: false,
      isDemo: true,
    },
  ]);

  await db.insert(incomeRecords).values([
    {
      branchId: mainBranch.id,
      categoryId: catByName('Jasa & Layanan'),
      transactionRef: 'INC-DEMO-001',
      incomeDate: fmtDate(1),
      sourceType: 'OTHER',
      description: 'Jasa bungkus hampers & pengiriman khusus',
      amount: 175000,
      paymentMethod: 'QRIS',
      isDemo: true,
    },
  ]);

  await db.insert(stockMovements).values({
    branchId: mainBranch.id,
    productId: createdProductRefs[0].productId,
    variantId: createdProductRefs[0].variantId,
    type: 'IN',
    quantityDelta: 18,
    previousQty: 0,
    newQty: 18,
    referenceType: 'SEED_DEMO',
    referenceId: 'DEMO-INIT',
    note: 'Stok awal katalog demo',
    isDemo: true,
  });

  await db.insert(auditLogs).values({
    userName: 'Sistem',
    userRole: 'SYSTEM',
    action: 'BOOTSTRAP_DEMO',
    entityType: 'SYSTEM',
    entityId: String(mainBranch.id),
    summary: 'Inisialisasi data demo katalog, transaksi, dan keuangan awal',
  });
}

export async function clearDemoData(): Promise<void> {
  await db.delete(sales).where(eq(sales.isDemo, true));
  await db.delete(expenses).where(eq(expenses.isDemo, true));
  await db.delete(incomeRecords).where(eq(incomeRecords.isDemo, true));
  await db.delete(stockMovements).where(eq(stockMovements.isDemo, true));
  await db.delete(products).where(eq(products.isDemo, true));
  await db
    .update(businessSettings)
    .set({ dataMode: 'production', updatedAt: new Date() });
}
