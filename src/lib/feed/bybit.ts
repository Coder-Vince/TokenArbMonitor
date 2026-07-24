// Bybit v5 public WS — spot books/tickers for xStocks, linear tickers for the
// stock perps (plain-ticker symbols like TSLAUSDT; validated at read time
// against a reference price, since plain tickers can collide with crypto names).
import { connectFeed, chunk } from './client'
import type { FeedClient } from './client'
import { applyBybit, emptyBook } from './book'
import type { Book } from './book'

export type BybitSpotState = {
  books: Map<string, Book>
  tickers: Map<string, { turnover24h: number }>
}

export type BybitPerpTicker = {
  mark: number | null
  index: number | null
  fundingRate: number | null // per funding interval, fractional (0.0001 = 1bp)
  fundingIntervalMin: number | null // from instruments-info, merged in by the manager
}
export type BybitLinearState = { tickers: Map<string, BybitPerpTicker> }

export function startBybitSpotFeed(symbols: string[], state: BybitSpotState): FeedClient {
  return connectFeed({
    label: 'bybit-spot',
    url: 'wss://stream.bybit.com/v5/public/spot',
    onOpen: (send) => {
      state.books.clear()
      const args = symbols.flatMap((s) => [`orderbook.50.${s}`, `tickers.${s}`])
      for (const grp of chunk(args, 10)) send({ op: 'subscribe', args: grp })
    },
    onMessage: (d, send) => {
      const topic: string = d.topic ?? ''
      if (topic.startsWith('orderbook.')) {
        const sym = d.data?.s
        if (!sym) return
        let book = state.books.get(sym)
        if (!book) {
          book = emptyBook()
          state.books.set(sym, book)
        }
        const { needsResync } = applyBybit(book, d.type, d.data)
        if (needsResync) {
          state.books.delete(sym)
          send({ op: 'unsubscribe', args: [`orderbook.50.${sym}`] })
          send({ op: 'subscribe', args: [`orderbook.50.${sym}`] })
        }
      } else if (topic.startsWith('tickers.')) {
        const t = d.data
        if (!t?.symbol) return
        // spot tickers push full snapshots; turnover is all we need (L1 comes
        // from the book — spot ticker payloads carry no bid1/ask1)
        if (t.turnover24h != null)
          state.tickers.set(t.symbol, { turnover24h: Number(t.turnover24h) })
      }
    },
  })
}

export function startBybitLinearFeed(symbols: string[], state: BybitLinearState): FeedClient {
  return connectFeed({
    label: 'bybit-linear',
    url: 'wss://stream.bybit.com/v5/public/linear',
    onOpen: (send) => {
      for (const grp of chunk(symbols.map((s) => `tickers.${s}`), 10))
        send({ op: 'subscribe', args: grp })
    },
    onMessage: (d) => {
      const topic: string = d.topic ?? ''
      if (!topic.startsWith('tickers.')) return
      const t = d.data
      if (!t?.symbol) return
      // linear tickers are DELTA streams — only changed fields arrive; merge.
      const prev = state.tickers.get(t.symbol) ?? {
        mark: null,
        index: null,
        fundingRate: null,
        fundingIntervalMin: null,
      }
      state.tickers.set(t.symbol, {
        mark: t.markPrice != null ? Number(t.markPrice) : prev.mark,
        index: t.indexPrice != null ? Number(t.indexPrice) : prev.index,
        fundingRate: t.fundingRate != null ? Number(t.fundingRate) : prev.fundingRate,
        fundingIntervalMin: prev.fundingIntervalMin,
      })
    },
  })
}
