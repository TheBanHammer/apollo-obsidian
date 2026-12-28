import { Annotation, EditorState, Prec, RangeSetBuilder, StateEffect, StateField, Transaction, type Extension, type Range } from '@codemirror/state'
import { Decoration, EditorView, showPanel, ViewPlugin, WidgetType, type DecorationSet, type Panel, type PluginValue, type ViewUpdate } from '@codemirror/view'
import { changesBetween } from './changes.js'
import { joinLines } from './merge.js'
import { hunks, type TextChange } from './session.js'
import type { Pane, Person } from './live.js'
import type { By, SavedConflict } from './types.js'

// What live notes look like in Obsidian's editor: others' cursors and new words, what changed while a note was closed,
// and lines that changed in two places.

export interface Looks { cursors: boolean; tint: boolean; marks: boolean }
export interface Desk {
  looks(): Looks
  /** The file in an editor, and its path in the synced folder. */
  file(state: EditorState): unknown
  path(state: EditorState): string | null
  opened(pane: EditorPane): void
  closed(pane: EditorPane): void
  edited(pane: EditorPane, changes: TextChange[], whole: boolean): void
  moved(): void
  choose(conflict: SavedConflict, keep: 'mine' | 'theirs' | 'both'): Promise<(() => Promise<boolean>) | null>
  livePreview(state: EditorState): boolean
  /** An address for one of Apollo's pictures, or null if it isn't here yet. */
  picture(id: string): string | null
}

const COLOURS = ['blue', 'green', 'pink', 'cyan', 'yellow']
const given = new Map<string, string>()
/** One colour per device. Assistants are always orange, so they can't be taken for a person. */
export function colourOf(kind: string | undefined, name: string) {
  if (kind === 'assistant' || name === 'Claude') return 'orange'
  if (!given.has(name)) given.set(name, COLOURS[given.size % COLOURS.length])
  return given.get(name)!
}

interface Tint { from: number; to: number; colour: string; until: number }
interface Mark { from: number; to: number; before: string; who: string; colour: string }
interface Card { conflict: SavedConflict; from: number; to: number }
interface Look {
  people: Person[]
  tints: Tint[]
  marks: Mark[]
  /** Says how many marks there are and why. */
  bar: (marks: number) => string
  open: Mark | null
  cards: Card[]
  done: { at: number; undo: (() => Promise<boolean>) | null } | null
  following: string | null
}
const NOTHING: Look = { people: [], tints: [], marks: [], bar: () => '', open: null, cards: [], done: null, following: null }
const TINT_MS = 3_000
const COMPOSING_MS = 2_000

const setLook = StateEffect.define<Partial<Look> | ((look: Look) => Partial<Look>)>()
/** On changes that came from Apollo, so they aren't sent back. */
const fromApollo = Annotation.define<boolean>()

const deskFacet = StateField.define<Desk | null>({ create: () => null, update: v => v })

const lookField = StateField.define<Look>({
  create: () => NOTHING,
  update(look, tr) {
    if (tr.docChanged) {
      const { changes } = tr, move = <T extends { from: number; to: number }>(r: T): T => ({ ...r, from: changes.mapPos(r.from, 1), to: Math.max(changes.mapPos(r.from, 1), changes.mapPos(r.to, -1)) })
      const marks = look.marks.map(move)
      look = {
        ...look, marks, open: look.open && marks[look.marks.indexOf(look.open)] || null,
        tints: look.tints.map(move).filter(t => t.to > t.from),
        people: look.people.map(p => ({ ...p, anchor: p.anchor === null ? null : changes.mapPos(p.anchor), head: p.head === null ? null : changes.mapPos(p.head) })),
        cards: look.cards.map(c => ({ ...c, from: changes.mapPos(c.from, -1), to: changes.mapPos(c.to) })),
        done: look.done && { ...look.done, at: changes.mapPos(look.done.at, -1) },
      }
    }
    for (const e of tr.effects) if (e.is(setLook)) look = { ...look, ...(typeof e.value === 'function' ? e.value(look) : e.value) }
    // Lines with a card already say what happened to them.
    const clear = (m: Mark) => !look.cards.some(c => m.from <= c.to && m.to >= c.from)
    if (look.marks.length && look.cards.length && !look.marks.every(clear)) look = { ...look, marks: look.marks.filter(clear), open: look.open && clear(look.open) ? look.open : null }
    return look
  },
  provide: field => [
    EditorView.decorations.from(field, look => (view: EditorView) => inline(look, view.state)),
    EditorView.decorations.compute([field], state => blocks(state.field(field), state)),
    showPanel.from(field, look => (look.people.length || look.marks.length ? topBar : null)),
  ],
})

