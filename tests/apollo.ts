// An Apollo server for the tests, with an Obsidian folder kept in memory and a browser to use it from. The server is the stand-in
// in stand-in.ts, or the real one if APOLLO says where its checkout is, which
// has what it takes to be used here. The same tests run on both, which is how the stand-in is kept true.
import * as Y from 'yjs'
import { randomUUID } from 'crypto'
import { Engine } from '../src/engine.js'
import { Replaced, type Api, type Changes, type Files, type State, type Store, type SyncReply } from '../src/types.js'
import { dirOf, isInside, sameKey } from '../src/names.js'

export class Offline extends Error {}

export interface NoteRow { id: string; title: string; body_text: string; folder_id: number | null; deleted_at: string | null }
export interface Source { kind: string; name: string | null; id: string }
export interface Edit { title?: string; body?: string; folder_id?: number | null; deleted_at?: string | null }

/** What the tests may do to a server besides what the plugin does. */
export interface Apollo {
  /** Every note there has been, oldest first. */
  rows(): NoteRow[]
  /** Every change saved, oldest first. */
  updates(): { id: number; note_id: string; update: Uint8Array; source_id: string | null }[]
  folders(): { id: number; name: string; parent_id: number | null }[]
  /** An edit made by the server, as Claude's are. */
  applyAs(id: string, change: Edit, by?: Source): void
  folder(name: string, parent?: number | null): number
  setFolder(id: number, name: string, parent?: number | null): void
  deleteFolder(id: number): void
  /** What a browser's sync does. */
  browserSync(body: { since: number; updates: { note_id: string; update: string }[] }): SyncReply
  addDevice(token: string): void
  disconnectAll(): void
  devices(): number
  /** What pressing Allow in the browser does. */
  allow(name: string, challenge: string): Promise<string>
  request(method: string, path: string, options?: { headers?: Record<string, string>; body?: string }): Promise<{ status: number; text: string }>
  /** Remembers everything, and gives back how to return to it, as restoring a backup does. */
  backup(): () => void
  listen(): Promise<string>
  close(): Promise<void>
}

const { start } = process.env.APOLLO ? await import(/* @vite-ignore */ `${process.env.APOLLO}/plugin-tests/server.js`) : await import('./stand-in.js')

export async function startApollo() {
  const server: Apollo = await start()
  return Object.assign(server, {
    edit: (id: string, change: Edit) => server.applyAs(id, change),
    add(title: string, body: string, folder_id: number | null = null) {
      const id = randomUUID()
      server.applyAs(id, { title, body, folder_id })
      return id
    },
    live: () => server.rows().filter(n => !n.deleted_at),
    /** Every live note as folder/title -> text. */
    notes(): Record<string, string> {
      const folders = new Map(server.folders().map(f => [f.id, f]))
      const dir = (id: number | null): string => { const f = id && folders.get(id); return f ? `${dir(f.parent_id)}${f.name}/` : '' }
      return Object.fromEntries(server.rows().filter(n => !n.deleted_at).map(n => [dir(n.folder_id) + n.title, n.body_text]).sort())
    },
    folderNames: () => server.folders().map(f => f.name).sort(),
  })
}
export type TestApollo = Awaited<ReturnType<typeof startApollo>>

export class MemoryFiles implements Files {
  files = new Map<string, { text: string; stamp: string }>()
  folders = new Set<string>()
  missing = false
  before: (() => void) | null = null // Runs just before a write, to type at a bad moment.
  private n = 0
  put(path: string, text: string) { this.mkdir(dirOf(path)); this.files.set(path, { text, stamp: String(++this.n) }) }
  private mkdir(dir: string) { for (let d = dir; d; d = dirOf(d)) this.folders.add(d) }
  list() {
    return this.missing ? null : { files: [...this.files].map(([path, f]) => ({ path, stamp: f.stamp })), folders: [...this.folders] }
  }
  async read(path: string) { return this.files.get(path)?.text ?? null }
  exists(path: string) { return [...this.files.keys(), ...this.folders].some(p => sameKey(p) === sameKey(path)) }
  async write(path: string, expected: string, text: string) {
    this.before?.()
    if (this.files.get(path)?.text !== expected) return false
    this.put(path, text)
    return true
  }
  async create(path: string, text: string) { if (this.exists(path)) return false; this.put(path, text); return true }
  async rename(from: string, to: string) {
    if (sameKey(from) !== sameKey(to) && this.exists(to)) return false
    const move = (p: string) => (p === from ? to : isInside(p, from) ? to + p.slice(from.length) : p)
    if (!this.files.has(from) && !this.folders.has(from)) return false
    this.files = new Map([...this.files].map(([p, f]) => [move(p), f]))
    this.folders = new Set([...this.folders].map(move))
    this.mkdir(dirOf(to))
    return true
  }
  async trash(path: string, expected: string) { return this.files.get(path)?.text === expected && this.files.delete(path) }
  async createFolder(path: string) { this.mkdir(path) }
  async removeEmptyFolder(path: string) {
    if (![...this.files.keys(), ...this.folders].some(p => isInside(p, path))) this.folders.delete(path)
  }
  texts() { return Object.fromEntries([...this.files].map(([p, f]) => [p.replace(/\.md$/, ''), f.text]).sort()) }
}

