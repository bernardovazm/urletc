// What the console hands the AI chat (chat.ts): the page as it is now, read when a message is
// sent, the feed its cards are in, the people who see it too, and the room its computers are in.
// Types only, so console.ts imports nothing of the chat until it is turned on.

import type { RoomCaps } from '../registry'
import type { Routine } from './routines-core'

/** One item of the feed, in feed order. */
export type FeedItem =
  | { kind: 'line'; text: string }
  /** `tier` is where it came from: 'me', 'personal', 'code', 'nearby', 'presence', 'log' or ''
   *  (a history line without one). */
  | { kind: 'message'; from: string; tier: string; text: string }
  /** A tool's card (`tool` its id, `body` what activate filled, `read` its context hook), or
   *  another card (a file, an image) whose `text` is what it shows. */
  | { kind: 'card'; title: string; tool?: string; body?: HTMLElement; read?: () => string | null | Promise<string | null>; text: string }

/** A file sent with a question. `text` is what was read in it, for an image whose card already
 *  reads it. */
export interface Attachment {
  file: File
}

/** A card of the chat in the feed. */
export interface ChatCard {
  /** Unfolds it, moves it to the end of the feed and brings that into view. */
  toEnd(): void
  /** Whether someone wrote in the feed after it. */
  passed(): boolean
  /** Takes it off the feed, without its `gone`. */
  remove(): void
}

/** A turn of the chat as everyone connected gets it. */
export interface Shared {
  /** The messages it takes, in order: the first has the turn's id. */
  parts: Array<{ id: string; text: string }>
  /** The AI it was asked of. */
  to?: string
  /** The AI whose words these are, and the question they answer. */
  by?: string
  asked?: string
}

export interface AiHost {
  /** The feed without this chat's own cards. */
  feed(): FeedItem[]
  /** The room and the people in it, as plain lines, never a code. */
  people(): string
  /** The people in the code room, by name. */
  names(): string[]
  /** Every room code this page knows: none may reach a model or leave in command output. */
  codes(): string[]
  /** The code room whose computers answer and run commands. */
  room: RoomCaps
  /** The room a conversation belongs to, '' with none open: its code, or for a persistent room,
   *  whose code is handed to nobody, a name of its own. */
  place(): string
  relayOnly: boolean
  offline(): boolean
  /** Whether others see the chat too: someone is connected, or a persistent room saves it. */
  company(): boolean
  /** Sends a turn of the chat to everyone connected, like a message typed with the chat off. The
   *  node says who got it, and what a persistent room saved. */
  share(m: Shared): HTMLElement
  /** Turns were deleted: the copies of messages `ids` this device stored go with them. */
  forget(ids: string[]): void
  /** The conversation is drawn: the feed shows none of its messages a second time. */
  drawn(): void
  /** It takes questions from here on, first the one it refused while it was opening. */
  ready(): void
  /** Puts a card at the end of the feed. `text` is what its Copy button copies, and `gone` runs
   *  when the person removes it. `quiet`: whoever reads further up stays there. */
  card(content: HTMLElement, o: { text: () => string; gone: () => void; quiet: boolean }): ChatCard
  /** What stands in the message box, and is taken out of it with `take`. */
  draft(take?: boolean): string
  /** Runs a change that can alter the feed's height, keeping its end in view if it was. */
  keepEnd(change: () => void): void
  /** The chat became busy or free, or answers from somewhere else. */
  changed(): void
  /** Says something to a screen reader: the feed is not read out by itself. */
  announce(text: string): void
  /** A routine was asked. */
  routineAsked(): void
  /** Turns the chat off. */
  close(): void
}

export interface AiChat {
  /** Who answers, what runs commands and when, over the message box while the chat is on. */
  bar: HTMLElement
  /** Turns it on, and settles once it takes questions. `asked` when the person did it, rather
   *  than the page as it was left. */
  open(asked: boolean): Promise<void>
  closed(): void
  /** Asks, after the answer being written if there is one. false when it takes nothing now: it is
   *  still opening, or wants a key first. */
  send(text: string, files: Attachment[]): boolean
  /** Asks a routine's question, with the chat on or off. Settles once it is answered. */
  routine(r: Routine): Promise<void>
  /** Shows the conversation with the chat off, as a routine left it. */
  show(): Promise<void>
  /** Something is being typed, so an answer will be wanted. */
  typing(): void
  busy(): boolean
  stop(): void
  /** Who answers, for the message box. */
  who(): string
  /** Whether everyone connected sees the chat too. */
  shares(): boolean
  /** The turn of the conversation that message `id` is, or is a part of. */
  turnOf(id: string): string | undefined
  /** Puts under a turn what a persistent room saved of it, in place of what it said before. */
  note(turn: string, note: HTMLElement): void
  /** Finishes an OpenRouter sign-in that came back with `code`. */
  signedIn(code: string): void
}
