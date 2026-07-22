// Standalone — deliberately NOT reusing vite.config.ts: its devtools/
// tanstackStart/nitro plugins have no business running under the test runner.
import { defineConfig } from 'vitest/config'
import path from 'node:path'

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
      '#': path.resolve(import.meta.dirname, 'src'),
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
  },
})
