import { describe, expect, it } from 'vitest'
import {
  applyRefinement,
  applyWrap,
  effPrice,
  pickCandidates,
  pickWrapCandidates,
  quotesFromLegs,
  walkBook,
  wrapDirection,
  wrapGapPct,
} from './depth'
import type { Level } from './depth'
import type { Refined, Row, UnivEntry, Wrap } from './snapshot'
import { DEFAULT_CLIP } from './clips'

describe('walkBook', () => {
  // 10 @ $100 = $1,000, then 10 @ $102 = $1,020, then 5 @ $110 = $550
  const asks: Level[] = [
    [100, 10],
    [102, 10],
    [110, 5],
  ]

  it('fills inside the first level at its price', () => {
    expect(walkBook(asks, 500)).toBeCloseTo(100, 9)
  })

  it('averages across levels with a partial last fill', () => {
    // $1,500: $1,000 @100 (10 sh) + $500 @102 (4.90196 sh) → 1500 / 14.90196
    expect(walkBook(asks, 1_500)).toBeCloseTo(1_500 / (10 + 500 / 102), 9)
  })

  it('exactly exhausting the book still fills', () => {
    expect(walkBook(asks, 2_570)).toBeCloseTo(2_570 / 25, 9)
  })

  it('returns null when the book cannot fill the size', () => {
    expect(walkBook(asks, 2_571)).toBeNull()
  })

  it('returns null on an empty book and skips junk levels', () => {
    expect(walkBook([], 100)).toBeNull()
    expect(walkBook([[0, 50], [-1, 50]], 100)).toBeNull()
  })
})

describe('quotesFromLegs', () => {
  it('computes exec and subtracts fees per size, null when a leg is missing', () => {
    const buy = { 1_000: 100, 5_000: 101, 25_000: null }
    const sell = { 1_000: 102, 5_000: 102.5, 25_000: 103 }
    const q = quotesFromLegs(buy, sell, 0.35)
    expect(q[0]).toEqual({ size: 1_000, exec_pct: 2, net_pct: 2 - 0.35 })
    expect(q[1].exec_pct).toBeCloseTo(((102.5 - 101) / 101) * 100, 9)
    expect(q[1].net_pct).toBeCloseTo(((102.5 - 101) / 101) * 100 - 0.35, 9)
    expect(q[2]).toEqual({ size: 25_000, exec_pct: null, net_pct: null }) // unfillable buy leg
  })
})

// minimal Row fixture — only fields depth.ts reads, rest defaulted
const rowFix = (o: Partial<Row>): Row => ({
  name: 'TESTx',
  kraken: null,
  bybit: null,
  jupiter: null,
  spot_spread_pct: null,
  exec_spread_pct: null,
  spread_route: null,
  spread_min_vol: null,
  nav: null,
  nav_gap_pct: null,
  nav_stale: 0,
  nav_xcheck_pct: null,
  perp_mark: null,
  perp_index: null,
  funding_pct_hr: null,
  funding_pct_yr: null,
  basis_pct: null,
  legs: 0,
  spots: 0,
  has_nav: false,
  thin: false,
  capturable: false,
  nav_mark: '',
  funding_carry: false,
  refined: null,
  wrap: null,
  bybit_perp_mark: null,
  bybit_funding_pct_yr: null,
  bybit_basis_pct: null,
  bybit_funding_carry: false,
  fund_diff_pct: null,
  wrap_gap_pct: null,
  has_ondo: false,
  jup_px_age_s: null,
  ...o,
})

describe('pickCandidates', () => {
  it('ranks by L1 exec desc, floors at 0.1%, caps at 6', () => {
    const rows = [
      rowFix({ name: 'A', spread_route: 'K>B', exec_spread_pct: 0.05 }), // below floor
      rowFix({ name: 'B', spread_route: 'K>B', exec_spread_pct: 0.8 }),
      rowFix({ name: 'C', spread_route: null, exec_spread_pct: 2.0 }), // no route
      ...[1, 2, 3, 4, 5, 6].map((i) =>
        rowFix({ name: `D${i}`, spread_route: 'J>B', exec_spread_pct: 0.2 + i / 10 }),
      ),
    ]
    const picked = pickCandidates(rows).map((r) => r.name)
    expect(picked).toHaveLength(6)
    expect(picked[0]).toBe('B') // widest first
    expect(picked).not.toContain('A')
    expect(picked).not.toContain('C')
  })
})

