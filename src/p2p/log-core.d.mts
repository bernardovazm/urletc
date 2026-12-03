// Types for log-core.mjs, which stays plain JavaScript so the Node CLI can import it.

export const LOG_KIND: number
export const DELETE_KIND: number
export const LOG_RELAYS: string[]
export const SAVED_AT: number
export const MAX_TEXT: number
export const MAX_NAME: number
export const MAX_EVENT_BYTES: number
export const TTL_SECONDS: number
export const RATE_PER_MIN: number
export const SYNC_PER_RELAY: number
export const SYNC_GAP_MS: number
export const PAGE_LIMIT: number
export const MAX_PAGES: number
export const MAX_PAGES_HARD: number
export const MAX_LC: number
export const MAX_TS: number
export const STABLE_MS: number

export interface Room {
  tag: string
  aes: CryptoKey
  wpk: Uint8Array
  /** The read capability R, base64url. */
  read: string
  /** The member secret S, base64url, or null for a read-only room. */
  member: string | null
  wsk: Uint8Array | null
}

export type LinkKind = 'member' | 'read'
export interface Link {
  kind: LinkKind
  secret: string
}

export interface Signer {
  readonly name: string
  deviceId: string
  pub: string
  sign(bytes: Uint8Array): Promise<Uint8Array>
}

export interface NostrEvent {
  id: string
  pubkey: string
  created_at: number
  kind: number
  tags: string[][]
  content: string
  sig: string
}

export interface LogRecord {
  t: 'chat' | 'del'
  id: string
  ts: number
  lc: number
  prev: string[]
  from: { name: string; deviceId: string; pub: string }
  text?: string
  target?: string
  /** Device signature valid for the key the record names. */
  verified: boolean
  eventId: string
  pubkey: string
  created_at: number
}

export interface PublishResult {
  ok: number
  total: number
  saved: boolean
  results: Array<{ relay: string; ok: boolean | null; reason: string; ms: number }>
}

export interface RelayStats {
  [url: string]: { ok: boolean; events: number; error?: string }
}

export function utf8(s: string): Uint8Array
export function toHex(b: Uint8Array): string
export function fromHex(h: string): Uint8Array
export function toB64u(b: Uint8Array): string
export function fromB64u(s: string): Uint8Array
export function canonical(v: unknown): string
export function cleanName(s: unknown): string
export function authorOf(rec: LogRecord): string
export function newMemberSecret(): string
export function memberSecret(s: string): Uint8Array | null
export function readCapability(s: string): Uint8Array | null
export function parseLink(input: string): Link | null
export function hkdf(ikm: Uint8Array, info: string, n: number): Promise<Uint8Array>
export function deriveMember(secret: string): Promise<Room>
export function deriveRead(secret: string): Promise<Room>
export function deriveFromLink(link: Link): Promise<Room>
export function seal(room: Room, body: object): Promise<string>
export function unseal(room: Room, content: string): Promise<Record<string, unknown> | null>
export function signBody(room: Room, body: object, signer: Signer | null): Promise<Record<string, unknown>>
export function verifyBody(room: Room, body: Record<string, unknown>): Promise<{ write: boolean; device: boolean }>
export function checkBody(b: unknown): Omit<LogRecord, 'verified' | 'eventId' | 'pubkey' | 'created_at'> | null
export function byOrder(a: LogRecord, b: LogRecord): number
export function newRecordId(): string
export function newOuterKey(): string
export function outerPub(skHex: string): string
export function signEvent(skHex: string, e: { kind: number; tags: string[][]; content: string; created_at?: number }): Promise<NostrEvent>
export function verifyEvent(ev: unknown): Promise<boolean>
export function sameAuthor(target: LogRecord, del: LogRecord): boolean
export function selectMessages(chats: LogRecord[], opts?: { since?: number; limit?: number }): LogRecord[]
export function transcriptJson(room: Room, chats: LogRecord[], stats?: RelayStats): unknown
export function transcriptMarkdown(room: Room, chats: LogRecord[], stats?: RelayStats): string

export interface RelayOptions {
  WebSocket?: typeof WebSocket
  timeoutMs?: number
  /** Frames longer than this are dropped unparsed (default 256 KB). */
  maxFrame?: number
}

export class Relay {
  constructor(url: string, opts?: RelayOptions)
  readonly url: string
  publish(ev: NostrEvent): Promise<{ ok: boolean | null; reason: string; ms: number }>
  /** Repeated ids are kept once; `cut` is true when events past `max` were dropped. */
  query(filter: object, max?: number): Promise<{ events: unknown[]; ended: 'eose' | 'closed' | 'socket' | 'timeout'; cut: boolean }>
  subscribe(filter: () => object, onEvent: (ev: unknown) => void): () => void
  close(): void
}

export interface RoomLogOptions extends RelayOptions {
  relays?: string[]
  outerSk?: string | null
  signer?: Signer | null
}

export class RoomLog {
  constructor(room: Room, opts?: RoomLogOptions)
  readonly room: Room
  readonly canWrite: boolean
  readonly total: number
  relaysHaving(eventId: string): number
  readonly author: string
  fetch(opts?: { onProgress?: (done: number, total: number) => void }): Promise<{ records: LogRecord[]; stats: RelayStats }>
  records(): LogRecord[]
  /** deleted holds "<author>|<id>" keys; see authorOf. */
  visible(): { chats: LogRecord[]; deleted: Set<string>; deletions: Array<{ id: string; author: string; deviceId: string | null; pubkey: string }> }
  isDeleted(id: string, deviceId: string): boolean
  post(text: string, id?: string): Promise<PublishResult & { id: string }>
  remove(messageId: string): Promise<PublishResult>
  sync(): Promise<Record<string, number>>
  live(onRecord: (rec: LogRecord) => void): () => void
  close(): void
}
