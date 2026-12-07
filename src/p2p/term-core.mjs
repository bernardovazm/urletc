// Terminal share (ARCHITECTURE section 5.8): what the host agent (scripts/urletc-term.mjs)
// and the browser view (src/term/view.ts) must agree on. Plain JavaScript on WebCrypto, so
// Node 22+ and the browser run the same code: links, room derivation, the handshake
// transcripts and the sealed frame format.
//
// A link is #/watch/<K‖A> or #/control/<K‖A>, 32 bytes as 43 base64url characters. K is a
// fresh 16-byte secret per link and A = SHA-256(agent Ed25519 public key)[0..16]. Both go
// into every derivation, so a forwarded link with A swapped names another room, and the
// browser accepts as the host only a peer whose handshake key hashes to A: a viewer cannot
// pose as the agent and collect a controller's keystrokes. The two kinds are separate
// Trystero rooms, so a watch-link holder never sees a controller's SDP or addresses.

export const TERM_VERSION = 1
export const TERM_KINDS = /** @type {const} */ (['watch', 'control'])
// The rendezvous relays of src/p2p/session.ts (NOSTR_RELAYS); scripts/term-check.mjs asserts
// the two lists agree, since the agent cannot import session.ts.
export const TERM_RELAYS = ['wss://relay.snort.social', 'wss://bucket.coracle.social', 'wss://relay.primal.net']
export const STUN_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }]

/** Frame types. OUT, STATE and SCREEN come from the agent; IN, RESIZE, POINTER and KEY only
 *  from a controller; ACK from any device watching a screen. */
export const F = { OUT: 1, IN: 2, RESIZE: 3, STATE: 4, BYE: 5, SCREEN: 6, POINTER: 7, KEY: 8, ACK: 9 }
export const MAX_IN = 4096 // bytes of keyboard input per frame
// Plaintext is padded to one of these sizes, so frame length shows a size class and never a
// keystroke count or a password's length.
const BUCKETS = [64, 1024, 16384]
const HEADER = 5 // type u8, payload length u32
export const MAX_PAYLOAD = BUCKETS[BUCKETS.length - 1] - HEADER

const enc = new TextEncoder()
const SALT = enc.encode('urletc/term/v1')

export const toB64u = (b) =>
  btoa(String.fromCharCode(...b))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
export function fromB64u(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}
export const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
export function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}
const sha256 = async (b) => new Uint8Array(await crypto.subtle.digest('SHA-256', b))

async function hkdf(ikm, salt, info, n) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits'])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info) }, key, n * 8))
}

// ---------- links ----------

export const newTermSecret = () => crypto.getRandomValues(new Uint8Array(16))

/** A = SHA-256(raw Ed25519 public key)[0..16]. */
export const agentId = async (pubRaw) => (await sha256(pubRaw)).slice(0, 16)

export function termLink(origin, kind, K, A) {
  return `${origin.replace(/\/+$/, '')}/#/${kind}/${toB64u(concat(K, A))}`
}

