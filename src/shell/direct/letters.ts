// What is written to somebody who is away (ARCHITECTURE 5.10) is left for them on the room log's relays,
// in a box they gave this device while the two were connected. Their page finds it the next time it is
// open, in whatever room, and says so the same way. The boxes and the letters are letter-core.mjs.

import { clockSynced } from '../../p2p/clock'
import { nostrNow } from '../../p2p/clock-core.mjs'
import type { Letter, Post } from '../../p2p/letter-core.mjs'
import type { NostrEvent } from '../../p2p/log-core.mjs'
import type { DirectHost, People, Person } from './host'
import { READ_MS, boxes, edit, editBoxes, editOutbox, notes, outbox, usesLetters, type Boxes, type Note } from './threads'

export interface Letters {
  /** What is written to them now is left for them. */
  can(key: string): boolean
  /** Who is here, who is cut or whether rooms are on changed. */
  changed(): void
  /** Something was written. */
  wrote(): void
  /** The boxes or the setting changed, in this tab or another one. */
  reread(): Promise<void>
  /** Gives everybody on these lines a box, once for each. */
  give(key: string): Promise<void>
  /** They gave one, or '' for that none of theirs is read any more. */
  got(key: string, k: string): Promise<void>
  /** Whether this message came before and was deleted here. */
  gone(key: string, id: string): Promise<boolean>
  /** A message of theirs was deleted here, so that it does not come back another way. */
  forgot(key: string, id: string): void
  /** Has the letter of a note deleted, once it arrived or was taken back. */
  drop(n: Note): void
}

const DAY = 24 * 3600_000
const NEW_BOX_MS = 30 * DAY // another box is given once the last one is this old
const WRITE_MS = 60 * DAY // a box is written to for this long after it came
const MAX_GIVEN = 5
const AGAIN_MS = 29 * DAY // a letter nobody confirmed is about to be deleted, and left again
const UNSURE_MS = 10_000
const SOON_MS = 1500 // somebody who only reloads the page is back by then, or soon after
const RETRY_MS = 60_000 // doubled each time
const MAX_RETRY_MS = 3600_000
const MAX_TRIES = 12
const GAP_MS = 250
const IDLE_MS = 20_000
const TOGETHER_MS = 400
const NEVER = Infinity

const relayNow = () => nostrNow() * 1000 // the clock their letters are dated by
const later = (tries: number) => Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** tries)
const lineOf = (p: Person) => `${p.via} ${p.peerId}`

