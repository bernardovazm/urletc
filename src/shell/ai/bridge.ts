// The page's side of the browser extension (extension/, ARCHITECTURE 4.6). Its content script
// runs in this page and answers over window.postMessage, so no extension id is needed and the
// same code works in every browser. It asks a chat site in a tab of its own, without the
// person's account unless they choose it, and hands the reply back as Markdown.

import { t } from '../../core/i18n'

export interface Extension {
  version: string
  /** Added as the zip urletc offers, which no store updates. */
  dropped: boolean
  /** The sites it can ask, by Site.drive (providers.ts). */
  sites: string[]
}

/** How a site is asked: in a private window, in a chat the site does not keep, or as the
 *  person is there. */
export type Way = 'private' | 'unsaved' | 'own'

/** Why a site gave no answer, as extension/site.js and background.js name it. */
export class SiteError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

/** Faults of the site or of what it kept, which another site or a browser started over may not have. */
export const AT_SITE = ['signin', 'busy', 'silent', 'long', 'load', 'fill', 'send', 'pictures', 'lost', 'failed']

/** What to tell the person about a SiteError. `name` is the computer that was asking, if one was. */
export function siteErrorText(code: string, site: string, name = ''): string {
  if (name) {
    if (code === 'signin') return t('{site} wants something first on {name}, usually a check or signing in. Do it in its window there, then ask again.', { site, name })
    if (code === 'ask') return t('{name} asks before each device. Open its terminal once under Shells and allow this device there, then ask again.', { name })
    if (code === 'ask-no answer') return t('Nobody at {name} answered. Ask again, and allow this device in the window that opens there.', { name })
    if (code === 'ask-ended') return t('{name} went away before the answer ended.', { name })
    if (code === 'ask-busy') return t('{name} is already asking about other devices. Try again in a moment.', { name })
    if (code.startsWith('ask-')) return t('{name} did not allow this device.', { name })
    if (code === 'password') return t('No password given.')
    if (code === 'wrong') return t('Wrong password.')
    if (code === 'browser') return t('The browser on {name} did not start.', { name })
    if (code === 'full') return t('{name} is answering several questions already. Try again in a moment.', { name })
    if (code === 'away' || code === 'closed') return t('{name} went away before the answer ended.', { name })
    if (code === 'load') return t('{site} did not open on {name}. Check its connection.', { site, name })
    if (code !== 'busy' && code !== 'silent' && code !== 'long') return t('{site} may have changed its page, and {name} could not ask there.', { site, name })
  }
  if (code === 'signin') return t('{site} wants something first, usually signing in. Do it in its tab, then ask again.', { site })
  if (code === 'busy') return t('{site} is still writing an earlier answer.', { site })
  if (code === 'load') return t('{site} did not open. Check the connection.', { site })
  if (code === 'reload') return t('The extension was updated. Reload this page to use it.')
  if (code === 'silent' || code === 'long') return t('{site} did not finish an answer. See what its tab shows.', { site })
  if (code === 'closed') return t("{site}'s tab was closed or reloaded before the answer ended.", { site })
  return t('{site} may have changed its page, and the extension could not ask there.', { site })
}

type Event = { id: string; ev: string; version?: string; dropped?: boolean; sites?: string[]; ways?: Record<string, Way>; text?: string; code?: string }
const listeners = new Map<string, (e: Event) => void>()
let arrived: ((added: boolean) => void) | null = null
/** It answered on this page, so a slow answer is waited for rather than taken for none. */
let heard = false
const PRESENT_MS = 400 // what a page without the extension waits
const SLOW_MS = 10_000 // a busy computer, or the extension's worker starting
let listening = false
const post = (m: Record<string, unknown>) => window.postMessage({ ...m, urletc: 'to-extension' }, location.origin)

function listen(): void {
  if (listening) return
  listening = true
  window.addEventListener('message', (e) => {
    const m = e.data as (Event & { urletc?: string }) | null
    if (e.source !== window || e.origin !== location.origin || m?.urletc !== 'from-extension') return
    const wait = listeners.get(m.id)
    if (wait) return wait(m)
    // An answer to findExtension after it gave up counts as an arrival too.
    if (m.ev !== 'here' && m.ev !== 'hello') return
    heard = true
    arrived?.(m.ev === 'here')
  })
}

