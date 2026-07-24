// FeedManager — the server-side singleton holding live market state in memory.
// computeSnapshot reads this (REST fallback per venue when a feed is cold or
// stale). Started lazily from the server-fn path; globalThis guard prevents
// duplicate socket sets across dev HMR module reloads.
import { getJson, NAMES } from '../snapshot'
import type { Bybit, KSpot } from '../snapshot'
import { startKrakenFeed } from './kraken'
import type { KrakenState } from './kraken'
import { startBybitLinearFeed, startBybitSpotFeed } from './bybit'
import type { BybitLinearState, BybitPerpTicker, BybitSpotState } from './bybit'
import { bestBidAsk } from './book'
import type { Book } from './book'

const STALE_MS = 15_000

export type Feeds = {
  kraken: KrakenState
  bybitSpot: BybitSpotState
  bybitLinear: BybitLinearState
  // universe name → linear symbol (candidates; validate against a ref price at read)
  bybitPerpSymbols: Map<string, string>
  clients: { kraken: { lastMsgAt(): number }; bybitSpot: { lastMsgAt(): number }; bybitLinear: { lastMsgAt(): number } }
}

async function discoverBybitPerps(feeds: Feeds): Promise<void> {
  try {
    const d = await getJson(
      'https://api.bybit.com/v5/market/instruments-info?category=linear&limit=1000',
    )
    const bySymbol = new Map<string, any>(
      (d?.result?.list ?? []).map((x: any) => [x.symbol, x]),
    )
    for (const name of Object.keys(NAMES)) {
      if (!/^[A-Z]+$/.test(name)) continue // BRK.B etc. can't be a plain-ticker symbol
      const sym = `${name}USDT`
      const inst = bySymbol.get(sym)
      if (!inst) continue
      feeds.bybitPerpSymbols.set(name, sym)
      // seed funding interval now — the WS delta stream never carries it
      const interval = Number(inst.fundingInterval)
      feeds.bybitLinear.tickers.set(sym, {
        mark: null,
        index: null,
        fundingRate: null,
        fundingIntervalMin: Number.isFinite(interval) && interval > 0 ? interval : null,
      })
    }
  } catch {
    // discovery failure just means no Bybit perp leg this boot — non-fatal
  }
}

function makeFeeds(): Feeds {
  const kraken: KrakenState = { books: new Map(), tickers: new Map() }
  const bybitSpot: BybitSpotState = { books: new Map(), tickers: new Map() }
  const bybitLinear: BybitLinearState = { tickers: new Map() }
  const feeds: Feeds = {
    kraken,
    bybitSpot,
    bybitLinear,
    bybitPerpSymbols: new Map(),
    clients: null as any,
  }

  const entries = Object.values(NAMES)
  const kpairs = entries.map((e) => e.kraken_spot).filter((x): x is string => !!x)
  const bsyms = entries.map((e) => e.bybit).filter((x): x is string => !!x)

  const krakenClient = startKrakenFeed(kpairs, kraken)
  const bybitSpotClient = startBybitSpotFeed(bsyms, bybitSpot)
  // linear feed starts after discovery resolves the symbol list
  let linearLastMsg = 0
  feeds.clients = {
    kraken: krakenClient,
    bybitSpot: bybitSpotClient,
    bybitLinear: { lastMsgAt: () => linearLastMsg },
  }
  void discoverBybitPerps(feeds).then(() => {
    const syms = [...feeds.bybitPerpSymbols.values()]
    if (syms.length) {
      const c = startBybitLinearFeed(syms, bybitLinear)
      feeds.clients.bybitLinear = c
      linearLastMsg = Date.now()
    }
  })
  return feeds
}

// HMR-safe singleton
const KEY = '__tokenarb_feeds__'
export function startFeeds(): Feeds {
  const g = globalThis as any
  if (!g[KEY]) {
    g[KEY] = makeFeeds()
    // One-line sanity check that .env actually reached process.env — the keyed
    // host is what un-rations the Ondo Ultra quotes.
    console.log(
      `[feeds] started · Jupiter host: ${
        process.env.JUP_API_KEY ? 'api.jup.ag (keyed)' : 'lite-api.jup.ag (UNKEYED — no JUP_API_KEY)'
      }`,
    )
  }
  return g[KEY]
}

// ---- read() — produce the shapes buildRows consumes ----
export type BybitPerps = Record<
  string, // universe name
  { symbol: string } & BybitPerpTicker
>

export type FeedRead = {
  kraken: KSpot | null // null = feed cold/stale → caller falls back to REST
  bybit: Bybit | null
  bybitPerps: BybitPerps // {} when cold (no REST fallback exists for this leg)
  books: { K: Map<string, Book>; B: Map<string, Book> } | null
}

export function readFeeds(feeds: Feeds, now = Date.now()): FeedRead {
  const kFresh =
    now - feeds.clients.kraken.lastMsgAt() < STALE_MS && feeds.kraken.tickers.size > 0
  const bFresh =
    now - feeds.clients.bybitSpot.lastMsgAt() < STALE_MS && feeds.bybitSpot.books.size > 0

  let kraken: KSpot | null = null
  if (kFresh) {
    kraken = {}
    for (const [pair, t] of feeds.kraken.tickers) kraken[pair] = [t.bid, t.ask, t.vol24Base]
  }

  let bybit: Bybit | null = null
  if (bFresh) {
    bybit = {}
    for (const [sym, book] of feeds.bybitSpot.books) {
      const ba = bestBidAsk(book)
      if (!ba) continue
      const turnover = feeds.bybitSpot.tickers.get(sym)?.turnover24h ?? 0
      bybit[sym] = [ba.bid, ba.ask, turnover]
    }
  }

  const bybitPerps: BybitPerps = {}
  if (now - feeds.clients.bybitLinear.lastMsgAt() < STALE_MS) {
    for (const [name, sym] of feeds.bybitPerpSymbols) {
      const t = feeds.bybitLinear.tickers.get(sym)
      if (t && t.mark != null) bybitPerps[name] = { symbol: sym, ...t }
    }
  }

  return {
    kraken,
    bybit,
    bybitPerps,
    books: kFresh && bFresh ? { K: feeds.kraken.books, B: feeds.bybitSpot.books } : null,
  }
}
