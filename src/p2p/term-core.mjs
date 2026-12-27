// Terminal access (ARCHITECTURE section 5.8): what the agent (scripts/urletc.mjs), its
// command-line client and the browser ends (src/term/view.ts, src/tools/shells.ts) must agree
// on. Plain JavaScript on WebCrypto, so Node 22+ and the browser run the same code: codes and
// links, the shell room derivation, the handshake transcripts and the sealed frame format.
//
// An agent sits in the shell room of one join code, the code of a room in the app: every
// device that holds the code derives the same Trystero room, SDP password and channel
// pre-shared key, so holding the code is the whole authorization, and each end proves it to
// the other by opening the other's sealed frames. Several agents share a room; each says its
// name and OS in a hello signed by its own key, and a device talks to one agent key: the one a
// link names, or the one it first met under that name in that room.

export const TERM_VERSION = 3
export const TERM_KIND = 'shell'
/** The kind of a code's other room, where a computer answers the AI chat (deriveShellRoom's
 *  `answers`): apart from the shell room, whose connections each take one request. */
export const ANSWERS_KIND = 'answers'
// The rendezvous relays of src/p2p/session.ts (NOSTR_RELAYS); scripts/term-check.mjs asserts
// the two lists agree, since the agent cannot import session.ts.
export const TERM_RELAYS = ['wss://relay.snort.social', 'wss://bucket.coracle.social', 'wss://purplerelay.com']
export const STUN_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }]

/** Frame types. OUT, ERR, STATE and EXIT come from the agent; IN, RESIZE, EXEC and INPUT from the
 *  device, PCM from the agent; BYE, CONTROL and SOUND from either. ASK, from either, is the answers room's only one between
 *  STATE and BYE. */
export const F = { OUT: 1, IN: 2, RESIZE: 3, STATE: 4, BYE: 5, EXEC: 6, ERR: 7, EXIT: 8, WAIT: 9, ASK: 10, CONTROL: 11, INPUT: 12, SOUND: 13, PCM: 14 }
export const MAX_IN = 4096 // bytes of keyboard input per frame
// Plaintext is padded to one of these sizes, so frame length shows a size class and never a
// keystroke count or a password's length.
const BUCKETS = [64, 1024, 16384]
// Sound is 50 frames a second, silent or not: a size of its own, at a quarter of the traffic.
const PCM_BUCKET = 4096
const HEADER = 5 // type u8, payload length u32
export const MAX_PAYLOAD = BUCKETS[BUCKETS.length - 1] - HEADER

const enc = new TextEncoder()
const SALT = enc.encode('urletc/term/v3')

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

// ---------- codes, names and links ----------

// The join-code alphabet of src/p2p/discovery.ts: no 0/o, 1/i/l, so a value read aloud or
// off a screen is typed back right. Rooms the app makes have 8 of these; a code typed by hand
// can be any letters and digits, as in the app, and older rooms have 6. A shell room takes any
// of them, but a code shorter than STRONG_CODE can be guessed (31^6 codes behind the room KDF are
// a few GPU-hours, see src/p2p/discovery.ts), so in such a room the agent asks before each
// device connects unless a password guards it too (weakCode) or that was turned off in that room.
export const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'
export const CODE_MIN = 1
export const CODE_MAX = 32
export const STRONG_CODE = 8
export const weakCode = (code) => !!code && code.length < STRONG_CODE
export const OSES = ['linux', 'windows']
const KDF_ITERATIONS = 200_000
export const PASSWORD_LENGTH = 12

function randomChars(n) {
  let out = ''
  while (out.length < n) for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) if (b < 248 && out.length < n) out += ALPHABET[b % ALPHABET.length]
  return out
}

/** A computer's optional password: always generated (12 characters, about 2^59.5), since
 *  whoever holds the code can test guesses at it offline against the agent's first sealed
 *  frame. */
export const newPassword = () => randomChars(PASSWORD_LENGTH)

/** The password as typed: case, spaces and dashes do not matter. */
export function normPassword(raw) {
  const s = String(raw ?? '')
    .toLowerCase()
    .replace(/[\s-]+/g, '')
  return s.length === PASSWORD_LENGTH && [...s].every((c) => ALPHABET.includes(c)) ? s : null
}
export const showPassword = (p) => (p.match(/.{1,4}/g) ?? []).join('-')

