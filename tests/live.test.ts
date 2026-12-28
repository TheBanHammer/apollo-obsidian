// Live editing over real connections, with timings shortened.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { changesBetween } from '../src/changes.js'
import { LiveNotes, TIMES, type Pane, type Person } from '../src/live.js'
import { KeptChanging } from '../src/engine.js'
import { hunks, LiveNote, type TextChange } from '../src/session.js'
import { fromBase64, toBase64, view } from '../src/doc.js'
import { device, Offline, startApollo, type TestApollo as Apollo, type Device } from './apollo.js'

Object.assign(globalThis, { window: globalThis })
Object.assign(TIMES, { send: 4, keep: 25, typing: 40, grace: 80, justTyped: 400, answer: 400, tick: 15, news: 5, retry: [10, 20, 40] })
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
async function until(what: () => unknown, message = 'Never happened') {
  for (let n = 0; n < 600; n++) { if (await what()) return; await sleep(10) }
  throw new Error(message)
}
const CLAUDE = { kind: 'assistant', name: 'Claude', id: 'assistant:1' }

class FakePane implements Pane {
  content: string; at = 0; open = true; busy = false
  people: Person[] = []; told: [string, string[]][] = []; got: [TextChange[], string | undefined][] = []
  constructor(public d: LiveDevice, public name: string) { this.content = d.d.files.files.get(name)!.text }
  path() { return this.d.d.files.files.has(this.name) ? this.name : null }
  file() { return this }
  visible() { return this.open }
  text() { return this.content }
  composing() { return this.busy }
  cursor() { return this.open ? { anchor: this.at, head: this.at } : null }
  apply(changes: TextChange[]) {
    // The cursor moves with the text it's in, as an editor's does.
    let moved = 0
    for (const c of changes) if (c.from < this.at) moved += c.text.length - (Math.min(c.to, this.at) - c.from)
    this.at += moved
    for (const c of [...changes].reverse()) this.content = this.content.slice(0, c.from) + c.text + this.content.slice(c.to)
  }
  change(changes: TextChange[], by: any) { this.apply(changes); this.got.push([changes, by?.name]) }
  show(people: Person[]) { this.people = people }
  away(before: string, who: string[]) { this.told.push([before, who]) }
  type(from: number, to: number, text: string) {
    const c = [{ from, to, text }]
    this.apply(c)
    this.at = from + text.length
    this.d.live?.edited(this, c, false)
    this.saveTimer ??= setTimeout(() => this.save(), 20)
  }
  saveTimer: any = null
  save() { clearTimeout(this.saveTimer); this.saveTimer = null; const f = this.d.d.files.files.get(this.name); if (f && f.text !== this.content) this.d.d.files.put(this.name, this.content) }
}

class LiveDevice {
  panes = new Set<FakePane>(); live: LiveNotes | null = null; timer: any = null; busy: Promise<void> | null = null; dead = false; out = false
  constructor(public d: Device, private url: string) {
    const { files } = d, write = files.write.bind(files)
    // As vault.ts does: an open note is changed through its editor.
    files.write = async (path, expected, text) => {
      const pane = [...this.panes].find(p => p.name === path && p.open)
      if (!pane) return write(path, expected, text)
      if (pane.content !== expected) return false
      const changes = changesBetween(expected, text)
      pane.apply(changes)
      this.live?.edited(pane, changes, false)
      pane.save()
      return true
    }
  }
  start() {
    this.dead = false
    const { engine } = this.d, self = this
    this.live = new LiveNotes(this.url, this.d.token, {
      panes: () => this.panes,
      goLive: (p, s) => engine.goLive(p, s), keepLive: (i, s) => engine.keepLive(i, s),
      leaveLive: (i, s, t) => engine.leaveLive(i, s, t, () => sleep(5)),
      saveFile: async p => { for (const pane of self.panes) if (pane.name === p) pane.save() },
      round: async () => { await this.busy; await this.round() },
      soon: ms => this.soon(ms), changed() {}, signedOut: () => { this.out = true },
    })
    this.live.difference = changesBetween
    this.soon(0)
  }
  soon(ms = 10) { if (!this.dead) { clearTimeout(this.timer); this.timer = setTimeout(() => void this.round(), ms) } }
  round(): Promise<void> {
    return this.busy ??= (async () => {
      const { live } = this
      for (const p of this.panes) if (p.open) p.save()
      try { await this.d.sync() } catch (err) { if (!(err instanceof Offline) && !(err instanceof KeptChanging)) throw err; this.soon(20) }
      if (live === this.live) live?.refresh()
    })().finally(() => { this.busy = null })
  }
  open(name: string) { const p = new FakePane(this, name); this.panes.add(p); this.live?.refresh(); return p }
  shut(pane: FakePane) { pane.save(); pane.open = false; this.panes.delete(pane); this.live?.closing(pane) }
  isLive(name = 'T.md') { return this.live?.isLive(name) }
  /** The connection goes, as it does when Wi-Fi does. */
  drop() { (this.live as any)?.socket?.close() }
  /** Obsidian is killed: nothing more is saved or sent. */
  async crash() {
    const { live } = this
    this.dead = true
    clearTimeout(this.timer)
    for (const p of this.panes) { clearTimeout(p.saveTimer); p.open = false }
    this.panes.clear()
    const l = live as any
    l.closed = true
    clearInterval(l.ticker)
    for (const s of l.sessions.values()) { s.live.over = true; clearTimeout(s.keepTimer) }
    l.sessions.clear()
    l.drop()
    this.live = null
    await this.busy
    this.d.restart()
  }
  async stop() { this.dead = true; clearTimeout(this.timer); const { live } = this; this.live = null; await live?.close(); clearTimeout(this.timer) }
}

