import { getLinkpath, MarkdownView, TFile, TFolder, normalizePath, type App, type TAbstractFile } from 'obsidian'
import { changesBetween } from './changes.js'
import { dirOf, isInside, joinPath, sameKey } from './names.js'
import type { Files } from './types.js'

const lf = (text: string) => text.replace(/\r\n?/g, '\n')
const OURS_MS = 10_000

/** The synced folder in this vault. An empty `root` is the whole vault. */
export class VaultFiles implements Files {
  private ours: { from: string; to: string; until: number }[] = []
  constructor(private app: App, readonly root: string) {}

  /** A vault path relative to the synced folder, or null if it's outside. */
  inside(path: string) {
    if (!this.root) return path
    return isInside(path, this.root) ? path.slice(this.root.length + 1) : null
  }
  full(path: string) { return (path ? joinPath(this.root, path) : this.root) || '/' }

  private get(path: string): TAbstractFile | null {
    return path ? this.app.vault.getAbstractFileByPath(this.full(path)) : this.folder('')
  }
  private folder(path: string): TFolder | null {
    const full = this.full(path)
    return full === '/' ? this.app.vault.getRoot() : this.app.vault.getFolderByPath(full)
  }
  private file(path: string) { return this.app.vault.getFileByPath(this.full(path)) }

  list() {
    if (!this.folder('')) return null
    const files = this.app.vault.getMarkdownFiles().flatMap(f => {
      const path = this.inside(f.path)
      return path === null ? [] : [{ path, stamp: `${f.stat.mtime}:${f.stat.size}` }]
    })
    const folders = this.app.vault.getAllFolders(false).flatMap(f => this.inside(f.path) ?? [])
    return { files, folders }
  }

  exists(path: string) {
    return !!this.get(path) || !!this.folder(dirOf(path))?.children.some(c => sameKey(this.inside(c.path) ?? '') === sameKey(path))
  }

  async read(path: string) {
    const file = this.file(path)
    if (!file) return null
    try { return lf(await this.app.vault.read(file)) } catch (err) {
      if (!this.file(path)) return null // Deleted meanwhile.
      throw err
    }
  }

  private editorOf(path: string): MarkdownView | null {
    let found: MarkdownView | null = null
    this.app.workspace.iterateAllLeaves(({ view }) => {
      if (!found && view instanceof MarkdownView && view.file?.path === this.full(path) && view.getMode() === 'source') found = view
    })
    return found
  }

  /** Obsidian saves typing a moment later. A round has to see it now. */
  async saveOpenNotes() {
    const views: MarkdownView[] = []
    this.app.workspace.iterateAllLeaves(({ view }) => {
      if (view instanceof MarkdownView && view.file && this.inside(view.file.path) !== null && view.getMode() === 'source') views.push(view)
    })
    for (const view of views) {
      // Saving counts as a change even when there isn't one, and would start another round.
      const path = this.inside(view.file!.path)
      if (path !== null && await this.read(path) !== lf(view.editor.getValue())) await view.save()
    }
  }

  /** Saves an open note's file now. */
  async save(path: string) { await this.editorOf(path)?.save() }

  // ---- Files that aren't notes

  /** The file a link in a note leads to, wherever it is in the vault. */
  linked(target: string, notePath: string) {
    const file = this.app.metadataCache.getFirstLinkpathDest(getLinkpath(target), this.full(notePath))
    return file && file.extension !== 'md' ? { path: file.path, name: file.name, size: file.stat.size, stamp: `${file.stat.mtime}:${file.stat.size}`, read: () => this.app.vault.readBinary(file) } : null
  }
  async addFile(path: string, bytes: ArrayBuffer) {
    if (this.exists(path)) return
    await this.createFolder(dirOf(path))
    await this.app.vault.createBinary(this.full(path), bytes)
  }
  /** An address the page can draw a picture from. */
  picture(path: string) {
    const file = this.file(path)
    return file && this.app.vault.getResourcePath(file)
  }

  async write(path: string, expected: string, text: string) {
    const open = this.editorOf(path)
    if (open) {
      // Through the editor, so the cursor and undo history survive. Nothing can be typed between the check and the change.
      const { editor } = open, now = editor.getValue()
      if (lf(now) !== expected) return false
      editor.transaction({
        changes: changesBetween(now, text).map(c => ({ from: editor.offsetToPos(c.from), to: editor.offsetToPos(c.to), text: c.text })),
      })
      await open.save()
      return true
    }
    const file = this.file(path)
    if (!file) return false
    let same = false
    await this.app.vault.process(file, now => {
      same = lf(now) === expected
      if (!same) return now
      return now.includes('\r\n') ? text.replace(/\n/g, '\r\n') : text
    })
    return same
  }

  async create(path: string, text: string) {
    if (this.exists(path)) return false
    await this.createFolder(dirOf(path))
    try { await this.app.vault.create(this.full(path), text); return true } catch (err) {
      if (this.exists(path)) return false
      throw err
    }
  }

  async createFolder(path: string) {
    if (!path || this.folder(path)) return
    await this.createFolder(dirOf(path))
    try { await this.app.vault.createFolder(normalizePath(this.full(path))) } catch (err) { if (!this.folder(path)) throw err }
  }

  async rename(from: string, to: string) {
    const file = this.get(from)
    if (!file || (sameKey(from) !== sameKey(to) && this.exists(to))) return false
    await this.createFolder(dirOf(to))
    this.ours.push({ from: this.full(from), to: this.full(to), until: Date.now() + OURS_MS })
    // Not fileManager.renameFile: that rewrites links in other notes, and every device would do it again.
    try { await this.app.vault.rename(file, this.full(to)); return true } catch (err) {
      this.ours.pop()
      console.error('Apollo Notes: could not rename', from, err)
      return false
    }
  }

  /** Whether this rename is one the plugin just made. */
  wasOurs(from: string, to: string) {
    this.ours = this.ours.filter(o => o.until > Date.now())
    return this.ours.some(o => (from === o.from && to === o.to) || (isInside(from, o.from) && to === o.to + from.slice(o.from.length)))
  }

  async trash(path: string, expected: string) {
    const file = this.file(path)
    if (!file || await this.read(path) !== expected) return false
    const open = this.editorOf(path)
    if (open && lf(open.editor.getValue()) !== expected) return false
    await this.app.fileManager.trashFile(file)
    return !this.file(path)
  }

  async removeEmptyFolder(path: string) {
    const folder = path && this.folder(path)
    if (folder && !folder.children.length) await this.app.fileManager.trashFile(folder)
  }
}

export const isNote = (file: TAbstractFile) => file instanceof TFolder || (file instanceof TFile && file.extension === 'md')
