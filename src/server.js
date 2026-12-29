'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createLedgerDb } = require('./db');
const { createPostgresLedgerDb } = require('./db-pg');
const { parseCsvObjects, stringifyCsv } = require('./csv');
const {
  resolveSourceBaseUrl,
  enrichQuotationsForLedger,
  buildQuotationImportRows,
} = require('./quotations-sync');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const WEB_BUNDLE_FILES = ['index.html', 'styles.css', 'app.js', 'offline-db.js', 'manifest.json', 'icon.svg'];

function computeWebBundleVersion(publicDirPath) {
  const hash = crypto.createHash('sha256');
  for (const rel of WEB_BUNDLE_FILES) {
    hash.update(`${rel}\n`);
    const filePath = path.join(publicDirPath, rel);
    if (fs.existsSync(filePath)) {
      const normalized = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
      hash.update(normalized);
    } else {
      hash.update('MISSING');
    }
    hash.update('\n');
  }
  return hash.digest('hex').slice(0, 16);
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function getLanUrls(port) {
  const urls = [];
  const nets = os.networkInterfaces();
  for (const iface of Object.values(nets)) {
    for (const addr of iface || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        urls.push(`http://${addr.address}:${port}`);
      }
    }
  }
  return urls;
}

function createAppServer({
  dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'ledger.db'),
  databaseUrl = process.env.DATABASE_URL || '',
  publicDir = path.join(__dirname, '..', 'public'),
} = {}) {
  const usePostgres = Boolean(databaseUrl) && dbPath !== ':memory:';
  const ledger = usePostgres ? createPostgresLedgerDb(databaseUrl) : createLedgerDb(dbPath);
  const sseClients = new Set();
  const validSessions = new Set();

  function broadcastChange(reason, meta = {}) {
    const payload = `event: ledger_updated\ndata: ${JSON.stringify({
      reason,
      ...meta,
      ts: Date.now(),
    })}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  async function isAuthorized(req, url) {
    if (!(await ledger.isPinEnabled())) return true;
    const headerToken = req.headers['x-ledger-session'];
    if (headerToken && validSessions.has(String(headerToken))) return true;
    const queryToken = url && url.searchParams ? url.searchParams.get('session') : '';
    if (queryToken && validSessions.has(String(queryToken))) return true;
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.ledger_session && validSessions.has(cookies.ledger_session)) return true;
    return false;
  }

  function serveStatic(reqPath, res) {
    const cleanPath = reqPath === '/' ? '/index.html' : reqPath;
    const resolved = path.resolve(publicDir, `.${cleanPath}`);
    const baseDir = path.resolve(publicDir);
    if (!resolved.startsWith(baseDir)) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }

    fs.readFile(resolved, (err, content) => {
      if (err) {
        if (err.code === 'ENOENT') {
          sendJson(res, 404, { error: 'Not found' });
        } else {
          sendJson(res, 500, { error: 'Failed to read static asset' });
        }
        return;
      }
      const ext = path.extname(resolved).toLowerCase();
      const isSw = cleanPath === '/sw.js';
      const noCacheExt = ext === '.html' || ext === '.js' || ext === '.css' || isSw;
      const headers = {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': noCacheExt ? 'no-cache' : 'public, max-age=300',
      };
      if (isSw) {
        headers['Service-Worker-Allowed'] = '/';
      }
      res.writeHead(200, headers);
      res.end(content);
    });
  }

  const keepAliveTimer = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': keepalive\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 25000);
  keepAliveTimer.unref();

  const server = http.createServer(async (req, res) => {
    try {
      const origin = req.headers.origin;
      res.setHeader('Access-Control-Allow-Origin', origin || '*');
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Ledger-Session, X-Webhook-Token');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');

      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (pathname === '/api/health' && method === 'GET') {
        const settings = await ledger.getSettings();
        return sendJson(res, 200, {
          ok: true,
          storage: usePostgres ? 'postgres' : 'sqlite',
          shopName: settings.shopName,
          clients: sseClients.size,
          now: new Date().toISOString(),
        });
      }

      if (pathname === '/api/app-version' && method === 'GET') {
        let meta = {
          versionCode: 2,
          versionName: '2.0.0',
          apkName: 'Kashish-Night-Wear.apk',
          downloadUrl: '',
          releaseNotes: '',
        };
        try {
          const raw = fs.readFileSync(path.join(__dirname, '..', 'app-version.json'), 'utf8');
          meta = { ...meta, ...JSON.parse(raw) };
        } catch {
          // ignore if missing
        }
        const apkName = path.basename(String(meta.apkName || 'Kashish-Night-Wear.apk'));
        const apkPath = path.join(__dirname, '..', apkName);
        let apkAvailable = false;
        let apkSizeBytes = 0;
        try {
          const st = fs.statSync(apkPath);
          if (st.isFile() && st.size > 0) {
            apkAvailable = true;
            apkSizeBytes = st.size;
          }
        } catch {
          // apk not on disk
        }
        return sendJson(res, 200, {
          versionCode: Number(process.env.APK_VERSION_CODE || meta.versionCode || 1),
          versionName: process.env.APK_VERSION_NAME || meta.versionName || '1.0.0',
          apkName,
          apkAvailable,
          apkSizeBytes,
          apkUrl: '/download/Kashish-Night-Wear.apk',
          downloadUrl: process.env.APK_DOWNLOAD_URL || meta.downloadUrl || '/download/Kashish-Night-Wear.apk',
          releaseNotes: process.env.APK_RELEASE_NOTES || meta.releaseNotes || '',
          webVersion: computeWebBundleVersion(publicDir),
          webFiles: WEB_BUNDLE_FILES,
        });
      }

      if ((pathname === '/download/app.apk' || pathname === '/download/Kashish-Night-Wear.apk') && method === 'GET') {
        const apkPath = path.join(__dirname, '..', 'Kashish-Night-Wear.apk');
        try {
          const st = fs.statSync(apkPath);
          if (!st.isFile()) return sendJson(res, 404, { error: 'APK not found' });
          res.writeHead(200, {
            'Content-Type': 'application/vnd.android.package-archive',
            'Content-Length': st.size,
            'Content-Disposition': 'attachment; filename="Kashish-Night-Wear.apk"',
            'Cache-Control': 'no-store',
          });
          fs.createReadStream(apkPath).pipe(res);
          return;
        } catch {
          return sendJson(res, 404, { error: 'APK not found' });
        }
      }

      if (pathname === '/api/auth/status' && method === 'GET') {
        const settings = await ledger.getSettings();
        return sendJson(res, 200, {
          pinEnabled: await ledger.isPinEnabled(),
          unlocked: await isAuthorized(req, url),
          shopName: settings.shopName,
        });
      }

      if (pathname === '/api/auth/unlock' && method === 'POST') {
        const body = await readJsonBody(req);
        if (!(await ledger.verifyPin(body.pin))) {
          return sendJson(res, 401, { error: 'Incorrect PIN' });
        }
        const token = crypto.randomBytes(24).toString('hex');
        validSessions.add(token);
        return sendJson(
          res,
          200,
          { unlocked: true, token },
          {
            'Set-Cookie': `ledger_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
          }
        );
      }

      if (pathname === '/api/auth/lock' && method === 'POST') {
        const cookies = parseCookies(req.headers.cookie);
        if (cookies.ledger_session) validSessions.delete(cookies.ledger_session);
        const headerToken = req.headers['x-ledger-session'];
        if (headerToken) validSessions.delete(String(headerToken));
        return sendJson(
          res,
          200,
          { locked: true },
          { 'Set-Cookie': 'ledger_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' }
        );
      }

      // External POS / automation webhook uses its own token rather than interactive PIN cookie
      if (pathname === '/api/webhooks/transaction' && method === 'POST') {
        const expected = (await ledger.getSettings()).webhookToken;
        const provided = req.headers['x-webhook-token'] || url.searchParams.get('token') || '';
        if (!provided || provided !== expected) {
          return sendJson(res, 401, { error: 'Invalid or missing webhook token' });
        }
        const body = await readJsonBody(req);
        const result = await ledger.ingestWebhookTransaction(body);
        if (result.status === 'created') {
          broadcastChange('webhook_transaction', {
            customerId: result.customer.id,
            transactionId: Number(result.transaction.id),
          });
        }
        return sendJson(res, result.status === 'created' ? 201 : 200, result);
      }

      if (pathname.startsWith('/api/')) {
        if (!(await isAuthorized(req, url))) {
          return sendJson(res, 401, { error: 'PIN required', pinRequired: true });
        }

        if (pathname === '/api/events' && method === 'GET') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          });
          res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);
          sseClients.add(res);
          req.on('close', () => {
            sseClients.delete(res);
          });
          return;
        }

        if (pathname === '/api/state' && method === 'GET') {
          const search = url.searchParams.get('search') || '';
          const filter = url.searchParams.get('filter') || 'all';
          const sort = url.searchParams.get('sort') || 'recent';
          const today = url.searchParams.get('today') || undefined;
          return sendJson(res, 200, {
            settings: await ledger.getSettings(),
            summary: await ledger.getDashboardSummary({ today }),
            customers: await ledger.listCustomers({ search, filter, sort }),
          });
        }

        if (pathname === '/api/offline-cache' && method === 'GET') {
          const today = url.searchParams.get('today') || undefined;
          const customers = await ledger.listCustomers();
          const customerDetails = {};
          for (const c of customers) {
            customerDetails[c.id] = await ledger.getCustomerById(c.id);
          }
          return sendJson(res, 200, {
            settings: await ledger.getSettings(),
            summary: await ledger.getDashboardSummary({ today }),
            customers,
            customerDetails,
            cachedAt: new Date().toISOString(),
          });
        }

        if (pathname === '/api/sync/batch' && method === 'POST') {
          const body = await readJsonBody(req);
          const actions = Array.isArray(body.actions) ? body.actions : [];
          const result = await ledger.applySyncBatch(actions);
          if (result.applied > 0) {
            broadcastChange('offline_batch_sync', { applied: result.applied });
          }
          return sendJson(res, 200, result);
        }

        if (pathname === '/api/customers' && method === 'GET') {
          const search = url.searchParams.get('search') || '';
          const filter = url.searchParams.get('filter') || 'all';
          const sort = url.searchParams.get('sort') || 'recent';
          return sendJson(res, 200, { customers: await ledger.listCustomers({ search, filter, sort }) });
        }

        if (pathname === '/api/customers' && method === 'POST') {
          const body = await readJsonBody(req);
          const customer = await ledger.createCustomer(body);
          if (body.initialAmount && body.initialType) {
            await ledger.createTransaction({
              customerId: customer.id,
              type: body.initialType,
              amount: body.initialAmount,
              note: body.initialNote || 'Opening entry',
              occurredAt: body.occurredAt,
            });
          }
          const updated = await ledger.getCustomerById(customer.id);
          broadcastChange('customer_created', { customerId: customer.id });
          return sendJson(res, 201, { customer: updated });
        }

        const customerMatch = pathname.match(/^\/api\/customers\/(\d+)$/);
        if (customerMatch) {
          const id = Number(customerMatch[1]);
          if (method === 'GET') {
            const customer = await ledger.getCustomerById(id);
            if (!customer) return sendJson(res, 404, { error: 'Customer not found' });
            return sendJson(res, 200, { customer });
          }
          if (method === 'PATCH') {
            const body = await readJsonBody(req);
            const customer = await ledger.updateCustomer(id, body);
            if (!customer) return sendJson(res, 404, { error: 'Customer not found' });
            broadcastChange('customer_updated', { customerId: id });
            return sendJson(res, 200, { customer });
          }
          if (method === 'DELETE') {
            const ok = await ledger.deleteCustomer(id);
            if (!ok) return sendJson(res, 404, { error: 'Customer not found' });
            broadcastChange('customer_deleted', { customerId: id });
            return sendJson(res, 200, { deleted: true });
          }
        }

        if (pathname === '/api/transactions' && method === 'GET') {
          const limit = Math.min(Number(url.searchParams.get('limit') || 100), 500);
          const customerId = url.searchParams.get('customerId');
          return sendJson(res, 200, {
            transactions: await ledger.listAllTransactions({ limit, customerId }),
          });
        }

        if (pathname === '/api/transactions' && method === 'POST') {
          const body = await readJsonBody(req);
          const tx = await ledger.createTransaction({
            customerId: body.customerId,
            type: body.type,
            amount: body.amount,
            note: body.note,
            source: body.source || 'manual',
            externalId: body.externalId || null,
            occurredAt: body.occurredAt,
          });
          const customer = await ledger.getCustomerById(body.customerId);
          broadcastChange('transaction_created', {
            customerId: Number(body.customerId),
            transactionId: Number(tx.id),
          });
          return sendJson(res, 201, { transaction: tx, customer });
        }

        const txMatch = pathname.match(/^\/api\/transactions\/(\d+)$/);
        if (txMatch) {
          const id = Number(txMatch[1]);
          if (method === 'PATCH') {
            const body = await readJsonBody(req);
            const tx = await ledger.updateTransaction(id, body);
            if (!tx) return sendJson(res, 404, { error: 'Transaction not found' });
            broadcastChange('transaction_updated', {
              customerId: Number(tx.customer_id),
              transactionId: id,
            });
            return sendJson(res, 200, { transaction: tx });
          }
          if (method === 'DELETE') {
            const ok = await ledger.deleteTransaction(id);
            if (!ok) return sendJson(res, 404, { error: 'Transaction not found' });
            broadcastChange('transaction_deleted', { transactionId: id });
            return sendJson(res, 200, { deleted: true });
          }
        }

        if (pathname === '/api/import/csv' && method === 'POST') {
          const body = await readJsonBody(req);
          const rows = Array.isArray(body.rows) ? body.rows : parseCsvObjects(body.csvText || '');
          if (rows.length === 0) {
            return sendJson(res, 400, { error: 'No valid CSV rows found. Include a header row and at least one transaction.' });
          }
          const result = await ledger.importTransactions(rows, 'csv_import');
          if (result.imported > 0 || result.createdCustomers > 0) {
            broadcastChange('csv_imported', { imported: result.imported });
          }
          return sendJson(res, 200, result);
        }

        if (pathname === '/api/jk-quotations' && method === 'GET') {
          const sourceUrl = resolveSourceBaseUrl(url.searchParams.get('url'));
          const syncRes = await fetch(`${sourceUrl}/api/sync`, {
            headers: { Accept: 'application/json', 'Cache-Control': 'no-store' },
            signal: AbortSignal.timeout(35000),
          });
          if (!syncRes.ok) {
            return sendJson(res, 502, { error: `JK Quotation app returned HTTP ${syncRes.status}` });
          }
          const snap = await syncRes.json();
          const [ledgerCustomers, recentTxs] = await Promise.all([
            ledger.listCustomers(),
            ledger.listAllTransactions({ limit: 2000 }),
          ]);
          const importedExternalIds = new Set(
            recentTxs.map((t) => t.externalId).filter(Boolean)
          );
          const quotations = enrichQuotationsForLedger({
            quotations: Array.isArray(snap.quotations) ? snap.quotations : [],
            quotationCustomers: Array.isArray(snap.customers) ? snap.customers : [],
            ledgerCustomers,
            importedExternalIds,
          });
          return sendJson(res, 200, {
            sourceUrl,
            quotations,
            totalQuotations: quotations.length,
          });
        }

        if (pathname === '/api/jk-quotations/import' && method === 'POST') {
          const body = await readJsonBody(req);
          const rows = buildQuotationImportRows(Array.isArray(body.quotations) ? body.quotations : [], body.type);
          if (rows.length === 0) {
            return sendJson(res, 400, { error: 'Select at least one quotation with a non-zero amount.' });
          }
          const result = await ledger.importTransactions(rows, 'quotation_import');
          if (result.imported > 0 || result.createdCustomers > 0) {
            broadcastChange('quotations_imported', { imported: result.imported });
          }
          return sendJson(res, 200, result);
        }

        if (pathname === '/api/export/csv' && method === 'GET') {
          const customerId = url.searchParams.get('customerId');
          const settings = await ledger.getSettings();
          let headers;
          let csvRows;
          let filename;

          if (customerId) {
            const customer = await ledger.getCustomerById(customerId);
            if (!customer) return sendJson(res, 404, { error: 'Customer not found' });
            headers = ['Date', 'Customer', 'Phone', 'Type', 'Amount', 'Running Balance', 'Note', 'Source', 'External ID'];
            csvRows = customer.transactions.map((t) => [
              t.occurredAt,
              customer.name,
              customer.phone,
              t.type === 'credit' ? 'You Gave (Credit)' : 'You Got (Payment)',
              (t.amountPaise / 100).toFixed(2),
              (t.runningBalancePaise / 100).toFixed(2),
              t.note,
              t.source,
              t.externalId || '',
            ]);
            const slug = customer.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'customer';
            filename = `${slug}-ledger.csv`;
          } else {
            const txs = await ledger.listAllTransactions({ limit: 10000 });
            headers = ['Date', 'Customer', 'Phone', 'Type', 'Amount', 'Note', 'Source', 'External ID'];
            csvRows = txs.map((t) => [
              t.occurredAt,
              t.customerName,
              t.customerPhone,
              t.type === 'credit' ? 'You Gave (Credit)' : 'You Got (Payment)',
              (t.amountPaise / 100).toFixed(2),
              t.note,
              t.source,
              t.externalId || '',
            ]);
            const shopSlug = settings.shopName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'shop';
            filename = `${shopSlug}-full-ledger.csv`;
          }

          const csv = stringifyCsv(headers, csvRows);
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="${filename}"`,
            'Cache-Control': 'no-store',
          });
          res.end(csv);
          return;
        }

        if (pathname === '/api/settings' && method === 'GET') {
          return sendJson(res, 200, { settings: await ledger.getSettings() });
        }

        if (pathname === '/api/settings' && method === 'PATCH') {
          const body = await readJsonBody(req);
          const settings = await ledger.updateSettings(body);
          if (body.clearPin === true || body.pin) {
            validSessions.clear();
          }
          broadcastChange('settings_updated');
          return sendJson(res, 200, { settings });
        }

        if (pathname === '/api/demo/load' && method === 'POST') {
          const result = await ledger.loadDemoData();
          if (result.loaded) {
            broadcastChange('demo_loaded');
          }
          return sendJson(res, 200, result);
        }

        if (pathname === '/api/demo/clear' && method === 'POST') {
          await ledger.clearAllData();
          broadcastChange('data_cleared');
          return sendJson(res, 200, { cleared: true });
        }

        return sendJson(res, 404, { error: 'API endpoint not found' });
      }

      if (method === 'GET' || method === 'HEAD') {
        return serveStatic(pathname, res);
      }

      return sendJson(res, 405, { error: 'Method not allowed' });
    } catch (err) {
      const status = err.statusCode || (err.code === 'DUPLICATE_EXTERNAL_ID' ? 409 : 400);
      if (!res.headersSent) {
        sendJson(res, status, { error: err.message || 'Internal error' });
      }
    }
  });

  const origClose = server.close.bind(server);
  let dbClosed = false;
  server.close = (cb) => {
    clearInterval(keepAliveTimer);
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    return origClose((err) => {
      if (!dbClosed) {
        dbClosed = true;
        ledger.close();
      }
      if (typeof cb === 'function') cb(err);
    });
  };

  server.on('close', () => {
    clearInterval(keepAliveTimer);
    if (!dbClosed) {
      dbClosed = true;
      ledger.close();
    }
  });

  return { server, ledger, broadcastChange };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const { server } = createAppServer();
  server.listen(port, host, () => {
    console.log(`Shop Ledger running locally at http://localhost:${port}`);
    for (const lanUrl of getLanUrls(port)) {
      console.log(`Access from phone on same Wi-Fi: ${lanUrl}`);
    }
  });
}

module.exports = {
  createAppServer,
  getLanUrls,
};