function inline(look: Look, state: EditorState): DecorationSet {
  const end = state.doc.length, ranges: Range<Decoration>[] = []
  const paint = (from: number, to: number, cls: string, attributes?: Record<string, string>) => {
    if (to > from && to <= end) ranges.push(Decoration.mark({ class: cls, attributes }).range(from, to))
  }
  for (const t of look.tints) paint(t.from, t.to, `apollo-new apollo-${t.colour}`)
  look.marks.forEach((m, i) => {
    const about = { 'data-apollo-mark': String(i), title: `Changed by ${m.who}. Press to see what it said before` }
    if (m.to > m.from) paint(m.from, m.to, `apollo-changed apollo-${m.colour}`, about)
    else if (m.from <= end) ranges.push(Decoration.widget({ widget: new Removed(i, m), side: 1 }).range(m.from))
  })
  for (const p of look.people) {
    if (p.head === null || p.head > end) continue
    const colour = colourOf(p.kind, p.name)
    if (p.anchor !== null) paint(Math.min(p.anchor, p.head), Math.max(p.anchor, p.head), `apollo-selected apollo-${colour}`)
    ranges.push(Decoration.widget({ widget: new Caret(p.name, colour), side: 1 }).range(p.head))
  }
  return Decoration.set(ranges, true)
}

function blocks(look: Look, state: EditorState): DecorationSet {
  const ranges: Range<Decoration>[] = [], after = (at: number, widget: WidgetType) => {
    if (at <= state.doc.length) ranges.push(Decoration.widget({ widget, block: true, side: 1 }).range(state.doc.lineAt(at).to))
  }
  if (look.open) after(look.open.to, new Before(look.open))
  for (const c of look.cards) after(c.to, new TwoPlaces(c.conflict))
  if (look.done) after(look.done.at, new Done(look.done.undo))
  return Decoration.set(ranges, true)
}

// ---- Pieces

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => createEl(tag, { cls, text })
const button = (text: string, press: () => void | Promise<void>, cls = '') => {
  const made = el('button', cls, text)
  made.type = 'button'
  made.addEventListener('mousedown', e => e.preventDefault()) // Leaves the cursor, and a phone's keyboard, as they are.
  made.addEventListener('click', () => void press())
  return made
}
const change = (view: EditorView, look: Partial<Look> | ((look: Look) => Partial<Look>)) => view.dispatch({ effects: setLook.of(look) })

class Caret extends WidgetType {
  constructor(private name: string, private colour: string) { super() }
  eq(other: Caret) { return other.name === this.name && other.colour === this.colour }
  toDOM() {
    const caret = el('span', `apollo-caret apollo-${this.colour}`)
    caret.setAttribute('aria-hidden', 'true')
    caret.append(el('span', 'apollo-caret-name', this.name))
    return caret
  }
  ignoreEvent() { return true }
}

class Removed extends WidgetType {
  constructor(private index: number, private mark: Mark) { super() }
  eq(other: Removed) { return other.index === this.index && other.mark.who === this.mark.who }
  toDOM() {
    const dot = el('span', `apollo-removed apollo-changed apollo-${this.mark.colour}`, '⌫')
    dot.dataset.apolloMark = String(this.index)
    dot.title = `${this.mark.who} took something out here. Press to see it`
    return dot
  }
  ignoreEvent() { return false }
}