/** {kind, K, A} from a full URL or a fragment, or null. Only canonical encodings count. */
export function parseTermLink(input) {
  const m = /(?:^|#|\/)(watch|control)\/([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/.exec(String(input ?? ''))
  if (!m) return null
  try {
    const b = fromB64u(m[2])
    if (b.length !== 32 || toB64u(b) !== m[2]) return null
    return { kind: m[1], K: b.slice(0, 16), A: b.slice(16) }
  } catch {
    return null
  }
}

/** The Trystero room, its SDP password and the channel pre-shared key for one link. */
export async function deriveTermRoom(kind, K, A) {
  if (!TERM_KINDS.includes(kind)) throw new Error(`unknown terminal link kind ${kind}`)
  const ikm = concat(K, A)
  return {
    roomId: `term-${toB64u(await hkdf(ikm, SALT, `${kind}|room`, 16))}`,
    password: toB64u(await hkdf(ikm, SALT, `${kind}|sdp`, 16)),
    psk: await hkdf(ikm, SALT, `${kind}|psk`, 32),
  }
}

/** Four groups of four hex digits of A, printed by the agent and shown by the browser so
 *  the two ends can see they hold the same session. */
export const sessionCode = (A) => (toHex(A).slice(0, 16).match(/.{4}/g) ?? []).join('-')

// ---------- handshake ----------
//
// The agent speaks first on every connection: hello = {v, kind, ak, eph, sig} with sig by the
// agent key over helloTranscript. The browser answers only once ak hashes to A and the
// signature holds: join = {v, eph, dev, sig} with sig by its per-tab device key over
// joinTranscript. Both cover the DTLS certificate fingerprints of the connection they are
// sent on, signer's first, so a handshake replayed onto another connection names
// certificates that connection does not carry.

/** The DTLS certificate fingerprints of a connection, this side's first, or null. */
export function dtlsFingerprints(pc) {
  const fp = (d) => [...new Set([...(d?.sdp ?? '').matchAll(/^a=fingerprint:(\S+) ([0-9A-Fa-f:]+)/gm)].map((m) => `${m[1].toLowerCase()} ${m[2].toUpperCase()}`))].sort().join(',')
  const mine = fp(pc?.currentLocalDescription)
  const theirs = fp(pc?.currentRemoteDescription)
  return mine && theirs ? [mine, theirs] : null
}

export const helloTranscript = (kind, roomId, eph, signerFp, otherFp) =>
  concat(enc.encode(`urletc/term/v1|hello|${kind}|${roomId}|`), eph, enc.encode(`|dtls|${signerFp}|${otherFp}`))

export const joinTranscript = (kind, roomId, eph, agentEph, signerFp, otherFp) =>
  concat(enc.encode(`urletc/term/v1|join|${kind}|${roomId}|`), eph, agentEph, enc.encode(`|dtls|${signerFp}|${otherFp}`))

export async function signWith(privateKey, data) {
  return new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, data))
}

export async function verifyWith(pubRaw, sig, data) {
  try {
    const key = await crypto.subtle.importKey('raw', pubRaw, 'Ed25519', false, ['verify'])
    return await crypto.subtle.verify('Ed25519', key, sig, data)
  } catch {
    return false
  }
}

export const newEphemeral = () => crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])
export const rawPublic = async (pair) => new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))

// ---------- channel ----------
//
// One AES-256-GCM key per direction from X25519(eph_agent, eph_peer), salted with the link's
// pre-shared key and bound to both handshake transcripts. Keys live as long as the
// connection, and the ephemeral private keys are never exported, so a session cannot be
// read later. Frames are counted from 0 in each direction and must arrive in order: the
// data channel is ordered and each side sends one frame at a time, so a gap, a repeat or a
// reorder means tampering and closes the channel. seal and open each run one at a time, in
// call order, since WebCrypto resolves concurrent calls in any order.

export class TermChannel {
  /** @param {CryptoKey} sendKey @param {CryptoKey} recvKey @param {number} sendDir @param {number} recvDir */
  constructor(sendKey, recvKey, sendDir, recvDir) {
    this.sendKey = sendKey
    this.recvKey = recvKey
    this.sendDir = sendDir
    this.recvDir = recvDir
    this.sendCtr = 0n
    this.recvCtr = 0n
    this.broken = false
    this.sendQ = Promise.resolve()
    this.recvQ = Promise.resolve()
  }

  /** Both directions. `agent` picks which key this side sends with. */
  static async create(shared, psk, transcriptHash, agent) {
    const ikm = new Uint8Array(shared)
    const okm = await hkdf(ikm, psk, `urletc/term/v1|keys|${toHex(transcriptHash)}`, 64)
    const key = (b) => crypto.subtle.importKey('raw', b, 'AES-GCM', false, ['encrypt', 'decrypt'])
    const toPeer = await key(okm.slice(0, 32))
    const toAgent = await key(okm.slice(32, 64))
    return agent ? new TermChannel(toPeer, toAgent, 0x61, 0x70) : new TermChannel(toAgent, toPeer, 0x70, 0x61)
  }

  static iv(dir, ctr) {
    const iv = new Uint8Array(12)
    iv[0] = dir
    new DataView(iv.buffer).setBigUint64(4, ctr)
    return iv
  }

