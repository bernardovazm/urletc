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
  /** The channel is being read from here on. Its number is what others know it by. */
  | { t: 'in'; room?: string }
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
  const tags = tagsOf(tagText)
  if (kind === 'ROOMSTATE' || kind === '366') return /^\d{1,20}$/.test(tags.get('room-id') ?? '') ? { t: 'in', room: tags.get('room-id') } : { t: 'in' }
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

// --- What other services add to it ---
// Anyone can put an emote into a channel's list there, so nothing of an answer is used as it came: the
// address of a picture is made here from its id.

/** An emote written as its name alone, by nobody's mark in the message. */
export interface Added {
  name: string
  /** Its picture, and the same twice as large. */
  src: [string, string?]
  /** Where it moves, the picture that does not. */
  still?: [string, string?]
  /** There for one that lies over the emote before it. */
  over?: true
}
type Said = Record<string, unknown>
const MAX_ADDED = 5_000 // of one list
const thing = (x: unknown): Said => (x && typeof x === 'object' ? (x as Said) : {})
const list = (x: unknown): Said[] => (Array.isArray(x) ? x.slice(0, MAX_ADDED).map(thing) : [])
const nameOf = (x: unknown): string => (typeof x === 'string' && /^\S{1,100}$/.test(x) ? x : '')
const idOf = (x: unknown): string => (/^[A-Za-z0-9]{1,40}$/.test(String(x)) ? String(x) : '')

/** BetterTTV marks none of those that lie over another. */
const BTTV_OVER = new Set(['SoSnowy', 'IceCold', 'SantaHat', 'TopHat', 'ReinDeer', 'CandyCane', 'cvMask', 'cvHazmat'])
/** Its list for all is an array, and a channel's has two. Those that only change the next one are left as text. */
export function bttvEmotes(said: unknown): Added[] {
  const at = (id: string, kind = '') => [1, 2].map((n) => `https://cdn.betterttv.net/emote/${id}/${kind}${n}x.webp`) as [string, string]
  return [...list(said), ...list(thing(said).channelEmotes), ...list(thing(said).sharedEmotes)].flatMap((x) => {
    const [id, name] = [idOf(x.id), nameOf(x.code)]
    if (!id || !name || x.modifier === true) return []
    return [{ name, src: at(id), ...(x.animated === true ? { still: at(id, 'static/') } : {}), ...(Array.isArray(said) && BTTV_OVER.has(name) ? { over: true as const } : {}) }]
  })
}

/** Sets by number, of which those for all name the ones everybody has. */
export function ffzEmotes(said: unknown): Added[] {
  const { sets, default_sets: forAll } = thing(said)
  return Object.entries(thing(sets)).flatMap(([number, set]) => {
    if (Array.isArray(forAll) && !forAll.map(String).includes(number)) return []
    return list(thing(set).emoticons).flatMap((x) => {
      const [id, name] = [idOf(x.id), nameOf(x.name)]
      if (!id || !name || x.modifier === true) return []
      const at = (kind: string, sizes: unknown): [string, string?] => {
        const one = `https://cdn.frankerfacez.com/emote/${id}/${kind}1`
        return thing(sizes)['2'] ? [one, `https://cdn.frankerfacez.com/emote/${id}/${kind}2`] : [one]
      }
      const still = at('', x.urls)
      return [x.animated ? { name, src: at('animated/', x.animated), still } : { name, src: still }]
    })
  })
}

const SEVEN_OVER = 1 << 8
/** Its own marks for sexual ones and for rapid flashing, which can bring on a seizure. */
const SEVEN_KEPT_OUT = (1 << 16) | (1 << 17)
/** A set, or a channel with its set in it. One it does not list itself stays text too. */
export function sevenEmotes(said: unknown): Added[] {
  return list(thing(said).emotes ?? thing(thing(said).emote_set).emotes).flatMap((x) => {
    const data = thing(x.data)
    const [id, name, flags] = [idOf(x.id), nameOf(x.name), Number(data.flags) || 0]
    if (!id || !name || data.listed === false || flags & SEVEN_KEPT_OUT) return []
    const at = (kind = '') => [1, 2].map((n) => `https://cdn.7tv.app/emote/${id}/${n}x${kind}.webp`) as [string, string]
    return [{ name, src: at(), ...(data.animated === true ? { still: at('_static') } : {}), ...(flags & SEVEN_OVER || Number(x.flags) & 1 ? { over: true as const } : {}) }]
  })
}

/** A piece of text in turn with the added emotes in it, which are words of their own. */
export function withAdded(text: string, added: Map<string, Added>): (string | Added)[] {
  if (!added.size) return text ? [text] : []
  const out: (string | Added)[] = []
  for (const word of text.split(/(\s+)/)) {
    const hit = added.get(word)
    const last = out.at(-1)
    if (hit) out.push(hit)
    else if (typeof last === 'string') out[out.length - 1] = last + word
    else if (word) out.push(word)
  }
  return out
}