describe('wrapper arb helpers', () => {
  it('effPrice handles the three decimal schemes (USDC 6, xStock 8, Ondo 9)', () => {
    // $5,000 USDC (6d) → 15.342180890 AAPLon (9d) → 325.90
    expect(effPrice(5_000_000_000, 15_342_180_890, 9)).toBeCloseTo(325.9, 1)
    // $5,000 USDC (6d) → 14.98844251 AAPLx (8d) → 333.59
    expect(effPrice(5_000_000_000, 1_498_844_251, 8)).toBeCloseTo(333.59, 1)
  })

  it('wrapGapPct is the AMM-vs-NAV gap (Kraken-referenced NAVΔ is irrelevant)', () => {
    expect(wrapGapPct({ jupiter: 100, nav: 101 })).toBeCloseTo(((100 - 101) / 101) * 100, 9)
    expect(wrapGapPct({ jupiter: null, nav: 101 })).toBeNull()
    expect(wrapGapPct({ jupiter: 100, nav: null })).toBeNull()
  })

  it('wrapDirection: AMM below NAV buys the xStock, above NAV buys the Ondo', () => {
    expect(wrapDirection(-0.8)).toBe('x>on')
    expect(wrapDirection(0.8)).toBe('on>x')
  })

  it('pickWrapCandidates gates on the AMM-vs-NAV gap, not nav_gap_pct', () => {
    const entries: Record<string, UnivEntry> = {
      OK: { kraken_spot: null, mint: 'mX', jup_liq: 50_000, bybit: null, perp: null, ondo_mint: 'mO', ondo_decimals: 9 },
      NOMINT: { kraken_spot: null, mint: 'mX', jup_liq: 50_000, bybit: null, perp: null },
      BIG: { kraken_spot: null, mint: 'mX', jup_liq: 50_000, bybit: null, perp: null, ondo_mint: 'mO', ondo_decimals: 9 },
      FLAT: { kraken_spot: null, mint: 'mX', jup_liq: 50_000, bybit: null, perp: null, ondo_mint: 'mO', ondo_decimals: 9 },
    }
    const rows = [
      rowFix({ name: 'OK', jupiter: 100, nav: 101 }), // AMM gap −0.99%
      rowFix({ name: 'NOMINT', jupiter: 100, nav: 102 }), // no ondo listing
      rowFix({ name: 'BIG', jupiter: 100, nav: 101.5 }), // AMM gap −1.48%
      // the AVGO case: Kraken says no gap is fine, but candidacy must ignore
      // nav_gap_pct entirely — and a flat AMM stays out even with a big NAVΔ
      rowFix({ name: 'FLAT', jupiter: 100, nav: 100.1, nav_gap_pct: 1.4 }), // AMM gap −0.1%
    ]
    const picked = pickWrapCandidates(rows, entries).map((r) => r.name)
    expect(picked).toEqual(['BIG', 'OK']) // ranked by |AMM gap|; FLAT below floor
  })

  it('applyWrap decorates without touching capturable', () => {
    const w: Wrap = { at: 1, route: 'x>on', ondo_px: 325, x_quote_px: 324, net_pct: 0.4 }
    const out = applyWrap(
      [rowFix({ name: 'A', capturable: true }), rowFix({ name: 'B' })],
      new Map([['A', w]]),
    )
    expect(out[0].wrap).toBe(w)
    expect(out[0].capturable).toBe(true)
    expect(out[1].wrap).toBeNull()
  })
})

describe('applyRefinement', () => {
  const ref = (net: number | null): Refined => ({
    at: 123,
    quotes: [
      { size: 1_000, exec_pct: 1, net_pct: 0.5 },
      { size: DEFAULT_CLIP, exec_pct: net == null ? null : net + 0.35, net_pct: net },
      { size: 25_000, exec_pct: null, net_pct: null },
    ],
  })

  it('overrides capturable with NET > 0 at DEFAULT_CLIP', () => {
    const rows = [
      rowFix({ name: 'POS', capturable: false }),
      rowFix({ name: 'NEG', capturable: true }),
      rowFix({ name: 'UNFILL', capturable: true }),
      rowFix({ name: 'UNTOUCHED', capturable: true }),
    ]
    const out = applyRefinement(
      rows,
      new Map([
        ['POS', ref(0.2)],
        ['NEG', ref(-0.1)],
        ['UNFILL', ref(null)], // can't fill $5k → not capturable
      ]),
    )
    expect(out[0].capturable).toBe(true)
    expect(out[0].refined).not.toBeNull()
    expect(out[1].capturable).toBe(false)
    expect(out[2].capturable).toBe(false)
    expect(out[3].capturable).toBe(true) // unrefined keeps L1 verdict
    expect(out[3].refined).toBeNull()
  })
})
