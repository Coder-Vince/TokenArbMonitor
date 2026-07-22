import { useEffect, useMemo, useRef, useState } from 'react'
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
} from '@tanstack/react-table'
import type { ColumnDef, SortingFn, SortingState } from '@tanstack/react-table'
import type { LiveRow } from '@/lib/snapshot.fn'
import { dur, fmt, signed } from '@/lib/format'

// One table per arb type (not lenses over one wide table): each gets its own
// columns, row filter, and default sort.
export type View = 'spread' | 'nav' | 'funding' | 'all'

function selectRows(rows: LiveRow[], view: View): LiveRow[] {
  if (view === 'spread') return rows.filter((r) => r.spot_spread_pct != null)
  if (view === 'nav') return rows.filter((r) => r.nav_gap_pct != null)
  if (view === 'funding') return rows.filter((r) => r.perp_mark != null || r.funding_pct_yr != null)
  // all: everything logged this poll, NAV-only names included
  return rows.filter(
    (r) =>
      r.spot_spread_pct != null ||
      (r.perp_mark != null && r.spots >= 1) ||
      (r.has_nav && r.spots >= 1),
  )
}

const DEFAULT_SORT: Record<View, SortingState> = {
  spread: [{ id: 'exec_spread_pct', desc: true }],
  nav: [{ id: 'nav_gap_pct', desc: true }],
  funding: [{ id: 'funding_pct_yr', desc: true }],
  all: [{ id: 'exec_spread_pct', desc: true }],
}

// sort by absolute value, nulls last
const absSort: SortingFn<LiveRow> = (a, b, id) => {
  const av = a.getValue<number | null>(id)
  const bv = b.getValue<number | null>(id)
  const an = av == null ? -Infinity : Math.abs(av)
  const bn = bv == null ? -Infinity : Math.abs(bv)
  return an - bn
}

const VENUE: Record<string, string> = { K: 'Kraken', B: 'Bybit', J: 'Jupiter' }

// Thinnest leg's 24h volume, as a tag. Two cases the naive `$${vol/1000}k` got
// wrong: a sub-$1k book rounds to "$0k", and a null volume (snapshot.ts treats
// unknown as thin) claimed a number the data never gave us. The bare "?" needs
// a tooltip — it means something different from the "?" on the NAVΔ mark.
function thinTag(vol: number | null): { t: string; help: string } {
  const why = 'Wide spread, but not capturable: '
  if (vol == null) return { t: 'thin ?', help: `${why}a leg reports no 24h volume.` }
  if (vol < 1_000)
    return { t: 'thin <$1k', help: `${why}the thinnest leg trades under $1,000/24h.` }
  return {
    t: `thin $${Math.round(vol / 1_000).toLocaleString('en-US')}k`,
    help: `${why}the thinnest leg trades $${Math.round(vol).toLocaleString('en-US')}/24h, under the $25k gate.`,
  }
}

// A number cell that briefly flashes green/red when its value changes (live feel).
function LiveNum({ value, nd = 2 }: { value: number | null; nd?: number }) {
  const prev = useRef<number | null>(null)
  const [dir, setDir] = useState<0 | 1 | -1>(0)
  useEffect(() => {
    if (value != null && prev.current != null && value !== prev.current) {
      setDir(value > prev.current ? 1 : -1)
      const t = setTimeout(() => setDir(0), 750)
      prev.current = value
      return () => clearTimeout(t)
    }
    prev.current = value
  }, [value])
  const cls = dir === 1 ? 'flash-up' : dir === -1 ? 'flash-down' : ''
  return <span className={cls}>{fmt(value, nd)}</span>
}

const col = createColumnHelper<LiveRow>()

// "seen for" suffix on a signal tag — since is epoch ms or null
const seenFor = (since: number | null) => (since != null ? ` · ${dur(Date.now() - since)}` : '')

