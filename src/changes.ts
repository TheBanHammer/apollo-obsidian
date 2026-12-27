import * as Y from 'yjs'
import { setText } from './textDiff.js'
import { changesOf, type TextChange } from './session.js'

/** The places to change in `from` to make it say `to`, as offsets in `from`. Leaves the cursor where it is. */
export function changesBetween(from: string, to: string): TextChange[] {
  const doc = new Y.Doc(), text = doc.getText('t')
  let changes: TextChange[] = []
  text.insert(0, from)
  text.observe(event => { changes = changesOf(event.delta) })
  doc.transact(() => setText(text, to))
  return changes
}
