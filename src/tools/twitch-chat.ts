// The chat of a live Twitch channel beside its player (ARCHITECTURE 4.7), read from Twitch's chat server
// without an account. Its own chat page can be framed, and brings dozens of advertising sites with it.

import { t } from '../core/i18n'
import { linked } from '../shell/links'
import { button, el, waitingText } from '../shell/ui'
import { heardOf, partsOf, type Heard } from './twitch-chat-core'

const SERVER = 'wss://irc-ws.chat.twitch.tv:443'
const PICTURES = 'https://static-cdn.jtvnw.net/emoticons/v2'
const KEEP = 150 // lines, on the screen and waiting
const DRAW_MS = 250 // a busy channel writes dozens a second
const AGAIN_MS = [2_000, 5_000, 15_000, 60_000]
const QUIET_MS = 6 * 60_000 // it asks for a sign of life every five minutes
const ANSWER_MS = 15_000
const NEAR_END = 24

type Line = Extract<Heard, { t: 'says' }>

function emote(id: string, name: string): HTMLElement {
  const src = (size: string) => `${PICTURES}/${id}/default/dark/${size}`
  const img = el('img', {
    crossorigin: 'anonymous',
    referrerpolicy: 'no-referrer',
    decoding: 'async',
    alt: name,
    title: name,
    srcset: `${src('1.0')} 1x, ${src('2.0')} 2x`,
    src: src('1.0'),
  })
  img.addEventListener('error', () => img.replaceWith(name))
  return img
}

function lineOf(x: Line): HTMLElement {
  const who = el('b', { text: x.name })
  if (x.color) who.style.setProperty('--name', x.color)
  const said = partsOf(x.text, x.emotes).flatMap((p) => (typeof p === 'string' ? linked(p) : [emote(p.id, p.name)]))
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
    list.append(...more.map(lineOf))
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
      ws?.close()
      node.remove()
    },
  }
}