// ---- shared column pool ----
const cName = col.accessor('name', {
  header: 'NAME',
  cell: (c) => <span className="font-semibold text-zinc-100">{c.getValue()}</span>,
  sortingFn: 'alphanumeric',
})
const cKraken = col.accessor('kraken', {
  header: 'KRKN',
  cell: (c) => <LiveNum value={c.getValue()} />,
})
const cBybit = col.accessor('bybit', {
  header: 'BYBIT',
  cell: (c) => <LiveNum value={c.getValue()} />,
})
const cJup = col.accessor('jupiter', {
  header: 'JUP',
  cell: (c) => <LiveNum value={c.getValue()} />,
})
const cSpread = col.accessor('spot_spread_pct', {
  header: 'SPREAD',
  sortingFn: absSort,
  cell: (c) => {
    const v = c.getValue()
    if (v == null) return <span className="text-zinc-600">n/a</span>
    return <span className="text-zinc-500">{signed(v, 3)}%</span>
  },
})
const cExec = col.accessor('exec_spread_pct', {
  header: 'EXEC',
  sortingFn: absSort,
  cell: (c) => {
    const r = c.row.original
    const v = c.getValue()
    if (v == null) return <span className="text-zinc-600">n/a</span>
    const cls = r.capturable ? 'text-amber-400 font-semibold' : 'text-zinc-500'
    return <span className={cls}>{signed(v, 3)}%</span>
  },
})
const cRoute = col.accessor('spread_route', {
  header: 'rt',
  enableSorting: false,
  cell: (c) => <span className="text-fuchsia-400/80 text-xs">{c.getValue() ?? ''}</span>,
})
const cNav = col.accessor('nav', {
  header: 'NAV',
  cell: (c) => <LiveNum value={c.getValue()} />,
})
const cNavGap = col.accessor('nav_gap_pct', {
  header: 'NAVΔ',
  sortingFn: absSort,
  cell: (c) => {
    const r = c.row.original
    const v = c.getValue()
    if (v == null) return <span className="text-zinc-600">n/a</span>
    const dim = r.nav_stale || r.nav_mark === '?'
    const cls = dim ? 'text-zinc-500' : Math.abs(v) < 0.5 ? 'text-emerald-400' : 'text-amber-400'
    return (
      <span className={cls}>
        {signed(v, 2)}%<span className="text-zinc-500">{r.nav_mark}</span>
      </span>
    )
  },
})
const cPerp = col.accessor('perp_mark', {
  header: 'PERP',
  cell: (c) => <LiveNum value={c.getValue()} />,
})
const cFundYr = col.accessor('funding_pct_yr', {
  header: 'FUND/yr',
  sortingFn: absSort,
  cell: (c) => {
    const r = c.row.original
    const v = c.getValue()
    if (v == null) return <span className="text-zinc-600">n/a</span>
    const cls = r.funding_carry ? 'text-cyan-400 font-medium' : 'text-zinc-500'
    return <span className={cls}>{signed(v, 1)}%</span>
  },
})
const cBasis = col.accessor('basis_pct', {
  header: 'BASIS',
  cell: (c) => {
    const v = c.getValue()
    return v == null ? (
      <span className="text-zinc-600">n/a</span>
    ) : (
      <span className="text-zinc-400">{signed(v, 2)}%</span>
    )
  },
})

// SIGNAL column, scoped to the arb type it sits next to.
function signalCol(kind: 'spread' | 'carry' | 'both') {
  return col.display({
    id: 'signal',
    header: 'SIGNAL',
    cell: (c) => {
      const r = c.row.original
      const tags: Array<{ t: string; cls: string; help: string }> = []
      if (kind !== 'carry') {
        if (r.capturable && r.spread_route) {
          const [from, , to] = r.spread_route
          tags.push({
            t: `buy ${from}/sell ${to}${seenFor(r.capturable_since)}`,
            cls: 'bg-amber-400/15 text-amber-300 ring-amber-400/30',
            help: `Capturable: buy on ${VENUE[from] ?? from}, sell on ${VENUE[to] ?? to}. Both legs clear $25k/24h. Gross of fees.`,
          })
        } else if (r.spot_spread_pct != null && r.spot_spread_pct >= 0.5 && r.thin) {
          const thin = thinTag(r.spread_min_vol)
          tags.push({ ...thin, cls: 'bg-zinc-700/40 text-zinc-400 ring-zinc-600/40' })
        }
      }
      if (kind !== 'spread' && r.funding_carry && r.funding_pct_yr != null) {
        const short = r.funding_pct_yr > 0
        tags.push({
          t: `${short ? 'short perp/long spot' : 'long perp/short spot'}${seenFor(r.carry_since)}`,
          cls: 'bg-cyan-400/15 text-cyan-300 ring-cyan-400/30',
          help: `Funding carry ≥10%/yr: ${
            short ? 'shorts are paid' : 'longs are paid'
          }. Delta-neutral, both legs on Kraken under one margin engine.`,
        })
      }
      return (
        <div className="flex flex-wrap gap-1">
          {tags.map((tag, i) => (
            <span
              key={i}
              title={tag.help}
              className={`cursor-help rounded px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset ${tag.cls}`}
            >
              {tag.t}
            </span>
          ))}
        </div>
      )
    },
  })
}

