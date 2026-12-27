// Between a note's title and its file's name. Works on '/'-separated paths relative to the synced folder.
export const dirOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))
export const stemOf = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/i, '')
export const joinPath = (dir: string, name: string) => (dir ? `${dir}/${name}` : name)
export const isInside = (path: string, dir: string) => path.startsWith(`${dir}/`)
/** Windows and macOS treat these as the same file. */
export const sameKey = (path: string) => path.normalize('NFC').toLowerCase()

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i
const MAX_BYTES = 180

/** A title as a file or folder name that every system and Obsidian's links accept. */
export function safeName(title: string): string {
  // eslint-disable-next-line no-control-regex -- Control characters are what it's for.
  let name = title.normalize('NFC').replace(/[\\/:*?"<>|#^[\]\u0000-\u001f\u007f]/g, '-').trim().replace(/^\.+/, '-').replace(/[. ]+$/, '')
  if (!name) return 'Untitled'
  if (RESERVED.test(name)) name += '-'
  while (new TextEncoder().encode(name).length > MAX_BYTES) name = Array.from(name).slice(0, -1).join('')
  return name.trimEnd()
}

/** `name`, or "name (2)" and so on, whichever isn't taken in that folder. */
export function freePath(dir: string, name: string, ext: string, taken: (path: string) => boolean): string {
  for (let n = 1; ; n++) {
    const path = joinPath(dir, `${name}${n > 1 ? ` (${n})` : ''}${ext}`)
    if (!taken(path)) return path
  }
}
