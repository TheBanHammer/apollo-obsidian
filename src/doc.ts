import * as Y from 'yjs'
import { setText } from './textDiff.js'

/** What a note's Yjs document says. */
export interface View { title: string; folder: number | null; deleted: boolean; body: string; empty: boolean; cr: boolean }

export interface Edit { body?: string; title?: string; folder?: number | null; deleted?: string | null }
export interface Change { update: Uint8Array; client: number; clock: number }

export const EMPTY = Y.encodeStateAsUpdate(new Y.Doc())

export function open(mirror: Uint8Array): Y.Doc {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, mirror)
  return doc
}

export function view(mirror: Uint8Array): View {
  const doc = open(mirror), meta = doc.getMap('meta'), title = meta.get('title'), body = doc.getText('body').toJSON()
  return {
    title: typeof title === 'string' ? title : '',
    folder: (meta.get('folder_id') as number | null | undefined) ?? null,
    deleted: meta.get('deleted_at') != null,
    body: body.replace(/\r\n?/g, '\n'),
    empty: doc.store.clients.size === 0,
    cr: body.includes('\r'),
  }
}

export const apply = (mirror: Uint8Array, updates: Uint8Array[]) => Y.encodeStateAsUpdate(updates.reduce((doc, u) => {
  Y.applyUpdate(doc, u)
  return doc
}, open(mirror)))

/** The change that makes the document say `edit`. It's made under an id of its own, so whether Apollo has it can be told later. */
export function makeChange(mirror: Uint8Array, edit: Edit): Change {
  const doc = open(mirror), before = Y.encodeStateVector(doc)
  doc.transact(() => {
    const meta = doc.getMap('meta')
    if (edit.title !== undefined) meta.set('title', edit.title)
    if (edit.folder !== undefined) meta.set('folder_id', edit.folder)
    if (edit.deleted !== undefined) meta.set('deleted_at', edit.deleted)
    if (edit.body !== undefined) setText(doc.getText('body'), edit.body)
  })
  // A change that only takes text away adds nothing to count, so it needs something that does.
  if (!Y.decodeStateVector(Y.encodeStateVector(doc)).get(doc.clientID)) {
    const meta = doc.getMap('meta')
    meta.set('title', meta.get('title') ?? '')
  }
  return {
    update: Y.encodeStateAsUpdate(doc, before),
    client: doc.clientID,
    clock: Y.decodeStateVector(Y.encodeStateVector(doc)).get(doc.clientID)!,
  }
}

export const has = (mirror: Uint8Array, { client, clock }: { client: number; clock: number }) =>
  (Y.decodeStateVector(Y.encodeStateVector(open(mirror))).get(client) ?? 0) >= clock

/** Whether changes that others here were made on top of are missing. */
export const incomplete = (mirror: Uint8Array) => { const { store } = open(mirror); return Boolean(store.pendingStructs ?? store.pendingDs) }

export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}
export const fromBase64 = (text: string) => Uint8Array.from(atob(text), c => c.charCodeAt(0))
