// A closer look at one picture of the stage: the wheel or a pinch enlarges it around the pointer and
// a drag moves it. Only the drawing changes, on this device, and what is drawn larger is the picture
// as it arrives, which often has more lines than its tile.

export const MAX_ZOOM = 8

/** How much larger, and where the picture's left and top edges are, as a part of its box (0 to
 *  1 - scale). */
export interface View {
  scale: number
  x: number
  y: number
}
export const WHOLE: View = { scale: 1, x: 0, y: 0 }

/** The empty bars at the left and at the top of a picture shaped otherwise than its box, as a part
 *  of the box. The right and the bottom have the same. */
export interface Bars {
  x: number
  y: number
}
const NONE: Bars = { x: 0, y: 0 }

/** The nearest view with the picture over the whole box, or in its middle while it is smaller. */
function held({ scale, x, y }: View, bars: Bars): View {
  const edge = (v: number, bar: number) => ((1 - 2 * bar) * scale < 1 ? (1 - scale) / 2 : Math.min(-bar * scale, Math.max(1 - (1 - bar) * scale, v)))
  return { scale, x: edge(x, bars.x), y: edge(y, bars.y) }
}
/** `by` times larger, keeping what is at (px, py) of the box where it is. */
export function zoomAt(v: View, by: number, px: number, py: number, bars = NONE): View {
  const scale = Math.min(MAX_ZOOM, v.scale * by)
  // Only on the way out: a slow pinch in goes by steps smaller than this.
  if (scale <= 1 || (by < 1 && scale < 1.03)) return WHOLE
  const k = scale / v.scale
  return held({ scale, x: px - (px - v.x) * k, y: py - (py - v.y) * k }, bars)
}
export const panBy = (v: View, dx: number, dy: number, bars = NONE): View => held({ scale: v.scale, x: v.x + dx, y: v.y + dy }, bars)

/** What one wheel event multiplies the size by. A trackpad pinch comes as a wheel with Ctrl held and
 *  steps of a few units, a mouse notch as one of a hundred or so. */
export function wheelFactor(e: Pick<WheelEvent, 'deltaY' | 'deltaMode' | 'ctrlKey'>): number {
  const d = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1)
  return Math.exp(-Math.min(240, Math.max(-240, d)) * (e.ctrlKey && Math.abs(d) < 50 ? 0.01 : 0.002))
}

/** Whether a wheel over `from` scrolls something. */
function scrolls(from: Element): boolean {
  for (let n: Element | null = from; n; n = n.parentElement) {
    if (n.scrollHeight > n.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(n).overflowY)) return true
    if (n === document.fullscreenElement) return false
  }
  return false
}

const DRAG_PX = 4 // less than this is a click whose hand shook

export interface Zoom {
  /** Takes a key pressed on the focused tile; false for one that is not for the zoom. */
  key(name: string): boolean
  reset(): void
}
/** Makes `picture` zoomable inside `box`, which clips it and takes the pointer. */
export function zoomable(box: HTMLElement, picture: HTMLVideoElement, o: { allowed: () => boolean; changed: (v: View) => void }): Zoom {
  let view = WHOLE
  const set = (v: View) => {
    if (v === view) return
    view = v
    const on = v.scale > 1
    box.classList.toggle('zoomed', on)
    picture.style.transform = on ? `translate(${v.x * 100}%, ${v.y * 100}%) scale(${v.scale})` : ''
    o.changed(v)
  }
  /** The picture's box as it is without the zoom. */
  const frame = () => {
    const r = picture.getBoundingClientRect()
    const [w, h] = [r.width / view.scale, r.height / view.scale]
    const [vw, vh] = [picture.videoWidth, picture.videoHeight]
    const fit = vw && vh && w && h && getComputedStyle(picture).objectFit === 'contain' ? Math.min(w / vw, h / vh) : 0
    const bars = fit ? { x: (1 - (vw * fit) / w) / 2, y: (1 - (vh * fit) / h) / 2 } : NONE
    return { w, h, left: r.left - view.x * w, top: r.top - view.y * h, bars }
  }
  const at = (x: number, y: number, by: number) => {
    const f = frame()
    if (f.w && f.h) set(zoomAt(view, by, (x - f.left) / f.w, (y - f.top) / f.h, f.bars))
  }
  const onControl = (t: EventTarget | null) => !!(t as HTMLElement | null)?.closest?.('button, input, select, label, a')

  box.addEventListener(
    'wheel',
    (e) => {
      if (!o.allowed() || (view.scale === 1 && e.deltaY >= 0 && !e.ctrlKey)) return
      if (!e.ctrlKey && !e.metaKey && view.scale === 1 && scrolls(box)) return
      e.preventDefault()
      at(e.clientX, e.clientY, wheelFactor(e))
    },
    { passive: false },
  )

  const down = new Map<number, { x: number; y: number }>()
  let dragging = false
  box.addEventListener('pointerdown', (e) => {
    if (e.button || !o.allowed() || onControl(e.target)) return
    if (e.pointerType !== 'touch' && view.scale === 1) return
    down.set(e.pointerId, { x: e.clientX, y: e.clientY })
    dragging = down.size > 1
  })
  box.addEventListener('pointermove', (e) => {
    const was = down.get(e.pointerId)
    if (!was) return
    if (e.pointerType !== 'touch' && !(e.buttons & 1)) return up(e) // let go outside the box
    const now = { x: e.clientX, y: e.clientY }
    const other = [...down].find(([id]) => id !== e.pointerId)?.[1]
    if (!dragging) {
      if (view.scale === 1 || Math.hypot(now.x - was.x, now.y - was.y) < DRAG_PX) return
      dragging = true
    }
    if (!box.hasPointerCapture(e.pointerId)) box.setPointerCapture(e.pointerId)
    box.classList.add('dragged')
    down.set(e.pointerId, now)
    if (other) {
      const [a, b] = [Math.hypot(was.x - other.x, was.y - other.y), Math.hypot(now.x - other.x, now.y - other.y)]
      if (a > 0) at((now.x + other.x) / 2, (now.y + other.y) / 2, b / a)
      return
    }
    const f = frame()
    if (f.w && f.h) set(panBy(view, (now.x - was.x) / f.w, (now.y - was.y) / f.h, f.bars))
  })
  function up(e: PointerEvent): void {
    down.delete(e.pointerId)
    if (down.size) return
    dragging = false
    box.classList.remove('dragged')
  }
  box.addEventListener('pointerup', up)
  box.addEventListener('pointercancel', up)
  // The box takes another shape with the window, the layout and full screen, and the picture when
  // another window is shared.
  const fit = () => view.scale > 1 && set(panBy(view, 0, 0, frame().bars))
  new ResizeObserver(fit).observe(picture)
  picture.addEventListener('resize', fit)
  return {
    reset: () => set(WHOLE),
    key(name) {
      const v = zoomKey(view, name, frame().bars)
      if (!v || !o.allowed()) return false
      set(v)
      return true
    },
  }
}

/** The view a key asks for, or null for a key that is not for the zoom. */
export function zoomKey(v: View, key: string, bars = NONE): View | null {
  if (key === '+' || key === '=') return zoomAt(v, 1.25, 0.5, 0.5, bars)
  if (v.scale === 1) return null
  if (key === '-') return zoomAt(v, 0.8, 0.5, 0.5, bars)
  if (key === '0') return WHOLE
  const step = { ArrowLeft: [0.1, 0], ArrowRight: [-0.1, 0], ArrowUp: [0, 0.1], ArrowDown: [0, -0.1] }[key]
  return step ? panBy(v, step[0], step[1], bars) : null
}
