import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCatalogCsv, serializeCatalogToCsv } from './csv.ts';

test('CSV round-trip preserves commas, quotes, and numeric fields', () => {
  const csv = serializeCatalogToCsv([
    {
      sku: 'SKU-001',
      name: 'Kopi Arabika, "Special Edition"',
      category: 'Minuman & Kopi',
      brand: 'Nusantara',
      unit: 'pcs',
      barcode: '8991001001001',
      costPrice: 45000,
      sellPrice: 75000,
      stock: 30,
      minStock: 5,
      description: 'Biji kopi pilihan, panggang medium',
    },
  ]);

  const parsed = parseCatalogCsv(csv);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].sku, 'SKU-001');
  assert.equal(parsed.rows[0].name, 'Kopi Arabika, "Special Edition"');
  assert.equal(parsed.rows[0].costPrice, 45000);
  assert.equal(parsed.rows[0].sellPrice, 75000);
  assert.equal(parsed.rows[0].stock, 30);
});

test('serializeCatalogToCsv neutralizes spreadsheet formula injection characters', () => {
  const csv = serializeCatalogToCsv([
    {
      sku: '=CMD("calc")',
      name: '+SUM(A1:A2)',
      category: '-Malicious',
      brand: '@Brand',
      unit: '\tTabbed',
      barcode: '8991234567890',
      costPrice: 1000,
      sellPrice: 2000,
      stock: 5,
      minStock: 1,
      description: '=HYPERLINK("http://evil.local")',
    },
  ]);

  const dataLine = csv.replace(/^\uFEFF/, '').split('\r\n')[1];
  assert.ok(dataLine.includes(`'=CMD`), 'Leading = must be prefixed with single quote');
  assert.ok(dataLine.includes(`'+SUM`), 'Leading + must be prefixed with single quote');
  assert.ok(dataLine.includes(`'-Malicious`), 'Leading - must be prefixed with single quote');
  assert.ok(dataLine.includes(`'@Brand`), 'Leading @ must be prefixed with single quote');
  assert.ok(dataLine.includes(`'\tTabbed`), 'Leading tab must be prefixed with single quote');
  assert.ok(dataLine.includes(`'=HYPERLINK`), 'Formula in description must be escaped');
});

test('parseCatalogCsv reports missing required SKU/Name rows without crashing', () => {
  const parsed = parseCatalogCsv('SKU,Nama\n,Produk Tanpa SKU\nSKU-2,Teh Hijau');
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.errors.length, 1);
  assert.equal(parsed.rows[0].sku, 'SKU-2');
});
