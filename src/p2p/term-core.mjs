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

/** Frame types. OUT and STATE come from the agent; IN and RESIZE only from a controller. */
export const F = { OUT: 1, IN: 2, RESIZE: 3, STATE: 4, BYE: 5 }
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
