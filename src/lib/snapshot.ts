// Server-side port of ~/Code/TokenArb/monitor.py `snapshot()`.
// Fetches 4 venues + NAV, computes cross-venue spread / funding / NAV drift.
// Runs only in the server (API route) — no CORS, UA header works.
import universeData from '@/data/universe.json'
import { CLIP_SIZES, DEFAULT_CLIP } from './clips'
import { bybitFundingYrPct, isSameStock, quotesFromLegs, TAKER_FEE_PCT, walkBook } from './exec'
import { bookLevels } from './feed/book'

// ---- constants (mirror monitor.py) ----
const SANE_DEV = 0.08 // spot price >8% off median = bad data, dropped from spread
const MIN_JUP_LIQ = 10_000 // trust Jupiter DEX spot only above this pool liquidity
const NAV_STALE_SECS = 180 // NAV oracle older than this = stale
const NAV_SANE_MAX = 8.0 // NAV gap beyond this % is a bad print, dropped
const MIN_VOL_USD = 25_000 // both spread legs need >= this 24h USD vol to be capturable
const NAV_XCHECK_TOL = 0.25 // Jupiter NAV vs Kraken perp index must agree within this %
const FUNDING_PERIODS_PER_YEAR = 24 * 365 // EEA hourly settlement
const SPREAD_THR = 0.5 // spread flagged actionable at/above this %
const FUNDING_THR = 10 // annualized funding flagged as carry at/above this %
const UA = 'Mozilla/5.0 tokenarb/monitor'

export type UnivEntry = {
  kraken_spot: string | null
  mint: string | null
  jup_liq: number | null
  bybit: string | null
  perp: string | null
  // Ondo Global Markets leg (merged in by scripts/discover-ondo.mjs; absent
  // until that has been run against a fresh universe.json)
  ondo_mint?: string | null
  ondo_decimals?: number | null
}
export const NAMES = (universeData as { names: Record<string, UnivEntry> }).names

// Per-venue fetch health, surfaced in the header. 'partial' = some chunks of a
// chunked fetch failed; 'down' = everything failed or zero rows parsed (geo-
// blocks sometimes return 200 with an empty list, so empty counts as down).
export type Health = 'ok' | 'partial' | 'down'
// mode: 'ws' = built from the live WebSocket feed; 'rest' = REST fallback/primary.
export type VenueStatus = { health: Health; mode: 'ws' | 'rest' }

// Stage-2 depth refinement (computed in depth.ts for top candidates only):
// executable spread at a clip size, gross (exec) and net of taker fees (net).
export type SizeQuote = { size: number; exec_pct: number | null; net_pct: number | null }
export type Refined = { at: number; quotes: SizeQuote[] }

// Wrapper arb (xStock vs Ondo RFQ, same wallet on Solana), quoted at
// DEFAULT_CLIP only — Ultra API rate limits forbid more. route 'x>on' = buy
// xStock AMM / sell Ondo RFQ; 'on>x' the reverse. ondo_px = RFQ-implied price.
export type Wrap = {
  at: number
  route: 'x>on' | 'on>x'
  ondo_px: number
  // what the xStock AMM leg actually filled at — when this disagrees with the
  // L1 jupiter price by >1%, the price feed is stale for this pool (thin pools
  // lag) and the UI flags the JUP cell
  x_quote_px: number
  net_pct: number | null
}