export async function mountLetters(
  host: DirectHost,
  who: People,
  hands: {
    /** Everybody there is a conversation with. */
    keys(): string[]
    came(key: string, m: { id: string; ts: number; text: string; more?: number }): Promise<void>
    delivered(key: string, id: string): Promise<void>
    drawn(key: string): Promise<void>
  },
): Promise<Letters> {
  const core = () => import('../../p2p/letter-core.mjs')
  let on = await usesLetters().catch(() => false)
  let all: Record<string, Boxes> = await boxes().catch(() => ({}))
  const cut = (key: string) => host.cut(key)
  const writable = (b: Boxes | undefined) => (b?.got && Date.now() - b.got.at < WRITE_MS ? b.got.k : '')
  const can = (key: string) => on && !who.isBlocked(key) && !cut(key) && !!writable(all[key])

  // ---------- what comes ----------
  let reads: Post | null = null
  let reading = ''
  const held = new Map<string, () => void>() // of people this tab is not connected to
  async function read(): Promise<void> {
    const want = !on || host.offline() ? [] : Object.values(all).flatMap((b) => b.given.filter((g) => Date.now() - g.at < READ_MS).map((g) => g.k))
    const name = want.sort().join()
    if (name === reading) return
    reading = name
    if (!want.length) {
      reads?.close()
      reads = null
      return
    }
    const [{ Post }] = await Promise.all([core(), clockSynced()])
    if (reading !== name) return
    reads ??= new Post()
    await reads.read(want, (k, letter, ev, at) => {
      came.push({ k, letter, ev, at })
      clearTimeout(opening)
      opening = window.setTimeout(openAll, TOGETHER_MS)
    })
  }
  interface Came {
    k: string
    letter: Letter
    ev: string
    at: number
  }
  const came: Came[] = []
  let opening = 0
  let turn: Promise<void> = Promise.resolve()
  /** In the order they were written: a relay hands out the newest first. */
  function openAll(): void {
    const at = (x: Letter) => (x.t === 'dm' ? x.ts : 0)
    for (const x of came.splice(0).sort((a, b) => at(a.letter) - at(b.letter))) turn = turn.then(() => open(x)).catch(() => {})
  }
  async function open(x: Came): Promise<void> {
    const { k, letter, ev } = x
    const key = Object.keys(all).find((y) => all[y].given.some((g) => g.k === k))
    if (!key || who.isBlocked(key)) return
    if (cut(key)) return void held.set(ev, () => void open(x))
    const mark = letter.t === 'dok' ? `ok:${letter.id}` : letter.id
    if (all[key].seen.includes(mark)) return // a relay kept what it was asked to delete
    if (letter.t === 'dm') await hands.came(key, letter)
    else await hands.delivered(key, letter.id)
    // One of the tabs that got it answers.
    let first = false
    await change(key, (b) => {
      first = !b.seen.includes(mark)
      if (!first) return null
      // One that was longer on its way than what they said since brings a box they may have thrown away.
      const newer = letter.box && x.at > (b.got?.at ?? 0) ? { got: { k: letter.box, at: Math.min(x.at, relayNow()) } } : {}
      return { ...b, given: having(b.given, k), seen: [...b.seen, mark], ...newer }
    })
    if (!first) return
    if (letter.t === 'dm') await answer(key, letter.id)
    await remove(k, letter.t, letter.id, ev)
  }
  async function answer(key: string, id: string): Promise<void> {
    const lines = who.able(key)
    if (lines.length) return void (await Promise.all(lines.map((p) => host.send(p, { t: 'dok', id }))))
    const k = can(key) && writable(all[key])
    const ev = k && (await seal(key, k, { t: 'dok', id }))
    if (ev) await post(ev)
  }

  // ---------- what goes ----------
  let spare: Post | null = null // where nothing is read
  let idle = 0
  /** Whether enough relays took it. */
  async function put(ev: NostrEvent): Promise<boolean> {
    const { Post } = await core()
    if (host.offline()) return false // since this began
    if (reads) return reads.put(ev)
    const p = (spare ??= new Post())
    clearTimeout(idle)
    idle = window.setTimeout(shut, IDLE_MS)
    return p.put(ev)
  }
  function shut(): void {
    spare?.close()
    spare = null
  }
  async function seal(key: string, k: string, letter: Letter): Promise<NostrEvent | null> {
    const [{ openBox, sealLetter }, back] = await Promise.all([core(), newBoxFor(key), clockSynced()])
    return sealLetter(await openBox(k), { ...letter, ...(back ? { box: back } : {}) })
  }

  /** Receipts and deletions are kept until the relays took them, over a closed page and rooms turned off. */
  async function post(ev: NostrEvent): Promise<void> {
    await editOutbox((x) => [...x, { ev, tries: 0, at: Date.now() }])
    soon(0)
  }
  const remove = async (k: string, t: Letter['t'], id: string, ev: string) => post(await (await core()).unletter(k, t, id, ev))
  /** Sends those. How long until one is to be tried again. */
  async function flush(): Promise<number> {
    for (;;) {
      const next = (await outbox()).sort((a, b) => a.at - b.at)[0]
      if (!next || host.offline()) return NEVER
      if (next.at > Date.now()) return next.at - Date.now()
      const [took, tries] = [await put(next.ev), next.tries + 1]
      if (!took && host.offline()) return NEVER
      await editOutbox((x) => x.flatMap((y) => (y.ev.id !== next.ev.id ? [y] : took || tries >= MAX_TRIES ? [] : [{ ...y, tries, at: Date.now() + later(tries) }])))
    }
  }

  const long = new Set<string>() // too long for the relays, so they wait for a connection
  const tries = new Map<string, { n: number; at: number }>()
  /** How long until a note is to be left, or left again. */
  function dueIn(n: Note): number {
    if (!n.mine || n.call || n.size !== undefined || long.has(n.id)) return NEVER
    const now = Date.now()
    if (n.state === 'waits') return Math.max(0, (tries.get(n.id)?.at ?? 0) - now)
    if (n.state === 'sent') return Math.max(0, n.ts + UNSURE_MS - now, (tries.get(n.id)?.at ?? 0) - now)
    return n.state === 'left' && now - (n.letter?.at ?? 0) > AGAIN_MS ? 0 : NEVER
  }
  const away = (key: string) => can(key) && !who.able(key).length
  /** The letter of a note. It is kept with the note before any relay has it, or one that only some of
   *  them took could not be taken back; and it is the same one each time, or every try would add a copy. */
  async function letterOf(key: string, n: Note): Promise<(NonNullable<Note['letter']> & { signed: NostrEvent }) | null> {
    const { signed, ...had } = n.letter ?? { k: '', ev: '', at: 0 }
    if (signed && Date.now() - had.at < AGAIN_MS) return { ...had, signed }
    const k = writable(all[key])
    const more = (n.with?.length ?? 0) + (n.more ?? 0)
    const ev = k ? await seal(key, k, { t: 'dm', id: n.id, ts: n.ts, text: n.text, ...(more ? { more } : {}) }) : null
    if (!ev) {
      long.add(n.id)
      return null
    }
    const letter = { k, ev: ev.id, at: Date.now(), signed: ev }
    const kept = await onNote(key, n.id, (x) => ({ ...x, letter }))
    if (kept) drop(n) // the one before
    return kept ? letter : null
  }
  /** Changes a note that is still to arrive. False when there is none any more. */
  async function onNote(key: string, id: string, how: (n: Note) => Note): Promise<boolean> {
    let there = false
    await edit(key, (x) => {
      if (x.id !== id || !x.mine || x.state === 'got') return x
      there = true
      return how(x)
    })
    return there
  }
  /** Leaves what waits for somebody who is away. How long until there is more to do. */
  async function leaveFor(key: string): Promise<number> {
    let wait = NEVER
    for (const { id } of (await notes(key)).filter((n) => dueIn(n) < NEVER)) {
      await flush()
      if (!away(key) || host.offline()) return NEVER
      // Read again, since it can have been taken back meanwhile.
      const n = (await notes(key)).find((x) => x.id === id && x.mine)
      const due = n ? dueIn(n) : NEVER
      if (!n || due) {
        wait = Math.min(wait, due)
        continue
      }
      const letter = await letterOf(key, n)
      if (!letter) continue
      const { signed, ...left } = letter
      if (!(await put(signed))) {
        const t = tries.get(id)?.n ?? 0
        tries.set(id, { n: t + 1, at: Date.now() + later(t) })
        wait = Math.min(wait, later(t))
        continue
      }
      tries.delete(id)
      // Taken back while it went, or there by now.
      if (!(await onNote(key, id, (x) => ({ ...x, state: 'left', letter: left })))) drop({ ...n, letter: left })
      await hands.drawn(key)
      await new Promise((r) => setTimeout(r, GAP_MS))
    }
    return wait
  }

  let timer = 0
  let when = 0
  let running = false
  let again = false
  function soon(ms = SOON_MS): void {
    const at = Date.now() + ms
    if (timer && when <= at) return
    clearTimeout(timer)
    when = at
    timer = window.setTimeout(() => void work(), ms)
  }
  async function work(): Promise<void> {
    timer = 0
    if (running) return void (again = true)
    running = true
    // One tab at a time, or each would leave what another one is leaving.
    const job = async () => {
      let wait = await flush()
      for (const key of hands.keys().filter(away)) wait = Math.min(wait, await leaveFor(key).catch(() => NEVER))
      return Math.min(wait, await flush())
    }
    const wait = await ('locks' in navigator ? (navigator.locks.request('urletc-letters', job) as Promise<number>) : job()).catch(() => RETRY_MS)
    running = false
    if (again) soon(0)
    else if (wait < DAY && !host.offline()) soon(wait)
    again = false
  }

  // ---------- the boxes ----------
  async function change(key: string, how: (b: Boxes) => Boxes | null): Promise<void> {
    const now = await editBoxes(key, how)
    if (now) all = { ...all, [key]: now }
  }
  /** They have the one that is k. */
  const having = (given: Boxes['given'], k: string) => given.map((g) => (g.k === k ? { ...g, ok: true } : g))
  /** The box to give them, '' for somebody this device never wrote to. Another one each month, once they
   *  are known to have the last. */
  async function newBoxFor(key: string): Promise<string> {
    if (!on || !who.known(key) || who.isBlocked(key)) return ''
    const { newBox } = await core()
    const [k, now] = [newBox(), Date.now()]
    await change(key, (b) => {
      const [last, ...rest] = b.given
      if (!last || (last.ok && now - last.made > NEW_BOX_MS)) return { ...b, given: [{ k, made: now, at: now }, ...b.given].slice(0, MAX_GIVEN) }
      return now - last.at > DAY ? { ...b, given: [{ ...last, at: now }, ...rest] } : null
    })
    await read()
    return all[key]?.given[0]?.k ?? ''
  }
  const gave = new Map<string, string>() // the box each line has
  async function give(key: string): Promise<void> {
    const lines = who.able(key)
    if (!lines.length || who.isBlocked(key)) return // a block says nothing, not even that
    const k = await newBoxFor(key)
    const those = lines.filter((p) => (gave.get(lineOf(p)) ?? '') !== k)
    for (const p of those) gave.set(lineOf(p), k)
    const went = await Promise.all(those.map((p) => host.send(p, { t: 'box', k })))
    if (k && went.some(Boolean)) await change(key, (b) => (b.given.some((g) => g.k === k && !g.ok) ? { ...b, given: having(b.given, k) } : null))
  }

  function drop(n: Note): void {
    if (n.letter) void remove(n.letter.k, 'dm', n.id, n.letter.ev)
  }
  let was = ''
  function changed(): void {
    if (host.offline()) shut()
    for (const [ev, open] of [...held]) {
      held.delete(ev)
      open() // held once more where they are still cut
    }
    void read()
    const now = host.offline() ? 'offline' : hands.keys().filter(away).join()
    if (now !== was && !host.offline()) soon()
    was = now
  }
  window.addEventListener('online', () => {
    tries.clear()
    soon()
  })
  changed()
  soon()
  return {
    can,
    changed,
    wrote: () => soon(),
    async reread() {
      on = await usesLetters().catch(() => false)
      all = await boxes().catch(() => all)
      await read()
      for (const key of hands.keys()) if (who.able(key).length) await give(key)
      soon()
    },
    give,
    async got(key, k) {
      if (!on || (k && !(await core()).isBox(k))) return
      let fresh = false
      await change(key, (b) => {
        if (b.got?.k === k) return null
        fresh = !!k
        return { ...b, got: { k, at: relayNow() } }
      })
      if (!fresh) return
      // They may have thrown away the one they had from here along with their own.
      for (const p of who.able(key)) gave.delete(lineOf(p))
      await give(key)
    },
    async gone(key, id) {
      return !!all[key]?.seen.includes(id) && !(await notes(key)).some((n) => n.id === id && !n.mine)
    },
    forgot: (key, id) => void change(key, (b) => (b.seen.includes(id) ? null : { ...b, seen: [...b.seen, id] })),
    drop,
  }
}