/** A join code as the app normalizes one (normalizeJoinCode): lowercase letters and digits,
 *  anything else dropped; null when shorter than CODE_MIN or longer than CODE_MAX. */
export function normCode(raw) {
  const s = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
  return s.length >= CODE_MIN && s.length <= CODE_MAX ? s : null
}

// A computer's name: lowercase letters, digits and single dashes, so it sits in a URL path
// and in a "|"-joined transcript without escaping. Spaces, dots and underscores become
// dashes, and anything else is dropped, so a computer name like "Ana's PC.local" still makes one.
export function normName(raw) {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s._]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return s.length >= 1 && s.length <= 32 ? s : null
}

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

/** #/shell/<code> lists the room's computers; #/shell/<code>/<agent> opens one, by its agent
 *  id (16 hex) or its name. */
export const shellLink = (origin, code, agent = '') => `${origin.replace(/\/+$/, '')}/#/shell/${code}${agent ? `/${agent}` : ''}`

const AGENT_ID = /^[0-9a-f]{16}$/

/** {code, id, name} from a full URL or a fragment, or null; id and name are '' when the link
 *  names no computer, and only one of them is set otherwise. */
export function parseShellLink(input) {
  const m = /(?:^|#|\/)shell\/([A-Za-z0-9]{1,32})(?:\/([A-Za-z0-9-]{1,32}))?\/?(?:[?#]|$)/.exec(String(input ?? '').trim())
  if (!m) return null
  const code = normCode(m[1])
  if (!code) return null
  const agent = (m[2] ?? '').toLowerCase()
  if (!agent) return { code, id: '', name: '' }
  if (AGENT_ID.test(agent)) return { code, id: agent, name: '' }
  const name = normName(agent)
  return name ? { code, id: '', name } : null
}

/** A link made by urletc before shell rooms, #/shell/<room>/<name>/<password>[/<agent id>]:
 *  it reaches nothing now, and the view says so rather than "not a link". */
export const isOldShellLink = (input) => /(?:^|#|\/)shell\/[A-Za-z0-9-]{4,32}\/[A-Za-z0-9-]{1,32}\/[A-Za-z0-9-]{12,14}(?:\/[0-9a-fA-F]{16})?\/?$/.test(String(input ?? '').trim())

/** The code a person gives for a room: a #/join/<code> or #/shell/<code>… link, or the code
 *  itself; null for anything else, a persistent room's #/r/ link included. */
export function parseRoomInput(input) {
  const s = String(input ?? '').trim()
  const shell = parseShellLink(s)
  if (shell) return shell.code
  const join = /(?:^|#|\/)join\/([A-Za-z0-9-]{1,40})\/?(?:[?#]|$)/.exec(s)
  if (join) return normCode(join[1])
  return /^[A-Za-z0-9 -]{1,40}$/.test(s) ? normCode(s) : null
}

/** The Trystero room, its SDP password and the channel pre-shared key of a code's shell room.
 *  The relays publish a hash of the room id, so anyone watching them can test guesses at the
 *  code offline; PBKDF2 makes each guess cost 200k HMACs, as the app's code rooms do, under
 *  its own salt, so a table built for the app's rooms does not open shell rooms. `answers` is
 *  the same for the code's answers room, under labels of its own. */
export async function deriveShellRoom(code) {
  const base = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveBits'])
  const seed = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: SALT, iterations: KDF_ITERATIONS }, base, 256))
  const room = async (prefix, label) => ({
    roomId: `${prefix}-${toB64u(await hkdf(seed, SALT, `${label}room`, 16))}`,
    password: toB64u(await hkdf(seed, SALT, `${label}sdp`, 16)),
    psk: await hkdf(seed, SALT, `${label}psk`, 32),
  })
  return { ...(await room('shell3', '')), answers: await room('answers3', 'answers ') }
}

/** The first 8 hex of SHA-256 of a device's key: what the agent and its notifications call
 *  that device, and what the device itself shows, so the two can be compared. */
export const deviceCode = async (pubRaw) => toHex(await sha256(pubRaw)).slice(0, 8)

