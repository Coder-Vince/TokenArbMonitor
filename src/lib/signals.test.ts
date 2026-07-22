import { describe, expect, it } from 'vitest'
import { trackSignals } from './signals'
import type { SignalRow, SignalState } from './signals'

const sig = (o: Partial<SignalRow>): SignalRow => ({
  name: 'TESTx',
  capturable: false,
  spread_route: null,
  funding_carry: false,
  funding_pct_yr: null,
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

it('a name that vanishes from the snapshot loses its streak', () => {
  const state: SignalState = new Map()
  trackSignals([sig({ capturable: true, spread_route: 'K>B' })], 1_000, state)
  trackSignals([sig({ name: 'OTHERx' })], 9_000, state) // TESTx gone this poll
  const out = trackSignals([sig({ capturable: true, spread_route: 'K>B' })], 17_000, state)
  expect(out.get('TESTx')!.capturable_since).toBe(17_000)
})
