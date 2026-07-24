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
import { DEFAULT_CLIP } from '@/lib/clips'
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
  spread: [{ id: 'net_pct', desc: true }], // refined NET first, unrefined tail after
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
// NET at the selected clip size — the headline. Depth-aware (walked books /
// real Jupiter swap quote), after taker fees. Only refined candidates have it.
function netCol(size: number) {
  return col.accessor(
    (r) => r.refined?.quotes.find((q) => q.size === size)?.net_pct ?? null,
    {
      id: 'net_pct',
      header: `NET@$${size / 1000}k`,
      sortingFn: absSort,
      cell: (c) => {
        const r = c.row.original
        if (r.refined == null)
          return (
            <span
              className="cursor-help text-zinc-700"
              title="Not refined — L1 spread below the refinement floor, or leg fetch failed."
            >
              —
            </span>
          )
        const v = c.getValue<number | null>()
        if (v == null)
          return (
            <span
              className="cursor-help text-zinc-600"
              title={`The visible book/route can't fill $${size.toLocaleString('en-US')} on a leg.`}
            >
              unfillable
            </span>
          )
        const stale = Date.now() - r.refined.at > 60_000
        const cls = stale
          ? 'text-zinc-600'
          : v > 0
            ? 'text-amber-400 font-semibold'
            : 'text-zinc-500'
        return (
          <span className={cls} title={stale ? 'Refinement older than 60s' : undefined}>
            {signed(v, 3)}%
          </span>
        )
      },
    },
  )
}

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
// Ondo RFQ-implied price — the executable ~NAV. Only present when the wrap
// refiner quoted this name (Ondo listing + big enough NAV gap + rate budget).
const cOndo = col.accessor((r) => r.wrap?.ondo_px ?? null, {
  id: 'ondo',
  header: 'ONDO',
  sortingFn: absSort,
  cell: (c) => {
    const r = c.row.original
    const v = c.getValue<number | null>()
    if (v == null)
      return (
        <span
          className="cursor-help text-zinc-700"
          title="No Ondo RFQ quote — no Ondo listing, NAV gap below 0.3%, or rate-limited."
        >
          —
        </span>
      )
    const stale = r.wrap != null && Date.now() - r.wrap.at > 60_000
    return <span className={stale ? 'text-zinc-600' : 'text-zinc-300'}>{fmt(v)}</span>
  },
})