  /** One sealed frame: counter u64 ‖ AES-GCM(type ‖ length ‖ payload ‖ padding). */
  seal(type, payload = new Uint8Array(0)) {
    const r = this.sendQ.then(() => this.#seal(type, payload))
    this.sendQ = r.catch(() => {})
    return r
  }

  /** {type, payload}, or throws and stays closed: the caller drops the peer. */
  open(frame) {
    const r = this.recvQ.then(() => this.#open(frame))
    this.recvQ = r.catch(() => {})
    return r
  }

  async #seal(type, payload) {
    if (this.broken) throw new Error('channel closed')
    if (payload.length > MAX_PAYLOAD) throw new Error('frame too large')
    const size = BUCKETS.find((b) => b >= payload.length + HEADER)
    const pt = new Uint8Array(size)
    pt[0] = type
    new DataView(pt.buffer).setUint32(1, payload.length)
    pt.set(payload, HEADER)
    const ctr = this.sendCtr++
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: TermChannel.iv(this.sendDir, ctr) }, this.sendKey, pt))
    const out = new Uint8Array(8 + ct.length)
    new DataView(out.buffer).setBigUint64(0, ctr)
    out.set(ct, 8)
    return out
  }

  async #open(frame) {
    if (this.broken) throw new Error('channel closed')
    try {
      const b = frame instanceof Uint8Array ? frame : new Uint8Array(frame)
      if (b.length < 8 + 16 + BUCKETS[0] || !BUCKETS.includes(b.length - 8 - 16)) throw new Error('bad frame size')
      const ctr = new DataView(b.buffer, b.byteOffset, 8).getBigUint64(0)
      if (ctr !== this.recvCtr) throw new Error('frame out of order')
      const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: TermChannel.iv(this.recvDir, ctr) }, this.recvKey, b.subarray(8)))
      this.recvCtr++
      const n = new DataView(pt.buffer).getUint32(1)
      if (n > pt.length - HEADER) throw new Error('bad length')
      return { type: pt[0], payload: pt.slice(HEADER, HEADER + n) }
    } catch (e) {
      this.broken = true
      throw e
    }
  }
}

/** Channel keys for one connection, once both handshakes are verified. */
export async function openTermChannel({ ephPair, theirEph, psk, hello, join, agent }) {
  const pub = await crypto.subtle.importKey('raw', theirEph, { name: 'X25519' }, false, [])
  const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: pub }, ephPair.privateKey, 256)
  return TermChannel.create(shared, psk, await sha256(concat(hello, join)), agent)
}

export const encodeJson = (v) => enc.encode(JSON.stringify(v))
export const decodeJson = (b) => JSON.parse(new TextDecoder().decode(b))
export const encodeSize = (cols, rows) => {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setUint16(0, cols)
  new DataView(b.buffer).setUint16(2, rows)
  return b
}
/** {cols, rows} clamped to 1..500, or null. */
export function decodeSize(b) {
  if (b.length !== 4) return null
  const v = new DataView(b.buffer, b.byteOffset, 4)
  const clamp = (n) => Math.min(500, Math.max(1, n))
  return { cols: clamp(v.getUint16(0)), rows: clamp(v.getUint16(2)) }
}

// ---------- screen ----------
//
// A screen session (`screen` instead of `share`) sends the desktop as 64-pixel PNG tiles: the
// agent sends the tiles that changed since what each device last acknowledged, and a device
// acknowledges each update once drawn, so a slow connection gets fewer, larger updates instead
// of a growing queue. A SCREEN payload starts with one of these:
//   SIZE  w u16, h u16: the desktop size; every tile follows
//   TILES n u8, then n × (x u16, y u16, w u8, h u8, length u16, PNG)
//   END   seq u32, pointer x u16, pointer y u16: draw, then ACK seq u32
// A controller sends POINTER (kind u8, x u16, y u16, button u8, dx i16, dy i16) and KEY
// (down u8, then the KeyboardEvent.code in ASCII). Codes name physical keys, so the host's
// keyboard layout applies, as it does for a keyboard plugged into it.
export const TILE = 64
export const SCREEN_OP = { SIZE: 1, TILES: 2, END: 3 }
export const POINTER_KIND = { MOVE: 1, DOWN: 2, UP: 3, WHEEL: 4 }
/** Buttons as MouseEvent.button numbers them: main, middle, secondary, back, forward. */
export const BUTTONS = 5