const empty = (): State => ({ cursor: 0, latest: 0, joined: false, notes: new Map(), folders: new Map(), conflicts: new Map() })
/** Keeps only what was asked to be saved, so forgetting to save something shows up after a restart. */
export class MemoryStore implements Store {
  constructor(private disk: { saved: State; owner: unknown } = { saved: empty(), owner: null }) {}
  get saved() { return this.disk.saved }
  /** What the next copy of the plugin finds. */
  again() { return new MemoryStore(this.disk) }
  async load() { this.disk.owner = this; return structuredClone(this.saved) }
  async save(state: State, changes: Changes) {
    if (this.disk.owner !== this) throw new Replaced()
    const s = structuredClone(state)
    if (changes.meta) { this.saved.cursor = s.cursor; this.saved.latest = s.latest; this.saved.joined = s.joined }
    for (const id of changes.notes ?? []) { const n = s.notes.get(id); if (n) this.saved.notes.set(id, n); else this.saved.notes.delete(id) }
    if (changes.folders) this.saved.folders = s.folders
    if (changes.conflicts) this.saved.conflicts = s.conflicts
  }
  async clear() { this.disk.saved = empty() }
}

export async function device(apollo: TestApollo) {
  const token = randomUUID()
  apollo.addDevice(token)
  const net = { fail: (_: string, __: any): 'before' | 'after' | void => {}, late: [] as (() => Promise<unknown>)[], hold: false }
  const call = async (method: string, path: string, body?: unknown) => {
    const send = () => apollo.request(method, `/api/obsidian${path}`, {
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body),
    })
    const fail = net.fail(`${method} ${path}`, body)
    if (fail === 'before') { if (net.hold) net.late.push(send); throw new Offline() }
    const res = await send()
    if (fail === 'after') throw new Offline()
    if (res.status >= 400) throw Object.assign(new Error(res.text), { status: res.status })
    return JSON.parse(res.text)
  }
  const api: Api = {
    sync: body => call('POST', '/sync', body),
    folders: () => call('GET', '/folders'),
    attachments: () => call('GET', '/attachments'),
    download: async () => new ArrayBuffer(0),
    upload: async () => {},
    createFolder: (name, parent_id) => call('POST', '/folders', { name, parent_id }),
    updateFolder: async (id, name, parent_id) => { await call('PUT', `/folders/${id}`, { name, parent_id }) },
    deleteFolder: id => call('DELETE', `/folders/${id}`).then(() => true, e => { if (e.status === 409 || e.status === 404) return false; throw e }),
  }
  const files = new MemoryFiles(), store = new MemoryStore(), notices: string[] = []
  const d = {
    token, files, store, api, net, notices,
    engine: new Engine(api, files, store, n => notices.push(n)),
    restart() { d.store = d.store.again(); d.engine = new Engine(api, files, d.store, n => notices.push(n)) },
    sync: (options: Parameters<Engine['round']>[0] = { join: true }) => d.engine.round(options),
    text: (path: string) => files.files.get(`${path}.md`)?.text,
    write: (path: string, text: string) => files.put(`${path}.md`, text),
    /** As when renamed inside Obsidian, which says so. */
    async rename(from: string, to: string) { if (await files.rename(from, to)) d.engine.renamed(from, to) },
  }
  return d
}
export type Device = Awaited<ReturnType<typeof device>>

/** Apollo in a browser, which types into a Yjs document and sends it without `strict`. */
export function browser(apollo: TestApollo) {
  const docs = new Map<string, Y.Doc>(), sent = new Map<string, Uint8Array>()
  let cursor = 0
  const typed = new Set<string>()
  const sync = async (): Promise<void> => {
    const updates = [...docs].map(([note_id, d]) => ({ note_id, update: Buffer.from(Y.encodeStateAsUpdate(d, sent.get(note_id))).toString('base64') }))
    const reply = apollo.browserSync({ since: cursor, updates })
    for (const u of reply.updates) {
      if (!docs.has(u.note_id)) docs.set(u.note_id, new Y.Doc())
      Y.applyUpdate(docs.get(u.note_id)!, Buffer.from(u.update, 'base64'))
    }
    cursor = reply.cursor
    let revived = false
    for (const [id, d] of docs) {
      sent.set(id, Y.encodeStateVector(d))
      // As syncService.js does: an edit sent to a note that turns out to be deleted brings it back.
      if (typed.delete(id) && d.getMap('meta').get('deleted_at')) { d.getMap('meta').set('deleted_at', null); revived = true }
    }
    if (revived) await sync()
  }
  return { docs, sync, typed }
}
