// Page links (ARCHITECTURE section 5.7): a copy of a persistent room's messages that any
// browser or tool can read at /s/<token> as a plain web page, with no app and no JavaScript.
// Plain JavaScript, like log-core.mjs, because the browser, the page function (api/page.mjs)
// and the Node checks all import it.
//
// The browser seals the copy under a key that exists only in the link, signs it with a key
// made for this one page, and stores it on the room log relays. The function opens it when
// the link is visited. So whoever holds the link reads the copy, the function reads it while
// rendering, and nothing else does: the relays hold ciphertext, and the room's own keys
// never leave the browser. Later messages are not added.
//
// Token: k (16 random bytes) ‖ the page key's public key (32 bytes), base64url, 64
// characters. The path carries it, since a fetcher never sends a fragment. The public key
// lets the function ask relays for that author's events only, so events from other keys,
// however many, cannot crowd the page out or forge a part, an expiry or a revocation.

import {
  DELETE_KIND,
  LOG_KIND,
  LOG_RELAYS,
  MAX_EVENT_BYTES,
  MAX_TEXT,
  SAVED_AT,
  Relay,
  cleanName,
  fromB64u,
  fromHex,
  newOuterKey,
  outerPub,
  signEvent,
  toB64u,
  toHex,
  utf8,
  verifyEvent,
} from './log-core.mjs'

export const PAGE_V = 'urletc/page/v1'
/** Compressed bytes per event. offchain.pub and nostr.bitcoiner.social refuse content over
 *  about 4,090 characters from a key outside their web of trust (measured 2026-12-03: 4,087
 *  taken, 4,187 refused), and every page key is new, so a part seals to under 3,900. */
export const PART = 2800
export const MAX_CONTENT = 3900
export const MAX_PARTS = 40
/** Signature checks one lookup makes at most: every event of the largest page, with room
 *  for forgeries a relay serves under the page key. */
const MAX_VERIFIES = 4 * (MAX_PARTS + 8)
/** A page event, the stop's kind 5 with an id per part included, is under 6 KB as a frame;
 *  anything longer is dropped before it is parsed. */
const MAX_FRAME = 16 * 1024
/** Payload JSON before compression. */
export const MAX_PLAIN = 256 * 1024
export const MAX_MESSAGES = 2000
export const TTL_CHOICES = [
  { label: '1 hour', s: 3600 },
  { label: '1 day', s: 86400 },
  { label: '1 week', s: 7 * 86400 },
]
export const MAX_TTL_S = 7 * 86400
/** How long the CDN may keep a rendered page, so stopping a link takes at most this long. */
export const CACHE_S = 300

const PAD = 256
const TOKEN_RE = /^[A-Za-z0-9_-]{64}$/
const HEAD_RE = /^pg1\.0\.(\d{1,2})\.(\d{1,12})\.([A-Za-z0-9_-]{1,2000})$/
const PART_RE = /^pg1\.(\d{1,2})\.(\d{1,2})\.([A-Za-z0-9_-]{1,15000})$/
const REVOKED = 'pg1.x'
const DEV_RE = /^[0-9a-f]{0,6}$/

const dec = new TextDecoder('utf-8', { fatal: true })
const cat = (...p) => {
  const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0))
  let i = 0
  for (const x of p) {
    o.set(x, i)
    i += x.length
  }
  return o
}
const sha256 = async (b) => new Uint8Array(await crypto.subtle.digest('SHA-256', b))
async function hk(ikm, info, n) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits'])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: utf8(PAGE_V), info: utf8(info) }, key, n * 8))
}
const gcmKey = (raw) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
const gcm = async (op, key, iv, data, aad) => new Uint8Array(await crypto.subtle[op]({ name: 'AES-GCM', iv, additionalData: utf8(aad) }, key, data))
// Lengths are padded, so the ciphertext tells relays the page's size only to the nearest 256 bytes.
function pad(b) {
  const o = new Uint8Array(Math.ceil((b.length + 4) / PAD) * PAD)
  new DataView(o.buffer).setUint32(0, b.length)
  o.set(b, 4)
  return o
}
function unpad(b) {
  const n = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0)
  if (n + 4 > b.length) throw new Error('bad padding')
  return b.subarray(4, 4 + n)
}
async function squeeze(bytes, mode) {
  const s = new Blob([bytes]).stream().pipeThrough(mode === 'c' ? new CompressionStream('deflate-raw') : new DecompressionStream('deflate-raw'))
  const out = []
  let n = 0
  for await (const c of s) {
    n += c.length
    if (mode === 'd' && n > MAX_PLAIN) throw new Error('inflates past the cap')
    out.push(c)
  }
  return cat(...out)
}
const keys = async (T) => ({ tag: toHex(await hk(T, 'tag', 16)), aes: await gcmKey(await hk(T, 'aes', 32)) })
const aad = (tag, i, n, exp) => `${PAGE_V}|${tag}|${i}|${n}|${exp}`

