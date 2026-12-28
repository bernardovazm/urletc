// What a usage report may hold and how it travels (ARCHITECTURE 10), shared by the page
// (report.ts), the function that passes it on (api/report.mjs) and the reader (scripts/reports.mjs).
//
// `clean` builds a report anew from a list of known fields, numbers within bounds and words of a
// fixed form, before one is sealed and again after one is opened: what is not named here cannot be
// sent by a mistake elsewhere, nor shown by the reader when somebody forges one.
//
// `seal` encrypts it to the public half of the reader's key, so the function and the relays that keep
// it see its size and time alone.

/** The public half, X25519, base64url; scripts/reports.mjs has the other in a file of its own. */
export const REPORTS_TO = 'pVVzSdaTtWvB1cPhINrdeY71VJP1yb6elUZ3pybzGTs'
export const REPORT_KIND = 7423
export const REPORT_TAG = 'urletc-report-1'
export const REPORT_RELAYS = ['wss://purplerelay.com', 'wss://relay.primal.net', 'wss://relay.nostr.net']
export const KEEP_S = 30 * 24 * 3600
const PAD = 256
const TEXT = /^[A-Za-z0-9_-]{300,3900}$/
/** Whether a text has the form of a sealed report: base64url of a key, a tag and whole blocks. Only
 *  the reader can tell more. */
export const isSealed = (text) => typeof text === 'string' && TEXT.test(text) && text.length % 4 !== 1 && (Math.floor((text.length * 3) / 4) - 48) % PAD === 0

// ---------- what it may hold ----------
const num = (max, digits = 0) => (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(0, Number(v.toFixed(digits)))) : undefined)
const one = (...words) => (v) => (words.includes(v) ? v : undefined)
const like = (re) => (v) => (typeof v === 'string' && re.test(v) ? v : undefined)
const yes = (v) => (v === true || v === 1 ? 1 : undefined)
/** All of them, or none. */
const tuple = (...fields) => (v) => {
  if (!Array.isArray(v) || v.length !== fields.length) return undefined
  const out = v.map((x, i) => fields[i](x))
  return out.includes(undefined) ? undefined : out
}
const list = (field, max) => (v) => (Array.isArray(v) && v.length ? v.slice(0, max).flatMap((x) => field(x) ?? []) : undefined)
const words = (field, max) => (v) => (Array.isArray(v) ? v.slice(0, max).map(field).filter((x) => x !== undefined) : undefined)
const obj = (shape) => (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const out = {}
  for (const [k, field] of Object.entries(shape)) {
    const x = field(v[k])
    if (x !== undefined) out[k] = x
  }
  return out
}
/** Counters under names of a fixed form. */
const counts = (name, max) => (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const out = Object.entries(v).flatMap(([k, n]) => (name.test(k) && num(1e6)(n) ? [[k, num(1e6)(n)]] : []))
  return out.length ? Object.fromEntries(out.slice(0, max)) : undefined
}

// The words of an encoder's name as the browser gives it, 'SimulcastEncoderAdapter (libvpx, libvpx)' or
// 'OpenH264': letters, with a few digits at their end. A room key has them all over.
const CODER = /^(?=.{1,64}$)[A-Za-z]+\d{0,4}(?:[ .,()-]+(?:[A-Za-z]+\d{0,4}|\d{1,4}))*\)?$/
const HEX8 = /^[0-9a-f]{8}$/
const HEX16 = /^[0-9a-f]{16}$/
const kind = one('screen', 'cam', 'mic')
const picture = tuple(num(16384), num(16384), num(240))
const link = { kbps: num(1e6), rtt: num(60_000), loss: num(100, 1), jitter: num(10_000), nack: num(1e6), pli: num(1e6), relay: yes }

/** The kinds of page a view is counted under, as countedPath in metrics-core.mjs gives them. */
export const VIEWS = ['/', '/room', '/read', '/live', '/pair']
/** That a page was opened, and nothing of who or what opened it. `first`: that day, in that browser. */
const view = obj({ v: one(1), n: like(HEX16), at: num(4e9), view: one(...VIEWS), first: yes })

