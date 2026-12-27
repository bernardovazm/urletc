// An answer's text as DOM: paragraphs, headings, lists, inline code, bold and links, built as
// elements and text nodes (Trusted Types forbids HTML from strings), and its fenced code
// blocks handed to the caller, which turns shell blocks into commands to run. A page that gets
// someone else's answer (console.ts) shows it with this alone, and nothing in it runs.

import { Copy } from 'lucide'
import { t } from '../../core/i18n'
import { icon } from '../icons'
import { before, follow, newTab } from '../links'
import { button, copyText, el } from '../ui'

export type Part = { kind: 'text'; text: string } | { kind: 'code'; lang: string; code: string; closed: boolean }

/** `text` split at its fenced code blocks, those indented under a list item included, whose
 *  lines lose that indent. Characters that turn text around go too: code has to read as what it
 *  does. A block still streaming is not `closed`. */
export const parts = (text: string): Part[] => ranges(text).map(({ part }) => part)

/** `text` without the lines of the code blocks that `are`, asked from the first to the `last`. */
export function without(text: string, are: (p: Part & { kind: 'code' }, last: boolean) => boolean): string {
  const lines = text.split('\n')
  const all = ranges(text)
  const last = all.map(({ part }) => part.kind).lastIndexOf('code')
  const out = all.filter(({ part }, i) => part.kind === 'code' && are(part, i === last))
  for (const { from, to } of out.reverse()) lines.splice(from, to - from)
  return lines.join('\n')
}

/** The parts, each with the first of its lines and the one after its last. */
function ranges(text: string): Array<{ part: Part; from: number; to: number }> {
  const out: Array<{ part: Part; from: number; to: number }> = []
  const lines = text.split('\n')
  let buf: string[] = []
  let fence: { mark: string; lang: string; body: string[]; indent: RegExp; from: number } | null = null
  const flushText = (to: number) => {
    if (buf.join('').trim()) out.push({ part: { kind: 'text', text: buf.join('\n') }, from: to - buf.length, to })
    buf = []
  }
  for (const [i, line] of lines.entries()) {
    if (fence) {
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line)
      if (close && close[1][0] === fence.mark[0] && close[1].length >= fence.mark.length) {
        out.push({ part: { kind: 'code', lang: fence.lang, code: fence.body.join('\n'), closed: true }, from: fence.from, to: i + 1 })
        fence = null
      } else fence.body.push(line.replace(fence.indent, '').replace(/\p{Bidi_Control}/gu, ''))
      continue
    }
    const open = /^([ \t]*)(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/.exec(line)
    if (open) {
      flushText(i)
      fence = { mark: open[2], lang: open[3].toLowerCase(), body: [], indent: new RegExp(`^[ \\t]{0,${open[1].length}}`), from: i }
    } else buf.push(line)
  }
  if (fence) out.push({ part: { kind: 'code', lang: fence.lang, code: fence.body.join('\n'), closed: false }, from: fence.from, to: lines.length })
  else flushText(lines.length)
  return out
}

