import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { SpreadTable } from '@/components/SpreadTable'
import type { View } from '@/components/SpreadTable'
import { getSnapshot } from '@/lib/snapshot.fn'
import { CLIP_SIZES, DEFAULT_CLIP } from '@/lib/clips'
import type { Health, Snapshot, VenueStatus } from '@/lib/snapshot'

export const Route = createFileRoute('/')({ component: Home })

// Tabs ordered by execution viability: what you can actually trade comes first.
const VIEWS: Array<{ id: View; label: string; hint: string }> = [
  { id: 'wrap', label: 'Wrapper', hint: 'xStock ↔ Ondo — same wallet, no transfer leg' },
  { id: 'nav', label: 'NAV', hint: 'token vs underlying share (AP lens)' },
  { id: 'carry', label: 'Carry', hint: 'perp funding — Kraken, Bybit, and the differential' },
  { id: 'all', label: 'All', hint: 'informational wide view (incl. cross-venue spreads)' },
]

// Ticks once a second on its own — kept tiny so it never re-renders the table.
function UpdatedAgo({
  updatedAt,
  isFetching,
  isError,
}: {
  updatedAt: number
  isFetching: boolean
  isError: boolean
}) {
  const [, setTick] = useState(0)
  useEffect(() => {
    const i = setInterval(() => setTick((t) => t + 1), 1_000)
    return () => clearInterval(i)
  }, [])
  if (isError) return <span className="text-rose-400">fetch error — retrying…</span>
  if (!updatedAt) return <>loading…</>
  const ago = Math.round((Date.now() - updatedAt) / 1000)
  const stale = ago > 25
  return (
    <span className={stale ? 'text-amber-400' : 'text-zinc-400'}>
      updated {ago}s ago{isFetching ? ' · refreshing…' : ''}
    </span>
  )
}

// Warns when the feed has gone quiet. Self-ticking like UpdatedAgo so a stalled
// poll never re-renders the table.
function ConnectionBanner({
  lastSuccessAt,
  isError,
}: {
  lastSuccessAt: number
  isError: boolean
}) {
  const [, setTick] = useState(0)
  const mountedAt = useRef(0)
  useEffect(() => {
    mountedAt.current = Date.now()
    const i = setInterval(() => setTick((t) => t + 1), 1_000)
    return () => clearInterval(i)
  }, [])

  if (!isError) return null
  // Before the very first success there is no timestamp to age from — count
  // from mount instead, so a feed that never comes up still trips the banner.
  const since = lastSuccessAt || mountedAt.current
  if (!since) return null
  const secs = Math.round((Date.now() - since) / 1000)
  if (secs < 30) return null

  return (
    <div
      role="alert"
      className="mb-4 flex items-center gap-2 rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-sm text-rose-200"
    >
      <span aria-hidden="true">⚠</span>
      <span>
        <span className="font-semibold">Connection lost</span> — no fresh prices for{' '}
        <span className="tabular-nums">{secs}s</span>. Retrying…{' '}
        <span className="text-rose-300/70">
          Everything below is the last good snapshot, not live.
        </span>
      </span>
    </div>
  )
}

const HELP_VIEWS: Array<{ label: string; body: string }> = [
  {
    label: 'Wrapper',
    body: 'The flagship: two wrappers of the same stock — xStock (Backed, AMM-priced) vs Ondo (RFQ at ~NAV, hedged on real equity markets). AMMΔ is the driver; WNET is what buying the cheap wrapper and selling the rich one nets at $5k, all-in quotes, same wallet on Solana. Wrappers are not fungible: inventory rotation, issuer risk both sides. RFQ deepest in US market hours.',
  },
  {
    label: 'NAV',
    body: 'Token vs the real underlying share, every name with an oracle — the AP/redemption lens. Not directly tradeable without issuer access; the tradeable expression of a NAV gap is the Wrapper tab.',
  },
  {
    label: 'Carry',
    body: 'Perp funding — the same-venue trades: spot vs perp under one margin engine on Kraken (@K) or Bybit (@B), plus the differential (ΔFUND): short the richer-funding perp, long the other — cash-margined both sides, no token ever moves.',
  },
  {
    label: 'All',
    body: 'Informational wide view. Cross-venue spot spreads (SPREAD/EXEC/NET) appear only here — per-trade they are not viable (transfer latency kills them); with pre-positioned inventory they are a rebalancing signal at best.',
  },
]

