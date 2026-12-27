// What the AI chat reads of the page (ARCHITECTURE 4.6), by source, and the text it makes of
// them for a message.

import { t } from '../../core/i18n'
import { openScreens } from '../../term/screens'
import type { ShellAgent } from '../../term/shells'
import { clip, readCard, redact, stripAnsi, wrap, type Section } from './context'
import { plainPart } from './plain'
import type { AiHost } from './types'

export type SourceId = 'cards' | 'people' | 'computers' | 'memory' | 'nearby' | 'clipboard' | 'history' | 'terminals'
// Other people's nearby messages, the clipboard and its history, and what terminals show can
// hold anything, passwords included: each is sent only once switched on.
export const SOURCE_DEFAULTS: Record<SourceId, boolean> = {
  cards: true,
  people: true,
  computers: true,
  memory: true,
  nearby: false,
  clipboard: false,
  history: false,
  terminals: false,
}
export const SOURCE_IDS = Object.keys(SOURCE_DEFAULTS) as SourceId[]

export const SOURCE_LABEL: Record<SourceId, () => string> = {
  cards: () => t('Cards'),
  people: () => t('Room'),
  computers: () => t('Computers'),
  memory: () => t('Memory'),
  nearby: () => t('Nearby messages'),
  clipboard: () => t('Clipboard'),
  history: () => t('Clipboard history'),
  terminals: () => t('Terminal screens'),
}
export const SOURCE_TITLE: Record<SourceId, () => string> = {
  cards: () => t('The tool cards, files and messages in the feed'),
  people: () => t('The kind of room and the names in it, never its code'),
  computers: () => t("The computers in the room's Shells, by name and system"),
  memory: () => t('What earlier chats in this room kept for the next ones. Off, nothing is added either.'),
  nearby: () => t('Messages from people nearby or online, who are not in your room'),
  clipboard: () => t('What is on the clipboard when you send'),
  history: () => t("The Clipboard tool's history on this device"),
  terminals: () => t('What the terminals open in this page show'),
}

export const OS_NAME: Record<string, string> = { linux: 'Linux', windows: 'Windows', darwin: 'macOS' } // i18n-ignore product names

/** A computer's name, with the start of its id when another in the room has the same one. */
export const shownName = (c: ShellAgent, all: ShellAgent[]): string => (all.some((x) => x.id !== c.id && x.name === c.name) ? `${c.name} · ${c.id.slice(0, 8)}` : c.name)

function pageLine(): string {
  const ua = (navigator as { userAgentData?: { platform?: string; brands?: { brand: string; version: string }[] } }).userAgentData
  const browser = ua?.brands?.find((b) => !/Not.?A.?Brand|Chromium/i.test(b.brand)) ?? ua?.brands?.[0]
  const device = ua ? `${browser ? `${browser.brand} ${browser.version}` : 'browser'} on ${ua.platform ?? 'unknown'}` : navigator.userAgent
  const installed = matchMedia('(display-mode: standalone)').matches ? 'installed app' : 'browser tab'
  return `urletc in a ${installed}; ${device}; ${innerWidth}x${innerHeight}; ${navigator.onLine ? 'online' : 'offline'}.`
}

/** The page as tagged blocks, or in plain words with `plain`, newest cards first within `budget`
 *  characters, and how many secrets were left out. `lasting` is what of it a later chat reads too.
 *  `clipboard` was read inside the click that sent, where every browser allows it. */
export async function gather(o: {
  host: AiHost
  on: Record<SourceId, boolean>
  computers: ShellAgent[]
  /** Those of them that run commands. */
  runners: ShellAgent[]
  selected: string
  key: string
  budget: number
  clipboard: Promise<string | null> | null
  plain: boolean
}): Promise<{ parts: string[]; lasting: string; hidden: number }> {
  const { host, on, computers, runners, plain } = o
  const say = plain ? plainPart : wrap
  const codes = host.codes()
  let hidden = 0
  const clean = (s: string) => {
    const r = redact(s, codes, o.key ? [o.key] : [])
    hidden += r.hidden
    return r.text
  }
  const fixed: Section[] = [{ tag: 'page', body: pageLine() }]
  if (on.people) fixed.push({ tag: 'room', body: clean(plain ? host.names().join(', ') : host.people()) })
  if (on.computers && computers.length)
    fixed.push({
      tag: 'computers',
      body: computers
        .map((c) =>
          plain
            ? `${shownName(c, computers)} (${OS_NAME[c.os] ?? c.os})`
            : `${shownName(c, computers)} (${OS_NAME[c.os] ?? c.os}${runners.some((x) => x.id === c.id) ? '' : ', runs no commands now'}${c.ask ? ', asks before each device' : ''}${c.pw ? ', password' : ''})${c.id === o.selected ? ' [selected]' : ''}`,
        )
        .join('\n'),
    })
  // Cleaned before it is cut, or half a key at the cut would no longer look like one. The
  // first cut is only for size: what it leaves in the middle goes with the second.
  const cleanTo = (s: string, max: number) => clip(clean(clip(s, max * 40)), max)
  if (on.clipboard && o.clipboard) {
    const text = await o.clipboard
    if (text?.trim()) fixed.push({ tag: 'clipboard', body: cleanTo(text, 4000) })
  }
  if (on.history) {
    const { loadHistory } = await import('../../tools/clipboard/history')
    const items = (await loadHistory().catch(() => [])).filter((h) => h.kind !== 'image').slice(0, 20)
    if (items.length) fixed.push({ tag: 'clipboard_history', body: items.map((h) => `- ${plain ? '' : `${new Date(h.ts).toISOString()}: `}${cleanTo(h.text, 400)}`).join('\n') })
  }
  if (on.terminals) for (const s of openScreens) fixed.push({ tag: 'terminal', attrs: { computer: s.name }, body: cleanTo(stripAnsi(s.read()), 6000) })
  let room = o.budget - fixed.reduce((n, s) => n + s.body.length + 40, 0)
  const feed: string[] = []
  let left = 0
  if (on.cards || on.nearby) {
    const items = host.feed()
    for (let i = items.length - 1; i >= 0; i--) {
      const f = items[i]
      let s: Section | null = null
      if (f.kind === 'line') s = on.cards && !plain ? { tag: 'line', body: f.text } : null
      else if (f.kind === 'message') {
        const third = f.tier === 'nearby' || f.tier === 'presence'
        if (third ? on.nearby : on.cards) s = { tag: 'message', attrs: { from: f.from, ...(f.tier ? { where: f.tier } : {}) }, body: f.text }
      } else if (on.cards) {
        let body = f.text
        if (f.read) body = (await Promise.resolve(f.read()).catch(() => null)) ?? ''
        else if (f.body) body = readCard(f.body)
        if (body.trim()) s = { tag: 'card', attrs: { title: f.title }, body }
      }
      if (!s) continue
      const text = say({ ...s, body: cleanTo(s.body, 4000) })
      if (text.length > room) {
        left = i + 1
        break
      }
      room -= text.length
      feed.unshift(text)
    }
  }
  const out = fixed.map(say)
  if (left) out.push(plain ? t('Older things on my page are left out, for length.') : `<note>${left} older feed items were left out for length.</note>`)
  out.push(...feed)
  const passing = ['clipboard', 'clipboard_history', 'terminal']
  const lasting = [...fixed.filter((s) => !passing.includes(s.tag)).map((s) => s.body), ...feed].join('\n\n')
  return { parts: out.filter(Boolean), lasting, hidden }
}
