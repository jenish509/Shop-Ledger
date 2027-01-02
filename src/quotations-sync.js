'use strict';

const DEFAULT_JK_QUOTATION_URL = (
  process.env.JK_QUOTATION_URL || 'https://jk-traders-quotation-1.onrender.com'
).replace(/\/+$/, '');

function parseCustomerBlock(customerDetails = '') {
  const lines = String(customerDetails || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return { name: '', address: '' };
  return {
    name: lines[0],
    address: lines.slice(1).join(', '),
  };
}

function normalizePhoneMatchKey(phone = '') {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function normalizeQuoteDateIso(rawDate = '', fallbackIso = '') {
  const raw = String(rawDate || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const ddmmyyyy = raw.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (ddmmyyyy) {
    return `${ddmmyyyy[3]}-${ddmmyyyy[2]}-${ddmmyyyy[1]}`;
  }
  const fb = String(fallbackIso || '').trim().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(fb)) return fb;
  return new Date().toISOString().slice(0, 10);
}

function normalizeQuotationEntryType(rawType = '') {
  const t = String(rawType || '').trim().toLowerCase();
  if (t === 'credit' || t === 'udhar' || t === 'gave') return 'credit';
  if (t === 'debit' || t === 'payment' || t === 'jama' || t === 'got') return 'payment';
  return null;
}

function resolveSourceBaseUrl(rawUrl) {
  const raw = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!raw) return DEFAULT_JK_QUOTATION_URL;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid JK Quotation server URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('JK Quotation URL must use http or https');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function findMatchingCustomer(list = [], { name = '', phone = '' } = {}) {
  const phoneKey = normalizePhoneMatchKey(phone);
  const nameKey = String(name || '').trim().toLowerCase();
  return (list || []).find((c) => {
    if (!c) return false;
    const cPhone = normalizePhoneMatchKey(c.phone);
    if (phoneKey && cPhone && phoneKey === cPhone) return true;
    const cName = String(c.name || '').trim().toLowerCase();
    return Boolean(nameKey && cName && nameKey === cName);
  }) || null;
}

function buildItemsSummaryNote(quotation = {}) {
  const quoteNo = String(quotation.quoteNo || '').trim();
  const items = Array.isArray(quotation.items)
    ? quotation.items.filter((it) => it && (String(it.name || '').trim() || Number(it.qty || 0) > 0 || Number(it.price || 0) > 0))
    : [];
  const names = items.map((it) => String(it.name || '').trim()).filter(Boolean);
  const preview = names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3} more` : '');
  const countPart = items.length ? `${items.length} item${items.length === 1 ? '' : 's'}` : '';
  const detailPart = [countPart, preview].filter(Boolean).join(': ');
  const extraNote = String(quotation.note || '').trim();
  const parts = [`Quotation #${quoteNo}`];
  if (detailPart) parts.push(`(${detailPart})`);
  if (extraNote) parts.push(`— ${extraNote}`);
  return parts.join(' ');
}

function enrichQuotationsForLedger({
  quotations = [],
  quotationCustomers = [],
  ledgerCustomers = [],
  importedExternalIds = new Set(),
} = {}) {
  const enriched = [];
  for (const q of quotations || []) {
    if (!q || !q.quoteNo) continue;
    const parsed = parseCustomerBlock(q.customerDetails || '');
    const initialName = String(q.customerName || parsed.name || '').trim();
    const initialPhone = String(q.customerPhone || '').trim();
    const initialAddress = String(q.customerAddress || parsed.address || '').trim();

    const matchedSourceCustomer = findMatchingCustomer(quotationCustomers, {
      name: initialName,
      phone: initialPhone,
    });

    const customerName = initialName || (matchedSourceCustomer ? String(matchedSourceCustomer.name || '').trim() : '');
    const customerPhone = initialPhone || (matchedSourceCustomer ? String(matchedSourceCustomer.phone || '').trim() : '');
    const customerAddress =
      initialAddress ||
      (matchedSourceCustomer ? String(matchedSourceCustomer.address || '').replace(/\r?\n/g, ', ').trim() : '');

    const grandTotalPaise = Math.max(0, Math.round(Number(q.grandTotalPaise || 0)));
    const amount = grandTotalPaise / 100;
    const quoteNo = String(q.quoteNo).trim();
    const externalId = `jk-qtn-${quoteNo}`;
    const quoteDate = normalizeQuoteDateIso(q.quoteDate, q.updatedAt || q.createdAt);
    const ledgerMatch = findMatchingCustomer(ledgerCustomers, {
      name: customerName,
      phone: customerPhone,
    });

    const items = Array.isArray(q.items)
      ? q.items.filter((it) => it && (String(it.name || '').trim() || Number(it.qty || 0) > 0 || Number(it.price || 0) > 0))
      : [];

    enriched.push({
      quoteNo,
      externalId,
      quoteDate,
      customerName: customerName || 'Walk-in Customer',
      customerPhone,
      customerAddress,
      grandTotalPaise,
      amount,
      totalQty: Number(q.totalQty || 0),
      itemCount: items.length,
      summaryNote: buildItemsSummaryNote(q),
      imported: importedExternalIds.has(externalId),
      customerSavedInLedger: Boolean(ledgerMatch),
      sourceCustomerMatched: Boolean(matchedSourceCustomer),
      updatedAt: q.updatedAt || q.createdAt || '',
    });
  }

  enriched.sort((a, b) => {
    const byDate = String(b.quoteDate).localeCompare(String(a.quoteDate));
    if (byDate !== 0) return byDate;
    const na = Number(a.quoteNo);
    const nb = Number(b.quoteNo);
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return nb - na;
    return String(b.quoteNo).localeCompare(String(a.quoteNo));
  });

  return enriched;
}

function buildQuotationImportRows(items = [], rawEntryType = 'credit') {
  const type = normalizeQuotationEntryType(rawEntryType);
  if (!type) {
    throw new Error("Invalid entry type (expected 'credit' or 'debit')");
  }
  const rows = [];
  for (const item of items || []) {
    if (!item) continue;
    const quoteNo = String(item.quoteNo || '').trim();
    const customerName = String(item.customerName || item.customer_name || '').trim();
    const phone = String(item.customerPhone || item.phone || '').trim();
    const address = String(item.customerAddress || item.address || '').trim();
    const amount = Number(item.amount !== undefined ? item.amount : Number(item.grandTotalPaise || 0) / 100);
    const note = String(item.summaryNote || item.note || `Quotation #${quoteNo}`).trim();
    const date = normalizeQuoteDateIso(item.quoteDate || item.date);
    const externalId = String(item.externalId || (quoteNo ? `jk-qtn-${quoteNo}` : '')).trim();
    if (!quoteNo || amount <= 0) continue;
    rows.push({
      customer_name: customerName || (phone ? `Customer ${phone}` : `Quotation #${quoteNo}`),
      phone,
      address,
      type,
      amount,
      note,
      date,
      external_id: externalId,
      source: 'quotation_import',
    });
  }
  return rows;
}

async function fetchQuotationSnapshotWithRetry(sourceUrl, { attempts = 3, perAttemptMs = 30000 } = {}) {
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const res = await fetch(`${sourceUrl}/api/sync`, {
        headers: { Accept: 'application/json', 'Cache-Control': 'no-store' },
        signal: AbortSignal.timeout(perAttemptMs),
      });
      if (res.ok) {
        return await res.json();
      }
      lastError = new Error(`JK Quotation app returned HTTP ${res.status}`);
      if (![502, 503, 504, 429].includes(res.status)) {
        throw lastError;
      }
    } catch (err) {
      lastError = err;
    }
    if (i < attempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, 2500));
    }
  }
  throw lastError || new Error('Could not reach JK Quotation app');
}

module.exports = {
  DEFAULT_JK_QUOTATION_URL,
  parseCustomerBlock,
  normalizePhoneMatchKey,
  normalizeQuoteDateIso,
  normalizeQuotationEntryType,
  resolveSourceBaseUrl,
  enrichQuotationsForLedger,
  buildQuotationImportRows,
  fetchQuotationSnapshotWithRetry,
};
