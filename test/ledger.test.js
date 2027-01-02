'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createAppServer } = require('../src/server');
const { parseCsvObjects, stringifyCsv } = require('../src/csv');

async function startTestServer() {
  const { server, ledger } = createAppServer({ dbPath: ':memory:' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return { server, ledger, baseUrl };
}

async function reqJson(baseUrl, path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, data: json };
}

test('CSV parser handles quoted commas and BOM', () => {
  const csv = '\uFEFFcustomer_name,phone,type,amount,note,external_id\r\n"Sharma, Ramesh",9876543210,udhar,250.50,"Oil, 2L",TX-1\r\n';
  const rows = parseCsvObjects(csv);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].customer_name, 'Sharma, Ramesh');
  assert.equal(rows[0].note, 'Oil, 2L');

  const out = stringifyCsv(['Name', 'Note'], [['Sharma, Ramesh', 'Oil "Gold"']]);
  assert.ok(out.startsWith('\uFEFFName,Note'));
  assert.ok(out.includes('"Sharma, Ramesh"'));
  assert.ok(out.includes('"Oil ""Gold"""'));
});

test('Auto-calculates running balances, summary totals, and updates on edit/delete', async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    const cRes = await reqJson(baseUrl, '/api/customers', {
      method: 'POST',
      body: {
        name: 'Anita Kirana',
        phone: '9822011223',
        initialType: 'credit',
        initialAmount: 1000.25,
        initialNote: 'Opening bill',
      },
    });
    assert.equal(cRes.status, 201);
    const cid = cRes.data.customer.id;
    assert.equal(cRes.data.customer.balancePaise, 100025);

    const pRes = await reqJson(baseUrl, '/api/transactions', {
      method: 'POST',
      body: { customerId: cid, type: 'payment', amount: 400.25, note: 'UPI' },
    });
    assert.equal(pRes.status, 201);
    assert.equal(pRes.data.customer.balancePaise, 60000);

    const c2Res = await reqJson(baseUrl, '/api/transactions', {
      method: 'POST',
      body: { customerId: cid, type: 'credit', amount: 150, note: 'Sugar' },
    });
    assert.equal(c2Res.status, 201);
    assert.equal(c2Res.data.customer.balancePaise, 75000);

    // Check chronological running balances on detail response (returned newest-first)
    const detail = await reqJson(baseUrl, `/api/customers/${cid}`);
    assert.equal(detail.data.customer.transactions.length, 3);
    assert.equal(detail.data.customer.transactions[0].runningBalancePaise, 75000);
    assert.equal(detail.data.customer.transactions[1].runningBalancePaise, 60000);
    assert.equal(detail.data.customer.transactions[2].runningBalancePaise, 100025);

    // Edit payment amount and verify automatic recalculation
    const txId = pRes.data.transaction.id;
    const upd = await reqJson(baseUrl, `/api/transactions/${txId}`, {
      method: 'PATCH',
      body: { amount: 500.25 },
    });
    assert.equal(upd.status, 200);

    const stateAfter = await reqJson(baseUrl, '/api/state');
    assert.equal(stateAfter.data.summary.totalReceivablePaise, 65000);
    assert.equal(stateAfter.data.summary.customersWithDue, 1);

    // Delete latest credit and confirm balance updates
    const del = await reqJson(baseUrl, `/api/transactions/${c2Res.data.transaction.id}`, {
      method: 'DELETE',
    });
    assert.equal(del.status, 200);
    const afterDel = await reqJson(baseUrl, `/api/customers/${cid}`);
    assert.equal(afterDel.data.customer.balancePaise, 50000);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('CSV import & POS webhook auto-create customers, deduplicate external_id, and broadcast SSE', async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    const state = await reqJson(baseUrl, '/api/state');
    const webhookToken = state.data.settings.webhookToken;
    assert.ok(webhookToken);

    // Connect SSE listener before webhook triggers
    const sseEvents = [];
    const sseReq = http.get(`${baseUrl}/api/events`, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        sseEvents.push(chunk);
      });
    });

    await new Promise((r) => setTimeout(r, 80));

    // Unauthorized webhook must fail
    const unauth = await reqJson(baseUrl, '/api/webhooks/transaction', {
      method: 'POST',
      body: { customer_name: 'Test', type: 'credit', amount: 100 },
    });
    assert.equal(unauth.status, 401);

    // Valid webhook creates customer & transaction
    const wh1 = await reqJson(baseUrl, '/api/webhooks/transaction', {
      method: 'POST',
      headers: { 'X-Webhook-Token': webhookToken },
      body: {
        customer_name: 'Vikram Patel',
        phone: '9811122334',
        type: 'credit',
        amount: 320,
        note: 'POS Bill 55',
        external_id: 'POS-55',
      },
    });
    assert.equal(wh1.status, 201);
    assert.equal(wh1.data.status, 'created');
    assert.equal(wh1.data.customer.balancePaise, 32000);

    // Duplicate external_id is idempotent
    const whDup = await reqJson(baseUrl, '/api/webhooks/transaction', {
      method: 'POST',
      headers: { 'X-Webhook-Token': webhookToken },
      body: {
        customer_name: 'Vikram Patel',
        phone: '9811122334',
        type: 'credit',
        amount: 320,
        external_id: 'POS-55',
      },
    });
    assert.equal(whDup.status, 200);
    assert.equal(whDup.data.status, 'duplicate');

    await new Promise((r) => setTimeout(r, 80));
    sseReq.destroy();

    const combinedSse = sseEvents.join('');
    assert.ok(combinedSse.includes('event: connected'));
    assert.ok(combinedSse.includes('event: ledger_updated'));
    assert.ok(combinedSse.includes('webhook_transaction'));

    // CSV import matches Vikram by phone and skips POS-55 duplicate
    const csvRes = await reqJson(baseUrl, '/api/import/csv', {
      method: 'POST',
      body: {
        csvText: [
          'customer_name,phone,type,amount,note,external_id',
          'Vikram Patel,+91 9811122334,credit,320,Duplicate bill,POS-55',
          'Vikram Patel,9811122334,payment,120,Cash jama,PAY-56',
          'Meena Devi,9765432109,udhar,500,Milk & bread,BILL-57',
        ].join('\n'),
      },
    });
    assert.equal(csvRes.status, 200);
    assert.equal(csvRes.data.imported, 2);
    assert.equal(csvRes.data.skippedDuplicates, 1);
    assert.equal(csvRes.data.createdCustomers, 1);

    const customers = await reqJson(baseUrl, '/api/customers?sort=name');
    const vikram = customers.data.customers.find((c) => c.name === 'Vikram Patel');
    const meena = customers.data.customers.find((c) => c.name === 'Meena Devi');
    assert.equal(vikram.balancePaise, 20000);
    assert.equal(meena.balancePaise, 50000);

    // Export CSV endpoint works
    const exp = await reqJson(baseUrl, '/api/export/csv');
    assert.equal(exp.status, 200);
    assert.ok(exp.data.includes('Vikram Patel'));
    assert.ok(exp.data.includes('Meena Devi'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('PIN lock protects API routes while keeping webhook functional', async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    const setPin = await reqJson(baseUrl, '/api/settings', {
      method: 'PATCH',
      body: { pin: '1234', shopName: 'Gupta General Store' },
    });
    assert.equal(setPin.status, 200);
    assert.equal(setPin.data.settings.pinEnabled, true);
    const webhookToken = setPin.data.settings.webhookToken;

    const lockedState = await reqJson(baseUrl, '/api/state');
    assert.equal(lockedState.status, 401);

    // Webhook still works with webhook token even when interactive UI is PIN locked
    const wh = await reqJson(baseUrl, '/api/webhooks/transaction', {
      method: 'POST',
      headers: { 'X-Webhook-Token': webhookToken },
      body: { customer_name: 'Walk-in', type: 'credit', amount: 50, external_id: 'WH-PIN-1' },
    });
    assert.equal(wh.status, 201);

    // Wrong PIN fails
    const badUnlock = await reqJson(baseUrl, '/api/auth/unlock', {
      method: 'POST',
      body: { pin: '0000' },
    });
    assert.equal(badUnlock.status, 401);

    // Correct PIN returns session token
    const goodUnlock = await reqJson(baseUrl, '/api/auth/unlock', {
      method: 'POST',
      body: { pin: '1234' },
    });
    assert.equal(goodUnlock.status, 200);
    assert.ok(goodUnlock.data.token);

    const unlockedState = await reqJson(baseUrl, '/api/state', {
      headers: { 'X-Ledger-Session': goodUnlock.data.token },
    });
    assert.equal(unlockedState.status, 200);
    assert.equal(unlockedState.data.settings.shopName, 'JK');
    assert.equal(unlockedState.data.settings.currency, '₹');
    assert.equal(unlockedState.data.summary.totalReceivablePaise, 5000);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Offline batch sync maps temp IDs, deduplicates retries, and serves offline cache + SW', async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    // Check Service Worker asset & headers
    const swRes = await reqJson(baseUrl, '/sw.js');
    assert.equal(swRes.status, 200);
    assert.equal(swRes.headers.get('service-worker-allowed'), '/');

    // Create one online customer before going offline
    const existing = await reqJson(baseUrl, '/api/customers', {
      method: 'POST',
      body: { name: 'Kiran Store', phone: '9876500001' },
    });
    const existingId = existing.data.customer.id;

    // Simulate offline batch: add a new customer + 2 entries + edit one offline entry + collection for existing customer
    const batchPayload = {
      actions: [
        {
          actionId: 'act-1',
          kind: 'create_customer',
          payload: { tempId: 'tmp-100', name: 'Village Dairy', phone: '9911223344', address: 'Highway' },
        },
        {
          actionId: 'act-2',
          kind: 'create_transaction',
          payload: { tempTxId: 'tmp-tx-1', customerId: 'tmp-100', type: 'credit', amount: 600, note: 'Order #1' },
        },
        {
          actionId: 'act-3',
          kind: 'update_transaction',
          payload: { txId: 'tmp-tx-1', amount: 750, note: 'Order #1 corrected' },
        },
        {
          actionId: 'act-4',
          kind: 'create_transaction',
          payload: { customerId: existingId, type: 'payment', amount: 250, note: 'Cash collected on trip' },
        },
      ],
    };

    const sync1 = await reqJson(baseUrl, '/api/sync/batch', {
      method: 'POST',
      body: batchPayload,
    });
    assert.equal(sync1.status, 200);
    assert.equal(sync1.data.applied, 4);
    assert.equal(sync1.data.errors.length, 0);
    const realNewId = sync1.data.customerMap['tmp-100'];
    assert.ok(realNewId > 0);

    // Retry the exact same transaction actionId to verify idempotency (no double-counting!)
    const retryTx = await reqJson(baseUrl, '/api/sync/batch', {
      method: 'POST',
      body: {
        actions: [
          {
            actionId: 'act-4',
            kind: 'create_transaction',
            payload: { customerId: existingId, type: 'payment', amount: 250, note: 'Cash collected on trip' },
          },
        ],
      },
    });
    assert.equal(retryTx.status, 200);
    assert.equal(retryTx.data.applied, 0);
    assert.equal(retryTx.data.duplicates, 1);

    // Offline cache bundle contains full customerDetails
    const cacheRes = await reqJson(baseUrl, '/api/offline-cache');
    assert.equal(cacheRes.status, 200);
    assert.equal(cacheRes.data.customerDetails[String(realNewId)].balancePaise, 75000);
    assert.equal(cacheRes.data.customerDetails[String(existingId)].balancePaise, -25000);

    // App version endpoint returns release metadata
    const verRes = await reqJson(baseUrl, '/api/app-version');
    assert.equal(verRes.status, 200);
    assert.equal(typeof verRes.data.versionCode, 'number');
    assert.ok(verRes.data.versionCode >= 2);
    assert.ok(verRes.data.downloadUrl.includes('Kashish-Night-Wear.apk'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Connects with JK Quotation app per-day list, retries transient 502 cold starts, imports selected as Credit or Debit, and auto-saves missing customers', async () => {
  let syncAttempts = 0;
  const mockQuotationApp = http.createServer((req, res) => {
    if (req.url === '/api/sync') {
      syncAttempts += 1;
      if (syncAttempts === 1) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end('Waking up');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          quotations: [
            {
              quoteNo: '11',
              quoteDate: '29-12-2026',
              customerDetails: 'New Shop Buyer\nRing Road Market',
              customerPhone: '9825011223',
              items: [{ name: 'Gown', qty: 10, price: 300 }],
              grandTotalPaise: 300000,
              totalQty: 10,
            },
            {
              quoteNo: '12',
              quoteDate: '2026-12-29',
              customerDetails: 'Patel Garments',
              customerPhone: '',
              items: [{ name: 'Kurti', qty: 5, price: 200 }],
              grandTotalPaise: 100000,
              totalQty: 5,
            },
            {
              quoteNo: '10',
              quoteDate: '2026-12-28',
              customerDetails: 'Old Buyer',
              customerPhone: '9898012345',
              items: [{ name: 'Shorts', qty: 4, price: 150 }],
              grandTotalPaise: 60000,
              totalQty: 4,
            },
          ],
          customers: [
            {
              id: 'c1',
              name: 'Patel Garments',
              phone: '9977665544',
              address: 'Station Road, Surat',
            },
          ],
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockQuotationApp.listen(0, '127.0.0.1', resolve));
  const qAddr = mockQuotationApp.address();
  const mockUrl = `http://127.0.0.1:${qAddr.port}`;

  const { server, baseUrl } = await startTestServer();
  try {
    // 1. Fetch daily quotations enriched with saved customer details from JK Quotation app
    const fetchRes = await reqJson(baseUrl, `/api/jk-quotations?url=${encodeURIComponent(mockUrl)}`);
    assert.equal(fetchRes.status, 200);
    assert.equal(fetchRes.data.quotations.length, 3);
    assert.equal(fetchRes.data.quotations[0].quoteNo, '12');
    assert.equal(fetchRes.data.quotations[0].quoteDate, '2026-12-29');
    assert.equal(fetchRes.data.quotations[0].customerPhone, '9977665544');
    assert.equal(fetchRes.data.quotations[0].customerAddress, 'Station Road, Surat');
    assert.equal(fetchRes.data.quotations[1].quoteNo, '11');
    assert.equal(fetchRes.data.quotations[1].quoteDate, '2026-12-29');
    assert.equal(fetchRes.data.quotations[2].quoteNo, '10');
    assert.equal(fetchRes.data.quotations[2].quoteDate, '2026-12-28');

    // 2. Import selected quotation #12 as Credit and verify auto-saved customer details
    const impCredit = await reqJson(baseUrl, '/api/jk-quotations/import', {
      method: 'POST',
      body: {
        type: 'credit',
        quotations: [fetchRes.data.quotations[0]],
      },
    });
    assert.equal(impCredit.status, 200);
    assert.equal(impCredit.data.imported, 1);
    assert.equal(impCredit.data.createdCustomers, 1);

    // 3. Import #12 (duplicate) + #11 (new) + #10 (new) as Debit -> #12 skipped, #11 & #10 saved as Debit
    const impDebit = await reqJson(baseUrl, '/api/jk-quotations/import', {
      method: 'POST',
      body: {
        type: 'debit',
        quotations: fetchRes.data.quotations,
      },
    });
    assert.equal(impDebit.status, 200);
    assert.equal(impDebit.data.imported, 2);
    assert.equal(impDebit.data.skippedDuplicates, 1);
    assert.equal(impDebit.data.createdCustomers, 2);

    // 4. Verify Patel Garments got Credit (+1000) and New Shop Buyer got Debit (-3000) + exact details
    const stateRes = await reqJson(baseUrl, '/api/state');
    const patel = stateRes.data.customers.find((c) => c.name === 'Patel Garments');
    const newBuyer = stateRes.data.customers.find((c) => c.name === 'New Shop Buyer');
    assert.ok(patel);
    assert.equal(patel.phone, '9977665544');
    assert.equal(patel.address, 'Station Road, Surat');
    assert.equal(patel.balancePaise, 100000);
    assert.ok(newBuyer);
    assert.equal(newBuyer.phone, '9825011223');
    assert.equal(newBuyer.address, 'Ring Road Market');
    assert.equal(newBuyer.balancePaise, -300000);

    // 5. Re-fetching quotation list marks all 3 as already imported and saved in ledger
    const refetchRes = await reqJson(baseUrl, `/api/jk-quotations?url=${encodeURIComponent(mockUrl)}`);
    assert.ok(refetchRes.data.quotations.every((q) => q.imported && q.customerSavedInLedger));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockQuotationApp.close(resolve));
  }
});
