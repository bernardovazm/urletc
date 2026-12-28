// Messages left for somebody who is away (ARCHITECTURE 5.10): what a box is, how a letter in it is
// sealed, and the relays it waits on. The relay client, the event signing and the limits are the
// room log's (log-core.mjs).
//
// A box is 32 random bytes that whoever will read it gave to one person over their sealed channel. It
// is all that is needed to find, write, read and delete what is in it, so nobody can leave a letter who
// was not given a box, and a relay sees a random name that says nothing of either side.
//
// Everything from a relay is untrusted, as in log-core.mjs.

import {
  DELETE_KIND,
  LOG_KIND,
  LOG_RELAYS,
  MAX_EVENT_BYTES,
  PAGE_LIMIT,
  Relay,
  SAVED_AT,
  fromB64u,
  hkdf,
  outerPub,
  readPages,
  seal,
  signEvent,
  toB64u,
  toHex,
  unseal,
  verifyEvent,
} from './log-core.mjs'
import { nostrNow } from './clock-core.mjs'

/** How long the relays are asked to keep a letter. */
export const LETTER_DAYS = 30
/** Names of boxes in one query. Relays cap what a filter holds. */
const PER_QUERY = 20
const BOX_RE = /^[A-Za-z0-9_-]{43}$/
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/
const MAX_LETTER_TEXT = 4000
const MAX_SEEN = 5000
/** A live subscription starts this far back: the clocks of two devices are not one. */
const OVERLAP_S = 600

export const isBox = (k) => typeof k === 'string' && BOX_RE.test(k) && toB64u(fromB64u(k)) === k
export const newBox = () => toB64u(crypto.getRandomValues(new Uint8Array(32)))

/** What a box gives: its name on the relays and the key its letters are sealed with. */
export async function openBox(k) {
  if (!isBox(k)) throw new Error('not a box')
  const ikm = fromB64u(k)
  const tag = toHex(await hkdf(ikm, 'letter/tag', 16))
  const aes = await crypto.subtle.importKey('raw', await hkdf(ikm, 'letter/aes', 32), 'AES-GCM', false, ['encrypt', 'decrypt'])
  return { k, tag, aes }
}

/** The key one letter's event is signed with: another for each, so that a relay cannot tell that two are
 *  of one person, and known to both sides, so that either can have it deleted. */
const letterKey = async (k, t, id) => toHex(await hkdf(fromB64u(k), `letter/sign|${t}|${id}`, 32))

/** A checked copy of what was in a letter, or null. `box` is one given back for the answer. */
export function checkLetter(b) {
  if (!b || b.v !== 1 || (b.t !== 'dm' && b.t !== 'dok') || typeof b.id !== 'string' || !ID_RE.test(b.id)) return null
  const box = isBox(b.box) ? { box: b.box } : {}
  if (b.t === 'dok') return { t: 'dok', id: b.id, ...box }
  if (typeof b.text !== 'string' || !b.text || b.text.length > MAX_LETTER_TEXT || !Number.isSafeInteger(b.ts) || b.ts < 0) return null
  return { t: 'dm', id: b.id, ts: b.ts, text: b.text, ...(Number.isSafeInteger(b.more) && b.more > 0 && b.more < 1000 ? { more: b.more } : {}), ...box }
}

/** The event of a letter, or null for one that is too long to be left. */
export async function sealLetter(box, letter) {
  if (!checkLetter({ v: 1, ...letter })) return null // the other side would drop it
  const ev = await signEvent(await letterKey(box.k, letter.t, letter.id), {
    kind: LOG_KIND,
    tags: [
      ['t', box.tag],
      ['expiration', String(nostrNow() + LETTER_DAYS * 24 * 3600)],
    ],
    content: await seal(box, { v: 1, ...letter }),
  })
  return JSON.stringify(ev).length > MAX_EVENT_BYTES ? null : ev
}

/** The letter in an event for that box, or null. One sealed for it and signed by any other key was
 *  wrapped anew by somebody else, and could not be deleted. */
