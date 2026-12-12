# Shop Khata Ledger (Auto-Sync & Offline-First)

A lightweight, real-time **Customer Credit / Khata / Udhar Ledger** web app designed for shop counters and **phone-only offline/online collection trips**.

## Key Features
- **Works Offline on Collection & Order Trips:** Uses a Service Worker (`public/sw.js`) and `IndexedDB` (`public/offline-db.js`) so your father can open the app even with **zero signal**, view all customers & balances, add new customers, and record **You Gave (Udhar)** / **You Got (Jama)** entries. Balances update locally immediately, and everything syncs automatically to the server (`POST /api/sync/batch`) as soon as mobile data returns—with zero duplicates.
- **Automatic Balance & Summary Calculations:** Running per-customer balances, total market dues, daily credit given, daily collected totals, and net cash flow update automatically in integer minor units.
- **Live Multi-Device Sync (SSE):** Any synced entry, counter edit, CSV import, or POS webhook updates every connected screen instantly without refreshing.
- **Postgres (Cloud / Render) + SQLite (Local):** Automatically uses PostgreSQL when `DATABASE_URL` is set, or built-in SQLite (`node:sqlite`) locally with zero configuration.
- **Father-Friendly Mobile UI & PWA:** Large buttons, instant search, 1-tap Call and WhatsApp payment reminders, printable/PDF statements, CSV import/export, and optional 4–8 digit Access PIN (with offline PIN unlock).

## Deploy to Render (So Your Father Can Use It Anywhere on His Phone)

1. **Create a free PostgreSQL database** (recommended: [Neon](https://neon.tech) or [Supabase](https://supabase.com) free tier—never expires, unlike Render's 30-day free Postgres trial) and copy its `DATABASE_URL` connection string.
2. **Push this `shop-ledger` folder to a GitHub repository.**
3. **Create a Web Service on [Render](https://render.com):**
   - Connect your GitHub repo (Render detects `render.yaml` automatically, or choose **Node** runtime, Build: `npm install`, Start: `npm start`).
   - Add environment variable `DATABASE_URL` = your Postgres connection string.
   - Deploy! You'll get a permanent HTTPS link like `https://shop-khata-ledger.onrender.com`.
4. **Set up your father's phone (takes 30 seconds):**
   - First open **Settings (⚙)** in the app and set a **4–8 digit Access PIN**.
   - Open your Render `https://...` link in Chrome (Android) or Safari (iPhone) on your father's phone while on good internet, unlock once with the PIN, and tap **Add to Home Screen**.
   - That's it! He can now open the app anytime—even in zero-network villages—and all entries sync automatically when his phone gets signal back.

## Quick Start Locally

```bash
npm install
npm start
```

Opens at `http://localhost:3000` (and prints your local Wi-Fi IP for phone testing).

## Running Tests

```bash
npm test
```