/** The token's bytes, or null for anything but the canonical 64-character form. */
export function parseToken(t) {
  if (typeof t !== 'string' || !TOKEN_RE.test(t)) return null
  try {
    const b = fromB64u(t)
    return b.length === 48 && toB64u(b) === t ? b : null
  } catch {
    return null
  }
}

/** A checked copy of a decoded payload, or null. Only these fields reach the renderer. */
export function checkPayload(p) {
  const num = (x) => Number.isSafeInteger(x) && x >= 0 && x <= 8.64e15
  if (!p || p.v !== 1 || !Array.isArray(p.messages) || !p.messages.length || p.messages.length > MAX_MESSAGES) return null
  if (!num(p.made) || !num(p.omitted)) return null
  const messages = []
  for (const m of p.messages) {
    if (!m || !num(m.ts) || typeof m.text !== 'string' || !m.text || m.text.length > MAX_TEXT || typeof m.from !== 'string' || typeof m.dev !== 'string' || !DEV_RE.test(m.dev))
      return null
    messages.push({ ts: m.ts, from: cleanName(m.from) || 'unnamed', dev: m.dev, text: m.text })
  }
  return { made: p.made, omitted: p.omitted, messages }
}

/**
 * The newest messages whose payload fits MAX_PLAIN, oldest dropped first. `messages` is
 * [{ts, from, dev, text}] in room order; returns the payload object.
 */
export function payloadFor(messages, made = Date.now()) {
  const all = messages.slice(-MAX_MESSAGES)
  // Count back from the newest, by each message's own JSON length plus its comma, then trim
  // whatever the estimate missed.
  let from = all.length
  let bytes = 128
  while (from > 0) {
    const b = utf8(JSON.stringify(all[from - 1])).length + 1
    if (bytes + b > MAX_PLAIN) break
    bytes += b
    from--
  }
  const make = (i) => ({ v: 1, made, omitted: messages.length - all.length + i, messages: all.slice(i) })
  while (from < all.length - 1 && utf8(JSON.stringify(make(from))).length > MAX_PLAIN) from++
  return make(from)
}

/**
 * Seal a payload into signed events. Returns {token, events, sk, exp}. The expiry sits in
 * the head event and in every part's additional data, so it cannot be moved without the
 * page key, which only the device that made the page holds.
 */
export async function mintPage(payload, { ttlS = 86400, now = Date.now() } = {}) {
  if (!checkPayload(payload)) throw new Error('nothing to share')
  const plain = utf8(JSON.stringify(payload))
  if (plain.length > MAX_PLAIN) throw new Error('the page is over 256 KB')
  const z = await squeeze(plain, 'c')
  const chunks = []
  for (let o = 0; o < z.length; o += PART) chunks.push(z.subarray(o, o + PART))
  if (chunks.length > MAX_PARTS) throw new TooLarge()
  const n = chunks.length + 1
  const sk = newOuterKey()
  const T = cat(crypto.getRandomValues(new Uint8Array(16)), fromHex(outerPub(sk)))
  const { tag, aes } = await keys(T)
  const exp = Math.floor(now / 1000) + Math.min(Math.max(60, ttlS), MAX_TTL_S)
  const seal = async (i, bytes) => {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    return toB64u(cat(iv, await gcm('encrypt', aes, iv, pad(bytes), aad(tag, i, n, exp))))
  }
  const contents = [`pg1.0.${n}.${exp}.${await seal(0, utf8(JSON.stringify({ sha: toHex(await sha256(z)) })))}`]
  for (const [j, ch] of chunks.entries()) contents.push(`pg1.${j + 1}.${n}.${await seal(j + 1, ch)}`)
  const tags = [
    ['t', tag],
    ['expiration', String(exp)],
  ]
  const events = []
  for (const content of contents) {
    if (content.length > MAX_CONTENT) throw new Error('a part is too large for the relays')
    const ev = await signEvent(sk, { kind: LOG_KIND, tags, content, created_at: Math.floor(now / 1000) })
    if (JSON.stringify(ev).length > MAX_EVENT_BYTES) throw new Error('a part is too large for the relays')
    events.push(ev)
  }
  return { token: toB64u(T), events, sk, exp }
}

class TooLarge extends Error {
  constructor() {
    super(`the page does not compress into ${MAX_PARTS} parts`)
  }
}

