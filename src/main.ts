import './styles/tokens.css'
import { registerSW } from 'virtual:pwa-register'
import { Lock } from 'lucide'

import { probeCrypto, type CryptoCaps } from './core/crypto'
import { initI18n, t } from './core/i18n'
import { getItem, initStore, unlock } from './core/store'
import { startMetrics } from './core/metrics'
import { holdReports, noteUse, startReports } from './core/report'
import { idleForReload } from './core/update-hold'
import { installTrustedTypes } from './core/trusted-types'
import { importPersonalSecret } from './p2p/personal'
import { initAttention } from './shell/attention'
import { mountConsole } from './shell/console'
import { icon } from './shell/icons'
import { applyTheme } from './shell/theme'
import { button, el } from './shell/ui'
import { registerBuiltins } from './tools'
import { initCloseGuard } from './tools/close-guard'

installTrustedTypes() // before anything can construct a Worker
applyTheme() // before paint
initAttention() // listeners for the return, before anything can mark the tab
startMetrics() // after the Trusted Types policy, which its script URL goes through
startReports()

const SHELL_ROUTE = /^#\/shell(?:\/|$)/
const DICTATE_ROUTE = /^#\/dictate(?:\/|$)/
// Which page this tab mounted: moving between the console and a page that opens alone reloads.
const dictating = DICTATE_ROUTE.test(location.hash)

// A terminal link opened or pasted in a tab already showing urletc changes only the fragment,
// so boot() does not run again: the link's room and computer are taken here, which also
// replaces its history entry with #/shell, and the reload mounts the terminal alone (boot()
// takes them if the chunk fails to load). The view's own replaceState fires no hashchange.
window.addEventListener('hashchange', () => {
  if (DICTATE_ROUTE.test(location.hash) !== dictating) return location.reload()
  if (!SHELL_ROUTE.test(location.hash)) return
  void import('./term/view')
    .then(
      (view) => view.takeShellLink(),
      () => {},
    )
    .then(() => location.reload())
})

async function afterUnlock(app: HTMLElement, caps: CryptoCaps): Promise<void> {
  holdReports((await getItem<boolean>('p2p-off')) ?? false)
  registerBuiltins()
  void initCloseGuard() // re-arm "Ask when closing tab" if it was left on; never blocks boot

  // Pairing deep-link: import the personal-room secret, then enter the console. Holding
  // the secret is all it takes to be an own device (history replay, cam/mic/screen,
  // clipboard auto-share), and anyone can send a #/pair link, so replacing a secret this
  // device already has needs a yes. A fresh install has nothing to hand over yet.
  if (location.hash.startsWith('#/pair')) {
    const s = new URLSearchParams(location.hash.split('?')[1] ?? '').get('s')
    if (s) {
      try {
        await importPersonalSecret(decodeURIComponent(s), () =>
          confirm(
            t(
              'Pair this browser with the device that made this link? That device will receive your messages and earlier history, your camera, mic and screen when you share them, and an auto-shared clipboard. Devices paired with your current link disconnect until you pair them again.',
            ),
          ),
        )
      } catch {
        /* ignore an invalid pairing link */
      }
    }
    history.replaceState(null, '', location.pathname)
  }

  // The terminal (ARCHITECTURE 5.8) opens alone: no console, no rooms of this device's own,
  // so the agent is the only peer this tab connects to.
  if (SHELL_ROUTE.test(location.hash)) noteUse('terminal')
  else if (dictating) noteUse('dictation')
  if (SHELL_ROUTE.test(location.hash)) await (await import('./term/view')).mountTerm(app)
  // Dictation (ARCHITECTURE 4.3) opens alone too, so a tab dictating for hours carries no feed.
  else if (dictating) await (await import('./dictate/view')).mountDictate(app)
  else await mountConsole(app, caps)
  registerSW({ immediate: true, onNeedReload: () => void bundleIsCurrent().then((current) => current || updateWhenIdle()) })
  setTimeout(() => void keepForOffline().catch(() => {}), OFFLINE_AFTER_MS)
}

// The tools work offline once their code is stored, so the worker is asked to store it when
// the page has settled, unless the browser is saving data (sw.ts).
const OFFLINE_AFTER_MS = 10_000
async function keepForOffline(): Promise<void> {
  if (!('serviceWorker' in navigator) || (navigator as { connection?: { saveData?: boolean } }).connection?.saveData) return
  const { active } = await navigator.serviceWorker.ready
  active?.postMessage({ keepForOffline: performance.getEntriesByType('resource').map((e) => e.name) })
}

