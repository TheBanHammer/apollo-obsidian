import { apply, EMPTY, fromBase64, has, incomplete, makeChange, toBase64, view, type Edit, type View } from './doc.js'
import { merge, settle, type Conflict, shared } from './merge.js'
import { dirOf, freePath, isInside, joinPath, safeName, sameKey, stemOf } from './names.js'
import type { Api, By, Files, Folder, LiveState, LocalFolder, Note, Placed, SavedConflict, State, Store, Update } from './types.js'

/** What joining the two sides for the first time would do. */
export interface Plan { download: number; upload: number; same: number; differ: number }
export type Outcome =
  | { kind: 'synced' }
  | { kind: 'join'; plan: Plan }
  | { kind: 'deletions'; count: number }
export interface Options { join?: boolean; deletions?: 'delete' | 'restore' }

export class FolderMissing extends Error {}

/** Apollo has newer changes every time. It settles once whoever is typing pauses. */
export class KeptChanging extends Error {}

/** A note being edited live. Its text goes straight between the editor and Apollo, and rounds leave it alone. */
export interface Live { received(update: string, by: By | null): void }
export interface LiveStart { id: string; doc: Uint8Array; body: string; seen: string | null; news: string[] }

const PAGE = 200
const BATCH = 512 * 1024
const MAX_TRIES = 6

interface Outgoing {
  note: Note
  update: string
  mine: string
  /** Null when it's a deletion. */
  result: string | null
  edit: Edit
  update_bytes: Uint8Array
  want: { title: string; folder: number | null }
}

/**
 * Keeps the files and Apollo the same. The file is where an edit lives until Apollo has it: each round fetches first,
 * merges three ways (last agreed text, file, Apollo), then sends. Apollo refuses a change made without its newest ones,
 * and then the round starts over.
 */
export class Engine {
  private state: State | null = null
  private views = new Map<string, View>()
  private renames: { from: string; to: string }[] = []
  private live = new Map<string, Live>()
  private refetched = new Set<string>()
  /** Goes up whenever a note's text may have changed. */
  revision = 0
  private running: Promise<unknown> = Promise.resolve()

  constructor(
    private api: Api, private files: Files, private store: Store,
    private notice: (message: string) => void = () => {},
    private newId: () => string = () => crypto.randomUUID(),
  ) {}

  /** A file or folder was renamed or moved in Obsidian. */
  renamed(from: string, to: string) { this.renames.push({ from, to }) }

  /** One round at a time. */
  round(options: Options = {}): Promise<Outcome> {
    return this.alone(async () => {
      const state = await this.open()
      for (let n = 0; n < MAX_TRIES; n++) {
        const outcome = await this.once(state, options)
        if (outcome) return outcome
      }
      throw new KeptChanging('Apollo kept changing. Trying again shortly')
    })
  }

  async conflicts() { return [...(await this.open()).conflicts.values()].sort((a, b) => b.at - a.at) }
  async pathOf(noteId: string) { return (await this.open()).notes.get(noteId)?.path ?? null }
  async noteAt(path: string) { return [...(await this.open()).notes.values()].find(n => n.path === path)?.id ?? null }

  /** What every note with a file says. */
  async bodies() {
    return [...(await this.open()).notes.values()].flatMap(n => (n.path && !this.view(n).deleted ? [{ id: n.id, path: n.path, body: this.view(n).body }] : []))
  }

  // ---- Live notes

  /**
   * Hands a note over to live editing. Only when the file and Apollo agree, so anything more in the editor is something
   * typed since. `start` runs at once, and may refuse by returning null.
   */
  goLive(path: string, start: (from: LiveStart) => Live | null): Promise<boolean> {
    return this.alone(async () => {
      const state = await this.open(), note = [...state.notes.values()].find(n => n.path === path)
      if (!state.joined || !note || this.live.has(note.id) || note.inflight || note.live) return false
      const v = this.view(note)
      if (v.deleted || v.empty || v.cr || v.body !== note.base) return false
      const live = start({ id: note.id, doc: note.mirror, body: v.body, seen: note.seen ?? null, news: note.news ?? [] })
      if (!live) return false
      this.live.set(note.id, live)
      note.live = { doc: note.mirror, pending: [] }
      note.news = []
      await this.store.save(state, { notes: [note.id] })
      return true
    })
  }

