// Pure order-book state machine for the WS feeds. Books are Maps price→qty;
// sorting happens only on read (toLevels). Both venues send snapshot-then-
// deltas; any anomaly returns needsResync=true and the caller resubscribes —
// deliberately no checksum math (simple beats clever for a monitor).
import type { Level } from '../exec'

export type Book = {
  bids: Map<number, number>
  asks: Map<number, number>
  // Bybit update id tracking; unused for Kraken
  lastU: number | null
  hasSnapshot: boolean
}

export function emptyBook(): Book {
  return { bids: new Map(), asks: new Map(), lastU: null, hasSnapshot: false }
}

function applySide(side: Map<number, number>, price: number, qty: number) {
  if (!Number.isFinite(price) || price <= 0) return
  if (qty > 0) side.set(price, qty)
  else side.delete(price)
}

// Kraken WS v2 book message: data[0] = { symbol, bids: [{price, qty}], asks: [...] }
// type 'snapshot' replaces the book; 'update' patches it (qty 0 deletes).
export function applyKraken(
  book: Book,
  type: 'snapshot' | 'update',
  data: { bids?: Array<{ price: number; qty: number }>; asks?: Array<{ price: number; qty: number }> },
): { needsResync: boolean } {
  if (type === 'snapshot') {
    book.bids.clear()
    book.asks.clear()
    book.hasSnapshot = true
  } else if (!book.hasSnapshot) {
    return { needsResync: true } // update before snapshot — resubscribe
  }
  for (const l of data.bids ?? []) applySide(book.bids, Number(l.price), Number(l.qty))
  for (const l of data.asks ?? []) applySide(book.asks, Number(l.price), Number(l.qty))
  return { needsResync: false }
}

// Bybit v5 orderbook message: data = { s, b: [[price, size]], a: [...], u, seq }
// type 'snapshot' resets (also sent on service restart with u=1); 'delta'
// patches, size "0" deletes. A gap in u means we missed a message.
export function applyBybit(
  book: Book,
  type: 'snapshot' | 'delta',
  data: { b?: Array<[string, string]>; a?: Array<[string, string]>; u?: number },
): { needsResync: boolean } {
  const u = data.u ?? null
  if (type === 'snapshot') {
    book.bids.clear()
    book.asks.clear()
    book.hasSnapshot = true
    book.lastU = u
  } else {
    if (!book.hasSnapshot) return { needsResync: true }
    if (u != null && book.lastU != null && u !== book.lastU + 1) {
      book.hasSnapshot = false
      return { needsResync: true } // sequence gap — book is unreliable
    }
    book.lastU = u
  }
  for (const [p, q] of data.b ?? []) applySide(book.bids, Number(p), Number(q))
  for (const [p, q] of data.a ?? []) applySide(book.asks, Number(p), Number(q))
  return { needsResync: false }
}

// Sorted levels for walkBook: bids best(highest)-first, asks best(lowest)-first.
export function toLevels(book: Book, side: 'bids' | 'asks'): Level[] {
  const entries = [...book[side].entries()]
  entries.sort(side === 'bids' ? (a, b) => b[0] - a[0] : (a, b) => a[0] - b[0])
  return entries
}

// Book → sorted levels for walkBook; side is what WE do (buy walks asks).
export function bookLevels(book: Book | undefined, side: 'buy' | 'sell'): Level[] | null {
  if (!book || !book.hasSnapshot) return null
  return toLevels(book, side === 'buy' ? 'asks' : 'bids')
}

export function bestBidAsk(book: Book): { bid: number; ask: number } | null {
  if (!book.hasSnapshot || book.bids.size === 0 || book.asks.size === 0) return null
  let bid = -Infinity
  for (const p of book.bids.keys()) if (p > bid) bid = p
  let ask = Infinity
  for (const p of book.asks.keys()) if (p < ask) ask = p
  if (!Number.isFinite(bid) || !Number.isFinite(ask)) return null
  return { bid, ask }
}
