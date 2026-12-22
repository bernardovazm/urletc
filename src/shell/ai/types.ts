// What the console hands the AI panel (panel.ts): the page as it is now, read when a message is
// sent, and the room the computers are listed from. Types only, so console.ts imports nothing
// of the panel until it opens.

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

export interface AiHost {
  feed(): FeedItem[]
  /** The room and the people in it, as plain lines, never a code. */
  people(): string
  /** Every room code this page knows: none may reach a model or leave in command output. */
  codes(): string[]
  /** The code room whose computers commands can run on. */
  room: RoomCaps
  relayOnly: boolean
  offline(): boolean
  /** Calls `fn` when the feed changes; returns the stop. */
  watchFeed(fn: () => void): () => void
  close(): void
}

export interface AiPanel {
  open(): void
  /** Finishes an OpenRouter sign-in that came back with `code`. */
  signedIn(code: string): void
}
