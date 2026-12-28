// The page's side of a private call (ARCHITECTURE 5.10): the card of one that rings, the box of one
// that is on, and what goes to and comes from the other person. None of it touches the room's stage,
// so neither the studio, the captions nor a recording can hold what is private.

import { Mic, MicOff, Monitor, MonitorOff, Phone, PhoneOff, Video, VideoOff } from 'lucide'
import { t } from '../../core/i18n'
import type { PrivateKind } from '../../core/call-ops'
import { noteUse } from '../../core/report'
import { holdUpdateWhile } from '../../core/update-hold'
import { icon } from '../icons'
import { openMic, type MicLine } from '../mic'
import { button, el, setLabel, toast, waitingText } from '../ui'
import { Calls, type Line } from './call'
import { TWIN, type DirectHost, type People } from './host'
import { callElsewhere, claimCall, hush, onHush, tellTabs } from './lock'
import { ring } from './ring'
import type { Note } from './threads'

export interface Calling {
  start(key: string): Promise<void>
  calls: Calls<Mine>
  stream(from: Line, stream: MediaStream, labelled: boolean): boolean
  /** A stream of the call is named before it comes. */
  named(from: Line, m: { id: string; stream?: string; kind?: PrivateKind }): void
  draw(): void
  mute(off: boolean): void
}

const HOLD_MS = 700 // a press meant for what was under the card a moment ago is not taken for Answer
const EARLY_MS = 6_000 // a picture or voice that comes ahead of its name or the answer waits this long
const MAX_EARLY = 4
const MAX_NAMED = 20

export interface Mine {
  line: MicLine
  /** The stream that goes out: the first one, with the track of whichever microphone is open now. */
  out: MediaStream
  off: boolean
  more: Map<'cam' | 'screen', MediaStream>
}

export const lasted = (secs: number): string => `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`

