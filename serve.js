// Production entry.
//
// `vite build` emits a web-standard fetch handler at dist/server/server.js — it
// has no listener and reads no PORT, so nothing runs it on its own. This binds
// it: static assets out of dist/client first, everything else to SSR.
//
// Deliberately a single always-on process. The snapshot cache in
// src/lib/snapshot.fn.ts is a module-level variable, so it only dedupes venue
// API calls while one process serves every request. Running this behind a
// serverless/multi-instance setup would give each instance its own cache and
// multiply the calls hitting Kraken/Bybit/Jupiter from one IP.
import { serve } from 'srvx'
import { serveStatic } from 'srvx/static'
import handler from './dist/server/server.js'

const port = process.env.PORT || 3000

serve({
  port,
  hostname: '0.0.0.0', // containers need this; localhost would not accept external traffic
  middleware: [serveStatic({ dir: 'dist/client' })],
  fetch: handler.fetch,
})

console.log(`TokenArb Monitor listening on 0.0.0.0:${port}`)
