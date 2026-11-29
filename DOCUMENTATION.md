# Dokumentasi Teknis & Panduan Operasional — KasirKita POS

## 1. Arsitektur Aplikasi

KasirKita POS dibangun dengan arsitektur **3-File Vanilla Frontend** yang ringan untuk perangkat spesifikasi rendah serta backend **Node.js + Express + Drizzle ORM + PostgreSQL** yang kompatibel dengan mode server lokal/Cloud Run maupun **Vercel Serverless Functions**:

- **Frontend (Tanpa Framework/Build Step)**:
  - `/index.html`: Struktur semantik HTML5, integrasi PWA (`manifest.webmanifest`), dan pemuatan bundel vendor lokal (`/vendor/html5-qrcode.min.js`, `/vendor/qrcode.min.js`, `/vendor/jspdf.umd.min.js`).
  - `/style.css`: Sistem desain responsif (Sidebar Desktop & Bottom-Nav/Sheet Android), token tema `--brand`, angka tabular, dan aturan `@media print` untuk Thermal 58mm, 80mm, Invoice A4, serta lembar label barcode.
  - `/script.js`: Modul ES6+ tunggal (`const App = (() => { ... })()`) mencakup Kasir POS, Scanner Kamera & HID Keyboard-Wedge, Antrean Offline PWA, Dashboard (dengan filter cabang Owner), Katalog & Varian, Keuangan HPP/Laba Bersih, Riwayat Transaksi (Void & Refund), Pengguna/Cabang/RBAC/Audit Log, serta Pengaturan.
- **PWA & Offline**:
  - `/public/manifest.webmanifest` & `/public/sw.js`: Menyimpan *app shell* dan aset statis secara offline sambil menjaga rute `/api/*` tetap *network-only*. Snapshot katalog per cabang dan antrean transaksi offline (`clientMutationId` idempoten) dikelola di `localStorage`.
- **Backend API, Isolasi Cabang & Keamanan**:
  - `/src/app.ts`: Pabrik aplikasi Express murni (`createApp()`) tanpa `app.listen()`, mengonfigurasi *trust proxy*, header keamanan, *strict CORS allowlist* (`CORS_ALLOWED_ORIGINS` / `APP_BASE_URL` / same-host, tanpa wildcard `*`), dan router `/api`.
  - `/server.ts`: Entrypoint server lokal / Cloud Run (`PORT=3000`) menggunakan `createApp({ serveStatic: true })`.
  - `/api/index.ts` & `/vercel.json`: Adapter *Vercel Serverless Function* (`createApp({ serveStatic: false })`) untuk `/api/*`, dipadukan dengan bundel statis `dist/` hasil `npm run build` (`scripts/build-static.mjs`).
  - `/src/db/index.ts` & `/src/db/drizzle.config.ts`: Mendukung `DATABASE_URL` / `POSTGRES_URL` (driver `@neondatabase/serverless` WebSocket pool untuk Neon atau `pg.Pool` SSL terkelola) maupun Cloud SQL (`SQL_HOST` dkk.), serta membedakan `DIRECT_URL` untuk migrasi `drizzle-kit`.
  - `/src/lib/branchScope.ts`: Penegakan isolasi cabang (`resolveBranchScope`, `resolveWriteBranchId`, `branchCondition`).
  - `/src/lib/security.ts`, `/src/lib/rateLimit.ts`, `/src/middleware/auth.ts`: Autentikasi sesi persisten (`sessions` PostgreSQL + cookie `HttpOnly`), CSRF guard, salted `scrypt`, perbandingan `ADMIN_PASSCODE` *constant-time* (`timingSafeCompare`), *rate limiter* (`express-rate-limit` + opsional Upstash Redis REST), serta proteksi injeksi formula CSV (`=`, `+`, `-`, `@`, `\t`, `\r`).

---

## 2. Isolasi Cabang & Laporan Gabungan Owner

Aturan akses lintas cabang ditegakkan di sisi server (tanpa mengubah skema database):

1. **Supervisor & Kasir (`roleCode !== 'OWNER'`)**:
   - Terkunci permanen ke `req.authUser.assignedBranchId`.
   - Seluruh query `branchId` (`?branchId=...`, `?branchId=ALL`) maupun `req.body.branchId` dari klien diabaikan untuk read dan ditolak `403 Forbidden` jika mencoba memutasi data cabang lain (checkout item cabang lain, ubah/arsipkan/duplikasi produk cabang lain, penyesuaian stok, void/refund/reprint transaksi, atau hapus catatan keuangan cabang lain).
   - Dropdown filter cabang pada UI laporan **tidak pernah dirender** untuk Supervisor dan Kasir.
