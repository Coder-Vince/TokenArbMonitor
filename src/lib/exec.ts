// Pure execution math — no imports from the data layer, so both snapshot.ts
// (full-universe NET from live books) and depth.ts (quote-based refinement)
// can use it without an import cycle.
import { CLIP_SIZES } from './clips'
import type { SizeQuote } from './snapshot'

export type Level = [price: number, qty: number]

// Taker fees in %, per venue — set these to YOUR fee tier. J = 0 because the
// Jupiter swap quote already includes AMM fees + price impact; Solana gas is
// negligible at these sizes. Transfer/rebalance cost is intentionally excluded:
// NET assumes pre-positioned inventory on both venues.
export const TAKER_FEE_PCT: Record<string, number> = { K: 0.25, B: 0.1, J: 0 }

// Average fill price for a $usd market order walking the book (partial last
// level allowed). Null when the visible book can't fill the size — which is
// itself the answer: not capturable at that clip.
export function walkBook(levels: Level[], usd: number): number | null {
  let remaining = usd
  let qty = 0
  for (const [p, q] of levels) {
    if (p <= 0 || q <= 0) continue
    const levelUsd = p * q
    if (levelUsd >= remaining) {
      qty += remaining / p
      remaining = 0
      break
    }
    qty += q
    remaining -= levelUsd
  }
  if (remaining > 0 || qty <= 0) return null
  return usd / qty
}

// Plain-ticker perp symbols (TSLAUSDT) can collide with crypto names (a token
// also called "META"). A stock perp must price like the stock: within 5% of
// the reference (Kraken perp index, NAV, or spot).
export function isSameStock(mark: number | null, ref: number | null): boolean {
  if (mark == null || ref == null || ref <= 0 || mark <= 0) return false
  return Math.abs(mark - ref) / ref <= 0.05
}

// Bybit funding is per-interval (fundingInterval minutes, typically 480 = 8h),
// NOT hourly like Kraken's — annualize accordingly.
export function bybitFundingYrPct(rate: number | null, intervalMin: number | null): number | null {
  if (rate == null) return null
  const interval = intervalMin != null && intervalMin > 0 ? intervalMin : 480
  return rate * (1_440 / interval) * 365 * 100
}

// Gross exec + net-of-fees quote per clip size, from per-size leg fill prices.
export function quotesFromLegs(
  buy: Record<number, number | null>,
  sell: Record<number, number | null>,
  feePct: number,
): SizeQuote[] {
  return CLIP_SIZES.map((size) => {
    const pb = buy[size]
    const ps = sell[size]
    if (pb == null || ps == null || pb <= 0) return { size, exec_pct: null, net_pct: null }
    const exec = ((ps - pb) / pb) * 100
    return { size, exec_pct: exec, net_pct: exec - feePct }
  })
}