/** KeyboardEvent.code → [Linux input code, PC set-1 scan code with 0xe000 for the E0 prefix].
 *  An X server on evdev numbers its keycodes as the Linux code + 8; Windows takes the scan code. */
export const KEY_CODES = {
  Escape: [1, 0x01],
  Digit1: [2, 0x02],
  Digit2: [3, 0x03],
  Digit3: [4, 0x04],
  Digit4: [5, 0x05],
  Digit5: [6, 0x06],
  Digit6: [7, 0x07],
  Digit7: [8, 0x08],
  Digit8: [9, 0x09],
  Digit9: [10, 0x0a],
  Digit0: [11, 0x0b],
  Minus: [12, 0x0c],
  Equal: [13, 0x0d],
  Backspace: [14, 0x0e],
  Tab: [15, 0x0f],
  KeyQ: [16, 0x10],
  KeyW: [17, 0x11],
  KeyE: [18, 0x12],
  KeyR: [19, 0x13],
  KeyT: [20, 0x14],
  KeyY: [21, 0x15],
  KeyU: [22, 0x16],
  KeyI: [23, 0x17],
  KeyO: [24, 0x18],
  KeyP: [25, 0x19],
  BracketLeft: [26, 0x1a],
  BracketRight: [27, 0x1b],
  Enter: [28, 0x1c],
  ControlLeft: [29, 0x1d],
  KeyA: [30, 0x1e],
  KeyS: [31, 0x1f],
  KeyD: [32, 0x20],
  KeyF: [33, 0x21],
  KeyG: [34, 0x22],
  KeyH: [35, 0x23],
  KeyJ: [36, 0x24],
  KeyK: [37, 0x25],
  KeyL: [38, 0x26],
  Semicolon: [39, 0x27],
  Quote: [40, 0x28],
  Backquote: [41, 0x29],
  ShiftLeft: [42, 0x2a],
  Backslash: [43, 0x2b],
  KeyZ: [44, 0x2c],
  KeyX: [45, 0x2d],
  KeyC: [46, 0x2e],
  KeyV: [47, 0x2f],
  KeyB: [48, 0x30],
  KeyN: [49, 0x31],
  KeyM: [50, 0x32],
  Comma: [51, 0x33],
  Period: [52, 0x34],
  Slash: [53, 0x35],
  ShiftRight: [54, 0x36],
  NumpadMultiply: [55, 0x37],
  AltLeft: [56, 0x38],
  Space: [57, 0x39],
  CapsLock: [58, 0x3a],
  F1: [59, 0x3b],
  F2: [60, 0x3c],
  F3: [61, 0x3d],
  F4: [62, 0x3e],
  F5: [63, 0x3f],
  F6: [64, 0x40],
  F7: [65, 0x41],
  F8: [66, 0x42],
  F9: [67, 0x43],
  F10: [68, 0x44],
  NumLock: [69, 0x45],
  ScrollLock: [70, 0x46],
  Numpad7: [71, 0x47],
  Numpad8: [72, 0x48],
  Numpad9: [73, 0x49],
  NumpadSubtract: [74, 0x4a],
  Numpad4: [75, 0x4b],
  Numpad5: [76, 0x4c],
  Numpad6: [77, 0x4d],
  NumpadAdd: [78, 0x4e],
  Numpad1: [79, 0x4f],
  Numpad2: [80, 0x50],
  Numpad3: [81, 0x51],
  Numpad0: [82, 0x52],
  NumpadDecimal: [83, 0x53],
  IntlBackslash: [86, 0x56],
  F11: [87, 0x57],
  F12: [88, 0x58],
  IntlRo: [89, 0x73],
  NumpadEnter: [96, 0xe01c],
  ControlRight: [97, 0xe01d],
  NumpadDivide: [98, 0xe035],
  PrintScreen: [99, 0xe037],
  AltRight: [100, 0xe038],
  Home: [102, 0xe047],
  ArrowUp: [103, 0xe048],
  PageUp: [104, 0xe049],
  ArrowLeft: [105, 0xe04b],
  ArrowRight: [106, 0xe04d],
  End: [107, 0xe04f],
  ArrowDown: [108, 0xe050],
  PageDown: [109, 0xe051],
  Insert: [110, 0xe052],
  Delete: [111, 0xe053],
  AudioVolumeMute: [113, 0xe020],
  AudioVolumeDown: [114, 0xe02e],
  AudioVolumeUp: [115, 0xe030],
  NumpadEqual: [117, 0x59],
  IntlYen: [124, 0x7d],
  MetaLeft: [125, 0xe05b],
  MetaRight: [126, 0xe05c],
  ContextMenu: [127, 0xe05d],
}

