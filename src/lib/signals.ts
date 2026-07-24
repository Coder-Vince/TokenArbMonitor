// Signal streaks: how long a signal has been continuously present, so a
// one-poll mirage doesn't look like a 10-minute persistent opportunity.
// Pure — the caller (snapshot.fn.ts) owns the module-level state Map, which
// lives as long as the server process (resets on Fly sleep/restart; fine for
// a monitor).

// The only Row fields the tracker reads — keeps tests free of full Row fixtures.
export type SignalRow = {
  name: string
  capturable: boolean
  spread_route: string | null
  funding_carry: boolean
  funding_pct_yr: number | null
  bybit_funding_carry: boolean
  bybit_funding_pct_yr: number | null
  fund_diff_pct: number | null
  wrap: { route: string; net_pct: number | null } | null
}

type Entry = {
  capturableSince?: number
  route?: string
  carrySince?: number
  carrySign?: 1 | -1
  bybitCarrySince?: number
  bybitCarrySign?: 1 | -1
  diffSince?: number
  diffSign?: 1 | -1
  wrapSince?: number
  wrapRoute?: string
}
export type SignalState = Map<string, Entry>

export type Streaks = {
  capturable_since: number | null
  carry_since: number | null
  bybit_carry_since: number | null
  fund_diff_since: number | null
  wrap_since: number | null
}

// ΔFUND only counts as a signal at the same threshold as a single-venue carry
const DIFF_THR = 10

export function trackSignals(
  rows: SignalRow[],
  nowMs: number,
  state: SignalState,
): Map<string, Streaks> {
  const out = new Map<string, Streaks>()
  const seen = new Set<string>()
  for (const r of rows) {
    seen.add(r.name)
    const s: Entry = state.get(r.name) ?? {}

    // capturable: a flipped route (K>B → B>K) is a new signal, restart the clock
    if (r.capturable && r.spread_route) {
      if (s.capturableSince == null || s.route !== r.spread_route) {
        s.capturableSince = nowMs
        s.route = r.spread_route
      }
    } else {
      delete s.capturableSince
      delete s.route
    }

    // carry: funding that flips sign is a different trade, restart the clock
    if (r.funding_carry && r.funding_pct_yr != null) {
      const sign: 1 | -1 = r.funding_pct_yr > 0 ? 1 : -1
      if (s.carrySince == null || s.carrySign !== sign) {
        s.carrySince = nowMs
        s.carrySign = sign
      }
    } else {
      delete s.carrySince
      delete s.carrySign
    }

    // bybit carry: same sign-flip rule as the Kraken one
    if (r.bybit_funding_carry && r.bybit_funding_pct_yr != null) {
      const sign: 1 | -1 = r.bybit_funding_pct_yr > 0 ? 1 : -1
      if (s.bybitCarrySince == null || s.bybitCarrySign !== sign) {
        s.bybitCarrySince = nowMs
        s.bybitCarrySign = sign
      }
    } else {
      delete s.bybitCarrySince
      delete s.bybitCarrySign
    }

    // funding differential: receive-on-one/pay-on-other; sign flip = new trade
    if (r.fund_diff_pct != null && Math.abs(r.fund_diff_pct) >= DIFF_THR) {
      const sign: 1 | -1 = r.fund_diff_pct > 0 ? 1 : -1
      if (s.diffSince == null || s.diffSign !== sign) {
        s.diffSince = nowMs
        s.diffSign = sign
      }
    } else {
      delete s.diffSince
      delete s.diffSign
    }

    // wrap: net-positive xStock↔Ondo spread; a flipped direction restarts
    if (r.wrap && r.wrap.net_pct != null && r.wrap.net_pct > 0) {
      if (s.wrapSince == null || s.wrapRoute !== r.wrap.route) {
        s.wrapSince = nowMs
        s.wrapRoute = r.wrap.route
      }
    } else {
      delete s.wrapSince
      delete s.wrapRoute
    }

    if (
      s.capturableSince != null ||
      s.carrySince != null ||
      s.bybitCarrySince != null ||
      s.diffSince != null ||
      s.wrapSince != null
    )
      state.set(r.name, s)
    else state.delete(r.name)
    out.set(r.name, {
      capturable_since: s.capturableSince ?? null,
      carry_since: s.carrySince ?? null,
      bybit_carry_since: s.bybitCarrySince ?? null,
      fund_diff_since: s.diffSince ?? null,
      wrap_since: s.wrapSince ?? null,
    })
  }
  // names that vanished from the snapshot lose their streaks
  for (const k of [...state.keys()]) if (!seen.has(k)) state.delete(k)
  return out
}
