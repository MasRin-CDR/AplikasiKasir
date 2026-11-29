const App = (() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // STATE
  // ---------------------------------------------------------------------------
  const state = {
    user: null,
    directAccess: false,
    settings: null,
    branches: [],
    categories: [],
    units: [],
    currentView: 'pos',
    isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
    deferredInstallPrompt: null,
    offlineQueue: [],
    isSyncingOffline: false,
    // POS state
    posProducts: [],
    posSearch: '',
    posCategoryId: 'ALL',
    cart: [],
    cartDiscountType: 'fixed',
    cartDiscountValue: 0,
    additionalFee: 0,
    customerName: 'Pelanggan Umum',
    saleNotes: '',
    mobileCartOpen: false,
    // Dashboard & Owner consolidated reporting filter state
    ownerBranchFilter: '',
    dashPreset: 'today',
    dashCustomStart: '',
    dashCustomEnd: '',
    dashData: null,
    // Catalog state
    catTab: 'active',
    catSearch: '',
    catCategoryId: 'ALL',
    catBrand: 'ALL',
    catPage: 1,
    catLimit: 15,
    catData: { products: [], pagination: { page: 1, limit: 15, total: 0, totalPages: 1 } },
    catAllProducts: [],
    stockMovements: [],
    // Finance state
    finPreset: 'thisMonth',
    finCustomStart: '',
    finCustomEnd: '',
    finData: null,
    // Transactions state
    txStartDate: '',
    txEndDate: '',
    txMethod: 'ALL',
    txStatus: 'ALL',
    txSearch: '',
    txPage: 1,
    txData: { sales: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 1 } },
    // Users & Audit state
    uaTab: 'users',
    uaData: { users: [], roles: [], permissions: [], rolePermissions: [] },
    auditPage: 1,
    auditData: { logs: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 1 } },
    // Active scanner / modals
    activeScannerInstance: null,
    lastScanCode: '',
    lastScanTime: 0,
  };

  // ---------------------------------------------------------------------------
  // UTILITIES
  // ---------------------------------------------------------------------------
  const Utils = {
    escapeHtml(val) {
      return String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    },

    formatIDR(amount) {
      const num = Math.round(Number(amount) || 0);
      const sign = num < 0 ? '-' : '';
      const abs = Math.abs(num);
      return `${sign}Rp ${abs.toLocaleString('id-ID')}`;
    },

    formatDateShort(dateVal) {
      if (!dateVal) return '-';
      const d = new Date(dateVal);
      if (Number.isNaN(d.getTime())) return String(dateVal);
      return d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });
    },

    formatDateTimeID(dateVal) {
      if (!dateVal) return '-';
      const d = new Date(dateVal);
      if (Number.isNaN(d.getTime())) return String(dateVal);
      return d.toLocaleString('id-ID', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    },

    toLocalDateStr(d = new Date()) {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    },

    generateMutationId() {
      if (typeof crypto !== 'undefined' && crypto.randomUUID) {
        return `pos-${crypto.randomUUID()}`;
      }
      return `pos-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    },

    hasPerm(code) {
      if (!state.user) return false;
      if (state.user.roleCode === 'OWNER') return true;
      return Array.isArray(state.user.permissions) && state.user.permissions.includes(code);
    },

    hasAnyPerm(codes) {
      return codes.some((c) => Utils.hasPerm(c));
    },

    clamp(val, min, max) {
      if (!Number.isFinite(val)) return min;
      return Math.min(max, Math.max(min, val));
    },

    calculateCartTotals(items, cartDiscount, additionalFee, taxConfig) {
      let subtotal = 0;
      let itemDiscountTotal = 0;
      let cogsTotal = 0;
      let itemCount = 0;
      for (const it of items) {
        const qty = Math.max(0, Math.floor(Number(it.qty) || 0));
        const unitPrice = Math.max(0, Math.round(Number(it.unitPrice) || 0));
        const unitCost = Math.max(0, Math.round(Number(it.unitCost) || 0));
        const gross = unitPrice * qty;
        const disc = Math.round(Utils.clamp(Number(it.discountAmount) || 0, 0, gross));
        subtotal += gross;
        itemDiscountTotal += disc;
        cogsTotal += unitCost * qty;
        itemCount += qty;
      }
      const afterItem = Math.max(0, subtotal - itemDiscountTotal);
      const rawVal = Number(cartDiscount?.value) || 0;
      const cartDiscountAmount =
        cartDiscount?.type === 'percent'
          ? Math.round(afterItem * (Utils.clamp(rawVal, 0, 100) / 100))
          : Math.round(Utils.clamp(rawVal, 0, afterItem));
      const fee = Math.max(0, Math.round(Number(additionalFee) || 0));
      const netSalesBeforeTax = Math.max(0, afterItem - cartDiscountAmount) + fee;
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
    },

    calculatePaymentSummary(grandTotal, payments) {
      const valid = (payments || [])
        .map((p) => ({ method: p.method || 'TUNAI', amount: Math.max(0, Math.round(Number(p.amount) || 0)) }))
        .filter((p) => p.amount > 0);
      const paidAmount = valid.reduce((a, p) => a + p.amount, 0);
      const target = Math.max(0, Math.round(Number(grandTotal) || 0));
      const shortfall = Math.max(0, target - paidAmount);
      const changeAmount = Math.max(0, paidAmount - target);
      const isSufficient = paidAmount >= target && valid.length > 0;
      const methods = Array.from(new Set(valid.map((p) => p.method)));
      return {
        paidAmount,
        shortfall,
        changeAmount,
        isSufficient,
        summaryText: methods.length ? methods.join(' + ') : 'Tunai',
      };
    },

    playBeep() {
      try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        const ctx = new Ctx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = 1320;
        gain.gain.value = 0.08;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        setTimeout(() => {
          osc.stop();
          ctx.close().catch(() => {});
        }, 90);
      } catch {
        // ignore audio errors
      }
    },

    // Lightweight Code128B SVG renderer for product barcode label printing
    renderCode128Svg(text) {
      const CODE128B = [
        '11011001100','11001101100','11001100110','10010011000','10010001100','10001001100',
        '10011001000','10011000100','10001100100','11001001000','11001000100','11000100100',
        '10110011100','10011011100','10011001110','10111001100','10011101100','10011100110',
        '11001110010','11001011100','11001001110','11011100100','11001110100','11101101110',
        '11101001100','11100101100','11100100110','11101100100','11100110100','11100110010',
        '11011011000','11011000110','11000110110','10100011000','10001011000','10001000110',
        '10110001000','10001101000','10001100010','11010001000','11000101000','11000100010',
        '10110111000','10110001110','10001101110','10111011000','10111000110','10001110110',
        '11101110110','11010001110','11000101110','11011101000','11011100010','11011101110',
        '11101011000','11101000110','11100010110','11101101000','11101100010','11100011010',
        '11101111010','11001000010','11110001010','10100110000','10100001100','10010110000',
        '10010000110','10000101100','10000100110','10110010000','10110000100','10011010000',
        '10011000010','10000110100','10000110010','11000010010','11001010000','11110111010',
        '11000010100','10001111010','10100111100','10010111100','10010011110','10111100100',
        '10011110100','10011110010','11110100100','11110010100','11110010010','11011011110',
        '11011110110','11110110110','10101111000','10100011110','10001011110','10111101000',
        '10111100010','11110101000','11110100010','10111011110','10111101110','11101011110',
        '11110101110','11010000100','11010010000','11010011100','1100011101011',
      ];
      const clean = String(text || '000000').replace(/[^\x20-\x7E]/g, '').slice(0, 28) || '000000';
      const values = [104]; // Start Code B
      for (let i = 0; i < clean.length; i++) {
        values.push(clean.charCodeAt(i) - 32);
      }
      let checksum = 104;
      for (let i = 1; i < values.length; i++) {
        checksum += values[i] * i;
      }
      values.push(checksum % 103);
      values.push(106); // Stop
      const bits = values.map((v) => CODE128B[v] || CODE128B[0]).join('');
      let x = 8;
      let rects = '';
      for (let i = 0; i < bits.length; i++) {
        if (bits[i] === '1') {
          rects += `<rect x="${x}" y="2" width="2" height="40" fill="#000"/>`;
        }
        x += 2;
      }
      const totalW = x + 8;
      return `<svg viewBox="0 0 ${totalW} 44" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Barcode ${Utils.escapeHtml(clean)}"><rect width="${totalW}" height="44" fill="#fff"/>${rects}</svg>`;
    },

    icon(name) {
      const icons = {
        pos: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="14" rx="2"/><path d="M6 20h12M8 9h8M8 13h4"/></svg>',
        dashboard: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/></svg>',
        catalog: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m7.5 4.27 9 5.15M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5M12 22V12"/></svg>',
        finance: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/></svg>',
        transactions: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M8 7h8M8 11h8M8 15h5"/></svg>',
        users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
        settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1 1.51 1H21a2 2 0 0 1 0 4h-.09c-.74 0-1.25.4-1.51 1Z"/></svg>',
        scan: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M7 12h10"/></svg>',
        box: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m7.5 4.27 9 5.15M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5M12 22V12"/></svg>',
      };
      return icons[name] || '';
    },

    serializeCsv(rows) {
      const cols = ['SKU', 'Nama Produk', 'Kategori', 'Merek', 'Satuan', 'Barcode', 'Harga Beli (HPP)', 'Harga Jual', 'Stok', 'Stok Minimum', 'Deskripsi'];
      const esc = (v) => {
        const raw = String(v ?? '');
        const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
        return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
      };
      const lines = [cols.map(esc).join(',')];
      for (const r of rows) {
        lines.push([r.sku, r.name, r.category, r.brand, r.unit, r.barcode, r.costPrice, r.sellPrice, r.stock, r.minStock, r.description].map(esc).join(','));
      }
      return '\uFEFF' + lines.join('\r\n');
    },

    parseCsv(text) {
      const clean = String(text || '').replace(/^\uFEFF/, '').trim();
      if (!clean) return { rows: [], errors: ['File CSV kosong'] };
      const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (lines.length < 2) return { rows: [], errors: ['CSV minimal harus punya header dan 1 baris data'] };
      const delim = lines[0].includes(';') && !lines[0].includes(',') ? ';' : ',';
      const parseLine = (line) => {
        const out = [];
        let cur = '';
        let inQ = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (inQ) {
            if (ch === '"') {
              if (line[i + 1] === '"') { cur += '"'; i++; } else inQ = false;
            } else cur += ch;
          } else if (ch === '"') inQ = true;
          else if (ch === delim) { out.push(cur.trim()); cur = ''; }
          else cur += ch;
        }
        out.push(cur.trim());
        return out;
      };
      const rows = [];
      const errors = [];
      for (let i = 1; i < lines.length; i++) {
        const c = parseLine(lines[i]);
        if (!c[0] || !c[1]) {
          errors.push(`Baris ${i + 1}: SKU dan Nama Produk wajib diisi`);
          continue;
        }
        rows.push({
          sku: c[0],
          name: c[1],
          category: c[2] || 'Umum',
          brand: c[3] || 'Umum',
          unit: c[4] || 'pcs',
          barcode: c[5] || '',
          costPrice: Math.max(0, Math.round(Number(String(c[6] || '0').replace(/[^0-9.-]/g, '')) || 0)),
          sellPrice: Math.max(0, Math.round(Number(String(c[7] || '0').replace(/[^0-9.-]/g, '')) || 0)),
          stock: Math.max(0, Math.floor(Number(String(c[8] || '0').replace(/[^0-9-]/g, '')) || 0)),
          minStock: Math.max(0, Math.floor(Number(String(c[9] || '5').replace(/[^0-9-]/g, '')) || 5)),
          description: c[10] || '',
        });
      }
      return { rows, errors };
    },
  };

  // ---------------------------------------------------------------------------
  // UI HELPERS (TOASTS & MODAL)
  // ---------------------------------------------------------------------------
  const UI = {
    toast(message, type = 'info') {
      const container = document.getElementById('toast-container');
      if (!container) return;
      const el = document.createElement('div');
      el.className = `toast ${type}`;
      el.textContent = message;
      container.appendChild(el);
      setTimeout(() => {
        el.remove();
      }, 3600);
    },

    openModal(title, htmlContent, wide = false) {
      const root = document.getElementById('modal-root');
      const dialog = document.getElementById('modal-dialog');
      const titleEl = document.getElementById('modal-title');
      const bodyEl = document.getElementById('modal-body');
      titleEl.textContent = title;
      bodyEl.innerHTML = htmlContent;
      dialog.classList.toggle('wide', Boolean(wide));
      root.classList.remove('hidden');
      const focusable = bodyEl.querySelector('input, select, button, textarea');
      if (focusable) focusable.focus();
    },

    closeModal() {
      BarcodeScanner.stopCamera();
      const root = document.getElementById('modal-root');
      const bodyEl = document.getElementById('modal-body');
      root.classList.add('hidden');
      bodyEl.innerHTML = '';
    },

    applyThemeColor(hex) {
      const valid = typeof hex === 'string' && /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : '#059669';
      document.documentElement.style.setProperty('--brand', valid);
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', valid);
    },
  };

  // ---------------------------------------------------------------------------
  // API CLIENT
  // ---------------------------------------------------------------------------
  const DeviceIdentity = {
    ID_KEY: 'kasirkita_device_id_v1',
    NAME_KEY: 'kasirkita_device_name_v1',
    identity: null,

    createUuid() {
      if (typeof crypto === 'undefined' || !crypto.getRandomValues) {
        throw new Error('Browser ini tidak menyediakan generator UUID yang aman untuk identitas perangkat.');
      }
      if (crypto.randomUUID) return crypto.randomUUID();
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    },

    detectType() {
      const ua = String(navigator.userAgent || '').toLowerCase();
      if (/android/.test(ua)) return 'ANDROID';
      if (/iphone|ipad|ipod/.test(ua)) return 'IOS';
      const platform = String(navigator.userAgentData?.platform || navigator.platform || '').toLowerCase();
      if (/win/.test(platform)) return 'WINDOWS';
      if (/mac/.test(platform)) return 'MACOS';
      if (/linux/.test(platform)) return 'LINUX';
      return 'OTHER';
    },

    get() {
      if (this.identity) return this.identity;
      const deviceType = this.detectType();
      let deviceId = localStorage.getItem(this.ID_KEY);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(deviceId || '')) {
        deviceId = this.createUuid();
        localStorage.setItem(this.ID_KEY, deviceId);
      }
      let deviceName = localStorage.getItem(this.NAME_KEY);
      if (!deviceName || !deviceName.trim()) {
        deviceName = `${deviceType}-${deviceId.slice(0, 4).toUpperCase()}`;
        localStorage.setItem(this.NAME_KEY, deviceName);
      }
      this.identity = { deviceId, deviceName: deviceName.slice(0, 80), deviceType };
      return this.identity;
    },

    headers() {
      const identity = this.get();
      return {
        'X-POS-Device-ID': identity.deviceId,
        'X-POS-Device-Name': identity.deviceName,
        'X-POS-Device-Type': identity.deviceType,
      };
    },

    setName(deviceName) {
      const cleanName = String(deviceName || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
      if (cleanName.length < 2 || cleanName.length > 80) {
        throw new Error('Nama perangkat harus terdiri dari 2 sampai 80 karakter.');
      }
      localStorage.setItem(this.NAME_KEY, cleanName);
      this.identity = { ...this.get(), deviceName: cleanName };
      return this.identity;
    },

    openRenameDialog() {
      const identity = this.get();
      UI.openModal('Nama Perangkat', `
        <form id="device-name-form" class="form-grid">
          <div class="form-group">
            <label for="device-name-input">Nama perangkat</label>
            <input id="device-name-input" type="text" minlength="2" maxlength="80" required value="${Utils.escapeHtml(identity.deviceName)}" />
          </div>
          <div id="device-name-error" class="alert alert-danger hidden"></div>
          <div class="modal-actions">
            <button type="button" class="btn btn-outline" data-action="close-modal">Batal</button>
            <button type="submit" class="btn btn-primary">Simpan Nama</button>
          </div>
        </form>
      `);
      document.getElementById('device-name-form')?.addEventListener('submit', async (event) => {
        event.preventDefault();
        const errorBox = document.getElementById('device-name-error');
        const submit = event.currentTarget.querySelector('[type="submit"]');
        errorBox.classList.add('hidden');
        submit.disabled = true;
        try {
          const renamed = this.setName(document.getElementById('device-name-input').value);
          await API.request('/api/devices/register', { method: 'POST' });
          if (state.user?.kind === 'device') {
            state.user.name = renamed.deviceName;
            state.user.deviceName = renamed.deviceName;
          }
          Navigation.renderChrome();
          UI.closeModal();
          UI.toast('Nama perangkat berhasil diperbarui.');
        } catch (err) {
          errorBox.textContent = err.message;
          errorBox.classList.remove('hidden');
        } finally {
          submit.disabled = false;
        }
      });
    },
  };

  const API = {
    async request(path, options = {}) {
      const requestOptions = { ...options };
      const includeDeviceIdentity = path !== '/api/auth/status' || requestOptions.includeDeviceIdentity === true;
      delete requestOptions.includeDeviceIdentity;
      const headers = {
        'X-Requested-With': 'KasirKita-POS',
        ...(includeDeviceIdentity ? DeviceIdentity.headers() : {}),
        ...(requestOptions.body ? { 'Content-Type': 'application/json' } : {}),
        ...(requestOptions.headers || {}),
      };
      let res;
      try {
        res = await fetch(path, {
          ...requestOptions,
          headers,
          credentials: 'same-origin',
        });
      } catch {
        const err = new Error('Koneksi terputus. Tidak dapat menghubungi server.');
        err.isNetworkError = true;
        throw err;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 401 && state.user && !path.startsWith('/api/auth/')) {
          Auth.handleSessionExpired();
        }
        const err = new Error(data.error || `Permintaan gagal (${res.status}).`);
        err.status = res.status;
        err.authMode = data.authMode;
        throw err;
      }
      return data;
    },
  };

  // ---------------------------------------------------------------------------
  // OFFLINE SYNC & SNAPSHOT
  // ---------------------------------------------------------------------------
  const Offline = {
    QUEUE_KEY: 'kasirkita_offline_sales_v2',
    SNAP_KEY: 'kasirkita_catalog_snapshot_v2',
    DB_NAME: 'kasirkita-pos-emergency',
    DB_VERSION: 1,
    STORE_NAME: 'offline_state',

    openDb() {
      if (!('indexedDB' in window)) return Promise.resolve(null);
      return new Promise((resolve) => {
        const request = indexedDB.open(Offline.DB_NAME, Offline.DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(Offline.STORE_NAME)) {
            db.createObjectStore(Offline.STORE_NAME);
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
      });
    },

    async idbGet(key) {
      const db = await Offline.openDb();
      if (!db) return null;
      return new Promise((resolve) => {
        const transaction = db.transaction(Offline.STORE_NAME, 'readonly');
        const request = transaction.objectStore(Offline.STORE_NAME).get(key);
        request.onsuccess = () => resolve(request.result ?? null);
        request.onerror = () => resolve(null);
      });
    },

    async idbPut(key, value) {
      const db = await Offline.openDb();
      if (!db) return;
      await new Promise((resolve) => {
        const transaction = db.transaction(Offline.STORE_NAME, 'readwrite');
        transaction.objectStore(Offline.STORE_NAME).put(value, key);
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => resolve();
      });
    },

    async loadQueue() {
      try {
        const indexed = await Offline.idbGet(Offline.QUEUE_KEY);
        if (Array.isArray(indexed)) {
          state.offlineQueue = indexed;
          return;
        }
        const raw = localStorage.getItem(Offline.QUEUE_KEY);
        const arr = raw ? JSON.parse(raw) : [];
        state.offlineQueue = Array.isArray(arr) ? arr : [];
        if (state.offlineQueue.length) {
          await Offline.idbPut(Offline.QUEUE_KEY, state.offlineQueue);
        }
      } catch {
        state.offlineQueue = [];
      }
    },

    saveQueue() {
      try {
        localStorage.setItem(Offline.QUEUE_KEY, JSON.stringify(state.offlineQueue));
      } catch {
        // ignore quota errors
      }
      Offline.idbPut(Offline.QUEUE_KEY, state.offlineQueue).catch(() => {});
      Offline.renderStatusUI();
    },

    saveCatalogSnapshot(branchId, products) {
      try {
        localStorage.setItem(
          Offline.SNAP_KEY,
          JSON.stringify({ branchId, savedAt: new Date().toISOString(), products })
        );
      } catch {
        // ignore quota
      }
      Offline.idbPut(Offline.SNAP_KEY, { branchId, savedAt: new Date().toISOString(), products }).catch(() => {});
    },

    async loadCatalogSnapshot(branchId) {
      const indexed = await Offline.idbGet(Offline.SNAP_KEY);
      if (indexed && indexed.branchId === branchId && Array.isArray(indexed.products)) {
        return indexed;
      }
      try {
        const raw = localStorage.getItem(Offline.SNAP_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed && parsed.branchId === branchId && Array.isArray(parsed.products)) {
          return parsed;
        }
        return null;
      } catch {
        return null;
      }
    },

    clearOnLogout() {
      try {
        localStorage.removeItem(Offline.SNAP_KEY);
      } catch {
        // ignore
      }
    },

    queueSale(payload, totals) {
      const id = payload.clientMutationId || Utils.generateMutationId();
      const short = id.replace(/[^a-zA-Z0-9]/g, '').slice(-5).toUpperCase() || '00001';
      const now = new Date();
      const ref = `OFF-${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${short}`;
      const entry = {
        branchId: state.user?.branchId || 1,
        clientMutationId: id,
        offlineInvoiceRef: ref,
        createdAt: now.toISOString(),
        payload,
        totals,
        syncStatus: 'pending',
        syncError: '',
      };
      state.offlineQueue.push(entry);
      Offline.saveQueue();
      return entry;
    },

    async syncQueue() {
      if (!state.isOnline || state.isSyncingOffline || !state.user) return;
      const pending = state.offlineQueue.filter((q) => q.syncStatus === 'pending' && q.branchId === state.user.branchId);
      if (pending.length === 0) return;

      state.isSyncingOffline = true;
      Offline.renderStatusUI();
      let syncedCount = 0;

      for (const item of pending) {
        try {
          await API.request('/api/sales', {
            method: 'POST',
            body: JSON.stringify(item.payload),
          });
          item.syncStatus = 'synced';
          syncedCount++;
        } catch (err) {
          if (err.isNetworkError) break;
          if (err.status === 409 || err.status === 400 || err.status === 403) {
            item.syncStatus = 'conflict';
            item.syncError = err.message;
          }
        }
      }

      state.offlineQueue = state.offlineQueue.filter((q) => q.syncStatus !== 'synced');
      state.isSyncingOffline = false;
      Offline.saveQueue();

      if (syncedCount > 0) {
        UI.toast(`${syncedCount} transaksi offline berhasil disinkronkan.`);
        Pos.loadCatalog().catch(() => {});
      }
    },

    dismissConflict(clientMutationId) {
      state.offlineQueue = state.offlineQueue.filter((q) => q.clientMutationId !== clientMutationId);
      Offline.saveQueue();
      UI.toast('Antrean konflik dihapus.');
    },

    retryConflict(clientMutationId) {
      const target = state.offlineQueue.find((q) => q.clientMutationId === clientMutationId);
      if (target) {
        target.syncStatus = 'pending';
        target.syncError = '';
        Offline.saveQueue();
        Offline.syncQueue();
      }
    },

    renderStatusUI() {
      const dot = document.getElementById('mobile-net-badge');
      if (dot) {
        dot.className = `status-dot ${state.isOnline ? 'online' : 'offline'}`;
      }
      const widget = document.getElementById('sidebar-sync-widget');
      const pendingCount = state.offlineQueue.filter((q) => q.syncStatus === 'pending').length;
      const conflicts = state.offlineQueue.filter((q) => q.syncStatus === 'conflict');
      if (widget) {
        widget.innerHTML = `
          <div style="display:flex;align-items:center;gap:6px;">
            <span class="status-dot ${state.isOnline ? 'online' : 'offline'}"></span>
            <span>${state.isOnline ? 'Online' : 'Offline Mode'}</span>
          </div>
          ${
            pendingCount > 0
              ? `<button type="button" class="btn btn-sm btn-subtle" data-action="sync-offline">${state.isSyncingOffline ? 'Sync...' : `Sync (${pendingCount})`}</button>`
              : `<span class="text-muted">${conflicts.length ? `${conflicts.length} Konflik` : 'Tersinkron'}</span>`
          }
        `;
      }

      const banner = document.getElementById('offline-banner');
      if (!banner) return;
      if (conflicts.length > 0) {
        const first = conflicts[0];
        banner.className = 'offline-banner conflict no-print';
        banner.innerHTML = `
          <div>
            <strong>Konflik Sinkronisasi (${Utils.escapeHtml(first.offlineInvoiceRef)}):</strong>
            ${Utils.escapeHtml(first.syncError || 'Stok atau data berubah saat offline.')}
          </div>
          <div class="toolbar">
            <button type="button" class="btn btn-sm btn-outline" data-action="retry-conflict" data-id="${Utils.escapeHtml(first.clientMutationId)}">Coba Ulang</button>
            <button type="button" class="btn btn-sm btn-danger" data-action="dismiss-conflict" data-id="${Utils.escapeHtml(first.clientMutationId)}">Hapus Antrean</button>
          </div>
        `;
        banner.classList.remove('hidden');
      } else if (!state.isOnline || pendingCount > 0) {
        banner.className = 'offline-banner no-print';
        banner.innerHTML = `
          <div>
            ${
              !state.isOnline
                ? 'Perangkat sedang offline. Transaksi kasir tetap berjalan menggunakan katalog tersimpan dan masuk ke antrean sinkronisasi.'
                : `${pendingCount} transaksi offline menunggu sinkronisasi ke server.`
            }
          </div>
          ${
            state.isOnline && pendingCount > 0
              ? `<button type="button" class="btn btn-sm btn-primary" data-action="sync-offline">Sinkronkan Sekarang</button>`
              : ''
          }
        `;
        banner.classList.remove('hidden');
      } else {
        banner.classList.add('hidden');
        banner.innerHTML = '';
      }
    },
  };

  // ---------------------------------------------------------------------------
  // AUTHENTICATION
  // ---------------------------------------------------------------------------
  const Auth = {
    initialOwnerClaimAllowed: false,
    magicLinkEnabled: false,
    magicOwnerBootstrapEnabled: false,

    async bootstrap() {
      await Offline.loadQueue();
      const loader = document.getElementById('boot-loader');
      let directAccessDetected = false;
      try {
        let status = await API.request('/api/auth/status');
        directAccessDetected = status.authMode === 'disabled';
        if (directAccessDetected && status.needsDeviceIdentity) {
          DeviceIdentity.get();
          status = await API.request('/api/auth/status', { includeDeviceIdentity: true });
        }
        Auth.applyPublicBrand(status);
        if (status.authMode === 'disabled' && status.actor?.kind === 'device' && status.authenticated === false) {
          await Auth.onDirectAccess(status.actor, status.settings);
        } else if (status.authenticated && status.user) {
          await Auth.onLoginSuccess(status.user, status.settings);
        } else {
          Auth.showAuthScreen(
            Boolean(status.needsInitialSetup),
            Boolean(status.magicLinkEnabled),
            Boolean(status.magicOwnerBootstrapEnabled)
          );
        }
      } catch (err) {
        if (directAccessDetected || err.authMode === 'disabled') {
          Auth.showDirectAccessError(err.message);
        } else {
          Auth.showAuthScreen(false, false, false);
        }
      } finally {
        loader.classList.add('hidden');
      }
    },

    applyPublicBrand(status) {
      if (!status) return;
      UI.applyThemeColor(status.primaryColor);
      const appEl = document.getElementById('auth-app-name');
      const storeEl = document.getElementById('auth-store-name');
      const logoEl = document.getElementById('auth-logo-img');
      if (appEl && status.appName) appEl.textContent = status.appName;
      if (storeEl && status.storeName) storeEl.textContent = status.storeName;
      if (logoEl && status.logoUrl) {
        logoEl.src = status.logoUrl;
        logoEl.onerror = () => { logoEl.src = '/icon.svg'; };
      }
    },

    showAuthScreen(allowClaim, magicLinkEnabled = false, magicOwnerBootstrapEnabled = false) {
      state.user = null;
      state.directAccess = false;
      document.getElementById('app-shell').classList.add('hidden');
      document.getElementById('auth-screen').classList.remove('hidden');
      document.getElementById('direct-access-error')?.classList.add('hidden');
      Auth.initialOwnerClaimAllowed = allowClaim;
      Auth.magicLinkEnabled = magicLinkEnabled;
      Auth.magicOwnerBootstrapEnabled = magicOwnerBootstrapEnabled;
      document.getElementById('auth-tabs').classList.remove('hidden');
      Auth.switchAuthTab(allowClaim ? 'signup' : 'login');
    },

    showDirectAccessError(message) {
      state.user = null;
      state.directAccess = true;
      document.getElementById('app-shell').classList.add('hidden');
      document.getElementById('auth-screen').classList.remove('hidden');
      document.getElementById('auth-tabs')?.classList.add('hidden');
      document.getElementById('login-form')?.classList.add('hidden');
      document.getElementById('claim-form')?.classList.add('hidden');
      document.getElementById('signup-info')?.classList.add('hidden');
      document.getElementById('magic-link-form')?.classList.add('hidden');
      const errorBox = document.getElementById('direct-access-error');
      const errorMessage = document.getElementById('direct-access-error-message');
      if (errorMessage) errorMessage.textContent = message || 'Akses perangkat Edge tidak dapat disiapkan.';
      errorBox?.classList.remove('hidden');
      document.getElementById('direct-access-retry')?.addEventListener('click', () => location.reload(), { once: true });
    },

    switchAuthTab(tab) {
      const loginForm = document.getElementById('login-form');
      const claimForm = document.getElementById('claim-form');
      const signupInfo = document.getElementById('signup-info');
      const magicLinkForm = document.getElementById('magic-link-form');
      const magicLinkNameField = document.getElementById('magic-link-name-field');
      const magicLinkName = document.getElementById('magic-link-name');
      const btnLogin = document.getElementById('tab-btn-login');
      const btnSignup = document.getElementById('tab-btn-signup');
      const isSignup = tab === 'signup';
      const showMagicLink = Auth.magicLinkEnabled && (!isSignup || (Auth.initialOwnerClaimAllowed && Auth.magicOwnerBootstrapEnabled));
      const showClaim = isSignup && Auth.initialOwnerClaimAllowed && !Auth.magicOwnerBootstrapEnabled;
      const showMagicLinkName = Auth.initialOwnerClaimAllowed && Auth.magicOwnerBootstrapEnabled;

      loginForm.classList.toggle('hidden', isSignup);
      claimForm.classList.toggle('hidden', !showClaim);
      signupInfo.classList.toggle('hidden', !isSignup || showClaim || showMagicLink);
      magicLinkForm.classList.toggle('hidden', !showMagicLink);
      magicLinkNameField.classList.toggle('hidden', !showMagicLinkName);
      magicLinkName.required = showMagicLinkName;
      btnLogin?.classList.toggle('active', !isSignup);
      btnSignup?.classList.toggle('active', isSignup);
      btnLogin?.setAttribute('aria-selected', String(!isSignup));
      btnSignup?.setAttribute('aria-selected', String(isSignup));
    },

    async submitMagicLinkRequest(e) {
      e.preventDefault();
      const feedback = document.getElementById('magic-link-feedback');
      const btn = document.getElementById('magic-link-submit-btn');
      feedback.classList.add('hidden');
      btn.disabled = true;
      btn.textContent = 'Mengirim...';
      try {
        const result = await API.request('/api/auth/magic-link/request', {
          method: 'POST',
          body: JSON.stringify({
            email: document.getElementById('magic-link-email').value.trim(),
            name: document.getElementById('magic-link-name').value.trim(),
          }),
        });
        feedback.textContent = result.message;
        feedback.classList.remove('hidden', 'alert-danger');
        feedback.classList.add('alert-info');
      } catch (err) {
        feedback.textContent = err.message;
        feedback.classList.remove('hidden', 'alert-info');
        feedback.classList.add('alert-danger');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Kirim tautan masuk';
      }
    },

    async submitLogin(e) {
      e.preventDefault();
      const errBox = document.getElementById('login-error');
      const btn = document.getElementById('login-submit-btn');
      errBox.classList.add('hidden');
      const identifier = document.getElementById('login-identifier').value.trim();
      const password = document.getElementById('login-password').value;
      btn.disabled = true;
      btn.textContent = 'Memeriksa...';
      try {
        const res = await API.request('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ identifier, password }),
        });
        document.getElementById('login-password').value = '';
        await Auth.onLoginSuccess(res.user, res.settings);
      } catch (err) {
        errBox.textContent = err.message;
        errBox.classList.remove('hidden');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Masuk Sistem';
      }
    },

    async submitClaim(e) {
      e.preventDefault();
      const errBox = document.getElementById('claim-error');
      const btn = document.getElementById('claim-submit-btn');
      errBox.classList.add('hidden');
      const name = document.getElementById('claim-name').value.trim();
      const email = document.getElementById('claim-email').value.trim();
      const password = document.getElementById('claim-password').value;
      const passcode = document.getElementById('claim-passcode').value;
      btn.disabled = true;
      btn.textContent = 'Menyiapkan Owner...';
      try {
        const res = await API.request('/api/auth/claim-owner', {
          method: 'POST',
          body: JSON.stringify({ name, email, password, passcode }),
        });
        document.getElementById('claim-password').value = '';
        document.getElementById('claim-passcode').value = '';
        await Auth.onLoginSuccess(res.user, res.settings);
        UI.toast('Akun Owner pertama berhasil diaktifkan.');
      } catch (err) {
        errBox.textContent = err.message;
        errBox.classList.remove('hidden');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Buat Akun Owner & Mulai';
      }
    },

    async onLoginSuccess(user, settings) {
      state.directAccess = false;
      await Auth.enterApp(user, settings);
    },

    async onDirectAccess(actor, settings) {
      state.directAccess = true;
      await Auth.enterApp(actor, settings);
      await Auth.registerDevice();
      if (Auth.deviceHeartbeat) clearInterval(Auth.deviceHeartbeat);
      Auth.deviceHeartbeat = setInterval(() => {
        Auth.registerDevice();
      }, 5 * 60 * 1000);
    },

    async enterApp(actor, settings) {
      state.user = actor;
      state.settings = settings;
      state.ownerBranchFilter = '';
      document.getElementById('auth-screen').classList.add('hidden');
      document.getElementById('app-shell').classList.remove('hidden');
      await Auth.loadAppContext();
      const startView = Utils.hasPerm('pos.sell') ? 'pos' : Navigation.getAvailableNav()[0]?.id || 'dashboard';
      Navigation.switchView(startView);
      Offline.renderStatusUI();
      Offline.syncQueue().catch(() => {});
    },

    deviceHeartbeat: null,
    deviceRegistrationWarningShown: false,

    async registerDevice() {
      try {
        await API.request('/api/devices/register', { method: 'POST' });
        Auth.deviceRegistrationWarningShown = false;
      } catch (err) {
        if (!Auth.deviceRegistrationWarningShown) {
          UI.toast(`Pendaftaran perangkat gagal: ${err.message}`, 'warn');
          Auth.deviceRegistrationWarningShown = true;
        }
      }
    },

    async loadAppContext() {
      try {
        const res = await API.request('/api/settings');
        state.settings = res.settings || state.settings;
        state.categories = res.categories || [];
        state.units = res.units || [];
        state.branches = res.branches || [];
      } catch {
        // offline fallback
      }
      Navigation.renderChrome();
    },

    async logout() {
      if (Auth.deviceHeartbeat) clearInterval(Auth.deviceHeartbeat);
      Auth.deviceHeartbeat = null;
      try {
        await API.request('/api/auth/logout', { method: 'POST' });
      } catch {
        // ignore network failure
      }
      Offline.clearOnLogout();
      state.cart = [];
      state.posProducts = [];
      state.ownerBranchFilter = '';
      Auth.showAuthScreen(false);
      UI.toast('Anda telah keluar dari sesi.');
    },

    handleSessionExpired() {
      state.ownerBranchFilter = '';
      UI.toast('Sesi Anda telah berakhir. Silakan masuk ulang.', 'warn');
      Auth.showAuthScreen(false);
    },
  };

  // ---------------------------------------------------------------------------
  // NAVIGATION & CHROME
  // ---------------------------------------------------------------------------
  const Navigation = {
    getAvailableNav() {
      const items = [
        { id: 'pos', label: 'Kasir POS', shortLabel: 'Kasir', icon: 'pos', show: Utils.hasPerm('pos.sell') },
        { id: 'dashboard', label: 'Dashboard', shortLabel: 'Dashboard', icon: 'dashboard', show: Utils.hasPerm('finance.view') },
        { id: 'catalog', label: 'Katalog & Stok', shortLabel: 'Produk', icon: 'catalog', show: Utils.hasAnyPerm(['catalog.view', 'catalog.manage', 'stock.adjust']) },
        { id: 'finance', label: 'Keuangan & Laba', shortLabel: 'Keuangan', icon: 'finance', show: Utils.hasAnyPerm(['finance.view', 'finance.manage']) },
        { id: 'transactions', label: 'Riwayat Transaksi', shortLabel: 'Riwayat', icon: 'transactions', show: Utils.hasAnyPerm(['pos.sell', 'finance.view', 'pos.void_sale', 'pos.refund']) },
        { id: 'users', label: 'Pengguna & Audit', shortLabel: 'Pengguna', icon: 'users', show: Utils.hasAnyPerm(['users.manage', 'audit.view']) },
        { id: 'settings', label: 'Pengaturan & Panduan', shortLabel: 'Atur', icon: 'settings', show: true },
      ];
      return items.filter((i) => i.show);
    },

    renderChrome() {
      const s = state.settings || {};
      const u = state.user || {};
      UI.applyThemeColor(s.primaryColor);
      document.title = `${s.appName || 'KasirKita POS'} — ${s.storeName || 'Toko'}`;

      const logoUrl = s.logoUrl || '/icon.svg';
      for (const id of ['sidebar-logo', 'mobile-logo']) {
        const img = document.getElementById(id);
        if (img) {
          img.src = logoUrl;
          img.onerror = () => { img.src = '/icon.svg'; };
        }
      }

      document.getElementById('sidebar-app-name').textContent = s.appName || 'KasirKita POS';
      document.getElementById('sidebar-store-name').textContent = s.storeName || 'Toko Nusantara';
      document.getElementById('mobile-store-name').textContent = s.storeName || 'Toko Nusantara';
      document.getElementById('mobile-branch-name').textContent = u.branchName || 'Cabang Utama';

      document.getElementById('sidebar-user-avatar').textContent = (u.name || 'U').slice(0, 1).toUpperCase();
      document.getElementById('sidebar-user-name').textContent = u.name || 'Pengguna';
      document.getElementById('sidebar-user-role').textContent = u.roleName || u.roleCode || '';
      document.getElementById('drawer-user-name').textContent = u.name || 'Pengguna';
      document.getElementById('drawer-user-role').textContent = `${u.roleName || ''} · ${u.branchName || ''}`;
      document.getElementById('btn-device-rename-desktop')?.classList.toggle('hidden', u.kind !== 'device');
      document.getElementById('btn-device-rename-mobile')?.classList.toggle('hidden', u.kind !== 'device');
      document.getElementById('btn-logout-desktop')?.classList.toggle('hidden', u.kind === 'device');
      document.getElementById('btn-logout-mobile')?.classList.toggle('hidden', u.kind === 'device');

      // Branch Switcher
      const switcher = document.getElementById('branch-switcher');
      const staticBranch = document.getElementById('branch-static-name');
      const drawerBranch = document.getElementById('drawer-branch-box');
      if (u.roleCode === 'OWNER' && state.branches.length > 0) {
        switcher.classList.remove('hidden');
        staticBranch.classList.add('hidden');
        const optionsHtml = state.branches
          .map(
            (b) =>
              `<option value="${b.id}" ${b.id === u.branchId ? 'selected' : ''}>${Utils.escapeHtml(b.name)} (${Utils.escapeHtml(b.code)})</option>`
          )
          .join('');
        switcher.innerHTML = optionsHtml;
        drawerBranch.innerHTML = `<label class="branch-label">Cabang Aktif</label><select class="branch-select" data-action="switch-branch">${optionsHtml}</select>`;
      } else {
        switcher.classList.add('hidden');
        staticBranch.classList.remove('hidden');
        staticBranch.textContent = u.branchName || 'Cabang Utama';
        drawerBranch.innerHTML = `<span class="branch-label">Cabang Aktif</span><div class="branch-static">${Utils.escapeHtml(u.branchName || 'Cabang Utama')}</div>`;
      }

      // Render nav links
      const navItems = Navigation.getAvailableNav();
      const navHtml = navItems
        .map(
          (n) => `
          <button type="button" class="nav-item ${state.currentView === n.id ? 'active' : ''}" data-nav="${n.id}">
            ${Utils.icon(n.icon)}
            <span>${Utils.escapeHtml(n.label)}</span>
          </button>`
        )
        .join('');
      document.getElementById('sidebar-nav').innerHTML = navHtml;
      document.getElementById('drawer-nav').innerHTML = navHtml;

      // Mobile bottom bar (max 4 primary tabs + Menu)
      const mobilePrimary = navItems.slice(0, 4);
      const bottomEl = document.getElementById('mobile-bottom-nav');
      bottomEl.innerHTML =
        mobilePrimary
          .map(
            (n) => `
            <button type="button" class="bottom-nav-btn ${state.currentView === n.id ? 'active' : ''}" data-nav="${n.id}">
              ${Utils.icon(n.icon)}
              <span>${Utils.escapeHtml(n.shortLabel)}</span>
            </button>`
          )
          .join('') +
        `<button type="button" class="bottom-nav-btn" data-action="open-drawer">
          ${Utils.icon('settings')}
          <span>Lainnya</span>
        </button>`;
    },

    switchView(viewId) {
      const allowed = Navigation.getAvailableNav().map((n) => n.id);
      if (!allowed.includes(viewId)) {
        viewId = allowed[0] || 'settings';
      }
      state.currentView = viewId;
      state.mobileCartOpen = false;
      Navigation.closeDrawer();

      document.querySelectorAll('.view-section').forEach((el) => {
        el.classList.toggle('hidden', el.dataset.view !== viewId);
      });
      Navigation.renderChrome();

      if (viewId === 'pos') Pos.enter();
      else if (viewId === 'dashboard') Dashboard.load();
      else if (viewId === 'catalog') Catalog.enter();
      else if (viewId === 'finance') Finance.load();
      else if (viewId === 'transactions') Transactions.load();
      else if (viewId === 'users') UsersAudit.load();
      else if (viewId === 'settings') Settings.render();
    },

    async switchBranch(branchId) {
      try {
        const res = await API.request('/api/branches/switch', {
          method: 'POST',
          body: JSON.stringify({ branchId: Number(branchId) }),
        });
        state.user = res.user;
        state.settings = res.settings;
        state.cart = [];
        await Auth.loadAppContext();
        Navigation.switchView(state.currentView);
        UI.toast(`Beralih ke cabang: ${res.user.branchName}`);
      } catch (err) {
        UI.toast(err.message, 'error');
        Navigation.renderChrome();
      }
    },

    getOwnerBranchFilterLabel() {
      if (state.user?.roleCode !== 'OWNER') {
        return state.user?.branchName || 'Cabang Utama';
      }
      if (!state.ownerBranchFilter) {
        return 'Gabungan Seluruh Cabang';
      }
      const match = state.branches.find((b) => String(b.id) === String(state.ownerBranchFilter));
      return match ? `${match.name} (${match.code})` : (state.user?.branchName || 'Cabang Terpilih');
    },

    renderOwnerBranchFilter(elementId = 'owner-branch-filter') {
      if (state.user?.roleCode !== 'OWNER' || !state.branches.length) return '';
      return `
        <select id="${elementId}" class="select" style="width:auto;" aria-label="Filter Cabang Laporan">
          <option value="" ${!state.ownerBranchFilter ? 'selected' : ''}>Semua Cabang (Gabungan)</option>
          ${state.branches
            .map(
              (b) =>
                `<option value="${b.id}" ${String(state.ownerBranchFilter) === String(b.id) ? 'selected' : ''}>${Utils.escapeHtml(b.name)} (${Utils.escapeHtml(b.code)})</option>`
            )
            .join('')}
        </select>
      `;
    },

    bindOwnerBranchFilter(elementId, reloadFn) {
      document.getElementById(elementId)?.addEventListener('change', (e) => {
        state.ownerBranchFilter = e.target.value || '';
        state.txPage = 1;
        reloadFn();
      });
    },

    openDrawer() {
      document.getElementById('mobile-drawer-backdrop').classList.remove('hidden');
      document.getElementById('mobile-drawer').classList.remove('hidden');
    },

    closeDrawer() {
      document.getElementById('mobile-drawer-backdrop').classList.add('hidden');
      document.getElementById('mobile-drawer').classList.add('hidden');
    },

    updatePwaButtons() {
      const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
      const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
      const showBtn = !isStandalone && (Boolean(state.deferredInstallPrompt) || isIos);
      for (const id of ['sidebar-pwa-install', 'drawer-pwa-install']) {
        const btn = document.getElementById(id);
        if (btn) btn.classList.toggle('hidden', !showBtn);
      }
    },

    async promptPwaInstall() {
      if (state.deferredInstallPrompt) {
        state.deferredInstallPrompt.prompt();
        const choice = await state.deferredInstallPrompt.userChoice;
        if (choice?.outcome === 'accepted') {
          state.deferredInstallPrompt = null;
          Navigation.updatePwaButtons();
        }
      } else {
        UI.openModal(
          'Pasang Aplikasi di Layar Utama',
          `
          <p>Untuk memasang <strong>KasirKita POS</strong> di perangkat Anda:</p>
          <ol style="padding-left:18px;line-height:1.6;">
            <li>Pada Safari iOS/iPadOS, ketuk tombol <strong>Bagikan (Share)</strong>.</li>
            <li>Pilih menu <strong>Tambahkan ke Layar Utama (Add to Home Screen)</strong>.</li>
            <li>Pada Chrome Android/Desktop, gunakan ikon <strong>Instal Aplikasi</strong> di bilah alamat.</li>
          </ol>
          <div style="margin-top:14px;text-align:right;">
            <button type="button" class="btn btn-primary" data-action="close-modal">Mengerti</button>
          </div>
          `
        );
      }
    },
  };

  // ---------------------------------------------------------------------------
  // BARCODE SCANNER (CAMERA + WEDGE + BIND UNKNOWN)
  // ---------------------------------------------------------------------------
  const BarcodeScanner = {
    openCameraModal() {
      UI.openModal(
        'Scan Barcode & QR Code Barang',
        `
        <div id="kasirkita-qr-reader" class="scanner-box"></div>
        <div id="scanner-status-msg" class="alert alert-info">Menyiapkan kamera... Arahkan barcode ke kotak pemindaian.</div>
        <div id="scanner-camera-select-wrap" class="field hidden">
          <label for="scanner-camera-select">Pilih Kamera</label>
          <select id="scanner-camera-select"></select>
        </div>
        <form id="manual-barcode-form" style="display:flex;gap:8px;">
          <input id="manual-barcode-input" class="input" type="text" placeholder="Atau ketik kode barcode/SKU manual lalu Enter" autocomplete="off" />
          <button type="submit" class="btn btn-primary">Cari</button>
        </form>
        `
      );

      document.getElementById('manual-barcode-form')?.addEventListener('submit', (e) => {
        e.preventDefault();
        const code = document.getElementById('manual-barcode-input').value.trim();
        if (code) {
          UI.closeModal();
          Pos.handleBarcodeScan(code);
        }
      });

      BarcodeScanner.startCamera();
    },

    async startCamera(preferredCameraId) {
      const statusEl = document.getElementById('scanner-status-msg');
      const selectWrap = document.getElementById('scanner-camera-select-wrap');
      const selectEl = document.getElementById('scanner-camera-select');

      if (!window.Html5Qrcode) {
        if (statusEl) {
          statusEl.className = 'alert alert-amber';
          statusEl.textContent = 'Pustaka kamera tidak tersedia. Gunakan input manual atau scanner USB/Bluetooth.';
        }
        return;
      }

      if (!window.isSecureContext && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
        if (statusEl) {
          statusEl.className = 'alert alert-amber';
          statusEl.textContent = 'Akses kamera memerlukan koneksi HTTPS. Gunakan input kode manual atau scanner USB/Bluetooth.';
        }
        return;
      }

      try {
        const cameras = await window.Html5Qrcode.getCameras();
        if (!cameras || cameras.length === 0) {
          if (statusEl) {
            statusEl.className = 'alert alert-amber';
            statusEl.textContent = 'Tidak ada kamera terdeteksi pada perangkat ini. Gunakan scanner USB atau ketik kode manual.';
          }
          return;
        }

        if (cameras.length > 1 && selectWrap && selectEl) {
          selectWrap.classList.remove('hidden');
          selectEl.innerHTML = cameras
            .map((c, idx) => `<option value="${Utils.escapeHtml(c.id)}">${Utils.escapeHtml(c.label || `Kamera ${idx + 1}`)}</option>`)
            .join('');
        }

        const rear = cameras.find((c) => /back|rear|belakang|environment/i.test(c.label || ''));
        const chosenId = preferredCameraId || (rear ? rear.id : cameras[0].id);
        if (selectEl) selectEl.value = chosenId;

        await BarcodeScanner.stopCamera();
        const scanner = new window.Html5Qrcode('kasirkita-qr-reader');
        state.activeScannerInstance = scanner;

        await scanner.start(
          chosenId,
          { fps: 10, qrbox: { width: 240, height: 150 } },
          (decodedText) => {
            const now = Date.now();
            if (decodedText === state.lastScanCode && now - state.lastScanTime < 1800) {
              return;
            }
            state.lastScanCode = decodedText;
            state.lastScanTime = now;
            Utils.playBeep();
            UI.closeModal();
            Pos.handleBarcodeScan(decodedText);
          },
          () => {}
        );

        if (statusEl) {
          statusEl.className = 'alert alert-info';
          statusEl.textContent = 'Kamera aktif. Arahkan kode barcode/QR ke tengah frame.';
        }

        if (selectEl) {
          selectEl.onchange = () => BarcodeScanner.startCamera(selectEl.value);
        }
      } catch (err) {
        if (statusEl) {
          statusEl.className = 'alert alert-danger';
          statusEl.textContent = 'Izin kamera ditolak atau kamera sedang dipakai aplikasi lain. Gunakan input manual di bawah.';
        }
      }
    },

    async stopCamera() {
      if (state.activeScannerInstance) {
        try {
          if (state.activeScannerInstance.isScanning) {
            await state.activeScannerInstance.stop();
          }
          await state.activeScannerInstance.clear();
        } catch {
          // ignore cleanup errors
        }
        state.activeScannerInstance = null;
      }
    },
  };

  // Global USB/Bluetooth HID keyboard-wedge barcode listener on POS view
  let wedgeBuffer = '';
  let wedgeLastTime = 0;
  document.addEventListener('keydown', (e) => {
    if (!state.user || state.currentView !== 'pos') return;
    if (!document.getElementById('modal-root')?.classList.contains('hidden')) return;
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : '';
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return;

    const now = Date.now();
    if (now - wedgeLastTime > 120) wedgeBuffer = '';
    wedgeLastTime = now;

    if (e.key === 'Enter') {
      if (wedgeBuffer.length >= 4) {
        e.preventDefault();
        const code = wedgeBuffer;
        wedgeBuffer = '';
        Utils.playBeep();
        Pos.handleBarcodeScan(code);
      } else {
        wedgeBuffer = '';
      }
      return;
    }

    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      wedgeBuffer += e.key;
    }
  });

  // ---------------------------------------------------------------------------
  // POS CASHIER MODULE
  // ---------------------------------------------------------------------------
  const Pos = {
    async enter() {
      Pos.render();
      await Pos.loadCatalog();
    },

    async loadCatalog() {
      try {
        const res = await API.request('/api/products?status=active');
        state.posProducts = res.products || [];
        if (state.user?.branchId) {
          Offline.saveCatalogSnapshot(state.user.branchId, state.posProducts);
        }
      } catch (err) {
        const snap = state.user?.branchId ? await Offline.loadCatalogSnapshot(state.user.branchId) : null;
        if (snap) {
          state.posProducts = snap.products;
          UI.toast('Memuat katalog dari cache offline lokal.', 'warn');
        } else {
          UI.toast(err.message, 'error');
        }
      }
      Pos.render();
    },

    getFilteredProducts() {
      const q = state.posSearch.trim().toLowerCase();
      return state.posProducts.filter((p) => {
        if (!p.isActive || p.isArchived) return false;
        if (state.posCategoryId !== 'ALL' && String(p.categoryId) !== String(state.posCategoryId)) return false;
        if (!q) return true;
        return (
          p.name.toLowerCase().includes(q) ||
          p.sku.toLowerCase().includes(q) ||
          (p.brand || '').toLowerCase().includes(q) ||
          (p.barcodes || []).some((b) => b.barcode.toLowerCase().includes(q)) ||
          (p.variants || []).some((v) => v.sku.toLowerCase().includes(q) || v.name.toLowerCase().includes(q))
        );
      });
    },

    getCartTotals() {
      const s = state.settings || {};
      return Utils.calculateCartTotals(
        state.cart,
        { type: state.cartDiscountType, value: state.cartDiscountValue },
        state.additionalFee,
        { enabled: Boolean(s.taxEnabled), rate: Number(s.taxRate) || 0 }
      );
    },

    render() {
      const root = document.getElementById('view-pos');
      if (!root) return;
      const prodCats = state.categories.filter((c) => c.type === 'product' && c.isActive);
      const filtered = Pos.getFilteredProducts();
      const totals = Pos.getCartTotals();
      const s = state.settings || {};
      const canEditPrice = Utils.hasPerm('pos.edit_price');
      const canDiscount = Utils.hasPerm('pos.discount');

      root.innerHTML = `
        <div class="pos-layout">
          <div class="pos-catalog-col">
            <div class="page-header" style="margin-bottom:12px;">
              <div>
                <h1 class="page-title">Kasir Penjualan</h1>
                <p class="page-sub">Ketuk produk atau pindai barcode/QR untuk menambahkan ke keranjang.</p>
              </div>
              <div class="toolbar">
                <button type="button" class="btn btn-outline" data-action="open-scanner">
                  ${Utils.icon('scan')} <span>Scan Kamera / Barcode</span>
                </button>
              </div>
            </div>

            <div class="pos-search-bar">
              <input
                id="pos-search-input"
                class="pos-search-input"
                type="search"
                value="${Utils.escapeHtml(state.posSearch)}"
                placeholder="Cari nama produk, SKU, atau scan barcode lalu tekan Enter..."
                autocomplete="off"
              />
            </div>

            <div class="pos-cat-bar" role="tablist" aria-label="Kategori Produk">
              <button type="button" class="tab-btn ${state.posCategoryId === 'ALL' ? 'active' : ''}" data-pos-cat="ALL">Semua (${state.posProducts.filter((p) => p.isActive).length})</button>
              ${prodCats
                .map(
                  (c) =>
                    `<button type="button" class="tab-btn ${String(state.posCategoryId) === String(c.id) ? 'active' : ''}" data-pos-cat="${c.id}">${Utils.escapeHtml(c.name)}</button>`
                )
                .join('')}
            </div>

            <div class="pos-product-grid" data-testid="pos-product-grid">
              ${
                filtered.length === 0
                  ? `<div class="card" style="grid-column:1/-1;text-align:center;padding:36px 16px;color:var(--muted);">Produk tidak ditemukan untuk pencarian "${Utils.escapeHtml(state.posSearch)}".</div>`
                  : filtered
                      .map((p) => {
                        const isOut = p.stock <= 0;
                        const isLow = p.stock > 0 && p.stock <= p.minStock;
                        const stockCls = isOut ? 'empty' : isLow ? 'low' : '';
                        return `
                          <button
                            type="button"
                            class="prod-card ${isOut ? 'out-of-stock' : ''}"
                            ${isOut ? 'disabled' : ''}
                            data-pos-add="${p.id}"
                          >
                            <div class="prod-thumb">
                              ${
                                p.imageUrl
                                  ? `<img src="${Utils.escapeHtml(p.imageUrl)}" alt="${Utils.escapeHtml(p.name)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';" />
                                     <div class="prod-thumb-fallback" style="display:none;">${Utils.icon('box')}<span>${Utils.escapeHtml(p.sku.slice(0, 8))}</span></div>`
                                  : `<div class="prod-thumb-fallback">${Utils.icon('box')}<span>${Utils.escapeHtml(p.sku.slice(0, 10))}</span></div>`
                              }
                              <span class="prod-stock-badge ${stockCls}">${isOut ? 'Habis' : `Stok ${p.stock}`}</span>
                            </div>
                            <div class="prod-body">
                              <div class="prod-sku">${Utils.escapeHtml(p.sku)}${p.variants?.length ? ` · ${p.variants.length} Varian` : ''}</div>
                              <div class="prod-name">${Utils.escapeHtml(p.name)}</div>
                              <div class="prod-price-row">
                                <span class="prod-price">${Utils.formatIDR(p.sellPrice)}</span>
                                <span class="text-muted" style="font-size:11px;">/${Utils.escapeHtml(p.unitSymbol || 'pcs')}</span>
                              </div>
                            </div>
                          </button>
                        `;
                      })
                      .join('')
              }
            </div>
          </div>

          <aside class="pos-cart-panel ${state.mobileCartOpen ? 'mobile-sheet-open' : ''}" data-testid="pos-cart-panel" aria-label="Keranjang Belanja">
            <div class="cart-header">
              <div>
                <div class="fw-700" style="font-size:15px;">Keranjang (${totals.itemCount} item)</div>
                <div class="text-muted" style="font-size:11px;">${Utils.escapeHtml(state.user?.branchName || 'Cabang Utama')}</div>
              </div>
              <div class="toolbar">
                ${state.cart.length ? `<button type="button" class="btn btn-sm btn-danger-outline" data-action="clear-cart">Kosongkan</button>` : ''}
                ${state.mobileCartOpen ? `<button type="button" class="btn btn-sm btn-outline" data-action="close-mobile-cart">Tutup</button>` : ''}
              </div>
            </div>

            <div class="cart-items-list">
              ${
                state.cart.length === 0
                  ? `<div class="cart-empty">Belum ada barang di keranjang.<br>Ketuk produk di sebelah kiri atau scan barcode untuk memulai transaksi.</div>`
                  : state.cart
                      .map((item, idx) => {
                        const lineNet = Math.max(0, item.unitPrice * item.qty - item.discountAmount);
                        return `
                          <div class="cart-item">
                            <div class="cart-item-top">
                              <div style="min-width:0;">
                                <div class="cart-item-title">${Utils.escapeHtml(item.productName)}${item.variantName ? ` — ${Utils.escapeHtml(item.variantName)}` : ''}</div>
                                <div class="cart-item-sub mono">${Utils.escapeHtml(item.sku)} · Maks ${item.maxStock}</div>
                              </div>
                              <button type="button" class="btn-icon danger" style="min-width:28px;min-height:28px;" data-cart-remove="${idx}" aria-label="Hapus item">✕</button>
                            </div>
                            <div class="cart-item-controls">
                              <div class="qty-stepper">
                                <button type="button" data-cart-dec="${idx}" aria-label="Kurangi">-</button>
                                <span>${item.qty}</span>
                                <button type="button" data-cart-inc="${idx}" aria-label="Tambah">+</button>
                              </div>
                              <div class="fw-700 tabular">${Utils.formatIDR(lineNet)}</div>
                            </div>
                            ${
                              canEditPrice || (canDiscount && s.allowItemDiscount !== false)
                                ? `<div class="cart-inline-inputs">
                                    ${
                                      canEditPrice
                                        ? `<label style="font-size:10px;color:var(--muted);">Harga Satuan
                                             <input type="number" min="0" class="cart-mini-input tabular" data-cart-price="${idx}" value="${item.unitPrice}" />
                                           </label>`
                                        : '<div></div>'
                                    }
                                    ${
                                      canDiscount && s.allowItemDiscount !== false
                                        ? `<label style="font-size:10px;color:var(--muted);">Diskon Item (Rp)
                                             <input type="number" min="0" max="${item.unitPrice * item.qty}" class="cart-mini-input tabular" data-cart-disc="${idx}" value="${item.discountAmount}" />
                                           </label>`
                                        : '<div></div>'
                                    }
                                  </div>`
                                : ''
                            }
                          </div>
                        `;
                      })
                      .join('')
              }
            </div>

            <div class="cart-footer">
              <div class="grid-form-2" style="gap:6px;margin-bottom:8px;">
                <input id="pos-customer-name" class="input" style="min-height:32px;font-size:12px;" type="text" value="${Utils.escapeHtml(state.customerName)}" placeholder="Nama Pelanggan" />
                <input id="pos-sale-notes" class="input" style="min-height:32px;font-size:12px;" type="text" value="${Utils.escapeHtml(state.saleNotes)}" placeholder="Catatan nota (opsional)" />
              </div>

              ${
                canDiscount && s.allowCartDiscount !== false
                  ? `<div style="display:grid;grid-template-columns:80px 1fr 1fr;gap:6px;margin-bottom:8px;">
                       <select id="pos-disc-type" class="select" style="min-height:32px;font-size:12px;" aria-label="Tipe diskon">
                         <option value="fixed" ${state.cartDiscountType === 'fixed' ? 'selected' : ''}>Rp</option>
                         <option value="percent" ${state.cartDiscountType === 'percent' ? 'selected' : ''}>%</option>
                       </select>
                       <input id="pos-disc-val" class="input tabular" style="min-height:32px;font-size:12px;" type="number" min="0" value="${state.cartDiscountValue || ''}" placeholder="Diskon total" />
                       <input id="pos-add-fee" class="input tabular" style="min-height:32px;font-size:12px;" type="number" min="0" value="${state.additionalFee || ''}" placeholder="Biaya lain" />
                     </div>`
                  : ''
              }

              <div class="cart-summary-lines tabular">
                <div class="summary-row"><span class="text-muted">Subtotal</span><span>${Utils.formatIDR(totals.subtotal)}</span></div>
                ${totals.itemDiscountTotal > 0 ? `<div class="summary-row text-danger"><span>Diskon Item</span><span>-${Utils.formatIDR(totals.itemDiscountTotal)}</span></div>` : ''}
                ${totals.cartDiscountAmount > 0 ? `<div class="summary-row text-danger"><span>Diskon Keranjang</span><span>-${Utils.formatIDR(totals.cartDiscountAmount)}</span></div>` : ''}
                ${state.additionalFee > 0 ? `<div class="summary-row"><span>Biaya Tambahan</span><span>${Utils.formatIDR(state.additionalFee)}</span></div>` : ''}
                ${
                  s.taxEnabled
                    ? `<div class="summary-row"><span>${Utils.escapeHtml(s.taxName || 'PPN')} (${Number(s.taxRate) || 0}%)</span><span>${Utils.formatIDR(totals.taxAmount)}</span></div>`
                    : ''
                }
                <div class="summary-row grand">
                  <span>Total Bayar</span>
                  <span class="text-brand">${Utils.formatIDR(totals.grandTotal)}</span>
                </div>
              </div>

              <button
                type="button"
                id="btn-pos-checkout"
                class="btn btn-primary btn-lg btn-block"
                data-action="open-checkout"
                ${state.cart.length === 0 ? 'disabled' : ''}
              >
                Bayar / Checkout (${Utils.formatIDR(totals.grandTotal)})
              </button>
            </div>
          </aside>
        </div>

        <button type="button" class="mobile-cart-fab no-print" data-action="open-mobile-cart">
          <span>Keranjang · ${totals.itemCount} item</span>
          <span class="tabular">${Utils.formatIDR(totals.grandTotal)} · Bayar →</span>
        </button>
      `;

      const searchEl = document.getElementById('pos-search-input');
      if (searchEl) {
        searchEl.addEventListener('input', (e) => {
          state.posSearch = e.target.value;
          Pos.renderProductsOnly();
        });
        searchEl.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && state.posSearch.trim()) {
            e.preventDefault();
            const q = state.posSearch.trim();
            Pos.handleBarcodeScan(q);
          }
        });
      }
      document.getElementById('pos-customer-name')?.addEventListener('input', (e) => { state.customerName = e.target.value; });
      document.getElementById('pos-sale-notes')?.addEventListener('input', (e) => { state.saleNotes = e.target.value; });
      document.getElementById('pos-disc-type')?.addEventListener('change', (e) => { state.cartDiscountType = e.target.value; Pos.render(); });
      document.getElementById('pos-disc-val')?.addEventListener('change', (e) => { state.cartDiscountValue = Math.max(0, Number(e.target.value) || 0); Pos.render(); });
      document.getElementById('pos-add-fee')?.addEventListener('change', (e) => { state.additionalFee = Math.max(0, Number(e.target.value) || 0); Pos.render(); });
    },

    renderProductsOnly() {
      const grid = document.querySelector('[data-testid="pos-product-grid"]');
      if (!grid) return Pos.render();
      const filtered = Pos.getFilteredProducts();
      grid.innerHTML =
        filtered.length === 0
          ? `<div class="card" style="grid-column:1/-1;text-align:center;padding:36px 16px;color:var(--muted);">Produk tidak ditemukan untuk pencarian "${Utils.escapeHtml(state.posSearch)}".</div>`
          : filtered
              .map((p) => {
                const isOut = p.stock <= 0;
                const isLow = p.stock > 0 && p.stock <= p.minStock;
                const stockCls = isOut ? 'empty' : isLow ? 'low' : '';
                return `
                  <button type="button" class="prod-card ${isOut ? 'out-of-stock' : ''}" ${isOut ? 'disabled' : ''} data-pos-add="${p.id}">
                    <div class="prod-thumb">
                      ${
                        p.imageUrl
                          ? `<img src="${Utils.escapeHtml(p.imageUrl)}" alt="${Utils.escapeHtml(p.name)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';" />
                             <div class="prod-thumb-fallback" style="display:none;">${Utils.icon('box')}<span>${Utils.escapeHtml(p.sku.slice(0, 8))}</span></div>`
                          : `<div class="prod-thumb-fallback">${Utils.icon('box')}<span>${Utils.escapeHtml(p.sku.slice(0, 10))}</span></div>`
                      }
                      <span class="prod-stock-badge ${stockCls}">${isOut ? 'Habis' : `Stok ${p.stock}`}</span>
                    </div>
                    <div class="prod-body">
                      <div class="prod-sku">${Utils.escapeHtml(p.sku)}${p.variants?.length ? ` · ${p.variants.length} Varian` : ''}</div>
                      <div class="prod-name">${Utils.escapeHtml(p.name)}</div>
                      <div class="prod-price-row">
                        <span class="prod-price">${Utils.formatIDR(p.sellPrice)}</span>
                        <span class="text-muted" style="font-size:11px;">/${Utils.escapeHtml(p.unitSymbol || 'pcs')}</span>
                      </div>
                    </div>
                  </button>
                `;
              })
              .join('');
    },

    onProductClicked(productId) {
      const prod = state.posProducts.find((p) => p.id === Number(productId));
      if (!prod) return;
      if (prod.variants && prod.variants.length > 0) {
        Pos.openVariantPicker(prod);
      } else {
        Pos.addToCart(prod, null);
      }
    },

    openVariantPicker(prod) {
      UI.openModal(
        `Pilih Varian — ${prod.name}`,
        `
        <div style="display:flex;flex-direction:column;gap:8px;">
          ${prod.variants
            .map(
              (v) => `
              <button
                type="button"
                class="btn btn-outline"
                style="justify-content:space-between;min-height:48px;padding:8px 12px;"
                ${v.stock <= 0 ? 'disabled' : ''}
                data-pick-variant="${prod.id}:${v.id}"
              >
                <div style="text-align:left;">
                  <div class="fw-700">${Utils.escapeHtml(v.name)}</div>
                  <div class="text-muted mono" style="font-size:11px;">${Utils.escapeHtml(v.sku)} · Stok: ${v.stock}</div>
                </div>
                <div class="fw-700 text-brand tabular">${Utils.formatIDR(v.sellPrice)}</div>
              </button>
            `
            )
            .join('')}
        </div>
        `
      );
    },

    addToCart(prod, variant) {
      const maxStock = variant ? variant.stock : prod.stock;
      if (maxStock <= 0) {
        UI.toast(`Stok ${prod.name} habis.`, 'warn');
        return;
      }
      const key = `${prod.id}-${variant ? variant.id : 'base'}`;
      const existing = state.cart.find((c) => c.key === key);
      if (existing) {
        if (existing.qty >= maxStock) {
          UI.toast(`Stok maksimal tersedia hanya ${maxStock}.`, 'warn');
          return;
        }
        existing.qty += 1;
      } else {
        state.cart.push({
          key,
          productId: prod.id,
          variantId: variant ? variant.id : null,
          productName: prod.name,
          variantName: variant ? variant.name : '',
          sku: variant ? variant.sku : prod.sku,
          unitCost: variant ? variant.costPrice : prod.costPrice,
          unitPrice: variant ? variant.sellPrice : prod.sellPrice,
          qty: 1,
          discountAmount: 0,
          maxStock,
        });
      }
      Pos.render();
      UI.toast(`${prod.name}${variant ? ` (${variant.name})` : ''} ditambahkan.`);
    },

    async handleBarcodeScan(rawCode) {
      const code = String(rawCode || '').trim();
      if (!code) return;

      // Local match first
      const lower = code.toLowerCase();
      for (const p of state.posProducts) {
        if (!p.isActive) continue;
        if (p.sku.toLowerCase() === lower || (p.barcodes || []).some((b) => b.barcode.toLowerCase() === lower && !b.variantId)) {
          if (p.variants?.length) Pos.openVariantPicker(p);
          else Pos.addToCart(p, null);
          state.posSearch = '';
          return;
        }
        for (const v of p.variants || []) {
          if (v.sku.toLowerCase() === lower || (v.barcodes || []).some((b) => b.barcode.toLowerCase() === lower)) {
            Pos.addToCart(p, v);
            state.posSearch = '';
            return;
          }
        }
      }

      // Server lookup
      if (state.isOnline) {
        try {
          const res = await API.request(`/api/products/barcode/${encodeURIComponent(code)}`);
          if (res.found && res.product) {
            const p = res.product;
            const v = res.variantId ? (p.variants || []).find((vr) => vr.id === res.variantId) : null;
            if (p.variants?.length && !v) Pos.openVariantPicker(p);
            else Pos.addToCart(p, v || null);
            state.posSearch = '';
            return;
          }
        } catch (err) {
          if (err.status !== 404) {
            UI.toast(err.message, 'error');
            return;
          }
        }
      }

      Pos.openUnknownBarcodeModal(code);
    },

    openUnknownBarcodeModal(code) {
      if (!Utils.hasPerm('catalog.manage')) {
        UI.toast(`Barcode "${code}" belum terdaftar di katalog.`, 'warn');
        return;
      }
      UI.openModal(
        'Barcode Belum Terdaftar',
        `
        <div class="alert alert-amber">
          Kode <strong class="mono">${Utils.escapeHtml(code)}</strong> tidak ditemukan di katalog cabang ini. Kaitkan ke produk yang ada atau buat produk baru.
        </div>
        <form id="bind-barcode-form">
          <div class="field">
            <label for="bind-product-select">Pilih Produk untuk Dikaitkan</label>
            <select id="bind-product-select" required>
              ${state.posProducts
                .map((p) => `<option value="${p.id}">${Utils.escapeHtml(p.name)} (${Utils.escapeHtml(p.sku)})</option>`)
                .join('')}
            </select>
          </div>
          <div class="toolbar" style="justify-content:flex-end;">
            <button type="button" class="btn btn-outline" data-action="close-modal">Batal</button>
            <button type="submit" class="btn btn-primary">Simpan Barcode</button>
          </div>
        </form>
        `
      );
      document.getElementById('bind-barcode-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const productId = Number(document.getElementById('bind-product-select').value);
        try {
          await API.request('/api/products/barcode-register', {
            method: 'POST',
            body: JSON.stringify({ productId, barcode: code, format: code.length === 13 ? 'EAN13' : 'CODE128' }),
          });
          UI.closeModal();
          await Pos.loadCatalog();
          Pos.handleBarcodeScan(code);
        } catch (err) {
          UI.toast(err.message, 'error');
        }
      });
    },

    openCheckoutModal() {
      if (state.cart.length === 0) return;
      const totals = Pos.getCartTotals();
      const s = state.settings || {};
      if (
        state.user?.roleCode === 'KASIR' &&
        state.cartDiscountType === 'percent' &&
        state.cartDiscountValue > (s.maxCashierDiscountPct ?? 15)
      ) {
        UI.toast(`Diskon kasir melebihi batas maksimal (${s.maxCashierDiscountPct ?? 15}%).`, 'warn');
        return;
      }

      const checkoutPayments = [{ method: 'TUNAI', amount: totals.grandTotal, referenceCode: '' }];

      const renderCheckout = () => {
        const paySum = Utils.calculatePaymentSummary(totals.grandTotal, checkoutPayments);
        UI.openModal(
          'Pembayaran Transaksi',
          `
          <div class="card" style="background:var(--bg);margin-bottom:14px;">
            <div class="summary-row"><span class="text-muted">Pelanggan</span><strong>${Utils.escapeHtml(state.customerName || 'Pelanggan Umum')}</strong></div>
            <div class="summary-row" style="margin-top:4px;"><span class="text-muted">Total Item</span><span>${totals.itemCount} item</span></div>
            <div class="summary-row grand" style="margin-top:8px;">
              <span>Total Tagihan</span>
              <span class="text-brand tabular">${Utils.formatIDR(totals.grandTotal)}</span>
            </div>
          </div>

          <div style="margin-bottom:12px;">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
              <strong style="font-size:13px;">Metode Pembayaran</strong>
              <button type="button" id="btn-add-split-pay" class="btn btn-sm btn-subtle">+ Split Bayar</button>
            </div>
            <div id="checkout-payments-list" style="display:flex;flex-direction:column;gap:8px;">
              ${checkoutPayments
                .map(
                  (p, i) => `
                  <div style="display:grid;grid-template-columns:120px 1fr 1fr ${checkoutPayments.length > 1 ? '36px' : ''};gap:6px;align-items:center;">
                    <select class="select pay-method-sel" data-pay-idx="${i}">
                      ${['TUNAI', 'QRIS', 'TRANSFER', 'KARTU']
                        .map((m) => `<option value="${m}" ${p.method === m ? 'selected' : ''}>${m}</option>`)
                        .join('')}
                    </select>
                    <input type="number" min="0" class="input tabular pay-amt-inp" data-pay-idx="${i}" value="${p.amount}" placeholder="Nominal" />
                    <input type="text" class="input pay-ref-inp" data-pay-idx="${i}" value="${Utils.escapeHtml(p.referenceCode || '')}" placeholder="No. Ref (opsional)" />
                    ${checkoutPayments.length > 1 ? `<button type="button" class="btn-icon danger pay-del-btn" data-pay-idx="${i}">✕</button>` : ''}
                  </div>
                `
                )
                .join('')}
            </div>
          </div>

          <div class="toolbar" style="margin-bottom:14px;">
            ${[totals.grandTotal, 20000, 50000, 100000, 200000]
              .filter((v, i, arr) => v >= totals.grandTotal || i === 0 ? arr.indexOf(v) === i : true)
              .slice(0, 5)
              .map(
                (amt, idx) =>
                  `<button type="button" class="btn btn-sm btn-outline quick-cash-btn" data-amt="${amt}">${idx === 0 ? 'Uang Pas' : Utils.formatIDR(amt)}</button>`
              )
              .join('')}
          </div>

          <div class="card" style="background:var(--bg);margin-bottom:14px;">
            <div class="summary-row"><span>Total Dibayar</span><strong class="tabular">${Utils.formatIDR(paySum.paidAmount)}</strong></div>
            ${
              paySum.shortfall > 0
                ? `<div class="summary-row text-danger" style="margin-top:4px;"><span>Kurang Bayar</span><strong class="tabular">${Utils.formatIDR(paySum.shortfall)}</strong></div>`
                : `<div class="summary-row text-brand" style="margin-top:4px;"><span>Kembalian</span><strong class="tabular">${Utils.formatIDR(paySum.changeAmount)}</strong></div>`
            }
          </div>

          <div id="checkout-error" class="alert alert-danger hidden"></div>

          <div class="toolbar" style="justify-content:flex-end;">
            <button type="button" class="btn btn-outline" data-action="close-modal">Batal</button>
            <button type="button" id="btn-confirm-checkout" class="btn btn-primary btn-lg" ${!paySum.isSufficient ? 'disabled' : ''}>
              Selesaikan Transaksi
            </button>
          </div>
          `
        );

        document.getElementById('btn-add-split-pay')?.addEventListener('click', () => {
          const curSum = Utils.calculatePaymentSummary(totals.grandTotal, checkoutPayments);
          checkoutPayments.push({ method: 'QRIS', amount: curSum.shortfall || 0, referenceCode: '' });
          renderCheckout();
        });
        document.querySelectorAll('.pay-method-sel').forEach((el) => {
          el.addEventListener('change', (e) => {
            checkoutPayments[Number(e.target.dataset.payIdx)].method = e.target.value;
          });
        });
        document.querySelectorAll('.pay-amt-inp').forEach((el) => {
          el.addEventListener('input', (e) => {
            checkoutPayments[Number(e.target.dataset.payIdx)].amount = Math.max(0, Math.round(Number(e.target.value) || 0));
            const s2 = Utils.calculatePaymentSummary(totals.grandTotal, checkoutPayments);
            const btn = document.getElementById('btn-confirm-checkout');
            if (btn) btn.disabled = !s2.isSufficient;
            // update live readout without losing focus
            const cards = document.querySelectorAll('#modal-body .card');
            const summaryCard = cards[1];
            if (summaryCard) {
              summaryCard.innerHTML = `
                <div class="summary-row"><span>Total Dibayar</span><strong class="tabular">${Utils.formatIDR(s2.paidAmount)}</strong></div>
                ${
                  s2.shortfall > 0
                    ? `<div class="summary-row text-danger" style="margin-top:4px;"><span>Kurang Bayar</span><strong class="tabular">${Utils.formatIDR(s2.shortfall)}</strong></div>`
                    : `<div class="summary-row text-brand" style="margin-top:4px;"><span>Kembalian</span><strong class="tabular">${Utils.formatIDR(s2.changeAmount)}</strong></div>`
                }
              `;
            }
          });
        });
        document.querySelectorAll('.pay-ref-inp').forEach((el) => {
          el.addEventListener('input', (e) => {
            checkoutPayments[Number(e.target.dataset.payIdx)].referenceCode = e.target.value;
          });
        });
        document.querySelectorAll('.pay-del-btn').forEach((el) => {
          el.addEventListener('click', (e) => {
            checkoutPayments.splice(Number(e.target.dataset.payIdx), 1);
            renderCheckout();
          });
        });
        document.querySelectorAll('.quick-cash-btn').forEach((el) => {
          el.addEventListener('click', (e) => {
            checkoutPayments[0].amount = Number(e.target.dataset.amt);
            renderCheckout();
          });
        });

        document.getElementById('btn-confirm-checkout')?.addEventListener('click', async () => {
          const btn = document.getElementById('btn-confirm-checkout');
          const errEl = document.getElementById('checkout-error');
          errEl.classList.add('hidden');
          btn.disabled = true;
          btn.textContent = 'Memproses...';

          const payload = {
            clientMutationId: Utils.generateMutationId(),
            customerName: state.customerName.trim() || 'Pelanggan Umum',
            notes: state.saleNotes.trim(),
            cartDiscountType: state.cartDiscountType,
            cartDiscountValue: Number(state.cartDiscountValue) || 0,
            additionalFee: Number(state.additionalFee) || 0,
            items: state.cart.map((c) => ({
              productId: c.productId,
              variantId: c.variantId,
              productName: c.productName,
              variantName: c.variantName,
              sku: c.sku,
              qty: c.qty,
              unitCost: c.unitCost,
              unitPrice: c.unitPrice,
              discountAmount: c.discountAmount,
            })),
            payments: checkoutPayments.filter((p) => p.amount > 0),
            soldAt: new Date().toISOString(),
          };

          try {
            const res = await API.request('/api/sales', {
              method: 'POST',
              body: JSON.stringify(payload),
            });
            Pos.resetCartAfterSale();
            UI.closeModal();
            await Pos.loadCatalog();
            Invoice.open(res.sale);
            UI.toast(`Transaksi ${res.sale.invoiceNumber} berhasil!`);
          } catch (err) {
            if (err.isNetworkError || !state.isOnline) {
              const paySummary = Utils.calculatePaymentSummary(totals.grandTotal, payload.payments);
              const queued = Offline.queueSale(payload, {
                grandTotal: totals.grandTotal,
                paidAmount: paySummary.paidAmount,
                changeAmount: paySummary.changeAmount,
              });
              // Optimistic local stock update
              for (const line of payload.items) {
                const p = state.posProducts.find((pr) => pr.id === line.productId);
                if (p) {
                  if (line.variantId) {
                    const v = (p.variants || []).find((vr) => vr.id === line.variantId);
                    if (v) v.stock = Math.max(0, v.stock - line.qty);
                    p.stock = (p.variants || []).reduce((s, vr) => s + vr.stock, 0);
                  } else {
                    p.stock = Math.max(0, p.stock - line.qty);
                  }
                }
              }
              if (state.user?.branchId) Offline.saveCatalogSnapshot(state.user.branchId, state.posProducts);

              const offlineSale = {
                id: 0,
                invoiceNumber: queued.offlineInvoiceRef,
                customerName: payload.customerName,
                cashierName: state.user?.name || 'Kasir',
                soldAt: queued.createdAt,
                subtotal: totals.subtotal,
                itemDiscountTotal: totals.itemDiscountTotal,
                cartDiscountAmount: totals.cartDiscountAmount,
                additionalFee: payload.additionalFee,
                taxAmount: totals.taxAmount,
                grandTotal: totals.grandTotal,
                paidAmount: paySummary.paidAmount,
                changeAmount: paySummary.changeAmount,
                paymentSummary: paySummary.summaryText,
                status: 'OFFLINE_PENDING',
                items: payload.items.map((i) => ({
                  ...i,
                  lineTotal: i.unitPrice * i.qty - i.discountAmount,
                })),
                payments: payload.payments,
                invoice: { reprintCount: 0 },
              };
              Pos.resetCartAfterSale();
              UI.closeModal();
              Pos.render();
              Invoice.open(offlineSale);
              UI.toast(`Tersimpan offline (${queued.offlineInvoiceRef}). Akan disinkronkan otomatis saat online.`, 'warn');
            } else {
              errEl.textContent = err.message;
              errEl.classList.remove('hidden');
              btn.disabled = false;
              btn.textContent = 'Selesaikan Transaksi';
            }
          }
        });
      };

      renderCheckout();
    },

    resetCartAfterSale() {
      state.cart = [];
      state.cartDiscountValue = 0;
      state.additionalFee = 0;
      state.customerName = 'Pelanggan Umum';
      state.saleNotes = '';
      state.mobileCartOpen = false;
    },
  };

  // ---------------------------------------------------------------------------
  // INVOICE & RECEIPT MODAL (58mm / 80mm / A4 + QR + PDF + PRINT)
  // ---------------------------------------------------------------------------
  const Invoice = {
    async open(sale) {
      const s = state.settings || {};
      let paperSize = ['58mm', '80mm', 'a4'].includes(s.receiptPaperSize) ? s.receiptPaperSize : '80mm';
      let qrDataUrl = '';
      try {
        if (window.QRCode && window.QRCode.toDataURL) {
          qrDataUrl = await window.QRCode.toDataURL(
            JSON.stringify({ inv: sale.invoiceNumber, total: sale.grandTotal, date: sale.soldAt }),
            { width: 120, margin: 1 }
          );
        }
      } catch {
        qrDataUrl = '';
      }

      const buildReceiptHtml = (size) => {
        const reprintCount = sale.invoice?.reprintCount || 0;
        const showTax = Number(sale.taxAmount) > 0 || Boolean(s.taxEnabled);
        return `
          <div class="receipt-paper size-${size}">
            <div class="text-center" style="margin-bottom:10px;">
              ${s.showLogoOnReceipt && s.logoUrl ? `<img src="${Utils.escapeHtml(s.logoUrl)}" alt="Logo" style="width:42px;height:42px;object-fit:cover;margin:0 auto 6px;border-radius:4px;" onerror="this.style.display='none'" />` : ''}
              <div class="fw-700" style="font-size:15px;">${Utils.escapeHtml(s.storeName || 'Toko Nusantara')}</div>
              ${s.address ? `<div style="font-size:11px;">${Utils.escapeHtml(s.address)}</div>` : ''}
              ${s.phone ? `<div style="font-size:11px;">Telp: ${Utils.escapeHtml(s.phone)}</div>` : ''}
              ${s.receiptHeaderNote ? `<div style="font-size:10px;margin-top:4px;border-top:1px dashed #999;padding-top:4px;">${Utils.escapeHtml(s.receiptHeaderNote)}</div>` : ''}
            </div>

            <div style="border-top:1px dashed #999;border-bottom:1px dashed #999;padding:6px 0;margin-bottom:8px;font-size:11px;">
              <div class="summary-row"><span>No. Nota</span><strong>${Utils.escapeHtml(sale.invoiceNumber)}</strong></div>
              <div class="summary-row"><span>Tanggal</span><span>${Utils.formatDateTimeID(sale.soldAt)}</span></div>
              <div class="summary-row"><span>Kasir</span><span>${Utils.escapeHtml(sale.cashierName || '-')}</span></div>
              <div class="summary-row"><span>Pelanggan</span><span>${Utils.escapeHtml(sale.customerName || 'Pelanggan Umum')}</span></div>
              ${reprintCount > 0 ? `<div class="summary-row"><span>Status Cetak</span><span>Salinan ke-${reprintCount}</span></div>` : ''}
            </div>

            <div style="display:flex;flex-direction:column;gap:5px;margin-bottom:8px;">
              ${(sale.items || [])
                .map(
                  (it) => `
                  <div>
                    <div class="fw-600">${Utils.escapeHtml(it.productName)}${it.variantName ? ` (${Utils.escapeHtml(it.variantName)})` : ''}</div>
                    <div class="summary-row tabular" style="font-size:11px;">
                      <span>${it.qty} x ${Utils.formatIDR(it.unitPrice)}${it.discountAmount ? ` (-${Utils.formatIDR(it.discountAmount)})` : ''}</span>
                      <span>${Utils.formatIDR(it.lineTotal)}</span>
                    </div>
                  </div>
                `
                )
                .join('')}
            </div>

            <div style="border-top:1px dashed #999;padding-top:6px;" class="tabular">
              <div class="summary-row"><span>Subtotal</span><span>${Utils.formatIDR(sale.subtotal)}</span></div>
              ${sale.itemDiscountTotal > 0 ? `<div class="summary-row"><span>Diskon Item</span><span>-${Utils.formatIDR(sale.itemDiscountTotal)}</span></div>` : ''}
              ${sale.cartDiscountAmount > 0 ? `<div class="summary-row"><span>Diskon Nota</span><span>-${Utils.formatIDR(sale.cartDiscountAmount)}</span></div>` : ''}
              ${sale.additionalFee > 0 ? `<div class="summary-row"><span>Biaya Lain</span><span>${Utils.formatIDR(sale.additionalFee)}</span></div>` : ''}
              ${showTax ? `<div class="summary-row"><span>${Utils.escapeHtml(s.taxName || 'PPN')}</span><span>${Utils.formatIDR(sale.taxAmount)}</span></div>` : ''}
              <div class="summary-row fw-700" style="font-size:14px;border-top:1px solid #333;margin-top:4px;padding-top:4px;">
                <span>TOTAL</span><span>${Utils.formatIDR(sale.grandTotal)}</span>
              </div>
              <div style="margin-top:6px;font-size:11px;">
                ${(sale.payments || [])
                  .map((p) => `<div class="summary-row"><span>Bayar (${Utils.escapeHtml(p.method)})</span><span>${Utils.formatIDR(p.amount)}</span></div>`)
                  .join('')}
                <div class="summary-row fw-700"><span>Kembalian</span><span>${Utils.formatIDR(sale.changeAmount)}</span></div>
              </div>
            </div>

            ${qrDataUrl ? `<div class="text-center" style="margin-top:8px;"><img src="${qrDataUrl}" alt="QR Verifikasi" class="receipt-qr-img" /><div style="font-size:10px;color:#555;">Verifikasi Digital ${Utils.escapeHtml(sale.invoiceNumber)}</div></div>` : ''}

            <div class="text-center" style="border-top:1px dashed #999;margin-top:8px;padding-top:6px;font-size:11px;">
              ${Utils.escapeHtml(s.receiptFooterText || 'Terima kasih telah berbelanja!')}
            </div>
          </div>
        `;
      };

      const renderModal = () => {
        const html = buildReceiptHtml(paperSize);
        UI.openModal(
          `Nota / Invoice — ${sale.invoiceNumber}`,
          `
          <div class="toolbar no-print" style="justify-content:space-between;margin-bottom:12px;">
            <div class="tabs-bar" style="margin-bottom:0;">
              ${['58mm', '80mm', 'a4']
                .map((sz) => `<button type="button" class="tab-btn ${paperSize === sz ? 'active' : ''}" data-paper="${sz}">${sz.toUpperCase()}</button>`)
                .join('')}
            </div>
            <div class="toolbar">
              <button type="button" id="btn-pdf-invoice" class="btn btn-outline btn-sm">Unduh PDF</button>
              <button type="button" id="btn-share-invoice" class="btn btn-outline btn-sm">Bagikan</button>
              <button type="button" id="btn-print-invoice" class="btn btn-primary btn-sm">Cetak Struk</button>
            </div>
          </div>
          <div style="background:var(--surface-alt);padding:14px;border-radius:var(--radius-md);overflow:auto;">
            ${html}
          </div>
          `,
          true
        );

        document.querySelectorAll('[data-paper]').forEach((btn) => {
          btn.addEventListener('click', () => {
            paperSize = btn.dataset.paper;
            renderModal();
          });
        });

        document.getElementById('btn-print-invoice')?.addEventListener('click', async () => {
          if (sale.id && state.isOnline) {
            try {
              const rep = await API.request(`/api/sales/${sale.id}/reprint`, { method: 'POST' });
              sale.invoice = rep.invoice;
            } catch {
              // continue printing even if offline
            }
          }
          const sheet = document.getElementById('print-sheet');
          sheet.innerHTML = buildReceiptHtml(paperSize);
          window.print();
        });

        document.getElementById('btn-pdf-invoice')?.addEventListener('click', () => {
          Invoice.downloadPdf(sale, qrDataUrl);
        });

        document.getElementById('btn-share-invoice')?.addEventListener('click', async () => {
          const text = `Nota ${sale.invoiceNumber} — ${s.storeName || 'KasirKita POS'}\nTanggal: ${Utils.formatDateTimeID(sale.soldAt)}\nTotal: ${Utils.formatIDR(sale.grandTotal)}\nPembayaran: ${sale.paymentSummary}`;
          if (navigator.share) {
            try {
              await navigator.share({ title: `Invoice ${sale.invoiceNumber}`, text });
              return;
            } catch {
              // fallback to clipboard
            }
          }
          try {
            await navigator.clipboard.writeText(text);
            UI.toast('Ringkasan nota disalin ke clipboard.');
          } catch {
            UI.toast('Gagal menyalin nota.', 'warn');
          }
        });
      };

      renderModal();
    },

    downloadPdf(sale, qrDataUrl) {
      if (!window.jspdf || !window.jspdf.jsPDF) {
        UI.toast('Modul PDF tidak tersedia.', 'error');
        return;
      }
      const s = state.settings || {};
      const doc = new window.jspdf.jsPDF({ unit: 'mm', format: 'a4' });
      let y = 16;
      doc.setFontSize(16);
      doc.text(s.storeName || 'KasirKita POS', 15, y);
      y += 6;
      doc.setFontSize(10);
      if (s.address) { doc.text(s.address, 15, y); y += 5; }
      if (s.phone) { doc.text(`Telp: ${s.phone}`, 15, y); y += 5; }
      y += 4;
      doc.line(15, y, 195, y);
      y += 7;
      doc.setFontSize(11);
      doc.text(`Invoice: ${sale.invoiceNumber}`, 15, y);
      doc.text(`Tanggal: ${Utils.formatDateTimeID(sale.soldAt)}`, 115, y);
      y += 6;
      doc.text(`Kasir: ${sale.cashierName || '-'}`, 15, y);
      doc.text(`Pelanggan: ${sale.customerName || 'Pelanggan Umum'}`, 115, y);
      y += 8;
      doc.line(15, y, 195, y);
      y += 6;
      doc.setFontSize(10);
      for (const it of sale.items || []) {
        const title = `${it.productName}${it.variantName ? ` (${it.variantName})` : ''}`;
        doc.text(title.slice(0, 52), 15, y);
        doc.text(`${it.qty} x ${Utils.formatIDR(it.unitPrice)}`, 115, y);
        doc.text(Utils.formatIDR(it.lineTotal), 195, y, { align: 'right' });
        y += 6;
        if (y > 265) { doc.addPage(); y = 20; }
      }
      y += 3;
      doc.line(15, y, 195, y);
      y += 7;
      doc.text(`Subtotal: ${Utils.formatIDR(sale.subtotal)}`, 195, y, { align: 'right' });
      y += 6;
      if (Number(sale.taxAmount) > 0) {
        doc.text(`${s.taxName || 'PPN'}: ${Utils.formatIDR(sale.taxAmount)}`, 195, y, { align: 'right' });
        y += 6;
      }
      doc.setFontSize(12);
      doc.text(`Total: ${Utils.formatIDR(sale.grandTotal)}`, 195, y, { align: 'right' });
      y += 6;
      doc.setFontSize(10);
      doc.text(`Dibayar (${sale.paymentSummary}): ${Utils.formatIDR(sale.paidAmount)} | Kembali: ${Utils.formatIDR(sale.changeAmount)}`, 195, y, { align: 'right' });
      if (qrDataUrl) {
        try {
          doc.addImage(qrDataUrl, 'PNG', 15, y - 4, 24, 24);
        } catch {
          // ignore
        }
      }
      doc.save(`${sale.invoiceNumber}.pdf`);
      UI.toast(`File ${sale.invoiceNumber}.pdf berhasil diunduh.`);
    },
  };

  // ---------------------------------------------------------------------------
  // DASHBOARD MODULE
  // ---------------------------------------------------------------------------
  const Dashboard = {
    async load() {
      const root = document.getElementById('view-dashboard');
      if (!root) return;
      root.innerHTML = `<div class="card">Memuat ringkasan dashboard...</div>`;
      try {
        const params = new URLSearchParams({ preset: state.dashPreset });
        if (state.user?.roleCode === 'OWNER' && state.ownerBranchFilter) {
          params.set('branchId', state.ownerBranchFilter);
        }
        if (state.dashPreset === 'custom' && state.dashCustomStart) {
          params.set('startDate', state.dashCustomStart);
          params.set('endDate', state.dashCustomEnd || state.dashCustomStart);
        }
        state.dashData = await API.request(`/api/dashboard?${params.toString()}`);
        Dashboard.render();
      } catch (err) {
        root.innerHTML = `<div class="alert alert-danger">${Utils.escapeHtml(err.message)}</div>`;
      }
    },

    renderChartSvg(series) {
      if (!series || series.length === 0) return '<p class="text-muted">Belum ada data grafik pada periode ini.</p>';
      const maxVal = Math.max(10000, ...series.map((d) => Math.max(d.income, d.expense)));
      const w = Math.max(560, series.length * 52);
      const h = 210;
      const padL = 12;
      const padB = 28;
      const plotH = h - padB - 14;
      const colW = (w - padL * 2) / series.length;

      const bars = series
        .map((d, i) => {
          const x = padL + i * colW + colW * 0.16;
          const bw = Math.max(8, colW * 0.3);
          const incH = Math.round((d.income / maxVal) * plotH);
          const expH = Math.round((d.expense / maxVal) * plotH);
          const label = d.date.slice(5);
          return `
            <g>
              <title>${Utils.escapeHtml(d.date)} — Pendapatan: ${Utils.formatIDR(d.income)} | Pengeluaran: ${Utils.formatIDR(d.expense)}</title>
              <rect x="${x}" y="${14 + plotH - incH}" width="${bw}" height="${Math.max(2, incH)}" rx="2" fill="var(--brand)"/>
              <rect x="${x + bw + 3}" y="${14 + plotH - expH}" width="${bw}" height="${Math.max(2, expH)}" rx="2" fill="#f59e0b"/>
              <text x="${x + bw}" y="${h - 8}" text-anchor="middle" font-size="10" fill="#64748b">${Utils.escapeHtml(label)}</text>
            </g>
          `;
        })
        .join('');

      return `
        <div class="chart-wrap">
          <svg viewBox="0 0 ${w} ${h}" style="width:100%;min-width:480px;height:210px;">
            <line x1="0" y1="${14 + plotH}" x2="${w}" y2="${14 + plotH}" stroke="#e2e8f0" stroke-width="1"/>
            ${bars}
          </svg>
        </div>
      `;
    },

    render() {
      const root = document.getElementById('view-dashboard');
      const d = state.dashData;
      if (!d) return;
      const s = d.summary;
      const presets = [
        ['today', 'Hari Ini'],
        ['yesterday', 'Kemarin'],
        ['last7days', '7 Hari'],
        ['thisMonth', 'Bulan Ini'],
        ['lastMonth', 'Bulan Lalu'],
        ['custom', 'Khusus'],
      ];

      const isConsolidated = state.user?.roleCode === 'OWNER' && !state.ownerBranchFilter;
      root.innerHTML = `
        <div class="page-header">
          <div>
            <h1 class="page-title">Dashboard Operasional</h1>
            <p class="page-sub">Ringkasan kinerja ${Utils.escapeHtml(Navigation.getOwnerBranchFilterLabel())} (${Utils.escapeHtml(d.range.startDate)} s/d ${Utils.escapeHtml(d.range.endDate)})</p>
          </div>
          <div class="toolbar">
            ${Navigation.renderOwnerBranchFilter('dash-branch-filter')}
            ${presets
              .map(([k, lbl]) => `<button type="button" class="tab-btn ${state.dashPreset === k ? 'active' : ''}" data-dash-preset="${k}">${lbl}</button>`)
              .join('')}
          </div>
        </div>

        ${
          state.dashPreset === 'custom'
            ? `<div class="card" style="margin-bottom:14px;">
                 <form id="dash-custom-form" class="toolbar">
                   <input id="dash-start" type="date" class="input" style="width:auto;" value="${Utils.escapeHtml(state.dashCustomStart || d.range.startDate)}" />
                   <span>s/d</span>
                   <input id="dash-end" type="date" class="input" style="width:auto;" value="${Utils.escapeHtml(state.dashCustomEnd || d.range.endDate)}" />
                   <button type="submit" class="btn btn-primary btn-sm">Terapkan Rentang</button>
                 </form>
               </div>`
            : ''
        }

        <div class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-label">Pendapatan Usaha (Net Pajak)</div>
            <div class="kpi-value text-brand">${Utils.formatIDR(s.totalRevenue)}</div>
            <div class="kpi-meta">${s.completedTransactions} transaksi selesai</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Laba Kotor (Pendapatan - HPP)</div>
            <div class="kpi-value">${Utils.formatIDR(s.grossProfit)}</div>
            <div class="kpi-meta">Margin kotor ${s.grossMarginPct}% · HPP ${Utils.formatIDR(s.totalCogs)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Total Pengeluaran</div>
            <div class="kpi-value text-amber">${Utils.formatIDR(s.totalCashOut)}</div>
            <div class="kpi-meta">Beban Ops ${Utils.formatIDR(s.operatingExpenses)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Estimasi Laba Bersih</div>
            <div class="kpi-value ${s.estimatedNetProfit >= 0 ? 'text-brand' : 'text-danger'}">${Utils.formatIDR(s.estimatedNetProfit)}</div>
            <div class="kpi-meta">Laba kotor dikurangi beban ops</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Total Produk Aktif</div>
            <div class="kpi-value">${d.productCount}</div>
            <div class="kpi-meta">${d.lowStockProducts.length} produk stok menipis</div>
          </div>
        </div>

        <div class="card" style="margin-bottom:14px;">
          <div class="card-header">
            <h2 class="card-title">Grafik Pendapatan &amp; Pengeluaran Harian</h2>
            <div class="chart-legend">
              <span><span class="legend-swatch" style="background:var(--brand);"></span>Pendapatan</span>
              <span><span class="legend-swatch" style="background:#f59e0b;"></span>Pengeluaran</span>
            </div>
          </div>
          ${Dashboard.renderChartSvg(d.chartSeries)}
        </div>

        <div class="grid-2" style="margin-bottom:14px;">
          <div class="card">
            <div class="card-header">
              <h2 class="card-title">Produk Terlaris</h2>
            </div>
            ${
              d.topProducts.length === 0
                ? `<p class="text-muted">Belum ada penjualan pada periode ini.</p>`
                : d.topProducts
                    .map(
                      (p) => `
                      <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--border);">
                        <div>
                          <div class="fw-600">${Utils.escapeHtml(p.name)}</div>
                          <div class="mono text-muted" style="font-size:11px;">${Utils.escapeHtml(p.sku)}</div>
                        </div>
                        <div class="text-right tabular">
                          <div class="fw-700">${p.qty} terjual</div>
                          <div class="text-muted" style="font-size:11px;">${Utils.formatIDR(p.revenue)}</div>
                        </div>
                      </div>
                    `
                    )
                    .join('')
            }
          </div>

          <div class="card">
            <div class="card-header">
              <h2 class="card-title">Peringatan Stok Menipis</h2>
              <button type="button" class="btn btn-sm btn-subtle" data-nav="catalog">Kelola Stok</button>
            </div>
            ${
              d.lowStockProducts.length === 0
                ? `<p class="text-brand fw-600">Seluruh stok produk masih di atas batas minimum.</p>`
                : d.lowStockProducts
                    .map(
                      (p) => `
                      <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--border);">
                        <div>
                          <div class="fw-600">${Utils.escapeHtml(p.name)}</div>
                          <div class="mono text-muted" style="font-size:11px;">Min: ${p.minStock} ${Utils.escapeHtml(p.unitSymbol || 'pcs')}</div>
                        </div>
                        <span class="tag ${p.stock <= 0 ? 'tag-danger' : 'tag-amber'} tabular">Sisa ${p.stock}</span>
                      </div>
                    `
                    )
                    .join('')
            }
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Riwayat Transaksi Terbaru</h2>
            <button type="button" class="btn btn-sm btn-subtle" data-nav="transactions">Lihat Semua</button>
          </div>
          <div class="table-wrap" style="border:none;">
            <table class="data-table">
              <thead>
                <tr><th>No. Nota</th><th>Waktu</th><th>Pelanggan</th><th>Metode</th><th>Status</th><th class="text-right">Total</th></tr>
              </thead>
              <tbody>
                ${
                  d.recentSales.length === 0
                    ? `<tr><td colspan="6" class="text-center text-muted">Belum ada transaksi pada periode ini.</td></tr>`
                    : d.recentSales
                        .map(
                          (sl) => `
                          <tr>
                            <td class="mono fw-600">${Utils.escapeHtml(sl.invoiceNumber)}</td>
                            <td>${Utils.formatDateTimeID(sl.soldAt)}</td>
                            <td>
                              <div>${Utils.escapeHtml(sl.customerName)}</div>
                              ${isConsolidated && sl.branchName ? `<div class="text-muted" style="font-size:11px;">${Utils.escapeHtml(sl.branchName)}</div>` : ''}
                            </td>
                            <td><span class="tag">${Utils.escapeHtml(sl.paymentSummary)}</span></td>
                            <td><span class="tag ${sl.status === 'COMPLETED' ? 'tag-brand' : 'tag-amber'}">${Utils.escapeHtml(sl.status)}</span></td>
                            <td class="text-right fw-700 tabular">${Utils.formatIDR(sl.grandTotal)}</td>
                          </tr>
                        `
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      `;

      Navigation.bindOwnerBranchFilter('dash-branch-filter', () => Dashboard.load());
      document.querySelectorAll('[data-dash-preset]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.dashPreset = btn.dataset.dashPreset;
          Dashboard.load();
        });
      });
      document.getElementById('dash-custom-form')?.addEventListener('submit', (e) => {
        e.preventDefault();
        state.dashCustomStart = document.getElementById('dash-start').value;
        state.dashCustomEnd = document.getElementById('dash-end').value;
        Dashboard.load();
      });
    },
  };

  // ---------------------------------------------------------------------------
  // CATALOG & INVENTORY MODULE
  // ---------------------------------------------------------------------------
  const Catalog = {
    async enter() {
      await Catalog.load();
    },

    async load() {
      const root = document.getElementById('view-catalog');
      if (!root) return;
      try {
        if (state.catTab === 'movements') {
          const mv = await API.request('/api/inventory/movements');
          state.stockMovements = mv.movements || [];
        } else {
          const params = new URLSearchParams({
            page: String(state.catPage),
            limit: String(state.catLimit),
            status: state.catTab,
            includeArchived: state.catTab === 'archived' ? '1' : '0',
          });
          if (state.catSearch.trim()) params.set('search', state.catSearch.trim());
          if (state.catCategoryId !== 'ALL') params.set('categoryId', state.catCategoryId);
          if (state.catBrand !== 'ALL') params.set('brand', state.catBrand);
          state.catData = await API.request(`/api/products?${params.toString()}`);
          // Load full list lazily for brand dropdown & CSV export
          const allRes = await API.request('/api/products?includeArchived=1');
          state.catAllProducts = allRes.products || [];
        }
        Catalog.render();
      } catch (err) {
        root.innerHTML = `<div class="alert alert-danger">${Utils.escapeHtml(err.message)}</div>`;
      }
    },

    render() {
      const root = document.getElementById('view-catalog');
      if (!root) return;
      const canManage = Utils.hasPerm('catalog.manage');
      const canAdjust = Utils.hasPerm('stock.adjust');
      const prodCats = state.categories.filter((c) => c.type === 'product' && c.isActive);
      const brands = Array.from(new Set(state.catAllProducts.map((p) => p.brand).filter(Boolean))).sort();
      const { products: rows, pagination } = state.catData;

      root.innerHTML = `
        <div class="page-header">
          <div>
            <h1 class="page-title">Katalog &amp; Manajemen Stok</h1>
            <p class="page-sub">Kelola produk, varian dinamis, riwayat harga, stok opname, label barcode, dan import/export CSV.</p>
          </div>
          <div class="toolbar">
            ${canManage ? `<button type="button" class="btn btn-outline btn-sm" data-action="manage-cat-unit">Kategori &amp; Satuan</button>` : ''}
            <button type="button" class="btn btn-outline btn-sm" data-action="export-csv">Export CSV</button>
            ${canManage ? `<button type="button" class="btn btn-outline btn-sm" data-action="open-import-csv">Import CSV</button>` : ''}
            ${canManage ? `<button type="button" class="btn btn-primary" data-action="open-product-form">+ Tambah Produk</button>` : ''}
          </div>
        </div>

        <div class="tabs-bar">
          ${[
            ['active', 'Produk Aktif'],
            ['low', 'Stok Menipis'],
            ['archived', 'Diarsipkan'],
            ['movements', 'Riwayat Mutasi Stok'],
          ]
            .map(([k, lbl]) => `<button type="button" class="tab-btn ${state.catTab === k ? 'active' : ''}" data-cat-tab="${k}">${lbl}</button>`)
            .join('')}
        </div>

        ${
          state.catTab === 'movements'
            ? `<div class="table-wrap">
                 <table class="data-table">
                   <thead><tr><th>Waktu</th><th>Produk</th><th>Tipe</th><th>Perubahan</th><th>Stok Akhir</th><th>Referensi</th><th>Petugas</th><th>Catatan</th></tr></thead>
                   <tbody>
                     ${
                       state.stockMovements.length === 0
                         ? `<tr><td colspan="8" class="text-center text-muted">Belum ada mutasi stok tercatat.</td></tr>`
                         : state.stockMovements
                             .map(
                               (m) => `
                               <tr>
                                 <td>${Utils.formatDateTimeID(m.createdAt)}</td>
                                 <td class="fw-600">${Utils.escapeHtml(m.productName)}</td>
                                 <td><span class="tag">${Utils.escapeHtml(m.type)}</span></td>
                                 <td class="tabular fw-700 ${m.quantityDelta >= 0 ? 'text-brand' : 'text-danger'}">${m.quantityDelta >= 0 ? '+' : ''}${m.quantityDelta}</td>
                                 <td class="tabular">${m.newQty}</td>
                                 <td class="mono">${Utils.escapeHtml(m.referenceId || m.referenceType)}</td>
                                 <td>${Utils.escapeHtml(m.userName)}</td>
                                 <td>${Utils.escapeHtml(m.note)}</td>
                               </tr>
                             `
                             )
                             .join('')
                     }
                   </tbody>
                 </table>
               </div>`
            : `
            <div class="card" style="margin-bottom:12px;">
              <div class="toolbar">
                <input id="cat-search-inp" class="input" style="flex:1;min-width:200px;" type="search" value="${Utils.escapeHtml(state.catSearch)}" placeholder="Cari nama, SKU, atau barcode..." />
                <select id="cat-filter-category" class="select" style="width:auto;">
                  <option value="ALL">Semua Kategori</option>
                  ${prodCats.map((c) => `<option value="${c.id}" ${String(state.catCategoryId) === String(c.id) ? 'selected' : ''}>${Utils.escapeHtml(c.name)}</option>`).join('')}
                </select>
                <select id="cat-filter-brand" class="select" style="width:auto;">
                  <option value="ALL">Semua Merek</option>
                  ${brands.map((b) => `<option value="${Utils.escapeHtml(b)}" ${state.catBrand === b ? 'selected' : ''}>${Utils.escapeHtml(b)}</option>`).join('')}
                </select>
                <select id="cat-filter-limit" class="select" style="width:auto;">
                  ${[10, 15, 25, 50].map((l) => `<option value="${l}" ${state.catLimit === l ? 'selected' : ''}>${l} / halaman</option>`).join('')}
                </select>
              </div>
            </div>

            <div class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr><th>Produk &amp; SKU</th><th>Kategori / Merek</th><th class="text-right">HPP</th><th class="text-right">Harga Jual</th><th class="text-right">Stok</th><th>Aksi</th></tr>
                </thead>
                <tbody>
                  ${
                    rows.length === 0
                      ? `<tr><td colspan="6" class="text-center text-muted">Tidak ada produk yang sesuai filter.</td></tr>`
                      : rows
                          .map((p) => {
                            const primaryBc = (p.barcodes || [])[0]?.barcode || p.sku;
                            return `
                              <tr>
                                <td>
                                  <div class="fw-700">${Utils.escapeHtml(p.name)}</div>
                                  <div class="mono text-muted" style="font-size:11px;">SKU: ${Utils.escapeHtml(p.sku)} · Barcode: ${Utils.escapeHtml(primaryBc)}${p.variants?.length ? ` · ${p.variants.length} varian` : ''}</div>
                                </td>
                                <td>
                                  <div>${Utils.escapeHtml(p.categoryName)}</div>
                                  <div class="text-muted" style="font-size:11px;">${Utils.escapeHtml(p.brand)}</div>
                                </td>
                                <td class="text-right tabular">${Utils.formatIDR(p.costPrice)}</td>
                                <td class="text-right tabular fw-700 text-brand">${Utils.formatIDR(p.sellPrice)}</td>
                                <td class="text-right">
                                  <span class="tag ${p.stock <= 0 ? 'tag-danger' : p.stock <= p.minStock ? 'tag-amber' : 'tag-brand'} tabular">${p.stock} ${Utils.escapeHtml(p.unitSymbol || 'pcs')}</span>
                                </td>
                                <td>
                                  <div class="toolbar">
                                    ${canManage ? `<button type="button" class="btn btn-sm btn-outline" data-prod-edit="${p.id}">Edit</button>` : ''}
                                    <button type="button" class="btn btn-sm btn-subtle" data-prod-history="${p.id}">Riwayat Harga</button>
                                    ${canAdjust ? `<button type="button" class="btn btn-sm btn-subtle" data-prod-stock="${p.id}">Stok</button>` : ''}
                                    <button type="button" class="btn btn-sm btn-subtle" data-prod-label="${p.id}">Label</button>
                                    ${
                                      canManage
                                        ? `<button type="button" class="btn btn-sm btn-subtle" data-prod-dup="${p.id}">Duplikat</button>
                                           <button type="button" class="btn btn-sm btn-danger-outline" data-prod-archive="${p.id}:${p.isArchived ? '0' : '1'}">${p.isArchived ? 'Pulihkan' : 'Arsip'}</button>`
                                        : ''
                                    }
                                  </div>
                                </td>
                              </tr>
                            `;
                          })
                          .join('')
                  }
                </tbody>
              </table>
            </div>

            <div class="pagination-bar">
              <span>Menampilkan halaman ${pagination.page} dari ${pagination.totalPages} (Total ${pagination.total} produk)</span>
              <div class="toolbar">
                <button type="button" class="btn btn-sm btn-outline" data-cat-page="${pagination.page - 1}" ${pagination.page <= 1 ? 'disabled' : ''}>← Sebelumnya</button>
                <button type="button" class="btn btn-sm btn-outline" data-cat-page="${pagination.page + 1}" ${pagination.page >= pagination.totalPages ? 'disabled' : ''}>Berikutnya →</button>
              </div>
            </div>
            `
        }
      `;

      document.querySelectorAll('[data-cat-tab]').forEach((b) => {
        b.addEventListener('click', () => { state.catTab = b.dataset.catTab; state.catPage = 1; Catalog.load(); });
      });
      document.getElementById('cat-search-inp')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { state.catSearch = e.target.value; state.catPage = 1; Catalog.load(); }
      });
      document.getElementById('cat-search-inp')?.addEventListener('change', (e) => {
        state.catSearch = e.target.value; state.catPage = 1; Catalog.load();
      });
      document.getElementById('cat-filter-category')?.addEventListener('change', (e) => {
        state.catCategoryId = e.target.value; state.catPage = 1; Catalog.load();
      });
      document.getElementById('cat-filter-brand')?.addEventListener('change', (e) => {
        state.catBrand = e.target.value; state.catPage = 1; Catalog.load();
      });
      document.getElementById('cat-filter-limit')?.addEventListener('change', (e) => {
        state.catLimit = Number(e.target.value) || 15; state.catPage = 1; Catalog.load();
      });
      document.querySelectorAll('[data-cat-page]').forEach((b) => {
        b.addEventListener('click', () => { state.catPage = Number(b.dataset.catPage); Catalog.load(); });
      });
    },

    openProductModal(existingProduct = null) {
      const p = existingProduct;
      const prodCats = state.categories.filter((c) => c.type === 'product' && c.isActive);
      const primaryBarcode = p ? ((p.barcodes || []).find((b) => b.isPrimary && !b.variantId)?.barcode || (p.barcodes || [])[0]?.barcode || '') : '';
      const variants = p ? JSON.parse(JSON.stringify(p.variants || [])) : [];

      const renderForm = () => {
        UI.openModal(
          p ? `Edit Produk — ${p.name}` : 'Tambah Produk Baru',
          `
          <form id="product-crud-form">
            <div class="grid-form-2">
              <div class="field"><label>Nama Produk *</label><input id="pf-name" required value="${Utils.escapeHtml(p?.name || '')}" /></div>
              <div class="field"><label>Kode SKU *</label><input id="pf-sku" required class="mono" value="${Utils.escapeHtml(p?.sku || '')}" /></div>
            </div>
            <div class="grid-form-2">
              <div class="field">
                <label>Kategori</label>
                <select id="pf-cat">
                  <option value="">-- Pilih Kategori --</option>
                  ${prodCats.map((c) => `<option value="${c.id}" ${p?.categoryId === c.id ? 'selected' : ''}>${Utils.escapeHtml(c.name)}</option>`).join('')}
                </select>
              </div>
              <div class="field">
                <label>Satuan</label>
                <select id="pf-unit">
                  ${state.units.map((u) => `<option value="${u.id}" ${p?.unitId === u.id ? 'selected' : ''}>${Utils.escapeHtml(u.name)} (${Utils.escapeHtml(u.symbol)})</option>`).join('')}
                </select>
              </div>
            </div>
            <div class="grid-form-2">
              <div class="field"><label>Merek</label><input id="pf-brand" value="${Utils.escapeHtml(p?.brand || 'Umum')}" /></div>
              <div class="field"><label>Barcode Utama</label><input id="pf-barcode" class="mono" value="${Utils.escapeHtml(primaryBarcode)}" placeholder="EAN-13 / Code128" /></div>
            </div>
            <div class="grid-form-2">
              <div class="field"><label>Harga Beli (Rp) *</label><input id="pf-cost" type="number" min="0" required class="tabular" value="${p ? p.costPrice : 0}" /></div>
              <div class="field"><label>Harga Jual (Rp) *</label><input id="pf-sell" type="number" min="0" required class="tabular" value="${p ? p.sellPrice : 0}" /></div>
            </div>
            <div class="grid-form-2">
              <div class="field"><label>HPP (Rp)</label><input id="pf-hpp" type="number" min="0" class="tabular" value="${p ? (p.hpp ?? p.costPrice) : 0}" /></div>
              <div class="field"><label>Pajak (%)</label><input id="pf-tax-rate" type="number" min="0" max="100" step="0.01" class="tabular" value="${p ? (p.taxRate ?? 0) : 0}" /></div>
            </div>
            <div class="grid-form-2">
              ${!p ? `<div class="field"><label>Stok Awal</label><input id="pf-stock" type="number" min="0" class="tabular" value="0" /></div>` : `<div class="field"><label>Alasan Perubahan Harga (opsional)</label><input id="pf-reason" placeholder="Contoh: Penyesuaian modal supplier" /></div>`}
              <div class="field"><label>Batas Stok Minimum</label><input id="pf-minstock" type="number" min="0" class="tabular" value="${p ? p.minStock : 5}" /></div>
            </div>
            <div class="grid-form-2">
              <div class="field"><label>Subkategori (opsional)</label><input id="pf-subcategory" type="number" min="1" value="${p?.subcategoryId || ''}" placeholder="ID subkategori" /></div>
              <div class="field"><label>Berat (gram)</label><input id="pf-weight" type="number" min="0" step="0.01" value="${p?.weight || 0}" /></div>
            </div>
            <div class="field">
              <label>Gambar Produk (JPG, PNG, WebP, maks. 5 MB)</label>
              <input id="pf-image-file" type="file" accept="image/jpeg,image/png,image/webp" capture="environment" />
              <div id="pf-image-preview" style="margin-top:8px;">
                ${(p?.images || []).map((img) => `<img src="${Utils.escapeHtml(img.imageUrl)}" alt="" style="width:64px;height:64px;object-fit:cover;border-radius:8px;margin-right:6px;" />`).join('') ||
                  (p?.imageUrl ? `<img src="${Utils.escapeHtml(p.imageUrl)}" alt="" style="width:64px;height:64px;object-fit:cover;border-radius:8px;" />` : '')}
              </div>
              <input id="pf-image" type="hidden" value="${Utils.escapeHtml(p?.imageUrl || '')}" />
            </div>
            <div class="field"><label>Deskripsi</label><textarea id="pf-desc">${Utils.escapeHtml(p?.description || '')}</textarea></div>

            <div class="card" style="background:var(--bg);margin-bottom:14px;">
              <div class="card-header" style="margin-bottom:8px;">
                <strong style="font-size:13px;">Varian Produk (Opsional)</strong>
                <button type="button" id="btn-add-variant-row" class="btn btn-sm btn-outline">+ Tambah Varian</button>
              </div>
              <div id="variants-list-box" style="display:flex;flex-direction:column;gap:8px;">
                ${
                  variants.length === 0
                    ? `<p class="text-muted" style="margin:0;font-size:12px;">Kosongkan jika produk tidak memiliki varian ukuran/warna/rasa.</p>`
                    : variants
                        .map(
                          (v, i) => `
                          <div style="display:grid;grid-template-columns:1.2fr 1fr 0.8fr 0.8fr ${v.id ? '' : '0.6fr '}32px;gap:6px;align-items:center;">
                            <input class="input var-name" data-idx="${i}" value="${Utils.escapeHtml(v.name)}" placeholder="Nama Varian" />
                            <input class="input mono var-sku" data-idx="${i}" value="${Utils.escapeHtml(v.sku)}" placeholder="SKU Varian" />
                            <input type="number" min="0" class="input tabular var-cost" data-idx="${i}" value="${v.costPrice}" placeholder="HPP" />
                            <input type="number" min="0" class="input tabular var-sell" data-idx="${i}" value="${v.sellPrice}" placeholder="Jual" />
                            ${!v.id ? `<input type="number" min="0" class="input tabular var-stock" data-idx="${i}" value="${v.stock || 0}" placeholder="Stok" />` : ''}
                            <button type="button" class="btn-icon danger var-del" data-idx="${i}">✕</button>
                          </div>
                        `
                        )
                        .join('')
                }
              </div>
            </div>

            <div class="toolbar" style="justify-content:flex-end;">
              <button type="button" class="btn btn-outline" data-action="close-modal">Batal</button>
              <button type="submit" class="btn btn-primary">${p ? 'Simpan Perubahan' : 'Simpan Produk'}</button>
            </div>
          </form>
          `,
          true
        );

        const syncVariantInputs = () => {
          document.querySelectorAll('.var-name').forEach((el) => { variants[Number(el.dataset.idx)].name = el.value; });
          document.querySelectorAll('.var-sku').forEach((el) => { variants[Number(el.dataset.idx)].sku = el.value; });
          document.querySelectorAll('.var-cost').forEach((el) => { variants[Number(el.dataset.idx)].costPrice = Number(el.value) || 0; });
          document.querySelectorAll('.var-sell').forEach((el) => { variants[Number(el.dataset.idx)].sellPrice = Number(el.value) || 0; });
          document.querySelectorAll('.var-stock').forEach((el) => { variants[Number(el.dataset.idx)].stock = Number(el.value) || 0; });
        };

        document.getElementById('btn-add-variant-row')?.addEventListener('click', () => {
          syncVariantInputs();
          const baseSku = document.getElementById('pf-sku').value.trim() || 'SKU';
          variants.push({
            name: '',
            sku: `${baseSku}-V${variants.length + 1}`,
            costPrice: Number(document.getElementById('pf-cost').value) || 0,
            sellPrice: Number(document.getElementById('pf-sell').value) || 0,
            stock: 0,
          });
          renderForm();
        });

        document.querySelectorAll('.var-del').forEach((b) => {
          b.addEventListener('click', () => {
            syncVariantInputs();
            variants.splice(Number(b.dataset.idx), 1);
            renderForm();
          });
        });

        document.getElementById('pf-image-file')?.addEventListener('change', async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
            UI.toast('Format gambar harus JPG, PNG, atau WebP.', 'error');
            e.target.value = '';
            return;
          }
          if (file.size > 5 * 1024 * 1024) {
            UI.toast('Ukuran gambar maksimal 5 MB.', 'error');
            e.target.value = '';
            return;
          }
          const preview = document.getElementById('pf-image-preview');
          const objectUrl = URL.createObjectURL(file);
          if (preview) preview.innerHTML = `<img src="${objectUrl}" alt="Preview" style="width:96px;height:96px;object-fit:cover;border-radius:8px;" />`;
          const img = await createImageBitmap(file).catch(() => null);
          if (img) {
            const maxSide = 1600;
            const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(img.width * scale));
            canvas.height = Math.max(1, Math.round(img.height * scale));
            const context = canvas.getContext('2d');
            context?.drawImage(img, 0, 0, canvas.width, canvas.height);
            e.target.dataset.compressed = canvas.toDataURL(file.type, 0.82);
            if (preview) preview.innerHTML = `<img src="${e.target.dataset.compressed}" alt="Preview" style="width:96px;height:96px;object-fit:cover;border-radius:8px;" />`;
          }
        });

        document.getElementById('product-crud-form')?.addEventListener('submit', async (e) => {
          e.preventDefault();
          syncVariantInputs();
          const payload = {
            name: document.getElementById('pf-name').value.trim(),
            sku: document.getElementById('pf-sku').value.trim(),
            categoryId: document.getElementById('pf-cat').value || null,
            unitId: document.getElementById('pf-unit').value || null,
            brand: document.getElementById('pf-brand').value.trim(),
            barcode: document.getElementById('pf-barcode').value.trim(),
            costPrice: Number(document.getElementById('pf-cost').value) || 0,
            sellPrice: Number(document.getElementById('pf-sell').value) || 0,
            hpp: Number(document.getElementById('pf-hpp')?.value) || 0,
            taxEnabled: (Number(document.getElementById('pf-tax-rate')?.value) || 0) > 0,
            taxRate: Number(document.getElementById('pf-tax-rate')?.value) || 0,
            subcategoryId: Number(document.getElementById('pf-subcategory')?.value) || null,
            weight: Number(document.getElementById('pf-weight')?.value) || 0,
            minStock: Number(document.getElementById('pf-minstock').value) || 5,
            imageUrl: document.getElementById('pf-image').value.trim(),
            description: document.getElementById('pf-desc').value.trim(),
            variants: variants.filter((v) => v.name.trim()),
          };
          if (!p) payload.stock = Number(document.getElementById('pf-stock')?.value) || 0;
          else payload.priceReason = document.getElementById('pf-reason')?.value.trim() || '';

          try {
            let savedProductId = p?.id || null;
            if (p) {
              await API.request(`/api/products/${p.id}`, { method: 'PUT', body: JSON.stringify(payload) });
              UI.toast('Produk berhasil diperbarui.');
            } else {
              const created = await API.request('/api/products', { method: 'POST', body: JSON.stringify(payload) });
              savedProductId = created.product?.id || null;
              UI.toast('Produk baru berhasil ditambahkan.');
            }
            const imageInput = document.getElementById('pf-image-file');
            const imageFile = imageInput?.files?.[0];
            if (savedProductId && imageFile) {
              let dataUrl = imageInput.dataset.compressed;
              if (!dataUrl) {
                dataUrl = await new Promise((resolve, reject) => {
                  const reader = new FileReader();
                  reader.onload = () => resolve(reader.result);
                  reader.onerror = () => reject(reader.error);
                  reader.readAsDataURL(imageFile);
                });
              }
              await API.request(`/api/products/${savedProductId}/images`, {
                method: 'POST',
                body: JSON.stringify({ dataUrl, isPrimary: true }),
              });
              UI.toast('Produk dan gambar berhasil disimpan.');
            }
            UI.closeModal();
            Catalog.load();
          } catch (err) {
            UI.toast(err.message, 'error');
          }
        });
      };

      renderForm();
    },

    async openPriceHistory(productId) {
      const p = state.catAllProducts.find((x) => x.id === Number(productId)) || state.catData.products.find((x) => x.id === Number(productId));
      try {
        const res = await API.request(`/api/products/${productId}/price-history`);
        const hist = res.history || [];
        UI.openModal(
          `Riwayat Harga — ${p ? p.name : `#${productId}`}`,
          hist.length === 0
            ? `<p class="text-muted">Belum ada catatan perubahan harga untuk produk ini.</p>`
            : `<div class="table-wrap">
                 <table class="data-table">
                   <thead><tr><th>Tanggal</th><th>Varian</th><th>HPP</th><th>Harga Jual</th><th>Petugas</th><th>Alasan</th></tr></thead>
                   <tbody>
                     ${hist
                       .map(
                         (h) => `
                         <tr>
                           <td>${Utils.formatDateTimeID(h.createdAt)}</td>
                           <td>${Utils.escapeHtml(h.variantName || 'Utama')}</td>
                           <td class="tabular">${Utils.formatIDR(h.oldCostPrice)} → <strong>${Utils.formatIDR(h.newCostPrice)}</strong></td>
                           <td class="tabular">${Utils.formatIDR(h.oldSellPrice)} → <strong class="text-brand">${Utils.formatIDR(h.newSellPrice)}</strong></td>
                           <td>${Utils.escapeHtml(h.userName)}</td>
                           <td>${Utils.escapeHtml(h.reason)}</td>
                         </tr>
                       `
                       )
                       .join('')}
                   </tbody>
                 </table>
               </div>`,
          true
        );
      } catch (err) {
        UI.toast(err.message, 'error');
      }
    },

    openStockAdjust(productId) {
      const p = state.catAllProducts.find((x) => x.id === Number(productId)) || state.catData.products.find((x) => x.id === Number(productId));
      if (!p) return;
      UI.openModal(
        `Penyesuaian Stok — ${p.name}`,
        `
        <form id="stock-adjust-form">
          ${
            p.variants?.length
              ? `<div class="field">
                   <label>Pilih Varian</label>
                   <select id="sa-variant">
                     ${p.variants.map((v) => `<option value="${v.id}">${Utils.escapeHtml(v.name)} (Stok saat ini: ${v.stock})</option>`).join('')}
                   </select>
                 </div>`
              : `<p class="text-muted" style="margin-top:0;">Stok saat ini: <strong>${p.stock} ${Utils.escapeHtml(p.unitSymbol || 'pcs')}</strong></p>`
          }
          <div class="grid-form-2">
            <div class="field">
              <label>Jenis Mutasi</label>
              <select id="sa-type">
                <option value="IN">Stok Masuk (+)</option>
                <option value="OUT">Stok Keluar / Rusak (-)</option>
                <option value="ADJUSTMENT">Stok Opname (Set Nilai Akhir)</option>
              </select>
            </div>
            <div class="field">
              <label>Jumlah</label>
              <input id="sa-qty" type="number" min="0" required value="1" class="tabular" />
            </div>
          </div>
          <div class="field">
            <label>Catatan / Keterangan</label>
            <input id="sa-note" placeholder="Contoh: Barang datang dari supplier / hasil stok opname" />
          </div>
          <div class="toolbar" style="justify-content:flex-end;">
            <button type="button" class="btn btn-outline" data-action="close-modal">Batal</button>
            <button type="submit" class="btn btn-primary">Simpan Stok</button>
          </div>
        </form>
        `
      );
      document.getElementById('stock-adjust-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await API.request('/api/inventory/adjust', {
            method: 'POST',
            body: JSON.stringify({
              productId: p.id,
              variantId: document.getElementById('sa-variant')?.value || null,
              type: document.getElementById('sa-type').value,
              quantity: Number(document.getElementById('sa-qty').value) || 0,
              note: document.getElementById('sa-note').value.trim(),
            }),
          });
          UI.closeModal();
          UI.toast('Stok barang berhasil diperbarui.');
          Catalog.load();
        } catch (err) {
          UI.toast(err.message, 'error');
        }
      });
    },

    async openLabelModal(productId) {
      const p = state.catAllProducts.find((x) => x.id === Number(productId)) || state.catData.products.find((x) => x.id === Number(productId));
      if (!p) return;
      const code = (p.barcodes || [])[0]?.barcode || p.sku;
      let qrImg = '';
      try {
        if (window.QRCode && window.QRCode.toDataURL) {
          qrImg = await window.QRCode.toDataURL(code, { width: 96, margin: 1 });
        }
      } catch {
        qrImg = '';
      }

      const renderLabels = (count) => {
        const bcSvg = Utils.renderCode128Svg(code);
        return Array.from({ length: count })
          .map(
            () => `
            <div class="barcode-label-card">
              <div style="font-size:11px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${Utils.escapeHtml(p.name)}</div>
              <div style="font-size:12px;font-weight:800;color:var(--brand);margin:2px 0;">${Utils.formatIDR(p.sellPrice)}</div>
              ${bcSvg}
              <div style="display:flex;align-items:center;justify-content:center;gap:6px;margin-top:2px;">
                <span class="mono" style="font-size:10px;">${Utils.escapeHtml(code)}</span>
                ${qrImg ? `<img src="${qrImg}" alt="QR" style="width:24px;height:24px;" />` : ''}
              </div>
            </div>
          `
          )
          .join('');
      };

      UI.openModal(
        `Cetak Label Barcode & QR — ${p.name}`,
        `
        <div class="toolbar no-print" style="justify-content:space-between;margin-bottom:12px;">
          <label style="display:flex;align-items:center;gap:8px;font-size:13px;">
            Jumlah Label:
            <input id="label-count-inp" type="number" min="1" max="30" value="6" class="input" style="width:80px;" />
          </label>
          <button type="button" id="btn-print-labels" class="btn btn-primary">Cetak Lembar Label</button>
        </div>
        <div id="label-preview-grid" class="label-grid">${renderLabels(6)}</div>
        `,
        true
      );

      document.getElementById('label-count-inp')?.addEventListener('input', (e) => {
        const cnt = Math.min(30, Math.max(1, Number(e.target.value) || 1));
        document.getElementById('label-preview-grid').innerHTML = renderLabels(cnt);
      });
      document.getElementById('btn-print-labels')?.addEventListener('click', () => {
        const cnt = Math.min(30, Math.max(1, Number(document.getElementById('label-count-inp').value) || 6));
        document.getElementById('print-sheet').innerHTML = `<div class="label-grid">${renderLabels(cnt)}</div>`;
        window.print();
      });
    },

    openCategoryUnitModal() {
      const prodCats = state.categories.filter((c) => c.type === 'product' && c.isActive);
      UI.openModal(
        'Kelola Kategori Produk & Satuan',
        `
        <div class="grid-2">
          <div>
            <h4 style="margin:0 0 8px;">Kategori Produk</h4>
            <form id="add-prod-cat-form" style="display:flex;gap:6px;margin-bottom:10px;">
              <input id="new-prod-cat" class="input" placeholder="Nama kategori baru" required />
              <button type="submit" class="btn btn-primary btn-sm">Tambah</button>
            </form>
            <div style="display:flex;flex-direction:column;gap:6px;">
              ${prodCats
                .map(
                  (c) => `
                  <div style="display:flex;justify-content:space-between;align-items:center;padding:6px 8px;border:1px solid var(--border);border-radius:4px;">
                    <span>${Utils.escapeHtml(c.name)}</span>
                    <button type="button" class="btn-icon danger" data-del-cat="${c.id}">✕</button>
                  </div>
                `
                )
                .join('')}
            </div>
          </div>
          <div>
            <h4 style="margin:0 0 8px;">Satuan Produk</h4>
            <form id="add-unit-form" style="display:grid;grid-template-columns:1fr 70px auto;gap:6px;margin-bottom:10px;">
              <input id="new-unit-name" class="input" placeholder="Nama (cth: Lusin)" required />
              <input id="new-unit-sym" class="input" placeholder="lsn" required />
              <button type="submit" class="btn btn-primary btn-sm">Tambah</button>
            </form>
            <div style="display:flex;flex-direction:column;gap:6px;">
              ${state.units
                .map(
                  (u) => `
                  <div style="display:flex;justify-content:space-between;padding:6px 8px;border:1px solid var(--border);border-radius:4px;">
                    <span>${Utils.escapeHtml(u.name)}</span>
                    <span class="mono text-muted">${Utils.escapeHtml(u.symbol)}</span>
                  </div>
                `
                )
                .join('')}
            </div>
          </div>
        </div>
        `,
        true
      );

      document.getElementById('add-prod-cat-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await API.request('/api/categories', {
            method: 'POST',
            body: JSON.stringify({ name: document.getElementById('new-prod-cat').value.trim(), type: 'product' }),
          });
          await Auth.loadAppContext();
          Catalog.openCategoryUnitModal();
          Catalog.render();
        } catch (err) {
          UI.toast(err.message, 'error');
        }
      });

      document.getElementById('add-unit-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await API.request('/api/units', {
            method: 'POST',
            body: JSON.stringify({
              name: document.getElementById('new-unit-name').value.trim(),
              symbol: document.getElementById('new-unit-sym').value.trim(),
            }),
          });
          await Auth.loadAppContext();
          Catalog.openCategoryUnitModal();
        } catch (err) {
          UI.toast(err.message, 'error');
        }
      });

      document.querySelectorAll('[data-del-cat]').forEach((b) => {
        b.addEventListener('click', async () => {
          try {
            await API.request(`/api/categories/${b.dataset.delCat}`, { method: 'DELETE' });
            await Auth.loadAppContext();
            Catalog.openCategoryUnitModal();
          } catch (err) {
            UI.toast(err.message, 'error');
          }
        });
      });
    },

    exportCsv() {
      const rows = (state.catAllProducts.length ? state.catAllProducts : state.catData.products).map((p) => ({
        sku: p.sku,
        name: p.name,
        category: p.categoryName,
        brand: p.brand,
        unit: p.unitSymbol,
        barcode: (p.barcodes || [])[0]?.barcode || '',
        costPrice: p.costPrice,
        sellPrice: p.sellPrice,
        stock: p.stock,
        minStock: p.minStock,
        description: p.description,
      }));
      const csv = Utils.serializeCsv(rows);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `katalog-kasirkita-${Utils.toLocalDateStr()}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      UI.toast('Katalog berhasil diekspor ke CSV.');
    },

    openImportCsvModal() {
      UI.openModal(
        'Import Katalog Produk (CSV)',
        `
        <p class="text-muted" style="margin-top:0;">Unggah file CSV dengan kolom: SKU, Nama Produk, Kategori, Merek, Satuan, Barcode, Harga Beli, Harga Jual, Stok, Stok Minimum, Deskripsi.</p>
        <div class="field">
          <label>Pilih File CSV</label>
          <input id="import-csv-file" type="file" accept=".csv,text/csv" />
        </div>
        <div id="import-csv-preview"></div>
        `
      );
      document.getElementById('import-csv-file')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const text = await file.text();
        const parsed = Utils.parseCsv(text);
        const prevEl = document.getElementById('import-csv-preview');
        if (parsed.rows.length === 0) {
          prevEl.innerHTML = `<div class="alert alert-danger">${Utils.escapeHtml(parsed.errors.join('; '))}</div>`;
          return;
        }
        prevEl.innerHTML = `
          <div class="alert alert-info">Siap mengimpor <strong>${parsed.rows.length}</strong> produk.</div>
          <button type="button" id="btn-run-csv-import" class="btn btn-primary btn-block">Jalankan Import Sekarang</button>
        `;
        document.getElementById('btn-run-csv-import')?.addEventListener('click', async () => {
          try {
            const res = await API.request('/api/products/import-csv', {
              method: 'POST',
              body: JSON.stringify({ rows: parsed.rows }),
            });
            UI.closeModal();
            UI.toast(`${res.importedCount} produk berhasil diimpor.`);
            Catalog.load();
          } catch (err) {
            UI.toast(err.message, 'error');
          }
        });
      });
    },
  };

  // ---------------------------------------------------------------------------
  // FINANCE & ACCOUNTING MODULE
  // ---------------------------------------------------------------------------
  const Finance = {
    async load() {
      const root = document.getElementById('view-finance');
      if (!root) return;
      root.innerHTML = `<div class="card">Memuat laporan keuangan &amp; arus kas...</div>`;
      try {
        const params = new URLSearchParams({ preset: state.finPreset });
        if (state.user?.roleCode === 'OWNER' && state.ownerBranchFilter) {
          params.set('branchId', state.ownerBranchFilter);
        }
        if (state.finPreset === 'custom' && state.finCustomStart) {
          params.set('startDate', state.finCustomStart);
          params.set('endDate', state.finCustomEnd || state.finCustomStart);
        }
        state.finData = await API.request(`/api/finance/summary?${params.toString()}`);
        Finance.render();
      } catch (err) {
        root.innerHTML = `<div class="alert alert-danger">${Utils.escapeHtml(err.message)}</div>`;
      }
    },

    render() {
      const root = document.getElementById('view-finance');
      const d = state.finData;
      if (!d) return;
      const c = d.current;
      const prev = d.previous;
      const canManage = Utils.hasPerm('finance.manage');
      const isConsolidated = state.user?.roleCode === 'OWNER' && !state.ownerBranchFilter;
      const revDelta = prev.totalRevenue > 0 ? Math.round(((c.totalRevenue - prev.totalRevenue) / prev.totalRevenue) * 100) : 0;

      root.innerHTML = `
        <div class="page-header">
          <div>
            <h1 class="page-title">Keuangan, HPP &amp; Laba Bersih</h1>
            <p class="page-sub">${Utils.escapeHtml(Navigation.getOwnerBranchFilterLabel())} · Memisahkan omzet penjualan, HPP modal barang, laba kotor, restock kas keluar, dan estimasi laba bersih.</p>
          </div>
          <div class="toolbar">
            ${Navigation.renderOwnerBranchFilter('fin-branch-filter')}
            ${canManage ? `<button type="button" class="btn btn-outline" data-action="open-income-modal">+ Pemasukan Manual</button>` : ''}
            ${canManage ? `<button type="button" class="btn btn-primary" data-action="open-expense-modal">+ Catat Pengeluaran</button>` : ''}
          </div>
        </div>

        <div class="tabs-bar">
          ${[
            ['today', 'Hari Ini'],
            ['last7days', '7 Hari'],
            ['thisMonth', 'Bulan Ini'],
            ['lastMonth', 'Bulan Lalu'],
            ['custom', 'Khusus'],
          ]
            .map(([k, lbl]) => `<button type="button" class="tab-btn ${state.finPreset === k ? 'active' : ''}" data-fin-preset="${k}">${lbl}</button>`)
            .join('')}
        </div>

        ${
          state.finPreset === 'custom'
            ? `<div class="card" style="margin-bottom:14px;">
                 <form id="fin-custom-form" class="toolbar">
                   <input id="fin-start" type="date" class="input" style="width:auto;" value="${Utils.escapeHtml(state.finCustomStart || d.range.startDate)}" />
                   <span>s/d</span>
                   <input id="fin-end" type="date" class="input" style="width:auto;" value="${Utils.escapeHtml(state.finCustomEnd || d.range.endDate)}" />
                   <button type="submit" class="btn btn-primary btn-sm">Terapkan</button>
                 </form>
               </div>`
            : ''
        }

        <div class="kpi-grid kpi-grid-4">
          <div class="kpi-card">
            <div class="kpi-label">Total Pendapatan Usaha</div>
            <div class="kpi-value text-brand">${Utils.formatIDR(c.totalRevenue)}</div>
            <div class="kpi-meta">${revDelta >= 0 ? '+' : ''}${revDelta}% vs periode sebelumnya</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">HPP (Modal Barang Terjual)</div>
            <div class="kpi-value">${Utils.formatIDR(c.totalCogs)}</div>
            <div class="kpi-meta">Omzet Penjualan: ${Utils.formatIDR(c.salesOmzet)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Laba Kotor (Pendapatan - HPP)</div>
            <div class="kpi-value">${Utils.formatIDR(c.grossProfit)}</div>
            <div class="kpi-meta">Margin Kotor: ${c.grossMarginPct}%</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Estimasi Laba Bersih</div>
            <div class="kpi-value ${c.estimatedNetProfit >= 0 ? 'text-brand' : 'text-danger'}">${Utils.formatIDR(c.estimatedNetProfit)}</div>
            <div class="kpi-meta">Arus Kas Bersih: ${Utils.formatIDR(c.netCashFlow)}</div>
          </div>
        </div>

        <div class="card" style="margin-bottom:14px;background:var(--bg);">
          <div class="fw-700" style="margin-bottom:6px;">Rumus Perhitungan Laba Akurat</div>
          <div style="font-size:12px;color:var(--text-secondary);line-height:1.6;">
            <strong>1. Pendapatan Usaha:</strong> Omzet Net (${Utils.formatIDR(c.salesOmzet)}) + Pemasukan Lain (${Utils.formatIDR(c.otherIncome)}) = <strong>${Utils.formatIDR(c.totalRevenue)}</strong><br>
            <strong>2. Laba Kotor:</strong> Pendapatan Usaha - HPP Barang Terjual (${Utils.formatIDR(c.totalCogs)}) = <strong>${Utils.formatIDR(c.grossProfit)}</strong><br>
            <strong>3. Estimasi Laba Bersih:</strong> Laba Kotor - Beban Operasional (${Utils.formatIDR(c.operatingExpenses)}) = <strong>${Utils.formatIDR(c.estimatedNetProfit)}</strong>
            <span class="text-muted">(Belanja restock stok sebesar ${Utils.formatIDR(c.restockExpenses)} dicatat sebagai arus kas keluar persediaan agar tidak dihitung ganda dengan HPP).</span>
          </div>
        </div>

        <div class="grid-2" style="margin-bottom:14px;">
          <div class="card">
            <div class="card-header"><h2 class="card-title">Rekap Pemasukan per Kategori</h2></div>
            ${
              d.incomeBreakdown.length === 0
                ? `<p class="text-muted">Belum ada pemasukan pada periode ini.</p>`
                : d.incomeBreakdown
                    .map((item) => {
                      const pct = c.totalRevenue > 0 ? Math.min(100, Math.round((item.amount / c.totalRevenue) * 100)) : 0;
                      return `
                        <div style="margin-bottom:10px;">
                          <div class="summary-row" style="font-size:12px;margin-bottom:4px;">
                            <span>${Utils.escapeHtml(item.category)}</span>
                            <strong class="tabular">${Utils.formatIDR(item.amount)}</strong>
                          </div>
                          <div class="bar-progress"><div class="bar-progress-fill" style="width:${pct}%;"></div></div>
                        </div>
                      `;
                    })
                    .join('')
            }
          </div>

          <div class="card">
            <div class="card-header"><h2 class="card-title">Rekap Pengeluaran per Kategori</h2></div>
            ${
              d.expenseBreakdown.length === 0
                ? `<p class="text-muted">Belum ada pengeluaran pada periode ini.</p>`
                : d.expenseBreakdown
                    .map((item) => {
                      const pct = c.totalCashOut > 0 ? Math.min(100, Math.round((item.amount / c.totalCashOut) * 100)) : 0;
                      return `
                        <div style="margin-bottom:10px;">
                          <div class="summary-row" style="font-size:12px;margin-bottom:4px;">
                            <span>${Utils.escapeHtml(item.category)}</span>
                            <strong class="tabular">${Utils.formatIDR(item.amount)}</strong>
                          </div>
                          <div class="bar-progress"><div class="bar-progress-fill" style="width:${pct}%;background:#f59e0b;"></div></div>
                        </div>
                      `;
                    })
                    .join('')
            }
          </div>
        </div>

        <div class="grid-2">
          <div class="card">
            <div class="card-header"><h2 class="card-title">Catatan Pengeluaran</h2></div>
            <div class="table-wrap" style="border:none;">
              <table class="data-table">
                <thead><tr><th>Tanggal</th><th>Judul &amp; Kategori</th><th class="text-right">Nominal</th><th>Aksi</th></tr></thead>
                <tbody>
                  ${
                    d.expenses.length === 0
                      ? `<tr><td colspan="4" class="text-center text-muted">Belum ada pengeluaran.</td></tr>`
                      : d.expenses
                          .map(
                            (e) => `
                            <tr>
                              <td>${Utils.formatDateShort(e.expenseDate)}</td>
                                <td>
                                  <div class="fw-600">${Utils.escapeHtml(e.title)}</div>
                                  <div class="text-muted" style="font-size:11px;">${Utils.escapeHtml(e.categoryName)} · ${Utils.escapeHtml(e.paymentMethod)}${isConsolidated && e.branchName ? ` · ${Utils.escapeHtml(e.branchName)}` : ''}</div>
                                </td>
                                <td class="text-right fw-700 tabular text-danger">${Utils.formatIDR(e.amount)}</td>
                                <td>
                                  <div class="toolbar">
                                    ${e.attachmentDataUrl ? `<button type="button" class="btn btn-sm btn-subtle" data-view-receipt="${Utils.escapeHtml(e.attachmentDataUrl)}">Bukti</button>` : ''}
                                    ${canManage ? `<button type="button" class="btn btn-sm btn-danger-outline" data-del-expense="${e.id}">Hapus</button>` : ''}
                                  </div>
                                </td>
                              </tr>
                            `
                            )
                            .join('')
                    }
                  </tbody>
                </table>
              </div>
            </div>

            <div class="card">
              <div class="card-header"><h2 class="card-title">Catatan Pemasukan</h2></div>
              <div class="table-wrap" style="border:none;">
                <table class="data-table">
                  <thead><tr><th>Tanggal</th><th>Keterangan</th><th class="text-right">Nominal</th><th>Aksi</th></tr></thead>
                  <tbody>
                    ${
                      d.incomes.length === 0
                        ? `<tr><td colspan="4" class="text-center text-muted">Belum ada pemasukan.</td></tr>`
                        : d.incomes
                            .map(
                              (inc) => `
                              <tr>
                                <td>${Utils.formatDateShort(inc.incomeDate)}</td>
                                <td>
                                  <div class="fw-600">${Utils.escapeHtml(inc.description)}</div>
                                  <div class="text-muted" style="font-size:11px;">${Utils.escapeHtml(inc.categoryName)} · ${Utils.escapeHtml(inc.paymentMethod)}${isConsolidated && inc.branchName ? ` · ${Utils.escapeHtml(inc.branchName)}` : ''}</div>
                                </td>
                                <td class="text-right fw-700 tabular text-brand">${Utils.formatIDR(inc.amount)}</td>
                                <td>
                                  ${inc.sourceType !== 'SALE' && canManage ? `<button type="button" class="btn btn-sm btn-danger-outline" data-del-income="${inc.id}">Hapus</button>` : `<span class="tag">POS</span>`}
                                </td>
                              </tr>
                            `
                            )
                            .join('')
                    }
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        `;

      Navigation.bindOwnerBranchFilter('fin-branch-filter', () => Finance.load());
      document.querySelectorAll('[data-fin-preset]').forEach((b) => {
        b.addEventListener('click', () => { state.finPreset = b.dataset.finPreset; Finance.load(); });
      });
      document.getElementById('fin-custom-form')?.addEventListener('submit', (e) => {
        e.preventDefault();
        state.finCustomStart = document.getElementById('fin-start').value;
        state.finCustomEnd = document.getElementById('fin-end').value;
        Finance.load();
      });
    },

    openIncomeModal() {
      const incCats = state.categories.filter((c) => c.type === 'income' && c.isActive);
      UI.openModal(
        'Catat Pemasukan Manual',
        `
        <form id="income-form">
          <div class="grid-form-2">
            <div class="field"><label>Tanggal</label><input id="inc-date" type="date" value="${Utils.toLocalDateStr()}" required /></div>
            <div class="field">
              <label>Kategori</label>
              <select id="inc-cat">
                ${incCats.map((c) => `<option value="${c.id}">${Utils.escapeHtml(c.name)}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="field"><label>Keterangan Pemasukan *</label><input id="inc-desc" required placeholder="Contoh: Jasa bungkus kado atau komisi supplier" /></div>
          <div class="grid-form-2">
            <div class="field"><label>Nominal (Rp) *</label><input id="inc-amt" type="number" min="1" required class="tabular" /></div>
            <div class="field">
              <label>Metode Pembayaran</label>
              <select id="inc-method"><option value="TUNAI">Tunai</option><option value="TRANSFER">Transfer Bank</option><option value="QRIS">QRIS</option></select>
            </div>
          </div>
          <div class="toolbar" style="justify-content:flex-end;">
            <button type="button" class="btn btn-outline" data-action="close-modal">Batal</button>
            <button type="submit" class="btn btn-primary">Simpan Pemasukan</button>
          </div>
        </form>
        `
      );
      document.getElementById('income-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await API.request('/api/finance/income', {
            method: 'POST',
            body: JSON.stringify({
              branchId: state.user?.roleCode === 'OWNER' && state.ownerBranchFilter ? Number(state.ownerBranchFilter) : undefined,
              incomeDate: document.getElementById('inc-date').value,
              categoryId: document.getElementById('inc-cat').value || null,
              description: document.getElementById('inc-desc').value.trim(),
              amount: Number(document.getElementById('inc-amt').value) || 0,
              paymentMethod: document.getElementById('inc-method').value,
              sourceType: 'MANUAL',
            }),
          });
          UI.closeModal();
          UI.toast('Pemasukan manual berhasil dicatat.');
          Finance.load();
        } catch (err) {
          UI.toast(err.message, 'error');
        }
      });
    },

    openExpenseModal() {
      const expCats = state.categories.filter((c) => c.type === 'expense' && c.isActive);
      let attachmentName = '';
      let attachmentDataUrl = '';
      UI.openModal(
        'Catat Pengeluaran Usaha',
        `
        <form id="expense-form">
          <div class="grid-form-2">
            <div class="field"><label>Tanggal</label><input id="exp-date" type="date" value="${Utils.toLocalDateStr()}" required /></div>
            <div class="field">
              <label>Kategori Pengeluaran</label>
              <select id="exp-cat">
                ${expCats.map((c) => `<option value="${c.id}">${Utils.escapeHtml(c.name)}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="field"><label>Judul Pengeluaran *</label><input id="exp-title" required placeholder="Contoh: Tagihan listrik bulan ini / Restock kopi" /></div>
          <div class="grid-form-2">
            <div class="field"><label>Nominal (Rp) *</label><input id="exp-amt" type="number" min="1" required class="tabular" /></div>
            <div class="field">
              <label>Metode Pembayaran</label>
              <select id="exp-method"><option value="TUNAI">Tunai</option><option value="TRANSFER">Transfer Bank</option><option value="QRIS">QRIS</option></select>
            </div>
          </div>
          <div class="field"><label>Keterangan Tambahan</label><input id="exp-desc" placeholder="Opsional" /></div>
          <div class="field">
            <label>Lampiran Foto Nota / Bukti (Opsional, maks 400KB)</label>
            <input id="exp-file" type="file" accept="image/*" />
          </div>
          <div class="toolbar" style="justify-content:flex-end;">
            <button type="button" class="btn btn-outline" data-action="close-modal">Batal</button>
            <button type="submit" class="btn btn-primary">Simpan Pengeluaran</button>
          </div>
        </form>
        `
      );
      document.getElementById('exp-file')?.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        attachmentName = file.name;
        const reader = new FileReader();
        reader.onload = () => {
          attachmentDataUrl = String(reader.result || '').slice(0, 480000);
        };
        reader.readAsDataURL(file);
      });
      document.getElementById('expense-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await API.request('/api/finance/expenses', {
            method: 'POST',
            body: JSON.stringify({
              branchId: state.user?.roleCode === 'OWNER' && state.ownerBranchFilter ? Number(state.ownerBranchFilter) : undefined,
              expenseDate: document.getElementById('exp-date').value,
              categoryId: document.getElementById('exp-cat').value || null,
              title: document.getElementById('exp-title').value.trim(),
              description: document.getElementById('exp-desc').value.trim(),
              amount: Number(document.getElementById('exp-amt').value) || 0,
              paymentMethod: document.getElementById('exp-method').value,
              attachmentName,
              attachmentDataUrl,
            }),
          });
          UI.closeModal();
          UI.toast('Pengeluaran berhasil dicatat.');
          Finance.load();
        } catch (err) {
          UI.toast(err.message, 'error');
        }
      });
    },
  };

  // ---------------------------------------------------------------------------
  // TRANSACTIONS HISTORY, VOID & REFUND MODULE
  // ---------------------------------------------------------------------------
  const Transactions = {
    async load() {
      const root = document.getElementById('view-transactions');
      if (!root) return;
      try {
        const params = new URLSearchParams({ page: String(state.txPage), limit: '20' });
        if (state.user?.roleCode === 'OWNER' && state.ownerBranchFilter) {
          params.set('branchId', state.ownerBranchFilter);
        }
        if (state.txStartDate) params.set('startDate', state.txStartDate);
        if (state.txEndDate) params.set('endDate', state.txEndDate);
        if (state.txMethod !== 'ALL') params.set('paymentMethod', state.txMethod);
        if (state.txStatus !== 'ALL') params.set('status', state.txStatus);
        if (state.txSearch.trim()) params.set('search', state.txSearch.trim());
        state.txData = await API.request(`/api/sales?${params.toString()}`);
        Transactions.render();
      } catch (err) {
        root.innerHTML = `<div class="alert alert-danger">${Utils.escapeHtml(err.message)}</div>`;
      }
    },

    render() {
      const root = document.getElementById('view-transactions');
      const { sales: rows, pagination } = state.txData;
      const isConsolidated = state.user?.roleCode === 'OWNER' && !state.ownerBranchFilter;

      root.innerHTML = `
        <div class="page-header">
          <div>
            <h1 class="page-title">Riwayat Transaksi &amp; Retur</h1>
            <p class="page-sub">${Utils.escapeHtml(Navigation.getOwnerBranchFilterLabel())} · Telusuri nota penjualan, cetak ulang struk, proses refund parsial/penuh, atau batalkan transaksi.</p>
          </div>
        </div>

        <div class="card" style="margin-bottom:12px;">
          <div class="toolbar">
            ${Navigation.renderOwnerBranchFilter('tx-branch-filter')}
            <input id="tx-search" class="input" style="flex:1;min-width:180px;" type="search" value="${Utils.escapeHtml(state.txSearch)}" placeholder="Cari nomor nota, pelanggan, atau produk..." />
            <input id="tx-start" type="date" class="input" style="width:auto;" value="${Utils.escapeHtml(state.txStartDate)}" />
            <input id="tx-end" type="date" class="input" style="width:auto;" value="${Utils.escapeHtml(state.txEndDate)}" />
            <select id="tx-method" class="select" style="width:auto;">
              <option value="ALL">Semua Metode</option>
              ${['TUNAI', 'QRIS', 'TRANSFER', 'KARTU'].map((m) => `<option value="${m}" ${state.txMethod === m ? 'selected' : ''}>${m}</option>`).join('')}
            </select>
            <select id="tx-status" class="select" style="width:auto;">
              <option value="ALL">Semua Status</option>
              <option value="COMPLETED" ${state.txStatus === 'COMPLETED' ? 'selected' : ''}>Selesai</option>
              <option value="PARTIAL_REFUND" ${state.txStatus === 'PARTIAL_REFUND' ? 'selected' : ''}>Refund Sebagian</option>
              <option value="REFUNDED" ${state.txStatus === 'REFUNDED' ? 'selected' : ''}>Direfund</option>
              <option value="VOIDED" ${state.txStatus === 'VOIDED' ? 'selected' : ''}>Dibatalkan (Void)</option>
            </select>
          </div>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr><th>No. Nota</th><th>Waktu</th><th>Pelanggan &amp; Kasir</th><th>Pembayaran</th><th>Status</th><th class="text-right">Total</th><th>Aksi</th></tr>
            </thead>
            <tbody>
              ${
                rows.length === 0
                  ? `<tr><td colspan="7" class="text-center text-muted">Belum ada transaksi yang sesuai filter.</td></tr>`
                  : rows
                      .map(
                        (s) => `
                        <tr>
                          <td class="mono fw-700">${Utils.escapeHtml(s.invoiceNumber)}</td>
                          <td>${Utils.formatDateTimeID(s.soldAt)}</td>
                          <td>
                            <div class="fw-600">${Utils.escapeHtml(s.customerName)}</div>
                            <div class="text-muted" style="font-size:11px;">Kasir: ${Utils.escapeHtml(s.cashierName)}${isConsolidated && s.branchName ? ` · ${Utils.escapeHtml(s.branchName)}` : ''}</div>
                          </td>
                          <td><span class="tag">${Utils.escapeHtml(s.paymentSummary)}</span></td>
                          <td><span class="tag ${s.status === 'COMPLETED' ? 'tag-brand' : s.status === 'VOIDED' ? 'tag-danger' : 'tag-amber'}">${Utils.escapeHtml(s.status)}</span></td>
                          <td class="text-right fw-700 tabular">${Utils.formatIDR(s.grandTotal)}</td>
                          <td>
                            <div class="toolbar">
                              <button type="button" class="btn btn-sm btn-outline" data-tx-detail="${s.id}">Detail</button>
                              <button type="button" class="btn btn-sm btn-subtle" data-tx-print="${s.id}">Nota</button>
                            </div>
                          </td>
                        </tr>
                      `
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>

        <div class="pagination-bar">
          <span>Halaman ${pagination.page} dari ${pagination.totalPages} (${pagination.total} transaksi)</span>
          <div class="toolbar">
            <button type="button" class="btn btn-sm btn-outline" data-tx-page="${pagination.page - 1}" ${pagination.page <= 1 ? 'disabled' : ''}>← Sebelumnya</button>
            <button type="button" class="btn btn-sm btn-outline" data-tx-page="${pagination.page + 1}" ${pagination.page >= pagination.totalPages ? 'disabled' : ''}>Berikutnya →</button>
          </div>
        </div>
      `;

      Navigation.bindOwnerBranchFilter('tx-branch-filter', () => Transactions.load());
      document.getElementById('tx-search')?.addEventListener('change', (e) => { state.txSearch = e.target.value; state.txPage = 1; Transactions.load(); });
      document.getElementById('tx-start')?.addEventListener('change', (e) => { state.txStartDate = e.target.value; state.txPage = 1; Transactions.load(); });
      document.getElementById('tx-end')?.addEventListener('change', (e) => { state.txEndDate = e.target.value; state.txPage = 1; Transactions.load(); });
      document.getElementById('tx-method')?.addEventListener('change', (e) => { state.txMethod = e.target.value; state.txPage = 1; Transactions.load(); });
      document.getElementById('tx-status')?.addEventListener('change', (e) => { state.txStatus = e.target.value; state.txPage = 1; Transactions.load(); });
      document.querySelectorAll('[data-tx-page]').forEach((b) => {
        b.addEventListener('click', () => { state.txPage = Number(b.dataset.txPage); Transactions.load(); });
      });
    },

    openDetail(saleId) {
      const s = state.txData.sales.find((x) => x.id === Number(saleId));
      if (!s) return;
      const canVoid = Utils.hasPerm('pos.void_sale') && s.status !== 'VOIDED';
      const canRefund = Utils.hasPerm('pos.refund') && s.status !== 'VOIDED' && s.status !== 'REFUNDED';

      UI.openModal(
        `Detail Transaksi — ${s.invoiceNumber}`,
        `
        <div class="card" style="background:var(--bg);margin-bottom:12px;">
          <div class="summary-row"><span>Status</span><span class="tag ${s.status === 'COMPLETED' ? 'tag-brand' : 'tag-amber'}">${Utils.escapeHtml(s.status)}</span></div>
          <div class="summary-row" style="margin-top:4px;"><span>Waktu</span><span>${Utils.formatDateTimeID(s.soldAt)}</span></div>
          <div class="summary-row" style="margin-top:4px;"><span>Kasir / Pelanggan</span><span>${Utils.escapeHtml(s.cashierName)} · ${Utils.escapeHtml(s.customerName)}</span></div>
          ${s.voidReason ? `<div class="alert alert-danger" style="margin:8px 0 0;">Alasan Void: ${Utils.escapeHtml(s.voidReason)} (${Utils.escapeHtml(s.voidedByName)})</div>` : ''}
        </div>

        <div class="table-wrap" style="margin-bottom:12px;">
          <table class="data-table">
            <thead><tr><th>Item</th><th class="text-right">Qty</th><th class="text-right">Retur</th><th class="text-right">Subtotal</th></tr></thead>
            <tbody>
              ${(s.items || [])
                .map(
                  (it) => `
                  <tr>
                    <td>${Utils.escapeHtml(it.productName)}${it.variantName ? ` (${Utils.escapeHtml(it.variantName)})` : ''}</td>
                    <td class="text-right tabular">${it.qty}</td>
                    <td class="text-right tabular">${it.refundedQty || 0}</td>
                    <td class="text-right tabular fw-700">${Utils.formatIDR(it.lineTotal)}</td>
                  </tr>
                `
                )
                .join('')}
            </tbody>
          </table>
        </div>

        <div class="summary-row grand" style="margin-bottom:14px;"><span>Total Akhir</span><span class="text-brand tabular">${Utils.formatIDR(s.grandTotal)}</span></div>

        <div class="toolbar" style="justify-content:flex-end;">
          ${canRefund ? `<button type="button" id="btn-open-refund" class="btn btn-outline">Proses Refund</button>` : ''}
          ${canVoid ? `<button type="button" id="btn-open-void" class="btn btn-danger-outline">Batalkan (Void)</button>` : ''}
          <button type="button" id="btn-open-invoice-detail" class="btn btn-primary">Lihat &amp; Cetak Nota</button>
        </div>
        `,
        true
      );

      document.getElementById('btn-open-invoice-detail')?.addEventListener('click', () => Invoice.open(s));
      document.getElementById('btn-open-void')?.addEventListener('click', () => Transactions.openVoidModal(s));
      document.getElementById('btn-open-refund')?.addEventListener('click', () => Transactions.openRefundModal(s));
    },

    openVoidModal(s) {
      UI.openModal(
        `Batalkan Transaksi (Void) — ${s.invoiceNumber}`,
        `
        <div class="alert alert-amber">Membatalkan transaksi akan mengembalikan stok barang ke inventaris cabang dan mencatatnya ke Audit Log.</div>
        <form id="void-sale-form">
          <div class="field"><label>Alasan Pembatalan *</label><input id="void-reason" required placeholder="Contoh: Salah input metode bayar / pembatalan pelanggan" /></div>
          <div class="toolbar" style="justify-content:flex-end;">
            <button type="button" class="btn btn-outline" data-action="close-modal">Batal</button>
            <button type="submit" class="btn btn-danger">Konfirmasi Void</button>
          </div>
        </form>
        `
      );
      document.getElementById('void-sale-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await API.request(`/api/sales/${s.id}/void`, {
            method: 'POST',
            body: JSON.stringify({ reason: document.getElementById('void-reason').value.trim() }),
          });
          UI.closeModal();
          UI.toast(`Transaksi ${s.invoiceNumber} dibatalkan dan stok dikembalikan.`);
          Transactions.load();
        } catch (err) {
          UI.toast(err.message, 'error');
        }
      });
    },

    openRefundModal(s) {
      const refundable = (s.items || []).filter((it) => it.qty - (it.refundedQty || 0) > 0);
      UI.openModal(
        `Refund / Retur Barang — ${s.invoiceNumber}`,
        `
        <form id="refund-sale-form">
          <div style="display:flex;flex-direction:column;gap:8px;margin-bottom:12px;">
            ${refundable
              .map(
                (it) => `
                <div style="display:flex;justify-content:space-between;align-items:center;padding:8px;border:1px solid var(--border);border-radius:6px;">
                  <div>
                    <div class="fw-600">${Utils.escapeHtml(it.productName)}</div>
                    <div class="text-muted" style="font-size:11px;">Maks retur: ${it.qty - (it.refundedQty || 0)} pcs</div>
                  </div>
                  <input type="number" min="0" max="${it.qty - (it.refundedQty || 0)}" value="0" class="input tabular refund-qty-inp" data-sale-item-id="${it.id}" style="width:80px;" />
                </div>
              `
              )
              .join('')}
          </div>
          <div class="field"><label>Alasan Retur *</label><input id="refund-reason" required placeholder="Contoh: Barang cacat / tukar ukuran" /></div>
          <div class="toolbar" style="justify-content:flex-end;">
            <button type="button" class="btn btn-outline" data-action="close-modal">Batal</button>
            <button type="submit" class="btn btn-primary">Proses Refund</button>
          </div>
        </form>
        `
      );
      document.getElementById('refund-sale-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const items = [];
        document.querySelectorAll('.refund-qty-inp').forEach((inp) => {
          const qty = Number(inp.value) || 0;
          if (qty > 0) items.push({ saleItemId: Number(inp.dataset.saleItemId), qty });
        });
        if (items.length === 0) {
          UI.toast('Pilih minimal 1 jumlah item untuk direfund.', 'warn');
          return;
        }
        try {
          const res = await API.request(`/api/sales/${s.id}/refund`, {
            method: 'POST',
            body: JSON.stringify({ items, reason: document.getElementById('refund-reason').value.trim() }),
          });
          UI.closeModal();
          UI.toast(`Refund sebesar ${Utils.formatIDR(res.refundTotalAmount)} berhasil diproses.`);
          Transactions.load();
        } catch (err) {
          UI.toast(err.message, 'error');
        }
      });
    },
  };

  // ---------------------------------------------------------------------------
  // USERS, BRANCHES, RBAC & AUDIT LOGS
  // ---------------------------------------------------------------------------
  const UsersAudit = {
    async load() {
      const root = document.getElementById('view-users');
      if (!root) return;
      try {
        if (Utils.hasPerm('users.manage') && state.uaTab !== 'audit') {
          state.uaData = await API.request(`/api/users${state.user?.roleCode === 'OWNER' ? '?allBranches=1' : ''}`);
        }
        if (Utils.hasPerm('audit.view') && state.uaTab === 'audit') {
          state.auditData = await API.request(`/api/audit-logs?page=${state.auditPage}&limit=20`);
        }
        UsersAudit.render();
      } catch (err) {
        root.innerHTML = `<div class="alert alert-danger">${Utils.escapeHtml(err.message)}</div>`;
      }
    },

    render() {
      const root = document.getElementById('view-users');
      const canManageUsers = Utils.hasPerm('users.manage');
      const canViewAudit = Utils.hasPerm('audit.view');
      const isOwner = state.user?.roleCode === 'OWNER';
      if (!canManageUsers && canViewAudit) state.uaTab = 'audit';

      root.innerHTML = `
        <div class="page-header">
          <div>
            <h1 class="page-title">Pengguna, Cabang &amp; Audit Log</h1>
            <p class="page-sub">Kelola staf kasir/supervisor, multi-cabang, matriks hak akses, dan log aktivitas sistem.</p>
          </div>
          <div class="toolbar">
            ${isOwner ? `<button type="button" class="btn btn-outline" data-action="open-branch-modal">+ Tambah Cabang</button>` : ''}
            ${canManageUsers ? `<button type="button" class="btn btn-primary" data-action="open-user-modal">+ Tambah Staf</button>` : ''}
          </div>
        </div>

        <div class="tabs-bar">
          ${canManageUsers ? `<button type="button" class="tab-btn ${state.uaTab === 'users' ? 'active' : ''}" data-ua-tab="users">Daftar Staf</button>` : ''}
          ${canManageUsers ? `<button type="button" class="tab-btn ${state.uaTab === 'rbac' ? 'active' : ''}" data-ua-tab="rbac">Matriks Hak Akses</button>` : ''}
          ${isOwner ? `<button type="button" class="tab-btn ${state.uaTab === 'branches' ? 'active' : ''}" data-ua-tab="branches">Cabang Toko (${state.branches.length})</button>` : ''}
          ${canViewAudit ? `<button type="button" class="tab-btn ${state.uaTab === 'audit' ? 'active' : ''}" data-ua-tab="audit">Log Aktivitas (Audit)</button>` : ''}
        </div>

        ${state.uaTab === 'users' ? UsersAudit.renderUsersTab() : ''}
        ${state.uaTab === 'rbac' ? UsersAudit.renderRbacTab() : ''}
        ${state.uaTab === 'branches' ? UsersAudit.renderBranchesTab() : ''}
        ${state.uaTab === 'audit' ? UsersAudit.renderAuditTab() : ''}
      `;

      document.querySelectorAll('[data-ua-tab]').forEach((b) => {
        b.addEventListener('click', () => { state.uaTab = b.dataset.uaTab; UsersAudit.load(); });
      });
      document.querySelectorAll('[data-audit-page]').forEach((b) => {
        b.addEventListener('click', () => { state.auditPage = Number(b.dataset.auditPage); UsersAudit.load(); });
      });
    },

    renderUsersTab() {
      const rows = state.uaData.users || [];
      return `
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Nama &amp; Email</th><th>Peran</th><th>Cabang</th><th>Status</th><th>Login Terakhir</th><th>Aksi</th></tr></thead>
            <tbody>
              ${rows
                .map(
                  (u) => `
                  <tr>
                    <td>
                      <div class="fw-700">${Utils.escapeHtml(u.name)}</div>
                      <div class="text-muted" style="font-size:11px;">${Utils.escapeHtml(u.email)} (${Utils.escapeHtml(u.username || '-')})</div>
                    </td>
                    <td><span class="tag tag-blue">${Utils.escapeHtml(u.roleName)}</span></td>
                    <td>${Utils.escapeHtml(u.branchName)}</td>
                    <td><span class="tag ${u.isActive ? 'tag-brand' : 'tag-danger'}">${u.isActive ? 'Aktif' : 'Nonaktif'}</span></td>
                    <td>${Utils.formatDateTimeID(u.lastLoginAt)}</td>
                    <td><button type="button" class="btn btn-sm btn-outline" data-edit-user="${u.id}">Edit / Reset Sandi</button></td>
                  </tr>
                `
                )
                .join('')}
            </tbody>
          </table>
        </div>
      `;
    },

    renderRbacTab() {
      const { roles, permissions, rolePermissions } = state.uaData;
      const isOwner = state.user?.roleCode === 'OWNER';
      return `
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Hak Akses (Permission)</th>
                ${(roles || []).map((r) => `<th class="text-center">${Utils.escapeHtml(r.name)}</th>`).join('')}
              </tr>
            </thead>
            <tbody>
              ${(permissions || [])
                .map(
                  (p) => `
                  <tr>
                    <td>
                      <div class="fw-600">${Utils.escapeHtml(p.label)}</div>
                      <div class="text-muted mono" style="font-size:11px;">${Utils.escapeHtml(p.code)} — ${Utils.escapeHtml(p.description)}</div>
                    </td>
                    ${(roles || [])
                      .map((r) => {
                        const rp = (rolePermissions || []).find((x) => x.roleId === r.id && x.permissionId === p.id);
                        const checked = r.code === 'OWNER' ? true : Boolean(rp?.allowed);
                        return `
                          <td class="text-center">
                            <input
                              type="checkbox"
                              ${checked ? 'checked' : ''}
                              ${r.code === 'OWNER' || !isOwner ? 'disabled' : ''}
                              data-rbac-toggle="${r.id}:${p.id}"
                              aria-label="${Utils.escapeHtml(r.name)} ${Utils.escapeHtml(p.code)}"
                            />
                          </td>
                        `;
                      })
                      .join('')}
                  </tr>
                `
                )
                .join('')}
            </tbody>
          </table>
        </div>
      `;
    },

    renderBranchesTab() {
      return `
        <div class="grid-3">
          ${state.branches
            .map(
              (b) => `
              <div class="card">
                <div class="card-header">
                  <span class="mono fw-700">${Utils.escapeHtml(b.code)}</span>
                  ${b.id === state.user?.branchId ? `<span class="tag tag-brand">Cabang Aktif</span>` : `<button type="button" class="btn btn-sm btn-outline" data-switch-branch-btn="${b.id}">Buka Cabang</button>`}
                </div>
                <div class="fw-700" style="margin-bottom:4px;">${Utils.escapeHtml(b.name)}</div>
                <div class="text-muted" style="font-size:12px;">${Utils.escapeHtml(b.address || 'Alamat belum diisi')}</div>
                <div class="text-muted" style="font-size:12px;">${Utils.escapeHtml(b.phone || '-')}</div>
              </div>
            `
            )
            .join('')}
        </div>
      `;
    },

    renderAuditTab() {
      const { logs, pagination } = state.auditData;
      return `
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Waktu</th><th>Pengguna</th><th>Aksi</th><th>Entitas</th><th>Ringkasan</th></tr></thead>
            <tbody>
              ${
                logs.length === 0
                  ? `<tr><td colspan="5" class="text-center text-muted">Belum ada catatan aktivitas.</td></tr>`
                  : logs
                      .map(
                        (l) => `
                        <tr>
                          <td>${Utils.formatDateTimeID(l.createdAt)}</td>
                          <td><strong>${Utils.escapeHtml(l.userName)}</strong> <span class="text-muted">(${Utils.escapeHtml(l.userRole)})</span></td>
                          <td><span class="tag">${Utils.escapeHtml(l.action)}</span></td>
                          <td class="mono">${Utils.escapeHtml(l.entityType)} #${Utils.escapeHtml(l.entityId)}</td>
                          <td>${Utils.escapeHtml(l.summary)}</td>
                        </tr>
                      `
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>
        <div class="pagination-bar">
          <span>Halaman ${pagination.page} dari ${pagination.totalPages} (${pagination.total} log)</span>
          <div class="toolbar">
            <button type="button" class="btn btn-sm btn-outline" data-audit-page="${pagination.page - 1}" ${pagination.page <= 1 ? 'disabled' : ''}>← Sebelumnya</button>
            <button type="button" class="btn btn-sm btn-outline" data-audit-page="${pagination.page + 1}" ${pagination.page >= pagination.totalPages ? 'disabled' : ''}>Berikutnya →</button>
          </div>
        </div>
      `;
    },

    openUserModal(existingUser = null) {
      const u = existingUser;
      const roles = (state.uaData.roles || []).filter((r) => state.user?.roleCode === 'OWNER' || r.code !== 'OWNER');
      UI.openModal(
        u ? `Edit Staf — ${u.name}` : 'Tambah Akun Staf Baru',
        `
        <form id="user-crud-form">
          <div class="field"><label>Nama Lengkap *</label><input id="uf-name" required value="${Utils.escapeHtml(u?.name || '')}" /></div>
          ${
            !u
              ? `<div class="grid-form-2">
                   <div class="field"><label>Email *</label><input id="uf-email" type="email" required /></div>
                   <div class="field"><label>Username</label><input id="uf-username" placeholder="otomatis dari email" /></div>
                 </div>`
              : ''
          }
          <div class="grid-form-2">
            <div class="field">
              <label>Peran</label>
              <select id="uf-role">
                ${roles.map((r) => `<option value="${r.id}" ${u?.roleId === r.id ? 'selected' : ''}>${Utils.escapeHtml(r.name)}</option>`).join('')}
              </select>
            </div>
            ${
              !u && state.user?.roleCode === 'OWNER'
                ? `<div class="field">
                     <label>Cabang Penempatan</label>
                     <select id="uf-branch">
                       ${state.branches.map((b) => `<option value="${b.id}" ${b.id === state.user.branchId ? 'selected' : ''}>${Utils.escapeHtml(b.name)}</option>`).join('')}
                     </select>
                   </div>`
                : `<div class="field">
                     <label>Status Akun</label>
                     <select id="uf-active">
                       <option value="1" ${!u || u.isActive ? 'selected' : ''}>Aktif</option>
                       <option value="0" ${u && !u.isActive ? 'selected' : ''}>Nonaktif</option>
                     </select>
                   </div>`
            }
          </div>
          <div class="field">
            <label>${u ? 'Reset Kata Sandi Baru (kosongkan jika tidak diubah)' : 'Kata Sandi Awal (min. 6 karakter) *'}</label>
            <input id="uf-pass" type="password" ${u ? '' : 'required minlength="6"'} placeholder="Minimal 6 karakter" />
          </div>
          <div class="toolbar" style="justify-content:flex-end;">
            <button type="button" class="btn btn-outline" data-action="close-modal">Batal</button>
            <button type="submit" class="btn btn-primary">Simpan Akun</button>
          </div>
        </form>
        `
      );
      document.getElementById('user-crud-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          if (u) {
            await API.request(`/api/users/${u.id}`, {
              method: 'PUT',
              body: JSON.stringify({
                name: document.getElementById('uf-name').value.trim(),
                roleId: Number(document.getElementById('uf-role').value),
                isActive: document.getElementById('uf-active') ? document.getElementById('uf-active').value === '1' : true,
                newPassword: document.getElementById('uf-pass').value,
              }),
            });
            UI.toast('Data pengguna diperbarui.');
          } else {
            await API.request('/api/users', {
              method: 'POST',
              body: JSON.stringify({
                name: document.getElementById('uf-name').value.trim(),
                email: document.getElementById('uf-email').value.trim(),
                username: document.getElementById('uf-username').value.trim(),
                roleId: Number(document.getElementById('uf-role').value),
                branchId: document.getElementById('uf-branch')?.value || state.user.branchId,
                password: document.getElementById('uf-pass').value,
              }),
            });
            UI.toast('Akun staf baru berhasil dibuat.');
          }
          UI.closeModal();
          UsersAudit.load();
        } catch (err) {
          UI.toast(err.message, 'error');
        }
      });
    },

    openBranchModal() {
      UI.openModal(
        'Tambah Cabang Toko Baru',
        `
        <form id="branch-create-form">
          <div class="grid-form-2">
            <div class="field"><label>Kode Cabang *</label><input id="bf-code" required class="mono" placeholder="CTH: BDG01" /></div>
            <div class="field"><label>Nama Cabang *</label><input id="bf-name" required placeholder="Toko Nusantara — Bandung" /></div>
          </div>
          <div class="field"><label>Alamat</label><input id="bf-addr" placeholder="Jl. Asia Afrika No. 10" /></div>
          <div class="field"><label>Telepon</label><input id="bf-phone" placeholder="022-..." /></div>
          <div class="toolbar" style="justify-content:flex-end;">
            <button type="button" class="btn btn-outline" data-action="close-modal">Batal</button>
            <button type="submit" class="btn btn-primary">Simpan Cabang</button>
          </div>
        </form>
        `
      );
      document.getElementById('branch-create-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await API.request('/api/branches', {
            method: 'POST',
            body: JSON.stringify({
              code: document.getElementById('bf-code').value.trim(),
              name: document.getElementById('bf-name').value.trim(),
              address: document.getElementById('bf-addr').value.trim(),
              phone: document.getElementById('bf-phone').value.trim(),
            }),
          });
          UI.closeModal();
          await Auth.loadAppContext();
          UsersAudit.load();
          UI.toast('Cabang baru berhasil ditambahkan.');
        } catch (err) {
          UI.toast(err.message, 'error');
        }
      });
    },
  };

  // ---------------------------------------------------------------------------
  // SETTINGS & HARDWARE GUIDE MODULE
  // ---------------------------------------------------------------------------
  const Settings = {
    render() {
      const root = document.getElementById('view-settings');
      if (!root) return;
      const s = state.settings || {};
      const canManage = Utils.hasPerm('settings.manage');

      root.innerHTML = `
        <div class="page-header">
          <div>
            <h1 class="page-title">Pengaturan Usaha, Nota &amp; Perangkat</h1>
            <p class="page-sub">Kustomisasi identitas toko, pajak PPN (opsional), ukuran struk, mode demo/produksi, dan panduan perangkat keras.</p>
          </div>
        </div>

        <div class="grid-2" style="align-items:start;">
          <form id="settings-form" class="card">
            <h2 class="card-title" style="margin-bottom:14px;">Identitas Usaha &amp; Pajak</h2>
            <div class="grid-form-2">
              <div class="field"><label>Nama Aplikasi</label><input id="sf-app" value="${Utils.escapeHtml(s.appName || 'KasirKita POS')}" ${canManage ? '' : 'disabled'} /></div>
              <div class="field"><label>Nama Toko *</label><input id="sf-store" required value="${Utils.escapeHtml(s.storeName || '')}" ${canManage ? '' : 'disabled'} /></div>
            </div>
            <div class="grid-form-2">
              <div class="field"><label>Warna Tema Utama</label><input id="sf-color" type="color" value="${Utils.escapeHtml(s.primaryColor || '#059669')}" style="padding:2px;height:38px;" ${canManage ? '' : 'disabled'} /></div>
              <div class="field"><label>Telepon Toko</label><input id="sf-phone" value="${Utils.escapeHtml(s.phone || '')}" ${canManage ? '' : 'disabled'} /></div>
            </div>
            <div class="field"><label>Alamat Toko (tampil di nota)</label><input id="sf-addr" value="${Utils.escapeHtml(s.address || '')}" ${canManage ? '' : 'disabled'} /></div>
            <div class="field"><label>Logo URL / Path</label><input id="sf-logo" value="${Utils.escapeHtml(s.logoUrl || '')}" ${canManage ? '' : 'disabled'} /></div>

            <div class="card" style="background:var(--bg);margin-bottom:14px;">
              <label style="display:flex;align-items:center;gap:8px;font-weight:700;margin-bottom:10px;cursor:pointer;">
                <input id="sf-tax-enabled" type="checkbox" ${s.taxEnabled ? 'checked' : ''} ${canManage ? '' : 'disabled'} />
                Aktifkan Pajak Penjualan (PPN) pada Transaksi Kasir
              </label>
              <div class="grid-form-2">
                <div class="field" style="margin-bottom:0;"><label>Label Pajak</label><input id="sf-tax-name" value="${Utils.escapeHtml(s.taxName || 'PPN')}" ${canManage ? '' : 'disabled'} /></div>
                <div class="field" style="margin-bottom:0;"><label>Tarif (%)</label><input id="sf-tax-rate" type="number" min="0" max="50" value="${s.taxRate ?? 11}" class="tabular" ${canManage ? '' : 'disabled'} /></div>
              </div>
            </div>

            <h3 class="card-title" style="margin-bottom:10px;">Pengaturan Nota &amp; Diskon Kasir</h3>
            <div class="grid-form-2">
              <div class="field">
                <label>Ukuran Kertas Default</label>
                <select id="sf-paper" ${canManage ? '' : 'disabled'}>
                  <option value="58mm" ${s.receiptPaperSize === '58mm' ? 'selected' : ''}>Thermal 58mm</option>
                  <option value="80mm" ${s.receiptPaperSize === '80mm' ? 'selected' : ''}>Thermal 80mm</option>
                  <option value="a4" ${s.receiptPaperSize === 'a4' ? 'selected' : ''}>Invoice A4</option>
                </select>
              </div>
              <div class="field"><label>Maks Diskon Kasir (%)</label><input id="sf-maxdisc" type="number" min="0" max="100" value="${s.maxCashierDiscountPct ?? 15}" ${canManage ? '' : 'disabled'} /></div>
            </div>
            <div class="field"><label>Catatan Header Struk</label><input id="sf-rhead" value="${Utils.escapeHtml(s.receiptHeaderNote || '')}" ${canManage ? '' : 'disabled'} /></div>
            <div class="field"><label>Catatan Footer Struk</label><input id="sf-rfoot" value="${Utils.escapeHtml(s.receiptFooterText || '')}" ${canManage ? '' : 'disabled'} /></div>

            ${canManage ? `<button type="submit" class="btn btn-primary btn-block">Simpan Pengaturan Usaha</button>` : `<p class="text-muted">Hanya Owner/pengguna berizin yang dapat mengubah pengaturan.</p>`}
          </form>

          <div style="display:flex;flex-direction:column;gap:14px;">
            ${
              canManage
                ? `<div class="card">
                     <h2 class="card-title" style="margin-bottom:8px;">Mode Data (Demo vs Produksi)</h2>
                     <p class="text-muted" style="margin:0 0 12px;">Status saat ini: <strong class="tag">${s.dataMode === 'demo' ? 'Mode Demo' : 'Mode Produksi'}</strong>. Bersihkan data demo sebelum mulai berjualan riil.</p>
                     <div class="toolbar">
                       <button type="button" class="btn btn-danger-outline" data-demo-action="clear">Bersihkan Data Demo</button>
                       <button type="button" class="btn btn-outline" data-demo-action="reseed">Muat Ulang Data Demo</button>
                     </div>
                   </div>`
                : ''
            }

            <div class="card">
              <h2 class="card-title" style="margin-bottom:10px;">Panduan Perangkat Keras &amp; PWA</h2>
              <ul style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:8px;font-size:13px;color:var(--text-secondary);">
                <li><strong>Scanner USB / Bluetooth (HID):</strong> Colokkan scanner ke PC atau hubungkan ke Android. Pastikan halaman <em>Kasir POS</em> terbuka lalu tembak barcode — sistem mendeteksi ketukan cepat + Enter otomatis.</li>
                <li><strong>Kamera HP / Webcam:</strong> Klik tombol <em>Scan Kamera / Barcode</em> di halaman Kasir untuk memindai QR Code maupun barcode EAN-13/Code128.</li>
                <li><strong>Printer Thermal 58mm / 80mm:</strong> Gunakan tombol <em>Cetak Struk</em> atau aplikasi RawBT/Bluetooth Print Bridge di Android, lalu pilih ukuran kertas sesuai printer Anda.</li>
                <li><strong>Instalasi Layar Utama (PWA):</strong> Klik <em>Instal Aplikasi (PWA)</em> di sidebar agar KasirKita POS berjalan layar penuh dan tetap dapat mencatat transaksi saat internet terputus.</li>
              </ul>
            </div>
          </div>
        </div>
      `;

      document.getElementById('settings-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          const res = await API.request('/api/settings', {
            method: 'PUT',
            body: JSON.stringify({
              appName: document.getElementById('sf-app').value.trim(),
              storeName: document.getElementById('sf-store').value.trim(),
              primaryColor: document.getElementById('sf-color').value,
              phone: document.getElementById('sf-phone').value.trim(),
              address: document.getElementById('sf-addr').value.trim(),
              logoUrl: document.getElementById('sf-logo').value.trim(),
              taxEnabled: document.getElementById('sf-tax-enabled').checked,
              taxName: document.getElementById('sf-tax-name').value.trim(),
              taxRate: Number(document.getElementById('sf-tax-rate').value) || 0,
              receiptPaperSize: document.getElementById('sf-paper').value,
              maxCashierDiscountPct: Number(document.getElementById('sf-maxdisc').value) || 15,
              receiptHeaderNote: document.getElementById('sf-rhead').value.trim(),
              receiptFooterText: document.getElementById('sf-rfoot').value.trim(),
            }),
          });
          state.settings = res.settings;
          Navigation.renderChrome();
          UI.toast('Pengaturan usaha berhasil disimpan.');
        } catch (err) {
          UI.toast(err.message, 'error');
        }
      });

      document.querySelectorAll('[data-demo-action]').forEach((b) => {
        b.addEventListener('click', async () => {
          try {
            const res = await API.request('/api/demo/mode', {
              method: 'POST',
              body: JSON.stringify({ action: b.dataset.demoAction }),
            });
            await Auth.loadAppContext();
            Settings.render();
            UI.toast(res.message);
          } catch (err) {
            UI.toast(err.message, 'error');
          }
        });
      });
    },
  };

  // ---------------------------------------------------------------------------
  // GLOBAL EVENT DELEGATION & LIFECYCLE BINDINGS
  // ---------------------------------------------------------------------------
  function bindEvents() {
    document.getElementById('magic-link-form')?.addEventListener('submit', Auth.submitMagicLinkRequest);
    document.getElementById('login-form')?.addEventListener('submit', Auth.submitLogin);
    document.getElementById('claim-form')?.addEventListener('submit', Auth.submitClaim);

    document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
      btn.addEventListener('click', () => Auth.switchAuthTab(btn.dataset.authTab));
    });

    document.querySelectorAll('[data-toggle-password]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const inp = document.getElementById(btn.dataset.togglePassword);
        if (!inp) return;
        const isPass = inp.type === 'password';
        inp.type = isPass ? 'text' : 'password';
        btn.textContent = isPass ? 'Tutup' : 'Lihat';
      });
    });

    document.getElementById('btn-logout-desktop')?.addEventListener('click', Auth.logout);
    document.getElementById('btn-logout-mobile')?.addEventListener('click', Auth.logout);
    document.getElementById('btn-device-rename-desktop')?.addEventListener('click', () => DeviceIdentity.openRenameDialog());
    document.getElementById('btn-device-rename-mobile')?.addEventListener('click', () => DeviceIdentity.openRenameDialog());
    document.getElementById('btn-mobile-drawer')?.addEventListener('click', Navigation.openDrawer);
    document.getElementById('btn-close-drawer')?.addEventListener('click', Navigation.closeDrawer);
    document.getElementById('mobile-drawer-backdrop')?.addEventListener('click', Navigation.closeDrawer);
    document.getElementById('btn-mobile-scan-quick')?.addEventListener('click', () => {
      if (state.currentView !== 'pos') Navigation.switchView('pos');
      BarcodeScanner.openCameraModal();
    });

    document.getElementById('branch-switcher')?.addEventListener('change', (e) => {
      Navigation.switchBranch(e.target.value);
    });
    document.getElementById('sidebar-pwa-install')?.addEventListener('click', Navigation.promptPwaInstall);
    document.getElementById('drawer-pwa-install')?.addEventListener('click', Navigation.promptPwaInstall);

    document.getElementById('modal-close-btn')?.addEventListener('click', UI.closeModal);
    document.getElementById('modal-backdrop')?.addEventListener('click', UI.closeModal);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !document.getElementById('modal-root')?.classList.contains('hidden')) {
        UI.closeModal();
      }
    });

    // Delegated clicks inside App Shell
    document.addEventListener('click', async (e) => {
      const target = e.target.closest('button, [data-action]');
      if (!target) return;

      if (target.dataset.nav) {
        Navigation.switchView(target.dataset.nav);
        return;
      }

      const action = target.dataset.action;
      if (action === 'open-drawer') return Navigation.openDrawer();
      if (action === 'close-modal') return UI.closeModal();
      if (action === 'open-scanner') return BarcodeScanner.openCameraModal();
      if (action === 'open-checkout') return Pos.openCheckoutModal();
      if (action === 'clear-cart') { state.cart = []; Pos.render(); return; }
      if (action === 'open-mobile-cart') { state.mobileCartOpen = true; Pos.render(); return; }
      if (action === 'close-mobile-cart') { state.mobileCartOpen = false; Pos.render(); return; }
      if (action === 'sync-offline') return Offline.syncQueue();
      if (action === 'retry-conflict') return Offline.retryConflict(target.dataset.id);
      if (action === 'dismiss-conflict') return Offline.dismissConflict(target.dataset.id);
      if (action === 'open-product-form') return Catalog.openProductModal(null);
      if (action === 'manage-cat-unit') return Catalog.openCategoryUnitModal();
      if (action === 'export-csv') return Catalog.exportCsv();
      if (action === 'open-import-csv') return Catalog.openImportCsvModal();
      if (action === 'open-income-modal') return Finance.openIncomeModal();
      if (action === 'open-expense-modal') return Finance.openExpenseModal();
      if (action === 'open-user-modal') return UsersAudit.openUserModal(null);
      if (action === 'open-branch-modal') return UsersAudit.openBranchModal();

      // POS delegation
      if (target.dataset.posCat) {
        state.posCategoryId = target.dataset.posCat;
        Pos.render();
        return;
      }
      if (target.dataset.posAdd) {
        Pos.onProductClicked(target.dataset.posAdd);
        return;
      }
      if (target.dataset.pickVariant) {
        const [pId, vId] = target.dataset.pickVariant.split(':').map(Number);
        const prod = state.posProducts.find((p) => p.id === pId);
        const vr = prod?.variants?.find((v) => v.id === vId);
        if (prod && vr) {
          UI.closeModal();
          Pos.addToCart(prod, vr);
        }
        return;
      }
      if (target.dataset.cartInc !== undefined) {
        const it = state.cart[Number(target.dataset.cartInc)];
        if (it && it.qty < it.maxStock) { it.qty++; Pos.render(); }
        else if (it) UI.toast(`Maksimal stok tersedia: ${it.maxStock}.`, 'warn');
        return;
      }
      if (target.dataset.cartDec !== undefined) {
        const idx = Number(target.dataset.cartDec);
        if (state.cart[idx].qty > 1) state.cart[idx].qty--;
        else state.cart.splice(idx, 1);
        Pos.render();
        return;
      }
      if (target.dataset.cartRemove !== undefined) {
        state.cart.splice(Number(target.dataset.cartRemove), 1);
        Pos.render();
        return;
      }

      // Catalog row delegation
      if (target.dataset.prodEdit) {
        const p = state.catAllProducts.find((x) => x.id === Number(target.dataset.prodEdit)) || state.catData.products.find((x) => x.id === Number(target.dataset.prodEdit));
        if (p) Catalog.openProductModal(p);
        return;
      }
      if (target.dataset.prodHistory) return Catalog.openPriceHistory(target.dataset.prodHistory);
      if (target.dataset.prodStock) return Catalog.openStockAdjust(target.dataset.prodStock);
      if (target.dataset.prodLabel) return Catalog.openLabelModal(target.dataset.prodLabel);
      if (target.dataset.prodDup) {
        try {
          await API.request(`/api/products/${target.dataset.prodDup}/duplicate`, { method: 'POST' });
          UI.toast('Produk berhasil diduplikasi.');
          Catalog.load();
        } catch (err) { UI.toast(err.message, 'error'); }
        return;
      }
      if (target.dataset.prodArchive) {
        const [id, archFlag] = target.dataset.prodArchive.split(':');
        try {
          await API.request(`/api/products/${id}/archive`, {
            method: 'POST',
            body: JSON.stringify({ isArchived: archFlag === '1' }),
          });
          UI.toast(archFlag === '1' ? 'Produk diarsipkan.' : 'Produk dipulihkan.');
          Catalog.load();
        } catch (err) { UI.toast(err.message, 'error'); }
        return;
      }

      // Finance delegation
      if (target.dataset.viewReceipt) {
        UI.openModal('Bukti Transaksi', `<img src="${Utils.escapeHtml(target.dataset.viewReceipt)}" alt="Bukti Nota" style="max-height:70vh;margin:0 auto;border-radius:6px;" />`);
        return;
      }
      if (target.dataset.delExpense) {
        try {
          await API.request(`/api/finance/expenses/${target.dataset.delExpense}`, { method: 'DELETE' });
          UI.toast('Pengeluaran dihapus.');
          Finance.load();
        } catch (err) { UI.toast(err.message, 'error'); }
        return;
      }
      if (target.dataset.delIncome) {
        try {
          await API.request(`/api/finance/income/${target.dataset.delIncome}`, { method: 'DELETE' });
          UI.toast('Pemasukan manual dihapus.');
          Finance.load();
        } catch (err) { UI.toast(err.message, 'error'); }
        return;
      }

      // Transactions delegation
      if (target.dataset.txDetail) return Transactions.openDetail(target.dataset.txDetail);
      if (target.dataset.txPrint) {
        const sale = state.txData.sales.find((s) => s.id === Number(target.dataset.txPrint));
        if (sale) Invoice.open(sale);
        return;
      }

      // Users & Branches delegation
      if (target.dataset.editUser) {
        const u = (state.uaData.users || []).find((x) => x.id === Number(target.dataset.editUser));
        if (u) UsersAudit.openUserModal(u);
        return;
      }
      if (target.dataset.switchBranchBtn) {
        Navigation.switchBranch(target.dataset.switchBranchBtn);
        return;
      }
    });

    // Delegated change events for cart inline inputs, drawer branch switcher & RBAC checkboxes
    document.addEventListener('change', async (e) => {
      const t = e.target;
      if (t.dataset.cartPrice !== undefined) {
        const idx = Number(t.dataset.cartPrice);
        if (state.cart[idx]) {
          state.cart[idx].unitPrice = Math.max(0, Math.round(Number(t.value) || 0));
          Pos.render();
        }
      } else if (t.dataset.cartDisc !== undefined) {
        const idx = Number(t.dataset.cartDisc);
        const it = state.cart[idx];
        if (it) {
          it.discountAmount = Math.max(0, Math.min(it.unitPrice * it.qty, Math.round(Number(t.value) || 0)));
          Pos.render();
        }
      } else if (t.dataset.action === 'switch-branch') {
        Navigation.switchBranch(t.value);
      } else if (t.dataset.rbacToggle) {
        const [roleId, permissionId] = t.dataset.rbacToggle.split(':').map(Number);
        try {
          await API.request(`/api/roles/${roleId}/permissions`, {
            method: 'PUT',
            body: JSON.stringify({ permissionId, allowed: t.checked }),
          });
          UI.toast('Hak akses peran diperbarui.');
        } catch (err) {
          t.checked = !t.checked;
          UI.toast(err.message, 'error');
        }
      }
    });

    window.addEventListener('online', () => {
      state.isOnline = true;
      Offline.renderStatusUI();
      Offline.syncQueue();
    });
    window.addEventListener('offline', () => {
      state.isOnline = false;
      Offline.renderStatusUI();
    });
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      Navigation.updatePwaButtons();
    });
  }

  function registerServiceWorker() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
    }
  }

  function init() {
    bindEvents();
    registerServiceWorker();
    Navigation.updatePwaButtons();
    Auth.bootstrap();
  }

  document.addEventListener('DOMContentLoaded', init);

  return {
    state,
    Utils,
    UI,
    Auth,
    Pos,
    Dashboard,
    Catalog,
    Finance,
    Transactions,
    UsersAudit,
    Settings,
    Offline,
  };
})();
