# TokenArb Monitor

A live dashboard that shows where tokenized US stocks trade at different prices across venues, and whether the gap is still worth anything after fees and order-book depth.

**Live:** [token-arb-monitor.vercel.app](https://token-arb-monitor.vercel.app)

![TokenArb Monitor dashboard](docs/dashboard.png)

## Why this exists

Tokenized stocks (xStocks) trade around the clock on several crypto venues at once: Kraken, Bybit and Jupiter on Solana. Their prices drift apart, from each other and from the underlying share.

Checking that by hand means four screens and a calculator, and a gap seen on the mid price often disappears once you count fees and the size the book can absorb. I wanted one screen that answers three questions at a glance: where is the gap, how big is it at a real trade size, and has it lasted long enough to be real.

## What it shows

For each stock, across four legs that trade 24/7 (Kraken spot, Bybit spot, Jupiter DEX, Kraken perp) plus a reference to the underlying share:

| Column | What it tells you |
|---|---|
| **NET@clip** | The headline number: the spread you could execute at a chosen size ($1k, $5k or $25k), from walked order books and a real Jupiter swap quote, net of taker fees. Amber means positive. |
| **SPREAD / EXEC** | Context: the gap on mid prices, and the gap at top of book before fees. Thin books are dimmed and tagged. |
| **FUND/yr** | Perp funding, annualized. Cyan when it clears 10% a year (a carry trade). |
| **NAVΔ** | Token price against the underlying share, with a mark for confirmed, disputed or stale. |
| **ONDO / WNET** | The wrapper trade: the same stock issued by Ondo on Solana, quoted through Jupiter Ultra, and the spread against the xStock at $5k. |
| **SIGNAL** | What the row suggests, and for how long the signal has been live. A one-poll flash is noise; a ten-minute streak is real. |

Also on screen:

- **Venue health dots** in the header. A venue that is down or geo-blocked turns amber or red, so missing legs are never silent.
- **Stale-price warnings.** A ⚠ next to a Jupiter price means that pool has not traded for over two minutes.
- **Live cells** that flash green or red when a price changes.

### Views

One table per type of trade, ordered by how executable it is:

1. **Wrapper:** xStock against Ondo, in the same wallet, with no transfer.
2. **NAV:** token against the underlying share.
3. **Carry:** spot against perp funding on Kraken and Bybit, and the funding difference between the two.
4. **All:** the wide view. Cross-venue spot spreads appear only here, as information: transfer time makes them unworkable trade by trade.

## How it is built

TanStack Start, TanStack Query and TanStack Table, in TypeScript. There is no database: the server holds live market state in memory, computes a snapshot, and the browser polls it.

```
browser (TanStack Query, polls every 8s)
  └─ getSnapshot()  server function  ──►  live in-memory market state
                                              ▲
        src/lib/feed/   WebSocket feeds ──────┘   (REST fallback per venue)
          Kraken WS v2: order books and tickers, about 163 xStocks
          Bybit  WS v5: spot books and tickers, stock-perp tickers
        src/lib/snapshot.ts   guards and per-stock computation
        src/lib/depth.ts      Jupiter swap quotes and Ondo quotes
```

- **Exchange legs are live WebSocket streams** held on the server, so every stock has an order book that can be walked. If a stream drops, that venue falls back to REST.
- **On-chain legs are quoted on demand** and rationed by Jupiter's rate limits. Only the best candidates are refined.
- **An 8-second server cache** means many open tabs cause one set of venue calls.
- **All data is public.** No secrets are needed to run it.

## Run it

```bash
npm install
npm run dev        # http://localhost:3000
npm test           # unit tests for the execution and signal maths (vitest)
```

`npm run build` produces the production bundle. Setting `JUP_API_KEY` (optional, from the Jupiter portal) lifts the rate limits on the on-chain quotes.

Venue APIs are geo-restricted: from some countries the app runs but shows partial data.

## Main files

| File | Role |
|---|---|
| `src/lib/snapshot.ts` | Fetches each venue and computes every row. `buildRows` is the pure, unit-tested half. |
| `src/lib/depth.ts` | Walks order books, takes Jupiter quotes, applies fees: the NET@clip figure. |
| `src/lib/feed/` | WebSocket clients and the order-book state machine (unit-tested). |
| `src/lib/signals.ts` | Tracks how long each signal has been live. |
| `src/components/SpreadTable.tsx` | The table: columns per view, colours, live-flash cells. |
| `src/routes/index.tsx` | The dashboard page: polling, header, tabs, venue dots. |

## Planned

- **Paper-trading panel:** log each opportunity as if traded, at executable prices, to measure how long opportunities last and whether they pay after costs.
- **More venues:** Hyperliquid's tokenized-stock listings.

## Licence

[AGPL-3.0](LICENSE)
