# PulseBudget — Multi-Card Debt Payoff & Personal Finance Planner

A lightweight, privacy-first **Debt Payoff & Cashflow Planner** built for **Desktop and Mobile (PWA)** with minimal dependencies, Vercel Edge authentication, and **Free-Tier Gemini API** insights (`@google/genai`).

---

## Core Features

1. **Multi-Card Debt Payoff & Savings Simulator (`src/lib/debt-engine.ts`)**
   - Compare **Hybrid (Starter Emergency Buffer + Avalanche)**, **Debt Avalanche (Highest APR First)**, and **Debt Snowball (Lowest Balance First)**.
   - Tracks each credit card's **Balance**, **APR %**, **Minimum Monthly Payment**, **Monthly Pure Interest Cost**, and **Utilization %**.
   - Interactive extra-payment slider and zero-dependency SVG trajectory chart showing your exact **Debt-Free Date** and **Total Interest Saved**.

2. **Frictionless Multi-Card Transaction Ingestion (`src/lib/parser.ts`)**
   - **CSV / OFX / QFX Statement Dropzone:** Parsed 100% locally in the browser (`0` API tokens). Automatically classifies **New Purchases**, **Interest Charges** (cost of debt), **Card Payments** (principal payoff), and **Income**, with deterministic deduplication (`computeDedupHash`) so overlapping exports never create duplicate entries.
   - **Mobile Screenshot / Receipt / PDF Statement Extractor:** Upload a screenshot of your credit card app or receipt to extract rows via `gemini-3.8-flash` (`store: false`).
   - **3-Second Quick-Add Modal (`<dialog>`):** Fast manual entry on mobile or desktop with automatic credit card balance adjustment.

3. **Privacy-First, Free-Tier Gemini API Integration (`src/app/api/gemini/route.ts`)**
   - **Client & Server PII Scrubber (`src/lib/privacy.ts`):** Strips card numbers, account digits, tax IDs, and emails before any text leaves your browser.
   - **Zero History Retention (`store: false`):** Every call to `ai.interactions.create` sets `store: false`.
   - **Local Merchant Rule Cache (`0` Tokens for Known Merchants):** Known merchants are categorized locally in `0ms`. Only unknown merchants are batched in a single `gemini-3.5-flash-lite` call and saved to your rule cache.
   - **AI Money Leak & Debt Coach (`gemini-3.8-flash`):** Analyzes pre-aggregated category totals and card APRs to find monthly spending leaks and calculate how many months sooner you'll be debt-free by redirecting them.

4. **Hardened Security & Vercel Edge Access Control (`src/middleware.ts` & `src/lib/auth.ts`)**
   - **Minimal Dependencies:** Only 5 runtime packages (`next`, `react`, `react-dom`, `@google/genai`, `@supabase/supabase-js`). Zero third-party UI, chart, parser, or auth bloat.
   - **Edge Passcode Gate:** All routes and API endpoints are protected by Next.js Edge Middleware using **Web Crypto (`crypto.subtle`) HMAC-SHA256** signed `HttpOnly`, `SameSite=Strict`, `Secure` cookies and constant-time passcode verification.
   - **Bot & Crawler Blocking:** Blocks external AI scrapers/crawlers via middleware User-Agent checks, `robots.txt`, and `X-Robots-Tag: noindex, nofollow, noarchive, nosnippet` headers.

---

## Quick Start (Local Development)

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Create `.env.local` from `.env.example`:**
   ```bash
   cp .env.example .env.local
   ```
   Fill in:
   - `APP_ACCESS_PASSCODE`: Your personal passphrase to unlock the app.
   - `AUTH_SECRET`: A random 32+ byte secret (generate via `openssl rand -hex 32`).
   - `GEMINI_API_KEY`: Your free key from [Google AI Studio](https://aistudio.google.com/).

3. **Start the development server:**
   ```bash
   npm run dev
   ```
   Open `http://localhost:3000`.

---

## Deploying Safely to Vercel + Optional Supabase Sync

1. Push this repository to [`https://github.com/williambulk/Budget-Planner`](https://github.com/williambulk/Budget-Planner) and import it in Vercel.
2. In **Vercel Project Settings → Environment Variables**, configure:
   - `APP_ACCESS_PASSCODE` *(Required — blocks external visitors/bots from accessing your public Vercel URL)*
   - `AUTH_SECRET` *(Required — signs your Edge session cookie)*
   - `GEMINI_API_KEY` *(Server-only — powers batch categorization, screenshot extraction, and the Debt Coach)*
3. **(Optional) Enable Automatic Desktop ↔ Mobile Cloud Sync via Supabase Free Tier:**
   - Create a free project on [Supabase](https://supabase.com/), open the **SQL Editor**, and run [`supabase/schema.sql`](./supabase/schema.sql).
   - Add `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` to your Vercel Environment Variables.
   - Note: Even without Supabase configured, the app works immediately in **Local Vault Mode** (`localStorage`).
