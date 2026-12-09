// Terminal access (ARCHITECTURE section 5.8): what the agent (scripts/urletc-term.mjs), its
// command-line client and the browser view (src/term/view.ts) must agree on. Plain
// JavaScript on WebCrypto, so Node 22+ and the browser run the same code: names, room
// derivation, the handshake transcripts and the sealed frame format.
//
// An agent is reached with three values: a room, a name and a password, or the link that
// holds them, #/shell/<room>/<name>/<password>. All three go through PBKDF2 into the Trystero
// room, its SDP password and the channel pre-shared key, so only a holder of all three finds
// the agent, and each end proves the password to the other by opening the other's sealed
// frames. The room and the name only tell agents apart; the password is the secret, always
// generated (12 characters, about 2^59.5), since relays publish a hash of the room id that
// anyone who knows the room and the name, a past holder included, can test guesses against
// offline. Every holder of the three can also pose as the agent to another holder, so a
// device accepts one agent key: the one the link names, or the first it met for these values.

export const TERM_VERSION = 2
export const TERM_KIND = 'shell'
// The rendezvous relays of src/p2p/session.ts (NOSTR_RELAYS); scripts/term-check.mjs asserts
// the two lists agree, since the agent cannot import session.ts.
export const TERM_RELAYS = ['wss://relay.snort.social', 'wss://bucket.coracle.social', 'wss://purplerelay.com']
export const STUN_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }]

/** Frame types. OUT, ERR, STATE and EXIT come from the agent; IN, RESIZE and EXEC from the
 *  device; BYE from either. */
export const F = { OUT: 1, IN: 2, RESIZE: 3, STATE: 4, BYE: 5, EXEC: 6, ERR: 7, EXIT: 8 }
export const MAX_IN = 4096 // bytes of keyboard input per frame
// Plaintext is padded to one of these sizes, so frame length shows a size class and never a
// keystroke count or a password's length.
const BUCKETS = [64, 1024, 16384]
const HEADER = 5 // type u8, payload length u32
export const MAX_PAYLOAD = BUCKETS[BUCKETS.length - 1] - HEADER

const enc = new TextEncoder()
const SALT = enc.encode('urletc/term/v2')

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

// ---------- room, name and password ----------

// The join-code alphabet of src/p2p/discovery.ts: no 0/o, 1/i/l, so a value read aloud or
// off a screen is typed back right.
export const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'
export const ROOM_LENGTH = 8
export const PASSWORD_LENGTH = 12
const KDF_ITERATIONS = 200_000

function randomChars(n) {
  let out = ''
  while (out.length < n) for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) if (b < 248 && out.length < n) out += ALPHABET[b % ALPHABET.length]
  return out
}
export const newRoom = () => randomChars(ROOM_LENGTH)
export const newPassword = () => randomChars(PASSWORD_LENGTH)

// Room and name: lowercase letters, digits and single dashes, so they sit in a URL path and
// in a "|"-joined KDF input without escaping. Spaces, dots and underscores become dashes, and
// anything else is dropped, so a computer name like "Ana's PC.local" still makes one.
function label(raw, min) {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s._]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return s.length >= min && s.length <= 32 ? s : null
}
export const normRoom = (raw) => label(raw, 4)
export const normName = (raw) => label(raw, 1)

/** A name for this computer from its host name, which may be a long FQDN or hold characters
 *  normName refuses when typed. */
export function defaultName(hostname) {
  const s = String(hostname ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 32)
    .replace(/^-+|-+$/g, '')
  return s || 'computer'
}

/** The password as typed: case, spaces and dashes do not matter. */
export function normPassword(raw) {
  const s = String(raw ?? '')
    .toLowerCase()
    .replace(/[\s-]+/g, '')
  return s.length === PASSWORD_LENGTH && [...s].every((c) => ALPHABET.includes(c)) ? s : null
}
export const showPassword = (p) => (p.match(/.{1,4}/g) ?? []).join('-')

export const shellLink = (origin, room, name, password, agent = '') => `${origin.replace(/\/+$/, '')}/#/shell/${room}/${name}/${password}${agent ? `/${agent}` : ''}`

/** {room, name, password, agent} from a full URL or a fragment, or null; agent is '' when the
 *  link names none. */
export function parseShellLink(input) {
  const m = /(?:^|#|\/)shell\/([A-Za-z0-9-]{4,32})\/([A-Za-z0-9-]{1,32})\/([A-Za-z0-9-]{12,14})(?:\/([0-9a-fA-F]{16}))?\/?(?![A-Za-z0-9/-])/.exec(String(input ?? ''))
  if (!m) return null
  const room = normRoom(m[1])
  const name = normName(m[2])
  const password = normPassword(m[3])
  return room && name && password ? { room, name, password, agent: (m[4] ?? '').toLowerCase() } : null
}

/** The Trystero room, its SDP password and the channel pre-shared key for one agent. PBKDF2
 *  makes each offline guess at a password cost 200k HMACs: with the room and the name known,
 *  the whole space is some 300,000 GPU-years. */
export async function deriveShellRoom(room, name, password) {
  const base = await crypto.subtle.importKey('raw', enc.encode(`${room}|${name}|${password}`), 'PBKDF2', false, ['deriveBits'])
  const seed = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: SALT, iterations: KDF_ITERATIONS }, base, 256))
  return {
    roomId: `shell-${toB64u(await hkdf(seed, SALT, 'room', 16))}`,
    password: toB64u(await hkdf(seed, SALT, 'sdp', 16)),
    psk: await hkdf(seed, SALT, 'psk', 32),
  }
}

/** The first 8 hex of SHA-256 of a device's key: what the agent and its notifications call
 *  that device, and what the device itself shows, so the two can be compared. */
export const deviceCode = async (pubRaw) => toHex(await sha256(pubRaw)).slice(0, 8)

/** 16 hex of SHA-256 of the agent's key: the 4th part of a link, which then admits only that
 *  agent. */
export const agentId = async (pubRaw) => toHex(await sha256(pubRaw)).slice(0, 16)

/** Where a device pins the first agent key it met for these values: a hash of the derived room
 *  id, so a stored pin costs a guess at the password the same PBKDF2 as the relays' view does. */
export const pinKey = async (derived) => toHex(await sha256(enc.encode(`urletc/term/v2|pin|${derived.roomId}`)))

// ---------- handshake ----------
//
// The agent speaks first on every connection: hello = {v, kind, ak, eph, sig} with sig by the
// agent's key over helloTranscript. The device answers once the signature holds: join =
// {v, eph, dev, sig} with sig by its device key over joinTranscript. Neither key is known in
// advance; what authenticates both ends is the pre-shared key, which salts the channel keys,
// so a device sends nothing but its join until a sealed frame from the agent has opened. Both cover the DTLS certificate fingerprints of the connection they are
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
  concat(enc.encode(`urletc/term/v2|hello|${kind}|${roomId}|`), eph, enc.encode(`|dtls|${signerFp}|${otherFp}`))

export const joinTranscript = (kind, roomId, eph, agentEph, signerFp, otherFp) =>
  concat(enc.encode(`urletc/term/v2|join|${kind}|${roomId}|`), eph, agentEph, enc.encode(`|dtls|${signerFp}|${otherFp}`))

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
// One AES-256-GCM key per direction from X25519(eph_agent, eph_peer), salted with the agent's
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
    const okm = await hkdf(ikm, psk, `urletc/term/v2|keys|${toHex(transcriptHash)}`, 64)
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
