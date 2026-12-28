// Watch together (ARCHITECTURE 4.7): videos and live channels of YouTube, Twitch or Kick in the room, each
// person's own players kept in step with those of whoever started them, or a file of this device, which
// goes to the room as a shared screen does.
//
// YouTube's player is driven by the messages its own script sends, without loading that script into the
// page. The other two offer nothing a page may use that way, so there everybody presses play alone.

import { Maximize2, MessageSquare, Plus, X } from 'lucide'
import { t } from '../core/i18n'
import { noteUse } from '../core/report'
import { getItem, setItem } from '../core/store'
import { getAllSessions, type RoomSession } from '../p2p/session'
import { icon } from '../shell/icons'
import { getStudio } from '../shell/studio'
import type { ToolContext, ToolModule } from '../shell/registry'
import { button, el } from '../shell/ui'
import { addGameHandler } from './room-handlers'
import { twitchChat } from './twitch-chat'
import {
  APART_S,
  chatPageOf,
  EVERY_MS,
  frameOf,
  framesPlay,
  isSame,
  keyOf,
  MAX_PLAYERS,
  noteClosed,
  noteRefused,
  offersNow,
  onEndMine,
  onOffer,
  onWant,
  pageOf,
  placeNow,
  playing,
  sameVideo,
  saidOf,
  SITES,
  takeWanted,
  tellPlaying,
  videosOf,
  whatOf,
  type Offer,
  type One,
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
const MAX_TITLE = 200

const sessions = () => getAllSessions().filter((s) => s.historyCapable())
const say = (m: Said, only?: string) => {
  for (const s of sessions()) s.sendGame(m, only)
}
/** Written only where it changes, since what holds it is read out when it does. */
const write = (node: HTMLElement, text: string) => void (node.textContent === text || (node.textContent = text))
const nameOf = (peerId: string) =>
  sessions()
    .flatMap((s) => s.roster())
    .find((p) => p.peerId === peerId)?.name

interface Player {
  node: HTMLElement
  /** Null where the site tells a page nothing, or has not yet. */
  now(): Place | null
  go(to: Place): void
  /** Goes there unless it is near enough. */
  follow(to: Place): void
  close(): void
}

function playerOf(v: Video, at: Place, muted: boolean, moved: (byHand: boolean) => void, titled: (title: string) => void): Player {
  const frame = el('iframe', {
    class: 'watch-frame',
    credentialless: '',
    allow: 'autoplay; fullscreen; encrypted-media; picture-in-picture',
    allowfullscreen: '',
    // The site refuses to play where it is told of no page at all.
    referrerpolicy: 'strict-origin-when-cross-origin',
    title: t('Video from {site}', { site: SITES[v.site].name }),
    src: frameOf(v, location, at.pos, muted),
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
    let m: { event?: string; info?: { currentTime?: unknown; playerState?: unknown; playbackRate?: unknown; videoData?: { title?: unknown } | null } | null }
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
    if (typeof m.info.videoData?.title === 'string' && m.info.videoData.title) titled(m.info.videoData.title.slice(0, MAX_TITLE))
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

/** One player and what is under it. */
interface Tile {
  /** Its id if it was started here, or the key of the offer. */
  key: string
  /** Null for a file. */
  v: Video | null
  node: HTMLElement
  /** Started here. `at` goes on by the clock where the player says nothing: in a browser with no frame, a
   *  site that tells a page nothing, or before it plays. */
  mine?: { id: string; all: boolean; at: Place & { heard: number } }
  theirs?: Offer
  /** Whoever started it, as they were last called. */
  who: string
  /** Why it is followed no more. A page that left may be back. */
  ended?: 'left' | 'stopped'
  /** Stopped following by hand. */
  alone: boolean
  steered: number
  player: Player | null
  stop: HTMLElement
  draw(): void
  end?(): void
}

const tool: ToolModule = {
  async activate(container: HTMLElement, ctx: ToolContext) {
    let withChat = (await getItem<boolean>('watch-chat').catch(() => undefined)) ?? true
    const local: Array<() => void> = []
    cleanups.set(container, local)
    const grid = el('div', { class: 'watch-tiles' })
    const chatName = el('div', { class: 'muted small watch-chat-name' })
    const side = el('div', { class: 'watch-side hidden' }, [chatName])
    const line = el('div', { class: 'muted small watch-line', role: 'status' })
    const offered = el('div', { class: 'stack' })
    const box = el('input', {
      type: 'text',
      inputmode: 'url',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: 'https://www.twitch.tv/...', // i18n-ignore an address
      'aria-label': t('Link of the video or the live channel'),
    }) as HTMLInputElement
    const all = el('input', { type: 'checkbox' }) as HTMLInputElement
    const pick = el('input', { type: 'file', accept: 'video/*,.mkv', class: 'hidden' }) as HTMLInputElement

    const tiles: Tile[] = []
    let big: Tile | null = null
    let chat: { of: Tile; ui: ReturnType<typeof twitchChat> } | null = null
    let adding = false // the form shows beside what plays
    let stopped = '' // what somebody just stopped, while nothing else is here

    // ---------- the tiles ----------
    const drawAll = () => {
      for (const x of tiles) x.draw()
      const some = tiles.length > 0
      main.classList.toggle('hidden', !some)
      container.closest('.feed-item')?.classList.toggle('spread', tiles.length > 1)
      form.classList.toggle('hidden', (some && !adding) || tiles.length >= MAX_PLAYERS)
      more.classList.toggle('hidden', !some || tiles.length >= MAX_PLAYERS)
      more.setAttribute('aria-expanded', String(adding))
      side.classList.toggle('hidden', !chat)
      chatName.textContent = chat?.of.v?.ref ?? ''
      chatName.classList.toggle('hidden', tiles.filter(chats).length < 2)
      const nobody = tiles.some((x) => x.mine) && !sessions().some((s) => s.roster().some((p) => p.ready))
      const says = [
        nobody ? t('Nobody is here with you yet. Whoever joins gets it too.') : '',
        tiles.filter((x) => x.player).length > 1 ? t('Only the first one starts with sound. Each player has its own volume.') : '',
        some ? '' : stopped,
      ]
        .filter(Boolean)
        .join(' ')
      write(line, says)
      drawOffers()
    }
    const enlarge = (x: Tile | null) => {
      big = x
      for (const y of tiles) y.node.classList.toggle('big', y === x)
      drawAll()
    }
    const close = (x: Tile, byHand = true) => {
      const at = tiles.indexOf(x)
      if (at < 0) return
      const held = x.node.contains(document.activeElement) && !!document.activeElement?.matches(':focus-visible')
      tiles.splice(at, 1)
      playing.delete(x.key)
      x.player?.close()
      x.end?.()
      x.node.remove()
      if (x.mine) {
        say({ t: 'watch-end', id: x.mine.id })
        tellAll()
      }
      if (x.theirs && byHand) {
        noteClosed(x.theirs.id)
        if (!x.ended) noteRefused(x.theirs.from)
      }
      if (big === x) enlarge(null)
      if (!tiles.length) adding = false
      if (chat?.of === x) setChat(tiles.find(chats) ?? null)
      drawAll()
      tellPlaying()
      if (held) ((tiles[at] ?? tiles[at - 1])?.stop ?? box).focus()
    }
    const link = (href: string, text: string, title: string) => el('a', { href, target: '_blank', rel: 'noopener noreferrer', text, title })
    /** Puts one in the card. `fill` gives what is shown of it, once the tile is there to be asked. */
    const put = (from: Pick<Tile, 'key' | 'v' | 'mine' | 'theirs' | 'who'>, name: string, fill: (x: Tile) => HTMLElement): Tile => {
      const { v } = from
      const site = v ? SITES[v.site].name : ''
      const called = v ? link(pageOf(v), name, t('Open it on {site}', { site })) : el('span', { text: name })
      const says = el('div', { class: 'muted small watch-says', role: 'status' })
      const back = button(
        '',
        () => {
          x.alone = false
          follow(x, true)
          drawAll()
        },
        'primary small',
      )
      const larger = button(icon(Maximize2), () => enlarge(big === x ? null : x), 'icon sm quiet watch-larger', t('Show it larger'))
      const talk = button(
        icon(MessageSquare),
        () => {
          withChat = chat?.of !== x
          void setItem('watch-chat', withChat)
          setChat(withChat ? x : null)
        },
        'icon sm quiet watch-talk',
        t('Chat from {site}', { site }),
      )
      const page = v && chatPageOf(v)
      const talks = page ? link(page, '', t('Open its chat')) : null
      if (talks) {
        talks.classList.add('watch-talks')
        talks.setAttribute('aria-label', t('Open its chat'))
        talks.append(icon(MessageSquare))
      }
      const stop = button(icon(X), () => close(x), 'icon sm quiet', from.theirs ? t('Stop watching') : t('Stop it for everyone'))
      const x: Tile = {
        ...from,
        node: el('div', { class: 'watch-tile' }),
        alone: false,
        steered: 0,
        player: null,
        stop,
        draw() {
          if (x.theirs) x.who = nameOf(x.theirs.from) ?? x.who
          write(says, saysOf(x))
          write(back, t('Back in step with {name}', { name: x.who }))
          back.classList.toggle('hidden', !x.alone || !!x.ended)
          larger.classList.toggle('hidden', tiles.length < 2)
          larger.setAttribute('aria-pressed', String(big === x))
          talk.classList.toggle('hidden', !chats(x))
          talk.setAttribute('aria-pressed', String(chat?.of === x))
        },
      }
      tiles.push(x)
      playing.set(x.key, v)
      stopped = ''
      x.node.append(
        fill(x),
        el('div', { class: 'watch-foot' }, [
          el('div', { class: 'watch-about' }, [
            el('div', { class: 'watch-name' }, [called, ...(v && name !== site ? [el('span', { class: 'muted small', text: site })] : [])]),
            says,
            back,
          ]),
          el('div', { class: 'row tight' }, [larger, talk, ...(talks ? [talks] : []), stop]),
        ]),
      )
      grid.append(x.node)
      if (withChat && !chat && chats(x)) setChat(x)
      drawAll()
      tellPlaying()
      return x
    }
    const saysOf = (x: Tile): string => {
      const name = x.who
      if (!x.v) return t('It goes out as a shared screen, sound included. Pause and skip here.')
      const site = SITES[x.v.site].name
      if (x.ended) return x.ended === 'left' ? t('{name} left. It goes on here for you alone.', { name }) : t('{name} stopped. It goes on here for you alone.', { name })
      if (x.v.site !== 'youtube')
        return [x.theirs && t('Started by {name}', { name }), !x.v.live && t('{site} has no way to keep everyone in step.', { site })].filter(Boolean).join('. ')
      if (x.mine) return x.mine.all ? t('Everyone can pause and skip.') : t('You pause and skip for everyone.')
      if (x.alone) return t('You are on your own now.')
      return x.theirs?.all
        ? t('In step with {name}. Pausing or skipping here does it for everyone.', { name })
        : t('In step with {name}, who pauses and skips for everyone.', { name })
    }
    /** The frame of its site, or why there is none. The first one alone starts with sound. */
    const play = (x: Tile, at: Place, moved: (byHand: boolean) => void): HTMLElement => {
      const name = x.node
      if (!x.v || !framesPlay())
        return el('p', { class: 'muted watch-none', text: t('This browser does not let a page show players of other sites. Open it on its own site instead.') })
      x.player = playerOf(
        x.v,
        at,
        tiles.some((y) => y !== x && (y.player || !y.v)),
        moved,
        (title) => {
          const a = name.querySelector<HTMLElement>('.watch-name > a')
          if (a && a.textContent !== title) a.textContent = title
        },
      )
      return x.player.node
    }
    const titleOf = (v: Video) => (v.live ? v.ref : SITES[v.site].name)

    // ---------- the chat of one of them ----------
    const chats = (x: Tile) => !!x.v?.live && x.v.site === 'twitch'
    const setChat = (x: Tile | null) => {
      chat?.ui.close()
      chat = x?.v ? { of: x, ui: twitchChat(x.v.ref) } : null
      if (chat) side.append(chat.ui.node)
      drawAll()
    }

    // ---------- started here ----------
    const oneOf = (x: Tile): One[] => {
      if (!x.mine || !x.v) return []
      const now = x.player?.now()
      x.mine.at = { ...(now ?? { ...x.mine.at, pos: x.v.live ? 0 : placeNow(x.mine.at) }), heard: Date.now() }
      const { on, pos, rate } = x.mine.at
      return [{ id: x.mine.id, site: x.v.site, ref: x.v.ref, live: x.v.live, all: x.mine.all, on, pos: Math.max(0, pos), rate }]
    }
    const tellAll = () => {
      const [first, ...rest] = tiles.flatMap(oneOf)
      if (first) say({ t: 'watch', ...first, ...(rest.length ? { more: rest } : {}) })
    }
    const telling = window.setInterval(() => {
      if (!tiles.some((x) => x.mine)) return
      tellAll()
      drawAll()
    }, EVERY_MS)
    /** Whether there is room for it. */
    const start = (v: Video): boolean => {
      const had = tiles.filter((x) => x.v && sameVideo(x.v, v))
      if (had.some((x) => !x.alone && !x.ended)) {
        ctx.toast(t('That one is already here'))
        return true
      }
      had.forEach((x) => close(x))
      if (tiles.length >= MAX_PLAYERS) return false
      noteUse('watch/start')
      const from: Place = { on: true, pos: v.at ?? 0, rate: 1 }
      const id = crypto.randomUUID()
      put({ key: id, v, who: '', mine: { id, all: all.checked, at: { ...from, heard: Date.now() } } }, titleOf(v), (x) => play(x, from, tellAll))
      return true
    }
    const FULL = () => ctx.toast(t('{n} at once is the most. Close one first.', { n: MAX_PLAYERS }))
    const add = () => {
      const { videos: found, rest } = videosOf(box.value)
      if (!found.length) return ctx.toast(box.value.trim() ? t('That is no link to a video or a live channel of YouTube, Twitch or Kick') : t('Paste the link first'))
      if (!found.every(start)) FULL()
      tellAll()
      box.value = rest.join(' ')
      if (rest.length) {
        ctx.toast(t('That is no link to a video or a live channel of YouTube, Twitch or Kick'))
        return ask()
      }
      if (adding) box.focus()
    }
    box.addEventListener('keydown', (e) => e.key === 'Enter' && add())

    // ---------- a file ----------
    type Capture = HTMLVideoElement & { captureStream?: () => MediaStream; mozCaptureStream?: () => MediaStream }
    const captures = 'captureStream' in HTMLVideoElement.prototype || 'mozCaptureStream' in HTMLVideoElement.prototype
    const playFile = (file: File) => {
      tiles.filter((x) => !x.v).forEach((x) => close(x))
      if (tiles.length >= MAX_PLAYERS) return FULL()
      noteUse('watch/file')
      const url = URL.createObjectURL(file)
      const video = el('video', { class: 'watch-frame', controls: '', playsinline: '', src: url }) as Capture
      let out: MediaStream | null = null
      const x = put({ key: 'file', v: null, who: '' }, file.name, () => video)
      const here = () => tiles.includes(x)
      // There is nothing to send before it plays, and what is sent ends where the file does.
      video.addEventListener('playing', () => {
        if (!here() || out) return
        if (!video.videoWidth) {
          ctx.toast(t('There is no picture in that file to share'))
          return close(x)
        }
        out = video.captureStream?.() ?? video.mozCaptureStream?.() ?? null
        if (out?.getTracks().length) void getStudio()?.publish({ kind: 'screen', stream: out })
      })
      video.addEventListener('ended', () => (out = null))
      video.addEventListener('error', () => {
        if (here()) ctx.toast(t('This browser cannot play that file'))
        close(x)
      })
      x.end = () => {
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
    const follow = (x: Tile, now = false) => {
      const o = x.theirs
      if (!o || !x.player || x.alone || x.ended || o.site !== 'youtube' || Date.now() - x.steered < ECHO_MS) return
      const to: Place = { on: o.on, pos: placeNow(o), rate: o.rate }
      if (now) x.player.go(to)
      else x.player.follow(to)
    }
    const join = (o: Offer, byItself = false) => {
      const key = keyOf(o)
      const had = tiles.find((x) => x.key === key)
      if (had) {
        if (!byItself) had.node.scrollIntoView({ block: 'nearest' })
        return
      }
      const same = tiles.filter((x) => x.v && sameVideo(x.v, o))
      if (same.some((x) => !x.alone && !x.ended)) return byItself ? undefined : ctx.toast(t('That one is already here'))
      // Whoever started it is back with it, or this one went its own way.
      same.forEach((x) => close(x, false))
      if (tiles.length >= MAX_PLAYERS) return byItself ? undefined : FULL()
      noteUse('watch/join')
      noteClosed(o.id, false)
      const x = put({ key, v: o, who: nameOf(o.from) ?? t('peer'), theirs: o }, titleOf(o), (x) =>
        play(x, { on: o.on, pos: placeNow(o), rate: o.rate }, (byHand) => {
          if (!byHand || !x.theirs || x.alone || x.ended) return
          const is = x.player?.now()
          // A phone pauses what it does not show, which is no wish for the others.
          if (x.theirs.all && is && !document.hidden) {
            x.steered = Date.now()
            return say({ t: 'watch-do', id: x.theirs.id, on: is.on, pos: Math.max(0, is.pos), rate: is.rate }, x.theirs.from)
          }
          x.alone = true
          drawAll()
        }),
      )
      if (!byItself) x.node.scrollIntoView({ block: 'nearest' })
    }
    let drawn = ''
    const drawOffers = () => {
      const rest = offersNow()
        .filter((o) => !playing.has(keyOf(o)))
        .map((o) => ({ o, name: nameOf(o.from) ?? t('peer') }))
      // Drawn anew under a press, a button would miss it.
      const now = rest.map(({ o, name }) => `${keyOf(o)} ${name}`).join('\n')
      if (now === drawn) return
      drawn = now
      offered.replaceChildren(
        ...rest.map(({ o, name }) =>
          el('div', { class: 'row' }, [
            el('span', { text: t('{name} is watching {what}', { name, what: whatOf(o) }) }),
            button(t('Watch along'), () => join(o), 'small', t('Loads it from {site}, which sees your address as on its own site', { site: SITES[o.site].name })),
          ]),
        ),
      )
    }
    local.push(
      onOffer((o, what) => {
        const x = tiles.find((y) => y.key === keyOf(o))
        if (!x) return what === 'same' ? undefined : drawAll()
        if (what === 'new' || what === 'same') {
          if (!x.theirs || !isSame(x.theirs, o)) return
          const back = !!x.ended
          x.theirs = o
          x.ended = undefined
          if (back) {
            playing.set(x.key, x.v)
            drawAll()
          }
          return follow(x)
        }
        // Stopped for everyone, whoever watches on their own keeps it.
        if (what === 'over' && !x.alone) {
          stopped = t('{name} stopped {what}.', { name: x.who, what: titleOf(o) })
          return close(x, false)
        }
        x.ended = what === 'over' ? 'stopped' : 'left'
        // Started anew by whoever comes back it may take the place of this one, where no place is lost by it.
        if (x.v?.live) playing.set(x.key, null)
        drawAll()
      }),
    )
    local.push(
      onWant((o, byItself) => {
        join(o, byItself)
        const card = container.closest('details')
        if (card) card.open = true
      }),
    )
    onEndMine(() => {
      const own = tiles.filter((x) => !x.theirs)
      own.forEach((x) => close(x))
      return own.length > 0
    })
    local.push(() => onEndMine(undefined))
    const heardFrom = new Map<string, number>()
    const waiting = new Map<string, number>() // the timer of a press that came too soon after another
    const onGame = (payload: unknown, from: string) => {
      const m = saidOf(payload)
      if (m?.t !== 'watch-do') return
      const x = tiles.find((y) => y.mine?.id === m.id)
      if (!x?.mine?.all) return
      const key = `${from} ${m.id}`
      clearTimeout(waiting.get(key))
      waiting.delete(key)
      const wait = (heardFrom.get(key) ?? 0) + DO_MS - Date.now()
      if (wait > 0)
        return void waiting.set(
          key,
          window.setTimeout(() => onGame(m, from), wait),
        )
      heardFrom.set(key, Date.now())
      x.mine.at = { on: m.on, pos: m.pos, rate: m.rate, heard: Date.now() }
      x.player?.go(m)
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
      clearInterval(telling)
      for (const off of subs.values()) off()
      for (const x of waiting.values()) clearTimeout(x)
      chat?.ui.close()
      chat = null
      for (const x of [...tiles]) close(x)
    })

    const form = el('div', { class: 'stack' }, [
      el('div', { class: 'row watch-link' }, [box, button(t('Watch together'), add, 'primary')]),
      el('label', { class: 'row small' }, [all, el('span', { text: t('Everyone can pause and skip, not only me') })]),
      ...(captures && getStudio()
        ? [
            el('div', { class: 'row small' }, [
              button(t('Play a file from this device'), () => pick.click(), 'ghost small', t('Plays here and goes to the room as a shared screen')),
              pick,
            ]),
          ]
        : []),
      el('p', {
        class: 'muted small',
        text: t('Links from YouTube, Twitch or Kick, {n} at once at most. They open for the others in the room too, and each browser loads them from that site.', {
          n: MAX_PLAYERS,
        }),
      }),
    ])
    const ask = () => {
      adding = true
      drawAll()
      box.focus()
    }
    const more = button(
      [icon(Plus), t('Add another')],
      () => {
        if (!adding) return ask()
        adding = false
        drawAll()
      },
      'ghost small watch-more',
    )
    const main = el('div', { class: 'watch-main hidden' }, [grid, side])
    container.classList.add('watch')
    container.append(offered, main, line, more, form)
    // Asked for again under Tools, with the card open already.
    const card = container.closest('details')
    const again = () => tiles.length > 0 && tiles.length < MAX_PLAYERS && ask()
    card?.addEventListener('wt:again', again)
    local.push(() => card?.removeEventListener('wt:again', again))
    const { asked, offers } = takeWanted()
    for (const o of offers) join(o, true)
    drawAll()
    if (!asked && !matchMedia('(pointer: coarse)').matches) box.focus()
  },

  deactivate(container: HTMLElement) {
    for (const fn of cleanups.get(container) ?? []) fn()
    cleanups.delete(container)
    tellPlaying()
  },
}

export default tool
