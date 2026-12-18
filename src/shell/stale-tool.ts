// A tool's code is a lazy chunk named after its build. Once a newer build is deployed, a tab
// opened earlier asks for a chunk the server no longer has, and the import fails. The tab
// reloads into the tool when nothing would be lost (idleForReload, no other tool open and no
// unsent message), at most once a minute per tool, and otherwise the card says why and offers the
// reload. The reload keeps the page's own address, a room link included, and the tool to open
// is carried in sessionStorage.

import { t } from '../core/i18n'
import { idleForReload } from '../core/update-hold'
import { button, el } from './ui'

// Chrome, Safari and Firefox word the failed import differently.
const STALE_RE = /dynamically imported module|Importing a module script failed|error loading dynamically imported module/i
const REOPEN_KEY = 'wt-reopen-tool'
const TRIED_KEY = 'wt-stale-reload'
const RETRY_MS = 60_000

const session = {
  get: (k: string) => {
    try {
      return sessionStorage.getItem(k)
    } catch {
      return null
    }
  },
  set: (k: string, v: string | null) => {
    try {
      if (v === null) sessionStorage.removeItem(k)
      else sessionStorage.setItem(k, v)
    } catch {
      // no session storage: the reload then opens no tool
    }
  },
}

export const isStaleChunk = (e: unknown): boolean => STALE_RE.test(String((e as Error)?.message ?? e))

/** The tool a reload was made to open, read once. */
export function toolToReopen(): string | null {
  const id = session.get(REOPEN_KEY)
  session.set(REOPEN_KEY, null)
  return id
}

/** Open tool cards and an unsent message do not survive a reload: only a page with neither
 *  reloads without asking. Settings fields save as they change, so they do not count. */
function nothingOnPage(id: string): boolean {
  if (document.querySelector(`details.card[data-tool]:not([data-tool="${CSS.escape(id)}"])`)) return false
  return ![...document.querySelectorAll<HTMLTextAreaElement>('.composer textarea')].some((t) => t.value.trim() !== '')
}

function reloadInto(id: string): void {
  session.set(REOPEN_KEY, id)
  session.set(TRIED_KEY, `${id} ${Date.now()}`)
  location.reload()
}

/**
 * For a tool whose chunk did not load: reloads into it and returns null when nothing would
 * be lost, else the notice to show in its card. Either way the service worker is asked to
 * look for the new build, so the tab's own update notice follows.
 */
export function staleToolNotice(m: { id: string; name: string }): HTMLElement | null {
  void navigator.serviceWorker
    ?.getRegistration()
    .then((r) => r?.update())
    .catch(() => {})
  if (!navigator.onLine)
    return el('p', { class: 'muted', text: t('{name} has not been opened on this device before, and it needs a connection the first time.', { name: m.name }) })
  const [lastId, lastAt] = (session.get(TRIED_KEY) ?? '').split(' ')
  const retried = lastId === m.id && Date.now() - Number(lastAt) < RETRY_MS
  if (!retried && idleForReload() && nothingOnPage(m.id)) {
    reloadInto(m.id)
    return null
  }
  const text = retried
    ? t('{name} did not load, even after a reload. Try again in a minute.', { name: m.name })
    : t(
        'urletc was updated after this page opened, and {name} comes with the update. Reloading opens it. It also closes the other tools and ends any call, share or transfer on this page.',
        { name: m.name },
      )
  return el('div', { class: 'stack stale-tool' }, [
    el('p', { text }),
    el('div', { class: 'row' }, [button(t('Reload and open {name}', { name: m.name }), () => reloadInto(m.id), 'primary')]),
  ])
}
