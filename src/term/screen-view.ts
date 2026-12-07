// Screen share, browser end (ARCHITECTURE section 5.8): draws the SCREEN frames of a screen
// session (src/p2p/term-core.mjs) on a canvas and, once this device controls the session,
// turns pointer, wheel and key events on it into POINTER and KEY frames. src/term/view.ts
// owns the connection and hands this view each decrypted SCREEN payload.
//
// Tiles are decoded in parallel but drawn in the order they arrived, so an older tile never
// lands over a newer one, and an update is acknowledged only once all of it is on the canvas:
// the agent sends nothing more to this device until then. Keys go by KeyboardEvent.code, the
// physical key, so the host's keyboard layout decides the character, as it does for a keyboard
// plugged into the host.
//
// Sizes and the pointer marker's position are set through element.style, which is a CSSOM
// write and allowed under the production style-src 'self'; only style attributes in markup
// and <style> elements are refused.

import './screen-view.css'
import * as core from '../p2p/term-core.mjs'
import { button, el } from '../shell/ui'

export interface ScreenView {
  element: HTMLElement
  handle(payload: Uint8Array): void
  setControl(on: boolean): void
  destroy(): void
}

const NOTCH_PX = 100
const LINE_PX = 40
const PAGE_PX = 800

type KeyboardLock = { lock?: (codes?: string[]) => Promise<void>; unlock?: () => void }
const keyboardLock = (): KeyboardLock | undefined => (navigator as Navigator & { keyboard?: KeyboardLock }).keyboard