  /** Call only once the file says at least everything in `state`. */
  async keepLive(id: string, live: LiveState) {
    const state = await this.open(), note = state.notes.get(id)
    if (!note || !this.live.has(id)) return
    note.live = live
    await this.store.save(state, { notes: [id] })
  }

  /** Back to syncing through the file. `text` is what the editor said. */
  leaveLive(id: string, live: LiveState, text: string, wait: () => Promise<void> = () => new Promise(r => { window.setTimeout(r, 200) })): Promise<void> {
    return this.alone(async () => {
      const state = await this.open(), note = state.notes.get(id)
      if (note?.path) {
        // Obsidian may still be saving the file. If it never says this, what was kept earlier still holds.
        for (let n = 0; n < 10; n++) {
          const saved = await this.files.read(note.path)
          if (saved === text || saved === null) { note.live = live; break }
          await wait()
        }
        note.seen = text
        note.news = []
      } else if (note) note.live = null
      this.live.delete(id)
      if (note) await this.store.save(state, { notes: [id] })
    })
  }

  /** Undoes a choice, if the note hasn't changed since. */
  unchoose(conflict: SavedConflict, before: string, after: string): Promise<boolean> {
    return this.alone(async () => {
      const state = await this.open(), path = state.notes.get(conflict.note_id)?.path
      if (!path || !await this.files.write(path, after, before)) return false
      state.conflicts.set(conflict.id, conflict)
      await this.store.save(state, { conflicts: true })
      return true
    })
  }

  /** Settles a conflict. False if those lines have changed since, so there's nothing safe to replace. */
  choose(id: string, keep: 'mine' | 'theirs' | 'both'): Promise<boolean> {
    return this.alone(async () => {
      const state = await this.open(), conflict = state.conflicts.get(id)
      if (!conflict) return true
      if (keep !== 'both') {
        const path = state.notes.get(conflict.note_id)?.path
        const text = path ? await this.files.read(path) : null
        const next = text === null ? null : settle(text, conflict, keep)
        if (next === null || !await this.files.write(path!, text!, next)) return false
      }
      state.conflicts.delete(id)
      await this.store.save(state, { conflicts: true })
      return true
    })
  }

  /** Forgets everything but the files. The next round joins the two sides again. */
  forget(): Promise<void> {
    return this.alone(async () => {
      await this.store.clear()
      this.state = null
      this.views.clear()
    })
  }

  private alone<T>(work: () => Promise<T>): Promise<T> {
    const next = this.running.then(work, work)
    this.running = next.catch(() => {})
    return next
  }

  private async open() { return this.state ??= await this.store.load() }

  private view(note: Note) {
    let seen = this.views.get(note.id)
    if (!seen) this.views.set(note.id, seen = view(note.mirror))
    return seen
  }
  private setMirror(note: Note, updates: Uint8Array[]) {
    note.mirror = apply(note.mirror, updates)
    this.views.delete(note.id)
    this.revision++
  }

  /** Null means Apollo had newer changes, so go again. */
  private async once(state: State, options: Options): Promise<Outcome | null> {
    await this.fetch(state)
    const remote = new Map((await this.api.folders()).map(f => [f.id, f]))

    // From here to the first await nothing else can run, so the listing and the renames are from the same moment.
    const listing = this.files.list()
    if (!listing) throw new FolderMissing()
    const present = new Map(listing.files.map(f => [f.path, f.stamp]))
    const localDirs = new Set(listing.folders)
    this.applyRenames(state)

    const round = new Round(this.api, this.files, this.store, state, remote, present, localDirs, n => this.view(n), this.notice, id => this.live.has(id))
    if (!state.joined && !options.join) return { kind: 'join', plan: await round.plan() }

    await round.placeFolders()
    await round.findMoved()
    const gone = round.missing()
    if (gone.length > 10 && gone.length > round.tracked() * 0.2) {
      if (!options.deletions) return { kind: 'deletions', count: gone.length }
      if (options.deletions === 'restore') for (const note of gone) { note.path = null; note.placed = null }
    }
    await round.adopt(this.newId)
    const outgoing = await round.work()
    const upToDate = await this.send(state, round, outgoing)
    if (!upToDate) return null
    await round.tidyFolders()
    state.joined = true
    await this.store.save(state, { meta: true, folders: true })
    return { kind: 'synced' }
  }

