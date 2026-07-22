import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { SpreadTable } from '@/components/SpreadTable'
import type { View } from '@/components/SpreadTable'
import { getSnapshot } from '@/lib/snapshot.fn'

export const Route = createFileRoute('/')({ component: Home })

const VIEWS: Array<{ id: View; label: string; hint: string }> = [
  { id: 'common', label: 'Common', hint: 'on all 4 venues' },
  { id: 'top', label: 'Top spread', hint: 'widest, capturable first' },
  { id: 'nav', label: 'NAV drift', hint: 'token vs real share (AP)' },
  { id: 'all', label: 'All', hint: 'everything logged' },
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
    label: 'Common',
    body: 'Names quoted on all four venues. The default — the only rows where every cross-venue comparison is meaningful.',
  },
  {
    label: 'Top spread',
    body: 'Every cross-venue gap, widest first. Most of the wide ones are thin-book mirages; check for the thin tag before believing one.',
  },
  {
    label: 'NAV drift',
    body: 'Token price vs the real underlying share. Not directly tradeable without Authorized Participant access — this is the redemption-arb lens.',
  },
  { label: 'All', body: 'Everything logged this poll, no filtering.' },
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
            Four lenses on one snapshot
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
              <span className="font-semibold text-zinc-100">NAV-watch</span> widens the universe from
              the handful of names quoted on multiple venues to every Kraken name. Only useful
              alongside NAV drift.
            </p>
            <p>
              <span className="text-cyan-400">Funding carry</span> is the only same-venue signal —
              short the Kraken perp against long Kraken spot, cross-margined in one engine.{' '}
              <span className="text-amber-400">SPREAD</span> and NAVΔ are both cross-venue, so they
              carry transfer risk between legs.
            </p>
          </div>
        </div>
      )}
    </div>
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
  const [view, setView] = useState<View>('common')
  const [navWatch, setNavWatch] = useState(false)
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
            Live xStock spreads across{' '}
            <span className="text-zinc-400">Kraken · Bybit · Jupiter · Kraken perp</span> + NAV.{' '}
            <UpdatedAgo
              updatedAt={q.dataUpdatedAt}
              isFetching={q.isFetching}
              isError={q.isError}
            />
          </p>
        </div>
        {s && (
          <div className="flex gap-6">
            <Stat label="names" value={s.names} help="Total xStocks in the universe" />
            <Stat label="logged" value={s.logged} help="Names with ≥1 comparable venue this poll" />
            <Stat
              label="capturable"
              value={s.capturable}
              tone={s.capturable > 0 ? 'text-amber-400' : 'text-zinc-500'}
              help="Spreads ≥0.5% with both legs ≥$25k/24h"
            />
            <Stat
              label="carries"
              value={s.carries}
              tone={s.carries > 0 ? 'text-cyan-400' : 'text-zinc-500'}
              help="Perp funding ≥10%/yr (annualized)"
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
        <label className="ml-2 flex cursor-pointer items-center gap-2 text-sm text-zinc-400 select-none">
          <input
            type="checkbox"
            checked={navWatch}
            onChange={(e) => setNavWatch(e.target.checked)}
            className="h-4 w-4 cursor-pointer accent-cyan-500"
          />
          NAV-watch <span className="text-zinc-600">(all Kraken names)</span>
        </label>
      </div>

      {q.data ? (
        <SpreadTable rows={q.data.rows} view={view} navWatch={navWatch} />
      ) : (
        <div className="rounded-lg border border-zinc-800 px-4 py-16 text-center text-zinc-500">
          {q.isError ? 'could not load snapshot' : 'loading live prices…'}
        </div>
      )}

      <footer className="mt-4 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-zinc-600">
        <span>
          <span className="text-amber-400">SPREAD</span> capturable ≥0.5% &amp; both legs ≥$25k/24h
        </span>
        <span>
          <span className="text-cyan-400">FUND/yr</span> perp carry ≥10%/yr
        </span>
        <span>
          NAVΔ marks: <span className="text-zinc-300">=</span> cross-confirmed ·{' '}
          <span className="text-zinc-300">?</span> sources disagree ·{' '}
          <span className="text-zinc-300">*</span> stale (market closed)
        </span>
        <span>route K&gt;B = buy Kraken / sell Bybit · polls every 8s</span>
      </footer>
    </div>
  )
}
