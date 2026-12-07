// Types for term-core.mjs, which stays plain JavaScript so the Node agent can import it.

export type TermKind = 'watch' | 'control'
export const TERM_VERSION: number
export const TERM_KINDS: readonly TermKind[]
export const TERM_RELAYS: string[]
export const STUN_SERVERS: RTCIceServer[]
export const F: { OUT: number; IN: number; RESIZE: number; STATE: number; BYE: number; SCREEN: number; POINTER: number; KEY: number; ACK: number }
export const MAX_IN: number
export const MAX_PAYLOAD: number

export function toB64u(b: Uint8Array): string
export function fromB64u(s: string): Uint8Array<ArrayBuffer>
export function toHex(b: Uint8Array): string
export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer>

export function newTermSecret(): Uint8Array<ArrayBuffer>
export function agentId(pubRaw: Uint8Array): Promise<Uint8Array<ArrayBuffer>>
export function termLink(origin: string, kind: TermKind, K: Uint8Array, A: Uint8Array): string
export function parseTermLink(input: string): { kind: TermKind; K: Uint8Array<ArrayBuffer>; A: Uint8Array<ArrayBuffer> } | null
export function deriveTermRoom(kind: TermKind, K: Uint8Array, A: Uint8Array): Promise<{ roomId: string; password: string; psk: Uint8Array<ArrayBuffer> }>
export function sessionCode(A: Uint8Array): string

export function dtlsFingerprints(pc: RTCPeerConnection | undefined): [string, string] | null
export function helloTranscript(kind: TermKind, roomId: string, eph: Uint8Array, signerFp: string, otherFp: string): Uint8Array<ArrayBuffer>
export function joinTranscript(kind: TermKind, roomId: string, eph: Uint8Array, agentEph: Uint8Array, signerFp: string, otherFp: string): Uint8Array<ArrayBuffer>
export function signWith(privateKey: CryptoKey, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>>
export function verifyWith(pubRaw: Uint8Array<ArrayBuffer>, sig: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>): Promise<boolean>
export function newEphemeral(): Promise<CryptoKeyPair>
export function rawPublic(pair: CryptoKeyPair): Promise<Uint8Array<ArrayBuffer>>

export class TermChannel {
  static create(shared: ArrayBuffer, psk: Uint8Array, transcriptHash: Uint8Array, agent: boolean): Promise<TermChannel>
  broken: boolean
  seal(type: number, payload?: Uint8Array): Promise<Uint8Array<ArrayBuffer>>
  open(frame: Uint8Array | ArrayBuffer): Promise<{ type: number; payload: Uint8Array<ArrayBuffer> }>
}
export function openTermChannel(o: {
  ephPair: CryptoKeyPair
  theirEph: Uint8Array<ArrayBuffer>
  psk: Uint8Array
  hello: Uint8Array
  join: Uint8Array
  agent: boolean
}): Promise<TermChannel>

export function encodeJson(v: unknown): Uint8Array<ArrayBuffer>
export function decodeJson(b: Uint8Array): unknown
export function encodeSize(cols: number, rows: number): Uint8Array<ArrayBuffer>
export function decodeSize(b: Uint8Array): { cols: number; rows: number } | null

export const TILE: number
export const SCREEN_OP: { SIZE: number; TILES: number; END: number }
export const POINTER_KIND: { MOVE: number; DOWN: number; UP: number; WHEEL: number }
export const BUTTONS: number
export const KEY_CODES: Record<string, [number, number]>
export interface ScreenTile {
  x: number
  y: number
  w: number
  h: number
  png: Uint8Array<ArrayBuffer>
}
export type ScreenPayload =
  | { op: 1; width: number; height: number }
  | { op: 2; tiles: ScreenTile[] }
  | { op: 3; seq: number; x: number; y: number }
export function encodePointer(kind: number, x: number, y: number, button?: number, dx?: number, dy?: number): Uint8Array<ArrayBuffer>
export function decodePointer(b: Uint8Array): { kind: number; x: number; y: number; button: number; dx: number; dy: number } | null
export function encodeKey(code: string, down: boolean): Uint8Array<ArrayBuffer>
export function decodeKey(b: Uint8Array): { code: string; down: boolean } | null
export function encodeAck(seq: number): Uint8Array<ArrayBuffer>
export function decodeAck(b: Uint8Array): number | null
export function encodeScreen(op: number, fields: { width?: number; height?: number; seq?: number; x?: number; y?: number; tiles?: ScreenTile[] }): Uint8Array<ArrayBuffer>
export function decodeScreen(b: Uint8Array<ArrayBuffer>): ScreenPayload | null
