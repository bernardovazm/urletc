// The width of the column of messages, dragged at either edge of it. All that lines up with the column
// takes it from --maxw (tokens.css), which stays the stylesheet's until somebody drags; meanwhile a card
// may spread over the whole page (`.spread`).

import { t } from '../core/i18n'
import { getItem, removeItem, setItem } from '../core/store'
import { el } from './ui'

const KEY = 'feed-width'
const LEAST = 480
const MOST = 2400
const STEP = 40

/** The two edges, for the column in `feed`, the box that scrolls it. */
export async function widthEdges(feed: HTMLElement): Promise<HTMLElement[]> {
  const root = document.documentElement
  const own = parseFloat(getComputedStyle(root).getPropertyValue('--maxw')) || 760
  const stored = await getItem<unknown>(KEY).catch(() => undefined)
  let width: number | null = null
  const most = () => {
    const { paddingLeft, paddingRight } = getComputedStyle(feed)
    return Math.max(LEAST, Math.min(MOST, feed.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight)))
  }
  /** As wide as it is seen, where there is no room for what is set. */
  const now = () => (width === null && feed.querySelector('.spread') ? most() : Math.min(width ?? own, most()))
  const say = () => {
    edges[1].setAttribute('aria-valuenow', String(Math.round(now())))
    edges[1].setAttribute('aria-valuemax', String(Math.round(most())))
    // The bar the messages scroll by, which has room at both sides, or none where it lies over them.
    edges[1].style.setProperty('--bar', `${(feed.offsetWidth - feed.clientWidth) / 2}px`)
  }
  const set = (to: number | null) => {
    width = to === null ? null : Math.round(Math.max(LEAST, Math.min(MOST, to)))
    root.classList.toggle('own-width', width !== null)
    if (width === null) root.style.removeProperty('--maxw')
    else root.style.setProperty('--maxw', `${width}px`)
    say()
  }
  const keep = () => void (width === null ? removeItem(KEY) : setItem(KEY, width)).catch(() => {})
  const title = t('Drag to change the width. A double click sets it back')
  const edges = [
    el('div', { class: 'width-edge', title, 'aria-hidden': 'true' }),
    el('div', {
      class: 'width-edge end',
      title,
      role: 'separator',
      tabindex: '0',
      'aria-orientation': 'vertical',
      'aria-label': t('Width of the messages'),
      'aria-valuemin': String(LEAST),
    }),
  ]
  for (const edge of edges) {
    let from: { x: number; width: number; moved: boolean } | null = null
    edge.addEventListener('pointerdown', (e) => {
      if (e.button) return
      e.preventDefault()
      edge.setPointerCapture(e.pointerId)
      from = { x: e.clientX, width: now(), moved: false }
      root.classList.add('widening')
    })
    edge.addEventListener('pointermove', (e) => {
      if (!from || (!from.moved && Math.abs(e.clientX - from.x) < 3)) return
      from.moved = true
      // The column stays in the middle, so both of its edges move.
      set(Math.min(most(), from.width + 2 * (e.clientX - from.x) * (edge === edges[1] ? 1 : -1)))
    })
    const done = () => {
      if (from?.moved) keep()
      from = null
      root.classList.remove('widening')
    }
    edge.addEventListener('pointerup', done)
    edge.addEventListener('pointercancel', done)
    // It lies beside the messages rather than in them, and they scroll there as well.
    edge.addEventListener('wheel', (e) => feed.scrollBy(0, e.deltaY * (e.deltaMode ? 20 : 1)), { passive: true })
    edge.addEventListener('dblclick', () => {
      set(null)
      keep()
    })
  }
  new ResizeObserver(say).observe(feed)
  edges[1].addEventListener('keydown', (e) => {
    const to = { ArrowLeft: now() - STEP, ArrowRight: now() + STEP, Home: LEAST, End: most(), Enter: null }[e.key]
    if (to === undefined) return
    e.preventDefault()
    set(to === null ? null : Math.min(most(), to))
    keep()
  })
  set(typeof stored === 'number' && Number.isFinite(stored) ? stored : null)
  return edges
}