function HelpPopover() {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onDown)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onDown)
    }
  }, [open])

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label="What do these views mean?"
        className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-sm font-semibold transition-colors focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:outline-none ${
          open
            ? 'bg-zinc-100 text-zinc-900'
            : 'bg-zinc-800/60 text-zinc-400 hover:bg-zinc-700/60 hover:text-zinc-200'
        }`}
      >
        ?
      </button>
      {open && (
        <div className="absolute top-9 left-0 z-20 w-[min(28rem,calc(100vw-2rem))] rounded-lg border border-zinc-700 bg-zinc-900 p-4 text-sm shadow-xl shadow-black/50">
          <p className="mb-3 text-[11px] tracking-wide text-zinc-500 uppercase">
            One table per arb type
          </p>
          <dl className="space-y-2.5">
            {HELP_VIEWS.map((v) => (
              <div key={v.label}>
                <dt className="font-semibold text-zinc-100">{v.label}</dt>
                <dd className="text-zinc-400">{v.body}</dd>
              </div>
            ))}
          </dl>
          <div className="mt-3 space-y-2 border-t border-zinc-800 pt-3 text-zinc-400">
            <p>
              Signal tags show how long a signal has been continuously live (e.g.{' '}
              <span className="text-zinc-300">· 12m</span>) — a spread that persists is real; one
              that flashes for a poll is a mirage.
            </p>
            <p>
              <span className="text-amber-400">NET</span> and{' '}
              <span className="text-amber-400">WNET</span> include taker fees (config in{' '}
              <span className="font-mono text-zinc-300">src/lib/exec.ts</span>) and real executable
              depth: Kraken/Bybit legs are walked from live streamed order books for every name;
              Jupiter and Ondo legs are real swap/RFQ quotes, rationed by rate limits (hover an
              empty cell for why). Cross-venue numbers assume{' '}
              <span className="font-semibold text-zinc-100">
                pre-positioned inventory on both venues
              </span>{' '}
              — transfer/rebalance cost is not modeled.
            </p>
          </div>
        </div>
      )}
    </div>
  )
}

// Per-venue fetch health — the header must never look healthy while a venue is
// silently geo-blocked or down (missing legs make the whole table lie).
const HEALTH_DOT: Record<Health, string> = {
  ok: 'bg-emerald-400',
  partial: 'bg-amber-400',
  down: 'bg-rose-500',
}
const HEALTH_TEXT: Record<Health, string> = {
  ok: 'ok',
  partial: 'partial — some requests failed',
  down: 'down — no data this poll (outage or geo-block)',
}

function VenueDots({ venues }: { venues: Snapshot['venues'] }) {
  const items: Array<[string, string, VenueStatus]> = [
    ['K', 'Kraken spot', venues.kraken],
    ['B', 'Bybit spot', venues.bybit],
    ['J', 'Jupiter DEX', venues.jupiter],
    ['P', 'Kraken perps', venues.perps],
    ['bP', 'Bybit perps', venues.bybitPerps],
  ]
  return (
    <span className="inline-flex items-center gap-2">
      {items.map(([k, name, v]) => (
        <span
          key={k}
          title={`${name}: ${HEALTH_TEXT[v.health]} · ${v.mode === 'ws' ? 'live stream' : 'REST'}`}
          className="inline-flex cursor-help items-center gap-1 text-[11px] text-zinc-500"
        >
          <span className={`inline-block h-1.5 w-1.5 rounded-full ${HEALTH_DOT[v.health]}`} />
          {k}
        </span>
      ))}
    </span>
  )
}

function Stat({
  label,
  value,
  tone,
  help,
}: {
  label: string
  value: number | string
  tone?: string
  help?: string
}) {
  return (
    <div className="flex flex-col" title={help}>
      <span className={`text-lg font-semibold tabular-nums ${tone ?? 'text-zinc-100'}`}>{value}</span>
      <span className="text-[11px] uppercase tracking-wide text-zinc-500">{label}</span>
    </div>
  )
}

function Home() {
  const [view, setView] = useState<View>('wrap')
  const [clip, setClip] = useState(DEFAULT_CLIP)
  const q = useQuery({
    queryKey: ['snapshot'],
    queryFn: () => getSnapshot(),
    refetchInterval: 8_000,
    refetchOnWindowFocus: false,
  })

  const dot = q.isError
    ? 'bg-rose-500'
    : q.isFetching
      ? 'bg-amber-400 animate-pulse'
      : 'bg-emerald-400 animate-pulse'
  const s = q.data?.stats

  return (
    <div className="mx-auto min-h-screen max-w-[1800px] bg-zinc-950 px-4 py-5 text-zinc-200 sm:px-8">
      <header className="mb-5 flex flex-col gap-4 border-b border-zinc-800 pb-5 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold text-zinc-50">
            <span className={`inline-block h-2.5 w-2.5 rounded-full ${dot}`} />
            TokenArb <span className="font-normal text-zinc-500">Monitor</span>
          </h1>
          <p className="mt-1 text-sm text-zinc-500">
            Tokenized-equity arb, live: <span className="text-zinc-400">xStock ↔ Ondo</span>{' '}
            wrappers · NAV · perp carry, across{' '}
            <span className="text-zinc-400">Kraken · Bybit · Jupiter</span>.{' '}
            <UpdatedAgo
              updatedAt={q.dataUpdatedAt}
              isFetching={q.isFetching}
              isError={q.isError}
            />
            {q.data && (
              <>
                {' · '}
                <VenueDots venues={q.data.venues} />
              </>
            )}
          </p>
        </div>
        {s && (
          <div className="flex gap-6">
            <Stat label="names" value={s.names} help="Total xStocks in the universe" />
            <Stat label="logged" value={s.logged} help="Names with ≥1 comparable venue this poll" />
            <Stat
              label="wraps"
              value={s.wraps}
              tone={s.wraps > 0 ? 'text-amber-400' : 'text-zinc-500'}
              help="xStock↔Ondo wrapper spreads net-positive at $5k (all-in quotes)"
            />
            <Stat
              label="carries"
              value={s.carries}
              tone={s.carries > 0 ? 'text-cyan-400' : 'text-zinc-500'}
              help="Perp funding ≥10%/yr on Kraken or Bybit (annualized)"
            />
            <Stat
              label="Δfunds"
              value={s.dfunds}
              tone={s.dfunds > 0 ? 'text-cyan-300' : 'text-zinc-500'}
              help="Kraken−Bybit funding differential ≥10%/yr — perp vs perp, no transfers"
            />
          </div>
        )}
      </header>

      <ConnectionBanner lastSuccessAt={q.dataUpdatedAt} isError={q.isError} />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        {VIEWS.map((v) => (
          <button
            key={v.id}
            onClick={() => setView(v.id)}
            title={v.hint}
            aria-pressed={view === v.id}
            className={`cursor-pointer rounded-md px-3 py-1.5 text-sm font-medium transition-colors select-none focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:outline-none ${
              view === v.id
                ? 'bg-zinc-100 text-zinc-900'
                : 'bg-zinc-800/60 text-zinc-300 hover:bg-zinc-700/60'
            }`}
          >
            {v.label}
          </button>
        ))}
        <HelpPopover />
        {view === 'all' && (
          <div className="ml-2 flex items-center gap-1" role="group" aria-label="NET clip size">
            <span className="mr-1 text-xs text-zinc-600">clip</span>
            {CLIP_SIZES.map((s) => (
              <button
                key={s}
                onClick={() => setClip(s)}
                aria-pressed={clip === s}
                title={`Show NET at $${s.toLocaleString('en-US')} notional`}
                className={`cursor-pointer rounded-md px-2 py-1 text-xs font-medium transition-colors select-none focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:outline-none ${
                  clip === s
                    ? 'bg-zinc-100 text-zinc-900'
                    : 'bg-zinc-800/60 text-zinc-400 hover:bg-zinc-700/60'
                }`}
              >
                ${s / 1000}k
              </button>
            ))}
          </div>
        )}
      </div>

      {q.data ? (
        <SpreadTable rows={q.data.rows} view={view} clip={clip} />
      ) : (
        <div className="rounded-lg border border-zinc-800 px-4 py-16 text-center text-zinc-500">
          {q.isError ? 'could not load snapshot' : 'loading live prices…'}
        </div>
      )}

      <footer className="mt-4 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-zinc-600">
        <span>
          <span className="text-amber-400">WNET</span> = xStock↔Ondo at $5k, all-in quotes (AMM
          impact + RFQ spread), same wallet — the tradeable one
        </span>
        <span>
          <span className="text-cyan-400">FUND/yr</span> carry ≥10%/yr ·{' '}
          <span className="text-cyan-300">ΔFUND</span> = K−B funding, perp vs perp
        </span>
        <span>
          NAVΔ marks: <span className="text-zinc-300">=</span> cross-confirmed ·{' '}
          <span className="text-zinc-300">?</span> sources disagree ·{' '}
          <span className="text-zinc-300">*</span> stale (market closed)
        </span>
        <span>All tab: cross-venue spreads are informational — assume pre-positioned inventory</span>
        <span>CEX legs stream live · polls every 8s</span>
      </footer>
    </div>
  )
}
