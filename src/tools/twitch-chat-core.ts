// Reading the chat of a Twitch channel (ARCHITECTURE 4.7): the lines its chat server sends, which speaks
// IRC with tags, and what each one asks for. Everything in them was written by strangers.

export interface Emote {
  id: string
  /** Where its name stands in the text, in characters as Twitch counts them: whole code points. */
  from: number
  to: number
}
export type Heard =
  | { t: 'says'; id: string; user: string; name: string; color: string; text: string; emotes: Emote[]; action: boolean }
  /** One line taken out, all of one person's, or all there is. */
  | { t: 'gone'; id?: string; user?: string }
  /** The channel is being read from here on. */
  | { t: 'in' }
  | { t: 'ping'; said: string }
  /** The server is about to close. */
  | { t: 'leave' }

const MAX_TEXT = 1_000
const MAX_EMOTES = 100
const LINE = /^(?:@(\S+) +)?(?::(\S+) +)?([A-Z]+|\d{3})(?: +(.*))?$/
const ACTION = '\u0001ACTION '
const ESCAPES: Record<string, string> = { ':': ';', s: ' ', r: ' ', n: ' ', '\\': '\\' }

function tagsOf(text = ''): Map<string, string> {
  const out = new Map<string, string>()
  for (const one of text.split(';')) {
    const at = one.indexOf('=')
    if (at > 0)
      out.set(
        one.slice(0, at),
        one.slice(at + 1).replace(/\\(.?)/g, (_, c: string) => ESCAPES[c] ?? c),
      )
  }
  return out
}

/** "25:0-4,12-16/1902:6-10", in the order of the text and with none over another. */
export function emotesOf(tag = ''): Emote[] {
  const all: Emote[] = []
  for (const one of tag.split('/')) {
    const [id, places = ''] = one.split(':')
    if (!/^[A-Za-z0-9_]{1,80}$/.test(id)) continue
    for (const place of places.split(',')) {
      const m = /^(\d{1,4})-(\d{1,4})$/.exec(place)
      if (m && Number(m[1]) <= Number(m[2]) && all.length < MAX_EMOTES) all.push({ id, from: Number(m[1]), to: Number(m[2]) })
    }
  }
  all.sort((a, b) => a.from - b.from)
  return all.filter((x, i) => !i || x.from > all[i - 1].to)
}

/** What one line of the server says, or null for what a reader has no use for. */
export function heardOf(line: string): Heard | null {
  const m = LINE.exec(line)
  if (!m) return null
  const [, tagText, from = '', kind, rest = ''] = m
  const colon = rest.startsWith(':') ? 0 : rest.indexOf(' :')
  const last = colon < 0 ? '' : rest.slice(colon + (colon ? 2 : 1))
  if (kind === 'PING') return { t: 'ping', said: last }
  if (kind === 'RECONNECT') return { t: 'leave' }
  if (kind === 'ROOMSTATE' || kind === '366') return { t: 'in' }
  const tags = tagsOf(tagText)
  if (kind === 'CLEARMSG') return tags.get('target-msg-id') ? { t: 'gone', id: tags.get('target-msg-id') } : null
  if (kind === 'CLEARCHAT') return last ? { t: 'gone', user: last.toLowerCase() } : { t: 'gone' }
  if (kind !== 'PRIVMSG' || !last) return null
  const user = from.split('!')[0].toLowerCase()
  // "/me waves" arrives wrapped in marks.
  const does = last.startsWith(ACTION)
  const color = tags.get('color') ?? ''
  return {
    t: 'says',
    id: tags.get('id') ?? '',
    user,
    name: tags.get('display-name')?.trim().slice(0, 50) || user,
    color: /^#[0-9a-f]{6}$/i.test(color) ? color : '',
    text: (does ? last.slice(ACTION.length).replaceAll('\u0001', '') : last).slice(0, MAX_TEXT),
    emotes: emotesOf(tags.get('emotes')),
    action: does,
  }
}

/** The text in turn with its emotes, each with the name that stands for it. */
export function partsOf(text: string, emotes: Emote[]): (string | { id: string; name: string })[] {
  const chars = [...text]
  const out: (string | { id: string; name: string })[] = []
  let at = 0
  for (const { id, from, to } of emotes) {
    if (to >= chars.length) break
    if (from > at) out.push(chars.slice(at, from).join(''))
    out.push({ id, name: chars.slice(from, to + 1).join('') })
    at = to + 1
  }
  if (at < chars.length) out.push(chars.slice(at).join(''))
  return out
}