export async function openLetter(box, ev) {
  if (ev?.kind !== LOG_KIND || !(await verifyEvent(ev))) return null
  const letter = checkLetter(await unseal(box, ev.content))
  return letter && outerPub(await letterKey(box.k, letter.t, letter.id)) === ev.pubkey ? letter : null
}

/** The event that asks for a letter to be deleted. */
export const unletter = async (k, t, id, eventId) =>
  signEvent(await letterKey(k, t, id), {
    kind: DELETE_KIND,
    tags: [
      ['e', eventId],
      ['k', String(LOG_KIND)],
    ],
    content: '',
  })

const inBoxes = (tags) => ({ kinds: [LOG_KIND], '#t': tags, limit: PAGE_LIMIT })

/** The relays, for as long as something is read from them or sent. */
export class Post {
  constructor(opts = {}) {
    this.relays = (opts.relays ?? LOG_RELAYS).map((u) => new Relay(u, opts))
    this.boxes = new Map() // by name
    this.stops = []
    this.seen = new Set()
    this.checks = new Map() // under way, by the whole event: each relay sends its own copy
  }

  /** Whether enough relays took it, as soon as that is known: one that does not answer would hold up
   *  everything behind it for seconds. */
  put(ev) {
    return new Promise((resolve) => {
      let took = 0
      let left = this.relays.length
      for (const r of this.relays)
        void r.publish(ev).then(({ ok }) => {
          left--
          if (ok) took++
          if (took >= SAVED_AT) resolve(true)
          else if (took + left < SAVED_AT) resolve(false)
        })
    })
  }

  /** Hands on what is in these boxes with when it was left, and what comes while this is open. Again with others in place of
   *  those before. */
  async read(keys, onLetter) {
    const boxes = await Promise.all(keys.map(openBox))
    for (const stop of this.stops.splice(0)) stop()
    this.boxes = new Map(boxes.map((b) => [b.tag, b]))
    const tags = [...this.boxes.keys()]
    for (const r of this.relays) {
      let turn = Promise.resolve()
      for (let i = 0; i < tags.length; i += PER_QUERY) {
        const some = tags.slice(i, i + PER_QUERY)
        // Asked for each time the socket opens, so that is when what is there already is read too.
        const filter = () => {
          turn = turn.then(() => this.past(r, some, onLetter)).catch(() => {})
          return { ...inBoxes(some), since: nostrNow() - OVERLAP_S }
        }
        this.stops.push(r.subscribe(filter, (ev) => void this.got(ev, onLetter)))
      }
    }
  }

  /** What was left before now, from one relay. Whoever knows the name of a box can fill it with junk, so
   *  where there is some, each box is read by itself and only that one can be hidden by it. */
  async past(relay, tags, onLetter) {
    const all = (some) =>
      readPages(
        relay,
        (more) => ({ ...inBoxes(some), ...more }),
        new Set(),
        (ev) => this.got(ev, onLetter),
      )
    if ((await all(tags)) && tags.length > 1) for (const tag of tags) await all([tag])
  }

  /** Whether it is a letter in one of the boxes. */
  async got(ev, onLetter) {
    const tag = Array.isArray(ev?.tags) ? ev.tags.find((t) => Array.isArray(t) && t[0] === 't')?.[1] : ''
    const box = this.boxes.get(tag)
    if (!box || typeof ev.id !== 'string') return false
    if (this.seen.has(ev.id)) return true
    const whole = JSON.stringify(ev)
    let check = this.checks.get(whole)
    if (!check) this.checks.set(whole, (check = openLetter(box, ev).finally(() => this.checks.delete(whole))))
    const letter = await check
    // Marked after the check, or an event that only claims an id would hide the one that has it.
    if (!letter) return false
    if (this.seen.has(ev.id)) return true
    if (this.seen.size >= MAX_SEEN) this.seen.clear()
    this.seen.add(ev.id)
    onLetter(box.k, letter, ev.id, ev.created_at * 1000)
    return true
  }

  close() {
    for (const r of this.relays) r.close()
  }
}