  private async fetch(state: State) {
    for (;;) {
      const reply = await this.api.sync({ since: state.cursor, limit: PAGE, updates: [] })
      if (reply.latest < state.latest) {
        // The server was restored from a backup. What's in the files is newer.
        state.cursor = 0
        state.latest = 0
        for (const note of state.notes.values()) Object.assign(note, { mirror: EMPTY, base: null, stamp: '', inflight: null, live: null })
        this.views.clear()
        await this.store.save(state, { meta: true, notes: state.notes.keys() })
        continue
      }
      const byNote = new Map<string, Uint8Array[]>()
      for (const { note_id, update, by } of reply.updates) {
        this.hear(state, note_id, update, by ?? null)
        byNote.set(note_id, [...byNote.get(note_id) ?? [], fromBase64(update)])
      }
      for (const [id, updates] of byNote) {
        let note = state.notes.get(id)
        if (!note) state.notes.set(id, note = { id, mirror: EMPTY, path: null, base: '', placed: null, stamp: '', inflight: null })
        this.setMirror(note, updates)
      }
      // Something before these never got here, so everything is asked for again. Once each: Apollo may not have it either.
      const missing = [...byNote.keys()].filter(id => !this.refetched.has(id) && incomplete(state.notes.get(id)!.mirror))
      if (missing.length && state.cursor > 0) {
        for (const id of missing) this.refetched.add(id)
        state.cursor = 0
        continue
      }
      const news = state.latest !== reply.latest
      state.cursor = reply.cursor
      state.latest = reply.latest
      if (byNote.size || news) await this.store.save(state, { meta: true, notes: byNote.keys() })
      if (!reply.has_more) break
    }

    // A change whose reply was lost: either Apollo has it, or the edit is still in the file.
    const settled: string[] = []
    for (const note of state.notes.values()) {
      if (!note.inflight) continue
      if (has(note.mirror, note.inflight)) {
        note.base = note.inflight.mine
        note.placed = note.inflight.placed
        note.stamp = ''
        this.keepConflicts(state, note, note.inflight.conflicts)
      }
      note.inflight = null
      settled.push(note.id)
    }
    // Notes whose live editing has ended. What Apollo had, with this device's edits that reached it, is what both agreed on.
    for (const note of state.notes.values()) {
      if (!note.live || this.live.has(note.id)) continue
      note.base = view(note.live.doc).body
      note.stamp = ''
      note.live = null
      settled.push(note.id)
    }
    if (settled.length) await this.store.save(state, { notes: settled, conflicts: true })
  }

  /** One change from Apollo, before it goes into the mirror. */
  private hear(state: State, id: string, update: string, by: By | null) {
    const live = this.live.get(id), note = state.notes.get(id)
    if (live) live.received(update, by)
    if (!note) return
    if (!live && note.live) {
      // An edit made live comes back exactly as it was sent.
      const at = note.live.pending.indexOf(update)
      if (at >= 0) note.live = { doc: apply(note.live.doc, [fromBase64(update)]), pending: note.live.pending.filter((_, i) => i !== at) }
    }
    if (by?.me) return
    note.by = by?.name
    if (!live && !note.news?.includes(by?.name ?? '')) note.news = [...note.news ?? [], by?.name ?? '']
  }

  private applyRenames(state: State) {
    for (const { from, to } of this.renames.splice(0)) {
      const move = (path: string) => (path === from ? to : isInside(path, from) ? to + path.slice(from.length) : path)
      for (const note of state.notes.values()) if (note.path) note.path = move(note.path)
      for (const folder of state.folders.values()) folder.path = move(folder.path)
    }
  }

  private keepConflicts(state: State, note: Note, conflicts: Conflict[]) {
    for (const c of conflicts) {
      const id = this.newId()
      state.conflicts.set(id, { ...c, id, note_id: note.id, at: Date.now(), by: note.by })
    }
  }

