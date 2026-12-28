import { beforeEach, describe, expect, it } from 'vitest'
import { Replaced } from '../src/types.js'
import { browser, device, startApollo, type TestApollo as Apollo, type Device } from './apollo.js'

let apollo: Apollo, a: Device, b: Device
beforeEach(async () => { apollo = await startApollo(); a = await device(apollo); b = await device(apollo) })
const both = async () => { await a.sync(); await b.sync(); await a.sync() }

describe('joining', () => {
  it('says what it would do, and does nothing until told', async () => {
    const travel = apollo.folder('Travel')
    apollo.add('Only Apollo', '1'); apollo.add('Same', '2', travel); apollo.add('Differs', 'theirs')
    a.write('Only here', '4'); a.write('Travel/Same', '2'); a.write('Differs', 'mine')
    const before = a.files.texts(), there = apollo.notes()
    expect(await a.sync({})).toEqual({ kind: 'join', plan: { download: 2, upload: 2, same: 1, differ: 1 } })
    expect(a.files.texts()).toEqual(before)
    expect(apollo.notes()).toEqual(there)

    await a.sync()
    const all = { 'Only Apollo': '1', 'Travel/Same': '2', Differs: 'theirs', 'Differs (from Obsidian)': 'mine', 'Only here': '4' }
    expect(a.files.texts()).toEqual(Object.fromEntries(Object.entries(all).sort()))
    expect(apollo.notes()).toEqual(a.files.texts())
    expect(await a.sync({})).toEqual({ kind: 'synced' })
  })

  it('puts a note that is nearly the same in both together, instead of making a second one', async () => {
    const welcome = 'This is your new vault.\n\nWhen you are ready, delete this note.'
    apollo.add('Welcome', `${welcome} oo\n\nTest here\n`); a.write('Welcome', welcome)
    await a.sync()
    expect(a.files.texts()).toEqual({ Welcome: `${welcome} oo\n\nTest here\n` })
    expect(apollo.notes()).toEqual(a.files.texts())
    expect(await a.sync({})).toEqual({ kind: 'synced' })
  })

  it('pairs everything up again after losing its records, unsent edits included', async () => {
    apollo.add('Twin', 'one'); apollo.add('Twin', 'two'); apollo.add('What: now?', 'x'); apollo.add('', 'untitled')
    await a.sync()
    const files = a.files.texts(), count = Object.keys(files).length
    expect(count).toBe(4)
    await a.engine.forget()
    expect(await a.sync({})).toMatchObject({ plan: { download: 0, upload: 0, same: 4 } })
    await a.sync()
    expect(a.files.texts()).toEqual(files)
    expect(apollo.rows().length).toBe(4)
  })
})