/**
 * mintPage for the newest messages that fit: when the payload does not compress into
 * MAX_PARTS, the oldest fifth is left out and it tries again. Returns mintPage's result plus
 * the payload it sealed.
 */
export async function mintPageFor(messages, opts = {}) {
  let list = messages
  for (;;) {
    const payload = payloadFor(list, opts.now)
    payload.omitted += messages.length - list.length
    try {
      return { ...(await mintPage(payload, opts)), payload }
    } catch (e) {
      if (!(e instanceof TooLarge) || payload.messages.length < 2) throw e
      list = payload.messages.slice(Math.ceil(payload.messages.length / 5))
    }
  }
}

/**
 * Stopping a page: a kind 5 asking relays to drop its events, and a marker by the page key,
 * which relays keep like any event, so a relay that applies the delete without serving kind 5
 * back still tells the function. Either one ends the page.
 */
export async function stopEvents({ sk, ids, exp, now = Date.now() }) {
  const t = Math.floor(now / 1000)
  const del = await signEvent(sk, { kind: DELETE_KIND, tags: [...ids.map((id) => ['e', id]), ['k', String(LOG_KIND)]], content: '', created_at: t })
  const mark = await signEvent(sk, { kind: LOG_KIND, tags: [['expiration', String(Math.max(exp, t) + 86400)]], content: REVOKED, created_at: t })
  return [del, mark]
}

/**
 * Publish events to every relay. Resolves {ok, total, saved}: `ok` is the fewest relays that
 * took any one event, so `saved` means every event is on SAVED_AT relays, which is what lets
 * the function see a stop written to SAVED_AT relays (3 + 3 > 5).
 */
export async function publishEvents(events, { relays = LOG_RELAYS, WebSocket, timeoutMs = 8000, onProgress } = {}) {
  const conns = relays.map((u) => new Relay(u, { WebSocket, timeoutMs }))
  const per = events.map(() => 0)
  let done = 0
  try {
    // A few events in flight per relay: one at a time made a 20-part page take 20 s, and all
    // at once is the burst relays rate-limit.
    await Promise.all(
      conns.map(async (r) => {
        let next = 0
        let gone = false
        const lane = async () => {
          while (!gone && next < events.length) {
            const i = next++
            const res = await r.publish(events[i])
            if (res.ok) per[i]++
            else if (res.ok === null) gone = true // unreachable or silent: the rest would wait out the same timeout
            onProgress?.(++done, events.length * conns.length)
          }
        }
        await Promise.all(Array.from({ length: 4 }, lane))
      }),
    )
  } finally {
    for (const r of conns) r.close()
  }
  const ok = Math.min(...per)
  return { ok, total: conns.length, saved: ok >= SAVED_AT }
}

/**
 * Read a page from the relays: {status, page?, exp?, why, eose}. 200 with the checked
 * payload; 404 when no page exists or it does not open; 410 when it expired or was stopped;
 * 503 when fewer than SAVED_AT relays answered in full, since parts or a stop may then be
 * missing. It answers as soon as the page is complete and SAVED_AT relays have ended their
 * answer, or a stop is seen, else at the deadline.
 */
