# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

- `npm run dev` — dev server at http://localhost:3000
- `npm run build` — production bundle (Nitro → `.output/`)
- `npm run start` — run the built server (`node .output/server/index.mjs`)
- `npm run generate-routes` — regenerate `src/routeTree.gen.ts` after adding/renaming route files (never edit that file by hand)
- `npm test` — vitest unit tests for the ported math (`src/lib/*.test.ts`); config is the standalone `vitest.config.ts`, deliberately not reusing `vite.config.ts` (its plugins break under the test runner)
- `npx tsc --noEmit` — typecheck (strict mode; there is no lint setup)

Deploy: `fly deploy` (Dockerfile build). Vercel also works — Nitro auto-detects `VERCEL=1` and uses its Build Output preset instead of the Node server.

## What this is

A live dashboard for tokenized-US-equity (xStock) arbitrage — the visual companion to the `~/Code/TokenArb` Python collector. Live-only, **no database**: fetch a fresh snapshot, compute, render, repeat. TanStack Start + Query + Table, Tailwind v4, React 19.

## Architecture

One data path, entirely server-side compute, polled by the browser:

```
browser (TanStack Query, polls every 8s from src/routes/index.tsx)
  └─ getSnapshot() server fn (src/lib/snapshot.fn.ts, ~8s module-level cache)
       └─ computeSnapshot(feed) (src/lib/snapshot.ts, server-only)
            reads live WS state from src/lib/feed/ (REST fallback per venue),
            fetches Jupiter + Kraken-Futures REST, applies the guards
```

### The feed layer (`src/lib/feed/`)
- `book.ts` — pure book state machine (Kraken v2 + Bybit v5 snapshot/delta, seq-gap → resync); unit-tested. No checksum math on purpose: any anomaly resubscribes.
- `kraken.ts` / `bybit.ts` — WS clients on the shared reconnecting wrapper (`client.ts`, native Node 22 WebSocket, zero deps). Kraken WS symbol = REST pair with `/` before `USD`.
- `index.ts` — FeedManager singleton, **HMR-guarded via `globalThis`** (don't remove the guard: dev reloads would leak socket sets). `readFeeds()` returns `null` per venue when stale (>15s) → REST fallback in `computeSnapshot`.
- **Bybit stock perps** trade under plain tickers (`TSLAUSDT`) that can collide with crypto names — every read is gated by `isSameStock` (5% price check vs Kraken index/NAV, `src/lib/exec.ts`). Bybit funding is **per-interval (usually 8h), not hourly like Kraken** — annualize via `bybitFundingYrPct` with the instruments-info `fundingInterval`; never assume hourly.
- With feeds live, K↔B routes get full-universe book-based NET (`decorateBookNet` in snapshot.ts); `refineCandidates` then only handles J-leg routes and cold-feed fallback.
- `src/lib/exec.ts` holds the pure execution math (walkBook, fees, validators) — it must stay import-free of the data layer to avoid cycles; `depth.ts` re-exports for compat.

- `src/lib/snapshot.ts` began as a port of `TokenArb/monitor.py snapshot()`, but **this app is now the source of truth for signal semantics** (user decision, 2026-07) — the Python collector is legacy; do not constrain changes to match it. `buildRows` is the pure, unit-tested L1 half (fixtures in `snapshot.test.ts` pin the math).
- `src/lib/depth.ts` is stage 2: for the top ~6 L1 candidates (20s TTL), it walks Kraken/Bybit order books and takes real Jupiter swap quotes to compute **NET-at-clip** (after taker fees — `TAKER_FEE_PCT` config lives here). `capturable` for refined rows = NET > 0 at `DEFAULT_CLIP` (`src/lib/clips.ts`); unrefined rows fall back to the L1 volume-gate definition. The candidate cap/TTL are sized to Jupiter's ~60 req/min lite tier and Kraken's ~1 req/s public limit — don't widen them casually.
- **Wrapper arb (O-leg)**: `depth.ts` also quotes xStock↔Ondo via **Jupiter Ultra** (`/ultra/v1/order`) — the ONLY endpoint that prices Ondo mints (classic `swap/v1` returns TOKEN_NOT_TRADABLE; `price/v3` usdPrice for them is pool junk — never use it). **Ultra's lite-tier rate limit is the binding constraint** (a handful of calls/min): top-4 candidates, 60s TTL, 1.5s spacing, 429 → serve stale ≤300s. Don't widen caps without `JUP_API_KEY` (env; switches to `api.jup.ag` + `x-api-key`). Ondo mints/decimals come from `scripts/discover-ondo.mjs` (resumable; re-run after regenerating universe.json). Ondo tokens are 9 decimals, xStocks 8, USDC 6 — `effPrice` handles this; don't hardcode.
- `src/lib/signals.ts` tracks signal streaks ("capturable for 12m") in a module-level Map owned by `snapshot.fn.ts` — resets on server restart/Fly sleep by design.
- Views are **one table per arb type, ordered by execution viability** (Wrapper / NAV / Carry / All) — each with its own column set, row filter, and default sort in `SpreadTable.tsx`. Cross-venue spot spreads are **demoted to the All tab as informational** (user decision, 2026-07: not per-trade viable — transfer latency). `capturable` and the spread streak are still computed (Row shape stable) but only render in All; the headline stats are wraps · carries · Δfunds.
- Dev `.env` (JUP_API_KEY) is bridged into `process.env` by `vite.config.ts` via `loadEnv`; `startFeeds()` logs which Jupiter host is active at boot — check that line when quotes seem rationed.
- `src/lib/snapshot.fn.ts` is deliberately **not** named `*.server.ts`: that suffix is denied to the client, but a server fn must be importable by client code (it compiles to an RPC stub). Don't "fix" the filename.
- The 8s cache + inflight dedup in `snapshot.fn.ts` exists so N open tabs cause one set of venue calls. It's a module-level variable, which is why Fly must stay at **one machine** (see fly.toml comments).
- `src/data/universe.json` is generated output from the collector's `discover.py` — copy over from TokenArb, don't hand-edit.
- `src/components/SpreadTable.tsx` holds all table/column/color/flash logic; `src/routes/index.tsx` owns polling, header, and view toggles; `src/routes/__root.tsx` provides the document shell + QueryClientProvider (one shared client in the browser, fresh per render on the server — `src/lib/query.ts`).

## Gotchas

- **Venue APIs are geo-gated (EEA).** Kraken xStock endpoints and Bybit can return partial/empty data from US IPs while the app looks healthy. Fly region must stay EU (`ams`/`fra`/`mad`/`cdg`); expect the same when testing locally through a US VPN.
- All market data is public — no secrets or API keys anywhere.
- Path aliases: both `@/*` and `#/*` map to `./src/*`.
- `AGENTS.md` lists TanStack "intent" guidance commands (`npx @tanstack/intent@latest load <id>`) — consult the matching one before non-trivial edits to router/start/devtools code.
