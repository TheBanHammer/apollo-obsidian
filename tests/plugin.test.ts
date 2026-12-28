// The whole plugin, from pressing Connect, against a server and a stand-in for Obsidian.
import 'fake-indexeddb/auto'
import { readFileSync } from 'fs'
import { beforeEach, describe, expect, it } from 'vitest'
import * as fake from './fake/obsidian.js'
import { startApollo, type TestApollo as Apollo } from './apollo.js'

Object.assign(globalThis, { window: globalThis, document: { hidden: false, documentElement: { style: {} }, createElement: () => ({}), addEventListener() {} } })
// These talk to the server directly, so there's nothing for a live connection to reach. live.test.ts has one.
Object.assign(globalThis, { activeDocument: globalThis.document, MutationObserver: class { observe() {} disconnect() {} } })
globalThis.WebSocket = class { close() {} send() {} } as any
const { default: ApolloNotes } = await import('../src/main.js')
const { startConnecting } = await import('../src/connect.js')
const { readAddress } = await import('../src/api.js')
const { changesBetween } = await import('../src/changes.js')
const { LocalStore } = await import('../src/store.js')
const { Replaced } = await import('../src/types.js')

let apollo: Apollo
beforeEach(async () => {
  apollo = await startApollo()
  fake.answers.length = fake.asked.length = fake.notices.length = 0
  online()
})
const online = () => {
  fake.net.request = r => apollo.request(r.method, r.url.replace('https://apollo.test', ''), { body: r.body, headers: { ...r.headers, ...(r.contentType && { 'content-type': r.contentType }) } })
}
async function plug(app = new fake.App(), data: any = null) {
  const plugin: any = new (ApolloNotes as any)(app, data)
  await plugin.onload()
  return { app, plugin, settle: async () => { await plugin.round() } }
}
/** What the browser does when Allow is pressed. */
async function allow(url: string) {
  const q = new URL(url).searchParams
  return { code: await apollo.allow(q.get('name')!, q.get('challenge')!), state: q.get('state')! }
}
async function connected(folder = 'Apollo') {
  const p = await plug()
  p.plugin.saved.folder = folder
  const { code, state } = await allow(await startConnecting(p.app as any, 'https://apollo.test', 'MacBook'))
  fake.answers.push('Start syncing')
  await p.plugin.finish(code, state)
  await p.settle()
  if (p.plugin.status !== 'synced') throw new Error(`${p.plugin.statusText} ${p.plugin.problem} ${fake.notices}`)
  return p
}
const texts = (app: fake.App) => Object.fromEntries(app.vault.getMarkdownFiles().map(f => [f.path, f.text]).sort())

