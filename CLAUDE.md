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
       └─ computeSnapshot() (src/lib/snapshot.ts, server-only)
            fetches Kraken / Bybit / Jupiter / Kraken-Futures + NAV,
            applies liquidity / outlier / volume / NAV-crosscheck guards
```

- `src/lib/snapshot.ts` is a **port of `TokenArb/monitor.py snapshot()`** — its threshold constants (SANE_DEV, MIN_VOL_USD, SPREAD_THR, …) mirror that file. `buildRows` is the pure, unit-tested half (fixtures in `snapshot.test.ts` pin the math). One **known divergence**: `capturable` gates on the executable spread (`exec_spread_pct`, buy-ask/sell-bid) instead of the mid gap — this should eventually be ported back to monitor.py. Any further semantic change should stay in sync with the Python side.
- `src/lib/signals.ts` tracks signal streaks ("capturable for 12m") in a module-level Map owned by `snapshot.fn.ts` — resets on server restart/Fly sleep by design.
- Views are **one table per arb type** (Spread / NAV / Funding / All), each with its own column set, row filter, and default sort in `SpreadTable.tsx` — they no longer mirror the CLI `--show` flags.
- `src/lib/snapshot.fn.ts` is deliberately **not** named `*.server.ts`: that suffix is denied to the client, but a server fn must be importable by client code (it compiles to an RPC stub). Don't "fix" the filename.
- The 8s cache + inflight dedup in `snapshot.fn.ts` exists so N open tabs cause one set of venue calls. It's a module-level variable, which is why Fly must stay at **one machine** (see fly.toml comments).
- `src/data/universe.json` is generated output from the collector's `discover.py` — copy over from TokenArb, don't hand-edit.
- `src/components/SpreadTable.tsx` holds all table/column/color/flash logic; `src/routes/index.tsx` owns polling, header, and view toggles; `src/routes/__root.tsx` provides the document shell + QueryClientProvider (one shared client in the browser, fresh per render on the server — `src/lib/query.ts`).

## Gotchas

- **Venue APIs are geo-gated (EEA).** Kraken xStock endpoints and Bybit can return partial/empty data from US IPs while the app looks healthy. Fly region must stay EU (`ams`/`fra`/`mad`/`cdg`); expect the same when testing locally through a US VPN.
- All market data is public — no secrets or API keys anywhere.
- Path aliases: both `@/*` and `#/*` map to `./src/*`.
- `AGENTS.md` lists TanStack "intent" guidance commands (`npx @tanstack/intent@latest load <id>`) — consult the matching one before non-trivial edits to router/start/devtools code.