2. **Owner (`roleCode === 'OWNER'`)**:
   - Pada **Dashboard**, **Riwayat Transaksi**, dan **Keuangan & Laba**:
     - Tanpa `?branchId=` (atau `?branchId=ALL`): Menampilkan laporan **Semua Cabang (Gabungan)** lengkap dengan label cabang per baris.
     - Dengan `?branchId=<id>`: Memvalidasi cabang aktif di database (`404` jika tidak ditemukan/nonaktif) dan menyaring metrik serta daftar hanya untuk cabang tersebut.
   - Pada **Kasir POS & Katalog**: Owner tetap mengoperasikan cabang aktif melalui *Branch Switcher* di sidebar.

---

## 3. Deployment Cloud Gratis (Vercel + Managed PostgreSQL)

### A. Persiapan Database PostgreSQL Terkelola (Neon / Supabase)
1. Buat database PostgreSQL gratis (misalnya di Neon atau Supabase).
2. Catat dua string koneksi:
   - **Pooled URL (`DATABASE_URL`)**: Digunakan oleh aplikasi saat runtime di Vercel Serverless (Neon host `-pooler`).
   - **Direct / Unpooled URL (`DIRECT_URL`)**: Digunakan oleh `drizzle-kit` saat menjalankan migrasi skema (`npx drizzle-kit push` atau `migrate`).
3. Jalankan dorong skema awal dari mesin lokal/CI:
   ```bash
   DIRECT_URL="postgres://user:pass@ep-xxx.region.aws.neon.tech/neondb?sslmode=require" npx drizzle-kit push
   ```

### B. Variabel Lingkungan di Vercel
Tambahkan variabel berikut di **Vercel Project Settings -> Environment Variables**:
- `NODE_ENV=production`
- `DATABASE_URL=<pooled-postgres-url>`
- `DIRECT_URL=<unpooled-postgres-url>`
- `SESSION_SECRET=<string-acak-minimal-32-karakter>` (wajib; hasilkan via `openssl rand -hex 32`)
- `PRIMARY_ADMIN_EMAIL=<email-owner-utama>` (email yang diizinkan mengaktifkan Owner pertama melalui tautan email)
- `RESEND_API_KEY=<api-key-resend>` dan `EMAIL_FROM=<nama-aplikasi@domain-terverifikasi>` (wajib untuk login tautan email; verifikasi domain pengirim di Resend)
- `APP_BASE_URL=https://<domain-anda>.vercel.app`
- `CORS_ALLOWED_ORIGINS=https://<domain-anda>.vercel.app`
- `ADMIN_PASSCODE=<passcode-aktivasi-owner>` (opsional untuk fallback setup Owner manual; bukan kata sandi login dan simpan sebagai secret acak)
- *(Opsional untuk rate-limit terdistribusi serverless)* `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN`

### C. Sign In & Sign Up
- Halaman autentikasi menyediakan **Masuk / Sign In** dengan tautan email sekali pakai 15 menit; staf juga tetap dapat menggunakan kata sandi.
- `PRIMARY_ADMIN_EMAIL` hanya dapat menjadi Owner pertama setelah pemilik email membuka tautan verifikasi. Token disimpan dalam bentuk hash, kedaluwarsa setelah 15 menit, dan hanya dapat dipakai sekali.
- Pendaftaran akun staf tetap dikendalikan Owner/Admin melalui menu **Pengguna & Audit**; pendaftaran publik tidak diaktifkan.
- Tautan email menggunakan Resend. Jangan menaruh API key di source code atau mengirimkannya melalui chat.

### D. Build & Deploy Vercel
- `vercel.json` sudah dikonfigurasi dengan:
  - `buildCommand: "npm run build"` (menjalankan `tsc --noEmit` + `node scripts/build-static.mjs` menghasilkan folder `dist/`).
  - `outputDirectory: "dist"`.
  - Routing `/api/(.*)` -> `/api/index` dan fallback SPA `/(.*)` -> `/index.html`.
