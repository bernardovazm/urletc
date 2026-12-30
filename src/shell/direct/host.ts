// What the private half of the chat (ARCHITECTURE 5.10) and the console know of each other, and whom
// this tab is connected to. The last is here, in the page's first bundle, since it holds before the
// rest is loaded: what was for one person must not be everybody's after a reload.

import { t } from '../../core/i18n'
import type { PrivateKind } from '../../core/call-ops'
import type { DirectSignal, One } from '../../p2p/session'
import type { Line } from './call'

/** Somebody by their identity key, with the name to show while they are away. */
export interface Who {
  key: string
  name: string
  deviceId: string
}
/** A tab of somebody who is in a room with this device. */
export interface Person extends Line, Who {
  verified: boolean
  /** One of the devices paired with this one. */
  own: boolean
  /** Their page has private messages too. */
  can: boolean
  /** Just connected: their page has not said yet whether it has. */
  fresh: boolean
  /** Calls, voices and screens reach them: not over the network nearby. */
  calls: boolean
}
export interface PrivateMeta {
  kind: PrivateKind
  label: string
  call: string
}
/** Who else a message or file goes to, as its receiver is told. */
export interface Others {
  to?: string[]
  more?: number
}
export interface DirectHost {
  /** Those connected to this device. */
  people(): Person[]
  /** Those in a room with this device and not connected to it, `theirs` when they chose so. */
  apart(): (Who & { theirs: boolean })[]
  /** Nothing passes between this tab and them, by the choice of either. */
  cut(key: string): boolean
  /** Rooms are off, and so is everything else that contacts anybody. */
  offline(): boolean
  send(to: Line, m: DirectSignal): Promise<boolean>
  sendFile(to: Line, file: File, id: string, others: Others): Promise<boolean>
  publish(to: One & { via: string }, stream: MediaStream, meta: PrivateMeta): void
  unpublish(to: Line, stream: MediaStream): void
  /** Another microphone in a stream that is out, with nothing negotiated anew. */
  swap(to: Line, stream: MediaStream, old: MediaStreamTrack | undefined, track: MediaStreamTrack): void
  /** The call began, ended, or was muted: the room hears neither side of it meanwhile. */
  callChanged(): void
  /** Video of this person stays covered until asked for, as on the stage. */
  covered(from: Line): boolean
  uncover(from: Line): void
  /** A picture of this person, or what stands for it until it is asked for. */
  picture(key: string, who: string, make: () => HTMLElement): HTMLElement
  /** Whether links show what they lead to. */
  previews(): boolean
  /** The room sees the screen of this device, whichever tab of it shares it. */
  screenShared(): boolean
  /** Null where the browser captures no screen. */
  captureScreen: (() => Promise<MediaStream>) | null

  /** This device's name. */
  myName(): string
  /** Puts something in the feed of the page. `gone` runs once it is taken off, by hand or to keep the
   *  page fast. */
  card(node: HTMLElement, quiet: boolean, gone: (byHand: boolean) => void): HTMLElement
  /** A card of the feed that folds. */
  fold(head: (Node | string)[], open: boolean): { card: HTMLElement; body: HTMLElement }
  /** Makes a change that can grow the newest item, and keeps it in view. */
  keepEnd(change: () => void): void
  /** Somebody looks at the feed, which is there to be seen. */
  reading(): boolean
  /** Something came: the tab and a hidden chat say so. */
  arrived(says: string): void
  /** The marks in the people panel changed. */
  changed(): void
  attention(): void
  /** Copies what the clipboard card of the feed is not to show. */
  copy(text: string): Promise<void>
  /** Whom alone this device is connected to changed. */
  toChanged(): void
  /** Those disconnected one by one are no longer. */
  noneApart(): void
  /** What those of them who are disconnected would get at once were they connected, '' for nothing. */
  gives(keys: readonly string[]): string
  /** What everybody else would get at once were they connected again, '' for nothing. */
  live(): string
  /** There is something in the box that was not sent. */
  boxHolds(): boolean
  aiOn(): boolean
  /** What is written for the room is kept for those who are not in it now. */
  roomKeeps(): boolean
  /** Whom the box is for changed with nobody connected or disconnected. */
  boxChanged(): void
  /** Sends what is in the box, asked once already. */
  resend(): void
  focusBox(): void
}
/** What is known of somebody by their key, in a room now or from before. */
export interface People {
  /** Their tabs that take something private. */
  able(key: string): Person[]
  isBlocked(key: string): boolean
  /** Written to from here, verified or a device of one's own. */
  known(key: string): boolean
  nameOf(key: string): string
  /** Their name, for what shows without anybody having asked for it. */
  nameSeen(key: string): string
  deviceOf(key: string): string
  /** Somebody else goes by that name here, now or before. */
  twin(key: string): boolean
}

export const TWIN = (): string => t('Another device goes by this name too, so make sure this is the one you mean.')

const isWho = (x: unknown): x is Who => {
  const w = x as Partial<Who> | null
  return !!w && /^[0-9a-f]{64}$/.test(String(w.key)) && typeof w.name === 'string' && typeof w.deviceId === 'string'
}
/** `to`, those alone this tab is connected to, none for everybody, and `cut`, those it is not. */
type Kept = 'to' | 'cut'
/** What this tab had of them before it was loaded again. */
export function kept(what: Kept): Who[] {
  try {
    const all: unknown = JSON.parse(sessionStorage.getItem(`urletc-${what}`) ?? '[]')
    return Array.isArray(all) ? all.filter(isWho) : []
  } catch {
    return []
  }
}
export function keep(what: Kept, who: readonly Who[]): void {
  try {
    if (who.length) sessionStorage.setItem(`urletc-${what}`, JSON.stringify(who))
    else sessionStorage.removeItem(`urletc-${what}`)
  } catch {
    // no storage: a reload starts with everybody, and the page says so
  }
}