describe('both ways', () => {
  it('carries new notes, edits, names, folders and deletions to Apollo and on to another device', async () => {
    a.write('Trips/2027/Lisbon', 'Four nights'); a.write('Loose', 'x')
    await both()
    expect(apollo.notes()).toEqual({ Loose: 'x', 'Trips/2027/Lisbon': 'Four nights' })
    expect(b.files.texts()).toEqual(a.files.texts())

    b.write('Trips/2027/Lisbon', 'Five nights')
    await b.rename('Loose.md', 'Trips/Tight.md')
    await b.sync(); await a.sync()
    expect(a.files.texts()).toEqual({ 'Trips/2027/Lisbon': 'Five nights', 'Trips/Tight': 'x' })
    expect(apollo.rows().length).toBe(2)

    a.files.files.delete('Trips/Tight.md')
    await a.sync(); await b.sync()
    expect(b.files.texts()).toEqual({ 'Trips/2027/Lisbon': 'Five nights' })
  })

  it("carries Apollo's edits, renames, moves and deletions to the files", async () => {
    const f = apollo.folder('House'), id = apollo.add('Boiler', 'old', f), gone = apollo.add('Gone', 'g')
    await a.sync()
    apollo.edit(id, { title: 'Boiler: service', body: 'new', folder_id: null })
    apollo.edit(gone, { deleted_at: '2026-12-26' })
    await a.sync()
    expect(a.files.texts()).toEqual({ 'Boiler- service': 'new' })
    a.write('Boiler- service', 'newer')
    await a.sync()
    expect(apollo.notes()).toEqual({ 'Boiler: service': 'newer' }) // The title keeps what a file name can't have.
  })

  it('merges edits made on both sides, and keeps both versions of a clash until one is chosen', async () => {
    const id = apollo.add('T', 'Book flights\nPack bags\n')
    await a.sync()
    apollo.edit(id, { body: 'Book ferries\nPack bags today\n' })
    a.write('T', 'Book trains\nPack bags\n')
    await both()
    expect(apollo.notes().T).toBe('Book ferries\nBook trains\nPack bags today\n')
    const [c] = await a.engine.conflicts()
    expect(c).toMatchObject({ mine: 'Book trains\n', theirs: 'Book ferries\n', note_id: id })
    expect(await b.engine.conflicts()).toEqual([])
    expect(await a.engine.choose(c.id, 'mine')).toBe(true)
    await both()
    expect(apollo.notes().T).toBe('Book trains\nPack bags today\n')
    expect(b.text('T')).toBe('Book trains\nPack bags today\n')
    expect(await a.engine.conflicts()).toEqual([])
  })

  it('an edit beats a deletion, whichever side it was on', async () => {
    const x = apollo.add('X', 'x'), y = apollo.add('Y', 'y')
    await both()
    apollo.edit(x, { deleted_at: '2026-12-26' }); a.write('X', 'x edited')
    apollo.edit(y, { body: 'y edited' }); a.files.files.delete('Y.md')
    await both()
    expect(apollo.notes()).toEqual({ X: 'x edited', Y: 'y edited' })
    expect(a.files.texts()).toEqual(apollo.notes())
    expect(b.files.texts()).toEqual(apollo.notes())
  })

  it('a name given here wins over one given in Apollo, and says so', async () => {
    const id = apollo.add('Old', 'x')
    await a.sync()
    apollo.edit(id, { title: 'Theirs' })
    await a.rename('Old.md', 'Mine.md')
    await a.sync()
    expect(apollo.notes()).toEqual({ Mine: 'x' })
    expect(a.files.texts()).toEqual({ Mine: 'x' })
    expect(a.notices.join()).toContain('Theirs')
  })

  it('a rename here and a move in Apollo both happen', async () => {
    const id = apollo.add('Old', 'x'), f = apollo.folder('F')
    await a.sync()
    apollo.edit(id, { folder_id: f })
    await a.rename('Old.md', 'New.md')
    await a.sync()
    expect(apollo.notes()).toEqual({ 'F/New': 'x' })
    expect(a.files.texts()).toEqual({ 'F/New': 'x' })
  })

  it('a change of capitals only', async () => {
    const id = apollo.add('trip', 'x')
    await a.sync()
    apollo.edit(id, { title: 'Trip' })
    await a.sync()
    expect(a.files.texts()).toEqual({ Trip: 'x' })
    expect(apollo.notes()).toEqual({ Trip: 'x' })
  })

  it('two notes swapping names in Apollo', async () => {
    const x = apollo.add('X', 'x'), y = apollo.add('Y', 'y')
    await a.sync()
    apollo.edit(x, { title: 'Y' }); apollo.edit(y, { title: 'X' })
    await both()
    expect(apollo.notes()).toEqual({ X: 'y', Y: 'x' })
    expect(Object.values(a.files.texts()).sort()).toEqual(['x', 'y'])
  })

  it('sends nothing when nothing changed', async () => {
    apollo.add('T', 'x'); a.write('U', 'y')
    await both(); await both()
    const n = apollo.updates().length
    await both()
    expect(apollo.updates().length).toBe(n)
  })
})

describe('folders', () => {
  it('renamed here', async () => {
    a.write('A/B/n', 'x'); await both()
    await a.rename('A', 'Z')
    await a.sync(); await b.sync()
    expect(apollo.notes()).toEqual({ 'Z/B/n': 'x' })
    expect(b.files.texts()).toEqual({ 'Z/B/n': 'x' })
    expect(apollo.folderNames()).toEqual(['B', 'Z'])
    expect([...b.files.folders].sort()).toEqual(['Z', 'Z/B'])
  })
  it('renamed, moved and deleted in Apollo', async () => {
    const p = apollo.folder('P'), q = apollo.folder('Q', p), r = apollo.folder('R')
    apollo.add('n', 'x', q); apollo.add('m', 'y', r)
    await a.sync()
    apollo.setFolder(q, 'Q2', r); apollo.setFolder(p, 'P: 2')
    await a.sync()
    expect(a.files.texts()).toEqual({ 'R/Q2/n': 'x', 'R/m': 'y' })
    expect([...a.files.folders].sort()).toEqual(['P- 2', 'R', 'R/Q2'])
    apollo.deleteFolder(r)
    await a.sync()
    expect(a.files.texts()).toEqual({})
    expect([...a.files.folders]).toEqual(['P- 2'])
  })
  it('deleted here, except what this device had not seen', async () => {
    a.write('F/n', 'x'); a.write('G/m', 'y'); await a.sync()
    const f = apollo.folders().find(f => f.name === 'F')!.id
    a.files.files.clear(); a.files.folders.clear()
    const net = a.net.fail
    let added = false
    a.net.fail = (path) => { if (path === 'GET /folders' && !added) { added = true; apollo.add('unseen', 'z', f) } }
    await a.sync()
    a.net.fail = net
    await a.sync(); await a.sync()
    expect(apollo.notes()).toEqual({ 'F/unseen': 'z' })
    expect(a.files.texts()).toEqual({ 'F/unseen': 'z' })
    expect(apollo.folderNames()).toEqual(['F'])
  })
  it('moved while Obsidian was closed keeps the same notes', async () => {
    a.write('A/n', 'some text'); await a.sync()
    const id = apollo.rows()[0].id
    await a.files.rename('A/n.md', 'C/n.md'); await a.files.removeEmptyFolder('A')
    a.restart(); await a.sync()
    expect(apollo.notes()).toEqual({ 'C/n': 'some text' })
    expect(apollo.live()[0].id).toBe(id)
    expect(apollo.folderNames()).toEqual(['C'])
  })
})