describe('the plugin', () => {
  it('connects, asks before joining, and syncs both ways', async () => {
    const f = apollo.folder('Travel'); apollo.add('Lisbon', 'Four nights', f)
    const { app, plugin, settle } = await connected()
    expect(fake.asked[0]).toEqual({ title: 'Start syncing with Apollo?', body: ['1 note will be added here from Apollo.'] })
    expect(texts(app)).toEqual({ 'Apollo/Travel/Lisbon.md': 'Four nights' })
    expect(plugin.statusText).toBe('Apollo: synced')

    await app.vault.create('Apollo/New.md', 'made here')
    await app.vault.create('Private.md', 'outside the folder')
    await app.vault.rename(app.vault.getFolderByPath('Apollo/Travel')!, 'Apollo/Trips')
    await settle()
    expect(apollo.notes()).toEqual({ New: 'made here', 'Trips/Lisbon': 'Four nights' })
    expect(JSON.stringify(plugin.data)).not.toContain(plugin.token)
  })

  it("changes an open note through its editor, and doesn't touch what's being typed", async () => {
    const id = apollo.add('T', 'one\ntwo\n')
    const { app, settle } = await connected()
    const view = new fake.MarkdownView(app.vault.getFileByPath('Apollo/T.md')!, app.vault)
    app.views.push(view)
    view.text = 'one\ntwo\nunsaved\n'
    apollo.edit(id, { body: 'zero\none\ntwo\n' })
    await settle()
    expect(view.text).toBe('zero\none\ntwo\nunsaved\n')
    expect(view.undo).toEqual([[{ from: 0, to: 0, text: 'zero\n' }]])
    expect(apollo.notes()).toEqual({ T: 'zero\none\ntwo\nunsaved\n' })
    const { mtime } = view.file.stat
    await settle(); await settle()
    expect(view.file.stat.mtime).toBe(mtime) // Nothing to save, so nothing is.
  })

  it("follows Apollo's renames without taking its own for the user's", async () => {
    const f = apollo.folder('F'), x = apollo.add('X', 'x', f)
    const { app, settle } = await connected()
    apollo.setFolder(f, 'G'); apollo.edit(x, { title: 'Y' })
    await settle(); await settle()
    expect(texts(app)).toEqual({ 'Apollo/G/Y.md': 'x' })
    expect(apollo.notes()).toEqual({ 'G/Y': 'x' })
  })

  it('keeps Windows line endings', async () => {
    const id = apollo.add('T', 'one\ntwo')
    const { app, settle } = await connected()
    await app.vault.modify(app.vault.getFileByPath('Apollo/T.md')!, 'one\r\ntwo\r\nthree')
    await settle()
    expect(apollo.notes().T).toBe('one\ntwo\nthree')
    apollo.edit(id, { body: 'one\ntwo\nthree\nfour' })
    await settle()
    expect(texts(app)['Apollo/T.md']).toBe('one\r\ntwo\r\nthree\r\nfour')
  })

  it('carries on after a restart, and after being offline', async () => {
    const { app, plugin } = await connected()
    fake.net.request = async () => { throw new Error('no network') }
    await app.vault.create('Apollo/Offline.md', 'x')
    await plugin.round()
    expect(plugin.statusText).toBe('Apollo: offline')
    fake.net.request = async () => ({ status: 502, text: '<html>Bad gateway</html>' })
    await plugin.round()
    expect(plugin.statusText).toBe('Apollo: offline')
    online()
    const again = await plug(app, plugin.data)
    await again.settle()
    expect(fake.asked).toHaveLength(1)
    expect(apollo.notes()).toEqual({ Offline: 'x' })
  })

  it('says so when disconnected in Apollo, and leaves the notes', async () => {
    apollo.add('T', 'x')
    const { app, plugin } = await connected()
    apollo.disconnectAll()
    await plugin.round()
    expect(plugin.statusText).toBe('Apollo: disconnected')
    expect(texts(app)).toEqual({ 'Apollo/T.md': 'x' })
  })

  it('disconnects itself in Apollo too, and can connect again to the same notes', async () => {
    apollo.add('T', 'x')
    const { app, plugin, settle } = await connected()
    await plugin.disconnect()
    expect(plugin.connected).toBe(false)
    expect(apollo.devices()).toBe(0)
    const { code, state } = await allow(await startConnecting(app as any, 'https://apollo.test', 'MacBook'))
    fake.answers.push('Start syncing')
    await plugin.finish(code, state)
    await settle()
    expect(texts(app)).toEqual({ 'Apollo/T.md': 'x' })
    expect(apollo.notes()).toEqual({ T: 'x' })
  })

  it('does nothing after Not now until told to', async () => {
    apollo.add('T', 'x')
    const p = await plug(), { code, state } = await allow(await startConnecting(p.app as any, 'https://apollo.test', 'Mac'))
    fake.answers.push('Not now')
    await p.plugin.finish(code, state); await p.settle()
    expect(p.plugin.statusText).toBe('Apollo: paused')
    expect(texts(p.app)).toEqual({})
    fake.answers.push('Start syncing')
    await p.plugin.syncNow()
    expect(texts(p.app)).toEqual({ 'Apollo/T.md': 'x' })
  })

  it("refuses a code it didn't ask for", async () => {
    const { plugin, app } = await plug()
    await plugin.finish('x', 'y')
    const mine = await allow(await startConnecting(app as any, 'https://apollo.test', 'Mac'))
    await plugin.finish(mine.code, 'someone else')
    const theirs = await allow(await startConnecting(new fake.App() as any, 'https://apollo.test', 'Mac'))
    await plugin.finish(theirs.code)
    expect(plugin.connected).toBe(false)
    expect(fake.notices).toHaveLength(3)
  })
})

