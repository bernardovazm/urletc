// Watch together (ARCHITECTURE 4.7): a video of YouTube, Twitch or Kick in the room, each person's own
// player kept in step with that of whoever started it, or a file of this device, which goes to the room
// as a shared screen does.
//
// YouTube's player is driven by the messages its own script sends, without loading that script into the
// page. The other two offer nothing a page may use that way, so there everybody presses play alone.

import { t } from '../core/i18n'
import { noteUse } from '../core/report'
import { getAllSessions, type RoomSession } from '../p2p/session'
import { getStudio } from '../shell/studio'
import type { ToolContext, ToolModule } from '../shell/registry'
import { button, el } from '../shell/ui'
import { addGameHandler } from './room-handlers'
import {
  APART_S,
  EVERY_MS,
  frameOf,
  isSame,
  offersNow,
  onOffer,
  onWant,
  pageOf,
  placeNow,
  saidOf,
  SITES,
  takeWanted,
  videoOf,
  type Offer,
  type Place,
  type Said,
  type Video,
} from './watch-core'

const cleanups = new WeakMap<HTMLElement, Array<() => void>>()
const SETTLE_MS = 2_500 // what a player told to do something does meanwhile is not taken for a press
const REST_MS = 700 // and for this long once it did it
const STILL_MS = 1_500 // a player that said nothing for this long stood still with its page
const DO_MS = 400 // between two presses taken from one person
const ECHO_MS = 1_000 // what was said before a press got there does not undo it here

/** Ends what a card of this page plays for the room. There is one at a time, as the others keep one
 *  offer of each page. */
let playing: (() => void) | null = null

const sessions = () => getAllSessions().filter((s) => s.historyCapable())
const say = (m: Said, only?: string) => {
  for (const s of sessions()) s.sendGame(m, only)
}
const nameOf = (peerId: string) =>
  sessions()
    .flatMap((s) => s.roster())
    .find((p) => p.peerId === peerId)?.name || t('peer')

interface Player {
  node: HTMLElement
  /** Null where the site tells a page nothing, or has not yet. */
  now(): Place | null
  go(to: Place): void
  /** Goes there unless it is near enough. */
  follow(to: Place): void
  close(): void
}

/** Chromium keeps a frame out of a page isolated as this one is, unless it is marked so; Firefox has no
 *  such mark, and shows a warning in its place. */
const framesPlay = () => !crossOriginIsolated || 'credentialless' in HTMLIFrameElement.prototype

