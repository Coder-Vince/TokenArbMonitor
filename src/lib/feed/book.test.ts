import { describe, expect, it } from 'vitest'
import { applyBybit, applyKraken, bestBidAsk, bookLevels, emptyBook, toLevels } from './book'
import { bybitFundingYrPct, isSameStock } from '../exec'

describe('applyKraken (WS v2 book)', () => {
  it('snapshot then updates; qty 0 deletes; update-before-snapshot resyncs', () => {
    const b = emptyBook()
    expect(applyKraken(b, 'update', { bids: [{ price: 100, qty: 1 }] }).needsResync).toBe(true)

    applyKraken(b, 'snapshot', {
      bids: [
        { price: 100, qty: 2 },
        { price: 99.5, qty: 5 },
      ],
      asks: [{ price: 100.5, qty: 3 }],
    })
    expect(bestBidAsk(b)).toEqual({ bid: 100, ask: 100.5 })

    applyKraken(b, 'update', {
      bids: [{ price: 100, qty: 0 }], // level pulled
      asks: [{ price: 100.4, qty: 1 }], // better ask
    })
    expect(bestBidAsk(b)).toEqual({ bid: 99.5, ask: 100.4 })
  })
})

describe('applyBybit (v5 orderbook)', () => {
  it('snapshot/delta with sequence tracking; gap forces resync', () => {
    const b = emptyBook()
    applyBybit(b, 'snapshot', {
      b: [
        ['323.38', '0.026'],
        ['323.35', '7.741'],
      ],
      a: [['323.74', '0.028']],
      u: 100,
    })
    expect(bestBidAsk(b)).toEqual({ bid: 323.38, ask: 323.74 })

    // in-sequence delta: delete best bid, add deeper ask
    expect(
      applyBybit(b, 'delta', { b: [['323.38', '0']], a: [['323.9', '5']], u: 101 }).needsResync,
    ).toBe(false)
    expect(bestBidAsk(b)).toEqual({ bid: 323.35, ask: 323.74 })

    // sequence gap (102 skipped) → unreliable book
    expect(applyBybit(b, 'delta', { b: [], a: [], u: 103 }).needsResync).toBe(true)
    expect(b.hasSnapshot).toBe(false)
  })

  it('delta before snapshot resyncs', () => {
    const b = emptyBook()
    expect(applyBybit(b, 'delta', { b: [['1', '1']], u: 5 }).needsResync).toBe(true)
  })
})

describe('toLevels / bookLevels', () => {
  it('bids sort best(highest)-first, asks best(lowest)-first, buy walks asks', () => {
    const b = emptyBook()
    applyKraken(b, 'snapshot', {
      bids: [
        { price: 99, qty: 1 },
        { price: 100, qty: 2 },
      ],
      asks: [
        { price: 102, qty: 1 },
        { price: 101, qty: 2 },
      ],
    })
    expect(toLevels(b, 'bids')).toEqual([
      [100, 2],
      [99, 1],
    ])
    expect(bookLevels(b, 'buy')).toEqual([
      [101, 2],
      [102, 1],
    ])
    expect(bookLevels(emptyBook(), 'buy')).toBeNull() // no snapshot yet
  })
})

describe('Bybit perp helpers', () => {
  it('annualizes per funding interval (8h default, hourly, 4h)', () => {
    // 0.0001/8h → ×3/day ×365 = 10.95%/yr
    expect(bybitFundingYrPct(0.0001, 480)).toBeCloseTo(10.95, 6)
    expect(bybitFundingYrPct(0.0001, 60)).toBeCloseTo(87.6, 6)
    expect(bybitFundingYrPct(0.0001, null)).toBeCloseTo(10.95, 6) // default 8h
    expect(bybitFundingYrPct(null, 480)).toBeNull()
  })

  it('isSameStock: the METAUSDT-could-be-a-memecoin guard', () => {
    expect(isSameStock(610.4, 610.09)).toBe(true) // real META perp vs NAV
    expect(isSameStock(0.42, 610.09)).toBe(false) // memecoin squatting the ticker
    expect(isSameStock(640, 610)).toBe(true) // within 5%
    expect(isSameStock(650, 610)).toBe(false) // beyond 5%
    expect(isSameStock(null, 610)).toBe(false)
    expect(isSameStock(610, null)).toBe(false)
  })
})
