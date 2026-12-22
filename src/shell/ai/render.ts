// An answer's text as DOM: paragraphs, headings, lists, inline code, bold and links, built as
// elements and text nodes (Trusted Types forbids HTML from strings), and its fenced code
// blocks handed to the caller, which turns shell blocks into commands to run.

import { el } from '../ui'

export type Part = { kind: 'text'; text: string } | { kind: 'code'; lang: string; code: string; closed: boolean }

/** `text` split at its fenced code blocks. A block still streaming is not `closed`. */
export function parts(text: string): Part[] {
  const out: Part[] = []
  const lines = text.split('\n')
  let buf: string[] = []
  let fence: { mark: string; lang: string; body: string[] } | null = null
  const flushText = () => {
    if (buf.join('').trim()) out.push({ kind: 'text', text: buf.join('\n') })
    buf = []
  }
  for (const line of lines) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)
      if (close && close[1][0] === fence.mark[0] && close[1].length >= fence.mark.length) {
        out.push({ kind: 'code', lang: fence.lang, code: fence.body.join('\n'), closed: true })
        fence = null
      } else fence.body.push(line)
      continue
    }
    const open = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/.exec(line)
    if (open) {
      flushText()
      fence = { mark: open[1], lang: open[2].toLowerCase(), body: [] }
    } else buf.push(line)
  }
  if (fence) out.push({ kind: 'code', lang: fence.lang, code: fence.body.join('\n'), closed: false })
  else flushText()
  return out
}

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*|__[^_\n]+__)|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()"']+[^\s<>()"'.,;:!?])/g

function inline(text: string): (Node | string)[] {
  const out: (Node | string)[] = []
  let last = 0
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index))
    if (m[1]) out.push(el('code', { text: m[1].slice(1, -1) }))
    else if (m[2]) out.push(el('strong', { text: m[2].slice(2, -2) }))
    else {
      // The address is what shows, so a link's text cannot pass for somewhere else.
      const href = m[4] ?? m[5]
      if (m[3]) out.push(`${m[3]} (`)
      out.push(el('a', { href, target: '_blank', rel: 'noopener noreferrer', text: href }))
      if (m[3]) out.push(')')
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

const UNIX = new Set(['sh', 'bash', 'shell', 'zsh', 'console', 'shellsession', 'fish', 'ksh'])
const WINDOWS = new Set(['powershell', 'pwsh', 'ps1', 'ps', 'cmd', 'bat', 'batch'])

/** Whether a block tagged `lang` is a command, and for which family. Untagged blocks count:
 *  pasted replies often lose their tag. */
export function commandFamily(lang: string): 'unix' | 'windows' | 'any' | null {
  if (UNIX.has(lang)) return 'unix'
  if (WINDOWS.has(lang)) return 'windows'
  return lang ? null : 'any'
}

/** A block as the command it holds: prompts of a console transcript dropped, and its output
 *  lines with them. */
export function commandText(lang: string, code: string): string {
  const lines = code.replace(/\s+$/, '').split('\n')
  if (lang === 'console' || lang === 'shellsession' || lines.some((l) => /^\$ /.test(l))) {
    const cmds = lines.filter((l) => /^\$ /.test(l)).map((l) => l.slice(2))
    if (cmds.length) return cmds.join('\n')
  }
  const ps = lines.filter((l) => /^PS [^>\n]*> /.test(l))
  if (ps.length) return ps.map((l) => l.replace(/^PS [^>\n]*> /, '')).join('\n')
  return lines.join('\n')
}
