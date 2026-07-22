import { createServerFn } from '@tanstack/react-start'
import { computeSnapshot } from './snapshot'
import type { Snapshot } from './snapshot'

// ~8s server-side cache so multiple browser tabs don't multiply venue API calls.
const TTL_MS = 8_000
let cache: { at: number; data: Snapshot } | null = null
let inflight: Promise<Snapshot> | null = null

async function getCached(): Promise<Snapshot> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.data
  if (inflight) return inflight
  inflight = computeSnapshot()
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
