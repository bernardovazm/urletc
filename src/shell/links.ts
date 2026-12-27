// Addresses in what somebody wrote, as links that open in a new tab once that is confirmed
// (open-link.ts, ARCHITECTURE 6). What shows is the address itself, and one that would read as another
// site than the one it leads to stays text.

import { carriesKeyLink } from '../core/key-links'
import { el } from './ui'

/** A link to `href` in a new tab, which learns nothing of this page. */
export const newTab = (href: string, text = href): HTMLElement => el('a', { href, target: '_blank', rel: 'noopener noreferrer', dir: 'ltr', 'data-said': '', text })

// What ends an address and shows that it does: spaces, quotes and pictures, so an emoji typed right
// after one is no part of it. A carriage return takes no room on the screen and is not among them.
const GAPS = String.raw`\t\n \u00a0\u3000<>"“”«»\x60\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}`
const GAP = new RegExp(`[${GAPS}]`, 'u')
const RUN = new RegExp(`[^${GAPS}]+`, 'gu')
// Characters that show nothing, or a gap too thin to see, or turn the text around. An address ends at
// one, and nothing after it in the same run is a link, or two of them would read as one.
const UNSEEN = /[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]/u
const SEEN = /[^\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]/u

const FULL = /https?:\/\//gi
/** The rest of a full address up to its path, with any user name. */
const HOST = /[^/?#,;()[\]{}]*/y
// As people type them: any name after www., one with an ending that is hardly anything else, or one of
// the short forms with something after it. "src/main.ts", "asp.NET" and "it works.me too" are none.
// What follows is a path, or the end of a sentence.
const NAME = String.raw`(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+`
const BARE = new RegExp(
  String.raw`(?:[wW]{3}\.${NAME}\p{L}{2,}|${NAME}(?:(?:com|net|org|gov|edu)(?:\.[a-z]{2})?|app|dev|io|tv|gg|br|uk|COM(?:\.BR)?|(?:NET|ORG|GOV)\.BR)|${NAME}(?:me|be|ly|co|to|ai|link|page|site|pt|es|us)(?=/[^/]))(?::\d{2,5})?(?=[/?#,;)\]}]|[.:!?'’*…]*(?:$|[,;)\]}]))`,
  'uy',
)
const OPENERS = /[([{'‘*,;]*/y
/** What people put right before an address: "Site:", "1)", a dash or a dot of a list. */
const LABEL = /\p{L}+:|\d+[).]|[-–—•→]+/uy
const OPENER: Record<string, string> = { ')': '(', ']': '[', '}': '{' }

const matchAt = (re: RegExp, s: string, at: number): number => {
  re.lastIndex = at
  return re.exec(s)?.[0].length ?? 0
}

/** Where the address that starts at `from` in `s` ends, its host being over at `path`. It ends at
 *  another address after a comma and at a bracket it did not open: those of
 *  https://en.wikipedia.org/wiki/Go_(game) are its own. The end of a sentence is not part of it. */
function endOf(s: string, from: number, path: number): number {
  let end = path
  if ('/?#'.includes(s[path] ?? ' ')) {
    const open: Record<string, number> = { '(': 0, '[': 0, '{': 0 }
    for (; end < s.length; end++) {
      const c = s[end]
      if (c in open) open[c]++
      else if (OPENER[c] && open[OPENER[c]]-- === 0) break
      else if ((c === ',' || c === ';') && /^https?:\/\//i.test(s.slice(end + 1, end + 9))) break
    }
  }
  while (end > from && ".,;:!?'’*…".includes(s[end - 1])) end--
  return end
}

/** Where an address leads, or null for one that is not followed from a message. The host has to be the
 *  one that is read there: letters of western European languages, digits, dots and hyphens, so nothing
 *  that passes for a slash or for a letter of another alphabet, no capital I in the place of an l or the
 *  other way round, and no user name before it, which is where another site's name would go. (A browser copies a host in
 *  another alphabet in its plain form, xn--...) Nor is a link to this app that pairs devices or opens a
 *  persistent room or a terminal: those have buttons of their own where following them is offered. */
export function follow(address: string): string | null {
  const typed = /^https?:\/\/([^/?#:\\]*)/i.exec(address)?.[1] ?? ''
  const host = typed.slice(0, 254).normalize('NFC').toLowerCase()
  if (typed.length > 253 || !/^[a-zß-öø-ÿ\d._-]+$/.test(host) || /^https?$/.test(host) || /[a-z]I|(?:^|\.)(?:l[A-Z]|Ii)/.test(typed)) return null
  let u: URL
  try {
    u = new URL(address)
  } catch {
    return null
  }
  if (/^[ -~]*$/.test(host) ? u.hostname !== host : !u.hostname.includes('xn--')) return null
  if (u.username || u.password || carriesKeyLink(address) || carriesKeyLink(u.hash.replaceAll('-', '')) || /^#\/(?:shell|pair|r|v)(?:[/?]|$)/i.test(u.hash)) return null
  return u.href
}

/** The addresses in `text`: where each starts, how it reads there and where it leads. */
export function addresses(text: string): { at: number; shown: string; href: string }[] {
  const out: { at: number; shown: string; href: string }[] = []
  for (const { 0: whole, index } of text.matchAll(RUN)) {
    let at = 0
    for (let c; (c = whole.codePointAt(at)) !== undefined && UNSEEN.test(String.fromCodePoint(c));) at += c > 0xffff ? 2 : 1
    const unseen = whole.slice(at).search(UNSEEN)
    const s = unseen < 0 ? whole : whole.slice(0, at + unseen)
    let full = -1
    // Each turn goes past what it looked at, so a long run is read once. After an address that is
    // refused the rest of the run stays text as well: it would read as the end of that one.
    for (let bare = true; at < s.length; bare = s[at] === ',' || s[at] === ';') {
      if (full < at) {
        FULL.lastIndex = at
        full = FULL.exec(s)?.index ?? Infinity
      }
      let from = at + matchAt(OPENERS, s, at)
      let host = 0
      if (bare && from < full) {
        host = matchAt(BARE, s, from)
        const label = host ? 0 : matchAt(LABEL, s, from)
        if (label && from + label < full) host = matchAt(BARE, s, (from += label))
      }
      if (!host) from = full
      if (from >= s.length) break
      const path = host ? from + host : from + matchAt(/https?:\/\//iy, s, from)
      const end = Math.max(endOf(s, from, host ? path : path + matchAt(HOST, s, path)), from + 1)
      const shown = s.slice(from, end)
      const href = follow(host ? `https://${shown}` : shown)
      if (!href) break
      out.push({ at: index + from, shown, href })
      at = end
    }
  }
  return out
}

/** For text that is read in pieces: whether an address that comes next in it would read as one with
 *  something before it. `add` takes each piece as it shows. `ends`: where the piece ends is not seen
 *  (bold, code) or it is an address that was refused, so an address in it runs on into what follows. */
export function before(): { add(piece: string, ends?: boolean): void; readonly shut: boolean } {
  let seen = false
  let shut = false
  return {
    add(piece, ends) {
      const runs = piece.split(GAP)
      const run = runs.pop() ?? ''
      if (runs.length) seen = shut = false
      const first = seen ? 0 : run.search(SEEN)
      if (first >= 0) {
        seen = true
        if (UNSEEN.test(run.slice(first))) shut = true
      }
      if (ends && (/https?:\/\//i.test(run) || addresses(run).length)) shut = true
    },
    get shut() {
      return shut
    },
  }
}

/** `text` with its addresses as links. Read back as text it is the same, letter by letter. */
export function linked(text: string): (Node | string)[] {
  const out: (Node | string)[] = []
  let last = 0
  for (const { at, shown, href } of addresses(text)) {
    if (at > last) out.push(text.slice(last, at))
    out.push(newTab(href, shown))
    last = at + shown.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}
