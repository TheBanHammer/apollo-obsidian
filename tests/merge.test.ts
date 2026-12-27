import { describe, expect, it } from 'vitest'
import { merge, settle } from '../src/merge.js'
import { safeName, freePath } from '../src/names.js'

const base = '# Trip\n\nBook flights\nPack bags\nCall bank\n'
const with_ = (a: string, b: string) => base.replace(a, b)

describe('merge', () => {
  it.each([
    ['different lines', with_('flights', 'flights by Friday'), with_('Call bank', 'Call bank today'), '# Trip\n\nBook flights by Friday\nPack bags\nCall bank today\n', 0],
    ['different words on a line', with_('flights', 'flights by Friday'), with_('Book flights', 'Quickly Book flights'), '# Trip\n\nQuickly Book flights by Friday\nPack bags\nCall bank\n', 0],
    ['neighbouring lines', with_('flights', 'trains').replace('Pack bags', 'Pack cases'), with_('flights', 'ferries').replace('Pack bags', 'Quickly Pack bags'), '# Trip\n\nBook ferries\nBook trains\nQuickly Pack cases\nCall bank\n', 1],
    ['the same change', with_('flights', 'trains'), with_('flights', 'trains'), '# Trip\n\nBook trains\nPack bags\nCall bank\n', 0],
    ['the same word', with_('flights', 'trains'), with_('flights', 'ferries'), '# Trip\n\nBook ferries\nBook trains\nPack bags\nCall bank\n', 1],
    ['both adding at the end', `${base}Mine\n`, `${base}Theirs\n`, `${base}Theirs\nMine\n`, 0],
    ['an edit to a deleted line', with_('Pack bags', 'Pack bags now'), with_('Pack bags\n', ''), '# Trip\n\nBook flights\nPack bags now\nCall bank\n', 0],
    ['neither changed', base, base, base, 0],
  ])('%s', (_, mine, theirs, text, conflicts) => {
    const merged = merge(base, mine, theirs)
    expect(merged.text).toBe(text)
    expect(merged.conflicts).toHaveLength(conflicts)
  })

  it('keeps both when neither started from anything', () => { expect(merge('', 'a', 'b').text).toBe('b\na') })
})

describe('settle', () => {
  it('leaves only the version chosen', () => {
    const { text, conflicts: [c] } = merge(base, with_('flights', 'trains'), with_('flights', 'ferries'))
    expect(settle(text, c, 'mine')).toBe(with_('flights', 'trains'))
    expect(settle(text, c, 'theirs')).toBe(with_('flights', 'ferries'))
  })
  it('works on the last line of a file', () => {
    const { text, conflicts: [c] } = merge('a', 'b', 'c')
    expect(text).toBe('c\nb')
    expect(settle(text, c, 'mine')).toBe('b')
    expect(settle(text, c, 'theirs')).toBe('c')
  })
  it("won't guess when the lines have changed or appear twice", () => {
    const { text, conflicts: [c] } = merge(base, with_('flights', 'trains'), with_('flights', 'ferries'))
    expect(settle(text.replace('trains', 'planes'), c, 'mine')).toBeNull()
    expect(settle(text + text, c, 'mine')).toBeNull()
  })
})

describe('file names', () => {
  it.each([['What: now?', 'What- now-'], ['a/b\\c', 'a-b-c'], ['', 'Untitled'], ['  ', 'Untitled'], ['.hidden', '-hidden'], ['end. ', 'end'],
    ['CON', 'CON-'], ['[[x]] #1^', '--x-- -1-'], ['26 Sep', '26 Sep']])('%j becomes %j', (title, name) => { expect(safeName(title)).toBe(name) })
  it('shortens long ones without cutting a character in half', () => {
    const name = safeName('😀'.repeat(100))
    expect(name).toBe('😀'.repeat(45))
  })
  it('numbers a clash', () => {
    const there = new Set(['d/A.md', 'd/A (2).md'])
    expect(freePath('d', 'A', '.md', p => there.has(p))).toBe('d/A (3).md')
  })
})