export type Row = {
  name: string
  kraken: number | null
  bybit: number | null
  jupiter: number | null
  spot_spread_pct: number | null
  exec_spread_pct: number | null
  spread_route: string | null
  spread_min_vol: number | null
  nav: number | null
  nav_gap_pct: number | null
  nav_stale: 0 | 1
  nav_xcheck_pct: number | null
  perp_mark: number | null
  perp_index: number | null
  funding_pct_hr: number | null
  funding_pct_yr: number | null
  basis_pct: number | null
  legs: number
  spots: number
  has_nav: boolean
  // precomputed display helpers
  thin: boolean
  capturable: boolean
  nav_mark: '' | ' ' | '=' | '?' | '*'
  funding_carry: boolean
  refined: Refined | null
  wrap: Wrap | null
  // Bybit stock perp leg (WS-only; null when the feed is cold or the plain-
  // ticker symbol failed the same-stock price validation)
  bybit_perp_mark: number | null
  bybit_funding_pct_yr: number | null
  bybit_basis_pct: number | null
  bybit_funding_carry: boolean
  // Kraken funding − Bybit funding, annualized (the no-transfer differential)
  fund_diff_pct: number | null
  // wrapper-arb driver: Jupiter AMM price vs NAV (what the x↔on trade sees)
  wrap_gap_pct: number | null
  has_ondo: boolean
  // age of the Jupiter price in seconds, from its Solana slot vs the newest
  // slot in the same sweep (~0.4s/slot) — old = the pool hasn't traded
  jup_px_age_s: number | null
}

// Minimal structural shape of the Bybit perp feed (defined here, not imported
// from feed/, to keep this module cycle-free; feed's map is compatible).
export type BybitPerpMap = Record<
  string,
  {
    mark: number | null
    index: number | null
    fundingRate: number | null
    fundingIntervalMin: number | null
  }
>

export type Snapshot = {
  ts: string
  rows: Row[]
  venues: {
    kraken: VenueStatus
    bybit: VenueStatus
    jupiter: VenueStatus
    perps: VenueStatus
    bybitPerps: VenueStatus
  }
  stats: { names: number; logged: number; capturable: number; carries: number; dfunds: number }
}

// ---- helpers ----
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
function chunk<T>(xs: T[], n: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n))
  return out
}
export async function getJson(url: string, headers?: Record<string, string>): Promise<any> {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), 15_000)
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, ...headers },
      signal: ctrl.signal,
    })
    // A geo-block (403/451) or outage must throw, never parse as data.
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
    return await res.json()
  } finally {
    clearTimeout(t)
  }
}

// Jupiter host for QUOTES (Ultra RFQ + swap): keyed when JUP_API_KEY is set.
// The bulk price/v3 sweep deliberately stays on lite-api — the free key is a
// single 1 req/s bucket, and pushing 4 concurrent price calls per poll through
// it starves the quotes and 429s the sweep (J leg flaps 'down'). Two hosts =
// two buckets.
export const JUP_BASE = process.env.JUP_API_KEY ? 'https://api.jup.ag' : 'https://lite-api.jup.ag'
export const JUP_HEADERS: Record<string, string> | undefined = process.env.JUP_API_KEY
  ? { 'x-api-key': process.env.JUP_API_KEY }
  : undefined
const JUP_LITE = 'https://lite-api.jup.ag'

type Fetched<T> = { data: T; health: Health }
function healthOf(failedChunks: number, totalChunks: number, rows: number): Health {
  if (failedChunks >= totalChunks || rows === 0) return 'down'
  return failedChunks > 0 ? 'partial' : 'ok'
}

// ---- venue fetchers ----
export type KSpot = Record<string, [bid: number, ask: number, vol24hBase: number]>
async function fetchKrakenSpot(pairs: string[]): Promise<Fetched<KSpot>> {
  const out: KSpot = {}
  const groups = chunk(pairs, 80)
  let failed = 0
  await Promise.all(
    groups.map(async (grp) => {
      try {
        const d = await getJson(
          `https://api.kraken.com/0/public/Ticker?pair=${grp.join(',')}&asset_class=tokenized_asset`,
        )
        const r = d?.result ?? {}
        for (const k of Object.keys(r)) {
          const v = r[k]
          out[k] = [Number(v.b[0]), Number(v.a[0]), Number(v.v[1])]
        }
      } catch {
        failed++
      }
    }),
  )
  return { data: out, health: healthOf(failed, groups.length, Object.keys(out).length) }
}

