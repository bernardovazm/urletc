// Types for letter-core.mjs, which stays plain JavaScript so the unit checks can import it.
import type { NostrEvent } from './log-core.mjs'

export const LETTER_DAYS: number
export interface Box {
  k: string
  tag: string
  aes: CryptoKey
}
export type Letter = { t: 'dm'; id: string; ts: number; text: string; more?: number; box?: string } | { t: 'dok'; id: string; box?: string }
export function isBox(k: unknown): k is string
export function newBox(): string
export function openBox(k: string): Promise<Box>
export function checkLetter(b: unknown): Letter | null
export function sealLetter(box: Box, letter: Letter): Promise<NostrEvent | null>
export function openLetter(box: Box, ev: NostrEvent): Promise<Letter | null>
export function unletter(k: string, t: Letter['t'], id: string, eventId: string): Promise<NostrEvent>
export class Post {
  constructor(opts?: { relays?: string[]; WebSocket?: unknown; timeoutMs?: number })
  put(ev: NostrEvent): Promise<boolean>
  read(keys: string[], onLetter: (k: string, letter: Letter, eventId: string, at: number) => void): Promise<void>
  close(): void
}
