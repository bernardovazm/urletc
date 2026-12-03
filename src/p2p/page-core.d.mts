// Types for page-core.mjs, which stays plain JavaScript so the page function and the Node
// checks can import it.

import type { NostrEvent } from './log-core.mjs'

export const PAGE_V: string
export const PART: number
export const MAX_CONTENT: number
export const MAX_PARTS: number
export const MAX_PLAIN: number
export const MAX_MESSAGES: number
export const MAX_TTL_S: number
export const CACHE_S: number
export const TTL_CHOICES: ReadonlyArray<{ label: string; s: number }>

/** One message on a page: `dev` is the first 6 hex characters of the signing device, or ''. */
export interface PageMessage {
  ts: number
  from: string
  dev: string
  text: string
}
export interface PagePayload {
  v: 1
  made: number
  omitted: number
  messages: PageMessage[]
}
export interface MintedPage {
  token: string
  events: NostrEvent[]
  sk: string
  exp: number
}

export function parseToken(t: unknown): Uint8Array | null
export function checkPayload(p: unknown): Omit<PagePayload, 'v'> | null
export function payloadFor(messages: PageMessage[], made?: number): PagePayload
export function mintPage(payload: PagePayload, opts?: { ttlS?: number; now?: number }): Promise<MintedPage>
export function mintPageFor(messages: PageMessage[], opts?: { ttlS?: number; now?: number }): Promise<MintedPage & { payload: PagePayload }>
export function stopEvents(o: { sk: string; ids: string[]; exp: number; now?: number }): Promise<NostrEvent[]>
export function publishEvents(
  events: NostrEvent[],
  opts?: { relays?: string[]; WebSocket?: typeof WebSocket; timeoutMs?: number; onProgress?: (done: number, total: number) => void },
): Promise<{ ok: number; total: number; saved: boolean }>
export function openPage(
  token: string,
  opts?: { relays?: string[]; WebSocket?: typeof WebSocket; deadlineMs?: number; now?: number },
): Promise<{ status: 200 | 404 | 410 | 503; why: string; eose: number; page?: Omit<PagePayload, 'v'>; exp?: number }>
export function utcMinute(ms: number): string
export function authorLine(m: PageMessage): string
export function plainTranscript(messages: PageMessage[], omitted?: number): string
