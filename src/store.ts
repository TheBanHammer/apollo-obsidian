import { Replaced, type Changes, type LocalFolder, type Note, type SavedConflict, type State, type Store } from './types.js'

const failure = (error: DOMException | null) => error ?? new Error('This device could not save its sync data')
const done = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(failure(request.error))
})
const finished = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve()
  tx.onerror = tx.onabort = () => reject(failure(tx.error))
})
const TABLES = ['meta', 'notes', 'folders', 'conflicts']

/** This device's records, in IndexedDB. Never in the vault: two devices sharing them would each miss changes. */
export class LocalStore implements Store {
  private db: Promise<IDBDatabase> | null = null
  private me = crypto.randomUUID()
  constructor(private name: string) {}

  private open() {
    return this.db ??= new Promise((resolve, reject) => {
      const request = indexedDB.open(this.name, 1)
      request.onupgradeneeded = () => { for (const table of TABLES) request.result.createObjectStore(table) }
      request.onsuccess = () => { request.result.onclose = () => { this.db = null }; resolve(request.result) }
      request.onerror = () => { this.db = null; reject(failure(request.error)) }
    })
  }

  /** Phones close the database while the app is in the background, and don't always say so. */
  private async begin(tables: string | string[], mode: IDBTransactionMode) {
    try { return (await this.open()).transaction(tables, mode) } catch {
      this.db = null
      return (await this.open()).transaction(tables, mode)
    }
  }

  async load(): Promise<State> {
    const tx = await this.begin(TABLES, 'readwrite')
    tx.objectStore('meta').put(this.me, 'owner')
    const [meta, notes, folders, conflicts] = await Promise.all([
      done(tx.objectStore('meta').get('sync') as IDBRequest<Pick<State, 'cursor' | 'latest' | 'joined'> | undefined>),
      done(tx.objectStore('notes').getAll() as IDBRequest<Note[]>),
      done(tx.objectStore('folders').getAll() as IDBRequest<LocalFolder[]>),
      done(tx.objectStore('conflicts').getAll() as IDBRequest<SavedConflict[]>),
    ])
    const byId = <K, T extends { id: K }>(rows: T[]) => new Map(rows.map(row => [row.id, row]))
    return {
      cursor: meta?.cursor ?? 0, latest: meta?.latest ?? 0, joined: meta?.joined ?? false,
      notes: byId(notes), folders: byId(folders), conflicts: byId(conflicts),
    }
  }

  async save(state: State, changes: Changes) {
    const tx = await this.begin(TABLES, 'readwrite')
    const saved = finished(tx)
    const owner = await done(tx.objectStore('meta').get('owner') as IDBRequest<string | undefined>)
    if (owner !== this.me) { await saved; throw new Replaced('Another copy of the plugin has started') }
    if (changes.meta) tx.objectStore('meta').put({ cursor: state.cursor, latest: state.latest, joined: state.joined }, 'sync')
    for (const id of new Set(changes.notes ?? [])) {
      const note = state.notes.get(id)
      if (note) tx.objectStore('notes').put(note, id)
      else tx.objectStore('notes').delete(id)
    }
    for (const table of ['folders', 'conflicts'] as const) {
      if (!changes[table]) continue
      tx.objectStore(table).clear()
      for (const [id, row] of state[table] as Map<IDBValidKey, unknown>) tx.objectStore(table).put(row, id)
    }
    await saved
  }

  /** Small things that aren't part of a round. */
  async get<T>(key: string): Promise<T | undefined> { return done((await this.begin('meta', 'readonly')).objectStore('meta').get(key) as IDBRequest<T | undefined>) }
  async put(key: string, value: unknown) {
    const tx = await this.begin('meta', 'readwrite')
    tx.objectStore('meta').put(value, key)
    await finished(tx)
  }

  async clear() {
    const tx = await this.begin(TABLES, 'readwrite')
    for (const table of TABLES) tx.objectStore(table).clear()
    await finished(tx)
  }
  close() { void this.db?.then(db => db.close()) }
}
