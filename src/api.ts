import { requestUrl } from 'obsidian'
import type { Api, Attachment, Folder, SyncReply } from './types.js'

export class ApolloError extends Error {
  constructor(message: string, readonly status?: number) { super(message) }
}
const TIMEOUT = 60_000
const waiting = new Set<() => void>()
/** Stops waiting for whatever was asked. A phone that has been asleep may never hear the answers. */
export const giveUp = () => { for (const stop of waiting) stop() }

/** One request to Apollo. No answer, or an answer from whatever sits in front of it, has no `status`. */
export async function ask<T>(address: string, method: string, path: string, { token, body }: { token?: string; body?: unknown } = {}): Promise<T> {
  let stop = () => {}
  const late = new Promise<never>((_, reject) => { stop = () => reject(new Error('timeout')) }), timer = window.setTimeout(stop, TIMEOUT)
  waiting.add(stop)
  let status: number, text: string
  try {
    const res = await Promise.race([late, requestUrl({
      url: `${address}/api/obsidian${path}`, method, throw: false,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(body !== undefined && { contentType: 'application/json', body: JSON.stringify(body) }),
    })])
    status = res.status
    text = res.text
  } catch {
    throw new ApolloError("Can't reach Apollo")
  } finally { window.clearTimeout(timer); waiting.delete(stop) }
  let data: unknown
  try { data = JSON.parse(text) } catch { throw new ApolloError("Can't reach Apollo") }
  if (status >= 400) throw new ApolloError((data as { error?: string } | null)?.error ?? `Apollo answered ${status}`, status)
  return data as T
}

export function apolloApi(address: string, token: string): Api {
  const call = <T>(method: string, path: string, body?: unknown) => ask<T>(address, method, path, { token, body })
  return {
    sync: body => call<SyncReply>('POST', '/sync', body),
    folders: () => call<Folder[]>('GET', '/folders'),
    createFolder: (name, parent_id) => call<Folder>('POST', '/folders', { name, parent_id }),
    async updateFolder(id, name, parent_id) { await call('PUT', `/folders/${id}`, { name, parent_id }) },
    attachments: () => call<Attachment[]>('GET', '/attachments'),
    async download(id) {
      const res = await requestUrl({ url: `${address}/api/obsidian/attachments/${id}`, throw: false, headers: { Authorization: `Bearer ${token}` } })
      if (res.status !== 200) throw new ApolloError(`Apollo answered ${res.status}`, res.status)
      return res.arrayBuffer
    },
    async upload(noteId, id, name, bytes) {
      const res = await requestUrl({
        url: `${address}/api/obsidian/notes/${noteId}/attachments/${id}?name=${encodeURIComponent(name)}`, method: 'PUT', throw: false,
        contentType: 'application/octet-stream', body: bytes, headers: { Authorization: `Bearer ${token}` },
      })
      if (res.status !== 200) throw new ApolloError(`Apollo answered ${res.status}`, res.status)
    },
    async deleteFolder(id) {
      try { await call('DELETE', `/folders/${id}`); return true } catch (err) {
        if (err instanceof ApolloError && (err.status === 409 || err.status === 404)) return false
        throw err
      }
    },
  }
}

/** What someone typed as Apollo's address, or null if it can't be one. Only a test server may do without https. */
export function readAddress(typed: string): string | null {
  const text = typed.trim()
  if (!text) return null
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`)
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
    return url.protocol === 'https:' || (url.protocol === 'http:' && local) ? url.origin : null
  } catch { return null }
}