/** `ended` keeps how a call went in its conversation, `write` makes the message box that person's. */
export function mountCalling(host: DirectHost, who: People, ended: (key: string, n: Note) => void, write: (key: string) => void): Calling {
  const callBox = el('div', { class: 'direct-call hidden' })
  const root = el('div', { class: 'direct' }, [callBox])
  // Above everything, dialogs and a picture in full screen too, and away from where people type.
  const ringBox = el('div', { class: 'direct-ring', role: 'alertdialog', popover: 'manual' })
  document.body.append(root, ringBox)
  const showRing = (on: boolean) => {
    ringBox.classList.toggle('on', on) // for a browser without popovers
    if (typeof ringBox.showPopover !== 'function' || on === ringBox.matches(':popover-open')) return
    if (on) ringBox.showPopover()
    else ringBox.hidePopover()
  }

  const early: { from: Line; stream: MediaStream; at: number }[] = []
  const named = new Map<string, { kind: PrivateKind; call: string }>() // streams of calls, by peer and id
  let namesOf = ''
  const nameKey = (from: Line, id: string) => `${from.peerId} ${id}`
  const media = el('div', { class: 'direct-media' })
  const clock = el('span', { class: 'muted small' })
  let ringing: (() => void) | null = null
  let ticking = 0
  let was = '' // what the call box shows, so a redraw keeps the picture and the focus
  let loud = 1

  const calls: Calls<Mine> = new Calls<Mine>({
    send: (to, id, op) => host.send(to, { t: 'call', id, op }),
    lines: (key) => (who.isBlocked(key) ? [] : who.able(key).filter((p) => p.calls)),
    known: who.known,
    async openMic() {
      const line = await openMic({ onStale: () => void again(mine) })
      const mine: Mine = { off: false, more: new Map(), line, out: line.stream }
      watch(mine)
      return mine
    },
    closeMic(mine) {
      for (const s of [mine.line.stream, mine.out, ...mine.more.values()]) for (const x of s.getTracks()) x.stop()
    },
    begin(to, id, mine) {
      tellTabs()
      publish(to, id, mine.out, 'mic')
      settleEarly()
      noteUse('direct/call')
    },
    finish(to, mine) {
      for (const s of [mine.out, ...mine.more.values()]) host.unpublish(to, s)
      for (const m of media.querySelectorAll<HTMLMediaElement>('audio, video')) m.srcObject = null
      media.replaceChildren()
    },
    claim: claimCall,
    elsewhere: callElsewhere,
    hush,
    ended(key, id, how, mine, secs) {
      const n: Note = { id: `call:${id}`, mine, ts: Date.now(), text: '', call: how, secs }
      ended(key, n)
    },
    changed: () => draw(),
    now: () => Date.now(),
    newId: () => crypto.randomUUID(),
    after(ms, then) {
      const timer = window.setTimeout(then, ms)
      return () => clearTimeout(timer)
    },
  })
  onHush((c) => calls.calm(c))
  holdUpdateWhile(() => !!calls.now)
  /** The name goes first, over the sealed channel, and only to them. */
  const publish = (to: Line, id: string, s: MediaStream, kind: PrivateKind) =>
    void host.send(to, { t: 'call', id, op: 'with', stream: s.id, kind }).then(() => {
      const c = calls.now
      if (c?.at === 'live' && c.id === id && (c.mic.out === s || [...c.mic.more.values()].includes(s))) host.publish(to, s, { kind, label: '', call: id })
    })

  async function start(key: string): Promise<void> {
    const why = await calls.start(key)
    if (why === 'away') toast(t('{name} is not here now', { name: who.nameOf(key) }))
    if (why === 'elsewhere') toast(t('Another tab of this browser is in a call'))
    if (why === 'mic') toast(t('The microphone did not open, so nobody was called'), 5000)
  }
  const callOf = (mine: Mine) => {
    const c = calls.now
    return c && 'mic' in c && c.mic === mine ? c : null
  }
  const sound = (mine: Mine): MediaStreamTrack | undefined => mine.out.getAudioTracks()[0]
  /** The microphone as the settings want it now, where the open one cannot be changed, or another one
   *  where it was unplugged. */
  async function again(mine: Mine): Promise<boolean> {
    if (!callOf(mine)) return false
    const line = await openMic({ onStale: () => void again(mine) }).catch(() => null)
    if (!line) return false
    const [track, old] = [line.stream.getAudioTracks()[0], sound(mine)]
    const c = callOf(mine)
    if (!c) {
      track.stop()
      return false
    }
    // In the same stream: the other side goes on playing what it plays.
    if (old) mine.out.removeTrack(old)
    mine.out.addTrack(track)
    mine.line = line
    watch(mine)
    mute(mine, mine.off)
    if (c.at === 'live') host.swap(c.to, mine.out, old, track)
    old?.stop()
    return true
  }
  /** An unplugged microphone is off, and says so. Another one, which may hear more of the place, only
   *  opens at the button. */
  const watch = (mine: Mine) => {
    const track = sound(mine)
    track?.addEventListener('ended', () => {
      if (!callOf(mine) || sound(mine) !== track) return
      mute(mine, true)
      syncCall()
      toast(t('Your microphone is gone, so the call does not hear you. Press the microphone to use another one.'), 8000)
    })
  }
  const mute = (mine: Mine, off: boolean) => {
    mine.off = off
    mine.line.mute(off)
    const track = sound(mine)
    if (track) track.enabled = !off
    host.callChanged()
  }

  /** Starts or ends the own camera or screen in the call. It is only ever started here, by its button. */
  async function toggle(kind: 'cam' | 'screen'): Promise<void> {
    const c = calls.now
    if (c?.at !== 'live') return
    const has = c.mic.more.get(kind)
    if (has) {
      c.mic.more.delete(kind)
      host.unpublish(c.to, has)
      has.getTracks().forEach((x) => x.stop())
      return draw()
    }
    let s: MediaStream
    try {
      s = kind === 'cam' ? await navigator.mediaDevices.getUserMedia({ video: true }) : await host.captureScreen!()
    } catch (e) {
      if (kind === 'cam' || (e as DOMException).name !== 'NotAllowedError') toast(kind === 'cam' ? t('The camera did not open') : t('The screen could not be shared'))
      return
    }
    if (calls.now !== c || c.mic.more.has(kind)) return s.getTracks().forEach((x) => x.stop())
    c.mic.more.set(kind, s)
    s.getVideoTracks()[0]?.addEventListener('ended', () => c.mic.more.get(kind) === s && void toggle(kind))
    publish(c.to, c.id, s, kind)
    draw()
  }

  function settleEarly(): void {
    for (const e of early.splice(0)) if (Date.now() - e.at < EARLY_MS) stream(e.from, e.stream, true)
  }
  function stream(from: Line, s: MediaStream, labelled: boolean): boolean {
    const name = named.get(nameKey(from, s.id))
    if (!name && !labelled) return false
    const c = calls.now
    if (!name || c?.at !== 'live' || c.id !== name.call) {
      // Its name, the answer and the first voice travel apart. What none follows is let go unheard.
      if (!early.some((e) => e.stream === s) && early.push({ from, stream: s, at: Date.now() }) > MAX_EARLY) early.shift()
      return true
    }
    if (from.peerId !== c.to.peerId || from.via !== c.to.via || [...media.querySelectorAll<HTMLMediaElement>('audio, video')].some((m) => m.srcObject === s)) return true
    const sound = name.kind === 'mic'
    const m = el(sound ? 'audio' : 'video', { autoplay: '', playsinline: '', title: sound ? null : t('Press for full screen') }) as HTMLMediaElement
    m.srcObject = s
    m.volume = loud
    if (!sound) m.addEventListener('click', () => void (document.fullscreenElement ? document.exitFullscreen() : m.requestFullscreen().catch(() => {})))
    const show = () => {
      media.append(m)
      void m.play().catch(() => {})
    }
    let cover: HTMLElement | null = null
    if (sound || !host.covered(from)) show()
    else {
      cover = button(
        name.kind === 'cam' ? t('{name} turned the camera on. Show it', { name: who.nameSeen(from.key) }) : t('{name} shares a screen. Show it', { name: who.nameSeen(from.key) }),
        () => {
          cover?.remove()
          host.uncover(from)
          show()
        },
        'ghost direct-cover',
      )
      media.append(cover)
    }
    const over = () => {
      if (s.getTracks().some((x) => x.readyState === 'live' && !x.muted)) return
      m.srcObject = null
      m.remove()
      cover?.remove()
    }
    for (const x of s.getTracks()) {
      x.addEventListener('ended', over)
      x.addEventListener('mute', () => setTimeout(over, 3000))
    }
    s.addEventListener('removetrack', () => setTimeout(over, 0))
    return true
  }

  function draw(): void {
    const c = calls.now
    const sound = c?.at === 'calling' ? 'out' : c?.at === 'ringing' ? 'in' : ''
    if (sound !== root.dataset.ringing) {
      ringing?.()
      ringing = sound ? ring(sound === 'out') : null
      root.dataset.ringing = sound
      if (sound === 'in') host.attention()
    }
    drawRing()
    callBox.classList.toggle('hidden', !c || c.at === 'ringing')
    const state = c ? `${c.at} ${c.id} ${host.screenShared()}` : ''
    // Names belong to one call. A ring brings none: only the call that was answered has streams.
    const id = c && c.at !== 'ringing' ? c.id : ''
    if (id !== namesOf) named.clear()
    namesOf = id
    if (state !== was) {
      was = state
      clearInterval(ticking)
      callBox.replaceChildren()
      if (c && c.at !== 'ringing') buildCall()
    } else syncCall()
    host.callChanged()
    host.changed()
  }
  let syncCall = () => {}
  function buildCall(): void {
    const c = calls.now
    if (!c) return
    const name = who.nameSeen(c.key)
    const end = button([icon(PhoneOff), c.at === 'live' ? t('Hang up') : t('Cancel')], () => void calls.hangUp(), 'danger')
    if (c.at !== 'live') {
      syncCall = () => {}
      return callBox.replaceChildren(
        el('div', { class: 'row' }, [
          el('span', { class: 'who' }, waitingText(c.at === 'joining' ? t('Connecting to {name}...', { name }) : t('Calling {name}...', { name }))),
          end,
        ]),
      )
    }
    const mic = button(icon(Mic), () => setMute(!c.mic.off), 'icon')
    const cam = button(icon(Video), () => void toggle('cam'), 'icon')
    const screen = button(icon(Monitor), () => void toggle('screen'), 'icon')
    const own = el('video', { class: 'direct-own hidden', autoplay: '', playsinline: '' }) as HTMLVideoElement
    own.muted = true
    const volume = el('input', {
      type: 'range',
      min: '0',
      max: '100',
      value: String(loud * 100),
      'aria-label': t('Volume of {name}', { name }),
      title: t('Volume of {name}', { name }),
    }) as HTMLInputElement
    volume.addEventListener('input', () => {
      loud = Number(volume.value) / 100
      for (const m of media.querySelectorAll<HTMLMediaElement>('audio, video')) m.volume = loud
    })
    const label = (b: HTMLElement, node: Node, text: string, on: boolean) => {
      setLabel(b, node)
      b.title = text
      b.setAttribute('aria-label', text)
      b.setAttribute('aria-pressed', String(on))
    }
    const read = button(t('Talk only with them'), () => write(c.key), 'ghost small', t('Everyone else is disconnected until you connect them again'))
    syncCall = () => {
      const more = c.mic.more
      label(mic, icon(c.mic.off ? MicOff : Mic), c.mic.off ? t('Unmute your microphone') : t('Mute your microphone'), !c.mic.off)
      label(cam, icon(more.has('cam') ? Video : VideoOff), more.has('cam') ? t('Turn your camera off') : t('Turn your camera on'), more.has('cam'))
      label(screen, icon(more.has('screen') ? Monitor : MonitorOff), more.has('screen') ? t('Stop sharing your screen') : t('Share your screen in this call'), more.has('screen'))
      const seen = more.get('cam') ?? null
      if (own.srcObject !== seen) own.srcObject = seen
      own.classList.toggle('hidden', !seen)
    }
    const tick = () => (clock.textContent = lasted(Math.round((Date.now() - c.since) / 1000)))
    tick()
    ticking = window.setInterval(tick, 1000)
    callBox.replaceChildren(
      media,
      own,
      el('div', { class: 'row' }, [el('span', { class: 'who' }, [el('strong', { text: name }), clock]), read]),
      el('div', { class: 'row' }, [mic, cam, ...(host.captureScreen ? [screen] : []), volume, end]),
      el('div', { class: 'muted small', text: t('Private: the room does not hear you.') }),
    )
    syncCall()
  }
  let held = 0 // until when Answer is off
  function drawRing(): void {
    const c = calls.now
    const on = c?.at === 'ringing' ? c : null
    if (!on) {
      ringBox.dataset.id = ''
      return showRing(false)
    }
    const state = `${on.id} ${host.screenShared()}`
    if (ringBox.dataset.id === state) {
      ;(ringBox.querySelector('.direct-answer') as HTMLButtonElement).disabled = on.answering || Date.now() < held
      return
    }
    ringBox.dataset.id = state
    held = Date.now() + HOLD_MS
    const name = who.nameOf(on.key)
    const yes = button(
      [icon(Phone), t('Answer')],
      () =>
        void calls.answer().then((ok) => {
          if (!ok) toast(t('The microphone did not open. Allow it and press Answer again.'), 5000)
        }),
      'primary direct-answer',
      t('Answer with your microphone. The camera stays off'),
    ) as HTMLButtonElement
    yes.disabled = true
    setTimeout(() => (yes.disabled = false), HOLD_MS)
    const whoBox = el('div', { class: 'who' })
    const tellWho = () => {
      ringBox.setAttribute('aria-label', t('{name} is calling you', { name }))
      whoBox.replaceChildren(
        el('strong', { text: t('{name} is calling you', { name }) }),
        el('span', { class: 'muted small', text: t('device {id}', { id: who.deviceOf(on.key).slice(0, 6) }) }),
        ...(who.twin(on.key) ? [el('span', { class: 'small direct-twin', text: TWIN() })] : []),
      )
    }
    // Whoever watches this screen reads the card too.
    if (host.screenShared()) {
      ringBox.setAttribute('aria-label', t('A private call'))
      whoBox.append(el('strong', { text: t('A private call') }), button(t('Show who'), tellWho, 'ghost small'))
    } else tellWho()
    ringBox.replaceChildren(whoBox, el('div', { class: 'row' }, [button([icon(PhoneOff), t('Decline')], () => void calls.hangUp(), 'ghost'), el('span', { class: 'spacer' }), yes]))
    showRing(true)
  }

  const setMute = (off: boolean) => {
    if (calls.now?.at !== 'live') return
    const mine = calls.now.mic
    const say = () => {
      mute(mine, off)
      syncCall()
    }
    if (off || sound(mine)?.readyState === 'live') return say()
    void again(mine).then((ok) => (ok ? say() : void toast(t('The microphone did not open'))))
  }
  // A ring goes on in the other tabs, so closing this one is no answer to it.
  window.addEventListener('pagehide', () => void (calls.now && calls.now.at !== 'ringing' && calls.hangUp()))

  return {
    start,
    calls,
    stream,
    named(from, m) {
      const c = calls.now
      if ((c?.at !== 'joining' && c?.at !== 'live') || c.id !== m.id || c.to.peerId !== from.peerId || c.to.via !== from.via) return
      if (named.size >= MAX_NAMED) named.delete(named.keys().next().value!)
      named.set(nameKey(from, m.stream!), { kind: m.kind!, call: m.id })
      settleEarly()
    },
    draw,
    mute: setMute,
  }
}