let apollo: Apollo, url: string, made: LiveDevice[]
beforeEach(async () => { apollo = await startApollo(); url = await apollo.listen(); made = [] })
afterEach(async () => { for (const d of made) await d.stop(); await apollo.close() })
async function join(on = apollo, at = url) { const d = new LiveDevice(await device(on), at); made.push(d); await d.d.sync(); d.start(); return d }
const saved = () => apollo.notes().T

describe('a note open on two devices', () => {
  it("shows each one's typing on the other, and saves it, without the file being written by the plugin", async () => {
    apollo.add('T', 'one\ntwo\n')
    const a = await join(), b = await join(), pa = a.open('T.md'), pb = b.open('T.md')
    await until(() => a.isLive() && b.isLive())
    pa.type(3, 3, ' more')
    pb.type(4, 7, 'TWO')
    await until(() => pa.content === pb.content && pa.content === 'one more\nTWO\n')
    await until(() => saved() === pa.content)
    expect(pb.got.some(([c]) => c.some(x => x.text === ' more'))).toBe(true)
    a.shut(pa); b.shut(pb)
    await until(() => !a.isLive() && !b.isLive())
    await a.d.sync(); await b.d.sync()
    expect(a.d.files.texts()).toEqual({ T: 'one more\nTWO\n' })
    expect(b.d.files.texts()).toEqual(a.d.files.texts())
    expect(await a.d.engine.conflicts()).toEqual([])
  })

  it('shows where the other one is, and that they are typing, until they go', async () => {
    apollo.add('T', 'one\ntwo\n')
    const a = await join(), b = await join(), pa = a.open('T.md'), pb = b.open('T.md')
    await until(() => a.isLive() && b.isLive())
    pb.at = 5; b.live!.moved()
    await until(() => pa.people[0]?.head === 5)
    pa.type(0, 0, 'zero ') // Their place moves along with the text it's in.
    await until(() => pb.content.startsWith('zero') && pa.people[0]?.head === 10)
    pb.type(10, 10, '!')
    await until(() => pa.people[0]?.typing)
    await until(() => pa.people[0]?.typing === false)
    b.shut(pb)
    await until(() => !pa.people.length)
  })

  it("holds changes back while a word is being composed", async () => {
    const id = apollo.add('T', 'one\n'), a = await join(), pane = a.open('T.md')
    await until(() => a.isLive())
    pane.busy = true
    pane.type(3, 3, ' か')
    apollo.edit(id, { body: 'zero\none\n' })
    await sleep(80)
    pane.type(4, 5, 'かな')
    await sleep(40)
    expect(pane.content).toBe('one かな\n')
    pane.busy = false
    await until(() => pane.content === 'zero\none かな\n')
    await until(() => saved() === 'zero\none かな\n')
  })

  it('starts again after being asleep, with a connection that died without saying so', async () => {
    const id = apollo.add('T', 'one\n'), a = await join(), pane = a.open('T.md')
    await until(() => a.isLive())
    const dead = (a.live as any).socket
    dead.onmessage = dead.onclose = null
    dead.send = () => {}
    pane.type(3, 3, ' more')
    apollo.edit(id, { body: 'zero\none\n' })
    a.live!.restart()
    await until(() => pane.content === 'zero\none more\n' && saved() === 'zero\none more\n')
  })

  it("marks what changed while it was closed, and says it was Claude", async () => {
    const id = apollo.add('T', 'one\n'), a = await join(), pane = a.open('T.md')
    await until(() => a.isLive())
    a.shut(pane)
    await until(() => !a.isLive())
    apolloEdit(id, 'one\nadded\n')
    await until(() => a.d.text('T') === 'one\nadded\n')
    const again = a.open('T.md')
    await until(() => a.isLive())
    expect(again.told).toEqual([['one\n', ['Claude']]])
    a.shut(again); await until(() => !a.isLive())
    const third = a.open('T.md'); await until(() => a.isLive())
    expect(third.told).toEqual([])
  })

  it('a rename or a move while it is open leaves the typing alone', async () => {
    const id = apollo.add('T', 'one\n'), a = await join(), pane = a.open('T.md')
    await until(() => a.isLive())
    pane.type(3, 3, ' more')
    apollo.edit(id, { title: 'New' })
    await until(() => a.d.files.files.has('New.md'), 'no New')
    pane.name = 'New.md'
    pane.type(8, 8, '!')
    await until(() => apollo.notes().New === 'one more!\n', JSON.stringify([apollo.notes(), pane.content, a.isLive('New.md')]))
    expect(a.isLive('New.md')).toBe(true)
  })

  it('deleted elsewhere while open: the file goes, unless something was typed that never arrived', async () => {
    const id = apollo.add('T', 'one\n'), a = await join()
    a.open('T.md')
    await until(() => a.isLive())
    apollo.edit(id, { deleted_at: '2026-12-27' })
    await until(() => !a.d.files.files.size)
    expect(apollo.notes()).toEqual({})
  })

  it('deleted here just after typing in it stays deleted', async () => {
    apollo.add('T', 'one\n')
    const a = await join(), pane = a.open('T.md')
    await until(() => a.isLive())
    pane.type(3, 3, ' more')
    await until(() => saved() === 'one more\n')
    a.shut(pane); a.d.files.files.delete('T.md'); a.soon()
    await until(() => !Object.keys(apollo.notes()).length)
    await sleep(60)
    expect(a.d.files.files.size).toBe(0)
  })

  it('stops, and says so, when the device is disconnected in Apollo', async () => {
    apollo.add('T', 'one\n')
    const a = await join(), pane = a.open('T.md')
    await until(() => a.isLive())
    apollo.disconnectAll()
    pane.type(0, 0, 'x')
    await until(() => a.out)
    expect(saved()).toBe('one\n')
    expect(pane.content).toBe('xone\n')
  })
})
const apolloEdit = (id: string, body: string, on = apollo) => { on.applyAs(id, { body }, CLAUDE) }