/** The report rebuilt from known fields, or null. */
export function clean(r) {
  if (r && typeof r === 'object' && 'view' in r) {
    const out = view(r)
    return out.v === 1 && out.n && out.at && out.view ? out : null
  }
  const out = obj({
    v: one(1),
    n: like(HEX16), // of this report: the same one from three relays is one
    day: like(HEX16), // of this browser, new each day
    at: num(4e9), // seconds, on the minute
    secs: num(86_400),
    why: one('picture', 'use', 'error', 'left', 'died'),
    app: like(/^[0-9a-f]{7,12}(\+)?$|^dev$/),
    br: tuple(one('chrome', 'edge', 'opera', 'firefox', 'safari', 'other'), num(999)),
    sys: tuple(one('windows', 'android', 'linux', 'mac', 'ios', 'chromeos', 'other'), num(99)),
    lang: one('en', 'pt', 'es'),
    cores: num(256),
    ui: one('tab', 'installed'),
    // Tools of the app by their id, and what else is counted by a word of its own.
    use: counts(/^[a-z][a-z0-9-]{0,39}(\/[a-z0-9-]{1,23})?$/, 40),
    // By tier: devices that came up, through a relay, that were never reached, and that were lost.
    conn: obj(Object.fromEntries(['personal', 'nearby', 'code'].map((t) => [t, obj({ ok: num(9999), relay: num(9999), never: num(9999), lost: num(9999) })]))),
    err: list(obj({ name: like(/^[A-Z][A-Za-z]{1,39}$/), what: like(/^[a-z][a-z-]{1,31}$/), at: words(like(/^[\w.-]{1,40}\.js:\d{1,7}:\d{1,7}$/), 6), n: num(9999) }), 10),
    out: list(
      obj({
        ref: like(HEX8), // of the shared stream, the same at both ends
        to: num(99), // which viewer
        kind,
        mode: one('auto', 'detail', 'motion', 'max'),
        surf: one('monitor', 'window', 'browser'),
        secs: num(86_400),
        src: picture,
        got: picture,
        low: num(240), // the fewest frames a second of any reading
        asked: num(1e6), // kbit/s it may take at most
        carries: num(1e6), // kbit/s the connection is thought to carry
        codec: like(/^[A-Za-z0-9]{2,8}$/),
        enc: like(CODER),
        hw: yes,
        ms: num(1000, 1), // for each frame
        held: obj({ cpu: num(86_400), link: num(86_400), other: num(86_400) }), // seconds
        qp: num(255),
        steps: num(99), // times the size or the rate was changed
        ...link,
      }),
      8,
    ),
    in: list(
      obj({
        ref: like(HEX8),
        kind,
        secs: num(86_400),
        got: picture,
        low: num(240),
        codec: like(/^[A-Za-z0-9]{2,8}$/),
        dec: like(CODER),
        hw: yes,
        ms: num(1000, 1),
        dropped: num(1e7),
        froze: tuple(num(1e5), num(86_400, 1)), // times, and seconds in all
        buffer: num(60_000), // ms
        // The sound that came with it: kbit/s, thousandths made up for what was lost, ms of buffer.
        sound: tuple(num(1000), num(1000), num(60_000)),
        ...link,
      }),
      8,
    ),
  })(r)
  return out?.v === 1 && out.n && out.at ? out : null
}

// ---------- sealed ----------
const enc = new TextEncoder()
const VERSION = enc.encode('urletc/report/v1')

const toB64u = (b) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const fromB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
const through = async (b, stream) => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(stream)).arrayBuffer())
const publicKey = (raw) => crypto.subtle.importKey('raw', raw, { name: 'X25519' }, true, [])
/** One key per report: from the exchange, bound to both public halves. */
async function sharedKey(own, other, from, to, use) {
  const bits = await crypto.subtle.deriveBits({ name: 'X25519', public: other }, own, 256)
  const info = new Uint8Array([...from, ...to])
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: VERSION, info }, await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']), { name: 'AES-GCM', length: 256 }, false, [use])
}

/** A cleaned report as text that only the holder of `to`'s private half reads, padded to a multiple
 *  of 256 bytes; null when it does not fit. */
export async function seal(report, to = REPORTS_TO) {
  const packed = await through(enc.encode(JSON.stringify(report)), new CompressionStream('deflate-raw'))
  const plain = new Uint8Array(Math.ceil((packed.length + 2) / PAD) * PAD)
  new DataView(plain.buffer).setUint16(0, packed.length)
  plain.set(packed, 2)
  const pair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])
  const from = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
  const at = fromB64u(to)
  const key = await sharedKey(pair.privateKey, await publicKey(at), from, at, 'encrypt')
  // The key is used once, so the nonce may be constant.
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: new Uint8Array(12) }, key, plain))
  const text = toB64u(new Uint8Array([...from, ...sealed]))
  return isSealed(text) ? text : null
}

/** The report in `text`, cleaned, or null for what was not sealed to `to` or is none. */
export async function open(text, privateKey, to = REPORTS_TO) {
  try {
    const b = fromB64u(text)
    const from = b.slice(0, 32)
    const key = await sharedKey(privateKey, await publicKey(from), from, fromB64u(to), 'decrypt')
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(12) }, key, b.subarray(32)))
    const json = await through(plain.subarray(2, 2 + new DataView(plain.buffer).getUint16(0)), new DecompressionStream('deflate-raw'))
    return clean(JSON.parse(new TextDecoder().decode(json)))
  } catch {
    return null
  }
}
