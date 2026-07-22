export function fmt(x: number | null | undefined, nd = 2): string {
  if (x == null || !Number.isFinite(x)) return 'n/a'
  return x.toLocaleString('en-US', { minimumFractionDigits: nd, maximumFractionDigits: nd })
}

export function signed(x: number | null | undefined, nd = 2): string {
  if (x == null || !Number.isFinite(x)) return 'n/a'
  return (x >= 0 ? '+' : '') + x.toFixed(nd)
}

export function agoSecs(iso: string): number {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? 0 : Math.max(0, Math.round((Date.now() - t) / 1000))
}