/** 16 hex of SHA-256 of the agent's key: the last part of a link, which then admits only
 *  that agent. */
export const agentId = async (pubRaw) => toHex(await sha256(pubRaw)).slice(0, 16)

/** Where a device pins the agent id it first met under a name in a shell room: a hash of the
 *  derived room id and the name, so a stored pin costs a guess at the code the same PBKDF2 as
 *  the relays' view does. */
export const pinKey = async (derived, name) => toHex(await sha256(enc.encode(`urletc/term/v3|pin|${derived.roomId}|${name}`)))

/** The channel pre-shared key of a computer that requires a password, used in place of
 *  derived.psk at both ends: a holder of the code without the password cannot open the
 *  agent's first sealed frame, and each offline guess at the password costs another 200k
 *  HMACs. The salt names the room and the agent, so one guess tests one computer. */
export async function passwordPsk(derived, agentIdHex, password) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits'])
  const salt = enc.encode(`urletc/term/v3|pw|${derived.roomId}|${agentIdHex}`)
  const stretched = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: KDF_ITERATIONS }, base, 256))
  return hkdf(concat(derived.psk, stretched), SALT, 'psk-pw', 32)
}

// ---------- handshake ----------
//
// The agent speaks first on every connection: hello = {v, kind, ak, eph, sig, name, os, pw,
// ask} with sig by the agent's key over helloTranscript, which covers its name, its OS and
// whether it requires a password (pw) and asks before each connection (ask), so a device can
// list the room's computers from their hellos without opening a channel to any of them. The device answers once the signature holds: join =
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

export const helloTranscript = (kind, roomId, eph, signerFp, otherFp, name, os, pw, ask) =>
  concat(enc.encode(`urletc/term/v3|hello|${kind}|${roomId}|`), eph, enc.encode(`|dtls|${signerFp}|${otherFp}|name|${name}|os|${os}|pw|${pw ? 1 : 0}|ask|${ask ? 1 : 0}`))

export const joinTranscript = (kind, roomId, eph, agentEph, signerFp, otherFp) =>
  concat(enc.encode(`urletc/term/v3|join|${kind}|${roomId}|`), eph, agentEph, enc.encode(`|dtls|${signerFp}|${otherFp}`))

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

/** An agent's signed hello on one connection: `message` to send, and the ephemeral pair and the
 *  transcript that acceptJoin needs. `fps` are the connection's DTLS fingerprints, the agent's
 *  first; `keys` is {id, pub, privateKey}. */
export async function makeHello({ kind, roomId, keys, fps, name, os, pw, ask }) {
  const eph = await newEphemeral()
  const ephRaw = await rawPublic(eph)
  const hello = helloTranscript(kind, roomId, ephRaw, fps[0], fps[1], name, os, pw, ask)
  const sig = await signWith(keys.privateKey, hello)
  const message = { t: 'hello', v: TERM_VERSION, kind, ak: toB64u(keys.pub), eph: toB64u(ephRaw), sig: toB64u(sig), name, os, pw: pw ? 1 : 0, ask: ask ? 1 : 0 }
  return { eph, ephRaw, hello, message }
}

const b64 = (s, n) => {
  try {
    const b = fromB64u(String(s ?? ''))
    return b.length === n ? b : null
  } catch {
    return null
  }
}

/** The channel of a device's join to `made` (makeHello's result), with the device's key as hex,
 *  or {error}. */
export async function acceptJoin({ kind, roomId, fps, psk, made, data }) {
  const eph = b64(data?.eph, 32)
  const dev = b64(data?.dev, 32)
  const sig = b64(data?.sig, 64)
  if (data?.t !== 'join' || data?.v !== TERM_VERSION || !eph || !dev || !sig) return { error: 'bad handshake' }
  const join = joinTranscript(kind, roomId, eph, made.ephRaw, fps[1], fps[0])
  if (!(await verifyWith(dev, sig, join))) return { error: 'bad signature' }
  const channel = await openTermChannel({ ephPair: made.eph, theirEph: eph, psk, hello: made.hello, join, agent: true })
  return { channel, dev: toHex(dev), code: await deviceCode(dev) }
}