export type Bybit = Record<string, [bid: number, ask: number, turnoverUsd: number]>
async function fetchBybit(): Promise<Fetched<Bybit>> {
  const out: Bybit = {}
  let failed = 0
  try {
    const d = await getJson('https://api.bybit.com/v5/market/tickers?category=spot')
    for (const x of d?.result?.list ?? []) {
      const bid = Number(x.bid1Price)
      const ask = Number(x.ask1Price)
      if (Number.isFinite(bid) && Number.isFinite(ask)) {
        out[x.symbol] = [bid, ask, Number(x.turnover24h ?? 0)]
      }
    }
  } catch {
    failed = 1
  }
  return { data: out, health: healthOf(failed, 1, Object.keys(out).length) }
}

export type Jup = Record<
  string,
  // block = Solana slot the price was computed at (price/v3 blockId) — thin
  // pools only update on trades, so an old slot means an old price
  { px: number | null; nav: number | null; nav_ts: string | null; block?: number | null }
>

// Last good price/v3 sweep — a transient 429/outage serves this (≤90s old) as
// 'partial' instead of flapping the whole J leg to 'down' and emptying the
// Wrapper/NAV tabs for one poll.
const JUP_LAST_GOOD_MS = 90_000
let jupLastGood: { at: number; data: Jup } | null = null

async function fetchJupiter(mints: string[]): Promise<Fetched<Jup>> {
  const out: Jup = {}
  const groups = chunk(mints, 50)
  let failed = 0
  await Promise.all(
    groups.map(async (grp) => {
      try {
        const d = await getJson(`${JUP_LITE}/price/v3?ids=${grp.join(',')}`)
        for (const mint of Object.keys(d ?? {})) {
          const v = d[mint]
          if (!v) continue
          const sd = v.stockData ?? {}
          out[mint] = {
            px: v.usdPrice != null ? Number(v.usdPrice) : null,
            nav: sd.price != null ? Number(sd.price) : null,
            nav_ts: sd.updatedAt ?? null,
            block: v.blockId != null ? Number(v.blockId) : null,
          }
        }
      } catch {
        failed++
      }
    }),
  )
  const health = healthOf(failed, groups.length, Object.keys(out).length)
  if (health !== 'down') {
    jupLastGood = { at: Date.now(), data: out }
    return { data: out, health }
  }
  if (jupLastGood && Date.now() - jupLastGood.at < JUP_LAST_GOOD_MS) {
    return { data: jupLastGood.data, health: 'partial' } // stale but present
  }
  return { data: out, health }
}

export type Perps = Record<string, [mark: number | null, index: number | null, fundingRate: number | null]>
async function fetchPerps(): Promise<Fetched<Perps>> {
  const out: Perps = {}
  let failed = 0
  try {
    const d = await getJson('https://futures.kraken.com/derivatives/api/v3/tickers')
    for (const x of d?.tickers ?? []) {
      if (typeof x.symbol === 'string' && x.symbol.startsWith('PF_') && !x.suspended) {
        out[x.symbol] = [
          x.markPrice != null ? Number(x.markPrice) : null,
          x.indexPrice != null ? Number(x.indexPrice) : null,
          x.fundingRate != null ? Number(x.fundingRate) : null,
        ]
      }
    }
  } catch {
    failed = 1
  }
  return { data: out, health: healthOf(failed, 1, Object.keys(out).length) }
}

