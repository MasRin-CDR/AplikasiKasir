import { relations } from 'drizzle-orm';
import {
  bigint,
  boolean,
  doublePrecision,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// 1. Businesses. Branches and Edge Nodes always belong to exactly one business.
export const businesses = pgTable('businesses', {
  id: serial('id').primaryKey(),
  publicId: uuid('public_id').notNull().defaultRandom().unique(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 2. Branches (Multi-branch / warehouse readiness)
export const branches = pgTable('branches', {
  id: serial('id').primaryKey(),
  publicId: uuid('public_id').notNull().defaultRandom(),
  businessId: integer('business_id')
    .references(() => businesses.id)
    .notNull()
    .default(1),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  address: text('address').notNull().default(''),
  phone: text('phone').notNull().default(''),
  isMain: boolean('is_main').notNull().default(true),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [uniqueIndex('branches_public_id_unique_idx').on(t.publicId)]);

// 2. Roles
export const roles = pgTable('roles', {
  id: serial('id').primaryKey(),
  code: text('code').notNull().unique(), // 'OWNER' | 'SUPERVISOR' | 'KASIR'
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  isSystem: boolean('is_system').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 3. Permissions
export const permissions = pgTable('permissions', {
  id: serial('id').primaryKey(),
  code: text('code').notNull().unique(),
  module: text('module').notNull(),
  label: text('label').notNull(),
  description: text('description').notNull().default(''),
});

// 4. Role Permissions (Configurable RBAC matrix)
export const rolePermissions = pgTable(
  'role_permissions',
  {
    id: serial('id').primaryKey(),
    roleId: integer('role_id')
      .references(() => roles.id, { onDelete: 'cascade' })
      .notNull(),
    permissionId: integer('permission_id')
      .references(() => permissions.id, { onDelete: 'cascade' })
      .notNull(),
    allowed: boolean('allowed').notNull().default(false),
  },
  (t) => [uniqueIndex('role_perm_unique_idx').on(t.roleId, t.permissionId)]
);

// 5. Users (Supports Firebase Auth UID + Salted Scrypt Password Auth)
export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').unique(),
  roleId: integer('role_id')
    .references(() => roles.id)
    .notNull(),
  branchId: integer('branch_id')
    .references(() => branches.id)
    .notNull(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  username: text('username').unique(),
  passwordHash: text('password_hash'),
  isActive: boolean('is_active').notNull().default(true),
  lastLoginAt: timestamp('last_login_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 6. Business Settings
export const businessSettings = pgTable('business_settings', {
  id: serial('id').primaryKey(),
  branchId: integer('branch_id')
    .references(() => branches.id)
    .notNull(),
  appName: text('app_name').notNull().default('KasirKita POS'),
  storeName: text('store_name').notNull().default('Toko Nusantara'),
  tagline: text('tagline').notNull().default('Ritel Modern & Kebutuhan Harian'),
  logoUrl: text('logo_url').notNull().default('/src/assets/images/store_logo_mark_1795975726736.jpg'),
  primaryColor: text('primary_color').notNull().default('#059669'),
  address: text('address').notNull().default('Jl. Merdeka Raya No. 88, Jakarta Pusat'),
  phone: text('phone').notNull().default('021-5550188'),
  email: text('email').notNull().default('halo@tokonusantara.id'),
  currencyCode: text('currency_code').notNull().default('IDR'),
  locale: text('locale').notNull().default('id-ID'),
  taxEnabled: boolean('tax_enabled').notNull().default(false),
  taxName: text('tax_name').notNull().default('PPN'),
  taxRate: doublePrecision('tax_rate').notNull().default(11),
  allowItemDiscount: boolean('allow_item_discount').notNull().default(true),
  allowCartDiscount: boolean('allow_cart_discount').notNull().default(true),
  maxCashierDiscountPct: doublePrecision('max_cashier_discount_pct').notNull().default(15),
  invoicePrefix: text('invoice_prefix').notNull().default('INV'),
  receiptPaperSize: text('receipt_paper_size').notNull().default('80mm'), // '58mm' | '80mm' | 'a4'
  receiptHeaderNote: text('receipt_header_note').notNull().default(''),
  receiptFooterText: text('receipt_footer_text').notNull().default('Terima kasih telah berbelanja. Barang yang sudah dibeli dapat ditukar maksimal 3 hari dengan struk asli.'),
  showLogoOnReceipt: boolean('show_logo_on_receipt').notNull().default(true),
  dataMode: text('data_mode').notNull().default('demo'), // 'demo' | 'production'
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 7. Categories (Product, Expense, Income)
export const categories = pgTable('categories', {
  id: serial('id').primaryKey(),
  parentId: integer('parent_id'),
  name: text('name').notNull(),
  type: text('type').notNull().default('product'), // 'product' | 'expense' | 'income'
  color: text('color').notNull().default('#059669'),
  description: text('description').notNull().default(''),
  sortOrder: integer('sort_order').notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 8. Units
export const units = pgTable('units', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  symbol: text('symbol').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 9. Products
export const products = pgTable('products', {
  id: serial('id').primaryKey(),
  branchId: integer('branch_id')
    .references(() => branches.id)
    .notNull(),
  categoryId: integer('category_id').references(() => categories.id),
  subcategoryId: integer('subcategory_id').references(() => categories.id),
  unitId: integer('unit_id').references(() => units.id),
  name: text('name').notNull(),
  sku: text('sku').notNull().unique(),
  brand: text('brand').notNull().default('Umum'),
  description: text('description').notNull().default(''),
  imageUrl: text('image_url').notNull().default(''),
  costPrice: bigint('cost_price', { mode: 'number' }).notNull().default(0),
  hpp: bigint('hpp', { mode: 'number' }).notNull().default(0),
  sellPrice: bigint('sell_price', { mode: 'number' }).notNull().default(0),
  taxEnabled: boolean('tax_enabled').notNull().default(false),
  taxRate: doublePrecision('tax_rate').notNull().default(0),
  discountEnabled: boolean('discount_enabled').notNull().default(false),
  discountType: text('discount_type').notNull().default('fixed'),
  discountValue: doublePrecision('discount_value').notNull().default(0),
  weight: doublePrecision('weight').notNull().default(0),
  dimensionsJson: jsonb('dimensions_json').$type<Record<string, number>>().notNull().default({}),
  qrCode: text('qr_code').notNull().default(''),
  attributesJson: jsonb('attributes_json').$type<Record<string, unknown>>().notNull().default({}),
  wholesaleJson: jsonb('wholesale_json').$type<Array<{minQty:number;price:number}>>().notNull().default([]),
  catalogScope: text('catalog_scope').notNull().default('BRANCH'), // BRANCH | ALL_BRANCHES
  minStock: integer('min_stock').notNull().default(5),
  hasVariants: boolean('has_variants').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  isArchived: boolean('is_archived').notNull().default(false),
  isDemo: boolean('is_demo').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 10. Product Variants
export const productVariants = pgTable('product_variants', {
  id: serial('id').primaryKey(),
  productId: integer('product_id')
    .references(() => products.id, { onDelete: 'cascade' })
    .notNull(),
  name: text('name').notNull(),
  attributesJson: jsonb('attributes_json').$type<Record<string, string>>().notNull().default({}),
  sku: text('sku').notNull().unique(),
  costPrice: bigint('cost_price', { mode: 'number' }).notNull().default(0),
  sellPrice: bigint('sell_price', { mode: 'number' }).notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 11. Product Barcodes
export const productBarcodes = pgTable('product_barcodes', {
  id: serial('id').primaryKey(),
  productId: integer('product_id')
    .references(() => products.id, { onDelete: 'cascade' })
    .notNull(),
  variantId: integer('variant_id').references(() => productVariants.id, { onDelete: 'cascade' }),
  barcode: text('barcode').notNull().unique(),
  format: text('format').notNull().default('EAN13'),
  isPrimary: boolean('is_primary').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const productImages = pgTable('product_images', {
  id: uuid('id').primaryKey().defaultRandom(),
  productId: integer('product_id')
    .references(() => products.id, { onDelete: 'cascade' })
    .notNull(),
  variantId: integer('variant_id').references(() => productVariants.id, { onDelete: 'cascade' }),
  storageKey: text('storage_key').notNull(),
  imageUrl: text('image_url').notNull(),
  isPrimary: boolean('is_primary').notNull().default(false),
  sortOrder: integer('sort_order').notNull().default(0),
  mimeType: text('mime_type').notNull().default('image/jpeg'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [uniqueIndex('product_image_sort_unique_idx').on(t.productId, t.variantId, t.sortOrder)]);

export const branchProductPricing = pgTable('branch_product_pricing', {
  id: serial('id').primaryKey(),
  branchId: integer('branch_id').references(() => branches.id, { onDelete: 'cascade' }).notNull(),
  productId: integer('product_id').references(() => products.id, { onDelete: 'cascade' }).notNull(),
  variantId: integer('variant_id').references(() => productVariants.id, { onDelete: 'cascade' }),
  costPrice: bigint('cost_price', { mode: 'number' }).notNull(),
  sellPrice: bigint('sell_price', { mode: 'number' }).notNull(),
  isActive: boolean('is_active').notNull().default(true),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => [uniqueIndex('branch_product_price_unique_idx').on(t.branchId, t.productId, t.variantId)]);

export const productAttributeDefinitions = pgTable('product_attribute_definitions', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  code: text('code').notNull().unique(),
  inputType: text('input_type').notNull().default('text'),
  optionsJson: jsonb('options_json').$type<string[]>().notNull().default([]),
  isActive: boolean('is_active').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 12. Inventory
export const inventory = pgTable('inventory', {
  id: serial('id').primaryKey(),
  branchId: integer('branch_id')
    .references(() => branches.id)
    .notNull(),
  productId: integer('product_id')
    .references(() => products.id, { onDelete: 'cascade' })
    .notNull(),
  variantId: integer('variant_id').references(() => productVariants.id, { onDelete: 'cascade' }),
  quantity: integer('quantity').notNull().default(0),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 13. Stock Movements
export const stockMovements = pgTable('stock_movements', {
  id: serial('id').primaryKey(),
  branchId: integer('branch_id')
    .references(() => branches.id)
    .notNull(),
  productId: integer('product_id')
    .references(() => products.id, { onDelete: 'cascade' })
    .notNull(),
  variantId: integer('variant_id').references(() => productVariants.id, { onDelete: 'cascade' }),
  userId: integer('user_id').references(() => users.id),
  type: text('type').notNull(), // 'IN' | 'OUT' | 'ADJUSTMENT' | 'SALE' | 'REFUND' | 'VOID'
  quantityDelta: integer('quantity_delta').notNull(),
  previousQty: integer('previous_qty').notNull(),
  newQty: integer('new_qty').notNull(),
  referenceType: text('reference_type').notNull().default('MANUAL'),
  referenceId: text('reference_id').notNull().default(''),
  note: text('note').notNull().default(''),
  isDemo: boolean('is_demo').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 14. Sales
export const sales = pgTable('sales', {
  id: serial('id').primaryKey(),
  clientMutationId: text('client_mutation_id').unique(),
  branchId: integer('branch_id')
    .references(() => branches.id)
    .notNull(),
  cashierId: integer('cashier_id').references(() => users.id),
  cashierName: text('cashier_name').notNull().default('Kasir'),
  deviceId: uuid('device_id'),
  deviceName: text('device_name').notNull().default('Perangkat tidak diketahui'),
  edgeNodeId: text('edge_node_id'),
  invoiceNumber: text('invoice_number').notNull().unique(),
  customerName: text('customer_name').notNull().default('Pelanggan Umum'),
  subtotal: bigint('subtotal', { mode: 'number' }).notNull().default(0),
  itemDiscountTotal: bigint('item_discount_total', { mode: 'number' }).notNull().default(0),
  cartDiscountType: text('cart_discount_type').notNull().default('fixed'), // 'fixed' | 'percent'
  cartDiscountValue: doublePrecision('cart_discount_value').notNull().default(0),
  cartDiscountAmount: bigint('cart_discount_amount', { mode: 'number' }).notNull().default(0),
  additionalFee: bigint('additional_fee', { mode: 'number' }).notNull().default(0),
  taxAmount: bigint('tax_amount', { mode: 'number' }).notNull().default(0),
  grandTotal: bigint('grand_total', { mode: 'number' }).notNull().default(0),
  cogsTotal: bigint('cogs_total', { mode: 'number' }).notNull().default(0),
  grossProfit: bigint('gross_profit', { mode: 'number' }).notNull().default(0),
  paidAmount: bigint('paid_amount', { mode: 'number' }).notNull().default(0),
  changeAmount: bigint('change_amount', { mode: 'number' }).notNull().default(0),
  status: text('status').notNull().default('COMPLETED'), // 'COMPLETED' | 'VOIDED' | 'REFUNDED' | 'PARTIAL_REFUND'
  paymentSummary: text('payment_summary').notNull().default('Tunai'),
  notes: text('notes').notNull().default(''),
  voidReason: text('void_reason'),
  voidedByName: text('voided_by_name'),
  voidedAt: timestamp('voided_at'),
  isDemo: boolean('is_demo').notNull().default(false),
  soldAt: timestamp('sold_at').defaultNow().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 15. Sale Items
export const saleItems = pgTable('sale_items', {
  id: serial('id').primaryKey(),
  saleId: integer('sale_id')
    .references(() => sales.id, { onDelete: 'cascade' })
    .notNull(),
  productId: integer('product_id').references(() => products.id),
  variantId: integer('variant_id').references(() => productVariants.id),
  productName: text('product_name').notNull(),
  variantName: text('variant_name').notNull().default(''),
  sku: text('sku').notNull(),
  qty: integer('qty').notNull(),
  unitCost: bigint('unit_cost', { mode: 'number' }).notNull().default(0),
  unitPrice: bigint('unit_price', { mode: 'number' }).notNull().default(0),
  discountAmount: bigint('discount_amount', { mode: 'number' }).notNull().default(0),
  lineTotal: bigint('line_total', { mode: 'number' }).notNull().default(0),
  refundedQty: integer('refunded_qty').notNull().default(0),
});

// 16. Payments (Supports Single & Split Payments)
export const payments = pgTable('payments', {
  id: serial('id').primaryKey(),
  saleId: integer('sale_id')
    .references(() => sales.id, { onDelete: 'cascade' })
    .notNull(),
  method: text('method').notNull(), // 'TUNAI' | 'TRANSFER' | 'QRIS' | 'KARTU' | 'LAINNYA'
  amount: bigint('amount', { mode: 'number' }).notNull().default(0),
  referenceCode: text('reference_code').notNull().default(''),
  paidAt: timestamp('paid_at').defaultNow().notNull(),
});

// 17. Invoices
export const invoices = pgTable('invoices', {
  id: serial('id').primaryKey(),
  saleId: integer('sale_id')
    .references(() => sales.id, { onDelete: 'cascade' })
    .notNull()
    .unique(),
  invoiceNumber: text('invoice_number').notNull().unique(),
  paperSize: text('paper_size').notNull().default('80mm'),
  reprintCount: integer('reprint_count').notNull().default(0),
  issuedAt: timestamp('issued_at').defaultNow().notNull(),
  lastPrintedAt: timestamp('last_printed_at'),
  snapshotJson: jsonb('snapshot_json').$type<Record<string, unknown>>().notNull().default({}),
});

// 18. Expenses
export const expenses = pgTable('expenses', {
  id: serial('id').primaryKey(),
  branchId: integer('branch_id')
    .references(() => branches.id)
    .notNull(),
  categoryId: integer('category_id').references(() => categories.id),
  userId: integer('user_id').references(() => users.id),
  expenseDate: text('expense_date').notNull(), // YYYY-MM-DD
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  amount: bigint('amount', { mode: 'number' }).notNull().default(0),
  paymentMethod: text('payment_method').notNull().default('TUNAI'),
  isCogsRestock: boolean('is_cogs_restock').notNull().default(false),
  attachmentName: text('attachment_name').notNull().default(''),
  attachmentDataUrl: text('attachment_data_url').notNull().default(''),
  isDemo: boolean('is_demo').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 19. Income Records
export const incomeRecords = pgTable('income_records', {
  id: serial('id').primaryKey(),
  branchId: integer('branch_id')
    .references(() => branches.id)
    .notNull(),
  categoryId: integer('category_id').references(() => categories.id),
  userId: integer('user_id').references(() => users.id),
  saleId: integer('sale_id').references(() => sales.id, { onDelete: 'set null' }),
  transactionRef: text('transaction_ref').notNull(),
  incomeDate: text('income_date').notNull(), // YYYY-MM-DD
  sourceType: text('source_type').notNull().default('MANUAL'), // 'SALE' | 'OTHER' | 'MANUAL'
  description: text('description').notNull().default(''),
  amount: bigint('amount', { mode: 'number' }).notNull().default(0),
  paymentMethod: text('payment_method').notNull().default('TUNAI'),
  isDemo: boolean('is_demo').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const purchases = pgTable('purchases', {
  id: serial('id').primaryKey(),
  eventId: text('event_id').notNull().unique(),
  businessId: integer('business_id').references(() => businesses.id).notNull(),
  branchId: integer('branch_id').references(() => branches.id).notNull(),
  payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const cashRegisterEvents = pgTable('cash_register_events', {
  id: serial('id').primaryKey(),
  eventId: text('event_id').notNull().unique(),
  businessId: integer('business_id').references(() => businesses.id).notNull(),
  branchId: integer('branch_id').references(() => branches.id).notNull(),
  eventType: text('event_type').notNull(),
  payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 20. Audit Logs
export const auditLogs = pgTable('audit_logs', {
  id: serial('id').primaryKey(),
  branchId: integer('branch_id').references(() => branches.id, { onDelete: 'set null' }),
  userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
  userName: text('user_name').notNull().default('Sistem'),
  userRole: text('user_role').notNull().default('SYSTEM'),
  action: text('action').notNull(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull().default(''),
  summary: text('summary').notNull(),
  beforeJson: jsonb('before_json').$type<Record<string, unknown> | null>(),
  afterJson: jsonb('after_json').$type<Record<string, unknown> | null>(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 21. Persistent Sessions (HttpOnly cookie token hashes)
export const sessions = pgTable('sessions', {
  id: serial('id').primaryKey(),
  tokenHash: text('token_hash').notNull().unique(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  branchId: integer('branch_id')
    .references(() => branches.id)
    .notNull(),
  userAgent: text('user_agent').notNull().default(''),
  expiresAt: timestamp('expires_at').notNull(),
  revokedAt: timestamp('revoked_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const authMagicLinks = pgTable('auth_magic_links', {
  id: serial('id').primaryKey(),
  email: text('email').notNull(),
  name: text('name').notNull().default(''),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at').notNull(),
  usedAt: timestamp('used_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 21b. Hybrid Edge-Cloud synchronization
export const syncOutbox = pgTable('sync_outbox', {
  id: serial('id').primaryKey(),
  businessId: integer('business_id').references(() => businesses.id).notNull().default(1),
  branchId: integer('branch_id').references(() => branches.id).notNull(),
  originNodeId: text('origin_node_id'),
  sequence: bigint('sequence', { mode: 'number' }),
  mutationId: text('mutation_id').notNull().unique(),
  entityType: text('entity_type').notNull(),
  eventVersion: integer('event_version').notNull().default(1),
  payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull(),
  status: text('status').notNull().default('PENDING'),
  attemptCount: integer('attempt_count').notNull().default(0),
  lastError: text('last_error').notNull().default(''),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  sentAt: timestamp('sent_at'),
  acknowledgedAt: timestamp('acknowledged_at'),
}, (t) => [uniqueIndex('sync_outbox_node_sequence_unique_idx').on(t.originNodeId, t.sequence)]);

export const syncInbox = pgTable('sync_inbox', {
  id: serial('id').primaryKey(),
  businessId: integer('business_id').references(() => businesses.id).notNull().default(1),
  branchId: integer('branch_id').references(() => branches.id).notNull(),
  originNodeId: text('origin_node_id'),
  sequence: bigint('sequence', { mode: 'number' }),
  mutationId: text('mutation_id').notNull().unique(),
  entityType: text('entity_type').notNull(),
  eventVersion: integer('event_version').notNull().default(1),
  payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull(),
  status: text('status').notNull().default('PENDING'),
  attemptCount: integer('attempt_count').notNull().default(0),
  processingStartedAt: timestamp('processing_started_at'),
  processedAt: timestamp('processed_at'),
  nextAttemptAt: timestamp('next_attempt_at'),
  lastError: text('last_error').notNull().default(''),
  deadLetteredAt: timestamp('dead_lettered_at'),
  receivedAt: timestamp('received_at').defaultNow().notNull(),
}, (t) => [uniqueIndex('sync_inbox_node_sequence_unique_idx').on(t.originNodeId, t.sequence)]);

export const syncEventApplications = pgTable('sync_event_applications', {
  eventId: text('event_id').primaryKey(),
  businessId: integer('business_id').references(() => businesses.id).notNull(),
  branchId: integer('branch_id').references(() => branches.id).notNull(),
  appliedAt: timestamp('applied_at').defaultNow().notNull(),
});

// A local Edge server is a durable branch-bound machine identity. Its secret
// is stored as an HMAC (never plaintext) and can be revoked independently.
export const edgeNodes = pgTable('edge_nodes', {
  id: serial('id').primaryKey(),
  nodeId: text('node_id').notNull().unique(),
  businessId: integer('business_id').references(() => businesses.id).notNull().default(1),
  branchId: integer('branch_id').references(() => branches.id).notNull(),
  name: text('name').notNull(),
  secretHash: text('secret_hash').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  lastReceivedSequence: bigint('last_received_sequence', { mode: 'number' }).notNull().default(0),
  lastAppliedSequence: bigint('last_applied_sequence', { mode: 'number' }).notNull().default(0),
  lastSeenAt: timestamp('last_seen_at'),
  revokedAt: timestamp('revoked_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Cloud-authoritative master changes. `sequence` is the resumable cursor for
// an Edge node; branchId null means the event is visible to every branch in a
// business (for example categories and units).
export const cloudMasterOutbox = pgTable('cloud_master_outbox', {
  sequence: bigint('sequence', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  eventId: uuid('event_id').notNull().defaultRandom().unique(),
  businessId: integer('business_id').references(() => businesses.id).notNull(),
  branchId: integer('branch_id').references(() => branches.id),
  stream: text('stream').notNull().default('master'),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  eventVersion: integer('event_version').notNull().default(1),
  payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const syncCursors = pgTable('sync_cursors', {
  id: serial('id').primaryKey(),
  nodeId: text('node_id').notNull(),
  businessId: integer('business_id').references(() => businesses.id).notNull(),
  branchId: integer('branch_id').references(() => branches.id).notNull(),
  stream: text('stream').notNull(),
  lastPulledSequence: bigint('last_pulled_sequence', { mode: 'number' }).notNull().default(0),
  lastAppliedSequence: bigint('last_applied_sequence', { mode: 'number' }).notNull().default(0),
  initialSyncState: text('initial_sync_state').notNull().default('PENDING'),
  snapshotSequence: bigint('snapshot_sequence', { mode: 'number' }),
  lastSuccessfulAt: timestamp('last_successful_at'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => [uniqueIndex('sync_cursor_node_stream_unique_idx').on(t.nodeId, t.stream)]);

export const edgeAppliedEvents = pgTable('edge_applied_events', {
  id: serial('id').primaryKey(),
  eventId: uuid('event_id').notNull().unique(),
  stream: text('stream').notNull(),
  sequence: bigint('sequence', { mode: 'number' }).notNull(),
  appliedAt: timestamp('applied_at').defaultNow().notNull(),
});

export const syncConflicts = pgTable('sync_conflicts', {
  id: serial('id').primaryKey(),
  businessId: integer('business_id').references(() => businesses.id).notNull(),
  branchId: integer('branch_id').references(() => branches.id),
  nodeId: text('node_id'),
  eventId: text('event_id').notNull(),
  direction: text('direction').notNull(),
  reason: text('reason').notNull(),
  payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull().default({}),
  status: text('status').notNull().default('OPEN'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  resolvedAt: timestamp('resolved_at'),
}, (t) => [uniqueIndex('sync_conflict_event_node_direction_idx').on(t.eventId, t.nodeId, t.direction)]);

export const syncDevices = pgTable('sync_devices', {
  id: serial('id').primaryKey(),
  branchId: integer('branch_id').references(() => branches.id).notNull(),
  deviceId: text('device_id').notNull().unique(),
  deviceName: text('device_name').notNull().default('Perangkat Kasir'),
  deviceType: text('device_type').notNull().default('UNKNOWN'),
  edgeNodeId: text('edge_node_id').notNull().default(''),
  lastSeenAt: timestamp('last_seen_at').defaultNow().notNull(),
  revokedAt: timestamp('revoked_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 22. Product Price History
export const priceHistory = pgTable('price_history', {
  id: serial('id').primaryKey(),
  branchId: integer('branch_id')
    .references(() => branches.id)
    .notNull(),
  productId: integer('product_id')
    .references(() => products.id, { onDelete: 'cascade' })
    .notNull(),
  variantId: integer('variant_id').references(() => productVariants.id, { onDelete: 'cascade' }),
  userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
  userName: text('user_name').notNull().default('Sistem'),
  oldCostPrice: bigint('old_cost_price', { mode: 'number' }).notNull().default(0),
  newCostPrice: bigint('new_cost_price', { mode: 'number' }).notNull().default(0),
  oldSellPrice: bigint('old_sell_price', { mode: 'number' }).notNull().default(0),
  newSellPrice: bigint('new_sell_price', { mode: 'number' }).notNull().default(0),
  reason: text('reason').notNull().default(''),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Relations
export const rolesRelations = relations(roles, ({ many }) => ({
  users: many(users),
  rolePermissions: many(rolePermissions),
}));

export const permissionsRelations = relations(permissions, ({ many }) => ({
  rolePermissions: many(rolePermissions),
}));

export const rolePermissionsRelations = relations(rolePermissions, ({ one }) => ({
  role: one(roles, { fields: [rolePermissions.roleId], references: [roles.id] }),
  permission: one(permissions, { fields: [rolePermissions.permissionId], references: [permissions.id] }),
}));

export const usersRelations = relations(users, ({ one }) => ({
  role: one(roles, { fields: [users.roleId], references: [roles.id] }),
  branch: one(branches, { fields: [users.branchId], references: [branches.id] }),
}));

export const productsRelations = relations(products, ({ one, many }) => ({
  category: one(categories, { fields: [products.categoryId], references: [categories.id] }),
  unit: one(units, { fields: [products.unitId], references: [units.id] }),
  variants: many(productVariants),
  barcodes: many(productBarcodes),
  inventory: many(inventory),
}));

export const productVariantsRelations = relations(productVariants, ({ one, many }) => ({
  product: one(products, { fields: [productVariants.productId], references: [products.id] }),
  barcodes: many(productBarcodes),
  inventory: many(inventory),
}));

export const productBarcodesRelations = relations(productBarcodes, ({ one }) => ({
  product: one(products, { fields: [productBarcodes.productId], references: [products.id] }),
  variant: one(productVariants, { fields: [productBarcodes.variantId], references: [productVariants.id] }),
}));

export const inventoryRelations = relations(inventory, ({ one }) => ({
  product: one(products, { fields: [inventory.productId], references: [products.id] }),
  variant: one(productVariants, { fields: [inventory.variantId], references: [productVariants.id] }),
}));

export const salesRelations = relations(sales, ({ many }) => ({
  items: many(saleItems),
  payments: many(payments),
  invoice: many(invoices),
}));

export const saleItemsRelations = relations(saleItems, ({ one }) => ({
  sale: one(sales, { fields: [saleItems.saleId], references: [sales.id] }),
  product: one(products, { fields: [saleItems.productId], references: [products.id] }),
  variant: one(productVariants, { fields: [saleItems.variantId], references: [productVariants.id] }),
}));

export const paymentsRelations = relations(payments, ({ one }) => ({
  sale: one(sales, { fields: [payments.saleId], references: [sales.id] }),
}));

export const invoicesRelations = relations(invoices, ({ one }) => ({
  sale: one(sales, { fields: [invoices.saleId], references: [sales.id] }),
}));
