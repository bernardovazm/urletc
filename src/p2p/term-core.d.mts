// Types for term-core.mjs, which stays plain JavaScript so the Node agent can import it.

export const TERM_VERSION: number
export const TERM_KIND: 'shell'
export const ANSWERS_KIND: 'answers'
/** The two rooms of a code. */
export type RoomKind = typeof TERM_KIND | typeof ANSWERS_KIND
export const TERM_RELAYS: string[]
export const STUN_SERVERS: RTCIceServer[]
export const F: { OUT: number; IN: number; RESIZE: number; STATE: number; BYE: number; EXEC: number; ERR: number; EXIT: number; WAIT: number; ASK: number; CONTROL: number; INPUT: number; SOUND: number; PCM: number }
export const MAX_IN: number
export const MAX_PAYLOAD: number

export function toB64u(b: Uint8Array): string
export function fromB64u(s: string): Uint8Array<ArrayBuffer>
export function toHex(b: Uint8Array): string
export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer>

export const ALPHABET: string
export const CODE_MIN: number
export const CODE_MAX: number
export const STRONG_CODE: number
export function weakCode(code: string | null | undefined): boolean
export const OSES: string[]
export const PASSWORD_LENGTH: number
export function newPassword(): string
export function normPassword(raw: unknown): string | null
export function showPassword(p: string): string
export function normCode(raw: unknown): string | null
export function normName(raw: unknown): string | null
export function defaultName(hostname: unknown): string

/** id and name are '' when the link names no computer; at most one is set. */
export interface ShellTarget {
  code: string
  id: string
  name: string
}
export function shellLink(origin: string, code: string, agent?: string): string
export function parseShellLink(input: unknown): ShellTarget | null
export function isOldShellLink(input: unknown): boolean
export function parseRoomInput(input: unknown): string | null
export interface DerivedRoom {
  roomId: string
  password: string
  psk: Uint8Array<ArrayBuffer>
}
export function deriveShellRoom(code: string): Promise<DerivedRoom & { answers: DerivedRoom }>
export function deviceCode(pubRaw: Uint8Array): Promise<string>
export function agentId(pubRaw: Uint8Array): Promise<string>
export function pinKey(derived: { roomId: string }, name: string): Promise<string>
export function passwordPsk(derived: { roomId: string; psk: Uint8Array }, agentIdHex: string, password: string): Promise<Uint8Array<ArrayBuffer>>

export function dtlsFingerprints(pc: RTCPeerConnection | undefined): [string, string] | null
export function helloTranscript(kind: string, roomId: string, eph: Uint8Array, signerFp: string, otherFp: string, name: string, os: string, pw: boolean | number, ask: boolean | number): Uint8Array<ArrayBuffer>
export function joinTranscript(kind: string, roomId: string, eph: Uint8Array, agentEph: Uint8Array, signerFp: string, otherFp: string): Uint8Array<ArrayBuffer>
export function signWith(privateKey: CryptoKey, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>>
export function verifyWith(pubRaw: Uint8Array<ArrayBuffer>, sig: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>): Promise<boolean>
export function newEphemeral(): Promise<CryptoKeyPair>
export function rawPublic(pair: CryptoKeyPair): Promise<Uint8Array<ArrayBuffer>>

/** A device's join to a verified hello, and the channel it opens. */
export function makeJoin(o: {
  kind: RoomKind
  roomId: string
  psk: Uint8Array
  h: { eph: Uint8Array<ArrayBuffer>; transcript: Uint8Array<ArrayBuffer>; fps: [string, string] }
  dev: { pub: Uint8Array; privateKey: CryptoKey }
}): Promise<{ channel: TermChannel; message: Record<string, string | number> }>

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
export function askParts(text: string): Generator<string>
export function decodeJson(b: Uint8Array): unknown
export function encodeSize(cols: number, rows: number): Uint8Array<ArrayBuffer>
export function decodeSize(b: Uint8Array): { cols: number; rows: number } | null

export const INPUT: { POINTER: 1; WHEEL: 2; KEY: 3; TEXT: 4 }
export const MAX_INPUTS: number
export type InputRecord = [kind: number, byte: number, a: number, b: number]
export function encodeInput(records: InputRecord[]): Uint8Array<ArrayBuffer>
export function validInput(b: Uint8Array): boolean
/** A monitor of a controlled computer, in its own pixels; `i` is the number browsers give it. */
export interface Monitor {
  i: number
  x: number
  y: number
  w: number
  h: number
  main: boolean
}
export function pickScreen(screens: Array<Pick<Monitor, 'i' | 'w' | 'h'>>, index: number, w: number, h: number): number