// ---- the snapshot ----
// feed (optional) = live WS state from src/lib/feed; venues covered by a fresh
// feed skip their REST fetch entirely. No feed / stale feed → REST fallback.
export async function computeSnapshot(feed?: import('./feed').FeedRead): Promise<Snapshot> {
  const entries = Object.entries(NAMES)
  const kpairs = entries.map(([, e]) => e.kraken_spot).filter((x): x is string => !!x)
  const mints = entries.map(([, e]) => e.mint).filter((x): x is string => !!x)

  const [kf, bf, jf, pf] = await Promise.all([
    feed?.kraken ? null : fetchKrakenSpot(kpairs),
    feed?.bybit ? null : fetchBybit(),
    fetchJupiter(mints),
    fetchPerps(),
  ])

  const kd = feed?.kraken ?? kf!.data
  const bd = feed?.bybit ?? bf!.data
  const now = Date.now()
  const ts = new Date(now).toISOString().replace(/\.\d+Z$/, 'Z')
  const rows = buildRows(entries, kd, bd, jf.data, pf.data, now, feed?.bybitPerps ?? {})
  if (feed?.books) decorateBookNet(rows, feed.books)

  const logged = rows.filter(
    (r) =>
      r.spot_spread_pct != null ||
      (r.perp_mark != null && r.spots >= 1) ||
      (r.has_nav && r.spots >= 1),
  )
  const hasBybitPerps = Object.keys(feed?.bybitPerps ?? {}).length > 0
  return {
    ts,
    rows,
    venues: {
      kraken: feed?.kraken ? { health: 'ok', mode: 'ws' } : { health: kf!.health, mode: 'rest' },
      bybit: feed?.bybit ? { health: 'ok', mode: 'ws' } : { health: bf!.health, mode: 'rest' },
      jupiter: { health: jf.health, mode: 'rest' },
      perps: { health: pf.health, mode: 'rest' },
      bybitPerps: { health: hasBybitPerps ? 'ok' : 'down', mode: 'ws' },
    },
    stats: {
      names: rows.length,
      logged: logged.length,
      capturable: rows.filter((r) => r.capturable).length,
      // carries = union of Kraken and Bybit carry signals
      carries: rows.filter((r) => r.funding_carry || r.bybit_funding_carry).length,
      dfunds: rows.filter(
        (r) => r.fund_diff_pct != null && Math.abs(r.fund_diff_pct) >= FUNDING_THR,
      ).length,
    },
  }
}

// Full-universe NET for K↔B routes from the in-memory books — no candidate
// rationing when the feeds are live. J-leg routes stay quote-rationed in
// depth.ts (Jupiter has no book to hold).
function decorateBookNet(
  rows: Row[],
  books: { K: Map<string, import('./feed/book').Book>; B: Map<string, import('./feed/book').Book> },
) {
  const now = Date.now()
  for (const r of rows) {
    if (!r.spread_route) continue
    const buyV = r.spread_route[0]
    const sellV = r.spread_route[2]
    if (!((buyV === 'K' || buyV === 'B') && (sellV === 'K' || sellV === 'B'))) continue
    const e = NAMES[r.name]
    const bookFor = (v: string) =>
      v === 'K' ? books.K.get(e.kraken_spot ?? '') : books.B.get(e.bybit ?? '')
    const buyLevels = bookLevels(bookFor(buyV), 'buy')
    const sellLevels = bookLevels(bookFor(sellV), 'sell')
    if (!buyLevels || !sellLevels) continue
    const at = (levels: import('./exec').Level[]) =>
      Object.fromEntries(CLIP_SIZES.map((s) => [s, walkBook(levels, s)]))
    const fee = (TAKER_FEE_PCT[buyV] ?? 0) + (TAKER_FEE_PCT[sellV] ?? 0)
    r.refined = { at: now, quotes: quotesFromLegs(at(buyLevels), at(sellLevels), fee) }
    const q = r.refined.quotes.find((x) => x.size === DEFAULT_CLIP)
    r.capturable = q?.net_pct != null && q.net_pct > 0 && !r.thin
  }
}

