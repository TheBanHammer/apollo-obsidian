import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'url'

export default defineConfig({
  resolve: { alias: { obsidian: fileURLToPath(new URL('tests/fake/obsidian.ts', import.meta.url)), 'fast-diff': fileURLToPath(new URL('node_modules/fast-diff', import.meta.url)) } },
  test: { testTimeout: 60_000 },
})