function playerOf(v: Video, at: Place, moved: (byHand: boolean) => void): Player {
  const frame = el('iframe', {
    class: 'watch-frame',
    credentialless: '',
    // The site refuses to play where it is told of no page at all.
    referrerpolicy: 'strict-origin-when-cross-origin',
    allow: 'autoplay; fullscreen; encrypted-media; picture-in-picture',
    allowfullscreen: '',
    title: t('Video from {site}', { site: SITES[v.site].name }),
    src: frameOf(v, location, at.pos),
  }) as HTMLIFrameElement
  if (v.site !== 'youtube') return { node: frame, now: () => null, go: () => {}, follow: () => {}, close: () => frame.remove() }

  let state = -1
  let pos = at.pos
  let rate = 1
  let read = Date.now()
  let told = Date.now()
  let ready = false
  let next: Place | null = at
  let aim: (Place & { heard: number }) | null = null // where it was told to be, until it is there
  let askedRate = 1 // the site has a few speeds, and may not take the one asked for
  const send = (m: object) => frame.contentWindow?.postMessage(JSON.stringify({ id: 1, channel: 'widget', ...m }), SITES.youtube.origin)
  const command = (func: string, ...args: unknown[]) => send({ event: 'command', func, args })
  // It answers only once asked, and is not there to be asked at first.
  const asking = window.setInterval(() => (ready ? clearInterval(asking) : send({ event: 'listening' })), 400)
  const here = (): Place => ({ on: state === 1 || state === 3, pos: pos + (state === 1 ? ((Date.now() - read) / 1000) * rate : 0), rate })
  const now = (): Place => (aim ? { on: aim.on, pos: placeNow(aim), rate: aim.rate } : here())
  const go = (to: Place) => {
    if (!ready) return void (next = to)
    const is = here()
    // It ended here a moment before it does there: playing it would start it again.
    if (state === 0 && to.on && to.pos > is.pos - APART_S) return
    told = Date.now()
    aim = { ...to, heard: told }
    if (is.rate !== to.rate) command('setPlaybackRate', to.rate)
    askedRate = to.rate
    if (Math.abs(is.pos - to.pos) > APART_S) command('seekTo', to.pos, true)
    if (to.on) command('playVideo')
    else if (state !== 2) command('pauseVideo')
  }
  const follow = (to: Place) => {
    const is = now()
    if (!ready || is.on !== to.on || Math.abs(is.pos - to.pos) > APART_S || (is.rate !== to.rate && askedRate !== to.rate)) go(to)
  }
  const onMessage = (e: MessageEvent) => {
    if (e.source !== frame.contentWindow || e.origin !== SITES.youtube.origin || typeof e.data !== 'string') return
    let m: { event?: string; info?: { currentTime?: unknown; playerState?: unknown; playbackRate?: unknown } | null }
    try {
      m = JSON.parse(e.data)
    } catch {
      return
    }
    if (!ready && (m.event === 'onReady' || m.event === 'initialDelivery')) {
      ready = true
      if (next) go(next)
      next = null
    }
    if ((m.event !== 'infoDelivery' && m.event !== 'initialDelivery') || !m.info) return
    const before = here()
    const was = state
    const still = state === 1 && Date.now() - read > STILL_MS
    if (typeof m.info.playerState === 'number') state = m.info.playerState
    if (typeof m.info.playbackRate === 'number') rate = m.info.playbackRate
    if (typeof m.info.currentTime === 'number') {
      pos = m.info.currentTime
      read = Date.now()
    }
    const is = here()
    if (aim) {
      const there = is.on === aim.on && Math.abs(is.pos - placeNow(aim)) < APART_S
      if (!there && Date.now() - told < SETTLE_MS) return
      aim = null
      if (there) told = Date.now() - SETTLE_MS + REST_MS
      else moved(false)
      return
    }
    const skipped = typeof m.info.currentTime === 'number' && Math.abs(before.pos - pos) > APART_S
    const turned = state !== was && (state === 1 || state === 2 || state === 0) && before.on !== is.on
    // Its end is nobody's press, and neither is a page that stood still.
    if (skipped || turned || before.rate !== rate) moved(Date.now() - told > SETTLE_MS && state !== 0 && !still)
  }
  window.addEventListener('message', onMessage)
  return {
    node: frame,
    now: () => (ready && (aim || state !== -1) ? now() : null),
    go,
    follow,
    close() {
      clearInterval(asking)
      window.removeEventListener('message', onMessage)
      frame.remove()
    },
  }
}

