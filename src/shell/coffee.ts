// Buy Me a Coffee: a link in Settings and one notice in this browser's whole life, after
// something worked on three different days. Both only in English: in Brazil above all, being
// asked for money puts people off.

import { getItem, setItem } from '../core/store'
import { liveMedia } from '../core/update-hold'
import { button, el } from './ui'

const COFFEE = 'https://buymeacoffee.com/bernardovazm'
const KEY = 'coffee'
const DAYS = 3
const AFTER_MS = 3_000 // clear of what was just sent

interface Use {
  day: string
  days: number
  told?: boolean
}

/** Both the browser and the page, so a browser in another language never sees any of it. */
export const inEnglish = (): boolean => /^en\b/i.test(navigator.language) && /^en\b/i.test(document.documentElement.lang)

// i18n-ignore: shown in English only
export const coffeeLink = (cls = ''): HTMLElement => el('a', { class: cls, href: COFFEE, target: '_blank', rel: 'noopener noreferrer', text: 'Buy me a coffee' })

let counted = ''
/** Something did what it is for: a message or file arrived, a screen is shared, an AI answered. */
export async function worked(): Promise<void> {
  const day = new Date().toDateString()
  if (counted === day || !inEnglish()) return
  counted = day
  const was = (await getItem<Use>(KEY)) ?? { day: '', days: 0 }
  if (was.told) return
  const days = was.days + (was.day === day ? 0 : 1)
  await setItem(KEY, { day, days })
  if (days < DAYS) return
  await new Promise((r) => setTimeout(r, AFTER_MS))
  // Not over a call or a shared screen, nor where nobody looks: the next thing that works tries again.
  if (liveMedia() || document.visibilityState === 'hidden' || document.documentElement.classList.contains('stage-view')) return void (counted = '')
  await setItem(KEY, { day, days, told: true })
  const link = coffeeLink('button small')
  const notice = el('div', { class: 'toast coffee', role: 'status' }, [
    el('span', { text: 'Is urletc useful to you? A coffee tells me so and helps keep it going.' }), // i18n-ignore
    el('div', { class: 'row tight' }, [link, button('No, thanks', () => notice.remove(), 'ghost small')]), // i18n-ignore
  ])
  link.addEventListener('click', () => notice.remove())
  document.getElementById('toasts')?.append(notice)
}
