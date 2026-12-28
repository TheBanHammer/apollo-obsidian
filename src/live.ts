import { LiveNote, type TextChange } from './session.js'
import { Replaced, type By, type LiveState } from './types.js'
import type { Live, LiveStart } from './engine.js'

/** An editor with a note in it. */
export interface Pane {
  /** Where its file is now, relative to the synced folder. Null if it's not one of Apollo's. */
  path(): string | null
  /** Tells one file from another even if it's renamed. */
  file(): unknown
  visible(): boolean
  text(): string
  composing(): boolean
  cursor(): { anchor: number; head: number } | null
  change(changes: TextChange[], by: By | null): void
  show(people: Person[]): void
  /** What changed while it wasn't open here. */
  away(before: string, who: string[]): void
}
export interface Who { id: string; kind: string; name: string }
export interface Person extends Who { anchor: number | null; head: number | null; typing: boolean }

/** What Apollo sends. */
type Message =
  | { type: 'ready'; id: string }
  | { type: 'changed'; id: number; note_id: string; update: string; by: By | null }
  | { type: 'cursor'; who: Who; note_id: string; anchor: unknown; head: unknown; typing: boolean }
  | { type: 'left'; id: string }
  | { type: 'refused'; note_id: string }

interface Seat { who: Who; note_id: string; anchor: unknown; head: unknown; typing: boolean; at: number }
interface Session { live: LiveNote; pane: Pane; file: unknown; keepTimer: number; ending: Promise<void> | null }

export interface Host {
  panes(): Iterable<Pane>
  goLive(path: string, start: (from: LiveStart) => Live | null): Promise<boolean>
  keepLive(id: string, state: LiveState): Promise<void>
  leaveLive(id: string, state: LiveState, text: string): Promise<void>
  /** Saves the open note to its file now. */
  saveFile(path: string): Promise<void>
  /** Runs a round, which also fetches whatever was missed. */
  round(): Promise<void>
  soon(ms: number): void
  /** Whether it's connected, or who's on which note, has changed. */
  changed(): void
  signedOut(): void
}

/** In milliseconds. Tests shorten them. */
export const TIMES = {
  send: 100, keep: 2_000, typing: 1_500, grace: 10_000, justTyped: 5_000, idle: 5 * 60_000, answer: 15_000, tick: 1_000, news: 300,
  retry: [500, 1_000, 2_000, 5_000, 15_000, 30_000],
}

/** The connection to Apollo, and the notes being edited over it. Everything else goes through rounds. */
export class LiveNotes {
  private socket: WebSocket | null = null
  private ready = false
  private caughtUp = false
  private closed = false
  private tries = 0
  private retry = 0
  private grace = 0
  private sender = 0
  private sentAt = 0
  private typing = 0
  private sessions = new Map<string, Session>()
  private starting = new Set<string>()
  private seats = new Map<string, Seat>()
  private lastCursor = ''
  private typedIn = new WeakMap<Pane, number>()
  private ticker: number

  constructor(private address: string, private token: string, private host: Host) {
    this.ticker = window.setInterval(() => this.tick(), TIMES.tick)
    this.connect()
  }

  get connected() { return this.ready }
  isLive(path: string) { return [...this.sessions.values()].some(s => s.pane.path() === path) }
  /** Everyone else, by the note they're on. */
  others() {
    const notes = new Map<string, Who[]>()
    for (const { who, note_id } of this.seats.values()) notes.set(note_id, [...notes.get(note_id) ?? [], who])
    return notes
  }

  async close() {
    this.closed = true
    for (const t of [this.retry, this.grace, this.sender]) window.clearTimeout(t)
    window.clearInterval(this.ticker)
    this.drop()
    await this.endAll()
  }

  // ---- The connection

  /** Tries now rather than when the next try is due. */
  wake() { if (!this.socket && !this.closed) { this.tries = 0; this.connect() } }
  /** After being asleep. The connection has probably died without saying so. */
  restart() { if (!this.closed) { this.drop(); this.wake() } }

  private connect() {
    window.clearTimeout(this.retry)
    if (this.closed || this.socket) return
    const mine = this.socket = new WebSocket(`${this.address.replace(/^http/, 'ws')}/api/notes/live`)
    mine.onopen = () => { if (mine === this.socket) this.send({ type: 'hello', token: this.token }) }
    mine.onmessage = event => { if (mine === this.socket) this.receive(JSON.parse(event.data as string) as Message).catch(err => console.error('Apollo Notes:', err)) }
    mine.onclose = event => {
      if (mine !== this.socket) return
      this.drop()
      if (event.code === 4401) { this.host.signedOut(); void this.endAll(); return }
      this.retry = window.setTimeout(() => this.connect(), TIMES.retry[Math.min(this.tries++, TIMES.retry.length - 1)])
    }
  }
  private send(message: object) { this.socket?.send(JSON.stringify(message)) }