/** A device's join to a verified hello `h` ({eph, transcript, fps}, this side's fingerprint
 *  first), and the channel it opens. `dev` is {pub, privateKey}. */
export async function makeJoin({ kind, roomId, psk, h, dev }) {
  const pair = await newEphemeral()
  const eph = await rawPublic(pair)
  const join = joinTranscript(kind, roomId, eph, h.eph, h.fps[0], h.fps[1])
  const sig = await signWith(dev.privateKey, join)
  const channel = await openTermChannel({ ephPair: pair, theirEph: h.eph, psk, hello: h.transcript, join, agent: false })
  return { channel, message: { t: 'join', v: TERM_VERSION, eph: toB64u(eph), dev: toB64u(dev.pub), sig: toB64u(sig) } }
}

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
    const okm = await hkdf(ikm, psk, `urletc/term/v3|keys|${toHex(transcriptHash)}`, 64)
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
    const size = type === F.PCM && payload.length + HEADER <= PCM_BUCKET ? PCM_BUCKET : BUCKETS.find((b) => b >= payload.length + HEADER)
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
      if (b.length < 8 + 16 + BUCKETS[0] || ![...BUCKETS, PCM_BUCKET].includes(b.length - 8 - 16)) throw new Error('bad frame size')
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
/** Text in pieces that each fit an ASK frame, with 300 bytes left for the rest of its message;
 *  at least one, so an empty text is said too. */
export function* askParts(text) {
  let i = 0
  do {
    let n = 16_000
    while (encodeJson(text.slice(i, i + n)).length > MAX_PAYLOAD - 300) n >>= 1
    yield text.slice(i, i + n)
    i += n
  } while (i < text.length)
}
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

// ---------- control of a shared screen ----------
//
// CONTROL carries JSON. From the device: {op: 'start', name, screen, w, h} is its request, with the
// monitor it watches (the number its browser gave it, -1 when unknown) and the size of the picture;
// {op: 'screen', i} takes another monitor; {op: 'stop'} ends it. From the agent: {on, screens,
// screen} once it takes input, {screens, screen} when the monitors changed, and {status}, why input
// does nothing now ('' when it does; Blocked in scripts/term-win.cs has the others).
//
// INPUT carries records of 6 bytes, which scripts/term-win.cs reads as they are: a kind, a byte and
// two 16-bit numbers, big-endian. An empty one says the device is still there while something is
// held down.

/** Kinds of input: POINTER (MouseEvent.buttons; x, y in 1/65536 of the monitor), WHEEL (0; right,
 *  down in 1/120 of a notch), KEY (1 down, 0 up; set 1 scan code with 0xE000 for the E0 prefix, 0)
 *  and TEXT (0; one UTF-16 unit, 0). */
export const INPUT = { POINTER: 1, WHEEL: 2, KEY: 3, TEXT: 4 }
const INPUT_BYTES = 6
export const MAX_INPUTS = 40 // records in one frame

/** @param {Array<[kind: number, byte: number, a: number, b: number]>} records */
export function encodeInput(records) {
  const b = new Uint8Array(records.length * INPUT_BYTES)
  const v = new DataView(b.buffer)
  records.forEach(([kind, byte, x, y], i) => {
    b.set([kind, byte], i * INPUT_BYTES)
    v.setUint16(i * INPUT_BYTES + 2, x & 0xffff)
    v.setUint16(i * INPUT_BYTES + 4, y & 0xffff)
  })
  return b
}
export function validInput(b) {
  if (b.length % INPUT_BYTES || b.length > MAX_INPUTS * INPUT_BYTES) return false
  for (let i = 0; i < b.length; i += INPUT_BYTES) if (b[i] < INPUT.POINTER || b[i] > INPUT.TEXT) return false
  return true
}

/** Which of `screens` ({i, w, h}) a shared picture of w by h shows: the one its browser numbered
 *  `index`, else the only one, else the only one of that shape. -1 leaves it to the person. */
export function pickScreen(screens, index, w, h) {
  if (screens.some((s) => s.i === index)) return index
  const alike = screens.length === 1 ? screens : screens.filter((s) => w > 0 && h > 0 && Math.abs((s.w * h) / (s.h * w) - 1) < 0.01)
  return alike.length === 1 ? alike[0].i : -1
}