class Before extends WidgetType {
  constructor(private mark: Mark) { super() }
  eq(other: Before) { return other.mark.before === this.mark.before && other.mark.who === this.mark.who }
  toDOM(view: EditorView) {
    const card = el('div', 'apollo-card'), { who, before, colour } = this.mark
    card.append(el('div', `apollo-who apollo-${colour}`, who))
    const said = el('div', 'apollo-before')
    said.append(el('span', 'apollo-quiet', before ? 'Before: ' : 'This is new.'), before)
    const row = el('div', 'apollo-row')
    row.append(
      button(before ? 'Put this back' : 'Take this out', () => {
        const { open, marks } = view.state.field(lookField)
        if (!open) return
        view.dispatch({
          changes: { from: open.from, to: open.to, insert: open.before }, userEvent: 'input',
          effects: setLook.of(look => ({ open: null, marks: look.marks.filter((_, i) => i !== marks.indexOf(open)) })),
        })
      }),
      button('Close', () => change(view, { open: null }), 'apollo-plain'),
    )
    card.append(said, row)
    return card
  }
  ignoreEvent() { return true }
}

class TwoPlaces extends WidgetType {
  constructor(private conflict: SavedConflict) { super() }
  eq(other: TwoPlaces) { return other.conflict.id === this.conflict.id }
  toDOM(view: EditorView) {
    const { conflict } = this, them = conflict.by || 'Apollo', card = el('div', 'apollo-card')
    card.append(el('div', 'apollo-title', 'This line changed in two places'), el('div', 'apollo-quiet', 'Both versions are in the note for now.'))
    const pick = (keep: 'mine' | 'theirs' | 'both') => async () => {
      const at = view.state.field(lookField).cards.find(c => c.conflict.id === conflict.id)?.from ?? 0
      const undo = await view.state.field(deskFacet)!.choose(conflict, keep)
      if (undo) change(view, look => ({ cards: look.cards.filter(c => c.conflict.id !== conflict.id), done: { at: Math.min(at, view.state.doc.length), undo } }))
    }
    const sides = el('div', 'apollo-sides')
    const side = (name: string, colour: string, text: string, label: string, keep: 'mine' | 'theirs') => {
      const box = el('div', 'apollo-side')
      box.append(el('div', `apollo-who apollo-${colour}`, name), el('div', 'apollo-side-text', text.replace(/\n$/, '')), button(label, pick(keep)))
      sides.append(box)
    }
    side(them, colourOf(undefined, them), conflict.theirs, `Keep ${them}'s`, 'theirs')
    side('This device', 'purple', conflict.mine, 'Keep this one', 'mine')
    card.append(sides, button('Keep both lines', pick('both'), 'apollo-plain'))
    return card
  }
  ignoreEvent() { return true }
}

class Done extends WidgetType {
  constructor(private undo: (() => Promise<boolean>) | null) { super() }
  eq(other: Done) { return other.undo === this.undo }
  toDOM(view: EditorView) {
    const row = el('div', 'apollo-row apollo-done')
    row.append(el('span', 'apollo-quiet', 'Settled on all your devices'))
    row.append(button('Undo', () => { void this.undo?.(); change(view, { done: null }) }), button('Close', () => change(view, { done: null }), 'apollo-plain'))
    return row
  }
  ignoreEvent() { return true }
}