describe('one live note', () => {
  it('goes back to the same place after others type, and knows its own edits', () => {
    const start = new LiveNote('n', fromBase64(toBase64(new LiveNote('x', new Uint8Array([0, 0])).state().doc)))
    start.typed([{ from: 0, to: 0, text: 'hello world' }])
    const sent = start.take()!, other = new LiveNote('n', start.state().doc), seen: string[] = []
    other.onText = c => seen.push(...c.map(x => x.text))
    other.received(sent, null)
    expect(seen).toEqual(['hello world'])
    const spot = other.mark(6)
    start.typed([{ from: 0, to: 5, text: 'goodbye' }])
    other.received(start.take()!, null)
    expect(other.text).toBe('goodbye world')
    expect(other.find(spot)).toBe(8)
    expect(other.find({ nonsense: 1 })).toBeNull()
    expect(start.waiting()).toHaveLength(2)
    start.received(sent, null)
    expect(view(start.state().doc).body).toBe('hello world')
    expect(start.waiting()).toHaveLength(1)
  })
  it('says what was there before, one change at a time', () => {
    const before = 'Four nights, flying out.\nPack bags\nCall bank\n', after = 'Five nights, driving out.\nPack bags\n'
    expect(hunks(changesBetween(before, after), before)).toEqual([
      { from: 0, to: 4, before: 'Four' }, { from: 13, to: 20, before: 'flying' }, { from: after.length - 1, to: after.length - 1, before: '\nCall bank' },
    ])
  })
})

// Two devices, a browser's worth of server edits, and everything that can go wrong, many at once.
describe('at random', () => {
  const runs = Number(process.env.RUNS ?? 60)
  it('ends the same everywhere, with nothing lost or typed twice', async () => {
    for (let s = 0; s < runs; s += 20) await Promise.all(Array.from({ length: Math.min(20, runs - s) }, (_, i) => scramble(Number(process.env.SEED ?? 0) + s + i)))
    expect(counted.stuck, JSON.stringify(counted)).toBeLessThanOrEqual(1 + counted.words / 1000)
  }, 300_000)
})

