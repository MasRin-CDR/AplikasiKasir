# KasirKita POS

Aplikasi Point of Sale (POS) multi-cabang berbasis web & PWA untuk desktop dan Android dengan isolasi cabang ketat, perhitungan HPP/laba bersih akurat, mode antrean offline, dan dukungan deployment **Vercel Serverless + Managed PostgreSQL (Neon / Supabase / Cloud SQL)**.

## Fitur Utama

- **Kasir POS & Pembayaran Fleksibel**: Pencarian cepat, pemindaian barcode kamera (`html5-qrcode`) & HID scanner, varian produk, diskon item/keranjang, pembayaran tunggal & split, cetak nota Thermal 58mm / 80mm / Invoice A4, serta antrean transaksi offline idempoten (`clientMutationId`).
- **Isolasi Cabang & Laporan Gabungan Owner**:
  - **Supervisor & Kasir**: Terkunci penuh ke cabang penugasannya di backend maupun frontend (`403` pada segala upaya akses/mutasi lintas cabang).
  - **Owner**: Dapat memantau **Semua Cabang (Gabungan)** atau menyaring per cabang pada Dashboard, Riwayat Transaksi, dan Keuangan & Laba, serta berpindah cabang operasional melalui *Branch Switcher*.
- **Keuangan & HPP Akurat**: Memisahkan omzet penjualan net pajak, HPP modal barang terjual, laba kotor, belanja restock persediaan, dan estimasi laba bersih.
- **Keamanan Siap Produksi**: Sesi cookie `HttpOnly` di PostgreSQL, CSRF guard, `scrypt` password hashing, perbandingan `ADMIN_PASSCODE` *constant-time*, *rate limiter* (`express-rate-limit` + dukungan Upstash Redis REST), CORS allowlist ketat, dan sanitasi formula CSV.
- **Edge Direct Access (Opsional)**: Mode tanpa sesi pengguna untuk Edge Server yang hanya dapat diakses melalui LAN/VPN privat; Cloud/Vercel tetap memakai autentikasi dan sinkronisasi Edge–Cloud tetap menggunakan kredensial server. Lihat bagian Direct Access di `DOCUMENTATION.md`.

## Menjalankan Secara Lokal

```bash
npm install
cp .env.example .env
# Isi koneksi PostgreSQL (SQL_* atau DATABASE_URL) dan SESSION_SECRET
npm run dev
```

Aplikasi berjalan di `http://localhost:3000`.

## Skrip Pengujian & Build

```bash
npm test                 # Unit test logika keamanan, branch scope, CSV, dan perhitungan POS
npm run test:integration # Integration test PostgreSQL (isolasi cabang, concurrency, CORS)
npm run loadtest         # Uji beban 10/20/30 perangkat bersamaan
npm run build            # Type-check TypeScript + bangun bundel statis dist/ untuk Vercel
npm run lint             # Verifikasi tipe TypeScript
```

## Panduan Deployment Vercel

Lihat panduan lengkap arsitektur, konfigurasi `DATABASE_URL` (pooled) vs `DIRECT_URL` (unpooled untuk migrasi `drizzle-kit`), variabel environment, hasil uji beban, serta blueprint Hybrid Edge-Cloud di [`DOCUMENTATION.md`](./DOCUMENTATION.md).