export async function openPage(token, { relays = LOG_RELAYS, WebSocket, deadlineMs = 5000, now = Date.now() } = {}) {
  const T = parseToken(token)
  if (!T) return { status: 404, why: 'malformed', eose: 0 }
  const pub = toHex(T.subarray(16))
  const { tag, aes } = await keys(T)
  const got = new Map()
  let revoked = false
  let eose = 0
  let answered = 0
  let verifies = 0
  let capped = false
  // A relay can serve anything: only this author's events count, each once it verifies. The
  // relays' answers are checked one after another, so the copies of an id from the other
  // relays find it already accepted and cost nothing; a copy that fails does not hide one
  // that verifies. The cap bounds the work a relay serving forgeries under this key causes.
  let queue = Promise.resolve()
  const accept = async (ev) => {
    if (!ev || typeof ev !== 'object' || ev.pubkey !== pub || typeof ev.id !== 'string' || got.has(ev.id)) return
    if (++verifies > MAX_VERIFIES) return void (capped = true)
    if (!(await verifyEvent(ev))) return
    got.set(ev.id, ev)
    if (ev.kind === DELETE_KIND || (ev.kind === LOG_KIND && ev.content === REVOKED)) revoked = true
  }
  const heads = () => [...got.values()].filter((e) => e.kind === LOG_KIND && HEAD_RE.test(e.content))
  const complete = () => {
    const h = heads()
    if (h.length !== 1) return false
    const n = Number(HEAD_RE.exec(h[0].content)[1])
    const have = new Set(
      [...got.values()]
        .map((e) => PART_RE.exec(e.content))
        .filter((m) => m && Number(m[2]) === n)
        .map((m) => Number(m[1])),
    )
    for (let i = 1; i < n; i++) if (!have.has(i)) return false
    return true
  }
  const conns = relays.map((u) => new Relay(u, { WebSocket, timeoutMs: Math.max(500, deadlineMs - 1500), maxFrame: MAX_FRAME }))
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, deadlineMs)
    const check = () => {
      if (revoked || (complete() && eose >= SAVED_AT) || answered === conns.length) {
        clearTimeout(timer)
        resolve()
      }
    }
    for (const r of conns)
      r.query({ kinds: [LOG_KIND, DELETE_KIND], authors: [pub], limit: MAX_PARTS + 8 }, MAX_PARTS + 16)
        .then(
          ({ events, ended, cut }) =>
            (queue = queue.then(async () => {
              for (const ev of events) await accept(ev)
              // An answer cut at the cap is not a full one.
              if (ended === 'eose' && !cut) eose++
            })),
        )
        .catch(() => {})
        .finally(() => {
          answered++
          check()
        })
  })
  for (const r of conns) r.close()
  const out = (status, why, extra = {}) => ({ status, why, eose, ...extra })
  if (revoked) return out(410, 'stopped')
  const hs = heads()
  // Past the cap, a missing part may be one never checked: try again, do not cache a 404.
  const gone = eose >= SAVED_AT && !capped ? 404 : 503
  if (!hs.length) return out(gone, 'no page')
  if (hs.length !== 1) return out(404, 'two heads')
  const [, nS, expS, headSealed] = HEAD_RE.exec(hs[0].content)
  const n = Number(nS)
  const exp = Number(expS)
  if (n < 2 || n > MAX_PARTS + 1) return out(404, 'bad part count')
  if (exp > Math.floor(now / 1000) + MAX_TTL_S + 600) return out(404, 'bad expiry')
  if (exp * 1000 <= now) return out(410, 'expired')
  if (!complete()) return out(gone, 'parts missing')
  if (eose < SAVED_AT) return out(503, `${eose} relays answered in full`)
  let step = 'head'
  try {
    const open = async (i, b64) => {
      const b = fromB64u(b64)
      return unpad(await gcm('decrypt', aes, b.subarray(0, 12), b.subarray(12), aad(tag, i, n, exp)))
    }
    const meta = JSON.parse(dec.decode(await open(0, headSealed)))
    step = 'parts'
    const parts = new Map()
    for (const ev of got.values()) {
      const m = PART_RE.exec(ev.content)
      if (!m || Number(m[2]) !== n || parts.has(Number(m[1]))) continue
      try {
        parts.set(Number(m[1]), await open(Number(m[1]), m[3]))
      } catch {
        /* a part that does not open is not this page's */
      }
    }
    if (parts.size !== n - 1) return out(404, 'parts do not open')
    const z = cat(...Array.from({ length: n - 1 }, (_, i) => parts.get(i + 1)))
    if (typeof meta?.sha !== 'string' || toHex(await sha256(z)) !== meta.sha) return out(404, 'digest mismatch')
    step = 'payload'
    const page = checkPayload(JSON.parse(dec.decode(await squeeze(z, 'd'))))
    if (!page) return out(404, 'payload failed its checks')
    return out(200, 'ok', { page, exp })
  } catch {
    // Never the error's message: a JSON.parse error quotes the plaintext it failed on.
    return out(404, `${step} does not open`)
  }
}

// ---------- plain text ----------

const two = (n) => String(n).padStart(2, '0')
/** "2026-12-02 19:04" in UTC. */
export const utcMinute = (ms) => {
  const d = new Date(ms)
  return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`
}
/** "tester (device 4f7d7f)", or the name alone for a message no device signed. */
export const authorLine = (m) => (m.dev ? `${m.from} (device ${m.dev})` : m.from)

/**
 * Messages as plain text for the clipboard: a line naming who and when, then the message
 * indented by two spaces, so a line inside a message can never pass for another header.
 */
export function plainTranscript(messages, omitted = 0) {
  const head = `${messages.length} message${messages.length === 1 ? '' : 's'} from a urletc room, times in UTC${omitted ? `, ${omitted} earlier left out` : ''}`
  const body = messages.map((m) => `${utcMinute(m.ts)} ${authorLine(m)}\n${m.text.replace(/\r\n?/g, '\n').replace(/^/gm, '  ')}`)
  return `${[head, ...body].join('\n\n')}\n`
}
