import type { App } from 'obsidian'
import { ask, ApolloError } from './api.js'

// Connecting works as it does for MCP: the browser approves, and what it sends back is useless without the verifier.
const WAITING = 'apollo-connecting'
const PATIENCE = 15 * 60_000

interface Waiting { address: string; verifier: string; state: string; at: number }

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)))

/** The page to open. The rest is remembered, because a phone may close Obsidian while the browser is open. */
export async function startConnecting(app: App, address: string, name: string) {
  const verifier = random(), state = random()
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
  app.saveLocalStorage(WAITING, { address, verifier, state, at: Date.now() } satisfies Waiting)
  return `${address}/connect/obsidian?${new URLSearchParams({ name, challenge, state })}`
}

export function waiting(app: App): Waiting | null {
  const saved = app.loadLocalStorage(WAITING) as Waiting | null
  return saved && Date.now() - saved.at < PATIENCE ? saved : null
}
export const stopWaiting = (app: App) => app.saveLocalStorage(WAITING, null)

/** Swaps the code for this device's token. `state` is missing when the code was pasted by hand. */
export async function finishConnecting(app: App, code: string, state?: string): Promise<{ token: string; address: string }> {
  const saved = waiting(app)
  if (!saved || (state !== undefined && state !== saved.state)) throw new ApolloError('Press Connect in Apollo Notes settings first')
  const { token } = await ask<{ token: string }>(saved.address, 'POST', '/token', { body: { code: code.trim(), code_verifier: saved.verifier } })
  stopWaiting(app)
  return { token, address: saved.address }
}