export function encodePointer(kind, x, y, button = 0, dx = 0, dy = 0) {
  const b = new Uint8Array(10)
  const v = new DataView(b.buffer)
  b[0] = kind
  v.setUint16(1, x)
  v.setUint16(3, y)
  b[5] = button
  v.setInt16(6, dx)
  v.setInt16(8, dy)
  return b
}
/** {kind, x, y, button, dx, dy}, or null for anything malformed. */
export function decodePointer(b) {
  if (b.length !== 10 || b[0] < 1 || b[0] > 4 || b[5] >= BUTTONS) return null
  const v = new DataView(b.buffer, b.byteOffset, 10)
  return { kind: b[0], x: v.getUint16(1), y: v.getUint16(3), button: b[5], dx: v.getInt16(6), dy: v.getInt16(8) }
}
export const encodeKey = (code, down) => concat(Uint8Array.of(down ? 1 : 0), enc.encode(code))
/** {code, down} for a known key, or null. */
export function decodeKey(b) {
  if (b.length < 2 || b.length > 33 || b[0] > 1) return null
  const code = new TextDecoder().decode(b.subarray(1))
  return Object.hasOwn(KEY_CODES, code) ? { code, down: b[0] === 1 } : null
}
export const encodeAck = (seq) => {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setUint32(0, seq)
  return b
}
export const decodeAck = (b) => (b.length === 4 ? new DataView(b.buffer, b.byteOffset, 4).getUint32(0) : null)

/** One SCREEN payload of the given op. */
export function encodeScreen(op, fields) {
  if (op === SCREEN_OP.SIZE) {
    const b = new Uint8Array(5)
    b[0] = op
    new DataView(b.buffer).setUint16(1, fields.width)
    new DataView(b.buffer).setUint16(3, fields.height)
    return b
  }
  if (op === SCREEN_OP.END) {
    const b = new Uint8Array(9)
    const v = new DataView(b.buffer)
    b[0] = op
    v.setUint32(1, fields.seq)
    v.setUint16(5, fields.x)
    v.setUint16(7, fields.y)
    return b
  }
  const parts = [Uint8Array.of(op, fields.tiles.length)]
  for (const t of fields.tiles) {
    const h = new Uint8Array(8)
    const v = new DataView(h.buffer)
    v.setUint16(0, t.x)
    v.setUint16(2, t.y)
    h[4] = t.w
    h[5] = t.h
    v.setUint16(6, t.png.length)
    parts.push(h, t.png)
  }
  return concat(...parts)
}
/** The fields of a SCREEN payload, or null for anything malformed. */
export function decodeScreen(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.length)
  if (b[0] === SCREEN_OP.SIZE && b.length === 5) return { op: b[0], width: v.getUint16(1), height: v.getUint16(3) }
  if (b[0] === SCREEN_OP.END && b.length === 9) return { op: b[0], seq: v.getUint32(1), x: v.getUint16(5), y: v.getUint16(7) }
  if (b[0] !== SCREEN_OP.TILES || b.length < 2) return null
  const tiles = []
  let o = 2
  for (let i = 0; i < b[1]; i++) {
    if (o + 8 > b.length) return null
    const n = v.getUint16(o + 6)
    const t = { x: v.getUint16(o), y: v.getUint16(o + 2), w: b[o + 4], h: b[o + 5], png: b.subarray(o + 8, o + 8 + n) }
    if (!t.w || !t.h || t.w > TILE || t.h > TILE || t.png.length !== n) return null
    tiles.push(t)
    o += 8 + n
  }
  return o === b.length ? { op: b[0], tiles } : null
}
