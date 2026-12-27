import { existsSync } from 'fs'
import { resolve } from 'path'
import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'url'

const here = path => fileURLToPath(new URL(path, import.meta.url))
// The tests bring their own stand-in for Apollo's server. APOLLO names a checkout of the real one to run them on instead.
const apollo = process.env.APOLLO && resolve(process.env.APOLLO)
if (apollo && !existsSync(`${apollo}/plugin-tests/server.js`)) throw new Error(`There's no checkout of Apollo in ${apollo}`)

export default defineConfig({
  resolve: { alias: { obsidian: here('tests/fake/obsidian.ts'), 'fast-diff': here('node_modules/fast-diff') } },
  test: { testTimeout: 60_000, env: apollo ? { APOLLO: apollo } : {} },
})
