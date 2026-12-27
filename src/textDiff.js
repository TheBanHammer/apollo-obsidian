import diff from 'fast-diff'

// Each space and line break counts by itself. Taken together, a space typed at the end of a line would replace the line
// break, and what someone else was typing on the next line would end up on this one.
const WORDS = /\s|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu
const LINES = /[^\n]*\n|[^\n]+$/g
// Comparing gets slow when long texts have little in common, and the server does nothing else meanwhile.
const MAX_PIECES = 6000

// Where the two texts start and stop differing, without splitting a character stored as two halves (an emoji).
/** @param {string} from @param {string} to */
function changedPart(from, to) {
  const shortest = Math.min(from.length, to.length)
  let start = 0
  while (start < shortest && from[start] === to[start]) start++
  if (start && /[\uD800-\uDBFF]/.test(from[start - 1])) start--
  let end = 0
  while (end < shortest - start && from[from.length - 1 - end] === to[to.length - 1 - end]) end++
  if (end && /[\uDC00-\uDFFF]/.test(from[from.length - end])) end--
  return { start, before: from.slice(start, from.length - end), after: to.slice(start, to.length - end) }
}

/** @param {string} before @param {string} after @returns {[string[], string[]]} */
function pieces(before, after) {
  for (const pattern of [WORDS, LINES]) {
    const a = before.match(pattern) ?? [], b = after.match(pattern) ?? []
    if (a.length + b.length <= MAX_PIECES) return [a, b]
  }
  return [[before], [after]]
}

/**
 * Changes a Y.Text to say `next`, touching only the words that differ. Replacing all of it would leave an edit made
 * elsewhere at the same time with nothing to sit beside, and it would land at the start of the note.
 * @param {import('yjs').Text} yText
 * @param {string} next
 */
export function setText(yText, next) {
  const { start, before, after } = changedPart(yText.toString(), next)
  const [a, b] = pieces(before, after)
  // fast-diff compares characters, so each different piece gets a character of its own.
  /** @type {Map<string, string>} */
  const codes = new Map()
  /** @param {string[]} list */
  const encode = list => list.map(piece => {
    const code = codes.get(piece) ?? String.fromCharCode(0x100 + codes.size)
    codes.set(piece, code)
    return code
  }).join('')
  const changes = diff(encode(a), encode(b))
  const known = [...codes.keys()]

  let at = start
  for (const [kind, encoded] of changes) {
    const text = Array.from(encoded, c => known[c.charCodeAt(0) - 0x100]).join('')
    if (kind === diff.DELETE) { yText.delete(at, text.length); continue }
    if (kind === diff.INSERT) yText.insert(at, text)
    at += text.length
  }
}
