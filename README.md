# TokenArb Monitor

A **live web dashboard** for watching tokenized-US-equity (xStock) arbitrage in the
browser — the visual companion to the [TokenArb](../TokenArb) Python collector.
Same signals, human-eye view: prices tick live, opportunities light up.

Built **fully in TanStack Start + TanStack Table + TanStack Query**. Live-only, **no
database** — it fetches a fresh snapshot, computes, renders, repeats.

## What it shows

Per xStock, across four 24/7 legs (Kraken spot · Bybit spot · Jupiter DEX · Kraken perp)
plus a NAV reference:

- **SPREAD** — best cross-venue gap with a route (`K>B` = buy Kraken / sell Bybit).
  Lights **amber** only when *capturable* (≥0.5% **and** both legs ≥$25k/24h volume);
  thin-book mirages stay dimmed and tagged.
- **FUND/yr** — perp funding annualized; **cyan** when it clears 10%/yr (carry).
- **NAVΔ** — token vs underlying share (the AP redemption signal), with a mark:
  `=` cross-confirmed (Jupiter NAV agrees with Kraken perp index), `?` sources disagree,
  `*` stale (underlying market closed).
- Live price cells **flash** green/red on change; header shows a live dot + "updated Ns ago".

**Views** (mirror the CLI `--show`): Common (all 4 venues) · Top spread · NAV drift ·
All. Plus a **NAV-watch** toggle to include all ~128 Kraken names for token-vs-NAV.
Columns are sortable.

## Architecture

```
browser (TanStack Query, polls 8s)
  └─ getSnapshot()  ── TanStack Start server function (RPC) ──┐
                                                              ▼
                          src/lib/snapshot.ts  (server-only compute)
                          fetches Kraken / Bybit / Jupiter / Kraken-Futures,
                          applies liquidity/outlier/volume/NAV guards
                          (faithful port of TokenArb/monitor.py `snapshot()`)
```

- The venue fetch + math runs **server-side** (`snapshot.ts` via the `getSnapshot`
  server fn in `snapshot.fn.ts`) — solves CORS and keeps one code path.
- An **~8s server-side cache** means N open tabs make one set of venue calls, not N.
- No secrets, no keys — all public market data.

## Run

```bash
npm install
npm run dev        # http://localhost:3000
```

`npm run build` → production bundle. Universe config is `src/data/universe.json`
(copied from the collector's `discover.py` output — regenerate it there and copy over
when venues add listings).

## Files

- `src/lib/snapshot.ts` — server-only venue fetchers + per-name compute (the port).
- `src/lib/snapshot.fn.ts` — `getSnapshot` server function + 8s cache. **Not** named
  `*.server.ts` on purpose: that suffix is denied to the client, but a server fn must be
  importable by client code (it becomes an RPC stub).
- `src/components/SpreadTable.tsx` — TanStack Table: columns, colors, live-flash cells.
- `src/routes/index.tsx` — the dashboard: query polling, header, view toggles.
- `src/routes/__root.tsx` — `QueryClientProvider` in the shell.

## Not yet (planned)

- **WebSocket live feed** — swap the CEX legs (Kraken/Bybit ticker WS) to sub-second
  push, keep Jupiter + funding polled, push to the browser via SSE. Frontend barely
  changes (same rows, arriving faster). Start-on-polling was intentional.
