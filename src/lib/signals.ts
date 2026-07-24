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
  wrap: { route: string; net_pct: number | null } | null
}

type Entry = {
  capturableSince?: number
  route?: string
  carrySince?: number
  carrySign?: 1 | -1
  wrapSince?: number
  wrapRoute?: string
}
export type SignalState = Map<string, Entry>

export type Streaks = {
  capturable_since: number | null
  carry_since: number | null
  wrap_since: number | null
}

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

    if (s.capturableSince != null || s.carrySince != null || s.wrapSince != null)
      state.set(r.name, s)
    else state.delete(r.name)
    out.set(r.name, {
      capturable_since: s.capturableSince ?? null,
      carry_since: s.carrySince ?? null,
      wrap_since: s.wrapSince ?? null,
    })
  }
  // names that vanished from the snapshot lose their streaks
  for (const k of [...state.keys()]) if (!seen.has(k)) state.delete(k)
  return out
}
