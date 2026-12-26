// Buy Me a Coffee: a link in Settings, and one notice in this browser's whole life, once a screen
// share that somebody got ends, or after something else worked on three different days. The notice
// only in English: in Brazil above all, being asked for money puts people off.

import { getItem, setItem } from '../core/store'
import { liveMedia } from '../core/update-hold'
import { button, el } from './ui'

const COFFEE = 'https://buymeacoffee.com/bernardovazm'
const KEY = 'coffee'
const DAYS = 3
const AFTER_MS = 3_000 // clear of what was just sent, or of the stage closing

interface Use {
  day: string
  days: number
  told?: boolean
}

/** Both the browser and the page, so a browser in another language never sees the notice. */
const inEnglish = (): boolean => /^en\b/i.test(navigator.language) && /^en\b/i.test(document.documentElement.lang)

// i18n-ignore: a name
export const coffeeLink = (cls = ''): HTMLElement => el('a', { class: cls, href: COFFEE, target: '_blank', rel: 'noopener noreferrer', text: 'Buy Me a Coffee' })

const use = async (): Promise<Use> => (await getItem<Use>(KEY)) ?? { day: '', days: 0 }
const pause = () => new Promise((r) => setTimeout(r, AFTER_MS))

let asking = false
/** Shows the notice, unless this browser had it: never over a call or a shared screen, one begun
 *  under it included, and once the tab is looked at, since a share is often stopped from the
 *  browser's own bar with something else in front. */
async function ask(): Promise<void> {
  if (asking || document.documentElement.classList.contains('stage-view')) return
  asking = true
  if ((await use()).told) return
  do await pause()
  while (liveMedia() || document.visibilityState === 'hidden')
  const was = await use()
  if (was.told) return
  await setItem(KEY, { ...was, told: true })
  let open = true
  const close = () => {
    open = false
    notice.remove()
  }
  const link = coffeeLink('button small')
  link.addEventListener('click', close)
  const notice = el('div', { class: 'toast coffee', role: 'status' }, [
    el('span', { text: 'Is urletc useful to you? A coffee tells me so and helps keep it going.' }), // i18n-ignore
    el('div', { class: 'row tight' }, [link, button('No, thanks', close, 'ghost small')]), // i18n-ignore
  ])
  while (open) {
    if (liveMedia()) notice.remove()
    else if (!notice.isConnected) document.getElementById('toasts')?.append(notice)
    await pause()
  }
}

let counted = ''
/** Something did what it is for: a message or file arrived, an AI answered. */
export async function worked(): Promise<void> {
  const day = new Date().toDateString()
  if (counted === day || !inEnglish()) return
  counted = day
  const was = await use()
  if (was.told) return
  const days = was.days + (was.day === day ? 0 : 1)
  await setItem(KEY, { day, days })
  if (days >= DAYS) await ask()
}

/** A screen share ended that somebody got. */
export async function streamed(): Promise<void> {
  if (inEnglish()) await ask()
}