  private async send(state: State, round: Round, outgoing: Outgoing[]): Promise<boolean> {
    let upToDate = true
    // Every batch is checked against what was fetched, not against what an earlier batch's reply said.
    const since = state.cursor
    for (let i = 0; i < outgoing.length;) {
      const batch: Outgoing[] = []
      for (let size = 0; i < outgoing.length && (!batch.length || size + outgoing[i].update.length <= BATCH); i++) {
        batch.push(outgoing[i])
        size += outgoing[i].update.length
      }
      await this.store.save(state, { notes: batch.map(o => o.note.id) })
      const updates: Update[] = batch.map(o => ({ note_id: o.note.id, update: o.update }))
      const reply = await this.api.sync({ since, limit: 1, updates })
      const accepted = new Set(reply.accepted)
      state.latest = Math.max(state.latest, reply.latest)
      for (const out of batch) {
        const { note } = out, conflicts = note.inflight!.conflicts
        note.inflight = null
        if (accepted.has(note.id)) {
          this.setMirror(note, [out.update_bytes])
          this.keepConflicts(state, note, conflicts)
          if (out.result === null) { note.path = null; note.placed = null }
          else await round.finish(note, out.mine, out.result, out.want)
        } else if (reply.stale.includes(note.id)) upToDate = false
      }
      await this.store.save(state, { meta: true, notes: batch.map(o => o.note.id), conflicts: true })
    }
    return upToDate
  }
}

/** The local half of one round: which file is which note, and what each needs. */
class Round {
  private removed: string[] = [] // Folders Apollo no longer has.
  private lost: LocalFolder[] = [] // Folders that were deleted here.

  constructor(
    private api: Api, private files: Files, private store: Store, private state: State,
    private remote: Map<number, Folder>, private present: Map<string, string>, private localDirs: Set<string>,
    private view: (note: Note) => View, private notice: (message: string) => void,
    private isLive: (id: string) => boolean,
  ) {}

  // ---- Folders

  private known(folder: number | null) { return folder !== null && this.remote.has(folder) ? folder : null }

  /** Where a folder is, or would go. */
  private dirFor(id: number | null, seen = new Set<number>()): string {
    if (id === null || seen.has(id)) return ''
    const here = this.state.folders.get(id)
    if (here) return here.path
    const folder = this.remote.get(id)
    if (!folder) return ''
    return joinPath(this.dirFor(folder.parent_id, seen.add(id)), safeName(folder.name))
  }

  private folderAt(dir: string) { return [...this.state.folders.values()].find(f => f.path === dir) }

  /** The id of the folder a local path is, made in Apollo if it's new. */
  private async ensureFolder(dir: string): Promise<number | null> {
    if (!dir) return null
    const existing = this.folderAt(dir)
    if (existing) return existing.id
    const parent = await this.ensureFolder(dirOf(dir))
    const made = await this.api.createFolder(dir.slice(dir.lastIndexOf('/') + 1), parent)
    this.remote.set(made.id, made)
    if (!this.state.folders.has(made.id)) {
      this.state.folders.set(made.id, { id: made.id, path: dir, placed: dir, name: made.name, parent: made.parent_id })
    }
    return made.id
  }

  private taken = (except?: string) => (path: string) =>
    (except === undefined || sameKey(path) !== sameKey(except)) && this.files.exists(path)

