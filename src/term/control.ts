// Mouse and keyboard of a computer whose whole screen is shared in a room, from the picture of it
// (ARCHITECTURE 5.8): a request to the urletc on that computer, under the same password and the same
// question at the computer as its terminal. The console loads this on the press of Control.

import { Keyboard, Maximize, Minimize, X } from 'lucide'
import { t } from '../core/i18n'
import { holdUpdateWhile } from '../core/update-hold'
import type { SharedScreen } from '../p2p/session'
import * as core from '../p2p/term-core.mjs'
import type { InputRecord, Monitor } from '../p2p/term-core.mjs'
import { icon } from '../shell/icons'
import { button, el, waitingText } from '../shell/ui'
import { byeReason, dial, type Dial } from './dial'
import { dock } from './dock'
import { SCAN, videoPoint } from './input'
import { watchShells, type ShellAgent } from './shells'

export interface ControlOptions {
  /** The tile, which takes the pointer and the keys and holds the bar. */
  wrap: HTMLElement
  video: HTMLVideoElement
  code: string
  relayOnly: boolean
  screen: SharedScreen
  /** Who shares it, as this page names them. */
  who: string
  /** This device's name, which the person there sees. */
  as: string
  fullScreen: () => void
  /** It ended and its bar is gone. */
  onClose: () => void
}
export interface Control {
  /** The share shows something else now. */
  update(screen: SharedScreen): void
  close(): void
}

const FIND_MS = 60_000
const AGAIN_MS = 20_000 // how long a dropped connection is looked for before it says so
const BACK_MS = 300_000 // and after that: a computer short of memory can stand still for minutes
const LOOK_MS = 12_000 // as the Shells list
const ASK_WAIT = 125_000 // the agent waits ASK_MS (120 s) for an answer there
const FOLD_MS = 2_500
const MOVE_MS = 16
const KEEP_MS = 500 // the computer lets go of what is held after 1.5 s without a frame
const MAX_UNSENT = 4 // frames on the way before pointer moves wait and merge
const LONG_PRESS_MS = 500
const SLOP = 8 // px a finger may shift in a tap

