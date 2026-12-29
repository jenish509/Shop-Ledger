'use strict';

const crypto = require('node:crypto');
const { Pool } = require('pg');
const { normalizeTransactionType } = require('./csv');
const {
  FIXED_SHOP_NAME,
  FIXED_CURRENCY,
  hashPin,
  normalizePhone,
  phoneMatchKey,
  toPaise,
  normalizeOccurredAt,
  localDateKey,
  formatCustomerRow,
  filterAndSortCustomers,
} = require('./utils');

function createPostgresLedgerDb(connectionString) {
  const isLocal = /localhost|127\.0\.0\.1/.test(connectionString);
  const useSsl = process.env.PGSSLMODE !== 'disable' && !isLocal;

  const pool = new Pool({
    connectionString,
    ssl: useSsl ? { rejectUnauthorized: false } : false,
  });

  let schemaPromise = null;

  async function ensureSchema() {
    if (!schemaPromise) {
      schemaPromise = (async () => {
        await pool.query(`
          CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS customers (
            id SERIAL PRIMARY KEY,
            name TEXT NOT NULL,
            phone TEXT DEFAULT '',
            address TEXT DEFAULT '',
            notes TEXT DEFAULT '',
            created_at TIMESTAMPTZ NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL
          );

          CREATE INDEX IF NOT EXISTS idx_pg_customers_name ON customers (lower(name));
          CREATE INDEX IF NOT EXISTS idx_pg_customers_phone ON customers (phone);

          CREATE TABLE IF NOT EXISTS transactions (
            id SERIAL PRIMARY KEY,
            customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
            type TEXT NOT NULL CHECK (type IN ('credit', 'payment')),
            amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
            note TEXT DEFAULT '',
            source TEXT DEFAULT 'manual',
            external_id TEXT,
            occurred_at TIMESTAMPTZ NOT NULL,
            created_at TIMESTAMPTZ NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL
          );

          CREATE INDEX IF NOT EXISTS idx_pg_tx_customer_date ON transactions (customer_id, occurred_at, id);
          CREATE INDEX IF NOT EXISTS idx_pg_tx_occurred_at ON transactions (occurred_at DESC, id DESC);
          CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_tx_external_id ON transactions (external_id) WHERE external_id IS NOT NULL;
        `);

        const defaults = [
          ['shop_name', FIXED_SHOP_NAME],
          ['currency', FIXED_CURRENCY],
          ['owner_name', ''],
          ['pin_hash', ''],
          ['webhook_token', crypto.randomBytes(16).toString('hex')],
        ];
        for (const [k, v] of defaults) {
          await pool.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [k, v]);
        }
        await pool.query('UPDATE settings SET value = $1 WHERE key = $2', [FIXED_SHOP_NAME, 'shop_name']);
        await pool.query('UPDATE settings SET value = $1 WHERE key = $2', [FIXED_CURRENCY, 'currency']);
      })().catch((err) => {
        schemaPromise = null;
        throw err;
      });
    }
    return schemaPromise;
  }

  async function query(text, params = []) {
    await ensureSchema();
    return pool.query(text, params);
  }

  async function getSetting(key) {
    const res = await query('SELECT value FROM settings WHERE key = $1', [key]);
    return res.rows[0] ? res.rows[0].value : '';
  }

  async function setSetting(key, value) {
    await query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      [key, String(value ?? '')]
    );
  }

  async function getSettings() {
    const res = await query('SELECT key, value FROM settings');
    const map = new Map(res.rows.map((r) => [r.key, r.value]));
    return {
      shopName: FIXED_SHOP_NAME,
      currency: FIXED_CURRENCY,
      ownerName: '',
      pinEnabled: Boolean(map.get('pin_hash')),
      webhookToken: map.get('webhook_token') || '',
    };
  }

  async function updateSettings(patch = {}) {
    if (patch.clearPin === true) {
      await setSetting('pin_hash', '');
    } else if (typeof patch.pin === 'string' && patch.pin.trim()) {
      const cleaned = patch.pin.trim();
      if (!/^\d{4,8}$/.test(cleaned)) {
        throw new Error('PIN must be 4 to 8 digits');
      }
      await setSetting('pin_hash', hashPin(cleaned));
    }
    if (patch.regenerateWebhookToken === true) {
      await setSetting('webhook_token', crypto.randomBytes(16).toString('hex'));
    }
    return getSettings();
  }

  async function isPinEnabled() {
    return Boolean(await getSetting('pin_hash'));
  }

  async function verifyPin(pin) {
    const stored = await getSetting('pin_hash');
    if (!stored) return true;
    return hashPin(pin) === stored;
  }

  async function listCustomers(opts = {}) {
    const res = await query(`
      SELECT
        c.*,
        COALESCE(SUM(CASE WHEN t.type = 'credit' THEN t.amount_paise ELSE 0 END), 0) AS total_credit_paise,
        COALESCE(SUM(CASE WHEN t.type = 'payment' THEN t.amount_paise ELSE 0 END), 0) AS total_payment_paise,
        COUNT(t.id) AS tx_count,
        MAX(t.occurred_at) AS last_transaction_at
      FROM customers c
      LEFT JOIN transactions t ON t.customer_id = c.id
      GROUP BY c.id
    `);
    return filterAndSortCustomers(res.rows.map(formatCustomerRow), opts);
  }

  async function getCustomerById(id) {
    const res = await query(
      `
      SELECT
        c.*,
        COALESCE(SUM(CASE WHEN t.type = 'credit' THEN t.amount_paise ELSE 0 END), 0) AS total_credit_paise,
        COALESCE(SUM(CASE WHEN t.type = 'payment' THEN t.amount_paise ELSE 0 END), 0) AS total_payment_paise,
        COUNT(t.id) AS tx_count,
        MAX(t.occurred_at) AS last_transaction_at
      FROM customers c
      LEFT JOIN transactions t ON t.customer_id = c.id
      WHERE c.id = $1
      GROUP BY c.id
    `,
      [Number(id)]
    );
    const row = res.rows[0];
    if (!row) return null;

    const txRes = await query(
      'SELECT * FROM transactions WHERE customer_id = $1 ORDER BY occurred_at ASC, id ASC',
      [Number(id)]
    );

    let runningPaise = 0;
    const chronological = txRes.rows.map((t) => {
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
        occurredAt: new Date(t.occurred_at).toISOString(),
        createdAt: new Date(t.created_at).toISOString(),
        updatedAt: new Date(t.updated_at).toISOString(),
      };
    });

    return {
      ...formatCustomerRow(row),
      transactions: chronological.reverse(),
    };
  }

  async function findCustomerByPhoneOrName({ phone = '', name = '' }) {
    const key = phoneMatchKey(phone);
    if (key) {
      const all = await query("SELECT id, name, phone FROM customers WHERE phone != ''");
      const match = all.rows.find((c) => phoneMatchKey(c.phone) === key);
      if (match) return Number(match.id);
    }
    const cleanName = String(name || '').trim();
    if (cleanName) {
      const res = await query('SELECT id FROM customers WHERE lower(trim(name)) = lower($1) LIMIT 1', [cleanName]);
      if (res.rows[0]) return Number(res.rows[0].id);
    }
    return null;
  }

  async function createCustomer({ name, phone = '', address = '', notes = '' }) {
    const cleanName = String(name || '').trim();
    if (!cleanName) {
      throw new Error('Customer name is required');
    }
    const now = new Date().toISOString();
    const res = await query(
      `
      INSERT INTO customers (name, phone, address, notes, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING id
    `,
      [
        cleanName.slice(0, 100),
        normalizePhone(phone).slice(0, 30),
        String(address || '').trim().slice(0, 200),
        String(notes || '').trim().slice(0, 500),
        now,
        now,
      ]
    );
    return getCustomerById(Number(res.rows[0].id));
  }

  async function updateCustomer(id, patch = {}) {
    const existingRes = await query('SELECT * FROM customers WHERE id = $1', [Number(id)]);
    const existing = existingRes.rows[0];
    if (!existing) return null;

    const name = typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim().slice(0, 100) : existing.name;
    const phone = typeof patch.phone === 'string' ? normalizePhone(patch.phone).slice(0, 30) : existing.phone;
    const address = typeof patch.address === 'string' ? patch.address.trim().slice(0, 200) : existing.address;
    const notes = typeof patch.notes === 'string' ? patch.notes.trim().slice(0, 500) : existing.notes;
    const now = new Date().toISOString();

    await query(
      'UPDATE customers SET name = $1, phone = $2, address = $3, notes = $4, updated_at = $5 WHERE id = $6',
      [name, phone, address, notes, now, Number(id)]
    );
    return getCustomerById(Number(id));
  }

  async function deleteCustomer(id) {
    const res = await query('DELETE FROM customers WHERE id = $1', [Number(id)]);
    return res.rowCount > 0;
  }

  async function createTransaction({
    customerId,
    type,
    amount,
    amountPaise: explicitPaise,
    note = '',
    source = 'manual',
    externalId = null,
    occurredAt,
  }) {
    const cust = await query('SELECT id FROM customers WHERE id = $1', [Number(customerId)]);
    if (!cust.rows[0]) throw new Error('Customer not found');

    const normalizedType = normalizeTransactionType(type);
    if (!normalizedType) throw new Error("Transaction type must be 'credit' or 'payment'");

    const paise = explicitPaise ? Math.round(Number(explicitPaise)) : toPaise(amount);
    if (!paise || paise <= 0) throw new Error('Amount must be greater than zero');

    const cleanExtId = externalId ? String(externalId).trim().slice(0, 120) : null;
    if (cleanExtId) {
      const dup = await query('SELECT id FROM transactions WHERE external_id = $1', [cleanExtId]);
      if (dup.rows[0]) {
        const err = new Error('Duplicate external_id');
        err.code = 'DUPLICATE_EXTERNAL_ID';
        throw err;
      }
    }

    const now = new Date().toISOString();
    const when = normalizeOccurredAt(occurredAt);
    const res = await query(
      `
      INSERT INTO transactions (customer_id, type, amount_paise, note, source, external_id, occurred_at, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING *
    `,
      [
        Number(customerId),
        normalizedType,
        paise,
        String(note || '').trim().slice(0, 300),
        String(source || 'manual').trim().slice(0, 40),
        cleanExtId,
        when,
        now,
        now,
      ]
    );
    await query('UPDATE customers SET updated_at = $1 WHERE id = $2', [now, Number(customerId)]);
    const row = res.rows[0];
    return {
      ...row,
      id: Number(row.id),
      customer_id: Number(row.customer_id),
      amount_paise: Number(row.amount_paise),
      occurred_at: new Date(row.occurred_at).toISOString(),
    };
  }

  async function updateTransaction(id, patch = {}) {
    const existingRes = await query('SELECT * FROM transactions WHERE id = $1', [Number(id)]);
    const existing = existingRes.rows[0];
    if (!existing) return null;

    const type = patch.type !== undefined ? normalizeTransactionType(patch.type) : existing.type;
    if (!type) throw new Error("Transaction type must be 'credit' or 'payment'");

    let amountPaise = Number(existing.amount_paise);
    if (patch.amount !== undefined) {
      const parsed = toPaise(patch.amount);
      if (!parsed) throw new Error('Amount must be greater than zero');
      amountPaise = parsed;
    }

    const note = patch.note !== undefined ? String(patch.note || '').trim().slice(0, 300) : existing.note;
    const occurredAt = patch.occurredAt !== undefined ? normalizeOccurredAt(patch.occurredAt) : existing.occurred_at;
    const now = new Date().toISOString();

    const res = await query(
      'UPDATE transactions SET type = $1, amount_paise = $2, note = $3, occurred_at = $4, updated_at = $5 WHERE id = $6 RETURNING *',
      [type, amountPaise, note, occurredAt, now, Number(id)]
    );
    await query('UPDATE customers SET updated_at = $1 WHERE id = $2', [now, Number(existing.customer_id)]);
    return res.rows[0];
  }

  async function deleteTransaction(id) {
    const existingRes = await query('SELECT customer_id FROM transactions WHERE id = $1', [Number(id)]);
    const existing = existingRes.rows[0];
    if (!existing) return false;
    const res = await query('DELETE FROM transactions WHERE id = $1', [Number(id)]);
    if (res.rowCount > 0) {
      await query('UPDATE customers SET updated_at = $1 WHERE id = $2', [
        new Date().toISOString(),
        Number(existing.customer_id),
      ]);
      return true;
    }
    return false;
  }

  async function listAllTransactions({ limit = 100, customerId = null } = {}) {
    const res = customerId
      ? await query(
          `
        SELECT t.*, c.name AS customer_name, c.phone AS customer_phone
        FROM transactions t
        JOIN customers c ON c.id = t.customer_id
        WHERE t.customer_id = $1
        ORDER BY t.occurred_at DESC, t.id DESC
        LIMIT $2
      `,
          [Number(customerId), Number(limit)]
        )
      : await query(
          `
        SELECT t.*, c.name AS customer_name, c.phone AS customer_phone
        FROM transactions t
        JOIN customers c ON c.id = t.customer_id
        ORDER BY t.occurred_at DESC, t.id DESC
        LIMIT $1
      `,
          [Number(limit)]
        );

    return res.rows.map((r) => ({
      id: Number(r.id),
      customerId: Number(r.customer_id),
      customerName: r.customer_name,
      customerPhone: r.customer_phone || '',
      type: r.type,
      amountPaise: Number(r.amount_paise),
      note: r.note || '',
      source: r.source || 'manual',
      externalId: r.external_id || null,
      occurredAt: new Date(r.occurred_at).toISOString(),
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  async function getDashboardSummary({ today = localDateKey() } = {}) {
    const customers = await listCustomers();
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

    const txRes = await query('SELECT type, amount_paise, occurred_at FROM transactions ORDER BY occurred_at DESC');
    let todayCreditPaise = 0;
    let todayPaymentPaise = 0;
    const dailyMap = new Map();

    for (const tx of txRes.rows) {
      const dateStr = new Date(tx.occurred_at).toISOString().slice(0, 10);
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
      recentTransactions: await listAllTransactions({ limit: 30 }),
    };
  }

  async function resolveOrCreateCustomer({ customerId, customerName, phone, address }, stats) {
    if (customerId) {
      const found = await query('SELECT id FROM customers WHERE id = $1', [Number(customerId)]);
      if (found.rows[0]) return Number(found.rows[0].id);
    }

    const existingId = await findCustomerByPhoneOrName({ phone, name: customerName });
    if (existingId) {
      const current = await query('SELECT phone, address FROM customers WHERE id = $1', [existingId]);
      if (current.rows[0]) {
        const row = current.rows[0];
        const nextPhone = !row.phone && phone ? normalizePhone(phone).slice(0, 30) : row.phone;
        const nextAddr = !row.address && address ? String(address).trim().slice(0, 240) : row.address;
        if (nextPhone !== row.phone || nextAddr !== row.address) {
          await query('UPDATE customers SET phone = $1, address = $2, updated_at = $3 WHERE id = $4', [
            nextPhone,
            nextAddr,
            new Date().toISOString(),
            existingId,
          ]);
        }
      }
      return existingId;
    }

    const fallbackName = String(customerName || '').trim() || (phone ? `Customer ${phone}` : '');
    if (!fallbackName) throw new Error('Customer name or phone is required');

    const created = await createCustomer({ name: fallbackName, phone, address });
    if (stats) stats.createdCustomers += 1;
    return created.id;
  }

  async function importTransactions(rows, defaultSource = 'csv_import') {
    const stats = { imported: 0, skippedDuplicates: 0, createdCustomers: 0, errors: [] };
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

        if (!type) throw new Error("Invalid type (expected 'credit'/'udhar' or 'payment'/'jama')");
        if (!toPaise(amount)) throw new Error('Amount must be a positive number');

        const customerId = await resolveOrCreateCustomer(
          { customerId: row.customer_id, customerName, phone, address },
          stats
        );
        await createTransaction({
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
        if (err && err.code === 'DUPLICATE_EXTERNAL_ID') stats.skippedDuplicates += 1;
        else stats.errors.push(`Row ${rowNum}: ${err.message}`);
      }
    }
    return stats;
  }

  async function ingestWebhookTransaction(payload = {}) {
    const stats = { createdCustomers: 0 };
    const type = normalizeTransactionType(payload.type || payload.event_type || payload.kind);
    if (!type) throw new Error("Invalid type (expected 'credit'/'udhar' or 'payment'/'jama')");
    if (!toPaise(payload.amount)) throw new Error('Amount must be greater than zero');

    const externalId = payload.external_id || payload.invoice_id || payload.tx_id || null;
    if (externalId) {
      const existing = await query('SELECT * FROM transactions WHERE external_id = $1', [String(externalId).trim()]);
      if (existing.rows[0]) {
        return {
          status: 'duplicate',
          transaction: existing.rows[0],
          customer: await getCustomerById(existing.rows[0].customer_id),
        };
      }
    }

    const customerId = await resolveOrCreateCustomer(
      {
        customerId: payload.customer_id,
        customerName: payload.customer_name || payload.customer || payload.name || '',
        phone: payload.phone || payload.customer_phone || '',
        address: payload.address || '',
      },
      stats
    );

    const tx = await createTransaction({
      customerId,
      type,
      amount: payload.amount,
      note: payload.note || payload.description || 'Auto-synced POS entry',
      source: payload.source || 'webhook',
      externalId,
      occurredAt: payload.occurred_at || payload.date,
    });

    return {
      status: 'created',
      createdCustomer: stats.createdCustomers > 0,
      transaction: tx,
      customer: await getCustomerById(customerId),
    };
  }

  function resolveBatchId(rawId, tempMap) {
    if (rawId === null || rawId === undefined) return null;
    const key = String(rawId);
    if (tempMap.has(key)) return tempMap.get(key);
    const num = Number(rawId);
    return Number.isFinite(num) && num > 0 ? num : null;
  }

  async function applySyncBatch(actions = []) {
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
          let customerId = payload.phone ? await findCustomerByPhoneOrName({ phone: payload.phone }) : null;
          if (!customerId) {
            const created = await createCustomer({
              name: payload.name,
              phone: payload.phone,
              address: payload.address,
              notes: payload.notes,
            });
            customerId = created.id;
          }
          if (payload.tempId) tempCustomerMap.set(String(payload.tempId), customerId);
          if (payload.initialAmount && payload.initialType) {
            try {
              await createTransaction({
                customerId,
                type: payload.initialType,
                amount: payload.initialAmount,
                note: payload.initialNote || 'Opening balance',
                source: 'offline_sync',
                externalId: payload.initialExternalId || (actionId ? `${actionId}:init` : null),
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
          const updated = await updateCustomer(cid, payload);
          if (!updated) throw new Error('Customer no longer exists');
          applied += 1;
          results.push({ actionId, status: 'applied', customerId: cid });
        } else if (kind === 'delete_customer') {
          const cid = resolveBatchId(payload.customerId, tempCustomerMap);
          if (cid) await deleteCustomer(cid);
          applied += 1;
          results.push({ actionId, status: 'applied', customerId: cid });
        } else if (kind === 'create_transaction') {
          const cid = resolveBatchId(payload.customerId, tempCustomerMap);
          if (!cid) throw new Error('Customer not found for offline transaction');
          try {
            const tx = await createTransaction({
              customerId: cid,
              type: payload.type,
              amount: payload.amount,
              note: payload.note,
              source: payload.source || 'offline_sync',
              externalId: payload.externalId || actionId || null,
              occurredAt: payload.occurredAt,
            });
            if (payload.tempTxId) tempTxMap.set(String(payload.tempTxId), Number(tx.id));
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
          const updated = await updateTransaction(txId, payload);
          if (!updated) throw new Error('Transaction was already deleted');
          applied += 1;
          results.push({ actionId, status: 'applied', transactionId: txId });
        } else if (kind === 'delete_transaction') {
          const txId = resolveBatchId(payload.txId, tempTxMap);
          if (txId) await deleteTransaction(txId);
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

  async function loadDemoData() {
    const res = await query('SELECT COUNT(*) AS cnt FROM customers');
    if (Number(res.rows[0].cnt) > 0) {
      return { loaded: false, reason: 'Ledger already has customers' };
    }
    const now = Date.now();
    const hoursAgo = (h) => new Date(now - h * 3600 * 1000).toISOString();

    const ramesh = await createCustomer({ name: 'Ramesh Sharma', phone: '9876543210', address: 'Main Market, Lane 2' });
    const anita = await createCustomer({ name: 'Anita Kirana Store', phone: '9822011223', address: 'Station Road' });
    const vikram = await createCustomer({ name: 'Vikram Patel', phone: '9811122334', address: 'Sector 4' });
    const meena = await createCustomer({ name: 'Meena Devi', phone: '9765432109', address: 'Gandhi Nagar' });

    await createTransaction({ customerId: ramesh.id, type: 'credit', amount: 2450, note: 'Monthly grocery & oil tin', occurredAt: hoursAgo(72) });
    await createTransaction({ customerId: ramesh.id, type: 'payment', amount: 1000, note: 'UPI GPay received', occurredAt: hoursAgo(26) });
    await createTransaction({ customerId: ramesh.id, type: 'credit', amount: 650, note: 'Rice 10kg & dal', occurredAt: hoursAgo(2) });

    await createTransaction({ customerId: anita.id, type: 'credit', amount: 8500, note: 'Wholesale biscuit & tea cartons', occurredAt: hoursAgo(48) });
    await createTransaction({ customerId: anita.id, type: 'payment', amount: 5000, note: 'Cash paid at counter', occurredAt: hoursAgo(5) });

    await createTransaction({ customerId: vikram.id, type: 'credit', amount: 1200, note: 'Hardware supplies', occurredAt: hoursAgo(96) });
    await createTransaction({ customerId: vikram.id, type: 'payment', amount: 1200, note: 'Full settlement UPI', occurredAt: hoursAgo(24) });

    await createTransaction({ customerId: meena.id, type: 'credit', amount: 980, note: 'Dairy & staples', occurredAt: hoursAgo(1) });
    return { loaded: true };
  }

  async function clearAllData() {
    await query('DELETE FROM transactions');
    await query('DELETE FROM customers');
  }

  return {
    close: () => pool.end(),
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
  createPostgresLedgerDb,
};
