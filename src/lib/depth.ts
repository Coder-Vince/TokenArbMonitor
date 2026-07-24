// Stage-2 refinement: depth-aware executable spread at clip sizes, net of fees.
// Only the top spread candidates get refined (per-name order books and swap
// quotes are 1+ API call each — Jupiter lite tier is ~60 req/min, Kraken public
// ~1/s sustained), on a 20s TTL so most 8s polls reuse the cache.
import { getJson, JUP_BASE, JUP_HEADERS } from './snapshot'
import type { Refined, Row, UnivEntry, Wrap } from './snapshot'
import { CLIP_SIZES, DEFAULT_CLIP, WRAP_FLOOR_PCT } from './clips'
import { quotesFromLegs, TAKER_FEE_PCT, walkBook } from './exec'
import type { Level } from './exec'
import { bookLevels } from './feed/book'

// Moved to exec.ts (kept as re-exports so existing imports/tests keep working).
export { quotesFromLegs, TAKER_FEE_PCT, walkBook }
export type { Level }

const REFINE_TTL_MS = 20_000
const REFINE_TOP = 6 // max names refined per round
const REFINE_FLOOR_PCT = 0.1 // don't spend API calls on L1 exec spreads below this

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const USDC_DECIMALS = 6
// All backed.fi xStocks mint with 8 decimals (verified via Jupiter tokens/v2).
const XSTOCK_DECIMALS = 8

// Candidates: rows with a route, ranked by L1 exec spread, floored and capped.
export function pickCandidates(rows: Row[]): Row[] {
  return rows
    .filter(
      (r) =>
        r.spread_route != null &&
        r.exec_spread_pct != null &&
        r.exec_spread_pct > REFINE_FLOOR_PCT,
    )
    .sort((a, b) => b.exec_spread_pct! - a.exec_spread_pct!)
    .slice(0, REFINE_TOP)
}

// Merge refinements into rows. For refined rows, capturable is redefined as
// NET > 0 at DEFAULT_CLIP — fillable, after fees. Unrefined rows keep the L1
// volume-gate definition from buildRows.
export function applyRefinement(rows: Row[], refined: Map<string, Refined>): Row[] {
  return rows.map((r) => {
    const ref = refined.get(r.name)
    if (!ref) return r
    const at = ref.quotes.find((q) => q.size === DEFAULT_CLIP)
    return { ...r, refined: ref, capturable: at?.net_pct != null && at.net_pct > 0 }
  })
}

// ---- book / quote fetchers ----
type Book = { bids: Level[]; asks: Level[] }
const toLevels = (xs: any[]): Level[] => xs.map((x: any[]) => [Number(x[0]), Number(x[1])])

async function fetchKrakenDepth(pair: string): Promise<Book> {
  const d = await getJson(
    `https://api.kraken.com/0/public/Depth?pair=${pair}&count=25&asset_class=tokenized_asset`,
  )
  const key = Object.keys(d?.result ?? {})[0]
  const r = key ? d.result[key] : null
  if (!r) throw new Error(`no depth for ${pair}`)
  return { asks: toLevels(r.asks ?? []), bids: toLevels(r.bids ?? []) }
}

async function fetchBybitBook(symbol: string): Promise<Book> {
  const d = await getJson(
    `https://api.bybit.com/v5/market/orderbook?category=spot&symbol=${symbol}&limit=50`,
  )
  const r = d?.result
  if (!r?.a?.length || !r?.b?.length) throw new Error(`no book for ${symbol}`)
  return { asks: toLevels(r.a), bids: toLevels(r.b) }
}

async function jupQuote(
  inputMint: string,
  outputMint: string,
  amountAtomic: number,
): Promise<{ inAmount: number; outAmount: number }> {
  const d = await getJson(
    `${JUP_BASE}/swap/v1/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${Math.round(amountAtomic)}&slippageBps=100`,
    JUP_HEADERS,
  )
  const inAmount = Number(d?.inAmount)
  const outAmount = Number(d?.outAmount)
  if (!Number.isFinite(outAmount) || outAmount <= 0) throw new Error('bad Jupiter quote')
  return { inAmount, outAmount }
}

// Ultra/RFQ quote — the ONLY way to price Ondo mints (classic swap/v1 returns
// TOKEN_NOT_TRADABLE for them; the JupiterZ RFQ liquidity is off-book). No
// taker needed for quoting. HARD rate limit on the lite tier — callers must
// space calls and treat 429 as a soft failure.
async function ultraQuote(
  inputMint: string,
  outputMint: string,
  amountAtomic: number,
): Promise<{ inAmount: number; outAmount: number }> {
  const d = await getJson(
    `${JUP_BASE}/ultra/v1/order?inputMint=${inputMint}&outputMint=${outputMint}&amount=${Math.round(amountAtomic)}`,
    JUP_HEADERS,
  )
  const inAmount = Number(d?.inAmount)
  const outAmount = Number(d?.outAmount)
  if (!Number.isFinite(outAmount) || outAmount <= 0) throw new Error('bad Ultra quote')
  return { inAmount, outAmount }
}