describe('when something goes wrong', () => {
  it('asks before deleting a lot, and can put them back', async () => {
    for (let i = 0; i < 20; i++) apollo.add(`n${i}`, `${i}`)
    await a.sync()
    const files = a.files.texts()
    a.files.files.clear()
    expect(await a.sync({})).toEqual({ kind: 'deletions', count: 20 })
    expect(Object.keys(apollo.notes())).toHaveLength(20)
    await a.sync({ deletions: 'restore' })
    expect(a.files.texts()).toEqual(files)
    a.files.files.clear()
    await a.sync({ deletions: 'delete' })
    expect(apollo.notes()).toEqual({})
  })
  it('does nothing if the folder itself is missing', async () => {
    apollo.add('n', 'x'); await a.sync()
    a.files.missing = true
    await expect(a.sync()).rejects.toThrow()
    expect(apollo.notes()).toEqual({ n: 'x' })
  })
  it("doesn't add an edit twice when the reply is lost, even over a clash", async () => {
    const id = apollo.add('T', 'Book flights\n')
    await a.sync()
    apollo.edit(id, { body: 'Book ferries\n' }); a.write('T', 'Book trains\n')
    a.net.fail = (_, body) => (body?.updates?.length ? 'after' : undefined)
    await expect(a.sync()).rejects.toThrow()
    a.net.fail = () => {}
    a.restart(); await a.sync(); await a.sync()
    expect(a.text('T')).toBe('Book ferries\nBook trains\n')
    expect(apollo.notes().T).toBe('Book ferries\nBook trains\n')
    expect(await a.engine.conflicts()).toHaveLength(1)
  })
  it('keeps what is typed while a round runs', async () => {
    const id = apollo.add('T', 'one\n'); await a.sync()
    apollo.edit(id, { body: 'zero\none\n' })
    a.files.before = () => { a.files.before = null; a.write('T', 'one\ntwo\n') }
    await a.sync(); await a.sync()
    expect(a.text('T')).toBe('zero\none\ntwo\n')
    expect(apollo.notes().T).toBe('zero\none\ntwo\n')
  })
  it('sends what the files have after Apollo is restored from a backup', async () => {
    const id = apollo.add('T', 'monday\n'); await a.sync()
    const restore = apollo.backup()
    a.write('T', 'monday\ntuesday\n'); a.write('New', 'n'); await a.sync()
    restore()
    await a.sync()
    expect(apollo.notes()).toEqual({ New: 'n', T: 'monday\ntuesday\n' })
    expect(a.files.texts()).toEqual(apollo.notes())
    expect(apollo.rows().map(n => n.id)).toContain(id)
  })
  it("isn't upset by the copy of the plugin it took over from, which may still be closing", async () => {
    const id = apollo.add('T', 'one\n'); await a.sync()
    const old = a.engine
    await old.goLive('T.md', () => ({ received() {} }))
    a.restart()
    apollo.edit(id, { body: 'one\ntwo\n' }); await a.sync()
    await expect(old.leaveLive(id, { doc: new Uint8Array([0, 0]), pending: [] }, 'one\n', async () => {})).rejects.toThrow(Replaced)
    a.restart()
    apollo.edit(id, { body: 'one\ntwo\nthree\n' }); await a.sync()
    expect(a.text('T')).toBe('one\ntwo\nthree\n')
  })
  it('asks again for changes that never got here', async () => {
    const id = apollo.add('T', 'one\n'); await a.sync()
    const older = a.store.saved.notes.get(id)!
    apollo.edit(id, { body: 'one\ntwo\n' }); await a.sync()
    a.store.saved.notes.set(id, older); a.write('T', 'one\n')
    a.restart()
    apollo.edit(id, { body: 'one\ntwo\nthree\n' }); await a.sync(); await a.sync()
    expect(a.text('T')).toBe('one\ntwo\nthree\n')
    expect(apollo.notes().T).toBe('one\ntwo\nthree\n')
  })
  it('sends more than one batch', async () => {
    for (let i = 0; i < 5; i++) a.write(`big${i}`, `${i} `.repeat(150_000))
    a.write('huge', 'x '.repeat(500_000))
    await both()
    expect(b.files.texts()).toEqual(a.files.texts())
  })
})

