'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { normalizeTransactionType } = require('./csv');
const { FIXED_SHOP_NAME, FIXED_CURRENCY } = require('./utils');

function hashPin(pin) {
  return crypto.createHash('sha256').update(`shop-ledger:${String(pin)}`).digest('hex');
}

function normalizePhone(phone) {
  const cleaned = String(phone || '').replace(/[^\d+]/g, '').trim();
  return cleaned;
}

function phoneMatchKey(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function toPaise(amount) {
  const num = typeof amount === 'number' ? amount : Number(String(amount || '').replace(/,/g, '').trim());
  if (!Number.isFinite(num) || num <= 0) return null;
  const paise = Math.round(num * 100);
  return paise > 0 ? paise : null;
}

function normalizeOccurredAt(value) {
  if (!value) return new Date().toISOString();
  const str = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return `${str}T12:00:00.000Z`;
  }
  const parsed = new Date(str);
  if (Number.isNaN(parsed.getTime())) {
    return new Date().toISOString();
  }
  return parsed.toISOString();
}

function localDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function createLedgerDb(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT DEFAULT '',
      address TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_customers_name ON customers(lower(name));
    CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone);

    CREATE TABLE IF NOT EXISTS transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK(type IN ('credit', 'payment')),
      amount_paise INTEGER NOT NULL CHECK(amount_paise > 0),
      note TEXT DEFAULT '',
      source TEXT DEFAULT 'manual',
      external_id TEXT,
      occurred_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_transactions_customer_date ON transactions(customer_id, occurred_at, id);
    CREATE INDEX IF NOT EXISTS idx_transactions_occurred_at ON transactions(occurred_at DESC, id DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_external_id ON transactions(external_id) WHERE external_id IS NOT NULL;
  `);

  const ensureSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  ensureSetting.run('shop_name', FIXED_SHOP_NAME);
  ensureSetting.run('currency', FIXED_CURRENCY);
  ensureSetting.run('owner_name', '');
  ensureSetting.run('pin_hash', '');
  ensureSetting.run('webhook_token', crypto.randomBytes(16).toString('hex'));
  db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(FIXED_SHOP_NAME, 'shop_name');
  db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(FIXED_CURRENCY, 'currency');

  function getSetting(key) {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : '';
  }

  function setSetting(key, value) {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value ?? ''));
  }

  function getSettings() {
    return {
      shopName: FIXED_SHOP_NAME,
      currency: FIXED_CURRENCY,
      ownerName: '',
      pinEnabled: Boolean(getSetting('pin_hash')),
      webhookToken: getSetting('webhook_token'),
    };
  }

  function updateSettings(patch = {}) {
    if (patch.clearPin === true) {
      setSetting('pin_hash', '');
    } else if (typeof patch.pin === 'string' && patch.pin.trim()) {
      const cleaned = patch.pin.trim();
      if (!/^\d{4,8}$/.test(cleaned)) {
        throw new Error('PIN must be 4 to 8 digits');
      }
      setSetting('pin_hash', hashPin(cleaned));
    }
    if (patch.regenerateWebhookToken === true) {
      setSetting('webhook_token', crypto.randomBytes(16).toString('hex'));
    }
    return getSettings();
  }

  function isPinEnabled() {
    return Boolean(getSetting('pin_hash'));
  }

  function verifyPin(pin) {
    const stored = getSetting('pin_hash');
    if (!stored) return true;
    return hashPin(pin) === stored;
  }

  function formatCustomerRow(row) {
    const totalCreditPaise = Number(row.total_credit_paise || 0);
    const totalPaymentPaise = Number(row.total_payment_paise || 0);
    const balancePaise = totalCreditPaise - totalPaymentPaise;
    return {
      id: Number(row.id),
      name: row.name,
      phone: row.phone || '',
      address: row.address || '',
      notes: row.notes || '',
      totalCreditPaise,
      totalPaymentPaise,
      balancePaise,
      txCount: Number(row.tx_count || 0),
      lastTransactionAt: row.last_transaction_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function listCustomers({ search = '', filter = 'all', sort = 'recent' } = {}) {
    const rows = db.prepare(`
      SELECT
        c.*,
        COALESCE(SUM(CASE WHEN t.type = 'credit' THEN t.amount_paise ELSE 0 END), 0) AS total_credit_paise,
        COALESCE(SUM(CASE WHEN t.type = 'payment' THEN t.amount_paise ELSE 0 END), 0) AS total_payment_paise,
        COUNT(t.id) AS tx_count,
        MAX(t.occurred_at) AS last_transaction_at
      FROM customers c
      LEFT JOIN transactions t ON t.customer_id = c.id
      GROUP BY c.id
    `).all();

    let customers = rows.map(formatCustomerRow);

    const q = String(search || '').trim().toLowerCase();
    if (q) {
      customers = customers.filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.phone.toLowerCase().includes(q) ||
          c.address.toLowerCase().includes(q)
      );
    }

    if (filter === 'due') {
      customers = customers.filter((c) => c.balancePaise > 0);
    } else if (filter === 'settled') {
      customers = customers.filter((c) => c.balancePaise <= 0);
    }

    customers.sort((a, b) => {
      if (sort === 'highest_due') {
        return b.balancePaise - a.balancePaise || a.name.localeCompare(b.name);
      }
      if (sort === 'name') {
        return a.name.localeCompare(b.name);
      }
      // Default: recent activity (or created_at), then highest due
      const dateA = a.lastTransactionAt || a.updatedAt || '';
      const dateB = b.lastTransactionAt || b.updatedAt || '';
      return dateB.localeCompare(dateA) || b.balancePaise - a.balancePaise;
    });

    return customers;
  }

  function getCustomerById(id) {
    const row = db.prepare(`
      SELECT
        c.*,
        COALESCE(SUM(CASE WHEN t.type = 'credit' THEN t.amount_paise ELSE 0 END), 0) AS total_credit_paise,
        COALESCE(SUM(CASE WHEN t.type = 'payment' THEN t.amount_paise ELSE 0 END), 0) AS total_payment_paise,
        COUNT(t.id) AS tx_count,
        MAX(t.occurred_at) AS last_transaction_at
      FROM customers c
      LEFT JOIN transactions t ON t.customer_id = c.id
      WHERE c.id = ?
      GROUP BY c.id
    `).get(Number(id));

    if (!row) return null;

    const txRows = db.prepare(`
      SELECT * FROM transactions
      WHERE customer_id = ?
      ORDER BY occurred_at ASC, id ASC
    `).all(Number(id));

    let runningPaise = 0;
    const chronological = txRows.map((t) => {
      const amountPaise = Number(t.amount_paise);
      runningPaise += t.type === 'credit' ? amountPaise : -amountPaise;
      return {
        id: Number(t.id),
        customerId: Number(t.customer_id),
        type: t.type,
        amountPaise,
        runningBalancePaise: runningPaise,
        note: t.note || '',
        source: t.source || 'manual',
        externalId: t.external_id || null,
        occurredAt: t.occurred_at,
        createdAt: t.created_at,
        updatedAt: t.updated_at,
      };
    });

    return {
      ...formatCustomerRow(row),
      transactions: chronological.reverse(),
    };
  }

  function findCustomerByPhoneOrName({ phone = '', name = '' }) {
    const key = phoneMatchKey(phone);
    if (key) {
      const all = db.prepare("SELECT id, name, phone FROM customers WHERE phone != ''").all();
      const match = all.find((c) => phoneMatchKey(c.phone) === key);
      if (match) return Number(match.id);
    }
    const cleanName = String(name || '').trim();
    if (cleanName) {
      const match = db.prepare('SELECT id FROM customers WHERE lower(trim(name)) = lower(?) LIMIT 1').get(cleanName);
      if (match) return Number(match.id);
    }
    return null;
  }

  function createCustomer({ name, phone = '', address = '', notes = '' }) {
    const cleanName = String(name || '').trim();
    if (!cleanName) {
      throw new Error('Customer name is required');
    }
    const now = new Date().toISOString();
    const res = db.prepare(`
      INSERT INTO customers (name, phone, address, notes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      cleanName.slice(0, 100),
      normalizePhone(phone).slice(0, 30),
      String(address || '').trim().slice(0, 200),
      String(notes || '').trim().slice(0, 500),
      now,
      now
    );

    return getCustomerById(Number(res.lastInsertRowid));
  }

  function updateCustomer(id, patch = {}) {
    const existing = db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(id));
    if (!existing) return null;

    const name = typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim().slice(0, 100) : existing.name;
    const phone = typeof patch.phone === 'string' ? normalizePhone(patch.phone).slice(0, 30) : existing.phone;
    const address = typeof patch.address === 'string' ? patch.address.trim().slice(0, 200) : existing.address;
    const notes = typeof patch.notes === 'string' ? patch.notes.trim().slice(0, 500) : existing.notes;
    const now = new Date().toISOString();

    db.prepare(`
      UPDATE customers
      SET name = ?, phone = ?, address = ?, notes = ?, updated_at = ?
      WHERE id = ?
    `).run(name, phone, address, notes, now, Number(id));

    return getCustomerById(Number(id));
  }

  function deleteCustomer(id) {
    const res = db.prepare('DELETE FROM customers WHERE id = ?').run(Number(id));
    return res.changes > 0;
  }

  function createTransaction({
    customerId,
    type,
    amount,
    amountPaise: explicitPaise,
    note = '',
    source = 'manual',
    externalId = null,
    occurredAt,
  }) {
    const customer = db.prepare('SELECT id FROM customers WHERE id = ?').get(Number(customerId));
    if (!customer) {
      throw new Error('Customer not found');
    }

    const normalizedType = normalizeTransactionType(type);
    if (!normalizedType) {
      throw new Error("Transaction type must be 'credit' or 'payment'");
    }

    const paise = explicitPaise ? Math.round(Number(explicitPaise)) : toPaise(amount);
    if (!paise || paise <= 0) {
      throw new Error('Amount must be greater than zero');
    }

    const cleanExtId = externalId ? String(externalId).trim().slice(0, 120) : null;
    if (cleanExtId) {
      const dup = db.prepare('SELECT id FROM transactions WHERE external_id = ?').get(cleanExtId);
      if (dup) {
        const err = new Error('Duplicate external_id');
        err.code = 'DUPLICATE_EXTERNAL_ID';
        throw err;
      }
    }

    const now = new Date().toISOString();
    const when = normalizeOccurredAt(occurredAt);
    const res = db.prepare(`
      INSERT INTO transactions (customer_id, type, amount_paise, note, source, external_id, occurred_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      Number(customerId),
      normalizedType,
      paise,
      String(note || '').trim().slice(0, 300),
      String(source || 'manual').trim().slice(0, 40),
      cleanExtId,
      when,
      now,
      now
    );

    db.prepare('UPDATE customers SET updated_at = ? WHERE id = ?').run(now, Number(customerId));

    return db.prepare('SELECT * FROM transactions WHERE id = ?').get(Number(res.lastInsertRowid));
  }

  function updateTransaction(id, patch = {}) {
    const existing = db.prepare('SELECT * FROM transactions WHERE id = ?').get(Number(id));
    if (!existing) return null;

    const type = patch.type !== undefined ? normalizeTransactionType(patch.type) : existing.type;
    if (!type) {
      throw new Error("Transaction type must be 'credit' or 'payment'");
    }

    let amountPaise = Number(existing.amount_paise);
    if (patch.amount !== undefined) {
      const parsed = toPaise(patch.amount);
      if (!parsed) throw new Error('Amount must be greater than zero');
      amountPaise = parsed;
    }

    const note = patch.note !== undefined ? String(patch.note || '').trim().slice(0, 300) : existing.note;
    const occurredAt = patch.occurredAt !== undefined ? normalizeOccurredAt(patch.occurredAt) : existing.occurred_at;
    const now = new Date().toISOString();

    db.prepare(`
      UPDATE transactions
      SET type = ?, amount_paise = ?, note = ?, occurred_at = ?, updated_at = ?
      WHERE id = ?
    `).run(type, amountPaise, note, occurredAt, now, Number(id));

    db.prepare('UPDATE customers SET updated_at = ? WHERE id = ?').run(now, Number(existing.customer_id));

    return db.prepare('SELECT * FROM transactions WHERE id = ?').get(Number(id));
  }

  function deleteTransaction(id) {
    const existing = db.prepare('SELECT customer_id FROM transactions WHERE id = ?').get(Number(id));
    if (!existing) return false;
    const res = db.prepare('DELETE FROM transactions WHERE id = ?').run(Number(id));
    if (res.changes > 0) {
      db.prepare('UPDATE customers SET updated_at = ? WHERE id = ?').run(
        new Date().toISOString(),
        Number(existing.customer_id)
      );
      return true;
    }
    return false;
  }

  function listAllTransactions({ limit = 100, customerId = null } = {}) {
    const whereClause = customerId ? 'WHERE t.customer_id = ?' : '';
    const params = customerId ? [Number(customerId), Number(limit)] : [Number(limit)];
    const rows = db.prepare(`
      SELECT
        t.*,
        c.name AS customer_name,
        c.phone AS customer_phone
      FROM transactions t
      JOIN customers c ON c.id = t.customer_id
      ${whereClause}
      ORDER BY t.occurred_at DESC, t.id DESC
      LIMIT ?
    `).all(...params);

    return rows.map((r) => ({
      id: Number(r.id),
      customerId: Number(r.customer_id),
      customerName: r.customer_name,
      customerPhone: r.customer_phone || '',
      type: r.type,
      amountPaise: Number(r.amount_paise),
      note: r.note || '',
      source: r.source || 'manual',
      externalId: r.external_id || null,
      occurredAt: r.occurred_at,
      createdAt: r.created_at,
    }));
  }

  function getDashboardSummary({ today = localDateKey() } = {}) {
    const customers = listCustomers();
    let totalReceivablePaise = 0;
    let totalAdvancePaise = 0;
    let customersWithDue = 0;

    for (const c of customers) {
      if (c.balancePaise > 0) {
        totalReceivablePaise += c.balancePaise;
        customersWithDue += 1;
      } else if (c.balancePaise < 0) {
        totalAdvancePaise += Math.abs(c.balancePaise);
      }
    }

    const allTx = db.prepare(`
      SELECT type, amount_paise, occurred_at
      FROM transactions
      ORDER BY occurred_at DESC
    `).all();

    let todayCreditPaise = 0;
    let todayPaymentPaise = 0;
    const dailyMap = new Map();

    for (const tx of allTx) {
      const dateStr = String(tx.occurred_at).slice(0, 10);
      const amt = Number(tx.amount_paise);
      if (dateStr === today) {
        if (tx.type === 'credit') todayCreditPaise += amt;
        else todayPaymentPaise += amt;
      }
      if (!dailyMap.has(dateStr)) {
        dailyMap.set(dateStr, { date: dateStr, creditPaise: 0, paymentPaise: 0, count: 0 });
      }
      const dayEntry = dailyMap.get(dateStr);
      if (tx.type === 'credit') dayEntry.creditPaise += amt;
      else dayEntry.paymentPaise += amt;
      dayEntry.count += 1;
    }

    const dailySummary = Array.from(dailyMap.values())
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 14);

    return {
      totalCustomers: customers.length,
      customersWithDue,
      totalReceivablePaise,
      totalAdvancePaise,
      netMarketBalancePaise: totalReceivablePaise - totalAdvancePaise,
      todayDate: today,
      todayCreditPaise,
      todayPaymentPaise,
      todayNetPaise: todayPaymentPaise - todayCreditPaise,
      dailySummary,
      recentTransactions: listAllTransactions({ limit: 30 }),
    };
  }

  function resolveOrCreateCustomer({ customerId, customerName, phone, address }, stats) {
    if (customerId) {
      const found = db.prepare('SELECT id FROM customers WHERE id = ?').get(Number(customerId));
      if (found) return Number(found.id);
    }

    const existingId = findCustomerByPhoneOrName({ phone, name: customerName });
    if (existingId) {
      // Backfill phone/address if the customer previously had none
      const current = db.prepare('SELECT phone, address FROM customers WHERE id = ?').get(existingId);
      if (current) {
        const nextPhone = !current.phone && phone ? normalizePhone(phone).slice(0, 30) : current.phone;
        const nextAddr = !current.address && address ? String(address).trim().slice(0, 240) : current.address;
        if (nextPhone !== current.phone || nextAddr !== current.address) {
          db.prepare('UPDATE customers SET phone = ?, address = ?, updated_at = ? WHERE id = ?')
            .run(nextPhone, nextAddr, new Date().toISOString(), existingId);
        }
      }
      return existingId;
    }

    const fallbackName = String(customerName || '').trim() || (phone ? `Customer ${phone}` : '');
    if (!fallbackName) {
      throw new Error('Customer name or phone is required');
    }

    const created = createCustomer({ name: fallbackName, phone, address });
    if (stats) stats.createdCustomers += 1;
    return created.id;
  }

  function importTransactions(rows, defaultSource = 'csv_import') {
    const stats = {
      imported: 0,
      skippedDuplicates: 0,
      createdCustomers: 0,
      errors: [],
    };

    db.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i] || {};
        const rowNum = row._rowNumber || i + 1;
        try {
          const customerName = row.customer_name || row.customer || row.name || row.party || '';
          const phone = row.phone || row.mobile || row.customer_phone || '';
          const address = row.address || '';
          const type = normalizeTransactionType(row.type || row.entry_type || row.kind);
          const amount = row.amount ?? row.value ?? row.total;
          const note = row.note || row.description || row.remarks || row.item || '';
          const occurredAt = row.date || row.occurred_at || row.timestamp || '';
          const externalId = row.external_id || row.reference || row.invoice_id || row.tx_id || null;

          if (!type) {
            throw new Error("Invalid type (expected 'credit'/'udhar' or 'payment'/'jama')");
          }
          if (!toPaise(amount)) {
            throw new Error('Amount must be a positive number');
          }

          const customerId = resolveOrCreateCustomer(
            { customerId: row.customer_id, customerName, phone, address },
            stats
          );

          createTransaction({
            customerId,
            type,
            amount,
            note,
            source: row.source || defaultSource,
            externalId,
            occurredAt,
          });

          stats.imported += 1;
        } catch (err) {
          if (err && err.code === 'DUPLICATE_EXTERNAL_ID') {
            stats.skippedDuplicates += 1;
          } else {
            stats.errors.push(`Row ${rowNum}: ${err.message}`);
          }
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return stats;
  }

  function ingestWebhookTransaction(payload = {}) {
    const stats = { createdCustomers: 0 };
    const type = normalizeTransactionType(payload.type || payload.event_type || payload.kind);
    if (!type) {
      throw new Error("Invalid type (expected 'credit'/'udhar' or 'payment'/'jama')");
    }
    if (!toPaise(payload.amount)) {
      throw new Error('Amount must be greater than zero');
    }

    const externalId = payload.external_id || payload.invoice_id || payload.tx_id || null;
    if (externalId) {
      const existing = db.prepare('SELECT * FROM transactions WHERE external_id = ?').get(String(externalId).trim());
      if (existing) {
        return {
          status: 'duplicate',
          transaction: existing,
          customer: getCustomerById(existing.customer_id),
        };
      }
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      const customerId = resolveOrCreateCustomer(
        {
          customerId: payload.customer_id,
          customerName: payload.customer_name || payload.customer || payload.name || '',
          phone: payload.phone || payload.customer_phone || '',
          address: payload.address || '',
        },
        stats
      );

      const tx = createTransaction({
        customerId,
        type,
        amount: payload.amount,
        note: payload.note || payload.description || 'Auto-synced POS entry',
        source: payload.source || 'webhook',
        externalId,
        occurredAt: payload.occurred_at || payload.date,
      });

      db.exec('COMMIT');
      return {
        status: 'created',
        createdCustomer: stats.createdCustomers > 0,
        transaction: tx,
        customer: getCustomerById(customerId),
      };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function loadDemoData() {
    const existingCount = db.prepare('SELECT COUNT(*) AS cnt FROM customers').get().cnt;
    if (Number(existingCount) > 0) {
      return { loaded: false, reason: 'Ledger already has customers' };
    }

    const now = Date.now();
    const hoursAgo = (h) => new Date(now - h * 3600 * 1000).toISOString();

    db.exec('BEGIN IMMEDIATE');
    try {
      const ramesh = createCustomer({ name: 'Ramesh Sharma', phone: '9876543210', address: 'Main Market, Lane 2' });
      const anita = createCustomer({ name: 'Anita Kirana Store', phone: '9822011223', address: 'Station Road' });
      const vikram = createCustomer({ name: 'Vikram Patel', phone: '9811122334', address: 'Sector 4' });
      const meena = createCustomer({ name: 'Meena Devi', phone: '9765432109', address: 'Gandhi Nagar' });

      createTransaction({ customerId: ramesh.id, type: 'credit', amount: 2450, note: 'Monthly grocery & oil tin', occurredAt: hoursAgo(72) });
      createTransaction({ customerId: ramesh.id, type: 'payment', amount: 1000, note: 'UPI GPay received', occurredAt: hoursAgo(26) });
      createTransaction({ customerId: ramesh.id, type: 'credit', amount: 650, note: 'Rice 10kg & dal', occurredAt: hoursAgo(2) });

      createTransaction({ customerId: anita.id, type: 'credit', amount: 8500, note: 'Wholesale biscuit & tea cartons', occurredAt: hoursAgo(48) });
      createTransaction({ customerId: anita.id, type: 'payment', amount: 5000, note: 'Cash paid at counter', occurredAt: hoursAgo(5) });

      createTransaction({ customerId: vikram.id, type: 'credit', amount: 1200, note: 'Hardware supplies', occurredAt: hoursAgo(96) });
      createTransaction({ customerId: vikram.id, type: 'payment', amount: 1200, note: 'Full settlement UPI', occurredAt: hoursAgo(24) });

      createTransaction({ customerId: meena.id, type: 'credit', amount: 980, note: 'Dairy & staples', occurredAt: hoursAgo(1) });

      db.exec('COMMIT');
      return { loaded: true };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function clearAllData() {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DELETE FROM transactions; DELETE FROM customers;');
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function resolveBatchId(rawId, tempMap) {
    if (rawId === null || rawId === undefined) return null;
    const key = String(rawId);
    if (tempMap.has(key)) return tempMap.get(key);
    const num = Number(rawId);
    return Number.isFinite(num) && num > 0 ? num : null;
  }

  function applySyncBatch(actions = []) {
    const tempCustomerMap = new Map();
    const tempTxMap = new Map();
    const results = [];
    let applied = 0;
    let duplicates = 0;
    const errors = [];

    for (const action of actions) {
      const actionId = String((action && action.actionId) || '');
      const kind = action && action.kind;
      const payload = (action && action.payload) || {};

      try {
        if (kind === 'create_customer') {
          let customerId = null;
          if (payload.phone) {
            customerId = findCustomerByPhoneOrName({ phone: payload.phone });
          }
          let customer;
          if (customerId) {
            customer = getCustomerById(customerId);
          } else {
            customer = createCustomer({
              name: payload.name,
              phone: payload.phone,
              address: payload.address,
              notes: payload.notes,
            });
            customerId = customer.id;
          }
          if (payload.tempId) {
            tempCustomerMap.set(String(payload.tempId), customerId);
          }
          if (payload.initialAmount && payload.initialType) {
            const initExtId = payload.initialExternalId || (actionId ? `${actionId}:init` : null);
            try {
              createTransaction({
                customerId,
                type: payload.initialType,
                amount: payload.initialAmount,
                note: payload.initialNote || 'Opening balance',
                source: 'offline_sync',
                externalId: initExtId,
                occurredAt: payload.occurredAt,
              });
            } catch (err) {
              if (!err || err.code !== 'DUPLICATE_EXTERNAL_ID') throw err;
            }
          }
          applied += 1;
          results.push({ actionId, status: 'applied', customerId });
        } else if (kind === 'update_customer') {
          const cid = resolveBatchId(payload.customerId, tempCustomerMap);
          if (!cid) throw new Error('Customer not found for offline update');
          const updated = updateCustomer(cid, payload);
          if (!updated) throw new Error('Customer no longer exists');
          applied += 1;
          results.push({ actionId, status: 'applied', customerId: cid });
        } else if (kind === 'delete_customer') {
          const cid = resolveBatchId(payload.customerId, tempCustomerMap);
          if (cid) deleteCustomer(cid);
          applied += 1;
          results.push({ actionId, status: 'applied', customerId: cid });
        } else if (kind === 'create_transaction') {
          const cid = resolveBatchId(payload.customerId, tempCustomerMap);
          if (!cid) throw new Error('Customer not found for offline transaction');
          const extId = payload.externalId || actionId || null;
          try {
            const tx = createTransaction({
              customerId: cid,
              type: payload.type,
              amount: payload.amount,
              note: payload.note,
              source: payload.source || 'offline_sync',
              externalId: extId,
              occurredAt: payload.occurredAt,
            });
            if (payload.tempTxId) {
              tempTxMap.set(String(payload.tempTxId), Number(tx.id));
            }
            applied += 1;
            results.push({ actionId, status: 'applied', customerId: cid, transactionId: Number(tx.id) });
          } catch (err) {
            if (err && err.code === 'DUPLICATE_EXTERNAL_ID') {
              duplicates += 1;
              results.push({ actionId, status: 'duplicate' });
            } else {
              throw err;
            }
          }
        } else if (kind === 'update_transaction') {
          const txId = resolveBatchId(payload.txId, tempTxMap);
          if (!txId) throw new Error('Transaction not found for offline edit');
          const updated = updateTransaction(txId, payload);
          if (!updated) throw new Error('Transaction was already deleted');
          applied += 1;
          results.push({ actionId, status: 'applied', transactionId: txId });
        } else if (kind === 'delete_transaction') {
          const txId = resolveBatchId(payload.txId, tempTxMap);
          if (txId) deleteTransaction(txId);
          applied += 1;
          results.push({ actionId, status: 'applied', transactionId: txId });
        } else {
          throw new Error(`Unknown sync action: ${kind}`);
        }
      } catch (err) {
        errors.push({ actionId, kind, error: err.message });
        results.push({ actionId, status: 'error', error: err.message });
      }
    }

    return {
      applied,
      duplicates,
      errors,
      results,
      customerMap: Object.fromEntries(tempCustomerMap.entries()),
    };
  }

  return {
    close: () => db.close(),
    getSettings,
    updateSettings,
    isPinEnabled,
    verifyPin,
    listCustomers,
    getCustomerById,
    createCustomer,
    updateCustomer,
    deleteCustomer,
    createTransaction,
    updateTransaction,
    deleteTransaction,
    listAllTransactions,
    getDashboardSummary,
    importTransactions,
    ingestWebhookTransaction,
    applySyncBatch,
    loadDemoData,
    clearAllData,
  };
}

module.exports = {
  createLedgerDb,
  toPaise,
  localDateKey,
};
