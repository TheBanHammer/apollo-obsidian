import type { Conflict } from './merge.js'

export interface Update { note_id: string; update: string }
/** Who made a change, as Apollo worked it out. `me` is this device. */
export interface By { kind: string; name: string; me: boolean }
export interface Fetched extends Update { by?: By | null }
export interface Attachment { id: string; note_id: string; filename: string; size_bytes: number }
export interface SyncReply { cursor: number; has_more: boolean; latest: number; accepted: string[]; stale: string[]; updates: Fetched[] }
export interface Folder { id: number; parent_id: number | null; name: string }

export interface Api {
  sync(body: { since: number; limit: number; updates: Update[] }): Promise<SyncReply>
  folders(): Promise<Folder[]>
  createFolder(name: string, parent_id: number | null): Promise<Folder>
  updateFolder(id: number, name: string, parent_id: number | null): Promise<void>
  /** False if it isn't empty. */
  deleteFolder(id: number): Promise<boolean>
  attachments(): Promise<Attachment[]>
  download(id: string): Promise<ArrayBuffer>
  upload(noteId: string, id: string, name: string, bytes: ArrayBuffer): Promise<void>
}

export interface FileInfo { path: string; stamp: string }

/** The synced folder. Paths are relative to it, text always has \n line endings, and only .md files are listed. */
export interface Files {
  /** Null if the folder itself isn't there. Doesn't wait for anything, so it can't mix two moments. */
  list(): { files: FileInfo[]; folders: string[] } | null
  read(path: string): Promise<string | null>
  /** Whether anything at all is there, of any kind. */
  exists(path: string): boolean
  /** Only if the file still says `expected`. Answers whether it did. */
  write(path: string, expected: string, text: string): Promise<boolean>
  create(path: string, text: string): Promise<boolean>
  rename(from: string, to: string): Promise<boolean>
  /** Only if the file still says `expected`. */
  trash(path: string, expected: string): Promise<boolean>
  createFolder(path: string): Promise<void>
  removeEmptyFolder(path: string): Promise<void>
}

/**
 * What Apollo is known to have of a note that's being edited live, and edits sent that haven't come back yet. It's only
 * ever saved after the file, so the file never lacks something that's in here.
 */
export interface LiveState { doc: Uint8Array; pending: string[] }

export interface Placed { path: string; title: string; folder: number | null }

export interface Note {
  id: string
  /** The Yjs document exactly as the server has it. */
  mirror: Uint8Array
  /** Its file now, or null if it has none. */
  path: string | null
  /** The text the file and Apollo last agreed on. Null after the server was restored from a backup: then the file is right. */
  base: string | null
  /** The name and folder they last agreed on. */
  placed: Placed | null
  /** The file as it was when it last said `base`, so an unchanged one needn't be read. */
  stamp: string
  /** A change that was sent and hasn't been confirmed. */
  inflight: { client: number; clock: number; mine: string; placed: Placed | null; conflicts: Conflict[] } | null
  live?: LiveState | null
  /** What it said when it was last open here, and who has changed it since. */
  seen?: string | null
  news?: string[]
  /** Whoever else changed it last. */
  by?: string
}
/** `name` and `parent` are what Apollo last said, and `placed` is where that put it. */
export interface LocalFolder { id: number; path: string; placed: string; name: string; parent: number | null }
export interface SavedConflict extends Conflict { id: string; note_id: string; at: number; by?: string }

export interface State {
  cursor: number
  /** The newest change Apollo has ever told this device it has. */
  latest: number
  /** False until the first round finishes: files that aren't Apollo's yet mustn't be taken for new notes unasked. */
  joined: boolean
  notes: Map<string, Note>
  folders: Map<number, LocalFolder>
  conflicts: Map<string, SavedConflict>
}
export interface Changes {
  meta?: boolean
  notes?: Iterable<string>
  folders?: boolean
  conflicts?: boolean
}
export interface Store {
  /** Takes the records over from whichever copy of the plugin had them. */
  load(): Promise<State>
  /** Saves what changed in one go: all of it, or none if Obsidian closes meanwhile. Throws Replaced if they've been taken over. */
  save(state: State, changes: Changes): Promise<void>
  clear(): Promise<void>
}

/**
 * Another copy of the plugin has started. Obsidian doesn't wait for one to finish closing when it updates or restarts it, and
 * the old one's last save would put an older note beside a newer cursor, which then never catches up.
 */
export class Replaced extends Error {}
