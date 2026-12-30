// Under a message, what its links show (previews-core.ts). A site is asked once the message comes into
// view, and once in a visit about each link; nothing is asked while the rooms are off.

import { addresses, newTab } from './links'
import { MAX_PREVIEWS, previewOf, type Preview, type Said } from './previews-core'
import { el } from './ui'

const ANSWER_MS = 8_000
const MAX_KNOWN = 200

let host: { off(): boolean; keepEnd(change: () => void): void } = { off: () => true, keepEnd: (change) => change() }
export const setPreviews = (to: typeof host): void => void (host = to)

const known = new Map<string, Promise<Said | null>>()
function told(ask: string, read: NonNullable<Preview['read']>): Promise<Said | null> {
  const before = known.get(ask)
  if (before) return before
  const said = fetch(ask, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(ANSWER_MS) })
    .then(async (r) => (r.ok ? read((await r.json()) as Record<string, unknown>) : null))
    .then((x) => (x && (x.title || x.text) ? x : null))
    .catch(() => null)
  known.set(ask, said)
  if (known.size > MAX_KNOWN) known.delete(known.keys().next().value!)
  return said
}

const waits = new WeakMap<Element, () => void>()
let seen: IntersectionObserver | undefined
function onceSeen(node: Element, then: () => void): void {
  seen ??= new IntersectionObserver((list) => {
    for (const { isIntersecting, target } of list) {
      if (!isIntersecting) continue
      seen!.unobserve(target)
      waits.get(target)?.()
      waits.delete(target)
    }
  })
  waits.set(node, then)
  seen.observe(node)
}

const pictureOf = (src: string, cls: string, gone: (img: HTMLElement) => void): HTMLElement => {
  const img = el('img', { class: cls, alt: '', referrerpolicy: 'no-referrer', decoding: 'async' })
  img.addEventListener('error', () => host.keepEnd(() => gone(img)))
  img.setAttribute('src', src)
  return img
}

/** A card that opens the link as the link itself does. */
function cardOf(href: string, p: Preview): HTMLElement {
  const card = newTab(href, '')
  card.className = 'link-look'
  card.removeAttribute('dir')
  card.append(el('span', { class: 'link-look-site', text: p.site }))
  const fill = (x: Said | null) =>
    host.keepEnd(() => {
      if (!x) return card.remove()
      card.classList.add('told')
      card.replaceChildren(
        ...(x.picture ? [pictureOf(x.picture, '', (img) => img.remove())] : []),
        el('span', { class: 'link-look-words', dir: 'auto' }, [
          el('span', { class: 'link-look-site', text: x.by ? `${p.site} · ${x.by}` : p.site }),
          el('strong', { text: x.title }),
          ...(x.text ? [el('span', { class: 'link-look-text', text: x.text })] : []),
        ]),
      )
    })
  onceSeen(card, () => {
    if (host.off()) card.remove()
    else if (p.said) fill(p.said)
    else void told(p.ask!, p.read!).then(fill)
  })
  return card
}

/** A link that is a picture, which a press shows at full size as any other in the feed. */
function shownPicture(p: Preview): HTMLElement {
  const box = el('div', { class: 'link-pic waits', title: p.site })
  onceSeen(box, () => {
    if (host.off()) return box.remove()
    const img = pictureOf(p.picture!, 'preview', () => box.remove())
    img.addEventListener('load', () => host.keepEnd(() => box.classList.remove('waits')))
    box.append(img)
  })
  return box
}

/** What goes under a message of `text`. `cover` puts something in its place where the sender is somebody
 *  whose pictures wait to be asked for. */
export function previewsFor(text: string, cover: (make: () => HTMLElement) => HTMLElement): HTMLElement[] {
  const all = new Map<string, () => HTMLElement>()
  for (const { href } of addresses(text)) {
    const p = previewOf(href)
    if (p && all.size < MAX_PREVIEWS) all.set(p.picture ?? p.ask ?? href, () => (p.picture ? shownPicture(p) : cardOf(href, p)))
  }
  if (!all.size) return []
  return [
    cover(() =>
      el(
        'div',
        { class: 'link-looks' },
        [...all.values()].map((make) => make()),
      ),
    ),
  ]
}
