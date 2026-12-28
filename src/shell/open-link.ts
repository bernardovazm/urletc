// Asks before a link that somebody wrote is opened (ARCHITECTURE 6, Links): the site it leads to in
// plain sight, what its address and the blocklists say against it, and a way back from a press by
// mistake. Whole sites can be let through; those links open at the press.

import { hrefOf } from './codes'
import { TriangleExclamationPoint, X } from 'lucide'
import { t } from '../core/i18n'
import { getItem, setItem } from '../core/store'
import { icon } from './icons'
import { button, copyButton, el, openModal, toast } from './ui'

const KEY = 'link-sites'
const MAX_SITES = 200
const HOLD_MS = 700 // the second press of a double one is not taken for a yes
const CHECKS_MS = 1500 // the checks are part of the app; without them the address still shows

// Known before a press, since a browser lets a page open a tab only in the press itself.
let known = new Set<string>()
export const readSites = async (): Promise<string[]> => {
  const sites = await getItem<string[]>(KEY).catch(() => undefined)
  known = new Set(sites)
  return [...known]
}
export async function letThrough(site: string, on: boolean): Promise<void> {
  const others = (await readSites()).filter((x) => x !== site)
  const sites = on ? [...others.slice(1 - MAX_SITES), site] : others
  known = new Set(sites)
  await setItem(KEY, sites)
}

const go = (href: string) => void window.open(href, '_blank', 'noopener,noreferrer')

let asking = false
/** Shows where `href` leads and opens it in a new tab once that is confirmed. */
export async function openLink(href: string, title = t('Open this link?')): Promise<void> {
  if (asking) return
  asking = true
  const u = new URL(href)
  const [safety] = await Promise.all([Promise.race([import('../tools/url-safety'), new Promise<null>((r) => setTimeout(() => r(null), CHECKS_MS))]).catch(() => null), readSites()])
  const own = u.origin === location.origin
  if (!own && known.has(u.host)) {
    asking = false
    return go(u.href)
  }
  const m = openModal(title, { cls: 'modal stack link-ask', onClose: () => (asking = false) })
  const name = safety?.registrableDomain(u.hostname) ?? ''
  const front = name && u.hostname.endsWith(`.${name}`) ? u.hostname.slice(0, -name.length) : ''
  const trust = el('input', { type: 'checkbox' }) as HTMLInputElement
  const trustRow = el('label', { class: 'row small link-trust' }, [trust, el('span', { text: t('Open links to {site} without asking from now on', { site: u.host }) })])
  const doubts = el('div', { class: 'stack link-doubts' })
  const yes = button(
    t('Open in a new tab'),
    () => {
      if (trust.checked && trustRow.isConnected) void letThrough(u.host, true).catch(() => toast(t('Not saved')))
      m.close()
      go(u.href)
    },
    'primary',
  ) as HTMLButtonElement
  let held = 0
  const hold = () => {
    yes.disabled = true
    clearTimeout(held)
    held = window.setTimeout(() => (yes.disabled = false), HOLD_MS)
  }
  /** Says what speaks against it, and holds the button again: a blocklist can answer just as it is
   *  about to be pressed. From then on the site is not one to let through. */
  const doubt = (what: string, why: string, grave: boolean) => {
    hold()
    doubts[grave ? 'prepend' : 'append'](
      el('div', { class: `link-doubt${grave ? ' grave' : ''}` }, [
        icon(TriangleExclamationPoint),
        el('div', {}, [el('strong', { text: what }), el('div', { class: 'small muted', text: why })]),
      ]),
    )
    trustRow.remove()
    if (!grave) return
    yes.className = 'danger'
    yes.textContent = t('Open it anyway')
  }
  const no = button(t('Cancel'), m.close)
  m.box.append(
    el('div', { class: 'row modal-head' }, [el('h3', { text: title }), el('span', { class: 'spacer' }), button(icon(X), m.close, 'icon sm', t('Close'))]),
    el('div', { class: 'link-site', dir: 'ltr' }, [el('span', { class: 'muted', text: front }), el('strong', { text: u.host.slice(front.length) })]),
    el('div', { class: 'link-full small muted', dir: 'ltr', text: u.href }),
    doubts,
    trustRow,
    el('div', { class: 'row' }, [copyButton(() => u.href), el('span', { class: 'spacer' }), no, yes]),
  )
  hold()
  no.focus()
  // A link to a room here is as good as whoever sent it, so each one is asked about.
  if (own) return trustRow.remove()
  for (const x of safety?.analyzeUrl(u.href)?.findings ?? []) if (x.severity !== 'low') doubt(x.title, x.reason, x.severity === 'high')
  if (!safety || !(await safety.pasteCheckEnabled())) return
  const found = await safety.checkFeeds(u.href).catch(() => null)
  if (found?.hits.length) doubt(safety.feedHeadline(found).text, found.hits.map(safety.hitText).join(' '), true)
}

/** Every link of links.ts comes by here, however it is pressed: the wheel button and Ctrl open a tab too. */
const press = (e: MouseEvent) => {
  const a = (e.target as Element | null)?.closest?.<HTMLAnchorElement>('a[data-said]')
  if (!a || (e.type === 'auxclick' && e.button !== 1)) return
  if (known.has(a.host) && a.origin !== location.origin) return
  e.preventDefault()
  void openLink(hrefOf(a))
}
document.addEventListener('click', press, true)
document.addEventListener('auxclick', press, true)
