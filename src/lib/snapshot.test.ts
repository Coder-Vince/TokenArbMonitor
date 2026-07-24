import { describe, expect, it } from 'vitest'
import { buildRows } from './snapshot'
import type { Bybit, Jup, KSpot, Perps, UnivEntry } from './snapshot'

// buildRows is the unit-testable half of the monitor.py port — these fixtures
// pin the math so silent divergence from the Python collector shows up in CI.

const NOW = 1_700_000_000_000
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString()

const entry = (o: Partial<UnivEntry>): UnivEntry => ({
  kraken_spot: null,
  mint: null,
  jup_liq: null,
  bybit: null,
  perp: null,
  ...o,
})

const NONE: { k: KSpot; b: Bybit; j: Jup; p: Perps } = { k: {}, b: {}, j: {}, p: {} }

function run(e: UnivEntry, d: Partial<typeof NONE>) {
  const rows = buildRows([['TESTx', e]], d.k ?? {}, d.b ?? {}, d.j ?? {}, d.p ?? {}, NOW)
  return rows[0]
}

describe('spread & route', () => {
  it('computes mid spread, route lo>hi, and executable spread', () => {
    const r = run(entry({ kraken_spot: 'TESTxUSD', bybit: 'TESTXUSDT' }), {
      // K mid 100 ($60k vol), B mid 103 ($50k) → buy K, sell B
      k: { TESTxUSD: [99.5, 100.5, 600] },
      b: { TESTXUSDT: [102.5, 103.5, 50_000] },
    })
    expect(r.spot_spread_pct).toBeCloseTo(3.0, 6)
    expect(r.spread_route).toBe('K>B')
    expect(r.spread_min_vol).toBe(50_000)
    // exec: buy at K's ask 100.5, sell at B's bid 102.5
    expect(r.exec_spread_pct).toBeCloseTo(((102.5 - 100.5) / 100.5) * 100, 6)
    expect(r.thin).toBe(false)
    expect(r.capturable).toBe(true)
  })

  it('exec goes negative when the mid gap sits inside the books', () => {
    const r = run(entry({ kraken_spot: 'TESTxUSD', bybit: 'TESTXUSDT' }), {
      k: { TESTxUSD: [99, 101, 600] }, // mid 100
      b: { TESTXUSDT: [100.2, 101.8, 60_000] }, // mid 101
    })
    expect(r.spot_spread_pct).toBeCloseTo(1.0, 6)
    expect(r.exec_spread_pct).toBeCloseTo(((100.2 - 101) / 101) * 100, 6)
    expect(r.exec_spread_pct!).toBeLessThan(0)
    expect(r.capturable).toBe(false)
  })

  it('capturable gates on exec, not mid (divergence from monitor.py)', () => {
    const r = run(entry({ kraken_spot: 'TESTxUSD', bybit: 'TESTXUSDT' }), {
      k: { TESTxUSD: [99.9, 100.2, 300] }, // mid 100.05, vol ≈ $30k
      b: { TESTXUSDT: [100.5, 100.9, 60_000] }, // mid 100.7
    })
    expect(r.spot_spread_pct!).toBeGreaterThanOrEqual(0.5) // mid says capturable…
    expect(r.exec_spread_pct!).toBeCloseTo(((100.5 - 100.2) / 100.2) * 100, 6)
    expect(r.exec_spread_pct!).toBeLessThan(0.5) // …exec says no
    expect(r.thin).toBe(false)
    expect(r.capturable).toBe(false)
  })

  it('drops a venue >8% off the median (outlier guard)', () => {
    const r = run(
      entry({ kraken_spot: 'TESTxUSD', bybit: 'TESTXUSDT', mint: 'MintX', jup_liq: 50_000 }),
      {
        k: { TESTxUSD: [99.5, 100.5, 600] }, // mid 100
        b: { TESTXUSDT: [100.5, 101.5, 60_000] }, // mid 101
        j: { MintX: { px: 150, nav: null, nav_ts: null } }, // 48% off median → dropped
      },
    )
    expect(r.spread_route).toBe('K>B') // not K>J
    expect(r.spot_spread_pct).toBeCloseTo(1.0, 6)
  })

  it('flags thin when the thinnest leg is under $25k/24h', () => {
    const r = run(entry({ kraken_spot: 'TESTxUSD', bybit: 'TESTXUSDT' }), {
      k: { TESTxUSD: [99, 101, 10] }, // mid 100, vol only $1k
      b: { TESTXUSDT: [105.5, 106.5, 60_000] }, // mid 106
    })
    expect(r.spot_spread_pct).toBeCloseTo(6.0, 6)
    expect(r.exec_spread_pct!).toBeGreaterThanOrEqual(0.5)
    expect(r.thin).toBe(true)
    expect(r.capturable).toBe(false)
  })
})

