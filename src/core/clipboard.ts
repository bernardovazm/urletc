// Clipboard content detection + routing (ARCHITECTURE section 4.1). Detection only: the
// clipboard read itself goes through ToolContext.clipboard (permission-gated), so this
// module never touches navigator. Routes on ClipboardItem.types first; text heuristics
// apply only to text/plain, capped at the first 10 KB.

import { Braces, CodeXml, Image as ImageIcon, Link, Type, type IconNode } from 'lucide'
import { t } from './i18n'

export type DetectedKind = 'image' | 'html' | 'json' | 'url' | 'text'

export interface Detected {
  kind: DetectedKind
  mime: string
  text?: string
  blob?: Blob
}

/** Says that something was pasted on the page, to a Clipboard card already open. */
export const PASTED_EVENT = 'wt:pasted'
let pasted: Detected[] | null = null
/** Hands what was pasted to the Clipboard card: the open one, or the one about to open. */
export function handPasted(items: Detected[]): void {
  pasted = items
  window.dispatchEvent(new Event(PASTED_EVENT))
}
/** What was handed over and not taken yet. */
export function takePasted(): Detected[] | null {
  const items = pasted
  pasted = null
  return items
}

const TEXT_CAP = 10_240
const JSON_CAP = 2_000_000

export async function detectItems(items: ClipboardItem[]): Promise<Detected[]> {
  const out: Detected[] = []
  for (const item of items) {
    const imageType = item.types.find((t) => t.startsWith('image/'))
    if (imageType) {
      out.push({ kind: 'image', mime: imageType, blob: await item.getType(imageType) })
      continue
    }
    if (item.types.includes('text/html')) {
      out.push({ kind: 'html', mime: 'text/html', text: await (await item.getType('text/html')).text() })
      continue
    }
    if (item.types.includes('text/plain')) {
      out.push(...detectText(await (await item.getType('text/plain')).text()))
    }
  }
  return out
}

export function detectText(full: string): Detected[] {
  const t = full.trim()
  if (!t) return []
  if (isUrl(t)) return [{ kind: 'url', mime: 'text/plain', text: t }]
  if (isJson(t)) return [{ kind: 'json', mime: 'text/plain', text: full }]
  const head = t.slice(0, TEXT_CAP)
  if (/<([a-z][\w-]*)(\s[^>]*)?\/?>/i.test(head) && /<\/?[a-z]/i.test(head)) {
    return [{ kind: 'html', mime: 'text/plain', text: full }]
  }
  return [{ kind: 'text', mime: 'text/plain', text: full }]
}

/** What a paste holds: its images, else its text, which counts as HTML only where it came as such. */
export function detectPaste(dt: DataTransfer, files: File[]): Detected[] {
  const images = files.filter((f) => f.type.startsWith('image/'))
  if (images.length) return images.map((f) => ({ kind: 'image', mime: f.type, blob: f }))
  return detectText(dt.getData('text/plain') || dt.getData('text/html'))
}

/** Whether a focused element takes typed text. Checkboxes and buttons take focus too, and
 *  a paste made while one of those is focused has nowhere else to go, so they do not count. */
export function isTextField(n: Element | null): boolean {
  if (n instanceof HTMLTextAreaElement) return true
  if (n instanceof HTMLInputElement) return !/^(checkbox|radio|button|submit|reset|range|color|file|image|hidden)$/.test(n.type)
  return n instanceof HTMLElement && n.isContentEditable
}

function isUrl(s: string): boolean {
  if (/\s/.test(s)) return false
  try {
    const u = new URL(s)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

function isJson(s: string): boolean {
  if (!/^[[{]/.test(s) || s.length > JSON_CAP) return false
  try {
    JSON.parse(s)
    return true
  } catch {
    return false
  }
}

const KINDS: Record<DetectedKind, [() => string, IconNode]> = {
  image: [() => t('Image'), ImageIcon],
  html: [() => t('HTML'), CodeXml],
  json: [() => t('JSON'), Braces],
  url: [() => t('URL'), Link],
  text: [() => t('Text'), Type],
}

export const kindLabel = (kind: DetectedKind): string => KINDS[kind][0]()
export const kindIcon = (kind: DetectedKind): IconNode => KINDS[kind][1]
