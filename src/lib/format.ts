export function fmt(x: number | null | undefined, nd = 2): string {
  if (x == null || !Number.isFinite(x)) return 'n/a'
  return x.toLocaleString('en-US', { minimumFractionDigits: nd, maximumFractionDigits: nd })
}

export function signed(x: number | null | undefined, nd = 2): string {
  if (x == null || !Number.isFinite(x)) return 'n/a'
  return (x >= 0 ? '+' : '') + x.toFixed(nd)
}

// compact duration for "signal seen for" tags: 45s · 12m · 3h · 2d
export function dur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 90) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 90) return `${m}m`
  const h = Math.round(m / 60)
  if (h < 48) return `${h}h`
  return `${Math.round(h / 24)}d`
}

export function agoSecs(iso: string): number {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? 0 : Math.max(0, Math.round((Date.now() - t) / 1000))
}