describe('NAV', () => {
  const base = entry({ kraken_spot: 'TESTxUSD', mint: 'MintX', jup_liq: 0 })
  const k: KSpot = { TESTxUSD: [99.5, 100.5, 600] } // mid (ref) 100

  it('gap vs Kraken ref, cross-confirmed against perp index (=)', () => {
    const r = run({ ...base, perp: 'PF_TESTX' }, {
      k,
      j: { MintX: { px: null, nav: 99, nav_ts: iso(10_000) } },
      p: { PF_TESTX: [null, 99.1, null] }, // index within 0.25% of NAV
    })
    expect(r.nav_gap_pct).toBeCloseTo(((100 - 99) / 99) * 100, 6)
    expect(r.nav_stale).toBe(0)
    expect(r.nav_mark).toBe('=')
  })

  it('marks ? when NAV and perp index disagree', () => {
    const r = run({ ...base, perp: 'PF_TESTX' }, {
      k,
      j: { MintX: { px: null, nav: 99, nav_ts: iso(10_000) } },
      p: { PF_TESTX: [null, 101, null] }, // 1.98% disagreement > 0.25%
    })
    expect(r.nav_mark).toBe('?')
  })

  it('marks * when the oracle is stale (takes precedence)', () => {
    const r = run({ ...base, perp: 'PF_TESTX' }, {
      k,
      j: { MintX: { px: null, nav: 99, nav_ts: iso(400_000) } }, // > 180s old
      p: { PF_TESTX: [null, 101, null] },
    })
    expect(r.nav_stale).toBe(1)
    expect(r.nav_mark).toBe('*')
  })

  it('drops a NAV gap beyond the 8% sanity bound', () => {
    const r = run(base, { k, j: { MintX: { px: null, nav: 90, nav_ts: iso(10_000) } } })
    expect(r.nav).toBe(90)
    expect(r.nav_gap_pct).toBeNull() // 11.1% gap = bad print
  })

  it('derives feed age from Solana slots (newest in sweep = now)', () => {
    const rows = buildRows(
      [
        ['LAGGY', entry({ mint: 'MintL', jup_liq: 50_000 })],
        ['FRESH', entry({ mint: 'MintF', jup_liq: 50_000 })],
      ],
      {},
      {},
      {
        MintL: { px: 100, nav: null, nav_ts: null, block: 1_000 }, // 900 slots behind
        MintF: { px: 200, nav: null, nav_ts: null, block: 1_900 },
      },
      {},
      NOW,
    )
    expect(rows[0].jup_px_age_s).toBeCloseTo(900 * 0.4, 9) // 6 minutes stale
    expect(rows[1].jup_px_age_s).toBe(0)
  })

  it('computes wrap_gap_pct from the Jupiter AMM price vs NAV', () => {
    const r = run(
      entry({ mint: 'MintX', jup_liq: 50_000, ondo_mint: 'mO', ondo_decimals: 9 }),
      { j: { MintX: { px: 100, nav: 101, nav_ts: iso(10_000) } } },
    )
    expect(r.wrap_gap_pct).toBeCloseTo(((100 - 101) / 101) * 100, 9)
    expect(r.has_ondo).toBe(true)
  })
})

describe('funding & basis', () => {
  it('annualizes hourly funding ×24×365 and flags carry ≥10%/yr', () => {
    const r = run(entry({ kraken_spot: 'TESTxUSD', perp: 'PF_TESTX' }), {
      k: { TESTxUSD: [99.5, 100.5, 600] }, // ref 100
      p: { PF_TESTX: [100.5, 100, 0.002] },
    })
    expect(r.funding_pct_hr).toBeCloseTo(0.002, 9) // 0.002/100 × 100
    expect(r.funding_pct_yr).toBeCloseTo(0.002 * 24 * 365, 6)
    expect(r.funding_carry).toBe(true)
    expect(r.basis_pct).toBeCloseTo(0.5, 6) // mark 100.5 vs ref 100
  })

  it('no carry below 10%/yr', () => {
    const r = run(entry({ kraken_spot: 'TESTxUSD', perp: 'PF_TESTX' }), {
      k: { TESTxUSD: [99.5, 100.5, 600] },
      p: { PF_TESTX: [100.1, 100, 0.0005] }, // ≈4.4%/yr
    })
    expect(r.funding_carry).toBe(false)
  })

  it('basis ref falls back to MIN of prices when Kraken is absent', () => {
    const r = run(entry({ bybit: 'TESTXUSDT', mint: 'MintX', jup_liq: 50_000, perp: 'PF_TESTX' }), {
      b: { TESTXUSDT: [101.5, 102.5, 60_000] }, // mid 102
      j: { MintX: { px: 100, nav: null, nav_ts: null } },
      p: { PF_TESTX: [101, 100, null] },
    })
    expect(r.basis_pct).toBeCloseTo(1.0, 6) // vs min(102, 100) = 100
    expect(r.spread_route).toBe('J>B')
    // J has no book (bid = ask = px): exec = B bid 101.5 vs J 100
    expect(r.exec_spread_pct).toBeCloseTo(1.5, 6)
  })
})
