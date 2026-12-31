// The chat of a live Twitch channel beside its player (ARCHITECTURE 4.7), read from Twitch's chat server
// without an account. Its own chat page can be framed, and brings dozens of advertising sites with it.

import { t } from '../core/i18n'
import { getItem } from '../core/store'
import { linked } from '../shell/links'
import { button, el, waitingText } from '../shell/ui'
import { heardOf, partsOf, withAdded, type Added, type Heard } from './twitch-chat-core'
import { addedEmotes } from './twitch-emotes'

const SERVER = 'wss://irc-ws.chat.twitch.tv:443'
const PICTURES = 'https://static-cdn.jtvnw.net/emoticons/v2'
const KEEP = 150 // lines, on the screen and waiting
const DRAW_MS = 250 // a busy channel writes dozens a second
const AGAIN_MS = [2_000, 5_000, 15_000, 60_000]
const QUIET_MS = 6 * 60_000 // it asks for a sign of life every five minutes
const ANSWER_MS = 15_000
const NEAR_END = 24

type Line = Extract<Heard, { t: 'says' }>

const isCalm = matchMedia('(prefers-reduced-motion: reduce)')

function picture(name: string, [src, twice]: [string, string?], ofTwitch = false): HTMLElement {
  const img = el('img', {
    ...(ofTwitch ? { crossorigin: 'anonymous' } : {}), // BetterTTV's server does not say who may read its pictures
    referrerpolicy: 'no-referrer',
    decoding: 'async',
    alt: name,
    title: name,
    ...(twice ? { srcset: `${src} 1x, ${twice} 2x` } : {}),
    src,
  })
  img.addEventListener('error', () => img.replaceWith(name))
  return img
}
function emote(id: string, name: string): HTMLElement {
  const src = (size: string) => `${PICTURES}/${id}/${isCalm.matches ? 'static' : 'default'}/dark/${size}`
  return picture(name, [src('1.0'), src('2.0')], true)
}

type Part = string | Added | { id: string; name: string }
function lineOf(x: Line, added: Map<string, Added>): HTMLElement {
  const who = el('b', { text: x.name })
  if (x.color) who.style.setProperty('--name', x.color)
  const said: (Node | string)[] = []
  let last: HTMLElement | null = null // the emote just before, for one that lies over it
  for (const p of partsOf(x.text, x.emotes).flatMap((p): Part[] => (typeof p === 'string' ? withAdded(p, added) : [p]))) {
    if (typeof p === 'string') {
      if (p.trim()) last = null
      said.push(...linked(p))
      continue
    }
    const img = 'id' in p ? emote(p.id, p.name) : picture(p.name, (isCalm.matches && p.still) || p.src)
    if (last && 'over' in p) last.append(img)
    else said.push((last = el('span', { class: 'emote' }, [img])))
  }
  return el('p', { 'data-id': x.id, 'data-user': x.user }, [el('bdi', {}, [who]), x.action ? ' ' : ': ', el('bdi', {}, said)])
}

