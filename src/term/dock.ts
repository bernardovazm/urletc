// A bar over a picture that is moved out of the way of what is under it: dragged, or with the arrow
// keys on its grip, to the nearest corner or middle of the top or bottom edge. A place and no point,
// so that it is at hand in a window of any size and in full screen.

import { GripVertical } from 'lucide'
import { t } from '../core/i18n'
import { icon } from '../shell/icons'
import { button } from '../shell/ui'

const ACROSS = ['left', 'middle', 'right'] as const
const DOWN = ['top', 'bottom'] as const
const SLOP = 4 // px of a press that is no drag yet

/** Puts a grip at the start of `bar`, which lies over `on`, and the bar where it was left under `key`. */
export function dock(bar: HTMLElement, on: HTMLElement, key: string): void {
  const read = (): [number, number] => {
    try {
      const [y, x] = (localStorage.getItem(key) ?? '').split(' ')
      return [Math.max(0, DOWN.indexOf(y as 'top')), x ? Math.max(0, ACROSS.indexOf(x as 'left')) : 1]
    } catch {
      return [0, 1]
    }
  }
  let [y, x] = read()
  const put = (ny: number, nx: number) => {
    y = Math.min(Math.max(ny, 0), DOWN.length - 1)
    x = Math.min(Math.max(nx, 0), ACROSS.length - 1)
    bar.dataset.dock = `${DOWN[y]} ${ACROSS[x]}`
  }
  const keep = () => {
    try {
      localStorage.setItem(key, bar.dataset.dock!)
    } catch {
      // Without storage it is where it was put until the bar goes.
    }
  }
  put(y, x)

  const grip = button(icon(GripVertical), () => {}, 'icon sm dock-grip', t('Move this bar: drag it, or press an arrow key'))
  bar.prepend(grip)
  grip.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] }[e.key]
    if (!step) return
    e.preventDefault()
    e.stopPropagation()
    put(y + step[0], x + step[1])
    keep()
  })

  let from: { id: number; x: number; y: number; moved: boolean } | null = null
  const drop = () => {
    from = null
    bar.classList.remove('dragged')
    bar.style.translate = ''
  }
  bar.addEventListener('pointerdown', (e) => {
    e.stopPropagation() // the picture under it is dragged too, when zoomed
    const what = (e.target as Element).closest('button, input, a')
    if (e.button || from || (what && what !== grip)) return
    from = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false }
    bar.setPointerCapture(e.pointerId)
  })
  bar.addEventListener('pointermove', (e) => {
    if (e.pointerId !== from?.id) return
    const [dx, dy] = [e.clientX - from.x, e.clientY - from.y]
    if (!from.moved && Math.hypot(dx, dy) < SLOP) return
    from.moved = true
    bar.classList.add('dragged')
    bar.style.translate = `${dx}px ${dy}px`
  })
  bar.addEventListener('pointerup', (e) => {
    if (e.pointerId !== from?.id) return
    const { moved } = from
    const [b, w] = [bar.getBoundingClientRect(), on.getBoundingClientRect()]
    drop()
    if (moved) {
      // By where its middle is: what is wider than a third of the picture could not reach the corners.
      const free = w.width - b.width
      const at = free > 0 ? (b.left - w.left) / free : 0.5
      put(b.top + b.height / 2 > w.top + w.height / 2 ? 1 : 0, at < 0.3 ? 0 : at > 0.7 ? 2 : 1)
      keep()
    }
    // The keys go on to the picture, and the bar out of the way.
    if (bar.contains(document.activeElement)) on.focus({ preventScroll: true })
  })
  bar.addEventListener('pointercancel', drop)
}