  async placeFolders() {
    const { folders } = this.state
    for (const folder of [...folders.values()]) {
      if (this.remote.has(folder.id)) continue
      folders.delete(folder.id)
      this.removed.push(folder.path)
    }

    // Renamed or moved here.
    for (const folder of [...folders.values()].sort((a, b) => a.path.length - b.path.length)) {
      if (folder.path === folder.placed) continue
      const oldDir = dirOf(folder.placed), dir = dirOf(folder.path)
      const name = folder.path.slice(folder.path.lastIndexOf('/') + 1), oldName = folder.placed.slice(folder.placed.lastIndexOf('/') + 1)
      const now = this.remote.get(folder.id)!
      // A folder inside one that was renamed has moved too, but Apollo needn't hear about it.
      const parent = dir === oldDir || (folder.parent !== null && this.folderAt(dir)?.id === folder.parent) ? now.parent_id
        : await this.ensureFolder(dir)
      const next = { name: name === oldName ? now.name : name, parent_id: parent }
      if (next.name !== now.name || next.parent_id !== now.parent_id) {
        try {
          await this.api.updateFolder(folder.id, next.name, next.parent_id)
          this.remote.set(folder.id, { id: folder.id, ...next })
          folder.name = next.name
          folder.parent = next.parent_id
        } catch (err) {
          // Not possible in Apollo, such as two folders each put inside the other. It goes back where Apollo has it.
          if (!(err as { status?: number }).status || (err as { status: number }).status >= 500) throw err
          folder.name = ''
        }
      }
      folder.placed = folder.path
    }

    // New, renamed or moved in Apollo. Parents first.
    const done = new Set<number>()
    const place = async (id: number, above: Set<number>) => {
      if (done.has(id) || above.has(id)) return
      const folder = this.remote.get(id)
      if (!folder) return
      if (folder.parent_id !== null) await place(folder.parent_id, new Set(above).add(id))
      done.add(id)
      const parentDir = this.dirFor(this.known(folder.parent_id))
      const here = folders.get(id)
      if (!here) {
        let path = joinPath(parentDir, safeName(folder.name))
        const twin = [...this.localDirs].find(d => sameKey(d) === sameKey(path))
        if (twin && !this.folderAt(twin)) path = twin
        else {
          path = freePath(parentDir, safeName(folder.name), '', this.taken())
          await this.files.createFolder(path)
          this.localDirs.add(path)
        }
        folders.set(id, { id, path, placed: path, name: folder.name, parent: folder.parent_id })
      } else if (!this.localDirs.has(here.path)) {
        this.lost.push(here)
      } else if (here.name !== folder.name || here.parent !== folder.parent_id) {
        const path = freePath(parentDir, safeName(folder.name), '', this.taken(here.path))
        if (path === here.path || await this.files.rename(here.path, path)) {
          this.moveDir(here.path, path)
          Object.assign(here, { name: folder.name, parent: folder.parent_id })
        }
      }
    }
    for (const id of this.remote.keys()) await place(id, new Set())
    await this.store.save(this.state, { folders: true, notes: this.state.notes.keys() })
  }

  private moveDir(from: string, to: string) {
    if (from === to) return
    const move = (path: string) => (path === from ? to : isInside(path, from) ? to + path.slice(from.length) : path)
    for (const note of this.state.notes.values()) {
      if (note.path) note.path = move(note.path)
      if (note.placed) note.placed = { ...note.placed, path: move(note.placed.path) }
    }
    for (const folder of this.state.folders.values()) { folder.path = move(folder.path); folder.placed = move(folder.placed) }
    for (const [path, stamp] of [...this.present]) { this.present.delete(path); this.present.set(move(path), stamp) }
    for (const dir of [...this.localDirs]) { this.localDirs.delete(dir); this.localDirs.add(move(dir)) }
  }

  async tidyFolders() {
    const deepestFirst = (a: string, b: string) => b.split('/').length - a.split('/').length
    for (const path of this.removed.sort(deepestFirst)) await this.files.removeEmptyFolder(path)
    for (const folder of this.lost.sort((a, b) => deepestFirst(a.path, b.path))) {
      // A file may have been put back into it since.
      if (this.files.exists(folder.path)) continue
      // If Apollo has notes in it that this device hasn't seen, it comes back with them next time.
      await this.api.deleteFolder(folder.id)
      this.state.folders.delete(folder.id)
    }
  }

  // ---- Which file is which note

  tracked() { return [...this.state.notes.values()].filter(n => n.path).length }
  missing() { return [...this.state.notes.values()].filter(n => n.path && !this.present.has(n.path) && !this.view(n).deleted) }

  private async strangers() {
    const ours = new Set([...this.state.notes.values()].map(n => n.path))
    const found = new Map<string, string>()
    for (const path of this.present.keys()) {
      if (ours.has(path)) continue
      const text = await this.files.read(path)
      if (text !== null) found.set(path, text)
    }
    return found
  }

  /** Files moved while Obsidian was closed: one is missing, and a new one says exactly the same. */
  async findMoved() {
    const missing = this.missing().filter(n => n.base)
    if (!missing.length) return
    const strangers = await this.strangers()
    for (const note of missing) {
      const alike = [...strangers].filter(([, text]) => text === note.base)
      if (alike.length !== 1 || missing.filter(n => n.base === note.base).length !== 1) continue
      note.path = alike[0][0]
      strangers.delete(note.path)
    }
  }

