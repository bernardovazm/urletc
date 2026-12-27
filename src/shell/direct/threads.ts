// The private conversations of this browser (ARCHITECTURE 5.10), one per identity key, in the encrypted
// store. They are apart from the room's history on purpose: nothing that replays, saves, copies or
// links a room reads them.

import { getItem, removeItem, setItem } from '../../core/store'
import type { Outcome } from './call'

/** 'waits' until they are in a room with this device, 'sent' until their page says it got it. A file
 *  ends as 'no' when they declined it, and as 'lost' when the connection went before that word came. */
export type NoteState = 'waits' | 'sent' | 'got' | 'no' | 'lost'
export interface Note {
  id: string
  mine: boolean
  ts: number
  text: string
  state?: NoteState
  /** A file by its name; what is in it is gone with the page that got it. */
  size?: number
  call?: Outcome
  secs?: number
  /** When it came here. */
  at?: number
  /** Who else got it, by key and the name they had, and how many more did. */
  with?: { key: string; name: string }[]
  more?: number
  /** What it is one of: a file goes to each of several people under an id of its own. */
  of?: string
}
export interface Head {
  key: string
  name: string
  deviceId: string
  unread: number
  last: number
  /** Something was sent to them from here, so they are no stranger. */
  wrote: boolean
  /** Verified, or paired with this device, when something last came or went. */
  known?: boolean
}
export interface Blocked {
  key: string
  name: string
}

const HEADS = 'direct'
const BLOCKED = 'direct-blocked'
const notesKey = (key: string) => `direct:${key}`
const MAX_NOTES = 500
const MAX_BYTES = 512 * 1024
const MAX_THREADS = 50
const MAX_STRANGERS = 20
const MAX_BLOCKED = 200
/** Within this time the tabs that get the same thing are one arrival. */
const TOGETHER_MS = 10_000
const came = new Set<string>() // what this tab was given in that time

/** Every tab writes the same records, so each change reads them first, one tab at a time. */
const alone = <T>(fn: () => Promise<T>): Promise<T> => ('locks' in navigator ? (navigator.locks.request('urletc-direct', fn) as Promise<T>) : fn())

const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('urletc-direct') : null
const hearing: ((key: string) => void)[] = []
/** `then` runs with the key of a conversation another tab changed, or '' for the list, which the
 *  settings of this tab change too. */
export const onOtherTab = (then: (key: string) => void): void => void hearing.push(then)
channel?.addEventListener('message', (e) => typeof e.data === 'string' && hearing.forEach((then) => then(e.data as string)))
const tell = (key: string) => channel?.postMessage(key)

export const heads = async (): Promise<Head[]> => ((await getItem<Head[]>(HEADS)) ?? []).sort((a, b) => b.last - a.last)
export const notes = async (key: string): Promise<Note[]> => (await getItem<Note[]>(notesKey(key))) ?? []

const fits = (list: Note[]): Note[] => {
  let kept = list.slice(-MAX_NOTES)
  while (kept.length > 1 && JSON.stringify(kept).length > MAX_BYTES) kept = kept.slice(Math.ceil(kept.length / 10))
  return kept
}

/** Adds a note to the conversation with `who`, in the order of time. False when there is nothing to
 *  tell: it was there already. What comes to several tabs at once is new to each of them, once, since
 *  the one that keeps it first is seldom the one being looked at. */
export function add(who: Pick<Head, 'key' | 'name' | 'deviceId' | 'known'>, note: Note, unread: boolean): Promise<boolean> {
  return alone(async () => {
    const list = await notes(who.key)
    const had = list.find((n) => n.id === note.id && n.mine === note.mine)
    const told = came.has(note.id)
    if (!told) {
      came.add(note.id)
      setTimeout(() => came.delete(note.id), TOGETHER_MS)
    }
    if (had) return !told && had.call === note.call && Date.now() - (had.at ?? 0) < TOGETHER_MS
    const all = await heads()
    const head: Head = all.find((h) => h.key === who.key) ?? { ...who, unread: 0, last: 0, wrote: false }
    Object.assign(head, {
      known: head.known || who.known,
      name: who.name || head.name,
      last: Date.now(),
      unread: head.unread + (unread ? 1 : 0),
      wrote: head.wrote || (note.mine && !note.call),
    })
    const rest = all.filter((h) => h.key !== who.key)
    // A stranger who comes back under ever new keys pushes out strangers, never somebody known.
    const near = (h: Head) => h.wrote || !!h.known
    const same = rest.filter((h) => near(h) === near(head))
    while (same.length >= (near(head) ? MAX_THREADS : MAX_STRANGERS)) {
      const out = same.pop()!
      rest.splice(rest.indexOf(out), 1)
      await removeItem(notesKey(out.key))
    }
    await setItem(notesKey(who.key), fits([...list, { ...note, at: Date.now() }]))
    await setItem(HEADS, [head, ...rest])
    tell(who.key)
    return true
  })
}

/** Changes notes in place; one for which `change` gives null goes. */
export function edit(key: string, change: (n: Note) => Note | null): Promise<void> {
  return alone(async () => {
    const list = await notes(key)
    const next = list.map(change)
    if (next.every((n, i) => n === list[i])) return
    await setItem(
      notesKey(key),
      next.filter((n) => n !== null),
    )
    tell(key)
  })
}

export function setRead(key: string): Promise<void> {
  return alone(async () => {
    const all = await heads()
    const head = all.find((h) => h.key === key)
    if (!head?.unread) return
    head.unread = 0
    await setItem(HEADS, all)
    tell('')
  })
}

export function forget(key: string): Promise<void> {
  return alone(async () => {
    await removeItem(notesKey(key))
    await setItem(
      HEADS,
      (await heads()).filter((h) => h.key !== key),
    )
    tell(key)
  })
}

export const blockedPeople = async (): Promise<Blocked[]> => (await getItem<Blocked[]>(BLOCKED)) ?? []
export function block(who: Blocked, on: boolean): Promise<void> {
  return alone(async () => {
    const rest = (await blockedPeople()).filter((b) => b.key !== who.key)
    await setItem(BLOCKED, on ? [...rest.slice(1 - MAX_BLOCKED), who] : rest)
    tell('')
    hearing.forEach((then) => then(''))
  })
}