describe('small things', () => {
  it.each([['apollo.test', 'https://apollo.test'], [' https://apollo.test/notes ', 'https://apollo.test'], ['http://localhost:3000', 'http://localhost:3000'],
    ['http://apollo.test', null], ['', null], ['javascript:alert(1)', null], ['ftp://x', null]])('reads the address %j', (typed, address) => {
    expect(readAddress(typed)).toBe(address)
  })
  it('works out changes that turn one text into another', () => {
    for (const [from, to] of [['a b c', 'a x c d'], ['', 'x'], ['x', ''], ['one\ntwo', 'two\none'], ['😀 a', '😁 a b']]) {
      let text = from
      for (const c of changesBetween(from, to).reverse()) text = text.slice(0, c.from) + c.text + text.slice(c.to)
      expect(text).toBe(to)
    }
  })
})

describe.each(['1.12.0', '1.13.0'])('the settings page in Obsidian %s', version => {
  beforeEach(() => { fake.version.is = version })
  const open = (tab: any) => (version === '1.13.0' ? tab.update() : tab.display())
  const names = (tab: any) => tab.containerEl.rows.map((r: any) => r.shown.name)
  const field = (tab: any, name: string) => tab.containerEl.rows.find((r: any) => r.shown.name === name).shown.fields[0]

  it('asks where Apollo is, then has the choices once connected', async () => {
    const { plugin } = await plug()
    open(plugin.tab)
    expect(names(plugin.tab)).toEqual(['Apollo address', 'Folder for Apollo notes', 'Name for this device', 'Connect to Apollo'])
    expect(field(plugin.tab, 'Apollo address').value).toBe(plugin.saved.address)

    const p = (await connected()).plugin
    expect(names(p.tab)).toEqual(['Apollo: synced', 'Synced folder', 'Connected to', 'Lines that changed in two places', 'Show other cursors',
      'Tint new words', 'Show changes since last open', 'Rebuild sync data'])
    await field(p.tab, 'Tint new words').change(false)
    expect([p.saved.tint, p.data.tint]).toEqual([false, false])

    fake.answers.push('Disconnect')
    await field(p.tab, 'Connected to').click()
    expect(names(p.tab)).toContain('Connect to Apollo')
  })
})

it.runIf(process.env.APOLLO)('compares texts with the same code as the server', async () => {
  const { TEXT_DIFF } = await import(/* @vite-ignore */ `${process.env.APOLLO}/plugin-tests/server.js`), read = (path: string) => readFileSync(path, 'utf8')
  expect(read(new URL('../src/textDiff.js', import.meta.url).pathname)).toBe(read(TEXT_DIFF))
})

it('keeps its records from a copy of the plugin that is still closing', async () => {
  const one = new LocalStore('two copies'), two = new LocalStore('two copies'), state = await one.load()
  await one.save({ ...state, cursor: 5 }, { meta: true })
  const next = await two.load()
  expect(next.cursor).toBe(5)
  await expect(one.save({ ...state, cursor: 3 }, { meta: true })).rejects.toThrow(Replaced)
  await two.save({ ...next, cursor: 6 }, { meta: true })
  expect((await new LocalStore('two copies').load()).cursor).toBe(6)
})

it('opens its records again if the phone closed them', async () => {
  const store = new LocalStore('closed'), state = await store.load()
  ;(await (store as any).db).close()
  await store.save({ ...state, cursor: 7 }, { meta: true })
  expect((await new LocalStore('closed').load()).cursor).toBe(7)
})

it('stops waiting for answers when told to', async () => {
  const { ask, giveUp } = await import('../src/api.js')
  fake.net.request = () => new Promise(() => {})
  const asked = expect(ask('https://apollo.test', 'GET', '/folders')).rejects.toThrow("Can't reach Apollo")
  giveUp()
  await asked
})