// Effective price to BUY $usd of the token on Jupiter (ExactIn USDC → token).
async function jupBuyPrice(mint: string, usd: number): Promise<number> {
  const { outAmount } = await jupQuote(USDC_MINT, mint, usd * 10 ** USDC_DECIMALS)
  return usd / (outAmount / 10 ** XSTOCK_DECIMALS)
}

// Effective price to SELL ≈$usd of the token (token amount sized off L1 price).
async function jupSellPrice(mint: string, usd: number, refPx: number): Promise<number> {
  const tokensAtomic = (usd / refPx) * 10 ** XSTOCK_DECIMALS
  const { inAmount, outAmount } = await jupQuote(mint, USDC_MINT, tokensAtomic)
  return outAmount / 10 ** USDC_DECIMALS / (inAmount / 10 ** XSTOCK_DECIMALS)
}

type LegPrices = Record<number, number | null>
const atSizes = (levels: Level[]): LegPrices =>
  Object.fromEntries(CLIP_SIZES.map((s) => [s, walkBook(levels, s)]))

// Live WS books (from src/lib/feed) — when present, K/B legs read memory
// instead of making REST depth calls.
export type LiveBooks = {
  K: Map<string, import('./feed/book').Book>
  B: Map<string, import('./feed/book').Book>
}

// Per-size fill prices for one leg of the route. side: what WE do on that venue.
async function legPrices(
  side: 'buy' | 'sell',
  venue: string,
  e: UnivEntry,
  r: Row,
  books?: LiveBooks,
): Promise<LegPrices> {
  if (venue === 'K' && e.kraken_spot) {
    const live = books && bookLevels(books.K.get(e.kraken_spot), side)
    if (live) return atSizes(live)
    const b = await fetchKrakenDepth(e.kraken_spot)
    return atSizes(side === 'buy' ? b.asks : b.bids)
  }
  if (venue === 'B' && e.bybit) {
    const live = books && bookLevels(books.B.get(e.bybit), side)
    if (live) return atSizes(live)
    const b = await fetchBybitBook(e.bybit)
    return atSizes(side === 'buy' ? b.asks : b.bids)
  }
  if (venue === 'J' && e.mint && r.jupiter) {
    // one real swap quote per size, sequential to stay under Jupiter's rate limit
    const out: LegPrices = {}
    for (const s of CLIP_SIZES) {
      try {
        out[s] =
          side === 'buy' ? await jupBuyPrice(e.mint, s) : await jupSellPrice(e.mint, s, r.jupiter)
      } catch {
        out[s] = null
      }
    }
    return out
  }
  throw new Error(`no leg data for venue ${venue}`)
}

// ---- wrapper arb: xStock vs Ondo RFQ (same wallet, no transfer leg) ----
const WRAP_TTL_MS = 60_000 // Ultra budget: refresh at most once a minute
const WRAP_STALE_MS = 300_000 // serve a stale wrap this long when refresh fails (429s)
// 8 with a key (free tier: 1 req/s shared bucket, sequential+spaced fits);
// the unkeyed lite tier only sustains ~4.
const WRAP_TOP = process.env.JUP_API_KEY ? 8 : 4
const WRAP_SPACING_MS = 1_500 // between Ultra calls — lite tier limits are harsh

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Effective per-token USD price from a quote's atomic amounts.
export function effPrice(usdAtomic: number, tokenAtomic: number, tokenDecimals: number): number {
  return usdAtomic / 10 ** USDC_DECIMALS / (tokenAtomic / 10 ** tokenDecimals)
}

// The gap that matters for the wrap trade: the Jupiter AMM price (where the
// x-leg actually executes) vs NAV (what the Ondo RFQ trades at). NOT
// nav_gap_pct — that one is Kraken-referenced and can sit at zero while the
// AMM is dislocated (the trade doesn't touch Kraken).
export function wrapGapPct(r: Pick<Row, 'jupiter' | 'nav'>): number | null {
  if (r.jupiter == null || r.nav == null || r.nav <= 0) return null
  return ((r.jupiter - r.nav) / r.nav) * 100
}

// xStock (on the AMM) below NAV → buy xStock, sell Ondo at ~NAV; above → reverse.
export function wrapDirection(gapPct: number): 'x>on' | 'on>x' {
  return gapPct < 0 ? 'x>on' : 'on>x'
}

// Candidates: an Ondo mint exists, the xStock AMM leg is quotable, and the
// AMM-vs-NAV gap is big enough to possibly survive the RFQ round-trip.
export function pickWrapCandidates(rows: Row[], entries: Record<string, UnivEntry>): Row[] {
  // buildRows precomputes wrap_gap_pct; the helper is the fallback for fixtures
  const gap = (r: Row) => r.wrap_gap_pct ?? wrapGapPct(r)
  return rows
    .filter((r) => {
      const e = entries[r.name]
      const g = gap(r)
      return (
        e?.ondo_mint != null &&
        e.ondo_decimals != null &&
        e.mint != null &&
        g != null &&
        Math.abs(g) > WRAP_FLOOR_PCT
      )
    })
    .sort((a, b) => Math.abs(gap(b)!) - Math.abs(gap(a)!))
    .slice(0, WRAP_TOP)
}

