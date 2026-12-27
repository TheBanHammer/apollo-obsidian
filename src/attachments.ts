import type { Api, Attachment } from './types.js'

// Pictures and other files. A note's text is the same in both apps, so nothing is converted: Apollo looks up
// ![[picture.png]] by name, and this plugin draws Apollo's own ![name](/api/notes/attachments/<id>) from a copy here.
const MAX_BYTES = 20 * 1024 * 1024
const EMBED = /!\[\[([^\]|#\n]+)(?:[#|][^\]\n]*)?\]\]/g
const IMAGE = /!\[[^\]\n]*\]\(<?([^)>\n]+?)>?\)/g
export const APOLLO_FILE = /\/api\/notes\/attachments\/([\w-]+)$/

export interface LinkedFile { path: string; name: string; size: number; stamp: string; read(): Promise<ArrayBuffer> }
export interface FileBox {
  linked(target: string, notePath: string): LinkedFile | null
  addFile(path: string, bytes: ArrayBuffer): Promise<void>
  exists(path: string): boolean
}

/** The files a note shows: by name, as Obsidian writes them, and by id, as Apollo does. */
export function filesIn(body: string) {
  const names = new Set<string>(), ids = new Set<string>()
  for (const [, target] of body.matchAll(EMBED)) names.add(target.trim())
  for (const [, url] of body.matchAll(IMAGE)) {
    const id = APOLLO_FILE.exec(url)?.[1]
    if (id) ids.add(id)
    else if (!/^(\/|[a-z][a-z0-9+.-]*:)/i.test(url)) { try { names.add(decodeURIComponent(url)) } catch { names.add(url) } }
  }
  return { names: [...names].filter(n => /\.\w{1,8}$/.test(n) && !/\.md$/i.test(n)), ids: [...ids] }
}

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)
/** Where a file from Apollo is kept. Part of its id is in the name, so two called "image.png" don't meet. */
export function keptAt({ id, filename }: Attachment) {
  const dot = filename.lastIndexOf('.'), stem = dot > 0 ? filename.slice(0, dot) : filename, ext = dot > 0 ? filename.slice(dot) : ''
  return `attachments/${stem.replace(/[\\/:*?"<>|#^[\]]/g, '-')} ${id.slice(0, 8)}${ext}`
}

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
const sha = async (bytes: BufferSource) => hex(await crypto.subtle.digest('SHA-256', bytes))

export class Attachments {
  /** Apollo's files by id, for drawing them. */
  known = new Map<string, Attachment>()
  private hashes = new Map<string, { stamp: string; hash: string }>()
  private refused = new Set<string>()

  constructor(private api: Api, private box: FileBox, private notice: (message: string) => void) {}

  /** Sends files that notes here show and Apollo hasn't got, and fetches the ones that are only there. */
  async sync(notes: { id: string; path: string; body: string }[], stopped: () => boolean) {
    const showing = notes.map(n => ({ ...n, ...filesIn(n.body) })).filter(n => n.names.length || n.ids.length)
    if (!showing.length) return
    this.known = new Map((await this.api.attachments()).map(a => [a.id, a]))
    for (const { id: noteId, path, names, ids } of showing) {
      for (const id of ids) {
        const there = this.known.get(id)
        if (stopped()) return
        if (there && !this.box.exists(keptAt(there))) await this.fetch(there, keptAt(there))
      }
      for (const target of names) {
        if (stopped()) return
        const here = this.box.linked(target, path), name = baseName(target)
        if (here) await this.send(noteId, name, here)
        else {
          const there = [...this.known.values()].filter(a => a.note_id === noteId && a.filename === name).pop()
          const to = target.includes('/') && !target.split('/').some(p => p.startsWith('.')) ? target.replace(/^\/+/, '') : `attachments/${name}`
          if (there && !this.box.exists(to)) await this.fetch(there, to)
        }
      }
    }
  }

  private async send(noteId: string, name: string, file: LinkedFile) {
    if (this.refused.has(file.path + file.stamp)) return
    if (file.size > MAX_BYTES) {
      this.refused.add(file.path + file.stamp)
      this.notice(`“${name}” is too big to send to Apollo. The limit is 20 MB.`)
      return
    }
    let bytes: ArrayBuffer | null = null, seen = this.hashes.get(file.path)
    if (seen?.stamp !== file.stamp) {
      bytes = await file.read()
      this.hashes.set(file.path, seen = { stamp: file.stamp, hash: await sha(bytes) })
    }
    const id = (await sha(new TextEncoder().encode(`${noteId}\n${name}\n${seen.hash}`))).slice(0, 32)
    if (this.known.has(id)) return
    try {
      await this.api.upload(noteId, id, name, bytes ?? await file.read())
      this.known.set(id, { id, note_id: noteId, filename: name, size_bytes: file.size })
    } catch (err) {
      const { status } = err as { status?: number }
      if (!status || status >= 500 || status === 401) throw err
      this.refused.add(file.path + file.stamp) // It won't go differently next time.
      this.notice(`Apollo couldn't take “${name}”.`)
    }
  }

  private async fetch(file: Attachment, to: string) {
    try { await this.box.addFile(to, await this.api.download(file.id)) } catch (err) {
      if ((err as { status?: number }).status !== 404) throw err // Its file is missing in Apollo.
    }
  }
}
