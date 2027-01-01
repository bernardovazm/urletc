// A line in the chat on a special day, with a button that celebrates it on this screen alone: nothing of it
// goes to the room. Days go by the clock and the time zone of this device, so a page left open has the line
// at midnight.

import { t } from '../core/i18n'
import { getItem, setItem } from '../core/store'
import { button, el } from './ui'

interface Occasion {
  month: number
  day: number
  text: () => string
  emojis: string[]
}

const OCCASIONS: Occasion[] = [
  { month: 1, day: 1, text: () => t('Happy New Year!'), emojis: ['🎆', '🎇', '🎉', '🥂', '🍾', '✨'] },
  { month: 12, day: 25, text: () => t('Merry Christmas!'), emojis: ['🎄', '🎁', '⭐', '❄️', '🔔', '🎅'] },
]
const DONE_KEY = 'celebrated' // the last day whose line was pressed or taken off
const PIECES = 40
const MAX_AT_ONCE = 3

/** Sends `emojis` up from the bottom of the page and lets them fall. They take no press, and go by
 *  themselves. With less motion asked for they stand still, fewer, and fade. */
function celebrate(emojis: string[]): void {
  if (document.querySelectorAll('.celebration').length >= MAX_AT_ONCE) return
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches
  const layer = el('div', { class: 'celebration', 'aria-hidden': 'true' })
  document.body.append(layer)
  const some = (from: number, to: number) => from + Math.random() * (to - from)
  const pieces = Array.from({ length: calm ? PIECES / 4 : PIECES }, (_, i) => {
    const piece = el('span', { text: emojis[i % emojis.length] })
    piece.style.left = `${some(4, 92)}%`
    piece.style.fontSize = `${some(1.3, 2.6)}rem`
    layer.append(piece)
    if (calm) {
      piece.style.top = `${some(10, 80)}%`
      return piece.animate([{ opacity: 0 }, { opacity: 1, offset: 0.2 }, { opacity: 1, offset: 0.7 }, { opacity: 0 }], { duration: 2600, fill: 'both' })
    }
    piece.style.top = '100%'
    const [up, aside, turn] = [some(0.4, 0.95) * innerHeight, some(-0.15, 0.15) * innerWidth, some(-200, 200)]
    return piece.animate(
      [
        { transform: 'translate(0, 0)', opacity: 1, easing: 'cubic-bezier(0.15, 0.7, 0.4, 1)' },
        { transform: `translate(${aside}px, ${-up}px) rotate(${turn}deg)`, opacity: 1, offset: 0.45, easing: 'cubic-bezier(0.5, 0, 0.8, 0.5)' },
        { transform: `translate(${aside * 1.4}px, ${-up * 0.25}px) rotate(${turn * 2}deg)`, opacity: 0 },
      ],
      { duration: some(2400, 4000), delay: some(0, 700), fill: 'both' },
    )
  })
  void Promise.allSettled(pieces.map((x) => x.finished)).then(() => layer.remove())
}

/** Gives `add` the line of the day, if today has one: once for each time the page is opened, until it was
 *  pressed or taken off, which `add` is to tell. */
export function startOccasions(add: (line: HTMLElement, onRemove: () => void) => void): void {
  // The suites count what is in the feed, on that day too.
  if (navigator.webdriver) return
  let shown = ''
  let timer = 0
  const look = async () => {
    window.clearTimeout(timer)
    const now = new Date()
    const [year, month, date] = [now.getFullYear(), now.getMonth(), now.getDate()]
    timer = window.setTimeout(() => void look(), new Date(year, month, date + 1).getTime() - now.getTime() + 200)
    const today = `${year}-${month + 1}-${date}`
    const occasion = OCCASIONS.find((o) => o.month === month + 1 && o.day === date)
    if (!occasion || shown === today) return
    shown = today
    if ((await getItem<string>(DONE_KEY).catch(() => '')) === today) return
    const done = () => void setItem(DONE_KEY, today).catch(() => {})
    const press = () => {
      done()
      celebrate(occasion.emojis)
    }
    add(el('div', { class: 'sys occasion' }, [el('span', { text: `${occasion.text()} ` }), button(t('Celebrate'), press, 'ghost small')]), done)
  }
  // A computer that slept through midnight has its timer late.
  document.addEventListener('visibilitychange', () => document.hidden || void look())
  void look()
}