/** Calls `fn` when the extension is found after findExtension gave up: `added` when it was put in
 *  or updated while this page is open, false when it was only slow to answer. */
export function onExtension(fn: (added: boolean) => void): void {
  listen()
  arrived = fn
}

function open(fn: (e: Event) => void): string {
  listen()
  const id = crypto.randomUUID()
  listeners.set(id, fn)
  return id
}

/** Whether version `a` comes before `b`. */
export const older = (a: string, b: string): boolean => a.localeCompare(b, 'en', { numeric: true }) < 0

/** The extension, when this browser has it and it reaches this page. */
export function findExtension(): Promise<Extension | null> {
  return new Promise((resolve) => {
    const done = (x: Extension | null) => {
      listeners.delete(id)
      clearTimeout(timer)
      resolve(x)
    }
    const id = open((e) => {
      heard = e.ev === 'hello'
      done(heard ? { version: String(e.version ?? ''), dropped: e.dropped === true, sites: Array.isArray(e.sites) ? e.sites : [] } : null)
    })
    const timer = setTimeout(
      () => {
        heard = false
        done(null)
      },
      heard ? SLOW_MS : PRESENT_MS,
    )
    post({ id, op: 'hello' })
  })
}

/** How each site is asked when the person's account is not to be used, by Site.drive. */
export function findWays(): Promise<Record<string, Way>> {
  return new Promise((resolve) => {
    const done = (ways: Record<string, Way>) => {
      listeners.delete(id)
      clearTimeout(timer)
      resolve(ways)
    }
    const id = open((e) => done(e.ways ?? {}))
    const timer = setTimeout(() => done({}), SLOW_MS)
    post({ id, op: 'ways' })
  })
}

/** Opens the browser's page for the extension, where private windows are allowed. */
export const extensionSettings = (): void => post({ id: crypto.randomUUID(), op: 'settings' })

/** Brings the site's tab forward. */
export const showSite = (site: string): void => post({ id: crypto.randomUUID(), op: 'show', site })

/** Asks a site and yields its reply so far, whole each time. `fresh` starts a new chat there;
 *  otherwise the question continues the one this page began. `own` uses the person's account. */
export async function* askSite(o: {
  site: string
  prompt: string
  images: string[]
  fresh: boolean
  own: boolean
  signal: AbortSignal
  onSent: () => void
}): AsyncGenerator<string> {
  if (o.signal.aborted) return
  const queue: Event[] = []
  let wake = () => {}
  let over = false
  const id = open((e) => {
    queue.push(e)
    wake()
  })
  const stop = () => post({ id, op: 'stop' })
  o.signal.addEventListener('abort', stop)
  try {
    post({ id, op: 'ask', site: o.site, prompt: o.prompt, images: o.images, fresh: o.fresh, own: o.own })
    // The first answer comes once its tab is open, which takes a busy computer several seconds.
    // A copy of the content script cut off by an update says so itself; silence this long means
    // the extension is gone.
    let quiet: number | undefined = window.setTimeout(() => {
      queue.push({ id, ev: 'error', code: 'reload' })
      wake()
    }, 3 * SLOW_MS)
    for (;;) {
      if (!queue.length) await new Promise<void>((r) => (wake = r))
      const e = queue.shift()
      if (!e) continue
      clearTimeout(quiet)
      quiet = undefined
      if (e.ev === 'sent') o.onSent()
      over = e.ev === 'done' || (e.ev === 'error' && e.code !== 'reload')
      if (e.ev === 'error') throw new SiteError(e.code ?? '')
      if ((e.ev === 'text' || e.ev === 'done') && e.text) yield e.text
      if (e.ev === 'done') return
    }
  } finally {
    if (!over) stop()
    listeners.delete(id)
    o.signal.removeEventListener('abort', stop)
  }
}