// Wrapper NET: xStock ↔ Ondo RFQ at $5k, both quotes all-in. Same wallet,
// same chain — the one spread here with no transfer leg.
const cWnet = col.accessor((r) => r.wrap?.net_pct ?? null, {
  id: 'wrap_net',
  header: `WNET@$${DEFAULT_CLIP / 1000}k`,
  sortingFn: absSort,
  cell: (c) => {
    const r = c.row.original
    const v = c.getValue<number | null>()
    if (v == null) return <span className="text-zinc-700">—</span>
    const stale = r.wrap != null && Date.now() - r.wrap.at > 60_000
    const cls = stale
      ? 'text-zinc-600'
      : v > 0
        ? 'text-amber-400 font-semibold'
        : 'text-zinc-500'
    return (
      <span className={cls} title={stale ? 'Quote older than 60s' : undefined}>
        {signed(v, 3)}%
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
// Bybit stock-perp columns (live WS leg; blank when feed cold or the plain-
// ticker symbol failed the same-stock validation)
const cBybitFund = col.accessor('bybit_funding_pct_yr', {
  header: 'B-FUND/yr',
  sortingFn: absSort,
  cell: (c) => {
    const v = c.getValue()
    if (v == null) return <span className="text-zinc-700">—</span>
    const cls = Math.abs(v) >= 10 ? 'text-cyan-400 font-medium' : 'text-zinc-500'
    return <span className={cls}>{signed(v, 1)}%</span>
  },
})
const cBybitBasis = col.accessor('bybit_basis_pct', {
  header: 'B-BASIS',
  sortingFn: absSort,
  cell: (c) => {
    const v = c.getValue()
    return v == null ? (
      <span className="text-zinc-700">—</span>
    ) : (
      <span className="text-zinc-400">{signed(v, 2)}%</span>
    )
  },
})
// Perp-vs-perp funding differential: long the cheap funding leg, short the
// rich one — cash-margined on both venues, no token ever moves.
const cFundDiff = col.accessor(
  (r) =>
    r.funding_pct_yr != null && r.bybit_funding_pct_yr != null
      ? r.funding_pct_yr - r.bybit_funding_pct_yr
      : null,
  {
    id: 'fund_diff',
    header: 'ΔFUND',
    sortingFn: absSort,
    cell: (c) => {
      const v = c.getValue<number | null>()
      if (v == null) return <span className="text-zinc-700">—</span>
      const cls = Math.abs(v) >= 10 ? 'text-cyan-300 font-medium' : 'text-zinc-500'
      return <span className={cls}>{signed(v, 1)}%</span>
    },
  },
)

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
function signalCol(kind: 'spread' | 'carry' | 'wrap' | 'both') {
  return col.display({
    id: 'signal',
    header: 'SIGNAL',
    cell: (c) => {
      const r = c.row.original
      const tags: Array<{ t: string; cls: string; help: string }> = []
      if (kind === 'spread' || kind === 'both') {
        if (r.capturable && r.spread_route) {
          const [from, , to] = r.spread_route
          const net = r.refined?.quotes.find((q) => q.size === DEFAULT_CLIP)?.net_pct
          tags.push({
            t: `buy ${from}/sell ${to}${net != null ? ` · net ${signed(net, 2)}%` : ''}${seenFor(r.capturable_since)}`,
            cls: 'bg-amber-400/15 text-amber-300 ring-amber-400/30',
            help:
              net != null
                ? `Capturable: buy on ${VENUE[from] ?? from}, sell on ${VENUE[to] ?? to}. Depth-checked at $${DEFAULT_CLIP.toLocaleString('en-US')}, net of taker fees, assumes inventory on both venues.`
                : `Capturable at L1: buy on ${VENUE[from] ?? from}, sell on ${VENUE[to] ?? to}. Not depth-refined — gross of fees.`,
          })
        } else if (r.spot_spread_pct != null && r.spot_spread_pct >= 0.5 && r.thin) {
          const thin = thinTag(r.spread_min_vol)
          tags.push({ ...thin, cls: 'bg-zinc-700/40 text-zinc-400 ring-zinc-600/40' })
        }
      }
      if (
        (kind === 'wrap' || kind === 'both') &&
        r.wrap != null &&
        r.wrap.net_pct != null &&
        r.wrap.net_pct > 0
      ) {
        const [b, s] =
          r.wrap.route === 'x>on' ? (['xStock', 'Ondo'] as const) : (['Ondo', 'xStock'] as const)
        tags.push({
          t: `buy ${b === 'xStock' ? 'x' : 'on'}/sell ${s === 'xStock' ? 'x' : 'on'} · net ${signed(r.wrap.net_pct, 2)}%${seenFor(r.wrap_since)}`,
          cls: 'bg-amber-400/15 text-amber-300 ring-amber-400/30',
          help: `Wrapper arb: buy ${b}, sell ${s} — both on Solana from one wallet, no transfer leg. All-in quotes at $${DEFAULT_CLIP.toLocaleString('en-US')} (AMM impact + RFQ spread included). Wrappers aren't fungible: this rotates inventory between issuers.`,
        })
      }
      if ((kind === 'carry' || kind === 'both') && r.funding_carry && r.funding_pct_yr != null) {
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
// Mid SPREAD is demoted to the All tab; the Spread tab leads with EXEC (L1) and
// NET at the selected clip.
function buildColumns(view: View, clip: number): ColumnDef<LiveRow, any>[] {
  if (view === 'spread')
    return [cName, cKraken, cBybit, cJup, cExec, netCol(clip), cRoute, signalCol('spread')]
  if (view === 'nav')
    return [cName, cKraken, cJup, cNav, cNavGap, cOndo, cWnet, signalCol('wrap')]
  if (view === 'funding')
    return [
      cName,
      cKraken,
      cPerp,
      cFundYr,
      cBasis,
      cBybitFund,
      cBybitBasis,
      cFundDiff,
      signalCol('carry'),
    ]
  return [
    cName,
    cKraken,
    cBybit,
    cJup,
    cSpread,
    cExec,
    netCol(clip),
    cRoute,
    cNav,
    cNavGap,
    cOndo,
    cWnet,
    cPerp,
    cFundYr,
    cBasis,
    signalCol('both'),
  ]
}

// hover tooltips for the abbreviated headers
const HELP: Record<string, string> = {
  name: 'Ticker',
  kraken: 'Kraken spot — mid of best bid/ask',
  bybit: 'Bybit spot — mid of best bid/ask',
  jupiter: 'Jupiter DEX (Solana) — aggregated USD price',
  spot_spread_pct: 'Mid-price gap between the two venues (the optimistic number)',
  exec_spread_pct:
    'L1 executable spread: buy at the cheap venue’s ask, sell at the rich venue’s bid — top-of-book only, gross of fees. See NET for the depth-aware number.',
  net_pct:
    'The headline: executable spread at the selected clip size — order books walked (Kraken/Bybit), real swap quote (Jupiter) — net of taker fees. Amber = positive = actionable with inventory on both venues.',
  spread_route: 'Route: buy the first venue, sell the second',
  nav: 'Underlying share price (NAV), from the Jupiter oracle',
  nav_gap_pct: 'Token vs real share.  = cross-confirmed · ? sources disagree · * stale',
  ondo: 'Ondo (AAPLon-style) price implied by a real Jupiter Ultra RFQ quote — the executable ~NAV. Quoted only for the top NAV gaps (rate limits).',
  wrap_net:
    'Wrapper arb: buy the cheap wrapper, sell the rich one (xStock AMM ↔ Ondo RFQ), both on Solana from one wallet — no transfer leg. All-in quotes at $5k. Amber = net positive.',
  perp_mark: 'Kraken perpetual mark price',
  funding_pct_yr: 'Kraken perp funding, annualized. Cyan = carry ≥10%/yr',
  basis_pct: 'Kraken perp mark vs spot (delta-neutral hedge quality)',
  bybit_funding_pct_yr:
    'Bybit stock-perp funding, annualized from its funding interval (usually 8h). Cyan ≥10%/yr',
  bybit_basis_pct: 'Bybit stock-perp mark vs Bybit spot mid',
  fund_diff:
    'Kraken funding − Bybit funding (annualized). Long the cheap leg, short the rich one — cash-margined on both venues, no token transfers',
  signal: 'Suggested action · how long it has been live',
}

const isLeft = (id: string) => id === 'name' || id === 'signal'

export function SpreadTable({
  rows,
  view,
  clip,
}: {
  rows: LiveRow[]
  view: View
  clip: number
}) {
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
  const columns = useMemo(() => buildColumns(view, clip), [view, clip])
  const table = useReactTable({
    data,
    columns,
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
              <td colSpan={columns.length} className="px-3 py-8 text-center text-zinc-500">
                no rows for this view
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}