- Setelah menambahkan tabel baru, jalankan `npx drizzle-kit push` memakai `DIRECT_URL`, lalu deploy.
- Pastikan `/api/health` sehat dan variabel Resend, email Owner utama, `EMAIL_FROM`, serta `APP_BASE_URL` sudah dikonfigurasi. Pada kunjungan pertama, minta tautan masuk untuk email Owner utama dan konfirmasi tautan tersebut untuk membuat akun Owner serta sesi.

---

## 4. Status Pengujian yang Dapat Dibuktikan

Jangan menggunakan dokumentasi ini untuk menyatakan aplikasi siap produksi tanpa menjalankan test pada infrastruktur target.

- `npm run lint` dan `npm run build` harus lulus sebelum deployment.
- `npm test` menguji logika keamanan, isolasi cabang, CSV, serta hitung POS tanpa membutuhkan database.
- `npm run test:integration` membutuhkan PostgreSQL aktif yang telah berisi skema terbaru. Suite tersebut memeriksa isolasi cabang, CORS, dan balap checkout pada stok terakhir.
- `npm run loadtest` hanya boleh dicatat sebagai benchmark setelah dijalankan terhadap server dan basis data yang ditentukan. Hasilnya bergantung pada mesin, jaringan, dan konfigurasi PostgreSQL.

Pengujian kamera, barcode HID/Bluetooth, printer thermal 58/80 mm, Android Print Service, serta pemulihan backup tetap harus dilakukan pada perangkat fisik dan dicatat sebagai bukti rilis.

---

## 5. Arsitektur Hybrid Edge-Cloud (Outbox / Inbox)

Untuk cabang toko yang memakai server lokal (mini-PC/Docker di LAN toko) sambil tersinkron ke PostgreSQL Cloud:

1. Checkout Edge menyimpan sale dan `sync_outbox` dalam transaksi lokal yang sama.
2. `npm run sync:edge` mengirim event berurutan ke `/api/sync/push`. Cloud menyimpan event ke `sync_inbox` sebelum merespons, lalu `npm run sync:cloud` memproses inbox dengan retry, timeout recovery, idempotency ledger, dan dead-letter.
3. Owner mendaftarkan Edge Node di `/api/edge-nodes`. Cloud mengikat node ke business dan branch, dan memverifikasi secret HMAC pada semua endpoint Edge.
4. `npm run sync:edge-pull` melakukan snapshot awal yang bisa dilanjutkan, menarik event master dari `/api/sync/v1/pull`, menerapkan data dan cursor dalam transaksi lokal, lalu mengirim acknowledgment ke `/api/sync/v1/ack`.
5. Trigger PostgreSQL menulis master changes ke `cloud_master_outbox` di transaksi yang sama dengan perubahan master. Inbox Cloud tetap menjadi sumber kebenaran; polling worker adalah mekanisme durable dan reconciliation ketika tidak ada Vercel Queue.
6. `/api/sync/status` menyediakan ringkasan status Inbox, Outbox, node, perangkat, cursor, dan conflict untuk pengguna terautentikasi.

Event sale, payment, expense, income, inventory/stock movement, purchase, serta cash register diterapkan oleh consumer. Konflik perubahan master di Edge disimpan sebagai `sync_conflicts`; transaksi dan stok tidak memakai last-write-wins.

## 6. Menjalankan Edge Server Lokal

```bash
cp .env.example .env
# Terapkan scripts/migrations/001_hybrid_sync.sql,
# scripts/migrations/002_two_way_sync.sql, dan
# scripts/migrations/003_edge_direct_access.sql pada database Cloud dan setiap Edge.
docker compose --profile sync up -d --build
```

- Daftarkan node dari Owner Cloud. Atur `EDGE_NODE_ID`, `EDGE_BRANCH_ID`, `EDGE_BUSINESS_ID`, `CLOUD_SYNC_ENDPOINT`, dan secret minimal 32 karakter di Edge.
- Service Docker `sync-agent` mengunggah event dan menunggu status `APPLIED`; `edge-pull-agent` menjalankan initial snapshot serta polling pull/ack.
- Jalankan `npm run sync:cloud` sebagai proses persisten dengan koneksi ke PostgreSQL Cloud. Jangan menjalankannya sebagai request serverless; Vercel Queues belum menjadi dependency proyek dan polling worker adalah fallback durable yang aktif.
- Inbox memvalidasi business, branch, origin node, sequence, dan schema version. Event gagal tetap disimpan dan akhirnya berstatus `DEAD_LETTER`.
- Event purchase dan cash register saat ini disimpan pada tabel khusus event; implementasi domain pembelian/register yang terintegrasi ke laporan belum ada pada skema POS ini.

