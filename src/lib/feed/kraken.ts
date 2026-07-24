// Kraken spot WS v2 — streams xStock books + tickers (probe-verified).
// REST pair 'AAPLxUSD' ↔ WS symbol 'AAPLx/USD'.
import { connectFeed, chunk } from './client'
import type { FeedClient } from './client'
import { applyKraken, emptyBook } from './book'
import type { Book } from './book'

export type KrakenState = {
  // both keyed by the REST pair name so read() matches universe.json directly
  books: Map<string, Book>
  tickers: Map<string, { bid: number; ask: number; vol24Base: number }>
}

export const pairToWs = (pair: string) => pair.replace(/USD$/, '/USD')
export const wsToPair = (sym: string) => sym.replace('/USD', 'USD')

export function startKrakenFeed(pairs: string[], state: KrakenState): FeedClient {
  const symbols = pairs.map(pairToWs)
  return connectFeed({
    label: 'kraken',
    url: 'wss://ws.kraken.com/v2',
    onOpen: (send) => {
      // fresh subscribe = fresh snapshots; clear so stale books can't linger
      state.books.clear()
      for (const grp of chunk(symbols, 50)) {
        send({ method: 'subscribe', params: { channel: 'book', symbol: grp, depth: 25 } })
        send({ method: 'subscribe', params: { channel: 'ticker', symbol: grp } })
      }
    },
    onMessage: (d, send) => {
      if (d.channel === 'book' && Array.isArray(d.data)) {
        for (const item of d.data) {
          const pair = wsToPair(item.symbol ?? '')
          let book = state.books.get(pair)
          if (!book) {
            book = emptyBook()
            state.books.set(pair, book)
          }
          const { needsResync } = applyKraken(book, d.type, item)
          if (needsResync) {
            state.books.delete(pair)
            send({ method: 'unsubscribe', params: { channel: 'book', symbol: [item.symbol], depth: 25 } })
            send({ method: 'subscribe', params: { channel: 'book', symbol: [item.symbol], depth: 25 } })
          }
        }
      } else if (d.channel === 'ticker' && Array.isArray(d.data)) {
        for (const t of d.data) {
          const bid = Number(t.bid)
          const ask = Number(t.ask)
          if (Number.isFinite(bid) && Number.isFinite(ask)) {
            state.tickers.set(wsToPair(t.symbol ?? ''), {
              bid,
              ask,
              vol24Base: Number(t.volume ?? 0),
            })
          }
        }
      }
    },
  })
}
