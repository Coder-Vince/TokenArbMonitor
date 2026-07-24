import { describe, expect, it } from 'vitest'
import { trackSignals } from './signals'
import type { SignalRow, SignalState } from './signals'

const sig = (o: Partial<SignalRow>): SignalRow => ({
  name: 'TESTx',
  capturable: false,
  spread_route: null,
  funding_carry: false,
  funding_pct_yr: null,
  bybit_funding_carry: false,
  bybit_funding_pct_yr: null,
  fund_diff_pct: null,
  wrap: null,
  ...o,
})

describe('capturable streaks', () => {
  it('starts on appearance, holds across polls, clears on absence', () => {
    const state: SignalState = new Map()
    const live = sig({ capturable: true, spread_route: 'K>B' })

    let out = trackSignals([live], 1_000, state)
    expect(out.get('TESTx')!.capturable_since).toBe(1_000)

    out = trackSignals([live], 9_000, state)
    expect(out.get('TESTx')!.capturable_since).toBe(1_000) // held

    out = trackSignals([sig({})], 17_000, state)
    expect(out.get('TESTx')!.capturable_since).toBeNull() // cleared

    out = trackSignals([live], 25_000, state)
    expect(out.get('TESTx')!.capturable_since).toBe(25_000) // restarted, not resumed
  })

  it('restarts the clock when the route flips', () => {
    const state: SignalState = new Map()
    trackSignals([sig({ capturable: true, spread_route: 'K>B' })], 1_000, state)
    const out = trackSignals([sig({ capturable: true, spread_route: 'B>K' })], 9_000, state)
    expect(out.get('TESTx')!.capturable_since).toBe(9_000)
  })
})

describe('carry streaks', () => {
  it('holds while funding keeps its sign, restarts on flip', () => {
    const state: SignalState = new Map()
    trackSignals([sig({ funding_carry: true, funding_pct_yr: 20 })], 1_000, state)
    let out = trackSignals([sig({ funding_carry: true, funding_pct_yr: 25 })], 9_000, state)
    expect(out.get('TESTx')!.carry_since).toBe(1_000) // magnitude change is fine

    out = trackSignals([sig({ funding_carry: true, funding_pct_yr: -20 })], 17_000, state)
    expect(out.get('TESTx')!.carry_since).toBe(17_000) // sign flip = new trade
  })
})

describe('bybit carry & ΔFUND streaks', () => {
  it('bybit carry holds on magnitude change, restarts on sign flip', () => {
    const state: SignalState = new Map()
    trackSignals([sig({ bybit_funding_carry: true, bybit_funding_pct_yr: 15 })], 1_000, state)
    let out = trackSignals(
      [sig({ bybit_funding_carry: true, bybit_funding_pct_yr: 30 })],
      9_000,
      state,
    )
    expect(out.get('TESTx')!.bybit_carry_since).toBe(1_000)
    out = trackSignals(
      [sig({ bybit_funding_carry: true, bybit_funding_pct_yr: -15 })],
      17_000,
      state,
    )
    expect(out.get('TESTx')!.bybit_carry_since).toBe(17_000)
  })

  it('ΔFUND streak needs ≥10%/yr, clears below, restarts on sign flip', () => {
    const state: SignalState = new Map()
    let out = trackSignals([sig({ fund_diff_pct: 12 })], 1_000, state)
    expect(out.get('TESTx')!.fund_diff_since).toBe(1_000)
    out = trackSignals([sig({ fund_diff_pct: 11 })], 9_000, state)
    expect(out.get('TESTx')!.fund_diff_since).toBe(1_000) // held
    out = trackSignals([sig({ fund_diff_pct: -14 })], 17_000, state)
    expect(out.get('TESTx')!.fund_diff_since).toBe(17_000) // flip
    out = trackSignals([sig({ fund_diff_pct: 4 })], 25_000, state)
    expect(out.get('TESTx')!.fund_diff_since).toBeNull() // below threshold
  })
})

describe('wrap streaks', () => {
  it('starts on net>0, holds, restarts on direction flip, clears when net ≤ 0', () => {
    const state: SignalState = new Map()
    let out = trackSignals([sig({ wrap: { route: 'x>on', net_pct: 0.4 } })], 1_000, state)
    expect(out.get('TESTx')!.wrap_since).toBe(1_000)

    out = trackSignals([sig({ wrap: { route: 'x>on', net_pct: 0.2 } })], 9_000, state)
    expect(out.get('TESTx')!.wrap_since).toBe(1_000) // held across magnitude change

    out = trackSignals([sig({ wrap: { route: 'on>x', net_pct: 0.3 } })], 17_000, state)
    expect(out.get('TESTx')!.wrap_since).toBe(17_000) // direction flip = new trade

    out = trackSignals([sig({ wrap: { route: 'on>x', net_pct: -0.1 } })], 25_000, state)
    expect(out.get('TESTx')!.wrap_since).toBeNull() // net went negative
  })
})

it('a name that vanishes from the snapshot loses its streak', () => {
  const state: SignalState = new Map()
  trackSignals([sig({ capturable: true, spread_route: 'K>B' })], 1_000, state)
  trackSignals([sig({ name: 'OTHERx' })], 9_000, state) // TESTx gone this poll
  const out = trackSignals([sig({ capturable: true, spread_route: 'K>B' })], 17_000, state)
  expect(out.get('TESTx')!.capturable_since).toBe(17_000)
})
