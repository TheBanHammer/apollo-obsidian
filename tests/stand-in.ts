// Stands in for Apollo's server: the part of it that the plugin talks to, kept in memory, for one user. The rules that matter are
// the ones about saving, because the plugin's merging depends on them: a change goes in only if the note has nothing newer than what
// the device has seen, every saved change gets the next number, and everyone connected is told of each one, its sender too.
import { createHash, randomBytes, randomUUID } from 'crypto'
import { createServer, type IncomingMessage } from 'http'
import type { AddressInfo } from 'net'
import { WebSocketServer, type WebSocket } from 'ws'
import * as Y from 'yjs'
import { setText } from '../src/textDiff.js'
import type { Apollo, Edit, NoteRow, Source } from './apollo.js'

interface Saved { id: number; note_id: string; update: Uint8Array; source_id: string | null; by: Source; at: string }
interface Folder { id: number; name: string; parent_id: number | null; gone: boolean }
interface Device { id: number; name: string; token: string; gone: boolean }
interface Person { id: string; source: Source; device: Device; cursor: Record<string, unknown> | null; socket: WebSocket }
interface Sent { note_id: string; bytes: Uint8Array }

const SERVER: Source = { kind: 'server', name: null, id: 'server' }
const BROWSER: Source = { kind: 'browser', name: 'Phone', id: 'browser:1' }
const sourceOf = (device: Device): Source => ({ kind: 'obsidian', name: device.name, id: `obsidian:${device.id}` })
const sha = (text: string) => createHash('sha256').update(text).digest('base64url')
const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ')
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

class Refused extends Error { constructor(readonly status: number, message: string) { super(message) } }

