// Emotes as pictures among text, in Twitch's chat (twitch-chat.ts) and in the messages here
// (src/shell/emotes.ts).

import { linked } from '../shell/links'
import { el } from '../shell/ui'
import type { Added } from './twitch-chat-core'

const isCalm = matchMedia('(prefers-reduced-motion: reduce)')
/** The pictures to take of one: that which stands still where motion is to be spared. */
export const sourceOf = (x: Added): [string, string?] => (isCalm.matches && x.still) || x.src

export function picture(name: string, [src, twice]: [string, string?], more: { [k: string]: string } = {}): HTMLImageElement {
  return el('img', {
    referrerpolicy: 'no-referrer',
    decoding: 'async',
    alt: name,
    title: name,
    ...(twice ? { srcset: `${src} 1x, ${twice} 2x` } : {}),
    ...more,
    src,
  }) as HTMLImageElement
}
const TWITCH = 'https://static-cdn.jtvnw.net/emoticons/v2'
/** One of Twitch's own, by its number. */
export const twitchSource = (id: string): [string, string] =>
  ['1.0', '2.0'].map((size) => `${TWITCH}/${id}/${isCalm.matches ? 'static' : 'default'}/dark/${size}`) as [string, string]

export type Piece = string | { nodes: Node[]; over?: boolean }
/** Text and pictures in a row, each that goes over another laid on it. */
export function inLine(parts: Piece[]): (Node | string)[] {
  const out: (Node | string)[] = []
  let last: HTMLElement | null = null
  for (const p of parts) {
    if (typeof p === 'string') {
      if (p.trim()) last = null
      out.push(...linked(p))
    } else if (last && p.over) last.append(...p.nodes)
    else out.push((last = el('span', { class: 'emote' }, p.nodes)))
  }
  return out
}

/** The emotes of the Twitch channels whose chat is open on this page, by name. */
export const ofChannels = new Set<Map<string, Added>>()
