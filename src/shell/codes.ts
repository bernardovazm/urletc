// Keeps room codes off the page for somebody whose screen others see (ARCHITECTURE 6). The codes show in
// many places, tools and messages among them, so what is written is looked at as it is written rather
// than each place asking. Fields keep what is in them and show dots (tokens.css, .codes-hidden).

import { getItem, setItem } from '../core/store'

const DOTS = '••••••'
const SKIP = '.xterm, script, style, textarea, [contenteditable]'
/** What opens a room, a computer or a pairing in a link, whosever it is. */
const LINKED = /(#\/(?:join|stage|shell|r|v|pair)[/?=]+)[\w-]{2,}/gi
const codes = new Set<string>()
let pattern: RegExp | null = null
let hidden = false
let watching: MutationObserver | null = null
// What stood there, for when they show again and for copying, and what stands there now.
type Kept = { was: string; now: string }
const texts = new WeakMap<Text, Kept>()
const attrs = { title: new WeakMap<Element, Kept>(), href: new WeakMap<Element, Kept>() }

export const codesHidden = (): boolean => hidden

function hideIn(text: string): string {
  const linked = text.replace(LINKED, `$1${DOTS}`)
  return pattern ? linked.replace(pattern, `$1${DOTS}`) : linked
}
function maskText(node: Text): void {
  const had = texts.get(node)
  const was = had && had.now === node.data ? had.was : node.data
  const now = hideIn(was)
  if (now === node.data || node.parentElement?.closest(SKIP)) return
  texts.set(node, { was, now })
  node.data = now
}
function maskAttr(node: Element, name: 'title' | 'href'): void {
  const is = node.getAttribute(name)
  // Of the links, those of messages (links.ts), which ask hrefOf where they lead.
  if (!is || (name === 'href' && !node.hasAttribute('data-said'))) return
  const had = attrs[name].get(node)
  const was = had && had.now === is ? had.was : is
  // The browser shows where a link leads while it is pointed at.
  const now = name === 'title' ? hideIn(was) : hideIn(was) === was ? was : `${location.origin}/`
  if (now === is) return
  attrs[name].set(node, { was, now })
  node.setAttribute(name, now)
}
const maskAttrs = (node: Element) => {
  maskAttr(node, 'title')
  maskAttr(node, 'href')
}
function each(root: Node, text: (node: Text) => void, element: (node: Element) => void): void {
  if (root instanceof Text) return text(root)
  if (!(root instanceof Element)) return
  element(root)
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT)
  while (walk.nextNode()) {
    if (walk.currentNode instanceof Text) text(walk.currentNode)
    else element(walk.currentNode as Element)
  }
}

/** One to keep off the page while they are hidden. */
export function addCode(code: string): void {
  if (!code || codes.has(code)) return
  codes.add(code)
  const any = [...codes].map((c) => c.replace(/[^A-Za-z0-9]/g, '\\$&')).join('|')
  pattern = new RegExp(`(^|[^A-Za-z0-9])(?:${any})(?![A-Za-z0-9])`, 'gi')
  if (hidden) each(document.body, maskText, maskAttrs)
}

/** The text of `node` with the codes in it, for copying. */
export function textOf(node: Node): string {
  if (!hidden) return node.textContent ?? ''
  let out = ''
  each(
    node,
    (x) => {
      const had = texts.get(x)
      out += had && had.now === x.data ? had.was : x.data
    },
    () => {},
  )
  return out
}
/** Where a link leads. */
export function hrefOf(a: HTMLAnchorElement): string {
  const had = attrs.href.get(a)
  return had && had.now === a.getAttribute('href') ? had.was : a.href
}

export function hideCodes(on: boolean): void {
  if (on === hidden) return
  hidden = on
  document.documentElement.classList.toggle('codes-hidden', on)
  watching?.disconnect()
  watching = null
  if (!on)
    return each(
      document.body,
      (node) => {
        const had = texts.get(node)
        if (had?.now === node.data) node.data = had.was
      },
      (node) => {
        for (const name of ['title', 'href'] as const) {
          const had = attrs[name].get(node)
          if (had && had.now === node.getAttribute(name)) node.setAttribute(name, had.was)
        }
      },
    )
  each(document.body, maskText, maskAttrs)
  watching = new MutationObserver((changes) => {
    for (const c of changes) {
      if (c.type === 'characterData') maskText(c.target as Text)
      else if (c.type === 'attributes') maskAttrs(c.target as Element)
      else for (const node of c.addedNodes) each(node, maskText, maskAttrs)
    }
  })
  watching.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['title', 'href'] })
}

const KEY = 'codes-hidden'
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('wt-codes') : null
/** As it was last chosen, and as it is chosen in another tab from here on, which `then` is told. */
export async function followChoice(then: () => void = () => {}): Promise<void> {
  channel?.addEventListener('message', (e: MessageEvent<unknown>) => {
    hideCodes(e.data === true)
    then()
  })
  hideCodes((await getItem<boolean>(KEY).catch(() => undefined)) ?? false)
}
/** Chosen here, for every tab. */
export function chooseHidden(on: boolean): void {
  hideCodes(on)
  void setItem(KEY, on).catch(() => {})
  channel?.postMessage(on)
}