async function scramble(start: number) {
  let seed = start * 7919 + 1, n = 0
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 }
  const apollo = await startApollo(), url = await apollo.listen(), log: string[] = []
  const id = apollo.add('T', 'one\ntwo\nthree\nfour\nfive\n')
  const devices = [await join(apollo, url), await join(apollo, url)], words: string[] = [], risky = new Set<string>()
  const pane = (d: LiveDevice) => [...d.panes][0]
  // Words that start alike can't be told apart while one is half typed, so each writer has a letter.
  // Each writes in their own part of a line, so nobody lands in the middle of someone else's word: one at the end, one at the
  // start, and Claude after the word that was there first.
  const spot = (text: string, whose: number) => {
    const found = [...text.matchAll([/(?=\n)/g, /(?<=^)(?=.)/gm, /(?<=\b(one|two|three|four|five))(?= |\n)/g][whose])].map(m => m.index!)
    return found.length ? found[Math.floor(rnd() * found.length)] : text.length
  }
  for (let step = 0; step < 70; step++) {
    const d = devices[rnd() < 0.5 ? 0 : 1], who = devices.indexOf(d), p = pane(d), r = rnd()
    if (r < 0.6) {
      if (!p) { if (d.d.files.files.has('T.md')) { d.open('T.md'); log.push(`${who} open`) } }
      else {
        const w = `${'ab'[who]}${++n}x`; words.push(w)
        // Letter by letter, so a drop can land in the middle of a word.
        let at = spot(p.content, who); log.push(`${who} type ${w}`)
        for (const ch of who ? `${w} ` : ` ${w}`) { p.type(at, at, ch); at = p.at; if (rnd() < 0.2) await sleep(1); if (pane(d) !== p) break; at = p.at }
      }
    } else if (r < 0.68) { const w = `c${++n}x`; words.push(w); const t = apollo.notes().T; const at = spot(t, 2); apollo.applyAs(id, { body: `${t.slice(0, at)} ${w}${t.slice(at)}` }, CLAUDE); log.push(`claude ${w}`) }
    else if (r < 0.75) { d.drop(); log.push(`${who} drop`) }
    else if (r < 0.79) { d.drop(); d.d.net.fail = () => 'before'; log.push(`${who} away`); setTimeout(() => { d.d.net.fail = () => {} }, rnd() * 250) }
    else if (r < 0.85 && p) { d.shut(p); log.push(`${who} shut`) }
    else if (r < 0.88) {
      // Obsidian itself saves every couple of seconds, so what was typed since is gone from the file. It may have reached Apollo.
      const file = d.d.files.files.get('T.md')?.text ?? ''
      for (const w of p?.content.match(/[abc]\d+x?/g) ?? []) if (!new RegExp(`\\b${w}\\b`).test(file)) risky.add(w)
      await d.crash(); d.start(); log.push(`${who} crash`)
    }
    await sleep(rnd() * 12)
  }
  for (const d of devices) { d.d.net.fail = () => {}; for (const p of [...d.panes]) d.shut(p) }
  await sleep(30)
  for (const d of devices) await d.stop()
  for (let i = 0; i < 4; i++) for (const d of devices) await d.d.sync()
  let message = `seed ${start}\n${log.join('\n')}`
  const texts = devices.map(d => d.d.text('T')), said = apollo.notes().T
  expect(texts, message).toEqual([said, said])
  const conflicts = (await Promise.all(devices.map(d => d.d.engine.conflicts()))).flat().length
  for (const w of words) {
    // No word is part of another, so one that ended up against its neighbour still counts as there. That's rare, and kept so below.
    const times = said.split(w).length - 1
    if (times && !new RegExp(`\\b${w}\\b`).test(said)) counted.stuck++
    if (!risky.has(w) && !times) message += `\n${blame(apollo, w)}`
    if (!risky.has(w)) expect(times, `${w} lost, ${message}\n${said}`).toBeGreaterThan(0)
    if (!conflicts) expect(times, `${w} doubled, ${message}\n${said}`).toBeLessThan(2)
  }
  counted.conflicts += conflicts; counted.words += words.length; counted.risky += risky.size
  await apollo.close()
}
/** Which saved change took a word out. */
function blame(apollo: Apollo, word: string) {
  const doc = new Y.Doc(), says = () => doc.getText('body').toString()
  const rows = apollo.updates()
  return rows.map(row => {
    const before = says()
    Y.applyUpdate(doc, new Uint8Array(row.update))
    return before.includes(word) && !says().includes(word) ? `${row.id} ${row.source_id}: ${JSON.stringify(before)} -> ${JSON.stringify(says())}` : ''
  }).filter(Boolean).join('\n') || 'never reached Apollo whole'
}
const counted = { conflicts: 0, words: 0, risky: 0, stuck: 0 }
