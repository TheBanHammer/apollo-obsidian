// Builds the three files Obsidian loads, into dist/apollo-notes, and a zip of that folder. main.js is also put beside
// manifest.json, which is where Obsidian's review looks for it.
import { build } from 'esbuild'
import JSZip from 'jszip'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { fileURLToPath } from 'url'

const here = path => fileURLToPath(new URL(path, import.meta.url))
const out = here('dist/apollo-notes')
rmSync(here('dist'), { recursive: true, force: true })
mkdirSync(out, { recursive: true })
await build({
  entryPoints: [here('src/main.ts')], outfile: `${out}/main.js`, bundle: true, format: 'cjs', target: 'es2023',
  // textDiff.js is the server's own, and its import has to be found from here.
  alias: { 'fast-diff': here('node_modules/fast-diff') },
  external: ['obsidian', '@codemirror/state', '@codemirror/view'], minify: true, logLevel: 'info',
})
cpSync(`${out}/main.js`, here('main.js'))
const zip = new JSZip()
for (const name of ['manifest.json', 'styles.css']) cpSync(here(name), `${out}/${name}`)
for (const name of ['main.js', 'manifest.json', 'styles.css']) zip.file(`apollo-notes/${name}`, readFileSync(`${out}/${name}`))
writeFileSync(here('dist/apollo-notes.zip'), await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
