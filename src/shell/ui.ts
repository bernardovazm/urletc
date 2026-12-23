// Shared, framework-free UI primitives (ARCHITECTURE section 10). All DOM is built
// with createElement + textContent, never innerHTML from untrusted strings (Trusted
// Types is enforced via CSP). The only place HTML is parsed is src/tools/html-strip.ts,
// which reads back textContent from an inert DOMParser document. No HTML sanitizer is
// bundled, so no helper here may grow an HTML sink.

import { TriangleExclamationPoint } from 'lucide'
import { t } from '../core/i18n'
import { icon } from './icons'
import type { TrustTier } from './registry'

type Attrs = Record<string, unknown>

// These carry machine output: hashes, base64, JSON, diffs, OCR text, workshop source.
// html lang="en" makes the browser offer page translation to every other locale, and
// accepting it rewrites their text in place. Form fields are left out: translation leaves
// their values alone, and opting out would only keep placeholders untranslated. An
// explicit `translate` attr still wins, for a pre that holds prose.
const NO_TRANSLATE = new Set(['PRE', 'CODE', 'KBD', 'SAMP'])

/** Hyperscript helper. `text` sets textContent; `on*` adds a listener. */
export function el(tag: string, attrs: Attrs = {}, children: (Node | string)[] = []): HTMLElement {
  const node = document.createElement(tag)
  if (NO_TRANSLATE.has(node.tagName)) node.setAttribute('translate', 'no')
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue
    if (k === 'class') node.className = String(v)
    else if (k === 'text') node.textContent = String(v)
    else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v as EventListener)
    } else {
      node.setAttribute(k, String(v))
    }
  }
  for (const c of children) node.append(c)
  return node
}

/** A status line for something under way: a trailing "..." or "…" becomes three dots that
 *  light up one after another, so the line reads as waiting rather than stuck. The dots are
 *  drawn with opacity, so the text a test or a screen reader gets stays the same throughout;
 *  reduced motion leaves all three lit. Text without the ellipsis comes back as it is. */
export function waitingText(text: string): (Node | string)[] {
  const m = /(?:\.\.\.|…)$/.exec(text)
  if (!m) return text ? [text] : []
  const dots = el('span', { class: 'wait-dots' }, [el('span', { text: '.' }), el('span', { text: '.' }), el('span', { text: '.' })])
  return [text.slice(0, m.index), dots]
}

/** What a button shows: text, an icon (shell/icons.ts), or an icon and its text. */
export type Label = string | Node | (string | Node)[]

export function button(label: Label, onClick: () => void, cls = '', title?: string): HTMLElement {
  const b = el('button', { class: cls, onClick, title }, ([] as (string | Node)[]).concat(label))
  // An `icon` button, or one labelled by an icon alone, mirrors its title into an accessible
  // name: the icon is aria-hidden, so it would otherwise have none. Text buttons keep their
  // visible label as the accessible name (WCAG 2.5.3, label-in-name), and so does one built
  // empty and filled in later, like the code chip.
  if (title && (/\bicon\b/.test(cls) || (typeof label !== 'string' && !b.textContent?.trim()))) b.setAttribute('aria-label', title)
  return b
}

/** Replace what a button shows, for controls whose icon or text follows a state. */
export function setLabel(b: HTMLElement, label: Label): void {
  b.replaceChildren(...([] as (string | Node)[]).concat(label))
}

export function toast(message: string, ms = 2500): void {
  const host = document.getElementById('toasts')
  if (!host) return
  const t = el('div', { class: 'toast', text: message })
  host.append(t)
  window.setTimeout(() => t.remove(), ms)
}

/**
 * Write text to the clipboard and toast the outcome. `write` defaults to the raw
 * navigator API; tools pass their permission-gated `ctx.clipboard.write` so one
 * feedback path serves both host chrome and sandboxed capability facades. `said` is the
 * toast, where "Copied" is not enough.
 */
export async function copyText(text: string, write: (t: string) => Promise<void> = (t) => navigator.clipboard.writeText(t), said = t('Copied')): Promise<boolean> {
  try {
    await write(text)
    toast(said)
    return true
  } catch {
    toast(t('Copy blocked'))
    return false
  }
}

/** A "Copy" button wired to {@link copyText}. `get` is read at click time. */
export function copyButton(get: () => string, write?: (t: string) => Promise<void>, label = t('Copy'), cls = 'ghost'): HTMLElement {
  return button(label, () => void copyText(get(), write), cls, t('Copy to clipboard'))
}

// Classes must match tokens.css (.badge.ok/.warn/.danger); the colour carries the trust signal.
const TIER_LABEL: Record<TrustTier, [string, () => string]> = {
  builtin: ['ok', () => t('built-in')],
  trusted: ['ok', () => t('peer-vouched')],
  self: ['warn', () => t('self-authored')],
  unverified: ['warn', () => t('unverified')],
  unsigned: ['danger', () => t('unsigned')],
}