export function createScreenView(opts: { send: (type: number, payload: Uint8Array) => void }): ScreenView {
  const canvas = el('canvas', { class: 'screen-canvas', tabindex: '0', 'aria-label': 'Shared screen' }) as HTMLCanvasElement
  const g = canvas.getContext('2d', { alpha: false })
  const marker = el('div', { class: 'screen-pointer', 'aria-hidden': 'true', hidden: '' })
  const stage = el('div', { class: 'screen-stage', hidden: '' }, [canvas, marker])
  const area = el('div', { class: 'screen-area' }, [stage])
  const hint = el('span', { class: 'muted small screen-hint', text: 'Watching only.' })
  const fullBtn = button('Full screen', () => void toggleFullscreen(), 'ghost small')
  const element = el('div', { class: 'screen-view' }, [el('div', { class: 'screen-toolbar' }, [fullBtn, hint]), area])

  let width = 0
  let height = 0
  let control = false
  let destroyed = false
  let chain: Promise<void> = Promise.resolve()
  const heldKeys = new Set<string>()
  const heldButtons = new Set<number>()
  let last = { x: 0, y: 0 }
  let moveFrame = 0
  let wheelX = 0
  let wheelY = 0

  // ----- drawing -----

  const fit = () => {
    if (!width || !height) return
    const r = area.getBoundingClientRect()
    const scale = Math.min(r.width / width, r.height / height)
    if (!(scale > 0)) return
    stage.style.width = `${Math.floor(width * scale)}px`
    stage.style.height = `${Math.floor(height * scale)}px`
  }
  const resizeObserver = new ResizeObserver(fit)
  resizeObserver.observe(area)

  const queue = (step: () => void | Promise<void>) => {
    chain = chain.then(step).catch(() => {})
  }

  function handle(payload: Uint8Array): void {
    if (destroyed) return
    const b = payload.buffer instanceof ArrayBuffer ? (payload as Uint8Array<ArrayBuffer>) : new Uint8Array(payload)
    const m = core.decodeScreen(b)
    if (!m) return
    if (m.op === 1) {
      queue(() => {
        width = m.width
        height = m.height
        canvas.width = width
        canvas.height = height
        if (g) {
          g.fillStyle = '#000'
          g.fillRect(0, 0, width, height)
        }
        stage.hidden = !width || !height
        fit()
      })
    } else if (m.op === 2) {
      // Decoding starts now, for every tile at once; drawing waits its turn.
      const decoded = m.tiles.map((t) => createImageBitmap(new Blob([t.png], { type: 'image/png' })))
      queue(async () => {
        const bitmaps = await Promise.allSettled(decoded)
        bitmaps.forEach((r, i) => {
          if (r.status !== 'fulfilled') return
          if (!destroyed && g) g.drawImage(r.value, m.tiles[i].x, m.tiles[i].y)
          r.value.close()
        })
      })
    } else {
      queue(() => {
        if (destroyed) return
        if (width && height) {
          marker.style.left = `${(Math.min(m.x, width - 1) / width) * 100}%`
          marker.style.top = `${(Math.min(m.y, height - 1) / height) * 100}%`
          marker.hidden = false
        }
        opts.send(core.F.ACK, core.encodeAck(m.seq))
      })
    }
  }

  // ----- input -----

  /** Framebuffer pixel under a client position, clamped to the desktop. */
  const at = (e: { clientX: number; clientY: number }) => {
    const r = canvas.getBoundingClientRect()
    if (!r.width || !r.height || !width || !height) return last
    const clamp = (v: number, n: number) => Math.max(0, Math.min(n - 1, Math.floor(v)))
    return { x: clamp(((e.clientX - r.left) / r.width) * width, width), y: clamp(((e.clientY - r.top) / r.height) * height, height) }
  }
  const pointer = (kind: number, p: { x: number; y: number }, b = 0, dx = 0, dy = 0) => opts.send(core.F.POINTER, core.encodePointer(kind, p.x, p.y, b, dx, dy))
  const flushMove = () => {
    if (!moveFrame) return
    cancelAnimationFrame(moveFrame)
    moveFrame = 0
    pointer(core.POINTER_KIND.MOVE, last)
  }

  function releaseAll(): void {
    flushMove()
    for (const code of heldKeys) opts.send(core.F.KEY, core.encodeKey(code, false))
    for (const b of heldButtons) pointer(core.POINTER_KIND.UP, last, b)
    heldKeys.clear()
    heldButtons.clear()
  }

  const onPointerMove = (e: PointerEvent) => {
    if (!control) return
    last = at(e)
    moveFrame ||= requestAnimationFrame(() => {
      moveFrame = 0
      if (control) pointer(core.POINTER_KIND.MOVE, last)
    })
  }
  const onPointerDown = (e: PointerEvent) => {
    if (!control) return
    canvas.focus({ preventScroll: true })
    e.preventDefault()
    if (e.button < 0 || e.button >= core.BUTTONS) return
    last = at(e)
    flushMove()
    canvas.setPointerCapture(e.pointerId)
    heldButtons.add(e.button)
    pointer(core.POINTER_KIND.DOWN, last, e.button)
  }
  const onPointerUp = (e: PointerEvent) => {
    if (!control || !heldButtons.delete(e.button)) return
    last = at(e)
    flushMove()
    pointer(core.POINTER_KIND.UP, last, e.button)
  }
  const onPointerCancel = () => {
    flushMove()
    for (const b of heldButtons) pointer(core.POINTER_KIND.UP, last, b)
    heldButtons.clear()
  }
  const onWheel = (e: WheelEvent) => {
    if (!control) return
    e.preventDefault()
    const k = e.deltaMode === 1 ? LINE_PX : e.deltaMode === 2 ? PAGE_PX : 1
    wheelX += e.deltaX * k
    wheelY += e.deltaY * k
    const nx = Math.trunc(wheelX / NOTCH_PX)
    const ny = Math.trunc(wheelY / NOTCH_PX)
    if (!nx && !ny) return
    wheelX -= nx * NOTCH_PX
    wheelY -= ny * NOTCH_PX
    last = at(e)
    flushMove()
    const cap = (n: number) => Math.max(-100, Math.min(100, n))
    pointer(core.POINTER_KIND.WHEEL, last, 0, cap(nx), cap(ny))
  }
  const onContextMenu = (e: Event) => {
    if (control) e.preventDefault()
  }
  const onKey = (e: KeyboardEvent) => {
    if (!control || e.isComposing || !Object.hasOwn(core.KEY_CODES, e.code)) return
    e.preventDefault()
    if (e.type === 'keydown') {
      heldKeys.add(e.code)
      opts.send(core.F.KEY, core.encodeKey(e.code, true))
    } else if (heldKeys.delete(e.code)) opts.send(core.F.KEY, core.encodeKey(e.code, false))
  }
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') releaseAll()
  }

  canvas.addEventListener('pointermove', onPointerMove)
  canvas.addEventListener('pointerdown', onPointerDown)
  canvas.addEventListener('pointerup', onPointerUp)
  canvas.addEventListener('pointercancel', onPointerCancel)
  canvas.addEventListener('wheel', onWheel, { passive: false })
  canvas.addEventListener('contextmenu', onContextMenu)
  canvas.addEventListener('keydown', onKey)
  canvas.addEventListener('keyup', onKey)
  canvas.addEventListener('blur', releaseAll)
  document.addEventListener('visibilitychange', onVisibility)

  // ----- full screen -----

  // In full screen, the Keyboard Lock API (Chromium) lets Escape and the like reach the host
  // instead of the browser; holding Escape still leaves full screen.
  const syncLock = () => {
    const full = document.fullscreenElement === element
    fullBtn.textContent = full ? 'Exit full screen' : 'Full screen'
    if (full && control)
      void keyboardLock()
        ?.lock?.()
        ?.catch(() => {})
    else keyboardLock()?.unlock?.()
  }
  async function toggleFullscreen(): Promise<void> {
    try {
      if (document.fullscreenElement === element) await document.exitFullscreen()
      else await element.requestFullscreen()
    } catch {
      /* refused, or not supported here */
    }
  }
  document.addEventListener('fullscreenchange', syncLock)

  function setControl(on: boolean): void {
    if (control === on) return
    if (!on) releaseAll()
    control = on
    canvas.classList.toggle('control', on)
    hint.textContent = on ? 'Click the screen to type into it.' : 'Watching only.'
    syncLock()
  }

  function destroy(): void {
    if (destroyed) return
    releaseAll()
    control = false
    destroyed = true
    resizeObserver.disconnect()
    document.removeEventListener('visibilitychange', onVisibility)
    document.removeEventListener('fullscreenchange', syncLock)
    keyboardLock()?.unlock?.()
    if (document.fullscreenElement === element) void document.exitFullscreen().catch(() => {})
  }

  return { element, handle, setControl, destroy }
}