export async function start(): Promise<Apollo> {
  let saved: Saved[] = [], docs = new Map<string, Y.Doc>(), rows = new Map<string, NoteRow>(), folders: Folder[] = [], told = 0, telling = false
  const devices: Device[] = [], codes = new Map<string, { name: string; challenge: string }>(), people = new Set<Person>()
  const files = new Map<string, { note_id: string; filename: string; bytes: Buffer }>()
  const latest = () => saved.at(-1)?.id ?? 0
  const folder = (id: unknown) => folders.find(f => f.id === id && !f.gone)
  const find = (token: unknown) => devices.find(d => d.token === token && !d.gone)

  function save(note_id: string, update: Uint8Array, by: Source) {
    saved.push({ id: latest() + 1, note_id, update, source_id: by.id, by, at: now() })
    if (!docs.has(note_id)) docs.set(note_id, new Y.Doc())
    Y.applyUpdate(docs.get(note_id)!, update)
    show(note_id)
    announce()
  }
  /** Works a note out again from its document. */
  function show(id: string) {
    const doc = docs.get(id)!, meta = doc.getMap('meta').toJSON() as Partial<NoteRow>
    rows.set(id, {
      id, title: meta.title ?? rows.get(id)?.title ?? '', body_text: doc.getText('body').toJSON(),
      folder_id: folder(meta.folder_id) ? meta.folder_id! : null, deleted_at: meta.deleted_at ?? null,
    })
  }
  function edit(id: string, { body, ...change }: Edit, by = SERVER) {
    // In a document of its own, as each of the server's edits is.
    const doc = new Y.Doc(), old = docs.get(id)
    if (old) Y.applyUpdate(doc, Y.encodeStateAsUpdate(old))
    const before = Y.encodeStateVector(doc), meta = doc.getMap('meta')
    doc.transact(() => {
      for (const [key, value] of Object.entries(change)) if (!meta.has(key) || meta.get(key) !== value) meta.set(key, value)
      if (body !== undefined) setText(doc.getText('body'), body)
    })
    save(id, Y.encodeStateAsUpdate(doc, before), by)
  }

  function readChange(item: any): Sent | null {
    if (typeof item?.note_id !== 'string' || !item.note_id || typeof item.update !== 'string') return null
    const bytes = new Uint8Array(Buffer.from(item.update, 'base64'))
    try { Y.applyUpdate(new Y.Doc(), bytes) } catch { return null }
    return { note_id: item.note_id, bytes }
  }
  function sync(body: any, by: Source, strict: boolean): any {
    const { since = 0, updates = [], limit } = body ?? {}
    if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 1000)) throw new Refused(400, 'limit must be between 1 and 1000')
    if (strict && !(Number.isInteger(since) && since >= 0)) throw new Refused(400, 'since must be a number')
    if (!Array.isArray(updates)) throw new Refused(400, 'updates must be a list')
    const changes = updates.map(readChange), stale: string[] = [], accepted: string[] = []
    if (changes.includes(null)) throw new Refused(400, "A note's changes couldn't be read")
    for (const { note_id, bytes } of changes as Sent[]) {
      if (strict && saved.some(s => s.note_id === note_id && s.id > since)) { stale.push(note_id); continue }
      save(note_id, bytes, by)
      accepted.push(note_id)
    }
    const newer = saved.filter(s => s.id > since), page = newer.slice(0, limit)
    return {
      cursor: page.at(-1)?.id ?? since, has_more: page.length < newer.length, ...(strict && { stale, accepted, latest: latest() }),
      updates: page.map(s => ({ note_id: s.note_id, update: base64(s.update), ...(strict && { by: madeBy(s, by), at: s.at }) })),
    }
  }
  const madeBy = (change: Saved, reader: Source) => ({ kind: change.by.kind, name: change.by.name, me: change.by.id === reader.id })

  // Live notes.
  const send = (person: Person, message: object) => { if (!person.device.gone) person.socket.send(JSON.stringify(message)) }
  const others = (person: Person) => [...people].filter(p => p !== person)
  const place = (p: Person) => ({ type: 'cursor', who: { id: p.id, kind: p.source.kind, name: p.source.name }, ...p.cursor })
  function announce() {
    if (telling || !people.size) return
    telling = true
    queueMicrotask(() => {
      telling = false
      for (const s of saved.filter(s => s.id > told)) {
        told = s.id
        for (const p of people) send(p, { type: 'changed', id: s.id, note_id: s.note_id, update: base64(s.update), by: madeBy(s, p.source) })
      }
    })
  }
  function move(person: Person, cursor: Person['cursor']) {
    const had = person.cursor
    person.cursor = cursor
    for (const other of others(person)) if (cursor) send(other, place(person)); else if (had) send(other, { type: 'left', id: person.id })
  }
  function connect(socket: WebSocket) {
    let person: Person | null = null
    const refuse = () => socket.close(4401, 'Not signed in'), hello = setTimeout(refuse, 5000)
    socket.on('error', () => {})
    socket.on('close', () => { clearTimeout(hello); if (person && people.delete(person)) move(person, null) })
    socket.on('message', data => {
      let message: any
      try { message = JSON.parse(String(data)) } catch { return socket.close(1003) }
      if (!person) {
        const device = message?.type === 'hello' && find(message.token)
        if (!device) return refuse()
        clearTimeout(hello)
        person = { id: randomUUID(), source: sourceOf(device), device, cursor: null, socket }
        send(person, { type: 'ready', id: person.id })
        if (!people.size) told = latest()
        people.add(person)
        for (const other of others(person)) if (other.cursor) send(person, place(other))
      } else if (person.device.gone) refuse()
      else if (message?.type === 'edit') {
        const change = readChange(message), note = change && rows.get(change.note_id)
        // One that's been deleted is put back only by a sync that says so.
        if (note && !note.deleted_at) save(note.id, change.bytes, person.source)
        else send(person, { type: 'refused', note_id: message.note_id })
      } else if (message?.type === 'cursor') {
        const { note_id, anchor = null, head = null, typing } = message
        move(person, typeof note_id === 'string' && note_id ? { note_id, anchor, head, typing: Boolean(typing) } : null)
      }
    })
  }

  // Requests.
  function placeOf(body: any) {
    const { name, parent_id = null } = body ?? {}
    if (typeof name !== 'string' || !name.trim()) throw new Refused(400, 'A folder needs a name')
    if (parent_id !== null && !folder(parent_id)) throw new Refused(400, 'Unknown parent folder')
    return { name, parent_id: parent_id as number | null }
  }
  const inside = (id: number | null, of: number): boolean => id !== null && (id === of || inside(folder(id)?.parent_id ?? null, of))
  const shown = ({ id, parent_id, name }: Folder) => ({ id, parent_id, name })
  const addFolder = (name: string, parent_id: number | null) => { const f = { id: folders.length + 1, name, parent_id, gone: false }; folders.push(f); return f }

  function answer(method: string, url: URL, token: string | undefined, raw: Buffer): unknown {
    const path = url.pathname.replace('/api/obsidian', ''), json = () => JSON.parse(raw.toString() || 'null'), at = `${method} ${path}`
    if (at === 'POST /token') {
      const { code, code_verifier } = json() ?? {}, waiting = codes.get(code)
      codes.delete(code)
      if (!waiting || sha(String(code_verifier)) !== waiting.challenge) throw new Refused(400, "That didn't work, or took too long. Press Connect again")
      const device = addDevice(randomBytes(32).toString('base64url'), waiting.name)
      return { token: device.token, device: { id: device.id, name: device.name } }
    }
    const device = find(token)
    if (!device) throw new Refused(401, 'This device is not connected to Apollo')
    if (at === 'DELETE /device') { device.gone = true; return { ok: true } }
    if (at === 'POST /sync') return sync(json(), sourceOf(device), true)
    if (at === 'GET /folders') return folders.filter(f => !f.gone).map(shown)
    if (at === 'POST /folders') {
      const { name, parent_id } = placeOf(json())
      return shown(folders.find(f => !f.gone && f.name === name && f.parent_id === parent_id) ?? addFolder(name, parent_id))
    }
    const [, one] = /^\/folders\/(\d+)$/.exec(path) ?? []
    if (one) {
      const f = folder(Number(one))
      if (!f) throw new Refused(404, 'Not found')
      if (method === 'PUT') {
        const to = placeOf(json())
        if (inside(to.parent_id, f.id)) throw new Refused(400, "A folder can't go inside itself")
        return shown(Object.assign(f, to))
      }
      if ([...rows.values()].some(n => !n.deleted_at && n.folder_id === f.id) || folders.some(x => !x.gone && x.parent_id === f.id)) throw new Refused(409, "That folder isn't empty")
      f.gone = true
      return { ok: true }
    }
    if (at === 'GET /attachments') {
      return [...files].filter(([, f]) => !rows.get(f.note_id)?.deleted_at).map(([id, f]) => ({ id, note_id: f.note_id, filename: f.filename, size_bytes: f.bytes.length }))
    }
    const [, note_id, id] = /^\/notes\/([^/]+)\/attachments\/([^/]+)$/.exec(path) ?? []
    if (method === 'PUT' && id) {
      if (!rows.has(note_id)) throw new Refused(404, 'Note not found')
      if (!files.has(id)) files.set(id, { note_id, filename: url.searchParams.get('name')!, bytes: raw })
      return { id }
    }
    const file = files.get(/^\/attachments\/([^/]+)$/.exec(path)?.[1] ?? '')
    if (method === 'GET' && file) return file.bytes
    throw new Refused(404, 'Not found')
  }
  function respond(method: string, path: string, headers: Record<string, unknown>, raw: Buffer): { status: number; body: string | Buffer } {
    try {
      const reply = answer(method, new URL(path, 'http://apollo.test'), /^Bearer (\S+)$/.exec(String(headers.authorization))?.[1], raw)
      return { status: 200, body: Buffer.isBuffer(reply) ? reply : JSON.stringify(reply) }
    } catch (err) {
      if (!(err instanceof Refused)) throw err
      return { status: err.status, body: JSON.stringify({ error: err.message }) }
    }
  }
  const addDevice = (token: string, name = 'Test') => { const d = { id: devices.length + 1, name, token, gone: false }; devices.push(d); return d }

  const http = createServer((request: IncomingMessage, reply) => {
    const parts: Buffer[] = []
    request.on('data', part => parts.push(part)).on('end', () => {
      const { status, body } = respond(request.method!, request.url!, request.headers, Buffer.concat(parts))
      reply.writeHead(status).end(body)
    })
  })
  const sockets = new WebSocketServer({ server: http, path: '/api/notes/live' }).on('connection', connect)

  return {
    rows: () => [...rows.values()],
    updates: () => saved,
    folders: () => folders.filter(f => !f.gone).map(shown),
    applyAs: edit,
    folder: (name, parent = null) => addFolder(name, parent).id,
    setFolder(id, name, parent = null) { Object.assign(folder(id)!, { name, parent_id: parent }) },
    deleteFolder(id) {
      const going = folders.filter(f => !f.gone && inside(f.id, id))
      for (const n of rows.values()) if (!n.deleted_at && going.some(f => f.id === n.folder_id)) edit(n.id, { deleted_at: now() })
      for (const f of going) f.gone = true
    },
    browserSync: body => sync(body, BROWSER, false),
    addDevice(token) { addDevice(token) },
    disconnectAll() { for (const d of devices) d.gone = true },
    devices: () => devices.filter(d => !d.gone).length,
    async allow(name, challenge) { const code = randomUUID(); codes.set(code, { name, challenge }); return code },
    async request(method, path, { headers = {}, body = '' } = {}) {
      const res = respond(method, path, Object.fromEntries(new Headers(headers)), Buffer.from(body))
      return { status: res.status, text: String(res.body) }
    },
    backup() {
      const kept = [...saved]
      return () => {
        saved = kept; docs = new Map(); rows = new Map()
        for (const s of saved) { if (!docs.has(s.note_id)) docs.set(s.note_id, new Y.Doc()); Y.applyUpdate(docs.get(s.note_id)!, s.update) }
        for (const id of docs.keys()) show(id)
      }
    },
    async listen() {
      await new Promise<void>(done => http.listen(0, '127.0.0.1', done))
      return `http://127.0.0.1:${(http.address() as AddressInfo).port}`
    },
    async close() {
      for (const socket of sockets.clients) socket.terminate()
      sockets.close(); http.closeAllConnections()
      if (http.listening) await new Promise(done => http.close(done))
    },
  }
}
