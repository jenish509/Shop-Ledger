'use strict';

/**
 * Parse RFC-4180 CSV text into an array of string arrays.
 * Handles quoted fields, escaped quotes (""), and CRLF/LF line endings.
 */
function parseCsvRows(text) {
  const input = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

/**
 * Parse CSV text with a header row into objects keyed by normalized header names.
 */
function parseCsvObjects(text) {
  const rows = parseCsvRows(text);
  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
  return rows.slice(1).map((cells, idx) => {
    const obj = { _rowNumber: idx + 2 };
    for (let i = 0; i < headers.length; i += 1) {
      if (headers[i]) {
        obj[headers[i]] = (cells[i] || '').trim();
      }
    }
    return obj;
  });
}

function escapeCsvCell(value) {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Serialize headers and rows into a UTF-8 BOM CSV string suitable for Excel.
 */
function stringifyCsv(headers, rows) {
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/**
 * Normalize various ledger transaction type labels to 'credit' or 'payment'.
 */
function normalizeTransactionType(raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (['credit', 'udhar', 'gave', 'you_gave', 'you gave', 'debit', 'sale', 'due', 'bill'].includes(value)) {
    return 'credit';
  }
  if (['payment', 'jama', 'got', 'you_got', 'you got', 'received', 'paid', 'receipt', 'cash'].includes(value)) {
    return 'payment';
  }
  return null;
}

module.exports = {
  parseCsvRows,
  parseCsvObjects,
  stringifyCsv,
  normalizeTransactionType,
};
