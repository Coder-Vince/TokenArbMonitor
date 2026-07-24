import { createServerFn } from '@tanstack/react-start'
import { computeSnapshot, NAMES } from './snapshot'
import type { Row, Snapshot } from './snapshot'
import { applyRefinement, applyWrap, refineCandidates, refineWrappers } from './depth'
import { readFeeds, startFeeds } from './feed'
import { trackSignals } from './signals'
import type { SignalState } from './signals'

// Rows decorated with signal streaks (epoch ms since a signal has been
// continuously present, null when absent).
export type LiveRow = Row & {
  capturable_since: number | null
  carry_since: number | null
  bybit_carry_since: number | null
  fund_diff_since: number | null
  wrap_since: number | null
}
export type LiveSnapshot = Omit<Snapshot, 'rows' | 'stats'> & {
  rows: LiveRow[]
  stats: Snapshot['stats'] & { wraps: number }
}

// ~8s server-side cache so multiple browser tabs don't multiply venue API calls.
const TTL_MS = 8_000
let cache: { at: number; data: LiveSnapshot } | null = null
let inflight: Promise<LiveSnapshot> | null = null
// Streaks live as long as the process — reset on Fly sleep/restart, fine for a monitor.
const signalState: SignalState = new Map()

async function compute(): Promise<LiveSnapshot> {
  // Live WS feeds (idempotent start; HMR-guarded). Cold/stale feeds → the
  // snapshot falls back to REST per venue.
  const feed = readFeeds(startFeeds())
  const snap = await computeSnapshot(feed)
  // Stage 2: K↔B routes are already book-refined inside computeSnapshot when
  // feeds are live; refineCandidates handles J-leg routes (quotes) and the
  // REST-depth path when feeds are cold. Streaks run after, so they track the
  // refined definitions.
  const [refined, wraps] = await Promise.all([
    refineCandidates(snap.rows, NAMES, feed.books ?? undefined),
    refineWrappers(snap.rows, NAMES),
  ])
  const rowsRefined = applyWrap(applyRefinement(snap.rows, refined), wraps)
  const streaks = trackSignals(rowsRefined, Date.now(), signalState)
  const rows: LiveRow[] = rowsRefined.map((r) => ({
    ...r,
    ...(streaks.get(r.name) ?? {
      capturable_since: null,
      carry_since: null,
      bybit_carry_since: null,
      fund_diff_since: null,
      wrap_since: null,
    }),
  }))
  const stats = {
    ...snap.stats,
    capturable: rows.filter((r) => r.capturable).length,
    wraps: rows.filter((r) => r.wrap != null && r.wrap.net_pct != null && r.wrap.net_pct > 0)
      .length,
  }
  return { ...snap, rows, stats }
}

async function getCached(): Promise<LiveSnapshot> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.data
  if (inflight) return inflight
  inflight = compute()
    .then((data) => {
      cache = { at: Date.now(), data }
      return data
    })
    .finally(() => {
      inflight = null
    })
  return inflight
}

export const getSnapshot = createServerFn({ method: 'GET' }).handler(() => getCached())