const listed = (names: string[]) => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`

function topBar(view: EditorView): Panel {
  const dom = el('div', 'apollo-bar')
  let list = false
  /** The heading someone is under. */
  const where = (head: number | null) => {
    if (head === null) return 'On this note'
    for (let n = view.state.doc.lineAt(Math.min(head, view.state.doc.length)).number; n > 0; n--) {
      const found = /^#{1,6}\s+(.+)/.exec(view.state.doc.line(n).text)
      if (found) return `Under ${found[1]}`
    }
    return 'At the top'
  }
  const draw = () => {
    const { people, marks, bar, following } = view.state.field(lookField)
    dom.replaceChildren()
    if (marks.length) {
      const left = el('div', 'apollo-row')
      left.append(el('span', '', bar(marks.length)), button('Clear marks', () => change(view, { marks: [], open: null })))
      dom.append(left)
    }
    if (!people.length) return
    const typing = people.filter(p => p.typing), who = typing.length ? typing : people
    const chip = button(`${listed([...new Set(who.map(p => p.name))])} ${who.length > 1 ? 'are' : 'is'} ${typing.length ? 'typing' : 'here'}`, () => { list = !list; draw() }, `apollo-chip apollo-${colourOf(who[0].kind, who[0].name)}`)
    chip.setAttribute('aria-expanded', String(list))
    dom.append(chip)
    if (!list) return
    const box = el('div', 'apollo-people')
    box.append(el('div', 'apollo-title', 'On this note now'))
    for (const p of people) {
      const row = el('div', 'apollo-person'), name = el('span', `apollo-who apollo-${colourOf(p.kind, p.name)}`, p.name)
      row.append(name, el('span', 'apollo-quiet', where(p.head)))
      if (p.head !== null) row.append(button(following === p.id ? 'Stop following' : 'Follow', () => {
        change(view, { following: following === p.id ? null : p.id })
        follow(view)
      }))
      box.append(row)
    }
    dom.append(box)
  }
  draw()
  return {
    dom, top: true,
    mount() { dom.parentElement?.addClass('apollo-panels') },
    destroy() { dom.parentElement?.removeClass('apollo-panels') },
    update: u => { if (u.startState.field(lookField) !== u.state.field(lookField)) draw() },
  }
}

function follow(view: EditorView) {
  const { following, people } = view.state.field(lookField), at = people.find(p => p.id === following)?.head
  if (at != null) view.dispatch({ effects: EditorView.scrollIntoView(Math.min(at, view.state.doc.length), { y: 'center' }) })
}

// ---- The editor itself

export class EditorPane implements Pane, PluginValue {
  private desk: Desk
  private fade = 0
  private gone = false
  private typedAt = 0
  constructor(readonly view: EditorView) {
    this.desk = view.state.field(deskFacet)!
    // Not until the editor has finished being made.
    queueMicrotask(() => { if (!this.gone) this.desk.opened(this) })
  }
  destroy() {
    this.gone = true
    window.clearTimeout(this.fade)
    this.desk.closed(this)
  }

  path() { return this.desk.path(this.view.state) }
  file() { return this.desk.file(this.view.state) }
  visible() { return !this.gone && this.view.dom.isConnected && this.view.dom.offsetParent !== null }
  text() { return this.view.state.doc.toString() }
  /**
   * Whether a word is being put together. Phone keyboards say so for as long as the cursor is in one, even when nobody is
   * typing, so it only counts for a moment after the last key.
   */
  composing() { return (this.view.composing || this.view.compositionStarted) && Date.now() - this.typedAt < COMPOSING_MS }
  cursor() {
    if (!this.visible()) return null
    const { anchor, head } = this.view.state.selection.main
    return { anchor, head }
  }

  update(update: ViewUpdate) {
    for (const tr of update.transactions) {
      if (!tr.docChanged || tr.annotation(fromApollo)) continue
      this.typedAt = Date.now()
      const changes: TextChange[] = [], { length } = tr.startState.doc
      tr.changes.iterChanges((from, to, _a, _b, text) => changes.push({ from, to, text: text.toString() }))
      const whole = !tr.annotation(Transaction.userEvent) && length > 0 && changes.length === 1 && changes[0].from === 0 && changes[0].to === length
      this.desk.edited(this, changes, whole)
      if (this.view.state.field(lookField).following) queueMicrotask(() => { if (!this.gone) change(this.view, { following: null }) })
    }
    if (update.selectionSet || update.focusChanged) this.desk.moved()
  }

  change(changes: TextChange[], by: By | null) {
    const { view } = this, looks = this.desk.looks(), before = this.text(), who = by?.name || 'Another device', colour = colourOf(by?.kind, who)
    const fresh = hunks(changes, before), effects: StateEffect<unknown>[] = []
    // Nobody types what an assistant writes, so it stays marked until it's been read.
    if (by?.kind === 'assistant' && looks.marks) {
      effects.push(setLook.of(look => ({ marks: [...look.marks, ...fresh.map(h => ({ ...h, who, colour }))].sort((a, b) => a.from - b.from), bar: n => `${n} ${n === 1 ? 'change' : 'changes'}, the latest from ${who}` })))
    } else if (by && !by.me && looks.tint) {
      const until = Date.now() + TINT_MS
      effects.push(setLook.of(look => ({ tints: [...look.tints, ...fresh.filter(h => h.to > h.from).map(h => ({ from: h.from, to: h.to, colour, until }))] })))
      this.fadeLater()
    }
    view.dispatch({
      changes: changes.map(c => ({ from: c.from, to: c.to, insert: c.text })), effects,
      annotations: [fromApollo.of(true), Transaction.addToHistory.of(false), Transaction.remote.of(true)],
    })
  }
  private fadeLater() {
    this.fade ||= window.setTimeout(() => {
      this.fade = 0
      const now = Date.now()
      change(this.view, look => ({ tints: look.tints.filter(t => t.until > now) }))
      if (this.view.state.field(lookField).tints.length) this.fadeLater()
    }, TINT_MS / 3)
  }

  show(people: Person[]) {
    if (this.gone) return
    change(this.view, { people: this.desk.looks().cursors ? people : [] })
    follow(this.view)
  }

  away(before: string, who: string[]) {
    // This is called while a note is going live, and the editor may be in the middle of something.
    if (!this.desk.looks().marks) return
    const now = this.text(), names = who.map(n => n || 'Another device'), name = listed(names), colour = names.length === 1 ? colourOf(undefined, names[0]) : 'purple'
    const marks = hunks(changesBetween(before, now), before).map(h => ({ ...h, who: name, colour }))
    if (marks.length) change(this.view, { marks, bar: n => `${n} ${n === 1 ? 'change' : 'changes'} since you last had this open, from ${name}` })
  }

  conflicts(conflicts: SavedConflict[]) {
    if (this.gone) return
    const text = this.text(), cards = conflicts.flatMap(conflict => {
      const both = joinLines(conflict.theirs, conflict.mine), at = text.indexOf(both)
      return at < 0 || text.indexOf(both, at + 1) >= 0 ? [] : [{ conflict, from: at, to: at + both.replace(/\n$/, '').length }]
    })
    const now = this.view.state.field(lookField).cards
    if (cards.length || now.length) change(this.view, { cards })
  }
}

// ---- Apollo's pictures

class Picture extends WidgetType {
  constructor(private src: string, private alt: string) { super() }
  eq(other: Picture) { return other.src === this.src && other.alt === this.alt }
  toDOM(view: EditorView) {
    const img = el('img', 'apollo-picture')
    img.src = this.src
    img.alt = this.alt
    img.onload = img.onerror = () => view.requestMeasure()
    return img
  }
}
const PICTURE = /!\[([^\]\n]*)\]\(\/api\/notes\/attachments\/([\w-]+)\)/g

const pictures = ViewPlugin.fromClass(class {
  decorations: DecorationSet
  constructor(view: EditorView) { this.decorations = this.find(view) }
  update(u: ViewUpdate) { if (u.docChanged || u.selectionSet || u.viewportChanged || u.transactions.some(t => t.effects.length)) this.decorations = this.find(u.view) }
  find(view: EditorView) {
    const desk = view.state.field(deskFacet)!, builder = new RangeSetBuilder<Decoration>()
    if (!desk.livePreview(view.state)) return builder.finish()
    const { from: a, to: b } = view.state.selection.main
    for (const range of view.visibleRanges) {
      for (const m of view.state.doc.sliceString(range.from, range.to).matchAll(PICTURE)) {
        const from = range.from + m.index, to = from + m[0].length, src = desk.picture(m[2])
        if (src && (b < from || a > to)) builder.add(from, to, Decoration.replace({ widget: new Picture(src, m[1]) }))
      }
    }
    return builder.finish()
  }
}, { decorations: plugin => plugin.decorations })

export function liveEditor(desk: Desk): Extension {
  return [
    deskFacet.init(() => desk),
    lookField,
    ViewPlugin.define(view => new EditorPane(view), {
      eventHandlers: {
        mousedown(event, view) {
          const at = (event.target as HTMLElement).closest?.<HTMLElement>('[data-apollo-mark]')?.dataset.apolloMark
          if (at !== undefined) window.setTimeout(() => change(view, look => ({ open: look.marks[Number(at)] === look.open ? null : look.marks[Number(at)] ?? null })))
        },
        wheel(_event, view) { if (view.state.field(lookField).following) change(view, { following: null }) },
        touchmove(_event, view) { if (view.state.field(lookField).following) change(view, { following: null }) },
      },
    }),
    Prec.highest(pictures),
  ]
}
