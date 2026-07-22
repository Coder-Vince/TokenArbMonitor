import { createServerFn } from '@tanstack/react-start'
import { computeSnapshot } from './snapshot'
import type { Row, Snapshot } from './snapshot'
import { trackSignals } from './signals'
import type { SignalState } from './signals'

// Rows decorated with signal streaks (epoch ms since a signal has been
// continuously present, null when absent). Computed here, not in snapshot.ts,
// so snapshot.ts stays a pure port of monitor.py.
export type LiveRow = Row & { capturable_since: number | null; carry_since: number | null }
export type LiveSnapshot = Omit<Snapshot, 'rows'> & { rows: LiveRow[] }

// ~8s server-side cache so multiple browser tabs don't multiply venue API calls.
const TTL_MS = 8_000
let cache: { at: number; data: LiveSnapshot } | null = null
let inflight: Promise<LiveSnapshot> | null = null
// Streaks live as long as the process — reset on Fly sleep/restart, fine for a monitor.
const signalState: SignalState = new Map()

async function compute(): Promise<LiveSnapshot> {
  const snap = await computeSnapshot()
  const streaks = trackSignals(snap.rows, Date.now(), signalState)
  const rows: LiveRow[] = snap.rows.map((r) => ({
    ...r,
    ...(streaks.get(r.name) ?? { capturable_since: null, carry_since: null }),
  }))
  return { ...snap, rows }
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