## 7. Direct Access untuk Edge LAN (Opsional)

Mode ini menonaktifkan sesi pengguna hanya pada Edge Server toko. Cloud/Vercel harus tetap memakai `AUTH_MODE=enabled`; server Cloud menolak `AUTH_MODE=disabled`. Mode ini tidak membuat akun atau sesi pengguna palsu. Perangkat dicatat menggunakan UUID browser, nama, tipe, cabang, Edge Node, waktu pertama terlihat, dan waktu terakhir terlihat. Device ID hanya metadata, bukan kredensial.

Setelah membuat Edge Node di Cloud, salin `BUSINESS_ID`, `BRANCH_ID`, dan `EDGE_NODE_ID` UUID dari konfigurasi node. Pada Edge Server saja, atur:

```env
AUTH_MODE=disabled
APP_ACCESS_MODE=OPEN_LAN
OPEN_LAN_CIDRS=192.168.10.0/24
BUSINESS_ID=<uuid-business>
BRANCH_ID=<uuid-cabang>
EDGE_NODE_ID=<uuid-edge-node>
EDGE_SYNC_SECRET=<secret-node-minimal-32-karakter>
```

`OPEN_LAN_CIDRS` wajib berisi satu atau lebih jaringan RFC1918/IPv6 ULA privat, bukan rentang publik atau `/0`. Backend mengikat cabang dari UUID konfigurasi server dan mengabaikan `branchId` yang dikirim browser. UUID branch/business harus tersedia di database Edge; jangan mengaktifkan mode ini sebelum migration diterapkan dan konfigurasi node diverifikasi.

Batasi Edge dengan firewall/VLAN agar hanya perangkat kasir dan VPN yang dapat terhubung. Jangan membuat port-forward dari internet publik. Karena pemeriksaan jaringan memakai alamat socket langsung (bukan `X-Forwarded-For` yang dapat dipalsukan), proxy HTTPS harus berada pada jaringan privat dan firewall harus membatasi jalurnya. Kredensial `EDGE_SYNC_SECRET` hanya boleh disimpan pada server Edge/Cloud, tidak pada browser. Direct mode tetap mempertahankan validasi stok, harga, pembayaran, dan transaksi.

Untuk kembali ke autentikasi pengguna, ubah hanya `AUTH_MODE=enabled` lalu restart Edge. Data transaksi, sesi lama, Device ID, dan relasi cabang tidak dihapus. Sesi yang sebelumnya ada tetap tidak dipakai selama mode disabled.

## 8. Backup dan Pemulihan

- Jalankan backup PostgreSQL lokal:
  ```bash
  docker compose exec -T postgres pg_dump -U kasirkita -d kasirkita --format=custom > kasirkita-backup.dump
  ```
- Restore:
  ```bash
  docker compose exec -T postgres pg_restore -U kasirkita -d kasirkita --clean --if-exists < kasirkita-backup.dump
  ```
- Buat backup reguler sebelum migrasi atau pembaruan versi.
- Jangan memulihkan file `dump` sambil worker sinkronisasi aktif.
- Jika internet terputus, antrean transaksi tetap tersimpan melalui IndexedDB browser dan dicadangkan ke `localStorage`; sinkronisasi dilanjutkan otomatis saat koneksi kembali.

## 9. Status Verifikasi

- Build dan type-check adalah kriteria wajib sebelum deployment.
- Integration test memerlukan PostgreSQL aktif melalui `DATABASE_URL` atau `DIRECT_URL`.
- Type-check/build tidak menggantikan uji integrasi. Sinkronisasi cloud-edge memerlukan dua PostgreSQL, node terdaftar, migrasi yang diterapkan, dan skenario online/offline end-to-end; jangan menyatakan kriteria tersebut lulus tanpa bukti database dan pengujian pada kedua server.
- Direct Access memerlukan uji jaringan pada VLAN/VPN toko, HTTPS, firewall, beberapa browser/perangkat, serta verifikasi isolasi cabang pada server Edge; unit test CIDR tidak menggantikan uji deployment tersebut.