export function startControl(o: ControlOptions): Control {
  const { wrap, video } = o
  let line: Dial | null = null
  let screen = o.screen
  let closed = false
  let on = false
  let again = false
  let name = ''
  let screens: Monitor[] = []
  let monitor = -1 // the one input goes to; -1 while nobody knows which is shared
  let timer = 0
  let foldTimer = 0
  let stopLooking: (() => void) | null = null
  const unhold = holdUpdateWhile(() => on)

  // ---------- the bar ----------
  const status = el('span', { class: 'control-status', role: 'status' })
  const extra = el('span', { class: 'control-extra' })
  const stopButton = button(icon(X), () => close(), 'icon sm control-stop', t('Stop control (Ctrl+Alt+Shift+Q)'))
  const fsButton = button(icon(Maximize), o.fullScreen, 'icon sm')
  const typed = el('input', {
    class: 'control-typed',
    autocomplete: 'off',
    autocapitalize: 'none',
    autocorrect: 'off',
    spellcheck: 'false',
    'aria-label': t('Type on that computer'),
  }) as HTMLInputElement
  const keysButton = button(icon(Keyboard), () => typed.focus({ preventScroll: true }), 'icon sm hidden', t('Keyboard'))
  const bar = el('div', { class: 'control-bar', role: 'group', 'aria-label': t('Control of that computer') }, [status, extra, typed, keysButton, fsButton, stopButton])
  const say = (text: string, ...more: HTMLElement[]) => {
    status.replaceChildren(...waitingText(text))
    extra.replaceChildren(...more)
    unfold()
  }
  const unfold = () => {
    clearTimeout(foldTimer)
    bar.classList.remove('folded')
  }
  /** Out of the way of what is at the top of that screen, until it is pointed at. */
  const fold = () => {
    clearTimeout(foldTimer)
    foldTimer = window.setTimeout(() => bar.classList.add('folded'), FOLD_MS)
  }
  const syncFs = () => {
    const full = document.fullscreenElement === wrap
    fsButton.replaceChildren(icon(full ? Minimize : Maximize))
    // Chromium only, and only in full screen: Alt+Tab, Esc and the Windows key come here too.
    const keyboard = (navigator as { keyboard?: { lock?: () => Promise<void>; unlock?: () => void } }).keyboard
    fsButton.title = full ? t('Exit full screen') : keyboard?.lock ? t('Full screen, which also takes Alt+Tab and the Windows key') : t('Full screen')
    fsButton.setAttribute('aria-label', fsButton.title)
    if (full && on) void keyboard?.lock?.().catch(() => {})
    else keyboard?.unlock?.()
  }

  // ---------- the connection ----------
  const wait = (ms: number, then: () => void) => {
    clearTimeout(timer)
    timer = window.setTimeout(then, ms)
  }
  const ended = (why: string, retry = true) => {
    if (closed) return
    stopLooking?.()
    clearTimeout(timer)
    detach()
    line?.hangUp()
    line = null
    again = false
    say(why, ...(retry ? [button(t('Try again'), begin, 'small')] : []))
  }
  const notThere = () => t('The computer did not answer. urletc has to be running there, in this room, with screen control on.')
  const askPassword = (computer: string, wrong: boolean) =>
    new Promise<string | null>((resolve) => {
      const input = el('input', { class: 'control-password', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', 'aria-label': t('Password') }) as HTMLInputElement
      const form = el('form', {}, [input, el('button', { type: 'submit', class: 'small', text: t('Connect') })])
      form.addEventListener('submit', (e) => {
        e.preventDefault()
        if (core.normPassword(input.value)) resolve(input.value)
        else say(t('The password is 12 letters and digits.'), form)
        input.focus()
      })
      say(wrong ? t('Wrong password.') : t('{name} requires a password', { name: computer }), form)
      input.focus()
    })

  function connect(id: string): void {
    const looking = () => say(again ? t('Reconnecting…') : t('Connecting to that computer…'))
    const give = () => ended(mine.wrong ? t('Wrong password.') : again ? t('{name} stopped answering.', { name }) : notThere())
    looking()
    if (again)
      wait(AGAIN_MS, () => {
        if (!mine.wrong) say(t('{name} is not answering. Control comes back when it does.', { name }))
        wait(BACK_MS, give)
      })
    else wait(FIND_MS, give)
    const mine = dial({
      code: o.code,
      agentId: id,
      relayOnly: o.relayOnly,
      password: askPassword,
      onWait(what) {
        clearTimeout(timer)
        if (what === 'queue') say(t('Waiting for what this page already runs on that computer…'))
        else if (what === 'computer') {
          looking()
          wait(FIND_MS, give)
        }
      },
      async onOpen() {
        name = mine.name
        wait(FIND_MS, give)
        await mine.send(core.F.CONTROL, core.encodeJson({ op: 'start', name: o.as, screen: screen.mon, w: video.videoWidth, h: video.videoHeight }))
      },
      onFrame(type, payload) {
        if (type === core.F.WAIT) {
          say(t('Waiting for someone at {label} to allow this device. It shows there as {mark}.', { label: name, mark: mine.mark }))
          wait(ASK_WAIT, () => ended(t('Nobody at the computer allowed this device.')))
        } else if (type === core.F.STATE) {
          looking()
          wait(FIND_MS, give)
        } else if (type === core.F.BYE) ended(byeReason(payload) || t('The other side ended the session.'))
        else if (type === core.F.CONTROL) heard(core.decodeJson(payload))
      },
      onEnd(why, reason) {
        const was = on
        detach()
        if (why !== 'dropped' || reason || !was) return ended(reason || t('The connection dropped.'))
        again = true
        connect(id)
      },
    })
    line = mine
  }
  // What the program says, from another computer: read as such.
  function heard(data: unknown): void {
    const m = data as { on?: unknown; status?: unknown; screens?: unknown; screen?: unknown } | null
    if (Array.isArray(m?.screens)) {
      screens = (m.screens as Monitor[]).filter((s) => Number.isInteger(s?.i) && s.w > 0 && s.h > 0).slice(0, 16)
      monitor = Number(m.screen)
      if (m.on === 1) {
        clearTimeout(timer)
        again = false
        attach()
      }
      return steady()
    }
    if (typeof m?.status !== 'string' || !on) return
    const why: Record<string, string> = {
      locked: t('That computer is locked, or shows a question that only someone there can answer.'),
      admin: t('The window there runs as administrator, which takes no input from here.'),
      own: t("The windows of urletc's icon there take no input from here."),
      person: t('Someone there is using the mouse.'),
    }
    if (why[m.status]) say(why[m.status])
    else steady()
  }
  function steady(): void {
    if (!screens.some((s) => s.i === monitor)) return pickMonitor()
    say(t('You control {name}', { name }))
    fold()
  }
  function useMonitor(i: number): void {
    monitor = i
    void line?.send(core.F.CONTROL, core.encodeJson({ op: 'screen', i }))
  }
  function pickMonitor(): void {
    const byPlace = [...screens].sort((a, b) => a.x - b.x || a.y - b.y)
    say(
      t('Which of its monitors is this?'),
      ...byPlace.map((s, n) =>
        button(
          `${n + 1}: ${s.w}×${s.h}`,
          () => {
            useMonitor(s.i)
            steady()
            wrap.focus({ preventScroll: true })
          },
          'small',
        ),
      ),
    )
  }
  /** The page that shares did not find a urletc on its computer, which a network can hide from it. */
  function choose(): void {
    const wanted = () =>
      off.length
        ? say(t('Screen control is off on {name}. {who} can turn it on from the urletc icon there.', { name: off.map((a) => a.name).join(', '), who: o.who }))
        : say(
            t('To control this screen, {who} has to run urletc on that Windows computer, in this room and with screen control on.', { who: o.who }),
            el('a', { href: '/#/t/download', target: '_blank', rel: 'noopener' }, [t('Download App')]),
          )
    say(t('Looking for that computer in this room…'))
    let found: ShellAgent[] = []
    let off: ShellAgent[] = []
    let waited = false
    const stop = watchShells(o.code, o.relayOnly, (list) => {
      // One the sharing page named, where control is off, is that computer: no other is offered.
      off = list.filter((a) => a.controlOff && (screen.off ? a.id === screen.off : !a.here))
      found = list.filter((a) => a.control && !a.here && !screen.off)
      if (!found.length) return void ((waited || (screen.off && off.length)) && wanted())
      const pick = (a: ShellAgent) => {
        stopLooking?.()
        connect(a.id)
      }
      say(t('Which computer is this?'), ...found.map((a) => button(a.name, () => pick(a), 'small')))
    })
    wait(LOOK_MS, () => {
      waited = true
      if (!found.length) wanted()
    })
    stopLooking = () => {
      stopLooking = null
      clearTimeout(timer)
      stop()
    }
  }
  function begin(): void {
    stopLooking?.()
    if (screen.pc) connect(screen.pc)
    else choose()
  }

  // ---------- what goes there ----------
  const records: InputRecord[] = []
  const held = new Set<number>() // scan codes
  let buttons = 0
  let at: [number, number] = [0, 0]
  let moved = false
  let wheel = [0, 0]
  let moveTimer = 0
  let unsent = 0
  let sentAt = 0
  let sending: Promise<unknown> = Promise.resolve()

  const send = (list: InputRecord[]) => {
    const to = line
    if (!to || !on) return
    unsent++
    sentAt = performance.now()
    sending = sending
      .then(() => to.send(core.F.INPUT, core.encodeInput(list)))
      .catch(() => {})
      .finally(() => unsent--)
  }
  /** The last move and what the wheel turned since, as records. */
  const gather = () => {
    if (moved) records.push([core.INPUT.POINTER, buttons, ...at])
    moved = false
    const [dx, dy] = wheel.map((d) => Math.max(-32000, Math.min(32000, Math.trunc(d))))
    if (dx || dy) {
      records.push([core.INPUT.WHEEL, 0, dx, dy])
      wheel = [wheel[0] - dx, wheel[1] - dy]
    }
  }
  const flush = () => {
    clearTimeout(moveTimer)
    moveTimer = 0
    gather()
    while (records.length) send(records.splice(0, core.MAX_INPUTS))
  }
  const later = () => {
    moveTimer ||= window.setTimeout(() => {
      moveTimer = 0
      if (unsent > MAX_UNSENT) later()
      else flush()
    }, MOVE_MS)
  }
  const now = (...list: InputRecord[]) => {
    gather()
    records.push(...list)
    flush()
  }
  /** The pointer at `p` with `mask` held: at once when a button changed. */
  const point = (p: [number, number], mask: number) => {
    const changed = mask !== buttons
    if (changed) gather()
    at = p
    buttons = mask
    if (changed) now([core.INPUT.POINTER, mask, ...p])
    else {
      moved = true
      later()
    }
  }
  const key = (scan: number, down: boolean): InputRecord => [core.INPUT.KEY, down ? 1 : 0, scan, 0]
  const letGo = () => {
    if (!held.size && !buttons) return
    const list = [...held].map((scan) => key(scan, false))
    held.clear()
    if (buttons) list.push([core.INPUT.POINTER, (buttons = 0), ...at])
    now(...list)
  }
  let keeper = 0

  // ---------- pointer, wheel and keys on the tile ----------
  const inBar = (e: Event) => e.target instanceof Node && bar.contains(e.target)
  const mine = (e: Event) => {
    e.preventDefault()
    e.stopImmediatePropagation()
  }
  const onPointer = (e: PointerEvent) => {
    if (inBar(e) && !buttons) return
    e.stopImmediatePropagation()
    if (e.type === 'pointerdown') {
      e.preventDefault()
      wrap.focus({ preventScroll: true })
      wrap.setPointerCapture(e.pointerId)
    }
    if (e.pointerType === 'touch') return onTouch(e)
    const p = videoPoint(video, e.clientX, e.clientY, !!buttons) ?? (buttons ? at : null)
    // A press starts on the picture. One that comes in held, from a selection in the chat say, is
    // none there: its end may happen outside, where nothing here hears of it.
    const held = e.type === 'pointerdown' || (buttons && e.type !== 'pointercancel')
    if (p) point(p, held ? e.buttons & 31 : 0)
  }
  const onWheel = (e: WheelEvent) => {
    if (inBar(e)) return
    mine(e)
    if (!videoPoint(video, e.clientX, e.clientY)) return
    // A notch is 100 px, or 3 lines, here and 120 there.
    const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 960 : 1.2
    wheel = [wheel[0] + e.deltaX * unit, wheel[1] + e.deltaY * unit]
    later()
  }
  const onKey = (e: KeyboardEvent) => {
    const focus = document.activeElement
    if (!wrap.contains(focus) || bar.contains(focus)) return
    mine(e)
    const down = e.type === 'keydown'
    // By place and by letter: on a French keyboard Q is where others have A.
    if (down && (e.code === 'KeyQ' || e.key.toLowerCase() === 'q') && e.ctrlKey && e.altKey && e.shiftKey) return close()
    const scan = SCAN[e.code]
    if (!scan || (!down && !held.delete(scan))) return
    if (down) held.add(scan)
    now(key(scan, down))
    // macOS tells of no key let go while Command is down.
    if (!down && e.code.startsWith('Meta')) letGo()
  }
  const onAway = () => {
    if (document.visibilityState === 'hidden' || !document.hasFocus() || !wrap.contains(document.activeElement)) letGo()
  }
  const swallow = (e: Event) => {
    if (!inBar(e)) mine(e)
  }

  // One finger: a tap is a click, held still a secondary one, and moved it drags. Two scroll.
  const fingers = new Map<number, { x: number; y: number }>()
  let gesture: 'tap' | 'drag' | 'scroll' | 'done' = 'done'
  let pressTimer = 0
  const onTouch = (e: PointerEvent) => {
    const from = fingers.get(e.pointerId)
    const spot = { x: e.clientX, y: e.clientY }
    if (e.type === 'pointerdown') {
      fingers.set(e.pointerId, spot)
      clearTimeout(pressTimer)
      if (fingers.size > 1) {
        if (gesture === 'drag') letGo()
        gesture = 'scroll'
        return
      }
      const p = videoPoint(video, spot.x, spot.y)
      gesture = p ? 'tap' : 'done'
      if (!p) return
      point(p, 0)
      pressTimer = window.setTimeout(() => {
        gesture = 'done'
        point(at, 2)
        point(at, 0)
      }, LONG_PRESS_MS)
    } else if (!from) return
    else if (e.type === 'pointermove') {
      if (gesture === 'scroll') {
        // The page follows the fingers, each of which tells half of the way.
        fingers.set(e.pointerId, spot)
        wheel = [wheel[0] - ((spot.x - from.x) * 1.2) / fingers.size, wheel[1] - ((spot.y - from.y) * 1.2) / fingers.size]
        return later()
      }
      if (gesture === 'tap') {
        if (Math.hypot(spot.x - from.x, spot.y - from.y) < SLOP) return
        clearTimeout(pressTimer)
        gesture = 'drag'
        point(at, 1)
      }
      if (gesture === 'drag') point(videoPoint(video, spot.x, spot.y, true) ?? at, 1)
    } else {
      fingers.delete(e.pointerId)
      clearTimeout(pressTimer)
      if (gesture === 'tap' && e.type === 'pointerup') {
        point(at, 1)
        point(at, 0)
      } else if (gesture === 'drag') point(at, 0)
      if (!fingers.size || gesture !== 'scroll') gesture = 'done'
    }
  }

  // A touch keyboard names no keys: what it changes in the field is typed as text. The field is never
  // empty, or erasing in it would say nothing.
  const FILL = '  '
  let before = FILL
  const refill = () => {
    typed.value = before = FILL
  }
  typed.addEventListener('focus', refill)
  typed.addEventListener('input', (e) => {
    const v = typed.value
    let same = 0
    while (same < v.length && v[same] === before[same]) same++
    const list: InputRecord[] = []
    for (let i = same; i < before.length; i++) list.push(key(SCAN.Backspace, true), key(SCAN.Backspace, false))
    for (const unit of v.slice(same).split('')) list.push([core.INPUT.TEXT, 0, unit.charCodeAt(0), 0])
    before = v
    if (!(e as InputEvent).isComposing) refill()
    now(...list)
  })
  typed.addEventListener('keydown', (e) => {
    if (!['Enter', 'Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return
    e.preventDefault()
    e.stopPropagation()
    now(key(SCAN[e.key], true), key(SCAN[e.key], false))
  })

  const POINTER = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'] as const
  const SWALLOWED = ['mousedown', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu'] as const
  function attach(): void {
    if (on) return
    on = true
    wrap.classList.add('controlling')
    keysButton.classList.toggle('hidden', !matchMedia('(any-pointer: coarse)').matches)
    for (const e of POINTER) wrap.addEventListener(e, onPointer, true)
    for (const e of SWALLOWED) wrap.addEventListener(e, swallow, true)
    wrap.addEventListener('wheel', onWheel, { capture: true, passive: false })
    // Before the console's own shortcuts.
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('keyup', onKey, true)
    window.addEventListener('blur', onAway)
    wrap.addEventListener('focusout', onAway)
    document.addEventListener('visibilitychange', onAway)
    keeper = window.setInterval(() => {
      if ((held.size || buttons) && performance.now() - sentAt > KEEP_MS / 2) send([])
    }, KEEP_MS)
    syncFs()
    // It can start while somebody writes in the chat, whose text is not for that computer.
    const focus = document.activeElement
    if (!focus || focus === document.body || wrap.contains(focus)) wrap.focus({ preventScroll: true })
  }
  function detach(): void {
    if (!on) return
    letGo()
    on = false
    fingers.clear()
    clearTimeout(pressTimer)
    clearInterval(keeper)
    wrap.classList.remove('controlling')
    for (const e of POINTER) wrap.removeEventListener(e, onPointer, true)
    for (const e of SWALLOWED) wrap.removeEventListener(e, swallow, true)
    wrap.removeEventListener('wheel', onWheel, { capture: true })
    window.removeEventListener('keydown', onKey, true)
    window.removeEventListener('keyup', onKey, true)
    window.removeEventListener('blur', onAway)
    wrap.removeEventListener('focusout', onAway)
    document.removeEventListener('visibilitychange', onAway)
    syncFs()
  }

  // Closed, the connection says so at once; one that just stops answering keeps the computer taken
  // for the 11 s or more it takes to be missed.
  const gone = () => line?.hangUp()

  function close(): void {
    if (closed) return
    const was = on
    detach()
    closed = true
    clearTimeout(timer)
    clearTimeout(foldTimer)
    clearTimeout(moveTimer)
    document.removeEventListener('fullscreenchange', syncFs)
    window.removeEventListener('pagehide', gone)
    stopLooking?.()
    const last = line
    line = null
    // Told, the computer greets this connection anew, for a terminal or another try.
    if (was && last)
      void sending
        .then(() => last.send(core.F.CONTROL, core.encodeJson({ op: 'stop' })))
        .catch(() => {})
        .finally(() => setTimeout(() => last.release(), 200))
    else last?.hangUp()
    bar.remove()
    unhold()
    if (wrap.isConnected && was) wrap.focus({ preventScroll: true })
    o.onClose()
  }

  document.addEventListener('fullscreenchange', syncFs)
  window.addEventListener('pagehide', gone)
  bar.addEventListener('pointerenter', unfold)
  bar.addEventListener('pointerleave', () => on && !extra.childElementCount && fold())
  bar.addEventListener('focusin', unfold)
  // Not for the tile's own keys, or a double click on the bar.
  bar.addEventListener('dblclick', (e) => e.stopPropagation())
  dock(bar, wrap, 'urletc-control-bar')
  wrap.append(bar)
  syncFs()
  begin()
  return {
    update(next) {
      const was = screen
      screen = next
      if (next.surface !== 'monitor') return ended(t('What is shared now is not a whole screen, so it cannot be controlled.'), false)
      // The sharing page found the program meanwhile.
      if (stopLooking && (next.pc || next.off !== was.off)) return begin()
      if (!on) return
      if (next.mon !== was.mon && screens.some((s) => s.i === next.mon)) useMonitor(next.mon)
    },
    close,
  }
}