  /** Files that are already some note with none, by name and text, and files that only share its name. */
  private pair(strangers: Map<string, string>) {
    const same: [Note, string][] = [], differ: [Note, string][] = []
    const free = new Map(strangers)
    for (const note of this.state.notes.values()) {
      const v = this.view(note)
      if (note.path || v.deleted || v.empty) continue
      const dir = this.dirFor(this.known(v.folder)), name = sameKey(safeName(v.title))
      for (const [path, text] of free) {
        if (sameKey(dirOf(path)) !== sameKey(dir)) continue
        const stem = sameKey(stemOf(path))
        const exact = stem === name
        if (!exact && !(stem.startsWith(`${name} (`) && /^ \(\d+\)$/.test(stem.slice(name.length)))) continue
        if (text === v.body) { same.push([note, path]); free.delete(path); break }
        if (exact) differ.push([note, path])
      }
    }
    const paired = new Set(same.map(([, path]) => path))
    return { same, differ: differ.filter(([, path]) => !paired.has(path)), free }
  }

  async plan(): Promise<Plan> {
    const strangers = await this.strangers()
    const { same, differ, free } = this.pair(strangers)
    const waiting = [...this.state.notes.values()].filter(n => !n.path && !this.view(n).deleted && !this.view(n).empty)
    return { download: waiting.length - same.length, upload: free.size, same: same.length, differ: differ.length }
  }

  /** Gives every file a note. */
  async adopt(newId: () => string) {
    const { state } = this
    const strangers = await this.strangers()
    if (!strangers.size) return
    const { same, differ, free } = this.pair(strangers)
    const take = (note: Note, path: string, base: string) => {
      const v = this.view(note)
      Object.assign(note, { path, base, stamp: '', placed: { path, title: v.title, folder: this.known(v.folder) } })
    }
    for (const [note, path] of same) take(note, path, this.view(note).body)
    // The first time, a file that shares a note's name is that note if they say much the same, and is merged with it.
    // Otherwise it's set apart, so it's clear which is which.
    if (!state.joined) for (const [note, path] of differ) {
      if (!free.has(path)) continue // Two notes with this name.
      const base = note.path ? null : shared(free.get(path)!, this.view(note).body)
      if (base !== null) { take(note, path, base); free.delete(path); continue }
      const to = freePath(dirOf(path), `${stemOf(path)} (from Obsidian)`, '.md', this.taken())
      if (!await this.files.rename(path, to)) continue
      free.delete(path)
      free.set(to, '')
      this.present.set(to, this.present.get(path)!)
      this.present.delete(path)
    }
    for (const path of free.keys()) {
      const id = newId()
      state.notes.set(id, { id, mirror: EMPTY, path, base: '', placed: null, stamp: '', inflight: null })
    }
    await this.store.save(state, { notes: state.notes.keys() })
  }

  // ---- What each note needs

