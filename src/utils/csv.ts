export interface CatalogCsvRow {
  sku: string;
  name: string;
  category: string;
  brand: string;
  unit: string;
  barcode: string;
  costPrice: number;
  sellPrice: number;
  stock: number;
  minStock: number;
  description: string;
}

const HEADER_COLUMNS = [
  'SKU',
  'Nama Produk',
  'Kategori',
  'Merek',
  'Satuan',
  'Barcode',
  'Harga Beli (HPP)',
  'Harga Jual',
  'Stok',
  'Stok Minimum',
  'Deskripsi',
];

function escapeCsvCell(value: string | number): string {
  let str = String(value ?? '');
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function serializeCatalogToCsv(rows: CatalogCsvRow[]): string {
  const lines = [HEADER_COLUMNS.map(escapeCsvCell).join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.sku,
        r.name,
        r.category,
        r.brand,
        r.unit,
        r.barcode,
        r.costPrice,
        r.sellPrice,
        r.stock,
        r.minStock,
        r.description,
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }
  return '\uFEFF' + lines.join('\r\n');
}

export function parseCsvLine(line: string, delimiter = ','): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

export function parseCatalogCsv(csvText: string): {
  rows: CatalogCsvRow[];
  errors: string[];
} {
  const clean = csvText.replace(/^\uFEFF/, '').trim();
  if (!clean) {
    return { rows: [], errors: ['File CSV kosong'] };
  }

  const rawLines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (rawLines.length < 2) {
    return { rows: [], errors: ['CSV harus memiliki baris header dan minimal 1 baris data'] };
  }

  const firstLine = rawLines[0];
  const delimiter = firstLine.includes(';') && !firstLine.includes(',') ? ';' : ',';
  const rows: CatalogCsvRow[] = [];
  const errors: string[] = [];

  for (let i = 1; i < rawLines.length; i++) {
    const cols = parseCsvLine(rawLines[i], delimiter);
    const sku = cols[0] || '';
    const name = cols[1] || '';
    if (!sku || !name) {
      errors.push(`Baris ${i + 1}: SKU dan Nama Produk wajib diisi`);
      continue;
    }
    const costPrice = Math.max(0, Math.round(Number(String(cols[6] || '0').replace(/[^0-9.-]/g, '')) || 0));
    const sellPrice = Math.max(0, Math.round(Number(String(cols[7] || '0').replace(/[^0-9.-]/g, '')) || 0));
    const stock = Math.max(0, Math.floor(Number(String(cols[8] || '0').replace(/[^0-9-]/g, '')) || 0));
    const minStock = Math.max(0, Math.floor(Number(String(cols[9] || '5').replace(/[^0-9-]/g, '')) || 5));

    rows.push({
      sku,
      name,
      category: cols[2] || 'Umum',
      brand: cols[3] || 'Umum',
      unit: cols[4] || 'pcs',
      barcode: cols[5] || '',
      costPrice,
      sellPrice,
      stock,
      minStock,
      description: cols[10] || '',
    });
  }

  return { rows, errors };
}
