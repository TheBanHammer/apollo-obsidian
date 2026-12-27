import * as Y from 'yjs'
import { fromBase64, toBase64 } from './doc.js'
import type { By, LiveState } from './types.js'

/** A replacement in the text as it was before any of the changes in its group. */
export interface TextChange { from: number; to: number; text: string }

const HERE = Symbol('typed here')

/**
 * One note being edited live. Its document always says exactly what the editor does: typing goes in through `typed`, and
 * what comes from Apollo goes out through `onText`. While a word is being composed (an on-screen keyboard, or Japanese),
 * changing the text would break it, so what arrives is held back until `release`.
 */
export class LiveNote {
  private doc = new Y.Doc()
  private confirmed = new Y.Doc()
  private queued: Uint8Array[] = []
  private pending: string[] = []
  private held: { update: string; by: By | null }[] = []
  private from: By | null = null
  holding = false
  /** Closing: only our own edits coming back still count. Anything else isn't in the file, and has to stay news to it. */
  over = false
  onText: (changes: TextChange[], by: By | null) => void = () => {}
  onDeleted: () => void = () => {}
  onTyped: () => void = () => {}
  /** Its name or folder changed, which is a round's business. */
  onRenamed: () => void = () => {}

  constructor(readonly id: string, mirror: Uint8Array) {
    Y.applyUpdate(this.doc, mirror)
    Y.applyUpdate(this.confirmed, mirror)
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== HERE) return
      this.queued.push(update)
      this.onTyped()
    })
    this.confirmed.getMap('meta').observe(() => this.onRenamed())
    this.body.observe((event, tr) => { if (tr.origin !== HERE) this.onText(changesOf(event.delta), this.from) })
  }

  private get body() { return this.doc.getText('body') }
  get text() { return this.body.toJSON() }
  get length() { return this.body.length }
  get unsent() { return this.queued.length + this.pending.length }

  /** An edit made in the editor. */
  typed(changes: TextChange[]) {
    if (this.over) return
    this.doc.transact(() => {
      let moved = 0
      for (const { from, to, text } of changes) {
        if (to > from) this.body.delete(from + moved, to - from)
        if (text) this.body.insert(from + moved, text)
        moved += text.length - (to - from)
      }
    }, HERE)
  }

  /** What to send now, if anything. */
  take(): string | null {
    if (!this.queued.length) return null
    const update = toBase64(Y.mergeUpdates(this.queued))
    this.queued = []
    this.pending.push(update)
    return update
  }
  /** Sent before, and not back yet. */
  waiting() { return [...this.pending] }

  /** A saved change, whoever made it. One of ours coming back is how we know Apollo has it. */
  received(update: string, by: By | null) {
    const bytes = fromBase64(update), at = this.pending.indexOf(update)
    if (this.over && at < 0) return
    Y.applyUpdate(this.confirmed, bytes)
    if (at >= 0) this.pending.splice(at, 1)
    else if (this.holding) this.held.push({ update, by })
    else this.show(bytes, by)
    if (!this.over && this.confirmed.getMap('meta').get('deleted_at') != null) this.onDeleted()
  }
  release() {
    this.holding = false
    for (const { update, by } of this.held.splice(0)) this.show(fromBase64(update), by)
  }
  private show(update: Uint8Array, by: By | null) {
    if (this.over) return
    this.from = by
    Y.applyUpdate(this.doc, update, 'apollo')
  }

  /** What Apollo is known to have. Edits never sent are left out, so they count as made only in the file. */
  state(): LiveState { return { doc: Y.encodeStateAsUpdate(this.confirmed), pending: this.waiting() } }

  /** A place in the text that stays put while others type, and back again. Null if it isn't in this note. */
  mark(at: number): unknown { return Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(this.body, Math.min(at, this.length))) }
  find(mark: unknown): number | null {
    if (!mark || typeof mark !== 'object') return null
    try {
      const found = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(mark), this.doc)
      return found?.type === this.body ? found.index : null
    } catch { return null }
  }
}

export function changesOf(delta: { retain?: number; insert?: unknown; delete?: number }[]): TextChange[] {
  const changes: TextChange[] = []
  let at = 0
  for (const { retain = 0, insert, delete: removed = 0 } of delta) {
    at += retain
    const last = changes[changes.length - 1], joins = last && last.to === at
    if (typeof insert === 'string') { if (joins) last.text += insert; else changes.push({ from: at, to: at, text: insert }) }
    if (removed) { if (joins) last.to += removed; else changes.push({ from: at, to: at + removed, text: '' }); at += removed }
  }
  return changes
}

/** What's different in `after`: where, and what was there before. Changes a space or so apart count as one. */
export function hunks(changes: TextChange[], before: string): { from: number; to: number; before: string }[] {
  const joined: TextChange[] = []
  for (const c of changes) {
    const last = joined[joined.length - 1], gap = last ? before.slice(last.to, c.from) : ''
    if (last && gap.length <= 3 && !gap.includes('\n')) { last.text += gap + c.text; last.to = c.to } else joined.push({ ...c })
  }
  // Whole words, so that "Four" to "Five" isn't shown as "our" to "ive".
  const letter = (text: string) => /^[\p{L}\p{N}]$/u.test(text)
  for (const c of joined) {
    if (!c.text && c.to === c.from) continue
    const start = c.from, end = c.to
    if (letter(c.text[0] ?? before[c.from] ?? '')) while (c.from > 0 && letter(before[c.from - 1])) c.from--
    if (letter(c.text[c.text.length - 1] ?? before[c.to - 1] ?? '')) while (letter(before[c.to] ?? '')) c.to++
    c.text = before.slice(c.from, start) + c.text + before.slice(end, c.to)
  }
  let moved = 0
  return joined.map(c => {
    const from = c.from + moved
    moved += c.text.length - (c.to - c.from)
    return { from, to: from + c.text.length, before: before.slice(c.from, c.to) }
  })
}
