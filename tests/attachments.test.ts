import { expect, it } from 'vitest'
import { Attachments, filesIn, keptAt, type LinkedFile } from '../src/attachments.js'
import type { Attachment } from '../src/types.js'

function setup(there: Attachment[], here: Record<string, string>) {
  const sent: string[] = [], notices: string[] = [], files = new Map(Object.entries(here))
  const linked = (target: string): LinkedFile | null => {
    const path = [...files.keys()].find(p => p === target || p.endsWith(`/${target}`)), text = path && files.get(path)
    return path && text !== undefined ? { path, name: target, size: text === 'huge' ? 1e9 : 5, stamp: text!, read: async () => new TextEncoder().encode(text).buffer as ArrayBuffer } : null
  }
  const api: any = {
    attachments: async () => there, download: async (id: string) => new TextEncoder().encode(`from ${id}`).buffer,
    upload: async (note_id: string, id: string, filename: string) => { sent.push(`${note_id}/${filename}`); there.push({ id, note_id, filename, size_bytes: 1 }) },
  }
  const box = { linked, exists: (p: string) => files.has(p), addFile: async (p: string, bytes: ArrayBuffer) => { files.set(p, new TextDecoder().decode(bytes)) } }
  return { sent, notices, files, sync: (body: string) => new Attachments(api, box, n => notices.push(n)).sync([{ id: 'n', path: 'N.md', body }], () => false) }
}

it('finds the files a note shows, however they are written', () => {
  expect(filesIn('![[a.png]] ![[b/c d.jpg|300]] ![[Note]] ![[Note.md#x]] ![x](local%20pic.png) ![y](https://e.x/z.png) ![z](/api/notes/attachments/abc-1)'))
    .toEqual({ names: ['a.png', 'b/c d.jpg', 'local pic.png'], ids: ['abc-1'] })
})
it('sends each file once, and again only if it changes', async () => {
  const s = setup([], { 'pics/a.png': 'one' })
  await s.sync('![[a.png]]'); await s.sync('![[a.png]]')
  expect(s.sent).toEqual(['n/a.png'])
  s.files.set('pics/a.png', 'two'); await s.sync('![[a.png]]')
  expect(s.sent).toHaveLength(2)
})
it("fetches what's only in Apollo, without two of the same name meeting or a file here being replaced", async () => {
  const one = { id: 'aaaaaaaa-1', note_id: 'n', filename: 'image.png', size_bytes: 1 }, two = { ...one, id: 'bbbbbbbb-2' }
  const s = setup([one, two, { id: 'cccccccc-3', note_id: 'n', filename: 'b.png', size_bytes: 1 }, { id: 'dddddddd-4', note_id: 'other', filename: 'c.png', size_bytes: 1 }], {})
  await s.sync('![x](/api/notes/attachments/aaaaaaaa-1) ![x](/api/notes/attachments/bbbbbbbb-2) ![[b.png]] ![[c.png]] ![[../../up.png]]')
  expect(Object.fromEntries(s.files)).toEqual({ [keptAt(one)]: 'from aaaaaaaa-1', [keptAt(two)]: 'from bbbbbbbb-2', 'attachments/b.png': 'from cccccccc-3' })
  expect(keptAt(one)).toBe('attachments/image aaaaaaaa.png')
  expect(s.sent).toEqual([])
})
it("says so when a file is too big, and doesn't try it", async () => {
  const s = setup([], { 'v.mov': 'huge' })
  await s.sync('![[v.mov]]')
  expect(s.sent).toEqual([])
  expect(s.notices).toHaveLength(1)
})
