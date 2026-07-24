# TokenArb Monitor

A **live web dashboard** for watching tokenized-US-equity (xStock) arbitrage in the
browser — the visual companion to the [TokenArb](../TokenArb) Python collector.
Same signals, human-eye view: prices tick live, opportunities light up.

Built **fully in TanStack Start + TanStack Table + TanStack Query**. Live-only, **no
database** — it fetches a fresh snapshot, computes, renders, repeats.

## What it shows

Per xStock, across four 24/7 legs (Kraken spot · Bybit spot · Jupiter DEX · Kraken perp)
plus a NAV reference:

- **NET@clip** — the headline: executable spread at a selectable clip size
  ($1k/$5k/$25k), computed from **walked order books** (Kraken, Bybit) and a
  **real Jupiter swap quote**, net of taker fees (config in `src/lib/depth.ts`).
  Amber = positive = actionable with inventory on both venues. `unfillable` =
  the visible book can't absorb the clip. Only the top L1 candidates get refined
  (API rate limits); the rest show `—`. *Capturable* = NET > 0 at $5k.
- **SPREAD / EXEC** — context numbers: SPREAD is the mid gap (optimistic, All tab
  only); **EXEC** is top-of-book buy-ask/sell-bid, gross of fees. Thin-book
  mirages stay dimmed and tagged.
- **FUND/yr** — perp funding annualized; **cyan** when it clears 10%/yr (carry).
- **NAVΔ** — token vs underlying share (the AP redemption signal), with a mark:
  `=` cross-confirmed (Jupiter NAV agrees with Kraken perp index), `?` sources disagree,
  `*` stale (underlying market closed).
- **ONDO / WNET** — the wrapper arb: where Ondo Global Markets lists the same
  name on Solana, ONDO shows a **real Jupiter Ultra RFQ quote** (executable
  ~NAV, deep in US market hours) and WNET the xStock↔Ondo spread at $5k —
  same wallet, no transfer leg. Quoted only for the top NAV gaps (Ultra rate
  limits are harsh). Wrappers aren't fungible: it's inventory rotation with
  issuer risk on both sides.
- **Signal durations** — tags show how long a signal has been continuously live
  (`buy J/sell B · 12m`); a one-poll flash is a mirage, a 10-minute streak is real.
- **Per-venue health dots** (K B J P) in the header — a geo-blocked or down venue
  shows amber/rose instead of silently dropping legs.
- Live price cells **flash** green/red on change; header shows a live dot + "updated Ns ago".

**Views** — one table per arb type, **ordered by execution viability**:
**Wrapper** (xStock ↔ Ondo, same wallet — the flagship) · **NAV** (token vs
underlying, the AP lens) · **Carry** (spot-vs-perp funding on Kraken and Bybit,
plus the K−B funding differential — perp vs perp, no transfers) · **All**
(informational wide view; cross-venue spot spreads live only here — per-trade
they're not viable, transfer latency kills them). Columns are sortable.

## Architecture

```
browser (TanStack Query, polls 8s)
  └─ getSnapshot() ── server fn ──► reads live in-memory market state
                                          ▲
        src/lib/feed/  WebSocket feeds ───┘   (REST fallback per venue)
          Kraken WS v2: L2 books + tickers, full universe (~163 xStocks)
          Bybit  WS v5: spot books + tickers, linear stock-perp tickers
        src/lib/snapshot.ts: guards + per-name compute
        src/lib/depth.ts: Jupiter swap quotes + Ondo Ultra RFQ (pull-only)
```

- **CEX legs are live WebSocket streams** held server-side in memory — every
  name has a walkable order book, so NET-at-clip covers the whole universe for
  Kraken↔Bybit legs. If a feed drops, that venue falls back to REST (header
  dot tooltip shows `live stream` vs `REST`).
- **Bybit stock perps** (plain tickers like `TSLAUSDT`, discovered + validated
  by a same-stock price check) add a second funding leg and the Kraken-vs-Bybit
  funding differential (ΔFUND on the Funding tab).
- Chain legs (Jupiter AMM, Ondo RFQ) are pull-only by nature — quote-rationed;
  `JUP_API_KEY` lifts the limits.
- An **~8s server-side cache** means N open tabs make one set of venue calls, not N.
- No secrets required — all public market data.

## Run

```bash
npm install
npm run dev        # http://localhost:3000
npm test           # unit tests for the ported math (vitest)
```

`npm run build` → production bundle. Universe config is `src/data/universe.json`
(copied from the collector's `discover.py` output — regenerate it there and copy over
when venues add listings, then re-run `node scripts/discover-ondo.mjs` to re-merge
the Ondo mints). Optional: set `JUP_API_KEY` (Jupiter portal) to lift the lite-tier
rate limits — matters most for the Ultra/RFQ quotes.

## Files

- `src/lib/snapshot.ts` — server-only L1 venue fetchers + per-name compute
  (`buildRows` is the pure, unit-tested half). Originally a port of
  `TokenArb/monitor.py`; **this app is now the source of truth** for signal
  semantics — the Python collector is legacy.
- `src/lib/depth.ts` — stage-2 refinement: order-book walking (Kraken/Bybit
  depth), real Jupiter swap quotes, taker-fee config, NET-at-clip. Top-6
  candidates only, 20s TTL — sized to Jupiter's ~60 req/min lite tier.
- `src/lib/clips.ts` — clip sizes shared by server refine + UI selector.
- `src/lib/signals.ts` — signal streak tracking ("live for 12m"), pure & tested.
- `src/lib/snapshot.fn.ts` — `getSnapshot` server function + 8s cache + streak state.
  **Not** named `*.server.ts` on purpose: that suffix is denied to the client, but a
  server fn must be importable by client code (it becomes an RPC stub).
- `src/components/SpreadTable.tsx` — TanStack Table: per-view column sets, colors,
  live-flash cells.
- `src/routes/index.tsx` — the dashboard: query polling, header, tabs, venue dots.
- `src/routes/__root.tsx` — `QueryClientProvider` in the shell.

## Not yet (planned)

- **WebSocket live feed** — swap the CEX legs (Kraken/Bybit ticker WS) to sub-second
  push, keep Jupiter + funding polled, push to the browser via SSE. Frontend barely
  changes (same rows, arriving faster). Start-on-polling was intentional.