// An address ends before a character that shows nothing or turns the text around: it is there to
// be read.
const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*|__[^_\n]+__)|\[([^\]\n]+)\]\((https?:\/\/[^\s)\p{Cf}]+)\)|(https?:\/\/[^\s<>()"'\p{Cf}]+[^\s<>()"'.,;:!?\p{Cf}])/gu

function inline(text: string): (Node | string)[] {
  const out: (Node | string)[] = []
  const shown = before()
  const plain = (s: string) => {
    out.push(s)
    shown.add(s)
  }
  let last = 0
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) plain(text.slice(last, m.index))
    const marked = m[1]?.slice(1, -1) ?? m[2]?.slice(2, -2)
    if (marked) {
      out.push(el(m[1] ? 'code' : 'strong', { text: marked }))
      shown.add(marked, true)
    } else {
      // The address is what shows, so a link's text cannot pass for somewhere else.
      const href = m[4] ?? m[5]
      if (m[3]) plain(`${m[3]} (`)
      const to = shown.shut ? null : follow(href)
      out.push(to ? newTab(to, href) : href)
      shown.add(href, !to)
      if (m[3]) plain(')')
    }
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

/** Prose as paragraphs, with headings and list items on lines of their own. */
export function prose(text: string): HTMLElement {
  const box = el('div', { class: 'ai-prose' })
  for (const para of text.trim().split(/\n\s*\n/)) {
    const lines = para.split('\n').filter((l) => l.trim())
    if (!lines.length) continue
    const heading = lines.length === 1 ? /^#{1,6}\s+(.*)$/.exec(lines[0].trim()) : null
    if (heading) {
      box.append(el('p', { class: 'ai-h' }, inline(heading[1].replace(/\*\*/g, ''))))
      continue
    }
    const p = el('p')
    lines.forEach((l, i) => {
      if (i) p.append(el('br'))
      const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(l)
      if (item) p.append(`${item[1]}${/\d/.test(item[2]) ? item[2] : '•'} `, ...inline(item[3]))
      else p.append(...inline(l.replace(/^#{1,6}\s+/, '')))
    })
    box.append(p)
  }
  return box
}

/** A block of code to read or copy. */
export const codeBox = (code: string): HTMLElement =>
  el('div', { class: 'ai-block' }, [el('pre', { class: 'ai-code', text: code }), button(icon(Copy), () => void copyText(code), 'icon sm ai-copy', t('Copy'))])

/** An answer's first words as they read in it, for the line it folds to. */
export const firstWords = (text: string): string =>
  (text.split('\n').find((l) => l.trim() && !/^\s*(?:`{3,}|~{3,})/.test(l)) ?? '')
    .replace(/^\s*(?:(?:#{1,6}|>|[-*+])\s+)*/, '')
    .replace(INLINE, (all, code?: string, bold?: string, label?: string, href?: string) => code?.slice(1, -1) ?? bold?.slice(2, -2) ?? (label ? `${label} (${href})` : all))
    .slice(0, 160)

/** An answer to read: nothing in it runs. */
export const answerParts = (text: string): HTMLElement[] => parts(text).map((p) => (p.kind === 'text' ? prose(p.text) : codeBox(p.code)))

/** `text` in at most `most` pieces of at most `max` characters, cut at the ends of lines. A code
 *  block cut in two is closed in one piece and opened again in the next. */
export function pieces(text: string, max: number, most: number): string[] {
  const out: string[] = []
  let lines: string[] = []
  let size = 0
  let fence: { open: string; mark: string } | null = null
  const add = (line: string) => {
    lines.push(line)
    size += line.length + 1
  }
  const cut = () => {
    out.push([...lines, ...(fence ? [fence.mark] : [])].join('\n'))
    lines = []
    size = 0
    if (fence) add(fence.open)
  }
  const room = max - 100 // what a fence closed and opened again takes
  for (const line of text.split('\n')) {
    let rest = line
    do {
      // Never between the two halves of one character.
      const n = rest.length > room && /[\uD800-\uDBFF]/.test(rest[room - 1]) ? room - 1 : room
      if (lines.length && size + Math.min(rest.length, n) > room) cut()
      add(rest.slice(0, n))
      rest = rest.slice(n)
    } while (rest)
    const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
    if (mark && !fence) fence = { open: line.slice(0, 40), mark: mark[1].slice(0, 20) }
    else if (mark && fence && mark[1][0] === fence.mark[0] && mark[1].length >= fence.mark.length && !mark[2].trim()) fence = null
  }
  out.push(lines.join('\n'))
  const all = out.filter((p) => p.trim())
  return all.length > most ? [...all.slice(0, most - 1), `${all[most - 1]}\n…`] : all
}

const UNIX = new Set(['sh', 'bash', 'shell', 'zsh', 'console', 'shellsession', 'fish', 'ksh'])
const WINDOWS = new Set(['powershell', 'pwsh', 'ps1', 'ps', 'cmd', 'bat', 'batch'])

/** Whether a block tagged `lang` is a command, and for which family. Untagged blocks count:
 *  pasted replies often lose their tag. */
export function commandFamily(lang: string): 'unix' | 'windows' | 'any' | null {
  if (UNIX.has(lang)) return 'unix'
  if (WINDOWS.has(lang)) return 'windows'
  return lang ? null : 'any'
}

const UNIX_PROMPT = /^(?:[\w.-]+@[^\s$#]+[^$#\n]*)?\$ /
// In a block tagged as a transcript: `$ `, or a user and host before `#` or `%`. A bare `# ` is
// a root prompt only where no line has one of those; beside them it is a comment.
const HOST_PROMPT = /^(?:[\w.-]+@[^\s$#%]+[^$#%\n]*[$#%]|\$) /
const BARE_PROMPT = /^[#%] /
const PS_PROMPT = /^PS [^>\n]*> /

/** A block as the command it holds. A console transcript, told by a prompt on its first line,
 *  gives the lines after its prompts, with the ones that continue them, and not its output. */
export function commandText(lang: string, code: string): string {
  const lines = code.replace(/\s+$/, '').split('\n')
  const told = lang === 'console' || lang === 'shellsession'
  const unix = !told ? UNIX_PROMPT : lines.some((l) => HOST_PROMPT.test(l)) ? HOST_PROMPT : BARE_PROMPT
  const first = lines.find((l) => l.trim() && (unix === BARE_PROMPT || !/^\s*#/.test(l))) ?? ''
  const prompt = [PS_PROMPT, unix].find((re) => re.test(first))
  if (!prompt) return lines.join('\n')
  const goesOn = prompt === PS_PROMPT ? /[`|{(,]\s*$/ : /(?:\\|\||&&)$/
  const out: string[] = []
  let open = false
  for (const l of lines) {
    if (prompt.test(l)) {
      out.push(l.replace(prompt, ''))
      open = true
    } else if (open && /^>>? /.test(l)) out.push(l.replace(/^>>? /, ''))
    else if (open && goesOn.test(out[out.length - 1])) out.push(l)
    else open = false
  }
  return out.join('\n')
}
