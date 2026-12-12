'use strict';

const crypto = require('node:crypto');

const FIXED_SHOP_NAME = 'Kashish Night Wear';
const FIXED_CURRENCY = '₹';

function hashPin(pin) {
  return crypto.createHash('sha256').update(`shop-ledger:${String(pin)}`).digest('hex');
}

function normalizePhone(phone) {
  return String(phone || '').replace(/[^\d+]/g, '').trim();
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
    lastTransactionAt: row.last_transaction_at ? new Date(row.last_transaction_at).toISOString() : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

function filterAndSortCustomers(customers, { search = '', filter = 'all', sort = 'recent' } = {}) {
  let result = customers;
  const q = String(search || '').trim().toLowerCase();
  if (q) {
    result = result.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.phone.toLowerCase().includes(q) ||
        c.address.toLowerCase().includes(q)
    );
  }

  if (filter === 'due') {
    result = result.filter((c) => c.balancePaise > 0);
  } else if (filter === 'settled') {
    result = result.filter((c) => c.balancePaise <= 0);
  }

  result.sort((a, b) => {
    if (sort === 'highest_due') {
      return b.balancePaise - a.balancePaise || a.name.localeCompare(b.name);
    }
    if (sort === 'name') {
      return a.name.localeCompare(b.name);
    }
    const dateA = a.lastTransactionAt || a.updatedAt || '';
    const dateB = b.lastTransactionAt || b.updatedAt || '';
    return dateB.localeCompare(dateA) || b.balancePaise - a.balancePaise;
  });

  return result;
}

module.exports = {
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
};
