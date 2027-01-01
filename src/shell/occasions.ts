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
const OFF_KEY = 'occasion-off' // the last day whose line was taken off
const MAX_PIECES = 130

/** Sends `emojis` up from the bottom of the page and lets them fall. They take no press, and go by
 *  themselves. With less motion asked for they stay in their places, and come and go one after another.
 *  A press while some are up adds a few more at once, so that every press is answered. */
function celebrate(emojis: string[]): void {
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches
  const up = document.querySelectorAll('.celebration > span').length
  const more = up > 0
  const count = calm ? (more ? 5 : 14) : more ? 9 : Math.round(Math.min(32, Math.max(14, innerWidth / 44)))
  if (up + count > (calm ? MAX_PIECES / 2 : MAX_PIECES)) return
  const layer = el('div', { class: 'celebration', 'aria-hidden': 'true' })
  document.body.append(layer)
  const some = (from: number, to: number) => from + Math.random() * (to - from)
  const size = Math.min(50, Math.max(38, innerWidth * 0.04))
  const [column, row, first] = [Math.random(), Math.random(), Math.floor(some(0, emojis.length))]
  const pieces = Array.from({ length: count }, (_, i) => {
    const piece = el('span', { text: emojis[(first + i) % emojis.length] })
    // Steps of these two spread any number of them evenly, with no two in the same place.
    piece.style.left = `calc(${(column + i * 0.7549) % 1} * (100% - 1.3em))`
    piece.style.fontSize = `${size * some(0.75, 1.35)}px`
    layer.append(piece)
    if (calm) {
      piece.style.top = `${6 + ((row + i * 0.5698) % 1) * 76}%`
      return piece.animate(
        [
          { opacity: 0, scale: 0.7, easing: 'ease-out' },
          { opacity: 1, scale: 1, offset: 0.12 },
          { opacity: 1, scale: 1, offset: 0.8 },
          { opacity: 0, scale: 1 },
        ],
        { duration: 3200, delay: i * 40, fill: 'both' },
      )
    }
    piece.style.top = '100%'
    const [rise, aside, turn] = [some(0.5, 1) * innerHeight, some(-0.07, 0.07) * innerWidth, some(-160, 160)]
    return piece.animate(
      [
        { transform: 'translate(0, 0)', opacity: 1, easing: 'cubic-bezier(0.15, 0.7, 0.4, 1)' },
        { transform: `translate(${aside}px, ${-rise}px) rotate(${turn}deg)`, opacity: 1, offset: 0.45, easing: 'cubic-bezier(0.5, 0, 0.8, 0.5)' },
        { transform: `translate(${aside * 1.4}px, ${-rise * 0.25}px) rotate(${turn * 2}deg)`, opacity: 0 },
      ],
      { duration: some(2600, 4200), delay: some(0, more ? 150 : 900), fill: 'both' },
    )
  })
  void Promise.allSettled(pieces.map((x) => x.finished)).then(() => layer.remove())
}

/** Gives `add` the line of the day, if today has one: once for each time the page is opened, until it was
 *  taken off, which `add` is to tell. */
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
    if ((await getItem<string>(OFF_KEY).catch(() => '')) === today) return
    const line = [el('span', { text: `${occasion.text()} ` }), button(t('Celebrate'), () => celebrate(occasion.emojis), 'ghost small')]
    add(el('div', { class: 'sys occasion' }, line), () => void setItem(OFF_KEY, today).catch(() => {}))
  }
  // A computer that slept through midnight has its timer late.
  document.addEventListener('visibilitychange', () => document.hidden || void look())
  void look()
}
