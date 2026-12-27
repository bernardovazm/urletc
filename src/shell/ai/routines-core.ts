// When a routine is due (ARCHITECTURE 4.6, Routines). Apart from their window, since every page
// reads this from its start.

import { getItem, setItem } from '../../core/store'

export type Every = 'hour' | 'day' | 'weekdays' | 'week' | 'press'

/** A question asked again and again, by the clock or by a press. */
export interface Routine {
  id: string
  text: string
  every: Every
  /** 'HH:MM' by this device's clock. */
  at: string
  /** For 'week': 0 is Sunday. */
  day: number
  on: boolean
  /** It and its answers go to everyone connected. */
  share: boolean
  /** The room it was made in, where its computers and its readers are: it is asked in no other. */
  place: string
  /** The computer picked when it was made: on another one its commands wait for a look. */
  computer?: { id: string; name: string }
  /** When it was made, changed, turned on or last asked: the next time comes after this. */
  since: number
}

const KEY = 'ai-routines'
const EVERY: Every[] = ['hour', 'day', 'weekdays', 'week', 'press']
export const MAX_ROUTINES = 20

/** The first time after `since` at which it is due, or null for one that only a press asks. */
export function nextTime({ every, at, day, since }: Pick<Routine, 'every' | 'at' | 'day' | 'since'>): number | null {
  if (every === 'press') return null
  const from = new Date(since)
  if (every === 'hour') {
    // More than one hour on when the clocks go back: the hour that comes twice begins at its first.
    let t = from.setMinutes(0, 0, 0)
    do t += 3_600_000
    while (t <= since)
    return t
  }
  const [h, m] = at.split(':').map(Number)
  for (let i = 0; i < 9; i++) {
    // By the calendar: a day with a change of the clocks is not 24 hours long.
    const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i, h, m)
    const fits = every === 'day' || (every === 'week' ? d.getDay() === day : d.getDay() % 6 !== 0)
    if (fits && d.getTime() > since) return d.getTime()
  }
  return null
}

const isRoutine = (r: Partial<Routine> | null): r is Routine =>
  !!r &&
  [r.id, r.text, r.place].every((x) => typeof x === 'string') &&
  EVERY.includes(r.every as Every) &&
  /^([01]\d|2[0-3]):[0-5]\d$/.test(r.at ?? '') &&
  [r.day, r.since].every(Number.isFinite)

export const readRoutines = async (): Promise<Routine[]> => {
  const all = await getItem<Routine[]>(KEY)
  return Array.isArray(all) ? all.filter(isRoutine) : []
}

/** Changes the stored ones, one tab at a time, and settles with what `change` returns. */
export const editRoutines = <T>(change: (all: Routine[]) => T): Promise<T> => {
  const run = async () => {
    const all = await readRoutines()
    const out = change(all)
    await setItem(KEY, all)
    return out
  }
  return 'locks' in navigator ? (navigator.locks.request('urletc-ai-routines', run) as Promise<T>) : run()
}

const isDue = (r: Routine, place: string, now: number): boolean => {
  const next = r.on && r.place === place ? nextTime(r) : null
  return next !== null && next <= now
}

export const dueRoutines = async (place: string): Promise<Routine[]> => (await readRoutines()).filter((r) => isDue(r, place, Date.now()))

/** Takes one that is due, for one tab only, and right before it is asked: one that could not be asked
 *  stays due. Missed any number of times, it is asked once. As it is stored now, or null when another
 *  tab had it, or it was changed or removed. */
export const takeRoutine = ({ id, place }: Routine): Promise<Routine | null> =>
  editRoutines((all) => {
    const r = all.find((x) => x.id === id)
    if (!r || !isDue(r, place, Date.now())) return null
    r.since = Date.now()
    return { ...r }
  })