export function badge(tier: TrustTier): HTMLElement {
  const [cls, label] = TIER_LABEL[tier]
  return el('span', { class: `badge ${cls}`, text: label() })
}

// summary included: a disclosure inside a dialog (the consent gate's Source) is the one way
// to read what it holds, and a trap without it cycled past it.
const FOCUSABLE = 'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])'

export interface Modal {
  back: HTMLElement
  box: HTMLElement
  close: () => void
}

/**
 * A modal dialog: `box` (role dialog, class `cls`) on a scrim, appended to the body. The
 * caller places focus. Tab cycles inside the box, also after a re-render dropped focus to
 * the body; Escape and a press on the scrim close it; focus goes back to the control that
 * opened it, or to `returnTo` when that control is gone (a launcher entry). The app behind
 * is inert while any modal is open, so neither Tab nor a screen reader's cursor reaches it.
 * Only the topmost modal answers keys, so a dialog opened over another closes alone.
 */
export function openModal(label: string, o: { cls?: string; onClose?: () => void; returnTo?: HTMLElement } = {}): Modal {
  const prev = document.activeElement as HTMLElement | null
  const app = document.getElementById('app')
  const back = el('div', { class: 'modal-back' })
  const box = el('div', { class: o.cls ?? 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': label })
  const close = () => {
    if (!back.isConnected) return
    back.remove()
    document.removeEventListener('keydown', onKey, true)
    if (!document.querySelector('.modal-back')) app?.removeAttribute('inert')
    ;(prev?.isConnected && prev !== document.body ? prev : o.returnTo)?.focus()
    o.onClose?.()
  }
  const onKey = (e: KeyboardEvent) => {
    const open = document.querySelectorAll('.modal-back')
    if (open[open.length - 1] !== back) return
    if (e.key === 'Escape') {
      e.stopPropagation()
      close()
      return
    }
    if (e.key !== 'Tab') return
    const f = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.getClientRects().length)
    const at = document.activeElement as HTMLElement | null
    const edge = e.shiftKey ? f[0] : f[f.length - 1]
    if (at && f.includes(at) && at !== edge) return
    e.preventDefault()
    ;(e.shiftKey ? f[f.length - 1] : f[0]).focus()
  }
  document.addEventListener('keydown', onKey, true)
  back.addEventListener('click', (e) => {
    if (e.target === back) close()
  })
  back.append(box)
  document.body.append(back)
  app?.setAttribute('inert', '')
  return { back, box, close }
}

export interface ConsentOptions {
  title: string
  version?: string
  author?: string
  hash?: string
  tier?: TrustTier
  permissions: string[]
  source?: string // full source / rules, shown expandable
  runLabel?: string
}

/**
 * The never-autorun consent gate (ARCHITECTURE sections 7, 8 and D5). Resolves true only
 * on an explicit Run click. The user always sees declared capabilities and, for code, the
 * full source before choosing. No "remember" or auto-approve.
 */
export function consent(o: ConsentOptions): Promise<boolean> {
  return new Promise((resolve) => {
    // Escape and the scrim cancel, and Tab stays inside, so focus cannot wander to the page
    // behind this security gate.
    let run = false
    const m = openModal(t('Consent required: {title}', { title: o.title }), { onClose: () => resolve(run) })

    const head = el('div', { class: 'row' }, [el('strong', { class: 'with-icon' }, [icon(TriangleExclamationPoint), o.title])])
    if (o.version) head.append(el('span', { class: 'muted', text: `v${o.version}` }))
    if (o.tier) head.append(badge(o.tier))

    const perms = el('ul', {}, o.permissions.length ? o.permissions.map((p) => el('li', { text: p })) : [el('li', { class: 'muted', text: t('none') })])

    const body: (Node | string)[] = [head]
    if (o.author) body.push(el('div', { class: 'muted', text: t('by {author}', { author: o.author }) }))
    if (o.hash) body.push(el('div', { class: 'muted', text: t('SHA-256: {hash}', { hash: o.hash }) }))
    body.push(el('div', { text: t('Capabilities requested:') }), perms)
    if (o.source != null) {
      body.push(el('details', {}, [el('summary', { text: t('Source') }), el('pre', { text: o.source })]))
    }
    const runBtn = button(
      o.runLabel ?? t('Run once'),
      () => {
        run = true
        m.close()
      },
      'primary',
    )
    const cancelBtn = button(t('Cancel'), m.close)
    body.push(el('div', { class: 'row' }, [el('span', { class: 'spacer' }), cancelBtn, runBtn]))
    m.box.append(...body)
    // Focus starts on Cancel: on Run, a repeated or held Enter from the click that opened
    // the gate approved running code nobody had read.
    cancelBtn.focus()
  })
}