// Pure per-name compute, split from the fetching so the ported math is unit-testable.
export function buildRows(
  entries: Array<[string, UnivEntry]>,
  kd: KSpot,
  bd: Bybit,
  jd: Jup,
  pd: Perps,
  now: number,
  bp: BybitPerpMap = {},
): Row[] {
  const rows: Row[] = []

  // newest Solana slot seen in this price sweep = "now" for feed-age math
  const SLOT_SECS = 0.4
  let maxBlock: number | null = null
  for (const j of Object.values(jd)) {
    if (j.block != null && (maxBlock == null || j.block > maxBlock)) maxBlock = j.block
  }

  for (const [name, e] of entries) {
    const spots: Record<string, { mid: number; vol: number; bid: number; ask: number }> = {}
    if (e.kraken_spot && kd[e.kraken_spot]) {
      const [b, a, vb] = kd[e.kraken_spot]
      const mid = (b + a) / 2
      spots.K = { mid, vol: vb * mid, bid: b, ask: a }
    }
    if (e.bybit && bd[e.bybit]) {
      const [b, a, turn] = bd[e.bybit]
      spots.B = { mid: (b + a) / 2, vol: turn, bid: b, ask: a }
    }
    const jrec = e.mint ? jd[e.mint] : undefined
    if (jrec && jrec.px != null && (e.jup_liq ?? 0) >= MIN_JUP_LIQ) {
      // Jupiter's aggregated price has no book — treat it as both sides.
      spots.J = { mid: jrec.px, vol: e.jup_liq ?? 0, bid: jrec.px, ask: jrec.px }
    }

    const prices: Record<string, number> = {}
    for (const k of Object.keys(spots)) prices[k] = spots[k].mid
    const priceVals = Object.values(prices)

    // spread with outlier guard (venue selection stays on mids, as in monitor.py)
    let spread_pct: number | null = null
    let exec_spread_pct: number | null = null
    let spread_route: string | null = null
    let spread_min_vol: number | null = null
    if (priceVals.length >= 2) {
      const med = median(priceVals)
      const kept = Object.entries(prices).filter(
        ([, v]) => med && Math.abs(v - med) / med <= SANE_DEV,
      )
      if (kept.length >= 2) {
        let lo = kept[0]
        let hi = kept[0]
        for (const kv of kept) {
          if (kv[1] < lo[1]) lo = kv
          if (kv[1] > hi[1]) hi = kv
        }
        if (lo[1] > 0) {
          spread_pct = ((hi[1] - lo[1]) / lo[1]) * 100
          spread_route = `${lo[0]}>${hi[0]}`
          spread_min_vol = Math.min(spots[lo[0]].vol, spots[hi[0]].vol)
          // What crossing both books actually pays: buy at the cheap venue's ask,
          // sell at the rich venue's bid. Negative = the mid gap is inside the books.
          const buyAsk = spots[lo[0]].ask
          const sellBid = spots[hi[0]].bid
          if (buyAsk > 0) exec_spread_pct = ((sellBid - buyAsk) / buyAsk) * 100
        }
      }
    }

    // NAV (underlying share) — ref = Kraken price else median of prices
    let nav: number | null = null
    let nav_gap_pct: number | null = null
    let nav_stale: 0 | 1 = 0
    if (jrec && jrec.nav) {
      nav = jrec.nav
      const ref = prices.K || (priceVals.length ? median(priceVals) : null)
      if (ref) {
        const g = ((ref - nav) / nav) * 100
        nav_gap_pct = Math.abs(g) <= NAV_SANE_MAX ? g : null
      }
      if (jrec.nav_ts) {
        const parsed = Date.parse(jrec.nav_ts)
        if (Number.isNaN(parsed)) nav_stale = 1
        else nav_stale = (now - parsed) / 1000 > NAV_STALE_SECS ? 1 : 0
      }
    }

    // funding / basis — basis ref = Kraken price else MIN of prices
    let perp_mark: number | null = null
    let perp_index: number | null = null
    let funding_pct_hr: number | null = null
    let funding_pct_yr: number | null = null
    let basis_pct: number | null = null
    if (e.perp && pd[e.perp]) {
      const [mark, index, fabs] = pd[e.perp]
      perp_mark = mark
      perp_index = index
      if (fabs != null && index) {
        funding_pct_hr = (fabs / index) * 100
        funding_pct_yr = funding_pct_hr * FUNDING_PERIODS_PER_YEAR
      }
      const ref = prices.K || (priceVals.length ? Math.min(...priceVals) : null)
      if (mark != null && ref) basis_pct = ((mark - ref) / ref) * 100
    }

    const nav_xcheck_pct =
      nav != null && perp_index ? ((nav - perp_index) / perp_index) * 100 : null

    // Bybit stock perp leg — plain-ticker symbols must pass the same-stock
    // price check (vs Kraken perp index, NAV, or spot) or they're a crypto
    // name collision and get dropped.
    let bybit_perp_mark: number | null = null
    let bybit_funding_pct_yr: number | null = null
    let bybit_basis_pct: number | null = null
    const bpt = bp[name]
    if (bpt) {
      const stockRef = perp_index ?? nav ?? (priceVals.length ? median(priceVals) : null)
      if (isSameStock(bpt.mark, stockRef)) {
        bybit_perp_mark = bpt.mark
        bybit_funding_pct_yr = bybitFundingYrPct(bpt.fundingRate, bpt.fundingIntervalMin)
        const bmid = prices.B ?? null
        if (bpt.mark != null && bmid) bybit_basis_pct = ((bpt.mark - bmid) / bmid) * 100
      }
    }

    const legs =
      (e.kraken_spot ? 1 : 0) + (e.bybit ? 1 : 0) + (e.perp ? 1 : 0) + ('J' in spots ? 1 : 0)

    // display helpers (mirror print_table)
    const thin =
      spread_pct != null && (spread_min_vol == null || spread_min_vol < MIN_VOL_USD)
    // Diverges from monitor.py on purpose: capturable gates on the EXECUTABLE
    // spread (cross both books), not the mid gap. TODO port back to monitor.py.
    const capturable = exec_spread_pct != null && exec_spread_pct >= SPREAD_THR && !thin
    const suspect = nav_xcheck_pct != null && Math.abs(nav_xcheck_pct) > NAV_XCHECK_TOL
    let nav_mark: Row['nav_mark'] = ''
    if (nav_gap_pct != null) {
      nav_mark = nav_stale ? '*' : suspect ? '?' : nav_xcheck_pct != null ? '=' : ' '
    }
    const funding_carry = funding_pct_yr != null && Math.abs(funding_pct_yr) >= FUNDING_THR
    const bybit_funding_carry =
      bybit_funding_pct_yr != null && Math.abs(bybit_funding_pct_yr) >= FUNDING_THR
    const fund_diff_pct =
      funding_pct_yr != null && bybit_funding_pct_yr != null
        ? funding_pct_yr - bybit_funding_pct_yr
        : null
    const wrap_gap_pct =
      prices.J != null && nav != null && nav > 0 ? ((prices.J - nav) / nav) * 100 : null
    const jup_px_age_s =
      jrec?.block != null && maxBlock != null ? (maxBlock - jrec.block) * SLOT_SECS : null

    rows.push({
      name,
      kraken: prices.K ?? null,
      bybit: prices.B ?? null,
      jupiter: prices.J ?? null,
      spot_spread_pct: spread_pct,
      exec_spread_pct,
      spread_route,
      spread_min_vol,
      nav,
      nav_gap_pct,
      nav_stale,
      nav_xcheck_pct,
      perp_mark,
      perp_index,
      funding_pct_hr,
      funding_pct_yr,
      basis_pct,
      legs,
      spots: Object.keys(spots).length,
      has_nav: nav != null,
      thin,
      capturable,
      nav_mark,
      funding_carry,
      refined: null, // stage-2 depth refinement fills this in for top candidates
      wrap: null, // xStock↔Ondo refinement fills this in for top NAV gaps
      bybit_perp_mark,
      bybit_funding_pct_yr,
      bybit_basis_pct,
      bybit_funding_carry,
      fund_diff_pct,
      wrap_gap_pct,
      has_ondo: e.ondo_mint != null,
      jup_px_age_s,
    })
  }

  return rows
}
