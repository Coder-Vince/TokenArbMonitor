import { defineConfig, loadEnv } from 'vite'
import { devtools } from '@tanstack/devtools-vite'

import { tanstackStart } from '@tanstack/react-start/plugin/vite'

import { nitro } from 'nitro/vite'

import viteReact from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Nitro turns the bare fetch handler into a deployable server and picks its
// preset from the environment: Vercel's builder sets VERCEL=1 and gets the
// Build Output API, everything else falls back to a Node server at
// .output/server/index.mjs.
const config = defineConfig(({ mode }) => {
  // Bridge .env → process.env for server-side code in dev (the feed layer and
  // Jupiter client read process.env.JUP_API_KEY at module load). Production
  // gets real env vars (fly secrets / Vercel env), which always win.
  const env = loadEnv(mode, process.cwd(), '')
  for (const k of ['JUP_API_KEY']) {
    if (env[k] && !process.env[k]) process.env[k] = env[k]
  }
  return {
    resolve: { tsconfigPaths: true },
    plugins: [devtools(), tailwindcss(), tanstackStart(), nitro(), viteReact()],
  }
})

export default config