// Everything at once, in any order, with a connection that fails at any point.
describe('at random', () => {
  const runs = Number(process.env.RUNS ?? 60)
  it.each(Array.from({ length: 4 }, (_, i) => i))('ends the same everywhere and loses nothing (%i)', async group => {
    for (let s = 0; s < runs; s++) await scramble(group * 100_000 + s)
  })
})

async function scramble(start: number) {
  let seed = start * 7919 + 1
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 }
  const pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)]
  const apollo = await startApollo(), web = browser(apollo)
  const devices = [await device(apollo), await device(apollo)]
  let n = 0
  const words = new Set<string>()
  const word = () => { const w = `w${++n}x`; words.add(w); return w }
  const type = (text: string) => {
    const lines = text.split('\n'), i = Math.floor(rnd() * lines.length)
    if (rnd() < 0.5) lines[i] += ` ${word()}`; else lines.splice(i, 0, word())
    return lines.join('\n')
  }
  // Deleting drops words on purpose, unless someone else's edit brings them back.
  const forget = (text: string) => { for (const w of text.match(/w\d+x/g) ?? []) words.delete(w) }
  for (let i = 0; i < 3; i++) apollo.add(`N${i}`, `one ${word()}\ntwo\nthree`)
  for (const d of devices) await d.sync()
  const flaky = (d: Device) => {
    d.net.hold = rnd() < 0.5
    d.net.fail = () => (rnd() < 0.06 ? 'before' : rnd() < 0.06 ? 'after' : undefined)
  }
  const history: string[] = []
  for (let step = 0; step < 30; step++) {
    const d = pick(devices), who = devices.indexOf(d), paths = [...d.files.files.keys()], path = pick(paths), r = rnd()
    if (r < 0.3 && path) { d.files.put(path, type(d.files.files.get(path)!.text)); history.push(`${who} edit ${path}`) }
    else if (r < 0.34) { const p = `New${n}.md`; d.files.put(p, word()); history.push(`${who} new ${p}`) }
    else if (r < 0.38 && path) { const to = `${pick(['', 'F/', 'G/'])}R${++n}.md`; await d.rename(path, to); history.push(`${who} move ${path} ${to}`) }
    else if (r < 0.40 && path) { forget(d.files.files.get(path)!.text); d.files.files.delete(path); history.push(`${who} delete ${path}`) }
    else if (r < 0.42) { const dir = pick([...d.files.folders]); if (dir) { const to = `D${++n}`; await d.rename(dir, to); history.push(`${who} dir ${dir} ${to}`) } }
    else if (r < 0.50) {
      const note = pick(apollo.live())
      if (note) { apollo.edit(note.id, rnd() < 0.7 ? { body: type(note.body_text) } : { title: `S${++n}` }); history.push(`server ${note.title}`) }
    } else if (r < 0.58) {
      await web.sync()
      const [id, doc] = pick([...web.docs].filter(([, x]) => !x.getMap('meta').get('deleted_at'))) ?? []
      if (doc) { web.typed.add(id!); const t = doc.getText('body'); t.insert(t.length, ` ${word()}`) }
      if (rnd() < 0.5) await web.sync()
      history.push('web')
    } else if (r < 0.62) { d.restart(); history.push(`${who} restart`) }
    else if (r < 0.64) { for (const late of d.net.late.splice(0)) await late() }
    else {
      flaky(d)
      if (rnd() < 0.2 && path) d.files.before = () => { d.files.before = null; const f = d.files.files.get(path); if (f) d.files.put(path, type(f.text)) }
      try { await d.sync(); history.push(`${who} sync`) } catch (e: any) { history.push(`${who} sync failed`); if (e.constructor.name !== 'Offline') throw Object.assign(e, { message: `seed ${start}: ${e.message}\n${history.join('\n')}` }) }
      d.files.before = null
    }
  }
  for (const d of devices) { d.net.fail = () => {}; for (const late of d.net.late.splice(0)) await late() }
  for (let i = 0; i < 5; i++) { await web.sync(); for (const d of devices) await d.sync() }

  const [x, y] = devices.map(d => Object.values(d.files.texts()).sort())
  const there = Object.values(apollo.notes()).sort(), message = `seed ${start}\n${history.join('\n')}`
  const liveCount = apollo.live().length
  expect(x, message).toEqual(y)
  expect(x, message).toHaveLength(liveCount)
  expect([...new Set(x)], message).toEqual([...new Set(there)])
  const all = x.join('\n')
  expect([...words].filter(w => !new RegExp(`\\b${w}\\b`).test(all)), message).toEqual([])
}
