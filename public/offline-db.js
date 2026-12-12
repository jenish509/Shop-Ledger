'use strict';

(function () {
  const DB_NAME = 'shop_ledger_offline_v1';
  const DB_VERSION = 1;

  function openDb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) {
          db.createObjectStore('kv', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('queue')) {
          db.createObjectStore('queue', { keyPath: 'actionId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function withStore(storeName, mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      let result;
      try {
        result = fn(store);
      } catch (err) {
        reject(err);
        return;
      }
      tx.oncomplete = () => {
        db.close();
        resolve(result && 'result' in result ? result.result : result);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  }

  async function getKv(key) {
    try {
      const row = await withStore('kv', 'readonly', (store) => store.get(key));
      return row ? row.value : null;
    } catch {
      return null;
    }
  }

  async function setKv(key, value) {
    try {
      await withStore('kv', 'readwrite', (store) => store.put({ key, value }));
    } catch {
      // Ignore storage quota errors in restricted private tabs
    }
  }

  async function getQueue() {
    try {
      const items = await withStore('queue', 'readonly', (store) => store.getAll());
      return (items || []).sort((a, b) => (a.seq || 0) - (b.seq || 0));
    } catch {
      return [];
    }
  }

  async function enqueue(action) {
    const entry = {
      ...action,
      seq: Date.now() * 1000 + Math.floor(Math.random() * 1000),
      createdAt: action.createdAt || new Date().toISOString(),
    };
    await withStore('queue', 'readwrite', (store) => store.put(entry));
    return entry;
  }

  async function removeActions(actionIds) {
    if (!actionIds || !actionIds.length) return;
    await withStore('queue', 'readwrite', (store) => {
      for (const id of actionIds) {
        store.delete(id);
      }
    });
  }

  async function clearQueue() {
    await withStore('queue', 'readwrite', (store) => store.clear());
  }

  async function hashPinLocal(pin) {
    const text = `offline-pin:${String(pin || '')}`;
    if (window.crypto && window.crypto.subtle) {
      const bytes = new TextEncoder().encode(text);
      const buf = await window.crypto.subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
    // Deterministic fallback when running on plain HTTP LAN IP without crypto.subtle
    let h = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `fnv-${(h >>> 0).toString(16)}`;
  }

  window.OfflineStore = {
    getSnapshot: () => getKv('snapshot'),
    saveSnapshot: (snapshot) => setKv('snapshot', snapshot),
    getAuthCache: () => getKv('auth'),
    saveAuthCache: (auth) => setKv('auth', auth),
    getQueue,
    enqueue,
    removeActions,
    clearQueue,
    hashPinLocal,
  };
})();
