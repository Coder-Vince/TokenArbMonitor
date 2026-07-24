// One-off augmenter: map each universe ticker to its Ondo Global Markets mint
// on Solana (symbol '<TICKER>on', name contains 'Ondo'). Merges ondo_mint +
// ondo_decimals into src/data/universe.json in place (idempotent; preserves
// every other field). Re-run after regenerating universe.json from the
// collector's discover.py.
//
//   node scripts/discover-ondo.mjs
//
// ~168 searches at 400ms spacing ≈ 1-2 min (Jupiter lite tier rate limits).
import { readFileSync, writeFileSync } from 'node:fs'

const PATH = new URL('../src/data/universe.json', import.meta.url)
const HOST = process.env.JUP_API_KEY ? 'https://api.jup.ag' : 'https://lite-api.jup.ag'
const HEADERS = process.env.JUP_API_KEY ? { 'x-api-key': process.env.JUP_API_KEY } : {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const data = JSON.parse(readFileSync(PATH, 'utf8'))
const names = Object.keys(data.names)
let found = 0
let missed = 0

for (const [i, name] of names.entries()) {
  // resumable: absent = not yet searched; null = searched, no Ondo listing
  if ('ondo_mint' in data.names[name]) continue
  const symbol = `${name}on`
  try {
    const res = await fetch(
      `${HOST}/tokens/v2/search?query=${encodeURIComponent(symbol)}`,
      { headers: HEADERS },
    )
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const hits = await res.json()
    // Symbol + name alone can be gamed by imposter tokens; every verified Ondo
    // GM mint uses the 'ondo' vanity suffix — require it (false negatives are
    // safer than quoting a fake).
    const hit = (hits ?? []).find(
      (t) =>
        t.symbol === symbol &&
        typeof t.name === 'string' &&
        t.name.includes('Ondo') &&
        typeof t.id === 'string' &&
        t.id.endsWith('ondo'),
    )
    if (hit && hit.id && Number.isInteger(hit.decimals)) {
      data.names[name].ondo_mint = hit.id
      data.names[name].ondo_decimals = hit.decimals
      found++
      console.log(`[${i + 1}/${names.length}] ${name} → ${hit.id} (d${hit.decimals})`)
    } else {
      data.names[name].ondo_mint = null
      data.names[name].ondo_decimals = null
      missed++
    }
  } catch (e) {
    // leave whatever the file already has for this name
    missed++
    console.error(`[${i + 1}/${names.length}] ${name}: ${e.message}`)
  }
  await sleep(2_500)
}

writeFileSync(PATH, JSON.stringify(data, null, 1) + '\n')
console.log(`done: ${found} mapped, ${missed} without an Ondo mint`)
