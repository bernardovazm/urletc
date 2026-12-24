// What the console hands the AI chat (chat.ts): the page as it is now, read when a message is
// sent, the feed its answers go into, and the room its computers are in. Types only, so
// console.ts imports nothing of the chat until it is turned on.

import type { RoomCaps } from '../registry'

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
  text?: Promise<string>
}

export interface AiHost {
  /** The feed without this chat's own items. */
  feed(): FeedItem[]
  /** The room and the people in it, as plain lines, never a code. */
  people(): string
  /** Every room code this page knows: none may reach a model or leave in command output. */
  codes(): string[]
  /** The code room whose computers answer and run commands. */
  room: RoomCaps
  relayOnly: boolean
  offline(): boolean
  /** Puts a node at the end of the feed. `text` is what its Copy button copies, and `gone` runs
   *  when the person removes it. A line about the page (`sys`) is shown below what is there,
   *  and comes into view when it was `asked` for. */
  add(node: HTMLElement, o?: { text?: () => string; gone?: () => void; asked?: boolean }): void
  /** Takes a node added before off the feed, without `gone`. */
  take(node: HTMLElement): void
  /** Runs a change that can alter the feed's height, keeping its end in view if it was. */
  keepEnd(change: () => void): void
  /** The chat became busy or free, or answers from somewhere else. */
  changed(): void
  /** Says something to a screen reader: the feed is not read out by itself. */
  announce(text: string): void
  /** Turns the chat off. */
  close(): void
}

export interface AiChat {
  /** The bar over the message box while the chat is on. */
  bar: HTMLElement
  /** Turns it on, and settles once it takes questions. */
  open(soon: boolean): Promise<void>
  closed(): void
  /** Asks. false when it takes nothing now: it is still opening, or an answer is being written. */
  send(text: string, files: Attachment[]): boolean
  /** Something is being typed, so an answer will be wanted. */
  typing(): void
  busy(): boolean
  stop(): void
  /** Who answers, for the message box. */
  who(): string
  /** Finishes an OpenRouter sign-in that came back with `code`. */
  signedIn(code: string): void
}
