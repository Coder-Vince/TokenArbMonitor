// Server-side port of ~/Code/TokenArb/monitor.py `snapshot()`.
// Fetches 4 venues + NAV, computes cross-venue spread / funding / NAV drift.
// Runs only in the server (API route) — no CORS, UA header works.
import universeData from '@/data/universe.json'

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
}
const NAMES = (universeData as { names: Record<string, UnivEntry> }).names

// Per-venue fetch health, surfaced in the header. 'partial' = some chunks of a
// chunked fetch failed; 'down' = everything failed or zero rows parsed (geo-
// blocks sometimes return 200 with an empty list, so empty counts as down).
export type Health = 'ok' | 'partial' | 'down'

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
}

export type Snapshot = {
  ts: string
  rows: Row[]
  venues: { kraken: Health; bybit: Health; jupiter: Health; perps: Health }
  stats: { names: number; logged: number; capturable: number; carries: number }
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
async function getJson(url: string): Promise<any> {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), 15_000)
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: ctrl.signal })
    // A geo-block (403/451) or outage must throw, never parse as data.
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
    return await res.json()
  } finally {
    clearTimeout(t)
  }
}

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

export type Jup = Record<string, { px: number | null; nav: number | null; nav_ts: string | null }>
async function fetchJupiter(mints: string[]): Promise<Fetched<Jup>> {
  const out: Jup = {}
  const groups = chunk(mints, 50)
  let failed = 0
  await Promise.all(
    groups.map(async (grp) => {
      try {
        const d = await getJson(`https://lite-api.jup.ag/price/v3?ids=${grp.join(',')}`)
        for (const mint of Object.keys(d ?? {})) {
          const v = d[mint]
          if (!v) continue
          const sd = v.stockData ?? {}
          out[mint] = {
            px: v.usdPrice != null ? Number(v.usdPrice) : null,
            nav: sd.price != null ? Number(sd.price) : null,
            nav_ts: sd.updatedAt ?? null,
          }
        }
      } catch {
        failed++
      }
    }),
  )
  return { data: out, health: healthOf(failed, groups.length, Object.keys(out).length) }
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
export async function computeSnapshot(): Promise<Snapshot> {
  const entries = Object.entries(NAMES)
  const kpairs = entries.map(([, e]) => e.kraken_spot).filter((x): x is string => !!x)
  const mints = entries.map(([, e]) => e.mint).filter((x): x is string => !!x)

  const [kf, bf, jf, pf] = await Promise.all([
    fetchKrakenSpot(kpairs),
    fetchBybit(),
    fetchJupiter(mints),
    fetchPerps(),
  ])

  const now = Date.now()
  const ts = new Date(now).toISOString().replace(/\.\d+Z$/, 'Z')
  const rows = buildRows(entries, kf.data, bf.data, jf.data, pf.data, now)

  const logged = rows.filter(
    (r) =>
      r.spot_spread_pct != null ||
      (r.perp_mark != null && r.spots >= 1) ||
      (r.has_nav && r.spots >= 1),
  )
  return {
    ts,
    rows,
    venues: { kraken: kf.health, bybit: bf.health, jupiter: jf.health, perps: pf.health },
    stats: {
      names: rows.length,
      logged: logged.length,
      capturable: rows.filter((r) => r.capturable).length,
      carries: rows.filter((r) => r.funding_carry).length,
    },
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
): Row[] {
  const rows: Row[] = []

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
    })
  }

  return rows
}