export function twitchChat(channel: string): { node: HTMLElement; close(): void } {
  const list = el('div', { class: 'watch-chat-lines', role: 'log', 'aria-live': 'off', tabindex: '0', 'aria-label': t('Chat from {site}', { site: 'Twitch' }) })
  const state = el('p', { class: 'muted small watch-chat-state', role: 'status' }, waitingText(t('Connecting to the chat...')))
  const newest = button(t('Newest messages'), () => toEnd(), 'small hidden')
  const node = el('div', { class: 'watch-chat' }, [state, list, newest])

  let ws: WebSocket | null = null
  let closed = false
  let tries = 0
  let again = 0
  let quiet = 0
  let drawing = 0
  let waiting: Line[] = []

  let room = ''
  let isAdding = false // from the other services, which are not asked while this is off
  let added = new Map<string, Added>()
  const lines = new WeakMap<Element, Line>()
  const drawn = (x: Line) => {
    const row = lineOf(x, added)
    lines.set(row, x)
    return row
  }
  /** Draws again the lines that these names are in, or all. */
  const redraw = (names?: Set<string>) => {
    for (const row of [...list.children]) {
      const x = lines.get(row)
      if (x && (!names || x.text.split(/\s+/).some((word) => names.has(word)))) row.replaceWith(drawn(x))
    }
    if (!held) down()
  }
  let asked: object | null = null
  const add = () => {
    if (!isAdding || !room || asked) return
    const mine = (asked = {})
    addedEmotes(room, (all, fresh) => {
      if (closed || asked !== mine) return
      added = all
      redraw(new Set(fresh.map((x) => x.name)))
    })
  }
  const setAdding = (on: boolean) => {
    isAdding = on
    if (on) return add()
    asked = null
    if (added.size) {
      added = new Map()
      redraw()
    }
  }
  const onSwitch = (e: Event) => setAdding(!!(e as CustomEvent).detail)
  window.addEventListener('wt:chat-emotes', onSwitch)
  void getItem<boolean>('chat-emotes').then(
    (on) => !closed && setAdding(on ?? true),
    () => !closed && setAdding(true),
  )

  const atEnd = () => list.scrollHeight - list.scrollTop - list.clientHeight < NEAR_END
  let size = ''
  const sizeNow = () => `${list.scrollHeight} ${list.clientWidth} ${list.clientHeight}`
  const down = () => {
    list.scrollTop = list.scrollHeight
    size = sizeNow()
  }
  let held = false // reading further up: what comes waits, or the lines would run away
  const draw = () => {
    drawing = 0
    if (held || document.hidden || !waiting.length) return
    const more = waiting
    waiting = []
    list.append(...more.map(drawn))
    while (list.childElementCount > KEEP) list.firstElementChild?.remove()
    down()
  }
  const soon = () => void (drawing ||= window.setTimeout(draw, DRAW_MS))
  const toEnd = () => {
    held = false
    newest.classList.add('hidden')
    draw()
    down()
  }
  list.addEventListener(
    'scroll',
    () => {
      if (atEnd()) {
        if (held) toEnd()
      }
      // Lines that wrap anew, as when a phone is turned, scroll it too, with nobody reading further up.
      else if (!held && size !== sizeNow()) down()
      else held = true
    },
    { passive: true },
  )
  // An emote that arrives after its line makes the line taller.
  list.addEventListener('load', () => !held && down(), true)
  const sized = new ResizeObserver(() => !held && down())
  sized.observe(list)
  const onLook = () => !document.hidden && soon()
  document.addEventListener('visibilitychange', onLook)

  const gone = (hit: (id: string, user: string) => boolean) => {
    waiting = waiting.filter((x) => !hit(x.id, x.user))
    for (const row of [...list.children] as HTMLElement[]) if (hit(row.dataset.id ?? '', row.dataset.user ?? '')) row.remove()
    if (!held) down()
  }
  const hear = (x: Heard) => {
    if (x.t === 'ping') ws?.send(`PONG :${x.said}`)
    else if (x.t === 'leave') ws?.close()
    else if (x.t === 'in') {
      tries = 0
      state.textContent = list.childElementCount || waiting.length ? '' : t('Nothing written yet')
      room ||= x.room ?? ''
      add()
    } else if (x.t === 'gone') gone((id, user) => (x.id ? x.id === id : !x.user || x.user === user))
    else {
      state.textContent = ''
      waiting.push(x)
      if (waiting.length > KEEP) waiting.shift()
      if (held) newest.classList.remove('hidden')
      else soon()
    }
  }
  const giveUpAfter = (ms: number) => {
    clearTimeout(quiet)
    quiet = window.setTimeout(() => ws?.close(), ms)
  }
  const connect = () => {
    if (closed) return
    const mine = (ws = new WebSocket(SERVER))
    mine.addEventListener('open', () => {
      mine.send('CAP REQ :twitch.tv/tags twitch.tv/commands')
      // The name of a reader without an account.
      mine.send(`NICK justinfan${10_000 + Math.floor(Math.random() * 80_000)}`)
      mine.send(`JOIN #${channel}`)
    })
    mine.addEventListener('message', (e) => {
      if (mine !== ws || typeof e.data !== 'string') return
      giveUpAfter(QUIET_MS)
      for (const line of e.data.split('\r\n')) {
        const x = heardOf(line)
        if (x) hear(x)
      }
    })
    mine.addEventListener('close', () => {
      if (closed || mine !== ws) return
      clearTimeout(quiet)
      state.replaceChildren(...waitingText(t('The chat cannot be reached. Trying again...')))
      again = window.setTimeout(connect, AGAIN_MS[Math.min(tries++, AGAIN_MS.length - 1)])
    })
    giveUpAfter(ANSWER_MS)
  }
  connect()

  return {
    node,
    close() {
      closed = true
      clearTimeout(again)
      clearTimeout(quiet)
      clearTimeout(drawing)
      sized.disconnect()
      document.removeEventListener('visibilitychange', onLook)
      window.removeEventListener('wt:chat-emotes', onSwitch)
      ws?.close()
      node.remove()
    },
  }
}
