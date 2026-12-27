// What the AI chat keeps of a room for the chats after this one (ARCHITECTURE 4.6, Memory): short
// notes, by room as the conversations are, in this browser. An answer adds, corrects and removes
// them in a code block at its end (context.ts tells it how), which is shown as what it did.

import { getItem, setItem } from '../../core/store'
import { without } from './render'

export interface Note {
  /** What it is called by, never given to another one of its room. */
  n: number
  text: string
  ts: number
}
/** A line of an answer's block: a new note, or one in the place of note `n`, which goes when the
 *  text is empty. `line` is all of it, for a number that no note ever had. */
export interface Change {
  n?: number
  text: string
  line?: string
}
interface Memory {
  ts: number
  next: number
  notes: Note[]
}

const KEY = 'ai-memory'
const MAX_ROOMS = 20
const MAX_NOTES = 40
export const MAX_NOTE = 300
const MAX_CHARS = 6_000 // of a room, which every new chat is sent

const TITLE = 'room memory'
const isTitle = (line: string) => line.trim().toLowerCase() === TITLE

/** An answer, whole or still coming, as its words and what it notes. A chat site can lose the tag of
 *  a block, or show it as another language, so its first line says it too: in the last block only,
 *  since a file can begin with those words. Of one still coming that line may be half there. */
export function takeNotes(text: string): { words: string; changes: Change[] } {
  const changes: Change[] = []
  const words = without(text, ({ lang, code, closed }, last) => {
    const lines = code.split('\n')
    const half = !closed && lines.length === 1 && TITLE.startsWith(code.trim().toLowerCase())
    if (lang !== 'memory' && !(last && (half || isTitle(lines[0])))) return false
    changes.push(...changesOf(code))
    return true
  })
  return { words: words.trim(), changes }
}

export const changesOf = (code: string): Change[] =>
  code
    .split('\n')
    .map((l) => l.trim().replace(/^[-*•]\s+/, ''))
    .filter((l) => l && !isTitle(l))
    .map((l) => {
      const m = /^#(\d{1,6})(?![\w-])[:.)]?\s*(?:[([]\d{4}-\d\d-\d\d[)\]]\s*)?(.*)$/.exec(l)
      if (!m) return { text: l }
      return { n: Number(m[1]), line: l, text: /^\W*(?:removed?|deleted?)\W*$/i.test(m[2]) ? '' : m[2] }
    })

/** The words alone, to tell a note said before from a new one. */
const plainWords = (s: string): string =>
  ` ${(
    s
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  ).join(' ')} `

/** Makes the changes. `seen` is what every chat here reads anyway: a new note that repeats it, or any
 *  that repeats another one, is not kept. Returns the notes that are new, and how many went. */
export function change(memory: Memory, changes: Change[], seen: string, now: number): { kept: string[]; gone: number } {
  const page = plainWords(seen)
  const kept: string[] = []
  let gone = 0
  const drop = (n: number) => {
    const at = memory.notes.findIndex((x) => x.n === n)
    if (at >= 0) memory.notes.splice(at, 1)
    return at >= 0
  }
  for (const c of changes) {
    // "#482 is the pull request" is about something else when no note had that number.
    const text = (c.n !== undefined && c.n >= memory.next && c.text ? (c.line ?? c.text) : c.text).trim().slice(0, MAX_NOTE)
    const words = plainWords(text)
    const old = c.n === undefined ? undefined : memory.notes.find((x) => x.n === c.n)
    if (!words.trim()) {
      if (old && drop(old.n)) gone++
      continue
    }
    const others = memory.notes.filter((x) => x !== old)
    if (others.some((x) => plainWords(x.text).includes(words))) {
      if (old && drop(old.n)) gone++
      continue
    }
    if (!old && page.includes(words)) continue
    // What says all of an older one and more takes its place.
    for (const x of others) if (words.includes(plainWords(x.text))) drop(x.n)
    if (old) Object.assign(old, { text, ts: now })
    else memory.notes.push({ n: memory.next++, text, ts: now })
    kept.push(text)
  }
  const size = () => memory.notes.reduce((n, x) => n + x.text.length, 0)
  while (memory.notes.length > MAX_NOTES || size() > MAX_CHARS) drop(memory.notes.reduce((a, b) => (b.ts < a.ts ? b : a)).n)
  return { kept, gone }
}

const isNote = (x: Partial<Note> | null): x is Note => !!x && typeof x.text === 'string' && Number.isSafeInteger(x.n) && Number.isFinite(x.ts)
const readAll = async (): Promise<Record<string, Memory>> => {
  const all = await getItem<Record<string, Memory>>(KEY)
  return all && typeof all === 'object' && !Array.isArray(all) ? all : {}
}
const whole = (m?: Partial<Memory>): Memory => {
  const notes = Array.isArray(m?.notes) ? m.notes.filter(isNote) : []
  return { ts: m?.ts ?? 0, next: Math.max(1, m?.next ?? 1, ...notes.map((x) => x.n + 1)), notes }
}
/** The notes of the room `place`, the oldest first. */
export const readNotes = async (place: string): Promise<Note[]> => whole((await readAll())[place]).notes

/** Changes a room's, one tab at a time, and settles with what `make` returns. */
export const editNotes = <T>(place: string, make: (m: Memory) => T): Promise<T> => {
  const run = async () => {
    const all = await readAll()
    const m = (all[place] = whole(all[place]))
    const out = make(m)
    m.ts = Date.now()
    // Kept once it had notes: a number given again would be taken for the note that had it.
    if (!m.notes.length && m.next === 1) delete all[place]
    const old = Object.keys(all).sort((a, b) => all[b].ts - all[a].ts)
    for (const code of old.slice(MAX_ROOMS)) delete all[code]
    await setItem(KEY, all)
    return out
  }
  return 'locks' in navigator ? (navigator.locks.request('urletc-ai-memory', run) as Promise<T>) : run()
}
