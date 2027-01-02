'use strict';

(function () {
  const Offline = window.OfflineStore;

  const state = {
    settings: { shopName: 'JK', currency: '₹', ownerName: '', pinEnabled: false, webhookToken: '' },
    baseSnapshot: null,
    summary: null,
    customers: [],
    customerDetails: {},
    selectedCustomerId: null,
    selectedCustomer: null,
    pendingQueue: [],
    search: '',
    filter: 'all',
    sort: 'recent',
    activeTab: 'khata',
    txModalType: 'credit',
    eventSource: null,
    refreshTimer: null,
    isOnline: navigator.onLine,
    isSyncing: false,
    offlineMode: false,
    unlocked: false,
    pendingApkUrl: '',
    jkQuotations: [],
    jkQuotationSelected: new Set(),
    jkQuotationDateFilter: '',
    jkQuotationsLoadedOnce: false,
    jkQuotationError: '',
    jkQuotationLoading: false,
  };

  const DEFAULT_JK_QUOTATION_URL = 'https://jk-traders-quotation-1.onrender.com';
  const JK_QUOTATIONS_CACHE_KEY = 'jk_quotations_cache_v1';

  function loadCachedJkQuotations() {
    try {
      const raw = localStorage.getItem(JK_QUOTATIONS_CACHE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveCachedJkQuotations(list) {
    try {
      localStorage.setItem(JK_QUOTATIONS_CACHE_KEY, JSON.stringify(Array.isArray(list) ? list : []));
    } catch {
      // ignore storage quota errors
    }
  }

  function getJkQuotationSourceUrl() {
    return DEFAULT_JK_QUOTATION_URL;
  }

  function setJkQuotationSourceUrl(url) {
    const clean = String(url || '').trim().replace(/\/+$/, '');
    if (clean) localStorage.setItem('jk_quotation_source_url', clean);
    else localStorage.removeItem('jk_quotation_source_url');
  }

  const el = (id) => document.getElementById(id);

  const DEFAULT_APK_API_BASE = 'https://shop-ledger-qnth.onrender.com';

  function isEmbeddedApk() {
    return window.location.hostname === 'appassets.androidplatform.net' || window.location.protocol === 'file:';
  }

  function getApiBase() {
    const saved = (localStorage.getItem('ledger_api_base') || '').trim().replace(/\/+$/, '');
    if (saved) return saved;
    return isEmbeddedApk() ? DEFAULT_APK_API_BASE : '';
  }

  function setApiBase(url) {
    const clean = String(url || '').trim().replace(/\/+$/, '');
    if (clean) localStorage.setItem('ledger_api_base', clean);
    else localStorage.removeItem('ledger_api_base');
  }

  function getSessionToken() {
    return localStorage.getItem('ledger_session_token') || '';
  }

  function setSessionToken(token) {
    if (token) localStorage.setItem('ledger_session_token', token);
    else localStorage.removeItem('ledger_session_token');
  }

  function apiUrl(path) {
    const base = getApiBase();
    return base ? `${base}${path}` : path;
  }

  function hasRemoteBackend() {
    return !isEmbeddedApk() || Boolean(getApiBase());
  }

  function localTodayKey() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function toLocalDatetimeInputValue(isoString) {
    const d = isoString ? new Date(isoString) : new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function formatMoney(paise) {
    const num = Math.abs(Number(paise || 0)) / 100;
    const locale = state.settings.currency === '₹' ? 'en-IN' : 'en-US';
    const formatted = num.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `${state.settings.currency}${formatted}`;
  }

  function formatSignedMoney(paise) {
    const value = Number(paise || 0);
    const sign = value < 0 ? '-' : '';
    return `${sign}${formatMoney(value)}`;
  }

  function formatDateTime(iso) {
    if (!iso) return 'No entries yet';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function showToast(message) {
    const toast = el('toast');
    toast.textContent = message;
    toast.classList.remove('hidden');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => {
      toast.classList.add('hidden');
    }, 3200);
  }

  function isNetworkFailure(err) {
    if (!navigator.onLine) return true;
    if (!err) return false;
    if (err.isNetwork) return true;
    if (err.name === 'TypeError' || err.name === 'AbortError') return true;
    return /failed to fetch|networkerror|load failed|timed out|offline/i.test(String(err.message || ''));
  }

  async function api(url, options = {}) {
    if (isEmbeddedApk() && !getApiBase()) {
      const noServerErr = new Error('No Server URL configured yet');
      noServerErr.isNetwork = true;
      throw noServerErr;
    }
    const timeoutMs = options.timeoutMs || 8000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers = { ...(options.headers || {}) };
    const sessionToken = getSessionToken();
    if (sessionToken) {
      headers['X-Ledger-Session'] = sessionToken;
    }
    let body = options.body;
    if (body && typeof body === 'object') {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }

    let res;
    try {
      res = await fetch(apiUrl(url), { ...options, body, headers, signal: controller.signal });
    } catch (err) {
      clearTimeout(timer);
      const netErr = new Error('Network unavailable');
      netErr.isNetwork = true;
      throw netErr;
    }
    clearTimeout(timer);

    const contentType = res.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await res.json() : await res.text();
    if (!res.ok) {
      if (res.status === 401 && data && data.pinRequired) {
        setSessionToken('');
        state.unlocked = false;
        showPinScreen(true);
      }
      throw new Error((data && data.error) || `Request failed (${res.status})`);
    }
    return data;
  }

  function showPinScreen(show) {
    if (show) {
      el('pinLockScreen').classList.remove('hidden');
      el('appShell').classList.add('hidden');
      el('pinUnlockInput').value = '';
      el('pinUnlockError').classList.add('hidden');
      setTimeout(() => el('pinUnlockInput').focus(), 50);
    } else {
      el('pinLockScreen').classList.add('hidden');
      el('appShell').classList.remove('hidden');
    }
  }

  function updateSyncUi(flashLabel) {
    const badge = el('liveBadge');
    const liveText = el('liveText');
    const banner = el('syncBanner');
    const bannerText = el('syncBannerText');
    const syncBtn = el('btnSyncNow');
    const pendingCount = state.pendingQueue.length;

    badge.classList.remove('synced', 'connecting', 'offline');
    if (!navigator.onLine || state.offlineMode) {
      badge.classList.add('offline');
      liveText.textContent = pendingCount > 0 ? `Offline (${pendingCount} queued)` : 'Offline Mode';
    } else if (state.isSyncing) {
      badge.classList.add('connecting');
      liveText.textContent = `Syncing (${pendingCount})...`;
    } else if (flashLabel) {
      badge.classList.add('synced', 'flash');
      liveText.textContent = flashLabel;
      clearTimeout(updateSyncUi._flashTimer);
      updateSyncUi._flashTimer = setTimeout(() => {
        badge.classList.remove('flash');
        updateSyncUi();
      }, 1400);
    } else if (state.eventSource && state.eventSource.readyState === EventSource.OPEN) {
      badge.classList.add('synced');
      liveText.textContent = 'Live Synced';
    } else {
      badge.classList.add('connecting');
      liveText.textContent = 'Online';
    }

    if (isEmbeddedApk() && !getApiBase()) {
      banner.classList.remove('hidden', 'pending-online');
      bannerText.textContent = '📱 Running locally on phone. Open Settings (⚙) to enter your Render / Shop Server URL for live cloud sync.';
      syncBtn.classList.add('hidden');
    } else if (!navigator.onLine || state.offlineMode || pendingCount > 0) {
      banner.classList.remove('hidden', 'pending-online');
      if (!navigator.onLine || state.offlineMode) {
        bannerText.textContent =
          pendingCount > 0
            ? `📡 Offline — ${pendingCount} entr${pendingCount === 1 ? 'y' : 'ies'} saved on phone. Will auto-sync when internet returns.`
            : '📡 Offline mode — showing cached ledger. Entries you add will save on your phone and auto-sync later.';
        syncBtn.classList.add('hidden');
      } else {
        banner.classList.add('pending-online');
        bannerText.textContent = state.isSyncing
          ? `⏳ Syncing ${pendingCount} offline entr${pendingCount === 1 ? 'y' : 'ies'} to server...`
          : `⏳ ${pendingCount} offline entr${pendingCount === 1 ? 'y' : 'ies'} waiting to sync.`;
        syncBtn.classList.toggle('hidden', state.isSyncing);
      }
    } else {
      banner.classList.add('hidden');
    }
  }

  function connectLiveUpdates() {
    if (!navigator.onLine || !state.unlocked || !hasRemoteBackend()) return;
    if (state.eventSource) {
      state.eventSource.close();
    }
    const token = getSessionToken();
    const eventsPath = token ? `/api/events?session=${encodeURIComponent(token)}` : '/api/events';
    const es = new EventSource(apiUrl(eventsPath));
    state.eventSource = es;

    es.addEventListener('connected', () => {
      state.offlineMode = false;
      updateSyncUi('Live Synced');
    });

    es.addEventListener('ledger_updated', () => {
      state.offlineMode = false;
      updateSyncUi('Auto-updated');
      el('lastSyncedText').textContent = `Auto-updated at ${new Date().toLocaleTimeString()}`;
      scheduleRefresh();
    });

    es.onerror = () => {
      updateSyncUi();
    };
  }

  function scheduleRefresh() {
    clearTimeout(state.refreshTimer);
    state.refreshTimer = setTimeout(() => {
      refreshAll();
    }, 80);
  }

  function cloneJson(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function recomputeCustomerMetrics(detail) {
    const txs = (detail.transactions || []).slice().sort((a, b) => {
      const cmp = String(a.occurredAt || '').localeCompare(String(b.occurredAt || ''));
      if (cmp !== 0) return cmp;
      return String(a.id).localeCompare(String(b.id));
    });

    let totalCreditPaise = 0;
    let totalPaymentPaise = 0;
    let runningPaise = 0;

    const computed = txs.map((t) => {
      const amt = Number(t.amountPaise || 0);
      if (t.type === 'credit') {
        totalCreditPaise += amt;
        runningPaise += amt;
      } else {
        totalPaymentPaise += amt;
        runningPaise -= amt;
      }
      return {
        ...t,
        amountPaise: amt,
        runningBalancePaise: runningPaise,
      };
    });

    const lastTx = computed.length ? computed[computed.length - 1] : null;
    return {
      ...detail,
      totalCreditPaise,
      totalPaymentPaise,
      balancePaise: totalCreditPaise - totalPaymentPaise,
      txCount: computed.length,
      lastTransactionAt: lastTx ? lastTx.occurredAt : null,
      transactions: computed.reverse(),
    };
  }

  function applyPendingOverlay(baseSnapshot, queue) {
    const snap = cloneJson(
      baseSnapshot || {
        settings: state.settings,
        summary: {
          totalCustomers: 0,
          customersWithDue: 0,
          totalReceivablePaise: 0,
          totalAdvancePaise: 0,
          netMarketBalancePaise: 0,
          todayDate: localTodayKey(),
          todayCreditPaise: 0,
          todayPaymentPaise: 0,
          todayNetPaise: 0,
          dailySummary: [],
          recentTransactions: [],
        },
        customers: [],
        customerDetails: {},
      }
    );

    const detailsMap = snap.customerDetails || {};
    for (const c of snap.customers || []) {
      if (!detailsMap[String(c.id)]) {
        detailsMap[String(c.id)] = { ...c, transactions: [] };
      }
    }

    for (const action of queue || []) {
      const p = action.payload || {};
      if (action.kind === 'create_customer') {
        const cid = String(p.tempId);
        const now = action.createdAt || new Date().toISOString();
        const txs = [];
        if (p.initialAmount && p.initialType) {
          txs.push({
            id: `tmp-tx-init-${cid}`,
            customerId: cid,
            type: p.initialType,
            amountPaise: Math.round(Number(p.initialAmount) * 100),
            note: p.initialNote || 'Opening balance',
            source: 'offline_sync',
            occurredAt: p.occurredAt || now,
            pendingSync: true,
          });
        }
        detailsMap[cid] = recomputeCustomerMetrics({
          id: cid,
          name: p.name,
          phone: p.phone || '',
          address: p.address || '',
          notes: p.notes || '',
          createdAt: now,
          updatedAt: now,
          transactions: txs,
          pendingSync: true,
        });
      } else if (action.kind === 'update_customer') {
        const key = String(p.customerId);
        if (detailsMap[key]) {
          detailsMap[key] = {
            ...detailsMap[key],
            name: p.name || detailsMap[key].name,
            phone: p.phone !== undefined ? p.phone : detailsMap[key].phone,
            address: p.address !== undefined ? p.address : detailsMap[key].address,
          };
        }
      } else if (action.kind === 'delete_customer') {
        delete detailsMap[String(p.customerId)];
      } else if (action.kind === 'create_transaction') {
        const key = String(p.customerId);
        const target = detailsMap[key];
        if (target) {
          const paise = Math.round(Number(p.amount) * 100);
          target.transactions = target.transactions || [];
          target.transactions.push({
            id: p.tempTxId || `tmp-tx-${action.actionId}`,
            customerId: target.id,
            type: p.type,
            amountPaise: paise,
            note: p.note || '',
            source: 'offline_sync',
            occurredAt: p.occurredAt || action.createdAt || new Date().toISOString(),
            pendingSync: true,
          });
          detailsMap[key] = recomputeCustomerMetrics(target);
        }
      } else if (action.kind === 'update_transaction') {
        for (const key of Object.keys(detailsMap)) {
          const txs = detailsMap[key].transactions || [];
          const idx = txs.findIndex((t) => String(t.id) === String(p.txId));
          if (idx >= 0) {
            txs[idx] = {
              ...txs[idx],
              type: p.type || txs[idx].type,
              amountPaise: p.amount !== undefined ? Math.round(Number(p.amount) * 100) : txs[idx].amountPaise,
              note: p.note !== undefined ? p.note : txs[idx].note,
              occurredAt: p.occurredAt || txs[idx].occurredAt,
              pendingSync: true,
            };
            detailsMap[key] = recomputeCustomerMetrics(detailsMap[key]);
            break;
          }
        }
      } else if (action.kind === 'delete_transaction') {
        for (const key of Object.keys(detailsMap)) {
          const before = detailsMap[key].transactions || [];
          const after = before.filter((t) => String(t.id) !== String(p.txId));
          if (after.length !== before.length) {
            detailsMap[key].transactions = after;
            detailsMap[key] = recomputeCustomerMetrics(detailsMap[key]);
            break;
          }
        }
      }
    }

    const allCustomers = Object.values(detailsMap).map((d) => ({
      id: d.id,
      name: d.name,
      phone: d.phone || '',
      address: d.address || '',
      notes: d.notes || '',
      totalCreditPaise: d.totalCreditPaise || 0,
      totalPaymentPaise: d.totalPaymentPaise || 0,
      balancePaise: d.balancePaise || 0,
      txCount: d.txCount || 0,
      lastTransactionAt: d.lastTransactionAt || null,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      pendingSync: Boolean(d.pendingSync),
    }));

    // Recompute summary if offline or queue has pending mutations
    let summary = snap.summary;
    if ((queue && queue.length > 0) || state.offlineMode || !navigator.onLine) {
      const today = localTodayKey();
      let totalReceivablePaise = 0;
      let totalAdvancePaise = 0;
      let customersWithDue = 0;
      for (const c of allCustomers) {
        if (c.balancePaise > 0) {
          totalReceivablePaise += c.balancePaise;
          customersWithDue += 1;
        } else if (c.balancePaise < 0) {
          totalAdvancePaise += Math.abs(c.balancePaise);
        }
      }

      const allTx = [];
      for (const d of Object.values(detailsMap)) {
        for (const t of d.transactions || []) {
          allTx.push({
            ...t,
            customerId: d.id,
            customerName: d.name,
            customerPhone: d.phone || '',
          });
        }
      }
      allTx.sort((a, b) => String(b.occurredAt).localeCompare(String(a.occurredAt)));

      let todayCreditPaise = 0;
      let todayPaymentPaise = 0;
      const dailyMap = new Map();
      for (const tx of allTx) {
        const dKey = String(tx.occurredAt || '').slice(0, 10);
        const amt = Number(tx.amountPaise || 0);
        if (dKey === today) {
          if (tx.type === 'credit') todayCreditPaise += amt;
          else todayPaymentPaise += amt;
        }
        if (!dailyMap.has(dKey)) {
          dailyMap.set(dKey, { date: dKey, creditPaise: 0, paymentPaise: 0, count: 0 });
        }
        const entry = dailyMap.get(dKey);
        if (tx.type === 'credit') entry.creditPaise += amt;
        else entry.paymentPaise += amt;
        entry.count += 1;
      }

      summary = {
        totalCustomers: allCustomers.length,
        customersWithDue,
        totalReceivablePaise,
        totalAdvancePaise,
        netMarketBalancePaise: totalReceivablePaise - totalAdvancePaise,
        todayDate: today,
        todayCreditPaise,
        todayPaymentPaise,
        todayNetPaise: todayPaymentPaise - todayCreditPaise,
        dailySummary: Array.from(dailyMap.values())
          .sort((a, b) => b.date.localeCompare(a.date))
          .slice(0, 14),
        recentTransactions: allTx.slice(0, 30),
      };
    }

    // Apply client-side search, filter, sort
    let filtered = allCustomers;
    const q = String(state.search || '').trim().toLowerCase();
    if (q) {
      filtered = filtered.filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.phone.toLowerCase().includes(q) ||
          c.address.toLowerCase().includes(q)
      );
    }
    if (state.filter === 'due') filtered = filtered.filter((c) => c.balancePaise > 0);
    else if (state.filter === 'settled') filtered = filtered.filter((c) => c.balancePaise <= 0);

    filtered.sort((a, b) => {
      if (state.sort === 'highest_due') return b.balancePaise - a.balancePaise || a.name.localeCompare(b.name);
      if (state.sort === 'name') return a.name.localeCompare(b.name);
      const da = a.lastTransactionAt || a.updatedAt || '';
      const db = b.lastTransactionAt || b.updatedAt || '';
      return db.localeCompare(da) || b.balancePaise - a.balancePaise;
    });

    return {
      settings: snap.settings || state.settings,
      summary,
      customers: filtered,
      customerDetails: detailsMap,
    };
  }

  function renderFromStateSnapshot() {
    const view = applyPendingOverlay(state.baseSnapshot, state.pendingQueue);
    state.settings = view.settings;
    state.summary = view.summary;
    state.customers = view.customers;
    state.customerDetails = view.customerDetails;

    if (state.selectedCustomerId !== null) {
      const detail = state.customerDetails[String(state.selectedCustomerId)] || null;
      state.selectedCustomer = detail;
      if (!detail) state.selectedCustomerId = null;
    }

    renderAll();
  }

  async function refreshOfflineBundleInBackground() {
    try {
      const qs = new URLSearchParams({ today: localTodayKey() });
      const bundle = await api(`/api/offline-cache?${qs.toString()}`, { timeoutMs: 12000 });
      state.baseSnapshot = bundle;
      await Offline.saveSnapshot(bundle);
    } catch {
      // Non-fatal background cache refresh
    }
  }

  async function flushOfflineQueue() {
    if (state.isSyncing || !navigator.onLine || !state.unlocked) return false;
    state.pendingQueue = await Offline.getQueue();
    if (!state.pendingQueue.length) {
      updateSyncUi();
      return true;
    }

    state.isSyncing = true;
    updateSyncUi();

    try {
      const res = await api('/api/sync/batch', {
        method: 'POST',
        timeoutMs: 15000,
        body: { actions: state.pendingQueue },
      });

      const doneIds = (res.results || [])
        .filter((r) => r.status === 'applied' || r.status === 'duplicate')
        .map((r) => r.actionId);

      if (doneIds.length) {
        await Offline.removeActions(doneIds);
      }

      if (
        state.selectedCustomerId &&
        res.customerMap &&
        res.customerMap[String(state.selectedCustomerId)]
      ) {
        state.selectedCustomerId = res.customerMap[String(state.selectedCustomerId)];
      }

      state.pendingQueue = await Offline.getQueue();
      state.offlineMode = false;
      state.isSyncing = false;

      if (res.applied > 0 || res.duplicates > 0) {
        showToast(`✓ Synced ${res.applied} offline entr${res.applied === 1 ? 'y' : 'ies'} to server!`);
      }
      if (res.errors && res.errors.length) {
        showToast(`Sync notice: ${res.errors[0].error}`);
      }

      await refreshAll({ skipQueueFlush: true });
      return true;
    } catch (err) {
      state.isSyncing = false;
      if (isNetworkFailure(err)) {
        state.offlineMode = true;
      } else {
        showToast(err.message);
      }
      updateSyncUi();
      return false;
    }
  }

  async function refreshAll({ skipQueueFlush = false } = {}) {
    state.pendingQueue = await Offline.getQueue();

    if (!skipQueueFlush && navigator.onLine && state.pendingQueue.length > 0) {
      await flushOfflineQueue();
    }

    if (!navigator.onLine) {
      state.offlineMode = true;
      if (!state.baseSnapshot) {
        state.baseSnapshot = await Offline.getSnapshot();
      }
      renderFromStateSnapshot();
      updateSyncUi();
      return;
    }

    try {
      const qs = new URLSearchParams({
        today: localTodayKey(),
      });
      const data = await api(`/api/state?${qs.toString()}`);
      state.offlineMode = false;

      const prevDetails = (state.baseSnapshot && state.baseSnapshot.customerDetails) || {};
      const liveDetails = {};
      for (const c of data.customers || []) {
        const key = String(c.id);
        const existing = prevDetails[key];
        liveDetails[key] = existing
          ? {
              ...existing,
              name: c.name,
              phone: c.phone || '',
              address: c.address || '',
              notes: c.notes || '',
              totalCreditPaise: c.totalCreditPaise || 0,
              totalPaymentPaise: c.totalPaymentPaise || 0,
              balancePaise: c.balancePaise || 0,
              txCount: c.txCount || 0,
              lastTransactionAt: c.lastTransactionAt || null,
              updatedAt: c.updatedAt,
            }
          : { ...c, transactions: [] };
      }

      if (state.selectedCustomerId && !String(state.selectedCustomerId).startsWith('tmp-')) {
        try {
          const detail = await api(`/api/customers/${state.selectedCustomerId}`);
          liveDetails[String(state.selectedCustomerId)] = detail.customer;
        } catch {
          // ignore if deleted
        }
      }

      state.baseSnapshot = {
        settings: data.settings,
        summary: data.summary,
        customers: data.customers,
        customerDetails: liveDetails,
        cachedAt: new Date().toISOString(),
      };

      await Offline.saveSnapshot(state.baseSnapshot);
      if (!state.search && state.filter === 'all') {
        refreshOfflineBundleInBackground();
      }

      renderFromStateSnapshot();
      updateSyncUi();
    } catch (err) {
      if (isNetworkFailure(err)) {
        state.offlineMode = true;
        if (!state.baseSnapshot) {
          state.baseSnapshot = await Offline.getSnapshot();
        }
        renderFromStateSnapshot();
        updateSyncUi();
      } else {
        showToast(err.message);
      }
    }
  }

  async function enqueueOfflineAction(kind, payload, label) {
    const actionId = `act_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await Offline.enqueue({ actionId, kind, payload, label });
    state.pendingQueue = await Offline.getQueue();
    if (!state.baseSnapshot) {
      state.baseSnapshot = (await Offline.getSnapshot()) || {
        settings: state.settings,
        summary: state.summary,
        customers: [],
        customerDetails: {},
      };
    }
    renderFromStateSnapshot();
    await Offline.saveSnapshot(state.baseSnapshot);
    updateSyncUi();
    showToast('Saved on phone — will auto-sync when internet returns');
  }

  function renderAll() {
    renderHeaderAndKpis();
    renderCustomersList();
    renderCustomerDetail();
    renderActivityAndDaily();
    renderWebhookInfo();
    updateSyncUi();
  }

  function renderHeaderAndKpis() {
    const s = state.settings;
    const sum = state.summary;
    const shopName = 'JK';
    state.settings.shopName = shopName;
    state.settings.currency = '₹';
    el('shopNameHeading').textContent = shopName;
    el('pinShopTitle').textContent = shopName;
    document.title = `${shopName} — Auto-Sync`;

    el('btnLockNow').classList.toggle('hidden', !s.pinEnabled);

    if (!sum) return;
    el('kpiTotalDue').textContent = formatMoney(sum.totalReceivablePaise);
    el('kpiDueCount').textContent = `${sum.customersWithDue} customer${sum.customersWithDue === 1 ? '' : 's'} with due`;
    el('kpiTodayCredit').textContent = formatMoney(sum.todayCreditPaise);
    el('kpiTodayDate').textContent = `Date: ${sum.todayDate}`;
    el('kpiTodayPayment').textContent = formatMoney(sum.todayPaymentPaise);
    el('kpiTodayNet').textContent = `Net flow: ${formatSignedMoney(sum.todayNetPaise)}`;
    el('kpiTotalCustomers').textContent = String(sum.totalCustomers);
    el('kpiAdvanceTotal').textContent = `Advance held: ${formatMoney(sum.totalAdvancePaise)}`;
  }

  function normalizePhoneDigits(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    return digits.length > 10 ? digits.slice(-10) : digits;
  }

  function isContactAlreadyInApp(contact) {
    const existing = (state.baseSnapshot && Array.isArray(state.baseSnapshot.customers))
      ? state.baseSnapshot.customers
      : state.customers;
    const targetName = String((contact && contact.name) || '').trim().toLowerCase();
    const targetPhone = normalizePhoneDigits(contact && contact.phone);
    return (existing || []).some((c) => {
      const cName = String((c && c.name) || '').trim().toLowerCase();
      const cPhone = normalizePhoneDigits(c && c.phone);
      if (targetPhone && cPhone && targetPhone === cPhone) return true;
      return Boolean(targetName && cName && targetName === cName);
    });
  }

  function queryPhoneContactsDirectory(rawQuery) {
    const query = String(rawQuery || '').trim();
    if (
      !window.AndroidApp ||
      typeof window.AndroidApp.searchPhoneContacts !== 'function' ||
      query.length < 2
    ) {
      return { supported: false, permissionGranted: false, contacts: [] };
    }
    try {
      const parsed = JSON.parse(window.AndroidApp.searchPhoneContacts(query) || '{}');
      const rawContacts = Array.isArray(parsed.contacts) ? parsed.contacts : [];
      const unsaved = rawContacts.filter((c) => c && c.name && !isContactAlreadyInApp(c));
      return {
        supported: true,
        permissionGranted: Boolean(parsed.permissionGranted),
        contacts: unsaved,
      };
    } catch {
      return { supported: false, permissionGranted: false, contacts: [] };
    }
  }

  function formatPhoneContactMeta(contact) {
    const parts = [];
    if (contact.phone) parts.push(`📞 ${contact.phone}`);
    if (contact.address) parts.push(`📍 ${contact.address}`);
    if (!parts.length) parts.push('Saved by name only in phone directory');
    return parts.join(' · ');
  }

  async function saveCustomerRecord(payload, editId = '', { closeFormModal = false, clearSearch = false, successMsg = '' } = {}) {
    const useOffline = !navigator.onLine || state.offlineMode || String(editId).startsWith('tmp-');
    if (useOffline) {
      if (closeFormModal) closeModal('customerModal');
      if (clearSearch) {
        state.search = '';
        if (el('customerSearch')) el('customerSearch').value = '';
      }
      if (editId) {
        await enqueueOfflineAction('update_customer', { customerId: editId, ...payload }, `Update ${payload.name}`);
      } else {
        const tempId = `tmp-${Date.now()}`;
        state.selectedCustomerId = tempId;
        await enqueueOfflineAction('create_customer', { tempId, ...payload }, `Add ${payload.name}`);
      }
      return true;
    }

    try {
      if (editId) {
        await api(`/api/customers/${editId}`, { method: 'PATCH', body: payload });
        showToast(successMsg || 'Customer updated');
      } else {
        const created = await api('/api/customers', { method: 'POST', body: payload });
        state.selectedCustomerId = created.customer.id;
        showToast(successMsg || 'Customer added');
      }
      if (closeFormModal) closeModal('customerModal');
      if (clearSearch) {
        state.search = '';
        if (el('customerSearch')) el('customerSearch').value = '';
      }
      await refreshAll();
      return true;
    } catch (err) {
      if (isNetworkFailure(err)) {
        state.offlineMode = true;
        if (closeFormModal) closeModal('customerModal');
        if (clearSearch) {
          state.search = '';
          if (el('customerSearch')) el('customerSearch').value = '';
        }
        if (editId) {
          await enqueueOfflineAction('update_customer', { customerId: editId, ...payload }, `Update ${payload.name}`);
        } else {
          const tempId = `tmp-${Date.now()}`;
          state.selectedCustomerId = tempId;
          await enqueueOfflineAction('create_customer', { tempId, ...payload }, `Add ${payload.name}`);
        }
        return true;
      }
      showToast(err.message);
      return false;
    }
  }

  function renderPhoneDirectoryInSearch(container, hadLedgerMatches) {
    const dir = queryPhoneContactsDirectory(state.search);
    if (!dir.supported) return;
    if (dir.permissionGranted && !dir.contacts.length) return;

    if (!hadLedgerMatches && container.firstElementChild) {
      container.innerHTML = '';
    }

    const section = document.createElement('div');
    section.className = 'phone-dir-section';

    const hdr = document.createElement('div');
    hdr.className = 'phone-dir-header';
    hdr.textContent = '📱 From Your Phone Directory';
    section.appendChild(hdr);

    if (!dir.permissionGranted) {
      const permCard = document.createElement('div');
      permCard.className = 'phone-perm-card';
      const msg = document.createElement('div');
      msg.className = 'phone-dir-meta';
      msg.textContent = `Not found in JK. Allow contacts permission to check "${state.search.trim()}" in your phone directory?`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-primary btn-sm';
      btn.textContent = '📱 Search Phone Contacts';
      btn.addEventListener('click', () => {
        if (window.AndroidApp && typeof window.AndroidApp.requestContactsPermission === 'function') {
          window.AndroidApp.requestContactsPermission();
        }
      });
      permCard.appendChild(msg);
      permCard.appendChild(btn);
      section.appendChild(permCard);
      container.appendChild(section);
      return;
    }

    for (const c of dir.contacts) {
      const card = document.createElement('div');
      card.className = 'phone-dir-card';

      const top = document.createElement('div');
      top.className = 'phone-dir-top';
      const nameEl = document.createElement('span');
      nameEl.className = 'phone-dir-name';
      nameEl.textContent = c.name;
      const badge = document.createElement('span');
      badge.className = 'phone-dir-badge';
      badge.textContent = 'In Phone Directory';
      top.appendChild(nameEl);
      top.appendChild(badge);

      const meta = document.createElement('div');
      meta.className = 'phone-dir-meta';
      meta.textContent = formatPhoneContactMeta(c);

      const actions = document.createElement('div');
      actions.className = 'phone-dir-actions';

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'btn btn-primary btn-sm';
      saveBtn.textContent = '+ Save to JK';
      saveBtn.addEventListener('click', () => {
        saveCustomerRecord(
          { name: c.name, phone: c.phone || '', address: c.address || '' },
          '',
          { clearSearch: true, successMsg: `Saved ${c.name} from phone directory` }
        );
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn btn-secondary btn-sm';
      editBtn.textContent = 'Review';
      editBtn.addEventListener('click', () => openCustomerModal(null, c));

      actions.appendChild(saveBtn);
      actions.appendChild(editBtn);
      card.appendChild(top);
      card.appendChild(meta);
      card.appendChild(actions);
      section.appendChild(card);
    }

    container.appendChild(section);
  }

  function renderCustomersList() {
    const container = el('customersList');
    container.innerHTML = '';

    if (!state.customers.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = '<p class="muted">No matching customers found.</p>';
      container.appendChild(empty);
      renderPhoneDirectoryInSearch(container, false);
      return;
    }

    for (const c of state.customers) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `customer-item${String(c.id) === String(state.selectedCustomerId) ? ' active' : ''}`;

      const left = document.createElement('div');
      const nameEl = document.createElement('div');
      nameEl.className = 'customer-item-name';
      nameEl.textContent = c.pendingSync ? `${c.name} ⏳` : c.name;

      const subEl = document.createElement('div');
      subEl.className = 'customer-item-sub';
      const parts = [];
      if (c.phone) parts.push(c.phone);
      parts.push(c.lastTransactionAt ? formatDateTime(c.lastTransactionAt) : 'No entries');
      subEl.textContent = parts.join(' · ');

      left.appendChild(nameEl);
      left.appendChild(subEl);

      const right = document.createElement('div');
      right.className = 'customer-item-balance';
      const balNum = document.createElement('div');
      balNum.className = `balance-num ${c.balancePaise > 0 ? 'due' : c.balancePaise < 0 ? 'advance' : 'settled'}`;
      balNum.textContent = formatMoney(c.balancePaise);

      const balTag = document.createElement('div');
      balTag.className = 'balance-tag';
      balTag.textContent = c.balancePaise > 0 ? 'You will get' : c.balancePaise < 0 ? 'Advance' : 'Settled';

      right.appendChild(balNum);
      right.appendChild(balTag);

      btn.appendChild(left);
      btn.appendChild(right);
      btn.addEventListener('click', () => selectCustomer(c.id));
      container.appendChild(btn);
    }

    renderPhoneDirectoryInSearch(container, true);
  }

  async function selectCustomer(id) {
    state.selectedCustomerId = id;
    el('customersPane').classList.add('hidden-mobile');
    el('detailPane').classList.remove('empty-mobile');

    const cached = state.customerDetails[String(id)];
    if (cached) {
      state.selectedCustomer = cached;
      renderCustomersList();
      renderCustomerDetail();
    }

    if (navigator.onLine && !state.offlineMode && !String(id).startsWith('tmp-')) {
      try {
        const data = await api(`/api/customers/${id}`);
        if (state.baseSnapshot) {
          state.baseSnapshot.customerDetails = state.baseSnapshot.customerDetails || {};
          state.baseSnapshot.customerDetails[String(id)] = data.customer;
        }
        renderFromStateSnapshot();
      } catch (err) {
        if (!isNetworkFailure(err)) showToast(err.message);
      }
    } else {
      renderFromStateSnapshot();
    }
  }

  function renderCustomerDetail() {
    const c = state.selectedCustomer;
    if (!c) {
      el('detailEmpty').classList.remove('hidden');
      el('detailContent').classList.add('hidden');
      return;
    }

    el('detailEmpty').classList.add('hidden');
    el('detailContent').classList.remove('hidden');

    el('printShopHeader').textContent = `${state.settings.shopName} · Statement generated ${new Date().toLocaleDateString()}`;
    el('detailCustomerName').textContent = c.name;

    const phoneChip = el('detailCustomerPhone');
    if (c.phone) {
      phoneChip.textContent = `📞 ${c.phone}`;
      phoneChip.classList.remove('hidden');
    } else {
      phoneChip.classList.add('hidden');
    }

    const addrChip = el('detailCustomerAddress');
    if (c.address) {
      addrChip.textContent = `📍 ${c.address}`;
      addrChip.classList.remove('hidden');
    } else {
      addrChip.classList.add('hidden');
    }

    const waBtn = el('btnWhatsAppRemind');
    const callBtn = el('btnCallCustomer');
    const digits = String(c.phone || '').replace(/\D/g, '');
    if (digits) {
      callBtn.href = `tel:${c.phone}`;
      callBtn.classList.remove('hidden');

      const waDigits = digits.length === 10 ? `91${digits}` : digits;
      const msg =
        c.balancePaise > 0
          ? `Hello ${c.name}, gentle reminder from ${state.settings.shopName}. Your pending ledger balance is ${formatMoney(c.balancePaise)}. Thank you!`
          : `Hello ${c.name}, message from ${state.settings.shopName}. Your account is currently settled.`;
      waBtn.href = `https://wa.me/${waDigits}?text=${encodeURIComponent(msg)}`;
      waBtn.classList.remove('hidden');
    } else {
      callBtn.classList.add('hidden');
      waBtn.classList.add('hidden');
    }

    const box = el('detailBalanceBox');
    box.classList.remove('is-due', 'is-advance');
    if (c.balancePaise > 0) {
      box.classList.add('is-due');
      el('detailBalanceLabel').textContent = 'You Will Get (Due)';
    } else if (c.balancePaise < 0) {
      box.classList.add('is-advance');
      el('detailBalanceLabel').textContent = 'Advance Balance';
    } else {
      el('detailBalanceLabel').textContent = 'Settled';
    }

    el('detailBalanceAmount').textContent = formatMoney(c.balancePaise);
    el('detailTotalsSub').textContent = `Gave ${formatMoney(c.totalCreditPaise)} · Got ${formatMoney(c.totalPaymentPaise)}`;
    const txs = c.transactions || [];
    el('detailTxCount').textContent = `${txs.length} entr${txs.length === 1 ? 'y' : 'ies'}`;

    const list = el('detailTransactions');
    list.innerHTML = '';

    if (!txs.length) {
      list.innerHTML = '<div class="empty-state"><p class="muted">No entries yet. Tap "You Gave" or "You Got" above to record an entry.</p></div>';
      return;
    }

    for (const tx of txs) {
      list.appendChild(buildTransactionRow(tx, true));
    }
  }

  function buildTransactionRow(tx, showRunningBalance) {
    const row = document.createElement('div');
    row.className = 'tx-row';

    const left = document.createElement('div');
    left.className = 'tx-left';

    const titleLine = document.createElement('div');
    titleLine.className = 'tx-title-line';

    const badge = document.createElement('span');
    badge.className = `tx-badge ${tx.type}`;
    badge.textContent = tx.type === 'credit' ? 'You Gave' : 'You Got';
    titleLine.appendChild(badge);

    if (tx.pendingSync) {
      const pend = document.createElement('span');
      pend.className = 'tx-pending-pill';
      pend.textContent = '⏳ Pending Sync';
      titleLine.appendChild(pend);
    } else if (tx.source && tx.source !== 'manual') {
      const src = document.createElement('span');
      src.className = 'source-pill';
      src.textContent =
        tx.source === 'webhook'
          ? 'POS Auto'
          : tx.source === 'csv_import'
            ? 'CSV'
            : tx.source === 'quotation_import'
              ? 'JK Quotation'
              : tx.source === 'offline_sync'
                ? 'Phone Synced'
                : tx.source;
      titleLine.appendChild(src);
    }

    const noteEl = document.createElement('span');
    noteEl.className = 'tx-note';
    noteEl.textContent = tx.customerName
      ? `${tx.customerName}${tx.note ? ` — ${tx.note}` : ''}`
      : tx.note || (tx.type === 'credit' ? 'Goods on credit' : 'Payment received');
    titleLine.appendChild(noteEl);

    const dateEl = document.createElement('div');
    dateEl.className = 'tx-date';
    dateEl.textContent = formatDateTime(tx.occurredAt);

    left.appendChild(titleLine);
    left.appendChild(dateEl);

    const right = document.createElement('div');
    right.className = 'tx-right';

    const amtEl = document.createElement('div');
    amtEl.className = `tx-amount ${tx.type}`;
    amtEl.textContent = `${tx.type === 'credit' ? '-' : '+'} ${formatMoney(tx.amountPaise)}`;
    right.appendChild(amtEl);

    if (showRunningBalance && tx.runningBalancePaise !== undefined) {
      const runEl = document.createElement('div');
      runEl.className = 'tx-running';
      runEl.textContent = `Bal: ${formatSignedMoney(tx.runningBalancePaise)}`;
      right.appendChild(runEl);
    }

    row.appendChild(left);
    row.appendChild(right);

    row.addEventListener('click', () => {
      if (showRunningBalance) {
        openTxModalForEdit(tx);
      } else if (tx.customerId) {
        switchTab('khata');
        selectCustomer(tx.customerId);
      }
    });

    return row;
  }

  function renderActivityAndDaily() {
    const sum = state.summary;
    if (!sum) return;

    const tbody = el('dailySummaryBody');
    tbody.innerHTML = '';
    if (!sum.dailySummary.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="muted">No transactions recorded yet.</td></tr>';
    } else {
      for (const day of sum.dailySummary) {
        const net = day.paymentPaise - day.creditPaise;
        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td>${day.date}</td>
          <td>${day.count}</td>
          <td class="num" style="color: var(--gave); font-weight: 600;">${formatMoney(day.creditPaise)}</td>
          <td class="num" style="color: var(--got); font-weight: 600;">${formatMoney(day.paymentPaise)}</td>
          <td class="num" style="font-weight: 700;">${formatSignedMoney(net)}</td>
        `;
        tbody.appendChild(tr);
      }
    }

    const actList = el('globalActivityList');
    actList.innerHTML = '';
    if (!sum.recentTransactions.length) {
      actList.innerHTML = '<p class="muted">Recent shop entries will appear here automatically.</p>';
    } else {
      for (const tx of sum.recentTransactions) {
        actList.appendChild(buildTransactionRow(tx, false));
      }
    }
  }

  function renderWebhookInfo() {
    const origin = getApiBase() || window.location.origin;
    const token = state.settings.webhookToken || '<your-token>';
    el('webhookUrlCode').textContent = `POST ${origin}/api/webhooks/transaction`;
    el('webhookHeaderCode').textContent = `X-Webhook-Token: ${token}`;
    el('webhookPayloadPre').textContent = JSON.stringify(
      {
        customer_name: 'Ramesh Sharma',
        phone: '9876543210',
        type: 'credit',
        amount: 275,
        note: 'POS Bill #1042',
        external_id: 'POS-1042',
      },
      null,
      2
    );
  }

  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    el('tabKhata').classList.toggle('hidden', tab !== 'khata');
    el('tabActivity').classList.toggle('hidden', tab !== 'activity');
    if (el('tabQuotations')) {
      el('tabQuotations').classList.toggle('hidden', tab !== 'quotations');
    }
    if (tab === 'quotations') {
      if (el('qtnSourceUrlInput') && !el('qtnSourceUrlInput').value) {
        el('qtnSourceUrlInput').value = getJkQuotationSourceUrl();
      }
      if (!state.jkQuotations.length) {
        state.jkQuotations = loadCachedJkQuotations();
        if (state.jkQuotations.length) renderJkQuotationsView();
      }
      loadJkQuotations({ silent: Boolean(state.jkQuotations.length) });
    }
  }

  function formatDisplayDate(iso) {
    const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[3]}-${m[2]}-${m[1]}`;
    return iso || 'Unknown Date';
  }

  function getFilteredJkQuotations() {
    const dateFilter = String(state.jkQuotationDateFilter || '').trim();
    return (state.jkQuotations || []).filter((q) => {
      if (!dateFilter) return true;
      return q.quoteDate === dateFilter;
    });
  }

  function updateJkQuotationSelectionUi() {
    const selectedQuotes = (state.jkQuotations || []).filter((q) =>
      state.jkQuotationSelected.has(String(q.quoteNo))
    );
    const totalPaise = selectedQuotes.reduce((acc, q) => acc + Number(q.grandTotalPaise || 0), 0);
    const summaryEl = el('qtnSelectionSummary');
    if (summaryEl) {
      summaryEl.textContent = `${selectedQuotes.length} selected · ${formatMoney(totalPaise)}`;
    }
    const disabled = selectedQuotes.length === 0;
    if (el('btnImportQtnCredit')) el('btnImportQtnCredit').disabled = disabled;
    if (el('btnImportQtnDebit')) el('btnImportQtnDebit').disabled = disabled;
  }

  function renderJkQuotationsView() {
    const container = el('jkQuotationsContainer');
    if (!container) return;
    const filtered = getFilteredJkQuotations();
    container.innerHTML = '';

    if (!filtered.length) {
      if (state.jkQuotationLoading) {
        const loadingCard = document.createElement('div');
        loadingCard.className = 'phone-perm-card';
        loadingCard.innerHTML =
          '<strong>⏳ Connecting to JK Quotation App...</strong><span class="phone-dir-meta">Waking cloud server if asleep (may take up to 30 seconds on first open).</span>';
        container.appendChild(loadingCard);
      } else if (state.jkQuotationError) {
        const errCard = document.createElement('div');
        errCard.className = 'phone-perm-card';
        const strong = document.createElement('strong');
        strong.textContent = '⚠️ Could not load quotations';
        const msg = document.createElement('span');
        msg.className = 'phone-dir-meta';
        msg.textContent = state.jkQuotationError;
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'btn btn-primary btn-sm';
        retryBtn.textContent = '↻ Try Again';
        retryBtn.addEventListener('click', () => loadJkQuotations({ silent: false }));
        errCard.appendChild(strong);
        errCard.appendChild(msg);
        errCard.appendChild(retryBtn);
        container.appendChild(errCard);
      } else {
        const p = document.createElement('p');
        p.className = 'muted';
        p.textContent = state.jkQuotationDateFilter
          ? `No quotations found for ${formatDisplayDate(state.jkQuotationDateFilter)}.`
          : 'No quotations found yet. Click "Fetch Quotations" above.';
        container.appendChild(p);
      }
      updateJkQuotationSelectionUi();
      return;
    }

    const groups = new Map();
    for (const q of filtered) {
      const key = q.quoteDate || 'Unknown';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(q);
    }

    const todayIso = localTodayKey();
    for (const [dateKey, list] of groups.entries()) {
      const groupEl = document.createElement('div');
      groupEl.className = 'qtn-day-group';

      const dayTotalPaise = list.reduce((acc, q) => acc + Number(q.grandTotalPaise || 0), 0);
      const selectableInDay = list.filter((q) => q.amount > 0 && !q.imported);
      const allDaySelected =
        selectableInDay.length > 0 &&
        selectableInDay.every((q) => state.jkQuotationSelected.has(String(q.quoteNo)));

      const hdr = document.createElement('div');
      hdr.className = 'qtn-day-header';

      const titleWrap = document.createElement('label');
      titleWrap.className = 'qtn-day-title';
      const dayCb = document.createElement('input');
      dayCb.type = 'checkbox';
      dayCb.className = 'qtn-checkbox';
      dayCb.checked = allDaySelected;
      dayCb.disabled = selectableInDay.length === 0;
      dayCb.title = 'Select all pending quotations for this day';
      dayCb.addEventListener('change', () => {
        for (const q of selectableInDay) {
          const key = String(q.quoteNo);
          if (dayCb.checked) state.jkQuotationSelected.add(key);
          else state.jkQuotationSelected.delete(key);
        }
        renderJkQuotationsView();
      });

      const dateLabel = document.createElement('span');
      const pretty = formatDisplayDate(dateKey);
      dateLabel.textContent = dateKey === todayIso ? `Today (${pretty})` : pretty;
      titleWrap.appendChild(dayCb);
      titleWrap.appendChild(dateLabel);

      const meta = document.createElement('span');
      meta.className = 'qtn-day-meta';
      meta.textContent = `${list.length} quotation${list.length === 1 ? '' : 's'} · Total ${formatMoney(dayTotalPaise)}`;

      hdr.appendChild(titleWrap);
      hdr.appendChild(meta);
      groupEl.appendChild(hdr);

      const listEl = document.createElement('div');
      listEl.className = 'qtn-day-list';

      for (const q of list) {
        const key = String(q.quoteNo);
        const isSelected = state.jkQuotationSelected.has(key);
        const row = document.createElement('label');
        row.className = `qtn-row${isSelected ? ' is-selected' : ''}${q.imported ? ' is-imported' : ''}`;

        const left = document.createElement('div');
        left.className = 'qtn-row-left';

        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'qtn-checkbox';
        cb.checked = isSelected;
        cb.disabled = q.amount <= 0;
        cb.addEventListener('change', () => {
          if (cb.checked) state.jkQuotationSelected.add(key);
          else state.jkQuotationSelected.delete(key);
          row.classList.toggle('is-selected', cb.checked);
          updateJkQuotationSelectionUi();
        });

        const body = document.createElement('div');
        body.className = 'qtn-row-body';

        const top = document.createElement('div');
        top.className = 'qtn-row-top';

        const noPill = document.createElement('span');
        noPill.className = 'qtn-no-pill';
        noPill.textContent = `#${q.quoteNo}`;

        const nameEl = document.createElement('span');
        nameEl.className = 'qtn-cust-name';
        nameEl.textContent = q.customerName || 'Walk-in Customer';

        top.appendChild(noPill);
        top.appendChild(nameEl);

        if (q.imported) {
          const impBadge = document.createElement('span');
          impBadge.className = 'qtn-badge-imported';
          impBadge.textContent = '✓ In Ledger';
          top.appendChild(impBadge);
        } else if (!q.customerSavedInLedger) {
          const newBadge = document.createElement('span');
          newBadge.className = 'qtn-badge-new';
          newBadge.textContent = 'New Customer (Auto-Saves)';
          top.appendChild(newBadge);
        } else {
          const savedBadge = document.createElement('span');
          savedBadge.className = 'qtn-badge-saved';
          savedBadge.textContent = 'Saved Customer';
          top.appendChild(savedBadge);
        }

        const sub1 = document.createElement('div');
        sub1.className = 'qtn-row-sub';
        const custParts = [];
        if (q.customerPhone) custParts.push(`📞 ${q.customerPhone}`);
        if (q.customerAddress) custParts.push(`📍 ${q.customerAddress}`);
        sub1.textContent = custParts.join(' · ') || 'No phone / address in quotation';

        const sub2 = document.createElement('div');
        sub2.className = 'qtn-row-sub';
        sub2.textContent = q.summaryNote || `Quotation #${q.quoteNo}`;

        body.appendChild(top);
        body.appendChild(sub1);
        body.appendChild(sub2);
        left.appendChild(cb);
        left.appendChild(body);

        const amtEl = document.createElement('div');
        amtEl.className = 'qtn-row-amount';
        amtEl.textContent = formatMoney(q.grandTotalPaise);

        row.appendChild(left);
        row.appendChild(amtEl);
        listEl.appendChild(row);
      }

      groupEl.appendChild(listEl);
      container.appendChild(groupEl);
    }

    updateJkQuotationSelectionUi();
  }

  function parseQuoteDateIsoLocal(rawDate, fallbackIso) {
    const raw = String(rawDate || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
    const ddmmyyyy = raw.match(/^(\d{2})-(\d{2})-(\d{4})$/);
    if (ddmmyyyy) return `${ddmmyyyy[3]}-${ddmmyyyy[2]}-${ddmmyyyy[1]}`;
    const fb = String(fallbackIso || '').trim().slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(fb)) return fb;
    return localTodayKey();
  }

  function buildDirectEnrichedQuotations(snap) {
    const existingCustomers =
      (state.baseSnapshot && Array.isArray(state.baseSnapshot.customers) && state.baseSnapshot.customers) ||
      state.customers ||
      [];
    const qCustomers = Array.isArray(snap.customers) ? snap.customers : [];
    const importedIds = new Set();
    const details = (state.baseSnapshot && state.baseSnapshot.customerDetails) || {};
    for (const d of Object.values(details)) {
      for (const t of (d && d.transactions) || []) {
        if (t && t.externalId) importedIds.add(String(t.externalId));
      }
    }

    const out = [];
    for (const q of Array.isArray(snap.quotations) ? snap.quotations : []) {
      if (!q || !q.quoteNo) continue;
      const quoteNo = String(q.quoteNo).trim();
      const lines = String(q.customerDetails || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const initName = lines[0] || '';
      const initAddr = lines.slice(1).join(', ');
      const initPhone = String(q.customerPhone || '').trim();
      const qPhoneKey = normalizePhoneDigits(initPhone);
      const matchedSrc = qCustomers.find((c) => {
        if (!c) return false;
        const cp = normalizePhoneDigits(c.phone);
        if (qPhoneKey && cp && qPhoneKey === cp) return true;
        return initName && String(c.name || '').trim().toLowerCase() === initName.toLowerCase();
      });
      const customerName = initName || (matchedSrc ? String(matchedSrc.name || '').trim() : '') || 'Walk-in Customer';
      const customerPhone = initPhone || (matchedSrc ? String(matchedSrc.phone || '').trim() : '');
      const customerAddress =
        initAddr || (matchedSrc ? String(matchedSrc.address || '').replace(/\r?\n/g, ', ').trim() : '');
      const cPhoneKey = normalizePhoneDigits(customerPhone);
      const savedLedger = existingCustomers.some((c) => {
        const cp = normalizePhoneDigits(c && c.phone);
        if (cPhoneKey && cp && cPhoneKey === cp) return true;
        return String((c && c.name) || '').trim().toLowerCase() === customerName.toLowerCase();
      });
      const items = Array.isArray(q.items)
        ? q.items.filter((it) => it && (String(it.name || '').trim() || Number(it.qty || 0) > 0 || Number(it.price || 0) > 0))
        : [];
      const names = items.map((it) => String(it.name || '').trim()).filter(Boolean);
      const preview = names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3} more` : '');
      const countPart = items.length ? `${items.length} item${items.length === 1 ? '' : 's'}` : '';
      const detailPart = [countPart, preview].filter(Boolean).join(': ');
      const extraNote = String(q.note || '').trim();
      const summaryNote = [`Quotation #${quoteNo}`, detailPart ? `(${detailPart})` : '', extraNote ? `— ${extraNote}` : '']
        .filter(Boolean)
        .join(' ');
      const grandTotalPaise = Math.max(0, Math.round(Number(q.grandTotalPaise || 0)));
      const externalId = `jk-qtn-${quoteNo}`;
      out.push({
        quoteNo,
        externalId,
        quoteDate: parseQuoteDateIsoLocal(q.quoteDate, q.updatedAt || q.createdAt),
        customerName,
        customerPhone,
        customerAddress,
        grandTotalPaise,
        amount: grandTotalPaise / 100,
        totalQty: Number(q.totalQty || 0),
        itemCount: items.length,
        summaryNote,
        imported: importedIds.has(externalId),
        customerSavedInLedger: savedLedger,
        updatedAt: q.updatedAt || q.createdAt || '',
      });
    }
    out.sort((a, b) => {
      const d = String(b.quoteDate).localeCompare(String(a.quoteDate));
      if (d !== 0) return d;
      const na = Number(a.quoteNo);
      const nb = Number(b.quoteNo);
      if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return nb - na;
      return String(b.quoteNo).localeCompare(String(a.quoteNo));
    });
    return out;
  }

  async function fetchDirectFromQuotationApp(sourceUrl) {
    let lastErr = null;
    for (let i = 0; i < 2; i += 1) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 32000);
      try {
        const res = await fetch(`${sourceUrl}/api/sync`, {
          headers: { Accept: 'application/json', 'Cache-Control': 'no-store' },
          signal: ctrl.signal,
        });
        clearTimeout(t);
        if (!res.ok) {
          lastErr = new Error(`JK Quotation app returned HTTP ${res.status}`);
          if (res.status >= 500 && i === 0) {
            await new Promise((r) => setTimeout(r, 2500));
            continue;
          }
          throw lastErr;
        }
        const snap = await res.json();
        return buildDirectEnrichedQuotations(snap);
      } catch (err) {
        clearTimeout(t);
        lastErr = err;
        if (i === 0) {
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    }
    throw lastErr || new Error('Could not connect to JK Quotation App');
  }

  async function loadJkQuotations({ silent = false } = {}) {
    const btn = el('btnLoadJkQuotations');
    const urlInput = el('qtnSourceUrlInput');
    const sourceUrl = urlInput && urlInput.value.trim() ? urlInput.value.trim() : getJkQuotationSourceUrl();
    setJkQuotationSourceUrl(sourceUrl);
    if (urlInput) urlInput.value = sourceUrl;

    if (!isDeviceNetworkOnline()) {
      state.jkQuotationError = 'No internet connection on device';
      renderJkQuotationsView();
      if (!silent) showToast('Internet required to load quotations from JK Quotation App');
      return;
    }

    state.jkQuotationLoading = true;
    state.jkQuotationError = '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '⏳ Loading...';
    }
    renderJkQuotationsView();

    try {
      let list = null;
      try {
        const qs = new URLSearchParams({ url: sourceUrl });
        const data = await api(`/api/jk-quotations?${qs.toString()}`, { timeoutMs: 55000 });
        list = Array.isArray(data.quotations) ? data.quotations : [];
      } catch {
        // Fallback directly to JK Quotation App if Ledger server was waking up or returned transient error
        list = await fetchDirectFromQuotationApp(sourceUrl);
      }

      state.jkQuotations = list;
      state.jkQuotationsLoadedOnce = true;
      state.jkQuotationError = '';
      saveCachedJkQuotations(list);

      const validNos = new Set(state.jkQuotations.map((q) => String(q.quoteNo)));
      for (const s of Array.from(state.jkQuotationSelected)) {
        if (!validNos.has(s)) state.jkQuotationSelected.delete(s);
      }

      if (!silent) {
        showToast(`Loaded ${state.jkQuotations.length} quotations from JK Quotation App`);
      }
    } catch (err) {
      state.jkQuotationError = (err && err.message) || 'Could not reach JK Quotation App';
      if (!silent) showToast(state.jkQuotationError);
    } finally {
      state.jkQuotationLoading = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = '🔄 Fetch Quotations';
      }
      renderJkQuotationsView();
    }
  }

  async function importSelectedJkQuotations(entryType) {
    const selectedQuotes = (state.jkQuotations || []).filter((q) =>
      state.jkQuotationSelected.has(String(q.quoteNo)) && q.amount > 0
    );
    if (!selectedQuotes.length) {
      showToast('Select at least one quotation first');
      return;
    }

    const creditBtn = el('btnImportQtnCredit');
    const debitBtn = el('btnImportQtnDebit');
    if (creditBtn) creditBtn.disabled = true;
    if (debitBtn) debitBtn.disabled = true;

    try {
      const res = await api('/api/jk-quotations/import', {
        method: 'POST',
        body: { type: entryType, quotations: selectedQuotes },
        timeoutMs: 25000,
      });

      const label = entryType === 'credit' ? 'Credit (You Gave)' : 'Debit (You Got)';
      const parts = [`Saved ${res.imported} ${label} entr${res.imported === 1 ? 'y' : 'ies'}`];
      if (res.createdCustomers > 0) {
        parts.push(`auto-saved ${res.createdCustomers} new customer${res.createdCustomers === 1 ? '' : 's'}`);
      }
      if (res.skippedDuplicates > 0) {
        parts.push(`skipped ${res.skippedDuplicates} duplicate${res.skippedDuplicates === 1 ? '' : 's'}`);
      }
      const msg = parts.join(' · ');

      const notice = el('qtnImportResult');
      if (notice) {
        notice.textContent = msg;
        notice.classList.remove('hidden');
      }
      showToast(msg);
      state.jkQuotationSelected.clear();
      await refreshAll();
      await loadJkQuotations({ silent: true });
    } catch (err) {
      showToast(err.message || 'Failed to import selected quotations');
      updateJkQuotationSelectionUi();
    }
  }

  function openModal(id) {
    el(id).classList.remove('hidden');
  }

  function closeModal(id) {
    el(id).classList.add('hidden');
  }

  function renderModalPhoneSuggestions() {
    const box = el('customerModalPhoneSuggestions');
    if (!box) return;
    const isEdit = Boolean(el('customerEditId').value);
    const query = el('customerNameInput').value;
    if (isEdit) {
      box.innerHTML = '';
      box.classList.add('hidden');
      return;
    }

    const dir = queryPhoneContactsDirectory(query);
    if (!dir.supported) {
      box.innerHTML = '';
      box.classList.add('hidden');
      return;
    }

    if (!dir.permissionGranted) {
      box.innerHTML = '';
      const row = document.createElement('div');
      row.className = 'phone-suggestion-row';
      const info = document.createElement('div');
      info.className = 'phone-suggestion-info';
      info.innerHTML = '<strong>Search Phone Directory</strong><span>Allow contacts to auto-fill saved phone details</span>';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-primary btn-sm';
      btn.textContent = 'Allow';
      btn.addEventListener('click', () => {
        if (window.AndroidApp && typeof window.AndroidApp.requestContactsPermission === 'function') {
          window.AndroidApp.requestContactsPermission();
        }
      });
      row.appendChild(info);
      row.appendChild(btn);
      box.appendChild(row);
      box.classList.remove('hidden');
      return;
    }

    if (!dir.contacts.length) {
      box.innerHTML = '';
      box.classList.add('hidden');
      return;
    }

    box.innerHTML = '';
    const hdr = document.createElement('div');
    hdr.className = 'phone-dir-header';
    hdr.textContent = '📱 Suggestions from Phone Directory';
    box.appendChild(hdr);

    for (const c of dir.contacts) {
      const row = document.createElement('div');
      row.className = 'phone-suggestion-row';

      const info = document.createElement('div');
      info.className = 'phone-suggestion-info';
      const strong = document.createElement('strong');
      strong.textContent = c.name;
      const span = document.createElement('span');
      span.textContent = formatPhoneContactMeta(c);
      info.appendChild(strong);
      info.appendChild(span);

      const actions = document.createElement('div');
      actions.className = 'phone-dir-actions';

      const fillBtn = document.createElement('button');
      fillBtn.type = 'button';
      fillBtn.className = 'btn btn-secondary btn-sm';
      fillBtn.textContent = 'Fill';
      fillBtn.addEventListener('click', () => {
        el('customerNameInput').value = c.name || '';
        el('customerPhoneInput').value = c.phone || '';
        el('customerAddressInput').value = c.address || '';
        box.classList.add('hidden');
        showToast('Filled details from phone directory');
      });

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'btn btn-primary btn-sm';
      saveBtn.textContent = 'Save';
      saveBtn.addEventListener('click', () => {
        saveCustomerRecord(
          { name: c.name, phone: c.phone || '', address: c.address || '' },
          '',
          { closeFormModal: true, successMsg: `Saved ${c.name} from phone directory` }
        );
      });

      actions.appendChild(fillBtn);
      actions.appendChild(saveBtn);
      row.appendChild(info);
      row.appendChild(actions);
      box.appendChild(row);
    }

    box.classList.remove('hidden');
  }

  function openCustomerModal(customer = null, prefillContact = null) {
    el('customerEditId').value = customer ? String(customer.id) : '';
    el('customerModalTitle').textContent = customer ? 'Edit Customer' : 'Add New Customer';
    el('customerNameInput').value = customer ? customer.name : (prefillContact ? prefillContact.name || '' : '');
    el('customerPhoneInput').value = customer ? customer.phone : (prefillContact ? prefillContact.phone || '' : '');
    el('customerAddressInput').value = customer ? customer.address : (prefillContact ? prefillContact.address || '' : '');
    el('customerOpeningType').value = '';
    el('customerOpeningAmount').value = '';
    el('openingBalanceGroup').classList.toggle('hidden', Boolean(customer));
    el('btnDeleteCustomer').classList.toggle('hidden', !customer);
    renderModalPhoneSuggestions();
    openModal('customerModal');
    setTimeout(() => el('customerNameInput').focus(), 40);
  }

  function setTxType(type) {
    state.txModalType = type;
    document.querySelectorAll('.type-btn').forEach((btn) => {
      btn.classList.remove('active-credit', 'active-payment');
      if (btn.dataset.type === type) {
        btn.classList.add(type === 'credit' ? 'active-credit' : 'active-payment');
      }
    });
    const submitBtn = el('txSubmitBtn');
    submitBtn.className = `btn ${type === 'credit' ? 'btn-gave' : 'btn-got'}`;
  }

  function openTxModalForCreate(type) {
    if (!state.selectedCustomer) return;
    el('txEditId').value = '';
    el('txModalTitle').textContent = `${state.selectedCustomer.name} — New Entry`;
    setTxType(type);
    el('txAmountInput').value = '';
    el('txNoteInput').value = '';
    el('txDateInput').value = toLocalDatetimeInputValue();
    el('btnDeleteTx').classList.add('hidden');
    openModal('txModal');
    setTimeout(() => el('txAmountInput').focus(), 40);
  }

  function openTxModalForEdit(tx) {
    el('txEditId').value = String(tx.id);
    el('txModalTitle').textContent = 'Edit Entry';
    setTxType(tx.type);
    el('txAmountInput').value = (tx.amountPaise / 100).toFixed(2);
    el('txNoteInput').value = tx.note || '';
    el('txDateInput').value = toLocalDatetimeInputValue(tx.occurredAt);
    el('btnDeleteTx').classList.remove('hidden');
    openModal('txModal');
  }

  function openSettingsModal() {
    if (el('settingServerUrl')) el('settingServerUrl').value = getApiBase();
    el('settingNewPin').value = '';
    el('pinStatusHelp').textContent = state.settings.pinEnabled
      ? 'PIN protection is currently ENABLED. Enter a new PIN to change it, or click Disable PIN.'
      : 'No PIN set. Set a 4–8 digit PIN before hosting online so only family/staff can access.';
    el('btnClearPin').classList.toggle('hidden', !state.settings.pinEnabled);
    if (window.AndroidApp) {
      el('apkUpdateSection').classList.remove('hidden');
      const vName = typeof window.AndroidApp.getVersionName === 'function' ? window.AndroidApp.getVersionName() : '2.0.0';
      const vCode = typeof window.AndroidApp.getVersionCode === 'function' ? window.AndroidApp.getVersionCode() : 1;
      el('apkVersionText').textContent = `Installed APK: v${vName} (build ${vCode})`;
    }
    openModal('settingsModal');
  }

  function isDeviceNetworkOnline() {
    if (!navigator.onLine) return false;
    if (window.AndroidApp && typeof window.AndroidApp.isNetworkAvailable === 'function') {
      try {
        return Boolean(window.AndroidApp.isNetworkAvailable());
      } catch {
        return navigator.onLine;
      }
    }
    return true;
  }

  function initAndroidInAppUpdater() {
    const banner = el('appUpdateBanner');
    const titleEl = el('appUpdateTitle');
    const descEl = el('appUpdateDesc');
    const actionBtn = el('btnAppUpdateAction');
    const dismissBtn = el('btnAppUpdateDismiss');
    if (!banner || !titleEl || !descEl || !actionBtn || !dismissBtn) return;

    let latestStatus = null;
    let dismissedKey = '';

    function renderUpdateStatus(raw) {
      let status = raw;
      if (typeof raw === 'string') {
        try {
          status = JSON.parse(raw);
        } catch {
          return;
        }
      }
      if (!status || typeof status !== 'object') return;
      latestStatus = status;

      const hasApkUpdate =
        status.apkUpdate &&
        Number(status.apkUpdate.versionCode || 0) > Number(status.versionCode || 0);
      const hasWebUpdate = Boolean(status.webUpdateReady);
      const isDownloading = Boolean(status.apkDownloading);
      const apkError = String(status.apkError || '').trim();

      const stateKey = isDownloading
        ? 'downloading'
        : apkError
          ? `err:${apkError}`
          : hasApkUpdate
            ? `apk:${status.apkUpdate.versionCode}`
            : hasWebUpdate
              ? `web:${status.pendingWebVersion || ''}`
              : '';

      if (!stateKey || (!isDownloading && !apkError && dismissedKey === stateKey)) {
        banner.classList.add('hidden');
        return;
      }

      banner.classList.remove('hidden');
      banner.classList.toggle('is-web-ready', hasWebUpdate && !hasApkUpdate && !isDownloading && !apkError);
      dismissBtn.classList.toggle('hidden', isDownloading);

      if (isDownloading) {
        const pct = Number.isFinite(Number(status.apkDownloadProgress))
          ? Math.max(0, Math.min(100, Math.round(Number(status.apkDownloadProgress))))
          : 0;
        titleEl.textContent = '⏳ Downloading App Update...';
        descEl.textContent = pct > 0 ? `${pct}% complete — installer will open automatically` : 'Connecting to server...';
        actionBtn.textContent = `${pct}%`;
        actionBtn.disabled = true;
      } else if (apkError) {
        titleEl.textContent = '⚠️ App Update Failed';
        descEl.textContent = apkError;
        actionBtn.textContent = '↻ Retry Update';
        actionBtn.disabled = false;
      } else if (hasApkUpdate) {
        const notes = String(status.apkUpdate.releaseNotes || '').trim();
        titleEl.textContent = `📲 New App Update v${status.apkUpdate.versionName || ''} Available`;
        descEl.textContent = notes || 'Tap Update Now to download and install the latest app version.';
        actionBtn.textContent = '⬇ Update Now';
        actionBtn.disabled = false;
      } else if (hasWebUpdate) {
        titleEl.textContent = '✨ New Features Ready';
        descEl.textContent = 'Latest app screen update downloaded automatically. Tap Reload Now to apply.';
        actionBtn.textContent = '🔄 Reload Now';
        actionBtn.disabled = false;
      }
    }

    window.__onAndroidUpdateStatus = renderUpdateStatus;

    actionBtn.addEventListener('click', () => {
      if (!latestStatus || !window.AndroidApp) return;
      const hasApkUpdate =
        latestStatus.apkUpdate &&
        Number(latestStatus.apkUpdate.versionCode || 0) > Number(latestStatus.versionCode || 0);
      if (hasApkUpdate || latestStatus.apkError) {
        const url =
          (latestStatus.apkUpdate && (latestStatus.apkUpdate.apkUrl || latestStatus.apkUpdate.downloadUrl)) ||
          '/download/Kashish-Night-Wear.apk';
        if (typeof window.AndroidApp.startApkUpdate === 'function') {
          window.AndroidApp.startApkUpdate(url);
        } else if (typeof window.AndroidApp.downloadAndInstallApk === 'function') {
          state.pendingApkUrl = url;
          window.AndroidApp.downloadAndInstallApk(url);
        }
      } else if (latestStatus.webUpdateReady && typeof window.AndroidApp.reloadLatestApp === 'function') {
        window.AndroidApp.reloadLatestApp();
      }
    });

    dismissBtn.addEventListener('click', () => {
      if (latestStatus) {
        const hasApkUpdate =
          latestStatus.apkUpdate &&
          Number(latestStatus.apkUpdate.versionCode || 0) > Number(latestStatus.versionCode || 0);
        dismissedKey = hasApkUpdate
          ? `apk:${latestStatus.apkUpdate.versionCode}`
          : latestStatus.webUpdateReady
            ? `web:${latestStatus.pendingWebVersion || ''}`
            : '';
      }
      banner.classList.add('hidden');
    });

    if (window.AndroidApp && typeof window.AndroidApp.getAppVersionInfo === 'function') {
      try {
        renderUpdateStatus(window.AndroidApp.getAppVersionInfo());
      } catch {
        // ignore
      }
      if (typeof window.AndroidApp.checkForUpdates === 'function') {
        window.AndroidApp.checkForUpdates();
      }
    }
  }

  async function checkForApkUpdate(manual = false) {
    if (!window.AndroidApp || !isDeviceNetworkOnline()) {
      if (manual) showToast('No internet connection on device');
      return;
    }
    if (typeof window.AndroidApp.checkForUpdates === 'function') {
      window.AndroidApp.checkForUpdates();
    }
    try {
      const info = await api('/api/app-version', { timeoutMs: 8000 });
      const currentCode = Number(window.AndroidApp.getVersionCode ? window.AndroidApp.getVersionCode() : 0);
      const hasBridgeStatus = typeof window.AndroidApp.getAppVersionInfo === 'function';
      if (info && Number(info.versionCode) > currentCode && (info.apkUrl || info.downloadUrl)) {
        state.pendingApkUrl = info.downloadUrl || info.apkUrl;
        if (!hasBridgeStatus && typeof window.__onAndroidUpdateStatus === 'function') {
          window.__onAndroidUpdateStatus({
            versionCode: currentCode,
            versionName: window.AndroidApp.getVersionName ? window.AndroidApp.getVersionName() : '',
            apkUpdate: {
              versionCode: info.versionCode,
              versionName: info.versionName,
              apkUrl: info.downloadUrl || info.apkUrl,
              releaseNotes: info.releaseNotes || '',
            },
          });
        }
        if (manual) showToast(`Update v${info.versionName} ready — tap Update Now`);
      } else {
        if (manual) showToast('You already have the latest app version');
      }
    } catch {
      if (manual) showToast('Could not check for updates right now');
    }
  }

  function bindEvents() {
    // Online / Offline & visibility auto-sync hooks
    window.addEventListener('online', () => {
      state.isOnline = true;
      state.offlineMode = false;
      updateSyncUi();
      connectLiveUpdates();
      flushOfflineQueue();
    });

    window.addEventListener('offline', () => {
      state.isOnline = false;
      state.offlineMode = true;
      updateSyncUi();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && navigator.onLine && state.unlocked) {
        if (state.pendingQueue.length > 0) flushOfflineQueue();
        else refreshAll({ skipQueueFlush: true });
      }
    });

    setInterval(() => {
      if (navigator.onLine && state.unlocked && state.pendingQueue.length > 0 && !state.isSyncing) {
        flushOfflineQueue();
      }
    }, 12000);

    el('btnSyncNow').addEventListener('click', () => {
      flushOfflineQueue();
    });

    // PIN Unlock (online + offline verifier)
    el('pinUnlockForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pin = el('pinUnlockInput').value;
      try {
        const unlockRes = await api('/api/auth/unlock', { method: 'POST', body: { pin } });
        if (unlockRes && unlockRes.token) {
          setSessionToken(unlockRes.token);
        }
        const pinHash = await Offline.hashPinLocal(pin);
        await Offline.saveAuthCache({ pinEnabled: true, pinHash });
        state.unlocked = true;
        showPinScreen(false);
        connectLiveUpdates();
        await refreshAll();
      } catch (err) {
        if (isNetworkFailure(err)) {
          const authCache = await Offline.getAuthCache();
          const pinHash = await Offline.hashPinLocal(pin);
          if (authCache && authCache.pinHash === pinHash) {
            state.unlocked = true;
            state.offlineMode = true;
            showPinScreen(false);
            await refreshAll();
            return;
          }
          const errBox = el('pinUnlockError');
          errBox.textContent = 'Offline unlock failed — please connect once or enter the PIN last used on this phone.';
          errBox.classList.remove('hidden');
          return;
        }
        const errBox = el('pinUnlockError');
        errBox.textContent = err.message;
        errBox.classList.remove('hidden');
      }
    });

    el('btnLockNow').addEventListener('click', async () => {
      try {
        await api('/api/auth/lock', { method: 'POST' });
      } catch {
        // still lock UI locally
      }
      setSessionToken('');
      state.unlocked = false;
      if (state.eventSource) state.eventSource.close();
      showPinScreen(true);
    });

    // Tabs
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Search, Filter, Sort
    let searchTimer;
    el('customerSearch').addEventListener('input', (e) => {
      state.search = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        if (!navigator.onLine || state.offlineMode) renderFromStateSnapshot();
        else refreshAll({ skipQueueFlush: true });
      }, 140);
    });

    document.querySelectorAll('.filter-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.filter = btn.dataset.filter;
        document.querySelectorAll('.filter-pill').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        if (!navigator.onLine || state.offlineMode) renderFromStateSnapshot();
        else refreshAll({ skipQueueFlush: true });
      });
    });

    el('customerSort').addEventListener('change', (e) => {
      state.sort = e.target.value;
      if (!navigator.onLine || state.offlineMode) renderFromStateSnapshot();
      else refreshAll({ skipQueueFlush: true });
    });

    // Mobile back
    el('btnMobileBack').addEventListener('click', () => {
      el('customersPane').classList.remove('hidden-mobile');
      el('detailPane').classList.add('empty-mobile');
    });

    // Customer modals & actions
    el('btnNewCustomer').addEventListener('click', () => openCustomerModal());
    el('btnEmptyAddCustomer').addEventListener('click', () => openCustomerModal());
    el('btnEditCustomer').addEventListener('click', () => {
      if (state.selectedCustomer) openCustomerModal(state.selectedCustomer);
    });

    el('customerNameInput').addEventListener('input', () => {
      renderModalPhoneSuggestions();
    });

    window.__onAndroidContactsPermission = (granted) => {
      if (granted) {
        showToast('Phone directory access enabled');
      } else {
        showToast('Contacts permission declined');
      }
      renderCustomersList();
      renderModalPhoneSuggestions();
    };

    el('customerForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const editId = el('customerEditId').value;
      const payload = {
        name: el('customerNameInput').value,
        phone: el('customerPhoneInput').value,
        address: el('customerAddressInput').value,
      };

      if (!editId) {
        const openType = el('customerOpeningType').value;
        const openAmount = el('customerOpeningAmount').value;
        if (openType && Number(openAmount) > 0) {
          payload.initialType = openType;
          payload.initialAmount = Number(openAmount);
          payload.initialNote = 'Opening balance';
        }
      }

      await saveCustomerRecord(payload, editId, { closeFormModal: true });
    });

    el('btnDeleteCustomer').addEventListener('click', async () => {
      const editId = el('customerEditId').value;
      if (!editId) return;
      if (!window.confirm('Delete this customer and all their ledger entries?')) return;

      const resetView = () => {
        closeModal('customerModal');
        state.selectedCustomerId = null;
        state.selectedCustomer = null;
        if (state.baseSnapshot) {
          if (Array.isArray(state.baseSnapshot.customers)) {
            state.baseSnapshot.customers = state.baseSnapshot.customers.filter(
              (c) => String(c.id) !== String(editId)
            );
          }
          if (state.baseSnapshot.customerDetails) {
            delete state.baseSnapshot.customerDetails[String(editId)];
          }
        }
        el('customersPane').classList.remove('hidden-mobile');
        el('detailPane').classList.add('empty-mobile');
        renderFromStateSnapshot();
      };

      if (!navigator.onLine || state.offlineMode || String(editId).startsWith('tmp-')) {
        resetView();
        await enqueueOfflineAction('delete_customer', { customerId: editId }, 'Delete customer');
        return;
      }

      try {
        await api(`/api/customers/${editId}`, { method: 'DELETE' });
        resetView();
        showToast('Customer deleted');
        await refreshAll();
      } catch (err) {
        if (isNetworkFailure(err)) {
          state.offlineMode = true;
          resetView();
          await enqueueOfflineAction('delete_customer', { customerId: editId }, 'Delete customer');
        } else {
          showToast(err.message);
        }
      }
    });

    // Quick transaction buttons
    el('btnYouGave').addEventListener('click', () => openTxModalForCreate('credit'));
    el('btnYouGot').addEventListener('click', () => openTxModalForCreate('payment'));

    document.querySelectorAll('.type-btn').forEach((btn) => {
      btn.addEventListener('click', () => setTxType(btn.dataset.type));
    });

    el('txForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const editId = el('txEditId').value;
      const dateVal = el('txDateInput').value;
      const occurredAt = dateVal ? new Date(dateVal).toISOString() : new Date().toISOString();
      const payload = {
        customerId: state.selectedCustomerId,
        type: state.txModalType,
        amount: Number(el('txAmountInput').value),
        note: el('txNoteInput').value,
        occurredAt,
      };

      const mustQueueOffline =
        !navigator.onLine ||
        state.offlineMode ||
        String(state.selectedCustomerId).startsWith('tmp-') ||
        String(editId).startsWith('tmp-');

      if (mustQueueOffline) {
        closeModal('txModal');
        if (editId) {
          await enqueueOfflineAction('update_transaction', { txId: editId, ...payload }, 'Edit entry');
        } else {
          const tempTxId = `tmp-tx-${Date.now()}`;
          await enqueueOfflineAction('create_transaction', { tempTxId, ...payload }, 'New entry');
        }
        return;
      }

      try {
        if (editId) {
          await api(`/api/transactions/${editId}`, { method: 'PATCH', body: payload });
          showToast('Entry updated');
        } else {
          await api('/api/transactions', { method: 'POST', body: payload });
          showToast('Entry saved & synced');
        }
        closeModal('txModal');
        await refreshAll();
      } catch (err) {
        if (isNetworkFailure(err)) {
          state.offlineMode = true;
          closeModal('txModal');
          if (editId) {
            await enqueueOfflineAction('update_transaction', { txId: editId, ...payload }, 'Edit entry');
          } else {
            const tempTxId = `tmp-tx-${Date.now()}`;
            await enqueueOfflineAction('create_transaction', { tempTxId, ...payload }, 'New entry');
          }
        } else {
          showToast(err.message);
        }
      }
    });

    el('btnDeleteTx').addEventListener('click', async () => {
      const editId = el('txEditId').value;
      if (!editId) return;
      if (!window.confirm('Delete this transaction entry?')) return;

      if (!navigator.onLine || state.offlineMode || String(editId).startsWith('tmp-')) {
        closeModal('txModal');
        await enqueueOfflineAction('delete_transaction', { txId: editId }, 'Delete entry');
        return;
      }

      try {
        await api(`/api/transactions/${editId}`, { method: 'DELETE' });
        closeModal('txModal');
        showToast('Entry deleted');
        await refreshAll();
      } catch (err) {
        if (isNetworkFailure(err)) {
          state.offlineMode = true;
          closeModal('txModal');
          await enqueueOfflineAction('delete_transaction', { txId: editId }, 'Delete entry');
        } else {
          showToast(err.message);
        }
      }
    });

    // Export & Print
    el('btnExportAll').addEventListener('click', () => {
      const token = getSessionToken();
      const qs = token ? `?session=${encodeURIComponent(token)}` : '';
      window.location.href = apiUrl(`/api/export/csv${qs}`);
    });

    el('btnExportCustomer').addEventListener('click', () => {
      if (!state.selectedCustomerId) return;
      const token = getSessionToken();
      const qs = token
        ? `?customerId=${state.selectedCustomerId}&session=${encodeURIComponent(token)}`
        : `?customerId=${state.selectedCustomerId}`;
      window.location.href = apiUrl(`/api/export/csv${qs}`);
    });

    el('btnPrintStatement').addEventListener('click', () => {
      window.print();
    });

    // Import & Webhook Modal
    if (el('btnOpenImport')) {
      el('btnOpenImport').addEventListener('click', () => {
        el('csvImportResult').classList.add('hidden');
        el('webhookTestResult').classList.add('hidden');
        renderWebhookInfo();
        openModal('importModal');
      });
    }

    el('btnDownloadSampleCsv').addEventListener('click', () => {
      const sample = [
        'customer_name,phone,type,amount,note,date,external_id',
        'Ramesh Sharma,9876543210,credit,450,Cooking oil 2L,2026-12-11,BILL-201',
        'Ramesh Sharma,9876543210,payment,300,UPI GPay,2026-12-11,PAY-202',
        'Suresh Traders,9898989898,credit,1250,Flour sack 25kg,2026-12-11,BILL-203',
      ].join('\r\n');
      const blob = new Blob([sample], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'sample-shop-ledger.csv';
      a.click();
      URL.revokeObjectURL(url);
    });

    el('csvFileInput').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      el('csvPasteArea').value = await file.text();
    });

    el('btnRunCsvImport').addEventListener('click', async () => {
      const csvText = el('csvPasteArea').value.trim();
      if (!csvText) {
        showToast('Please select a CSV file or paste CSV data first');
        return;
      }
      try {
        const res = await api('/api/import/csv', { method: 'POST', body: { csvText } });
        const box = el('csvImportResult');
        box.textContent = `Imported ${res.imported} entries (${res.createdCustomers} new customers, ${res.skippedDuplicates} duplicates skipped).${
          res.errors && res.errors.length ? ` Warnings: ${res.errors.join('; ')}` : ''
        }`;
        box.classList.remove('hidden');
        showToast(`Imported ${res.imported} entries`);
        await refreshAll();
      } catch (err) {
        showToast(err.message);
      }
    });

    el('btnSimulateWebhook').addEventListener('click', async () => {
      try {
        const sampleCustomer = state.customers[0] || { name: 'Walk-in POS Customer', phone: '9800001122' };
        const extId = `POS-${Date.now()}`;
        const res = await api('/api/webhooks/transaction', {
          method: 'POST',
          headers: { 'X-Webhook-Token': state.settings.webhookToken },
          body: {
            customer_name: sampleCustomer.name,
            phone: sampleCustomer.phone || '9800001122',
            type: 'credit',
            amount: 185,
            note: `Auto POS Bill #${String(extId).slice(-4)}`,
            external_id: extId,
          },
        });
        const box = el('webhookTestResult');
        box.textContent = `POS Webhook accepted (${res.status}): added ${formatMoney(res.transaction.amount_paise)} for ${res.customer.name}.`;
        box.classList.remove('hidden');
        showToast('Live POS entry synced!');
      } catch (err) {
        showToast(err.message);
      }
    });

    // Settings Modal
    el('btnOpenSettings').addEventListener('click', openSettingsModal);

    el('settingsForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const serverInput = el('settingServerUrl');
      if (serverInput) {
        const prevBase = getApiBase();
        const nextBase = serverInput.value.trim().replace(/\/+$/, '');
        setApiBase(nextBase);

        if (isEmbeddedApk() && nextBase && nextBase !== prevBase) {
          state.offlineMode = false;
          closeModal('settingsModal');
          connectLiveUpdates();
          await flushOfflineQueue();
          await refreshAll();
          showToast('Server URL saved & connected');
          return;
        }
      }

      const body = {};
      const newPin = el('settingNewPin').value.trim();
      if (newPin) body.pin = newPin;
      try {
        if (Object.keys(body).length > 0) {
          await api('/api/settings', { method: 'PATCH', body });
        }
        if (newPin) {
          const pinHash = await Offline.hashPinLocal(newPin);
          await Offline.saveAuthCache({ pinEnabled: true, pinHash });
        }
        closeModal('settingsModal');
        showToast('Settings saved');
        await refreshAll();
      } catch (err) {
        if (isNetworkFailure(err)) {
          closeModal('settingsModal');
          showToast('Saved locally — will sync settings when connected');
        } else {
          showToast(err.message);
        }
      }
    });

    el('btnClearPin').addEventListener('click', async () => {
      try {
        await api('/api/settings', { method: 'PATCH', body: { clearPin: true } });
        await Offline.saveAuthCache({ pinEnabled: false, pinHash: null });
        showToast('PIN protection disabled');
        openSettingsModal();
        await refreshAll();
      } catch (err) {
        showToast(err.message);
      }
    });

    const handleLoadDemo = async () => {
      try {
        const res = await api('/api/demo/load', { method: 'POST' });
        if (res.loaded) {
          showToast('Sample shop data loaded!');
          await refreshAll();
        } else {
          showToast(res.reason || 'Data already exists');
        }
      } catch (err) {
        showToast(err.message);
      }
    };

    if (el('btnLoadDemo')) el('btnLoadDemo').addEventListener('click', handleLoadDemo);

    if (el('btnLoadJkQuotations')) {
      el('btnLoadJkQuotations').addEventListener('click', () => loadJkQuotations({ silent: false }));
    }
    if (el('qtnDateFilter')) {
      el('qtnDateFilter').addEventListener('change', (e) => {
        state.jkQuotationDateFilter = e.target.value;
        renderJkQuotationsView();
      });
    }
    if (el('btnQtnToday')) {
      el('btnQtnToday').addEventListener('click', () => {
        state.jkQuotationDateFilter = localTodayKey();
        if (el('qtnDateFilter')) el('qtnDateFilter').value = state.jkQuotationDateFilter;
        renderJkQuotationsView();
      });
    }
    if (el('btnQtnAllDays')) {
      el('btnQtnAllDays').addEventListener('click', () => {
        state.jkQuotationDateFilter = '';
        if (el('qtnDateFilter')) el('qtnDateFilter').value = '';
        renderJkQuotationsView();
      });
    }
    if (el('btnQtnSelectAll')) {
      el('btnQtnSelectAll').addEventListener('click', () => {
        for (const q of getFilteredJkQuotations()) {
          if (q.amount > 0 && !q.imported) {
            state.jkQuotationSelected.add(String(q.quoteNo));
          }
        }
        renderJkQuotationsView();
      });
    }
    if (el('btnQtnClearSel')) {
      el('btnQtnClearSel').addEventListener('click', () => {
        state.jkQuotationSelected.clear();
        renderJkQuotationsView();
      });
    }
    if (el('btnImportQtnCredit')) {
      el('btnImportQtnCredit').addEventListener('click', () => importSelectedJkQuotations('credit'));
    }
    if (el('btnImportQtnDebit')) {
      el('btnImportQtnDebit').addEventListener('click', () => importSelectedJkQuotations('debit'));
    }

    const refreshBtn = el('btnRefresh');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', async () => {
        if (!isDeviceNetworkOnline()) {
          state.offlineMode = true;
          updateSyncUi();
          showToast('No internet connection on device');
          return;
        }
        refreshBtn.disabled = true;
        refreshBtn.innerHTML = '<span>⏳ Syncing...</span>';
        try {
          if (window.AndroidApp && typeof window.AndroidApp.checkForUpdates === 'function') {
            window.AndroidApp.checkForUpdates();
          }
          await refreshAll();
          connectLiveUpdates();
          await refreshOfflineBundleInBackground();
          if (!state.offlineMode && !window.AndroidApp && !(state.pendingQueue && state.pendingQueue.length)) {
            window.location.reload();
            return;
          }
          showToast(state.offlineMode ? 'Offline — could not reach server' : 'Refreshed & synced with server');
        } catch {
          showToast('Could not reach server');
        } finally {
          refreshBtn.disabled = false;
          refreshBtn.innerHTML = '<span>🔄 Refresh</span>';
        }
      });
    }

    initAndroidInAppUpdater();

    el('btnCheckApkUpdate').addEventListener('click', () => {
      checkForApkUpdate(true);
    });

    document.querySelectorAll('.modal-close').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });
    document.querySelectorAll('.modal').forEach((modal) => {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) modal.classList.add('hidden');
      });
    });
  }

  async function init() {
    if ('serviceWorker' in navigator && !isEmbeddedApk()) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    bindEvents();
    state.baseSnapshot = await Offline.getSnapshot();
    state.pendingQueue = await Offline.getQueue();

    // Render cached snapshot immediately so the app feels instant even while Render server wakes up
    if (state.baseSnapshot) {
      renderFromStateSnapshot();
    }

    try {
      const auth = await api('/api/auth/status', { timeoutMs: 35000 });
      el('pinShopTitle').textContent = auth.shopName || 'JK';
      checkForApkUpdate(false);
      if (!auth.pinEnabled) {
        await Offline.saveAuthCache({ pinEnabled: false, pinHash: null });
      }
      if (auth.pinEnabled && !auth.unlocked) {
        state.unlocked = false;
        showPinScreen(true);
        return;
      }
      state.unlocked = true;
      showPinScreen(false);
      connectLiveUpdates();
      await refreshAll();
    } catch (err) {
      if (isNetworkFailure(err)) {
        state.offlineMode = true;
        const authCache = await Offline.getAuthCache();
        if (authCache && authCache.pinEnabled) {
          state.unlocked = false;
          showPinScreen(true);
          return;
        }
        state.unlocked = true;
        showPinScreen(false);
        await refreshAll();
      } else {
        showToast(err.message);
      }
    }
  }

  init();
})();
