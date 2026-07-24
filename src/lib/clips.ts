// Clip sizes (USD notional) for the depth-aware NET spread — shared by the
// server refinement (depth.ts) and the UI size selector. Kept in its own tiny
// module so the client bundle doesn't drag in the server fetchers.
export const CLIP_SIZES = [1_000, 5_000, 25_000]
export const DEFAULT_CLIP = 5_000 // capturable (and streaks/stats) are judged at this size
