import { diff3Merge, diffComm } from 'node-diff3'

export interface Conflict { before: string; mine: string; theirs: string }
export interface Merged { text: string; conflicts: Conflict[] }

const lines = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) ?? []
const words = (s: string) => s.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? []
const compare = (mine: string, before: string, theirs: string, split: (s: string) => string[]) =>
  diff3Merge(split(mine), split(before), split(theirs), { excludeFalseConflicts: true })
const join = (parts?: string[]) => (parts ?? []).join('')

/**
 * Puts together two versions of a text that both started as `base`. Where both changed the same words, those lines are
 * kept twice, theirs first. Nothing is ever dropped.
 */
export function merge(base: string, mine: string, theirs: string): Merged {
  if (mine === base || mine === theirs) return { text: theirs, conflicts: [] }
  if (theirs === base) return { text: mine, conflicts: [] }
  const conflicts: Conflict[] = []
  const text = compare(mine, base, theirs, lines).map(part => {
    if (part.ok) return join(part.ok)
    const { a, o, b } = part.conflict
    // Neighbouring lines that changed come as one block. If none were added or removed, take them one at a time.
    if (a.length === o.length && b.length === o.length) return join(o.map((before, i) => one(a[i], before, b[i])))
    return one(join(a), join(o), join(b))
  }).join('')
  return { text, conflicts }

  function one(m: string, before: string, t: string) {
    if (m === before || m === t) return t
    if (t === before) return m
    const byWord = before ? compare(m, before, t, words) : []
    if (byWord.length && byWord.every(p => p.ok)) return byWord.map(p => join(p.ok)).join('')
    // Two different additions, or an edit to a line deleted elsewhere: keeping both says it all.
    if (before && m && t) conflicts.push({ before, mine: m, theirs: t })
    return joinLines(t, m)
  }
}

/**
 * What two versions of a note have in common, to merge them from when what they started as isn't known. Merged from this,
 * whatever only one of them says is kept. Null if they're too different to be the same note.
 */
export function shared(mine: string, theirs: string): string | null {
  const size = (s: string) => s.replace(/\s/g, '').length
  const base = common(lines(mine), lines(theirs), (a, b) => {
    // Lines that were edited. Matching words in unrelated lines would mix the two up, so those stay whole.
    if (a.length + b.length > MAX_WORDS) return ''
    const same = common(words(a), words(b))
    return size(same) * 2 >= Math.max(size(a), size(b)) ? same : ''
  })
  return size(base) && size(base) * 2 >= Math.min(size(mine), size(theirs)) ? base : null
}
const MAX_WORDS = 20_000 // Characters. Comparing gets slow.
const common = (a: string[], b: string[], within: (a: string, b: string) => string = () => '') =>
  diffComm(a, b).map(part => ('common' in part ? join(part.common) : within(join(part.buffer1), join(part.buffer2)))).join('')

/** Two blocks of lines, one after the other. The first may be the end of a file, with no line break. */
export const joinLines = (first: string, second: string) =>
  (first && second && !first.endsWith('\n') ? `${first}\n` : first) + second

/** Replaces both versions with the one chosen. Null if they aren't there exactly once any more. */
export function settle(text: string, { mine, theirs }: Conflict, keep: 'mine' | 'theirs'): string | null {
  const both = joinLines(theirs, mine), at = text.indexOf(both)
  if (at < 0 || text.indexOf(both, at + 1) >= 0) return null
  let kept = keep === 'mine' ? mine : theirs
  if (both.endsWith('\n') && !kept.endsWith('\n')) kept += '\n'
  return text.slice(0, at) + kept + text.slice(at + both.length)
}