  async work(): Promise<Outgoing[]> {
    const outgoing: Outgoing[] = [], changed = new Set<string>()
    for (const note of [...this.state.notes.values()]) {
      const v = this.view(note), folder = this.known(v.folder)
      const stamp = note.path ? this.present.get(note.path) : undefined
      if (stamp !== undefined && stamp === note.stamp && !v.deleted && v.body === note.base && note.placed
        && note.path === note.placed.path && v.title === note.placed.title && folder === note.placed.folder) continue
      changed.add(note.id)

      if (stamp === undefined) {
        if (this.isLive(note.id)) continue // Live editing ends first.
        if (v.empty) { this.state.notes.delete(note.id); continue } // Deleted before Apollo ever had it.
        if (v.deleted) { note.path = null; note.placed = null; continue }
        if (note.path && v.body === note.base && v.title === note.placed?.title && folder === note.placed.folder) {
          outgoing.push(this.prepare(note, '', null, { deleted: new Date().toISOString() }, { title: v.title, folder }, []))
          continue
        }
        // New here, or deleted here but edited in Apollo since: the edit wins.
        const dir = this.dirFor(folder), path = freePath(dir, safeName(v.title), '.md', this.taken())
        if (await this.files.create(path, v.body)) {
          Object.assign(note, { path, base: v.body, stamp: '', placed: { path, title: v.title, folder } })
        }
        continue
      }

      const path = note.path!
      const live = this.isLive(note.id)
      if (live && v.deleted) continue // Live editing ends first.
      const mine = live ? v.body : await this.files.read(path)
      if (mine === null) continue // Gone since the listing. The next round sees that.
      if (note.base === null) this.takeFileAsRight(note, v, folder)
      const base = live ? v.body : note.base!
      if (v.deleted && mine === base) {
        if (await this.files.trash(path, mine)) { note.path = null; note.placed = null }
        continue
      }

      const { placed } = note
      const renamed = !placed || stemOf(path) !== stemOf(placed.path)
      const moved = !placed || dirOf(path) !== dirOf(placed.path)
      const want = {
        title: renamed ? stemOf(path) : v.title,
        folder: moved ? await this.ensureFolder(dirOf(path)) : folder,
      }
      if (placed && renamed && v.title !== placed.title && v.title !== want.title) {
        this.notice(`“${v.title}” was also renamed in Apollo. It's now “${want.title}” everywhere.`)
      }
      const merged = v.empty ? { text: mine, conflicts: [] } : merge(base, mine, v.body)
      const edit: Edit = {}
      if (merged.text !== v.body) edit.body = merged.text
      if (want.title !== v.title || v.empty) edit.title = want.title
      if (want.folder !== folder) edit.folder = want.folder
      if (v.deleted) edit.deleted = null

      if (Object.keys(edit).length) outgoing.push(this.prepare(note, live ? note.base! : mine, merged.text, edit, want, merged.conflicts, { renamed, moved }))
      else {
        await this.finish(note, mine, merged.text, want)
        if (merged.text === mine && !live) note.stamp = stamp
      }
    }
    await this.store.save(this.state, { notes: changed, folders: true })
    return outgoing
  }

  /** After a restore, anything the file says differently is an edit to send again. */
  private takeFileAsRight(note: Note, v: View, folder: number | null) {
    note.base = v.body
    if (v.empty) { note.placed = null; return }
    const name = safeName(v.title), stem = stemOf(note.path!)
    const sameName = stem === name || (stem.startsWith(name) && /^ \(\d+\)$/.test(stem.slice(name.length)))
    note.placed = { path: joinPath(this.dirFor(folder), `${sameName ? stem : name}.md`), title: v.title, folder }
  }

  private prepare(
    note: Note, mine: string, result: string | null, edit: Edit, want: Outgoing['want'], conflicts: Conflict[],
    here = { renamed: false, moved: false },
  ): Outgoing {
    const change = makeChange(note.mirror, edit)
    // What this change settles. A rename made in Apollo isn't settled until the file has it too.
    const placed: Placed | null = result === null ? null : {
      path: note.path!,
      title: here.renamed ? want.title : note.placed!.title,
      folder: here.moved ? want.folder : note.placed!.folder,
    }
    note.inflight = { client: change.client, clock: change.clock, mine, placed, conflicts }
    return { note, update: toBase64(change.update), update_bytes: change.update, mine, result, edit, want }
  }

  /** Apollo has the result. Now the file gets it, and the name and folder that go with it. */
  async finish(note: Note, mine: string, result: string, want: Outgoing['want']) {
    // If something was typed meanwhile the file keeps it, and `mine` is what the next round compares with.
    note.stamp = ''
    if (!this.isLive(note.id)) {
      note.base = mine
      if (result === mine || await this.files.write(note.path!, mine, result)) note.base = result
    }

    const path = note.path!, { placed } = note
    const here = (part: (p: string) => string) => !placed || part(path) !== part(placed.path)
    const dir = !here(dirOf) && want.folder !== placed!.folder ? this.dirFor(want.folder) : dirOf(path)
    const stem = !here(stemOf) && want.title !== placed!.title ? safeName(want.title) : stemOf(path)
    let to = path
    if (dir !== dirOf(path) || stem !== stemOf(path)) {
      to = freePath(dir, stem, '.md', this.taken(path))
      if (!await this.files.rename(path, to)) return // Still placed as it was, so it's tried again.
    }
    note.path = to
    note.placed = { path: to, title: want.title, folder: want.folder }
  }
}