// Merge wraps into rows. Deliberately does NOT touch `capturable` — that stays
// the cross-venue spread concept; wraps get their own signal/streak.
export function applyWrap(rows: Row[], wraps: Map<string, Wrap>): Row[] {
  return rows.map((r) => {
    const w = wraps.get(r.name)
    return w ? { ...r, wrap: w } : r
  })
}

const wrapCache = new Map<string, Wrap>()

export async function refineWrappers(
  rows: Row[],
  entries: Record<string, UnivEntry>,
): Promise<Map<string, Wrap>> {
  const out = new Map<string, Wrap>()
  const todo: Row[] = []
  const now = Date.now()
  for (const r of pickWrapCandidates(rows, entries)) {
    const c = wrapCache.get(r.name)
    if (c && now - c.at < WRAP_TTL_MS) out.set(r.name, c)
    else todo.push(r)
  }
  // sequential with spacing — Ultra 429s otherwise
  for (const [i, r] of todo.entries()) {
    if (i > 0) await sleep(WRAP_SPACING_MS)
    try {
      const e = entries[r.name]
      const route = wrapDirection((r.wrap_gap_pct ?? wrapGapPct(r))!)
      const onDec = e.ondo_decimals!
      let buyPx: number
      let sellPx: number
      let ondoPx: number
      if (route === 'x>on') {
        // buy xStock on the AMM, sell Ondo into the RFQ (sized off NAV)
        const [xq, oq] = [
          await jupQuote(USDC_MINT, e.mint!, DEFAULT_CLIP * 10 ** USDC_DECIMALS),
          await ultraQuote(
            e.ondo_mint!,
            USDC_MINT,
            (DEFAULT_CLIP / r.nav!) * 10 ** onDec,
          ),
        ]
        buyPx = effPrice(xq.inAmount, xq.outAmount, XSTOCK_DECIMALS)
        sellPx = effPrice(oq.outAmount, oq.inAmount, onDec)
        ondoPx = sellPx
      } else {
        // buy Ondo from the RFQ, sell xStock into the AMM (sized off L1 px)
        const [oq, xq] = [
          await ultraQuote(USDC_MINT, e.ondo_mint!, DEFAULT_CLIP * 10 ** USDC_DECIMALS),
          await jupQuote(e.mint!, USDC_MINT, (DEFAULT_CLIP / r.jupiter!) * 10 ** XSTOCK_DECIMALS),
        ]
        buyPx = effPrice(oq.inAmount, oq.outAmount, onDec)
        sellPx = effPrice(xq.outAmount, xq.inAmount, XSTOCK_DECIMALS)
        ondoPx = buyPx
      }
      const w: Wrap = {
        at: Date.now(),
        route,
        ondo_px: ondoPx,
        // the non-Ondo leg is the xStock AMM fill
        x_quote_px: route === 'x>on' ? buyPx : sellPx,
        net_pct: buyPx > 0 ? ((sellPx - buyPx) / buyPx) * 100 : null,
      }
      wrapCache.set(r.name, w)
      out.set(r.name, w)
    } catch {
      // 429 or leg failure: fall back to a not-too-stale cached wrap
      const c = wrapCache.get(r.name)
      if (c && Date.now() - c.at < WRAP_STALE_MS) out.set(r.name, c)
    }
  }
  return out
}

// name → last refinement; TTL'd so only every ~3rd poll pays the API cost.
const cache = new Map<string, Refined>()

export async function refineCandidates(
  rows: Row[],
  entries: Record<string, UnivEntry>,
  books?: LiveBooks,
): Promise<Map<string, Refined>> {
  const out = new Map<string, Refined>()
  const todo: Row[] = []
  const now = Date.now()
  // rows already book-refined by the live feeds (K↔B routes) need nothing here
  for (const r of pickCandidates(rows).filter((x) => x.refined == null)) {
    const c = cache.get(r.name)
    if (c && now - c.at < REFINE_TTL_MS) out.set(r.name, c)
    else todo.push(r)
  }
  await Promise.all(
    todo.map(async (r) => {
      try {
        const e = entries[r.name]
        const route = r.spread_route!
        const buyV = route[0]
        const sellV = route[2]
        const [buy, sell] = await Promise.all([
          legPrices('buy', buyV, e, r, books),
          legPrices('sell', sellV, e, r, books),
        ])
        const fee = (TAKER_FEE_PCT[buyV] ?? 0) + (TAKER_FEE_PCT[sellV] ?? 0)
        const ref: Refined = { at: Date.now(), quotes: quotesFromLegs(buy, sell, fee) }
        cache.set(r.name, ref)
        out.set(r.name, ref)
      } catch {
        // degrade to L1 for this name this round — never fail the snapshot
      }
    }),
  )
  return out
}