// ---- per-view column sets ----
const COLUMNS: Record<View, ColumnDef<LiveRow, any>[]> = {
  spread: [cName, cKraken, cBybit, cJup, cSpread, cExec, cRoute, signalCol('spread')],
  nav: [cName, cKraken, cJup, cNav, cNavGap],
  funding: [cName, cKraken, cPerp, cFundYr, cBasis, signalCol('carry')],
  all: [
    cName,
    cKraken,
    cBybit,
    cJup,
    cSpread,
    cExec,
    cRoute,
    cNav,
    cNavGap,
    cPerp,
    cFundYr,
    cBasis,
    signalCol('both'),
  ],
}

// hover tooltips for the abbreviated headers
const HELP: Record<string, string> = {
  name: 'Ticker',
  kraken: 'Kraken spot — mid of best bid/ask',
  bybit: 'Bybit spot — mid of best bid/ask',
  jupiter: 'Jupiter DEX (Solana) — aggregated USD price',
  spot_spread_pct: 'Mid-price gap between the two venues (the optimistic number)',
  exec_spread_pct:
    'Executable spread: buy at the cheap venue’s ask, sell at the rich venue’s bid — what you’d actually cross. Amber = capturable (≥0.5% & both legs ≥$25k/24h). Gross of fees.',
  spread_route: 'Route: buy the first venue, sell the second',
  nav: 'Underlying share price (NAV), from the Jupiter oracle',
  nav_gap_pct: 'Token vs real share.  = cross-confirmed · ? sources disagree · * stale',
  perp_mark: 'Kraken perpetual mark price',
  funding_pct_yr: 'Perp funding, annualized. Cyan = carry ≥10%/yr',
  basis_pct: 'Perp mark vs spot (delta-neutral hedge quality)',
  signal: 'Suggested action · how long it has been live',
}

const isLeft = (id: string) => id === 'name' || id === 'signal'

export function SpreadTable({ rows, view }: { rows: LiveRow[]; view: View }) {
  const [sorting, setSorting] = useState<SortingState>(DEFAULT_SORT[view])
  // reset sort to the view's default when the view changes
  const lastView = useRef(view)
  useEffect(() => {
    if (lastView.current !== view) {
      lastView.current = view
      setSorting(DEFAULT_SORT[view])
    }
  }, [view])

  const data = useMemo(() => selectRows(rows, view), [rows, view])
  const table = useReactTable({
    data,
    columns: COLUMNS[view],
    state: { sorting },
    onSortingChange: setSorting,
    getRowId: (r) => r.name,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  })

  return (
    <div className="overflow-x-auto rounded-lg border border-zinc-800">
      <table className="w-full border-collapse font-mono text-sm tabular-nums">
        <thead className="sticky top-0 bg-zinc-900/95 backdrop-blur">
          {table.getHeaderGroups().map((hg) => (
            <tr key={hg.id} className="border-b border-zinc-800 text-left">
              {hg.headers.map((h) => {
                const sorted = h.column.getIsSorted()
                const canSort = h.column.getCanSort()
                return (
                  <th
                    key={h.id}
                    onClick={h.column.getToggleSortingHandler()}
                    title={HELP[h.column.id]}
                    aria-sort={
                      sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : 'none'
                    }
                    className={`px-3 py-2 text-[11px] font-medium tracking-wide text-zinc-400 transition-colors ${
                      canSort ? 'cursor-pointer select-none hover:bg-zinc-800/50 hover:text-zinc-200' : ''
                    } ${isLeft(h.column.id) ? 'text-left' : 'text-right'}`}
                  >
                    <span
                      className={
                        isLeft(h.column.id)
                          ? 'inline-flex items-center gap-1'
                          : 'inline-flex w-full items-center justify-end gap-1'
                      }
                    >
                      {flexRender(h.column.columnDef.header, h.getContext())}
                      {canSort && (
                        <span className={sorted ? 'text-zinc-300' : 'text-zinc-700'}>
                          {sorted === 'asc' ? '▲' : sorted === 'desc' ? '▼' : '↕'}
                        </span>
                      )}
                    </span>
                  </th>
                )
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => (
            <tr key={row.id} className="border-b border-zinc-800/60 hover:bg-zinc-800/30">
              {row.getVisibleCells().map((cell) => (
                <td
                  key={cell.id}
                  className={`px-3 py-1.5 ${
                    cell.column.id === 'name' || cell.column.id === 'signal'
                      ? 'text-left'
                      : 'text-right text-zinc-300'
                  }`}
                >
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </td>
              ))}
            </tr>
          ))}
          {data.length === 0 && (
            <tr>
              <td colSpan={COLUMNS[view].length} className="px-3 py-8 text-center text-zinc-500">
                no rows for this view
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}