const tool: ToolModule = {
  activate(container: HTMLElement, ctx: ToolContext) {
    const local: Array<() => void> = []
    cleanups.set(container, local)
    const stage = el('div', { class: 'watch-stage hidden' })
    const line = el('div', { class: 'muted small watch-says', role: 'status' })
    const acts = el('div', { class: 'row' })
    const offered = el('div', { class: 'stack' })
    const box = el('input', {
      type: 'url',
      placeholder: 'https://www.youtube.com/watch?v=...', // i18n-ignore an address
      'aria-label': t('Link of the video or the live channel'),
    }) as HTMLInputElement
    const all = el('input', { type: 'checkbox' }) as HTMLInputElement
    const pick = el('input', { type: 'file', accept: 'video/*,.mkv', class: 'hidden' }) as HTMLInputElement

    let player: Player | null = null
    // `at` goes on by the clock where the player says nothing: in a browser with no frame, a site that
    // tells a page nothing, or before it plays.
    let mine: { id: string; v: Video; all: boolean; at: Place & { heard: number } } | null = null
    let theirs: Offer | null = null
    let left: Offer | null = null // the one followed until its page went away, which may be back
    let steered = 0
    let alone = false // stopped following by hand
    let over: (() => void) | null = null // ends what is on
    const heardFrom = new Map<string, number>()
    const waiting = new Map<string, number>() // the timer of a press that came too soon after another

    const stop = () => {
      const end = over
      over = null
      end?.()
      if (playing === stop) playing = null
      player?.close()
      player = null
      mine = theirs = left = null
      for (const x of waiting.values()) clearTimeout(x)
      waiting.clear()
      alone = false
      stage.replaceChildren()
      stage.classList.add('hidden')
      line.textContent = ''
      acts.replaceChildren()
      form.classList.remove('hidden')
      drawOffers()
    }
    const show = (node: HTMLElement) => {
      stage.replaceChildren(node)
      stage.classList.remove('hidden')
      form.classList.add('hidden')
      offered.replaceChildren()
    }
    const link = (v: Video) =>
      el('a', { href: pageOf(v), target: '_blank', rel: 'noopener noreferrer', class: 'small', text: t('Open it on {site}', { site: SITES[v.site].name }) })
    // ---------- started here ----------
    const drawMine = () => {
      if (!mine) return
      const { v, all } = mine
      const site = SITES[v.site].name
      line.textContent = !sessions().some((s) => s.roster().some((p) => p.ready))
        ? t('Nobody is here with you yet. Whoever joins can watch along.')
        : v.site !== 'youtube'
          ? t('The room was told. {site} has no way to keep everyone in step, so each person presses play.', { site })
          : all
            ? t('The room was told. Everyone who joins is kept in step, and can pause and skip.')
            : t('The room was told. Everyone who joins is kept in step with you.')
    }
    const tellAll = () => {
      if (!mine) return
      drawMine()
      const { v, id, all } = mine
      const now = player?.now()
      mine.at = { ...(now ?? { ...mine.at, pos: placeNow(mine.at) }), heard: Date.now() }
      const { on, pos, rate } = mine.at
      say({ t: 'watch', id, site: v.site, ref: v.ref, live: v.live, all, on, pos: Math.max(0, pos), rate })
    }
    const start = (v: Video) => {
      stop()
      playing?.()
      playing = stop
      noteUse('watch/start')
      const from: Place = { on: true, pos: v.at ?? 0, rate: 1 }
      mine = { id: crypto.randomUUID(), v, all: all.checked, at: { ...from, heard: Date.now() } }
      const { id } = mine
      if (framesPlay()) {
        player = playerOf(v, from, tellAll)
        show(player.node)
      } else show(el('p', { class: 'muted', text: t('This browser does not let a page show players of other sites. The others can still watch from here.') }))
      acts.replaceChildren(button(t('Stop it for everyone'), stop, 'ghost small'), link(v))
      tellAll()
      const timer = window.setInterval(tellAll, EVERY_MS)
      over = () => {
        clearInterval(timer)
        say({ t: 'watch-end', id })
      }
    }
    const play = () => {
      const v = videoOf(box.value)
      if (!v) return ctx.toast(box.value.trim() ? t('That is no link to a video or a live channel of YouTube, Twitch or Kick') : t('Paste the link first'))
      start(v)
    }
    box.addEventListener('keydown', (e) => e.key === 'Enter' && play())

    // ---------- a file ----------
    type Capture = HTMLVideoElement & { captureStream?: () => MediaStream; mozCaptureStream?: () => MediaStream }
    const captures = 'captureStream' in HTMLVideoElement.prototype || 'mozCaptureStream' in HTMLVideoElement.prototype
    const playFile = (file: File) => {
      stop()
      playing?.()
      playing = stop
      noteUse('watch/file')
      const url = URL.createObjectURL(file)
      const video = el('video', { class: 'watch-frame', controls: '', playsinline: '', src: url }) as Capture
      let out: MediaStream | null = null
      show(video)
      line.textContent = t('It goes out as a shared screen, sound included. Pause and skip here.')
      acts.replaceChildren(button(t('Stop it for everyone'), stop, 'ghost small'))
      // There is nothing to send before it plays, and what is sent ends where the file does.
      video.addEventListener('playing', () => {
        if (!over || out) return
        if (!video.videoWidth) {
          ctx.toast(t('There is no picture in that file to share'))
          return stop()
        }
        out = video.captureStream?.() ?? video.mozCaptureStream?.() ?? null
        if (out?.getTracks().length) void getStudio()?.publish({ kind: 'screen', stream: out, of: video })
      })
      video.addEventListener('ended', () => (out = null))
      video.addEventListener('error', () => {
        if (over) ctx.toast(t('This browser cannot play that file'))
        stop()
      })
      over = () => {
        if (out) getStudio()?.unpublish(out)
        video.pause()
        video.removeAttribute('src')
        URL.revokeObjectURL(url)
      }
      void video.play().catch(() => {})
    }
    pick.addEventListener('change', () => {
      const file = pick.files?.[0]
      pick.value = ''
      if (file) playFile(file)
    })

    // ---------- started by somebody else ----------
    const drawTheirs = () => {
      if (!theirs) return
      const o = theirs
      const name = nameOf(o.from)
      line.textContent =
        o.site !== 'youtube'
          ? t('{name} watches this too. {site} has no way to keep you in step.', { name, site: SITES[o.site].name })
          : alone
            ? t('You are on your own now.')
            : o.all
              ? t('In step with {name}. Pausing or skipping here does it for everyone.', { name })
              : t('In step with {name}, who pauses and skips for everyone.', { name })
      acts.replaceChildren(
        ...(alone
          ? [
              button(
                t('Back in step with {name}', { name }),
                () => {
                  alone = false
                  follow(true)
                  drawTheirs()
                },
                'primary small',
              ),
            ]
          : []),
        button(t('Stop watching'), stop, 'ghost small'),
        link(o),
      )
    }
    const follow = (now = false) => {
      if (!theirs || !player || alone || theirs.site !== 'youtube' || Date.now() - steered < ECHO_MS) return
      const to: Place = { on: theirs.on, pos: placeNow(theirs), rate: theirs.rate }
      if (now) player.go(to)
      else player.follow(to)
    }
    const join = (o: Offer) => {
      stop()
      noteUse('watch/join')
      theirs = o
      if (framesPlay()) {
        player = playerOf(o, { on: o.on, pos: placeNow(o), rate: o.rate }, (byHand) => {
          if (!byHand || !theirs || alone) return
          const is = player?.now()
          // A phone pauses what it does not show, which is no wish for the others.
          if (theirs.all && is && !document.hidden) {
            steered = Date.now()
            return say({ t: 'watch-do', id: theirs.id, on: is.on, pos: Math.max(0, is.pos), rate: is.rate }, theirs.from)
          }
          alone = true
          drawTheirs()
        })
        show(player.node)
      } else show(el('p', { class: 'muted', text: t('This browser does not let a page show players of other sites. Open it on its own site instead.') }))
      drawTheirs()
    }
    const drawOffers = () => {
      if (mine || theirs || over) return
      offered.replaceChildren(
        ...offersNow().map((o) =>
          el('div', { class: 'row' }, [
            el('span', { text: t('{name} is watching something on {site}', { name: nameOf(o.from), site: SITES[o.site].name }) }),
            button(t('Watch along'), () => join(o), 'primary small', t('Loads it from {site}, which sees your address as on its own site', { site: SITES[o.site].name })),
          ]),
        ),
      )
    }
    local.push(
      onOffer((o, what) => {
        const at = theirs ?? left
        if (at?.from === o.from && what !== 'over' && isSame(at, o)) {
          const back = !theirs
          theirs = o
          left = null
          if (back) drawTheirs()
          return follow()
        }
        if (theirs?.from !== o.from || what !== 'over') return drawOffers()
        line.textContent = t('{name} stopped. It goes on here for you alone.', { name: nameOf(o.from) })
        acts.replaceChildren(button(t('Stop watching'), stop, 'ghost small'), link(o))
        left = theirs
        theirs = null
      }),
    )
    local.push(
      onWant((o) => {
        if (over) return false // what this card plays for the room stays
        if (!theirs || theirs.from !== o.from || !isSame(theirs, o)) join(o)
        container.scrollIntoView({ block: 'nearest' })
        return true
      }),
    )
    const onGame = (payload: unknown, from: string) => {
      const m = saidOf(payload)
      if (m?.t !== 'watch-do' || !mine?.all || m.id !== mine.id) return
      clearTimeout(waiting.get(from))
      waiting.delete(from)
      const wait = (heardFrom.get(from) ?? 0) + DO_MS - Date.now()
      if (wait > 0)
        return void waiting.set(
          from,
          window.setTimeout(() => onGame(m, from), wait),
        )
      heardFrom.set(from, Date.now())
      mine.at = { on: m.on, pos: m.pos, rate: m.rate, heard: Date.now() }
      player?.go(m)
      tellAll()
    }
    const subs = new Map<RoomSession, () => void>()
    const listen = () => {
      const live = sessions()
      for (const s of live) if (!subs.has(s)) subs.set(s, addGameHandler(s, onGame))
      for (const [s, off] of subs) {
        if (live.includes(s)) continue
        off()
        subs.delete(s)
      }
    }
    listen()
    const listening = window.setInterval(listen, 1500)
    local.push(() => {
      clearInterval(listening)
      for (const off of subs.values()) off()
      stop()
    })

    const form = el('div', { class: 'stack' }, [
      el('div', { class: 'row watch-link' }, [box, button(t('Watch together'), play, 'primary')]),
      el('label', { class: 'row small' }, [all, el('span', { text: t('Everyone can pause and skip, not only me') })]),
      ...(captures && getStudio()
        ? [
            el('div', { class: 'row small' }, [
              button(t('Play a file from this device'), () => pick.click(), 'ghost small', t('Plays here and goes to the room as a shared screen')),
              pick,
            ]),
          ]
        : []),
      el('p', { class: 'muted small', text: t('A link from YouTube, Twitch or Kick. Each person loads it from that site.') }),
    ])
    container.append(offered, form, stage, line, acts)
    const asked = takeWanted()
    if (asked) join(asked)
    else {
      drawOffers()
      if (!matchMedia('(pointer: coarse)').matches) box.focus()
    }
  },

  deactivate(container: HTMLElement) {
    for (const fn of cleanups.get(container) ?? []) fn()
    cleanups.delete(container)
  },
}

export default tool