  private drop() {
    const { socket } = this, was = this.ready
    this.socket = null
    this.ready = this.caughtUp = false
    this.lastCursor = ''
    this.sentAt = 0
    this.seats.clear()
    try { socket?.close() } catch { /* It never opened. */ }
    this.showPeople()
    // Not worth stopping for a moment's drop. For longer, the file is where edits are kept, and merging them is what
    // stops two sets of keystrokes being run together.
    if (was && !this.closed) this.grace = window.setTimeout(() => void this.endAll(), TIMES.grace)
    this.host.changed()
  }

  private async receive(message: Message) {
    if (message.type === 'ready') {
      window.clearTimeout(this.grace)
      this.ready = true
      this.tries = 0
      this.host.changed()
      const { socket } = this
      await this.host.round().catch(() => {}) // Whatever was missed, and which of our edits arrived.
      if (socket !== this.socket) return
      this.caughtUp = true
      for (const [id, { live }] of this.sessions) for (const update of live.waiting()) this.send({ type: 'edit', note_id: id, update })
      this.sendSoon()
      this.refresh()
    } else if (message.type === 'changed') {
      const session = this.sessions.get(message.note_id)
      if (session) {
        session.live.holding = session.pane.composing()
        session.live.received(message.update, message.by)
        this.keepSoon(message.note_id, session)
        if (!this.waiting()) this.sentAt = 0
        else if (message.by?.me) this.sentAt = Date.now()
        this.showPeople(message.note_id)
      }
      if (!session) this.host.soon(TIMES.news)
    } else if (message.type === 'cursor') {
      const had = this.seats.get(message.who.id)
      this.seats.set(message.who.id, { ...message, at: Date.now() })
      this.showPeople(message.note_id)
      if (had?.note_id !== message.note_id) { if (had) this.showPeople(had.note_id); this.host.changed() }
    } else if (message.type === 'left') {
      const had = this.seats.get(message.id)
      this.seats.delete(message.id)
      if (had) { this.showPeople(had.note_id); this.host.changed() }
    } else if (message.type === 'refused') {
      void this.end(message.note_id).then(() => this.host.soon(0))
    }
  }

  private waiting() { return [...this.sessions.values()].some(s => s.live.waiting().length) }
  private tick() {
    // A connection can die without saying so.
    if (this.sentAt && Date.now() - this.sentAt > TIMES.answer) { this.drop(); this.connect() }
    let gone = false
    for (const [id, seat] of this.seats) if (Date.now() - seat.at > TIMES.idle) { this.seats.delete(id); gone = true; this.showPeople(seat.note_id) }
    if (gone) this.host.changed()
    for (const { live, pane } of this.sessions.values()) if (live.holding && !pane.composing()) live.release()
    this.refresh()
  }

  // ---- Notes

  /** Starts on notes that are open and stops on those that aren't. */
  refresh() {
    for (const [id, { pane, file }] of [...this.sessions]) if (!pane.visible() || pane.file() !== file) void this.end(id)
    if (!this.caughtUp) return
    for (const pane of this.host.panes()) {
      const path = pane.path()
      if (path === null || !pane.visible() || this.starting.has(path) || this.isLive(path)) continue
      this.starting.add(path)
      void this.host.goLive(path, from => this.start(pane, path, from)).catch(() => false).finally(() => this.starting.delete(path))
    }
  }

  private start(pane: Pane, path: string, from: LiveStart): Live | null {
    if (!this.caughtUp || pane.path() !== path || !pane.visible() || pane.composing()) return null
    // Anything different should be what's just been typed. If nothing has, the editor hasn't caught up with its file yet.
    const text = pane.text()
    if (text !== from.body && Date.now() - (this.typedIn.get(pane) ?? 0) > TIMES.justTyped) return null
    const live = new LiveNote(from.id, from.doc), session: Session = { live, pane, file: pane.file(), keepTimer: 0, ending: null }
    this.sessions.set(from.id, session)
    live.onTyped = () => { this.typedAt(from.id, session) }
    if (text !== from.body) live.typed(this.difference(from.body, text))
    live.onText = (changes, by) => {
      pane.change(changes, by)
      if (pane.text().length !== live.length) void this.end(from.id)
    }
    live.onRenamed = () => this.host.soon(TIMES.news)
    live.onDeleted = () => { void this.end(from.id).then(() => this.host.soon(0)) }
    if (from.seen !== null && from.seen !== from.body && from.news.length) pane.away(from.seen, from.news)
    this.showPeople(from.id)
    this.host.changed()
    this.sendSoon()
    return live
  }
  /** Set by whoever makes one of these, so this file needn't know how texts are compared. */
  difference: (from: string, to: string) => TextChange[] = (from, to) => [{ from: 0, to: from.length, text: to }]