// After a deploy the new worker activates and claims every open tab as soon as any tab of
// the origin navigates, and the plugin's default answer is an immediate reload, which ends
// a call or a share mid-stream. The page keeps running on the old bundle instead, says an
// update is ready, and reloads by itself once nothing would be lost (idleForReload in
// update-hold.ts). An armed close guard would turn the reload into a prompt nobody asked
// for. Work the DOM does not show, a transfer in a hidden tab or a dictation, holds it there.
function reloadIfIdle(): boolean {
  if (!idleForReload()) return false
  location.reload()
  return true
}

/** Whether the bundle this page runs is part of the build now active. The first load after a
 *  deploy already runs the new build from the network, and its worker activating a moment
 *  later read as an update: the page reloaded itself, or showed a false notice. */
async function bundleIsCurrent(): Promise<boolean> {
  const src = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src
  if (!src) return false
  // sw.ts records the active build's cache name under this key at every activate.
  const current = await (await (await caches.open('wt-meta')).match('/__wt-current-build'))?.text()
  return !!current && !!(await (await caches.open(current)).match(src, { ignoreVary: true }))
}

let noticeShown = false
function showUpdateNotice(): void {
  if (noticeShown) return
  noticeShown = true
  document
    .getElementById('toasts')
    ?.append(
      el('div', { class: 'toast update-ready' }, [
        el('span', { text: t('Update ready. It loads once this tab is idle, or reload when you are done. ') }),
        button(t('Reload'), () => location.reload(), 'small'),
      ]),
    )
}

let updatePending = false
function updateWhenIdle(): void {
  if (updatePending || reloadIfIdle()) return
  updatePending = true
  showUpdateNotice()
  document.addEventListener('visibilitychange', () => void reloadIfIdle())
  window.setInterval(() => void reloadIfIdle(), 5000)
}

// A lazy chunk this tab has not loaded yet is gone from the server once a newer build is
// deployed, and Vite reports the failed import here. Only the notice is shown: an offline
// tab lands here too, and a reload there would not help. A tool's own card reloads into the
// tool when the tab is idle, at most once a minute (shell/stale-tool.ts).
window.addEventListener('vite:preloadError', () => {
  if (navigator.onLine) showUpdateNotice()
})

function renderUnlock(app: HTMLElement, caps: CryptoCaps): void {
  app.replaceChildren()
  const input = el('input', { type: 'password', class: 'full', placeholder: t('Vault passphrase'), 'aria-label': t('Vault passphrase') }) as HTMLInputElement
  const status = el('div', { class: 'muted' })
  const submit = async () => {
    status.textContent = t('Unlocking...')
    try {
      if (await unlock(input.value)) await afterUnlock(app, caps)
      else status.textContent = t('Wrong passphrase.')
    } catch (e) {
      status.textContent = t('Unlock failed: {why}', { why: (e as Error).message })
    }
  }
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void submit()
  })
  app.append(
    el('div', { class: 'feed' }, [
      el('div', { class: 'feed-inner stack' }, [
        el('h3', { class: 'with-icon' }, [icon(Lock, 'md'), t('urletc is locked')]),
        el('div', { class: 'muted', text: t('Enter your vault passphrase to decrypt your on-device data.') }),
        input,
        el('div', { class: 'row' }, [button(t('Unlock'), () => void submit(), 'primary')]),
        status,
      ]),
    ]),
  )
  input.focus()
}

async function boot(): Promise<void> {
  const app = document.getElementById('app')
  if (!app) return
  // A terminal link's room code leaves the address bar before anything else shows, the unlock
  // prompt included.
  if (SHELL_ROUTE.test(location.hash)) (await import('./term/view')).takeShellLink()
  await initI18n() // before the first text renders, the unlock prompt's included
  const caps = await probeCrypto()
  const { locked } = await initStore()
  if (locked) renderUnlock(app, caps)
  else await afterUnlock(app, caps)
}

void boot().catch((e) => {
  const app = document.getElementById('app')
  if (!app) return
  app.replaceChildren(el('pre', { text: t('Boot failed:\n{error}', { error: (e as Error).stack ?? String(e) }) }))
})