  /** An edit in an editor that didn't come from here. `whole` is when something replaced all of it. */
  edited(pane: Pane, changes: TextChange[], whole: boolean) {
    this.typedIn.set(pane, Date.now())
    const found = [...this.sessions].find(([, s]) => s.pane === pane)
    if (!found) return
    const [id, { live, file }] = found
    // Another note's text, or a file reloaded from disk, isn't something typed into this one.
    // Ended a moment later, because the editor is in the middle of telling us.
    if (whole || pane.file() !== file) { live.over = true; queueMicrotask(() => void this.end(id)); return }
    live.holding = pane.composing()
    live.typed(changes)
  }
  moved() { this.sendSoon() }
  /** The editor is going away. Has to be called while it can still say what's in it. */
  closing(pane: Pane) { for (const [id, s] of this.sessions) if (s.pane === pane) void this.end(id) }

  private typedAt(id: string, session: Session) {
    this.typing = Date.now()
    this.keepSoon(id, session)
    this.sendSoon()
  }

  private sendSoon() { if (this.caughtUp && !this.sender) this.sender = window.setTimeout(() => this.flush(), TIMES.send) }
  private flush() {
    this.sender = 0
    if (!this.caughtUp) return
    for (const [id, { live }] of this.sessions) {
      const update = live.take()
      if (!update) continue
      this.send({ type: 'edit', note_id: id, update })
      this.sentAt ||= Date.now()
    }
    let here: object = { type: 'cursor', note_id: null }
    const typing = Date.now() - this.typing < TIMES.typing
    for (const [id, { live, pane }] of this.sessions) {
      const at = pane.cursor()
      if (at) here = { type: 'cursor', note_id: id, anchor: live.mark(at.anchor), head: live.mark(at.head), typing }
    }
    const said = JSON.stringify(here)
    if (said !== this.lastCursor) { this.lastCursor = said; this.send(here) }
    if (typing) window.setTimeout(() => this.sendSoon(), TIMES.typing)
  }

  /** Saves the file, then what Apollo had just before. In that order: see LiveState. */
  private keepSoon(id: string, session: Session) {
    session.keepTimer ||= window.setTimeout(() => void this.keep(id, session), TIMES.keep)
  }
  private async keep(id: string, session: Session) {
    session.keepTimer = 0
    const path = session.pane.path(), state = session.live.state()
    if (session.live.over || path === null) return
    try {
      await this.host.saveFile(path)
      if (!session.live.over) await this.host.keepLive(id, state)
    } catch (err) { console.error('Apollo Notes: could not keep live edits', err) }
  }

  /** Settles once the note is back in the hands of rounds, for everyone who asks. */
  private async end(id: string) {
    const session = this.sessions.get(id)
    if (session) await (session.ending ??= this.finish(id, session))
  }
  private async finish(id: string, session: Session) {
    const { live, pane } = session
    // Anything not sent yet goes now, if it can. Otherwise it's in the file.
    const last = this.caughtUp ? live.take() : null
    if (last) this.send({ type: 'edit', note_id: id, update: last })
    live.over = true
    const { text } = live
    window.clearTimeout(session.keepTimer)
    // Knowing it arrived saves working that out later.
    for (let n = 0; n < 20 && this.caughtUp && live.waiting().length; n++) await new Promise(r => { window.setTimeout(r, TIMES.send) })
    const state = live.state()
    this.sessions.delete(id)
    window.clearTimeout(session.keepTimer)
    if (!this.waiting()) this.sentAt = 0
    pane.show([])
    this.sendSoon()
    this.host.changed()
    try { await this.host.leaveLive(id, state, text) } catch (err) { if (!(err instanceof Replaced)) throw err }
    this.host.soon(500)
  }
  private async endAll() { await Promise.all([...this.sessions.keys()].map(id => this.end(id))) }

  private showPeople(only?: string) {
    for (const [id, { live, pane }] of this.sessions) {
      if (only !== undefined && only !== id) continue
      pane.show([...this.seats.values()].filter(s => s.note_id === id).map(s => ({ ...s.who, typing: s.typing, anchor: live.find(s.anchor), head: live.find(s.head) })))
    }
  }
}
