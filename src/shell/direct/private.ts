// Private messages, files and calls (ARCHITECTURE 5.10), on the page's one message box and in its one
// feed. The device is connected to everybody or to chosen people alone, which stands over the box, and
// only a press connects more people than there were. What is private is in the feed on cards marked
// `data-private`, which nothing that keeps, shares or reads a room takes along.

import { Ban, Ellipsis, Lock, MessageSquareLock, Phone, Trash, Users, X } from 'lucide'
import { locale, t, tp } from '../../core/i18n'
import { noteUse } from '../../core/report'
import type { DirectSignal, FileOffer, ReceivedFile } from '../../p2p/session'
import { icon } from '../icons'
import { drawEmotes } from '../emotes'
import { linked } from '../links'
import { previewsFor } from '../previews'
import { button, el, setLabel, toast, waitingText } from '../ui'
import type { Line } from './call'
import { lasted, mountCalling, type Shown } from './calling'
import { keep, TWIN, type DirectHost, type Others, type People, type Person, type Who } from './host'
import { mountLetters } from './letters'
import { add, block, blockedPeople, edit, forget, heads, notes, onOtherTab, setRead, type Blocked, type Head, type Note } from './threads'

export interface Direct {
  /** What stands over the message box while not everybody is connected, or during a call. */
  bar: HTMLElement
  call: HTMLElement
  /** Whom alone this device is connected to, none for everybody. */
  to(): readonly Who[]
  /** Whom alone what is written goes to: those, or whoever is in a call with it. */
  boxFor(): readonly Who[]
  /** What is sent goes to the one in the call and to nobody else. */
  boxOfCall(): boolean
  /** The AI chat, which answers in the room, takes the box of a call, and gives it back. */
  aiTakes(on: boolean): void
  pick(keys: readonly string[]): void
  /** What is sent now goes in private: always while only some are connected. */
  only(): boolean
  /** What the box holds changed. */
  typed(holds: boolean): void
  /** Asks first where the box holds what was meant for fewer people than would get it now. */
  unsure(): boolean
  /** False when it stays in the box. */
  send(text: string, files: File[]): boolean
  /** The room said something, so what was said in private is not the last word any more. */
  roomSpoke(): void
  /** What is live here, or who sees this screen, changed. */
  redraw(): void
  signal(from: Line, m: DirectSignal): void
  file(key: string, f: ReceivedFile): void
  offer(key: string, o: FileOffer): void
  offerEnd(id: string): void
  /** A file of either side that will not arrive. */
  fileOver(id: string, refused: boolean): void
  fileMoved(id: string, done: number, total: number): void
  /** A line about a private file, which the room must not see. */
  said(key: string, text: string): void
  /** Takes a stream that is a call's. One that was not named as such is the room's: false. */
  stream(from: Line, stream: MediaStream, labelled: boolean): boolean
  peopleChanged(): void
  gone(line: { peerId: string; via: string }): void
  /** Ends a call over a room about to be left, once they were told. */
  leaving(via: string): Promise<unknown>
  /** Ends a call with somebody removed from the room. */
  hangUp(key: string): void
  heads(): readonly Head[]
  unread(key: string): number
  inCall(): boolean
  /** The own microphone in the call. Null without one. */
  muted(): boolean | null
  mute(off: boolean): void
  /** The own camera and screen in the call. Null without one. */
  shows(): ReadonlySet<Shown> | null
  /** Another screen in the place of the one that shows in the call. */
  changeScreen(): void
  show(kind: Shown): void
}

/** One message, file or call in the feed, with the note of it in the conversation of each person. */
interface Card {
  id: string
  node: HTMLElement
  item: HTMLElement
  of: Map<string, Note>
  /** Asked for while others watch this screen. */
  open: boolean
}

const UNSURE_MS = 10_000 // a message their page did not confirm by then is said to be so
const FRESH_MS = 3000 // a page says within 2 s of connecting whether it has private messages
const ANSWER_MS = 10 * 60_000 // for this long what is typed next may be the answer to it
const LATE_MS = 2 * 60_000 // what came this long after it was written says when that was
const MAX_OFFERS = 10
const MAX_ASKED = 100
const ARM_MS = 3_000
const FIRST_TS = Date.UTC(2020, 0) // a clock that says less is not set
const HIDDEN = '•••' // i18n-ignore

export async function mountPrivate(host: DirectHost, before: Who[]): Promise<Direct> {
  let list: Head[] = await heads().catch(() => [])
  let blocks: Blocked[] = await blockedPeople().catch(() => [])
  let to: Who[] = before
  const theirs = (key: string) => host.people().filter((p) => p.key === key)
  const fresh = (key: string) => theirs(key).some((p) => p.fresh)
  const apart = (key: string) => host.apart().find((w) => w.key === key)
  const nameOf = (key: string): string =>
    theirs(key)[0]?.name || apart(key)?.name || list.find((h) => h.key === key)?.name || to.find((w) => w.key === key)?.name || blocks.find((b) => b.key === key)?.name || t('peer')
  const who: People = {
    able: (key) => theirs(key).filter((p) => p.can),
    isBlocked: (key) => blocks.some((b) => b.key === key),
    known: (key) => theirs(key).some((p) => p.own || p.verified) || !!list.find((h) => h.key === key)?.wrote,
    nameOf,
    nameSeen: (key) => (host.screenShared() ? HIDDEN : nameOf(key)),
    deviceOf: (key) => theirs(key)[0]?.deviceId || apart(key)?.deviceId || list.find((h) => h.key === key)?.deviceId || to.find((w) => w.key === key)?.deviceId || '',
    twin(key) {
      const name = nameOf(key).trim().toLowerCase()
      return !theirs(key).some((p) => p.verified || p.own) && [...list, ...host.people(), ...host.apart()].some((p) => p.key !== key && p.name.trim().toLowerCase() === name)
    },
  }
  const { able, isBlocked, known, nameSeen, deviceOf } = who
  const headOf = (key: string) => ({ key, name: nameOf(key), deviceId: deviceOf(key), known: theirs(key).some((p) => p.own || p.verified) })
  const listOf = (names: string[]) => new Intl.ListFormat(locale(), { type: 'conjunction' }).format(names)
  const namesOf = (keys: readonly string[], name = nameOf) => listOf(keys.map(name))
  const keysOf = (all: readonly Who[]) => all.map((w) => w.key)

  // ---------- in the feed ----------
  const began = Date.now()
  const cards = new Map<string, Card>()
  const away = new Set<string>() // taken off the feed
  /** The card a note is on. What came is told apart by whom it came from: the id is the sender's word,
   *  and everybody who got the same message knows it. */
  const idOf = (key: string, n: Note) => (n.mine ? (n.of ?? n.id) : `${key} ${n.id}`)
  const opened = new Map<string, { url: string; type: string }>() // files this tab holds, by note
  const moved = new Map<string, number>() // how far one is, in percent
  const sentTo = new Map<string, string>() // whose conversation a file sent from this tab is in
  const offers = new Map<string, FileOffer>()
  const accepted = new Set<string>() // by hand
  const asked = new Map<string, Pick<Note, 'with' | 'more'>>() // who else gets a file taken at once

  const when = (ts: number) => {
    const d = new Date(ts)
    const today = d.toDateString() === new Date().toDateString()
    return d.toLocaleString(locale(), { ...(today ? {} : { day: 'numeric', month: 'short' }), hour: '2-digit', minute: '2-digit' })
  }
  const callText = (name: string, n: Pick<Note, 'call' | 'secs'>): string => {
    switch (n.call) {
      case 'talked':
        return t('Call with {name}, {time}', { name, time: lasted(n.secs ?? 0) })
      case 'missed':
        return t('Missed call from {name}', { name })
      case 'refused':
        return t('You declined a call from {name}', { name })
      case 'declined':
        return t('{name} declined the call', { name })
      case 'busy':
        return t('{name} is in another call', { name })
      case 'gone':
        return t('The connection to {name} was lost', { name })
      default:
        return t('{name} did not answer', { name })
    }
  }
  const sizeText = (n: number) => (n < 1024 * 1024 ? t('{n} KB', { n: Math.max(1, Math.round(n / 1024)) }) : t('{n} MB', { n: (n / (1024 * 1024)).toFixed(1) }))
  /** Names of who else got it, and how many more did. */
  const restOf = (n: Note): string[] => [...(n.with ?? []).map((w) => (theirs(w.key).length ? nameOf(w.key) : w.name)), ...(n.more ? [tp(n.more, '{n} other', '{n} others')] : [])]

  /** Whom an answer to it goes to: nobody for what is one's own, and for a call. */
  const answers = (of: Map<string, Note>): string[] => {
    const [key, n] = [...of][0] ?? []
    return !key || !n || n.mine || n.call ? [] : [key, ...(n.with ?? []).map((w) => w.key).filter((k) => theirs(k).length)]
  }
  /** How far something of this device got, for each of those it is for. */
  function stateOf(of: Map<string, Note>): (Node | string)[] {
    const all = [...of]
    const out: (Node | string)[] = []
    const say = (some: [string, Note][], text: string) => {
      if (some.length) out.push(el('span', { text: all.length > 1 ? `${text}: ${namesOf(some.map(([key]) => key))}` : text }))
    }
    const file = all[0][1].size !== undefined
    const old = (n: Note) => Date.now() - n.ts > UNSURE_MS && !moved.has(n.id)
    const at = (state: Note['state'], also = (_: Note) => true) => all.filter(([, n]) => n.state === state && also(n))
    say(at('got'), t('Delivered'))
    say(at('no'), t('Declined'))
    const lost = [...at('lost'), ...(file ? at('sent', (n) => !opened.has(n.id)) : at('sent', old))]
    say(lost, t('Not confirmed by their page'))
    const again = file ? [] : lost.filter(([key, n]) => n.state === 'sent' && able(key).length)
    if (again.length) out.push(button(t('Send again'), () => again.forEach(([key, n]) => void sendNote(key, n)), 'ghost small'))
    if (file)
      say(
        at('sent', (n) => old(n) && opened.has(n.id)),
        t('Waits for their yes'),
      )
    if (at('sent', (n) => !old(n)).length) out.push(el('span', {}, waitingText(t('Sending...'))))
    const [waits, left] = [at('waits'), at('left')]
    say(waits, t('Waits here until you are connected'))
    say(left, t('Left for them'))
    const back = [...waits, ...left]
    if (back.length)
      out.push(
        button(icon(X), () => back.forEach(([key, n]) => void takeBack(key, n)), 'icon sm', left.length ? t('Take it back, unless they have it already') : t('Do not send it')),
      )
    return out
  }

  async function takeBack(key: string, n: Note): Promise<void> {
    await edit(key, (x) => {
      if (x.id !== n.id || !x.mine || (x.state !== 'waits' && x.state !== 'left')) return x
      letters.drop(x)
      return null
    })
    await refresh(key)
  }
  /** Their page has it. */
  async function delivered(key: string, id: string): Promise<void> {
    moved.delete(id)
    await edit(key, (n) => {
      if (n.id !== id || !n.mine || n.state === 'got') return n
      letters.drop(n)
      const { letter: _, ...rest } = n
      return { ...rest, state: 'got' }
    })
    await sync(key)
  }

  /** What a card or a line of an earlier conversation shows. */
  function partsOf(of: Map<string, Note>, timed: boolean): (Node | string)[] {
    const [key, n] = [...of][0]
    const at = el('time', { class: 'muted small', text: when(n.ts), title: new Date(n.ts).toLocaleString(locale()) })
    if (n.call) return [icon(Phone), callText(nameSeen(key), n), ' ', at]
    const rest = restOf(n)
    const only = n.mine ? t('only to {names}', { names: listOf([nameOf(key), ...rest]) }) : rest.length ? t('only to you and {names}', { names: listOf(rest) }) : t('only to you')
    const from = n.mine ? t('{name} (you)', { name: host.myName() }) : nameOf(key)
    const line = el('div', { class: 'who' }, [
      el('span', { class: 'said-by', text: from, title: n.mine ? null : t('device {id}', { id: deviceOf(key).slice(0, 6) }) }),
      el('span', { class: 'only' }, [icon(Lock, 'xs'), only]),
      ...(timed || (n.at ?? n.ts) - n.ts > LATE_MS ? [at] : []),
    ])
    const out: (Node | string)[] = [line]
    if (!n.mine && who.twin(key)) out.push(el('div', { class: 'small direct-twin', text: TWIN() }))
    if (n.size === undefined) {
      const bubble = el('div', { class: 'bubble' }, linked(n.text))
      void drawEmotes(bubble, (draw) => host.keepEnd(draw))
      out.push(bubble)
      if (host.previews()) out.push(...previewsFor(n.text, (make) => (n.mine ? make() : host.picture(key, nameOf(key), make))))
    } else {
      const f = opened.get(n.id)
      if (f?.type.startsWith('image/')) {
        const make = () => {
          const img = el('img', { class: 'preview hidden', src: f.url, alt: n.text })
          img.addEventListener('load', () => host.keepEnd(() => img.classList.remove('hidden')))
          return img
        }
        out.push(n.mine || accepted.has(n.id) ? make() : host.picture(key, nameOf(key), make))
      }
      const pcts = [...of.values()].flatMap((x) => moved.get(x.id) ?? [])
      const o = offers.get(n.id)
      out.push(
        el('div', { class: 'bubble direct-file' }, [
          el('span', { text: n.text }),
          el('span', { class: 'muted small direct-pct', text: pcts.length ? `${Math.min(...pcts)}%` : sizeText(n.size) }),
          ...(f
            ? [el('a', { href: f.url, download: n.text, text: t('Download') })]
            : o
              ? [
                  button(
                    t('Accept'),
                    () => {
                      accepted.add(n.id) // asked for, so it is shown
                      void take(o)
                    },
                    'primary small',
                  ),
                  button(t('Decline'), () => o.decline(), 'ghost small'),
                ]
              : pcts.length
                ? []
                : [el('span', { class: 'muted small', text: t('Not on this page') })]),
        ]),
      )
    }
    const state = n.mine ? stateOf(of) : []
    if (!n.mine && !timed) {
      const all = answers(of)
      // Under the latest of those with the same answer alone.
      const latest = [...cards.values()].filter((c) => answers(c.of).join() === all.join()).pop()
      if (latest?.of === of && keysOf(to).join() !== all.join())
        state.push(
          twice(
            t('Talk only with {names}', { names: namesOf(all) }),
            () => {
              const what = host.gives(all)
              return what && t('Press again: {names} will get {what}', { names: namesOf(all), what })
            },
            () => pick(all),
            icon(MessageSquareLock, 'xs'),
            '',
            t('Everyone else is disconnected until you connect them again'),
          ),
        )
    }
    if (state.length) out.push(el('div', { class: 'direct-at row muted small' }, state))
    return out
  }

  function draw(c: Card): void {
    const n = [...c.of.values()][0]
    host.keepEnd(() => {
      c.node.className = n.call ? `sys private${n.call === 'missed' ? ' missed' : ''}` : `msg private${n.mine ? ' me' : ''}`
      if (n.call || c.open || !host.screenShared()) return c.node.replaceChildren(...partsOf(c.of, false))
      // Whoever watches this screen reads the feed too.
      c.node.replaceChildren(
        el('div', { class: 'who' }, [icon(Lock, 'xs'), t('A private message')]),
        button(
          t('Show'),
          () => {
            c.open = true
            draw(c)
          },
          'ghost small',
          t('You are sharing your screen, so the room may see it'),
        ),
      )
    })
    // Looks again once it had its time to be confirmed.
    if ([...c.of.values()].some((x) => x.mine && x.state === 'sent' && Date.now() - x.ts < UNSURE_MS)) setTimeout(() => cards.get(c.id) === c && draw(c), UNSURE_MS + 200)
  }
  /** What came, for the answer button that one card of each conversation has. */
  const drawCame = () => {
    for (const c of cards.values()) if (answers(c.of).length) draw(c)
  }
  /** What is selected and copied by hand makes no card of the clipboard's either. */
  const keepsCopies = (node: HTMLElement) =>
    node.addEventListener('copy', (e) => {
      const text = String(getSelection() ?? '')
      if (!text) return
      e.preventDefault()
      void host.copy(text)
    })
  function place(id: string, n: Note): Card {
    const node = el('div', { class: n.call ? 'sys' : 'msg', 'data-private': '', 'data-note': n.of ?? n.id, title: new Date(n.ts).toLocaleString(locale()) })
    keepsCopies(node)
    const c: Card = { id, node, item: node, of: new Map(), open: false }
    cards.set(id, c)
    c.item = host.card(node, !!n.call, (byHand) => {
      cards.delete(id)
      away.add(id)
      if (!byHand) return
      // Off the page and out of the conversation: one that comes back under it was not deleted.
      for (const [key, x] of c.of) {
        drop(x.id)
        if (!x.mine) letters.forgot(key, x.id)
        void edit(key, (y) => {
          if (y.id !== x.id || y.mine !== x.mine) return y
          if (y.state !== 'got') letters.drop(y) // not there yet, so it goes no more than one that waits
          return null
        }).then(() => sync(key))
      }
    })
    return c
  }

  // The conversation from before this page was opened, on a card that folds.
  const folds = new Map<string, { card: HTMLDetailsElement; title: HTMLElement; lines: HTMLElement }>()
  function drawFold(key: string, all: Note[]): void {
    const f = folds.get(key)
    if (!f) return
    const old = all.filter((n) => !cards.has(idOf(key, n)))
    if (!old.length) {
      folds.delete(key)
      return f.card.closest('.feed-item')?.remove()
    }
    f.title.textContent = t('Earlier with {name} ({n})', { name: nameSeen(key), n: old.length })
    f.lines.replaceChildren(
      ...old.map((n) => el('div', { class: n.call ? 'sys private' : `msg private${n.mine ? ' me' : ''}`, 'data-note': n.id }, partsOf(new Map([[key, n]]), true))),
    )
  }
  async function unfold(key: string): Promise<void> {
    const all = await notes(key).catch((): Note[] => [])
    if (!all.some((n) => !cards.has(idOf(key, n)))) return
    if (!folds.has(key)) {
      const title = el('strong')
      // It opens by itself for what was not read yet, and not in front of whoever watches this screen.
      const { card, body } = host.fold([icon(Lock, 'xs'), title], !host.screenShared() && !!list.find((h) => h.key === key)?.unread)
      card.addEventListener('toggle', () => void seen())
      const lines = el('div', { class: 'direct-feed', tabindex: '0', role: 'group' })
      card.dataset.private = ''
      keepsCopies(card)
      body.append(lines)
      folds.set(key, { card: card as HTMLDetailsElement, title, lines })
      drawFold(key, all)
      host.card(card, false, () => folds.delete(key))
      lines.scrollTop = lines.scrollHeight
    }
    await seen()
  }

  const turns = new Map<string, number>()
  /** Brings what the feed shows of one conversation to what is kept of it, by any tab. */
  async function sync(key: string): Promise<void> {
    const turn = (turns.get(key) ?? 0) + 1
    turns.set(key, turn)
    const all = await notes(key).catch((): Note[] => [])
    if (turns.get(key) !== turn) return
    const kept = new Set(all.map((n) => idOf(key, n)))
    let more = false
    for (const n of all) {
      const id = idOf(key, n)
      let c = cards.get(id)
      if (!c && ((n.at ?? 0) < began || away.has(id))) continue
      if (!c && !n.mine) more = true
      c ??= place(id, n)
      const was = c.of.get(key)
      c.of.set(key, n)
      if (JSON.stringify(was) !== JSON.stringify(n)) draw(c)
    }
    for (const c of [...cards.values()]) {
      if (!c.of.has(key) || kept.has(c.id)) continue
      c.of.delete(key)
      if (c.of.size) draw(c)
      else {
        cards.delete(c.id)
        c.item.remove()
        more = true
      }
    }
    if (more) drawCame()
    drawFold(key, all)
  }
  /** What is on this page while somebody looks at it was read. */
  async function seen(): Promise<void> {
    if (!host.reading()) return
    const shown = (key: string) => folds.get(key)?.card.open || [...cards.values()].some((c) => c.of.has(key))
    for (const h of list) if (h.unread && shown(h.key)) await setRead(h.key).catch(() => {})
    list = await heads().catch(() => list)
    host.changed()
  }
  async function refresh(key = ''): Promise<void> {
    ;[list, blocks] = await Promise.all([heads().catch(() => list), blockedPeople().catch(() => blocks)])
    drawBar()
    host.changed()
    if (key) await sync(key)
    await seen()
  }
  const redrawCards = () => {
    for (const c of cards.values()) draw(c)
    for (const key of [...folds.keys()]) void notes(key).then((all) => drawFold(key, all))
  }

  // ---------- whom alone this device is connected to ----------
  const bar = el('div', { class: 'to-bar hidden' })
  let menuOpen = false
  let asking: { says: string; keys: string[] } | null = null
  let sure = false
  let once: Who[] = [] // whom alone what is sent now goes to, with nobody disconnected for it
  let wrote: string[][] = [] // whom the box was for while what it holds was put there
  let last: { key: string; all: string[]; at: number } | null = null // the last word here was private

  const whoOf = (key: string): Who => ({ key, name: nameOf(key), deviceId: deviceOf(key) })
  // In a call the box is for the other one, or what was meant for them alone would be the room's. The
  // call disconnects nobody, and does not take a box that holds something or is the AI chat's.
  let roomBox = false
  let byAi = false // and only since the AI chat is on
  let inCall = ''
  const boxFor = (): readonly Who[] => (to.length || !inCall || roomBox ? to : [whoOf(inCall)])
  function callIs(key: string): void {
    if (key === inCall) return
    inCall = key
    // What was written for them alone, in a call that dropped, is for them again.
    const theirs = wrote.length > 0 && wrote.every((x) => x.join() === key)
    byAi = !!key && !to.length && host.aiOn()
    roomBox = byAi || (!!key && !to.length && host.boxHolds() && !theirs)
    drawBar()
    host.boxChanged()
  }
  const writeTo = (room: boolean) => {
    roomBox = room
    byAi = false
    if (room)
      last = null // said just now, so not asked again
    // What the box holds is for them alone from now on, also once the call is over.
    else typed(host.boxHolds())
    drawBar()
    host.boxChanged()
    host.focusBox()
  }
  function pick(keys: readonly string[]): void {
    const own = [...new Set(keys)]
    to = own.map(whoOf)
    keep('to', to)
    menuOpen = false
    asking = null
    drawBar()
    drawCame()
    host.toChanged()
    if (own.length) noteUse('direct')
    if (own.length === 1) void unfold(own[0])
  }
  function typed(holds: boolean): void {
    if (asking) {
      asking = null
      drawBar()
    }
    if (!holds) return void (wrote = [])
    const now = keysOf(boxFor())
    if (!wrote.some((x) => x.join() === now.join())) wrote.push(now)
  }
  function unsure(): boolean {
    if (sure) return (sure = false)
    const now = keysOf(boxFor())
    const covers = (x: string[]) => !x.length || (now.length > 0 && now.every((k) => x.includes(k)))
    const narrow = wrote.find((x) => !covers(x))
    if (narrow) asking = { says: t('This was written for {names} alone.', { names: namesOf(narrow, nameSeen) }), keys: narrow }
    else if (!now.length && last && Date.now() - last.at < ANSWER_MS && !isBlocked(last.key))
      asking = { says: t('The last message was private, with {names}.', { names: namesOf(last.all, nameSeen) }), keys: last.all }
    else return false
    drawBar()
    bar.querySelector<HTMLElement>('.to-less')?.focus()
    return true
  }
  /** What was asked is forgotten once it went: refused, it is still in the box, and asked again. */
  const resend = (only: readonly string[] = []) => {
    asking = null
    sure = true
    once = only.map(whoOf)
    drawBar()
    host.focusBox()
    host.resend()
    sure = false
    once = []
  }

  /** A button that does it at the second press, as the ones that delete do elsewhere. `ask` is what it
   *  says at the first one, '' where one is enough. */
  const twice = (label: string, ask: () => string, then: () => void, node: Node, cls = '', title = '') => {
    let armed = 0
    const b = button(
      [node, label],
      () => {
        const says = armed ? '' : ask()
        if (!says) {
          clearTimeout(armed)
          armed = 0
          return then()
        }
        setLabel(b, [node, says])
        b.classList.add('armed')
        armed = window.setTimeout(() => {
          armed = 0
          setLabel(b, [node, label])
          b.classList.remove('armed')
        }, ARM_MS)
      },
      `ghost small ${cls}`,
      title || undefined,
    )
    return b
  }
  const everyone = () => {
    host.noneApart()
    pick([])
    host.focusBox()
  }
  let drawn = ''
  function drawBar(): void {
    const one = to.length === 1 ? to[0].key : ''
    const here = one ? theirs(one) : []
    const warn: string[] = []
    for (const { key } of to) {
      const name = nameOf(key)
      if (who.twin(key)) warn.push(TWIN())
      if (isBlocked(key)) warn.push(t('You blocked {name}: nothing they send gets here.', { name }))
      else if (apart(key)?.theirs) warn.push(t('{name} disconnected from you. What you write waits here and goes when they connect again.', { name }))
      else if (!theirs(key).length)
        warn.push(
          letters.can(key)
            ? t('{name} is not here now. What you write is left for them on public relays, encrypted, for up to {n} days.', { name, n: 30 })
            : t('{name} is in no room with you now. What you write waits here and goes when you meet again.', { name }),
        )
      else if (!able(key).length && !fresh(key)) warn.push(t('The page {name} has open is from before private messages. They have to reload it.', { name }))
    }
    if (to.length && host.screenShared()) warn.push(t('You are sharing your screen, so the room may see whom this is for.'))
    const canCall = !!one && !calling.calls.now && !isBlocked(one) && able(one).some((p) => p.calls)
    const dest = boxFor()
    // With nobody else to read it, all that is written is for the one in the call.
    const aside = !!inCall && !to.length && (roomBox || host.roomKeeps() || host.people().some((p) => p.key !== inCall))
    // Drawn anew only when it says something else, so that no press or focus is lost to a roster event.
    const state = JSON.stringify([
      to.map(({ key }) => [key, nameOf(key)]),
      warn,
      canCall,
      menuOpen,
      asking,
      here.some((p) => p.verified),
      inCall && nameSeen(inCall),
      aside,
      roomBox,
    ])
    if (state === drawn) return
    drawn = state
    bar.classList.toggle('hidden', !to.length && !asking && !aside)
    bar.classList.toggle('only', dest.length > 0)
    const rows: HTMLElement[] = []
    if (asking) {
      const { says, keys } = asking
      const row = el('div', { class: 'row to-ask', role: 'alert' }, [
        el('span', { text: says }),
        button(t('Send only to {names}', { names: namesOf(keys, nameSeen) }), () => resend(keys), 'primary small to-less'),
        button(dest.length ? t('Send to {names}', { names: namesOf(keysOf(dest), nameSeen) }) : t('Send to everyone'), () => resend(), 'ghost small to-more'),
      ])
      row.addEventListener('keydown', (e) => {
        if (e.repeat) e.preventDefault() // the Enter that asked, still held
        if (e.key !== 'Escape') return
        e.stopPropagation()
        asking = null
        drawBar()
        host.focusBox()
      })
      rows.push(row)
    }
    if (to.length) {
      const names = namesOf(keysOf(to))
      const about = one
        ? here.some((p) => p.verified)
          ? t('verified, device {id}', { id: deviceOf(one).slice(0, 6) })
          : t('device {id}', { id: deviceOf(one).slice(0, 6) })
        : names
      rows.push(
        el('div', { class: 'row to-row' }, [
          icon(Lock),
          el('span', { class: 'to-names', title: about, text: inCall && one === inCall ? t('Everyone else is disconnected') : t('Talking only with {names}', { names }) }),
          el('span', { class: 'spacer' }),
          ...(canCall
            ? [button([icon(Phone), t('Call')], () => void calling.start(one), 'ghost small to-call', t('Call {name}: they answer or decline', { name: nameOf(one) }))]
            : []),
          twice(t('Connect everyone'), () => host.live(), everyone, icon(Users), 'to-all'),
          ...(one
            ? [
                button(
                  icon(Ellipsis),
                  () => {
                    menuOpen = !menuOpen
                    drawBar()
                  },
                  'icon sm to-more-menu',
                  t('More'),
                ),
              ]
            : []),
        ]),
      )
    }
    if (aside) {
      const name = nameSeen(inCall)
      rows.push(
        el('div', { class: 'row to-row small muted' }, [
          el('span', { class: 'to-names', text: roomBox ? t('What you send is not only for {name}', { name }) : t('What you send goes only to {name}', { name }) }),
          el('span', { class: 'spacer' }),
          button(roomBox ? t('Switch to only {name}', { name }) : t('Switch to everyone'), () => writeTo(!roomBox), 'ghost small to-aside'),
        ]),
      )
    }
    if (one && menuOpen) rows.push(personMenu(one))
    if (warn.length)
      rows.push(
        el(
          'div',
          { class: 'to-warn small' },
          [...new Set(warn)].map((text) => el('div', { text })),
        ),
      )
    bar.replaceChildren(...rows)
  }
  const personMenu = (key: string): HTMLElement => {
    const done = () => {
      menuOpen = false
      void refresh(key)
    }
    const name = nameOf(key)
    return el('div', { class: 'direct-menu row' }, [
      isBlocked(key)
        ? button([icon(Ban), t('Unblock')], () => void block({ key, name }, false).then(done), 'ghost small')
        : twice(
            t('Block'),
            () => t('Press again to block'),
            () => {
              direct.hangUp(key)
              void block({ key, name }, true).then(done)
            },
            icon(Ban),
          ),
      twice(
        t('Delete this conversation here'),
        () => t('Press again: {name} keeps their copy', { name }),
        () => {
          for (const c of cards.values()) if (c.of.has(key)) drop(c.of.get(key)!.id)
          void notes(key)
            .then((all) => all.forEach((n) => n.state !== 'got' && letters.drop(n)))
            .then(() => forget(key))
            .then(done)
        },
        icon(Trash),
      ),
    ])
  }

  // ---------- sending ----------
  const drop = (id: string) => {
    const f = opened.get(id)
    if (f && ![...opened].some(([other, x]) => other !== id && x.url === f.url)) URL.revokeObjectURL(f.url)
    opened.delete(id)
  }
  /** Who else got it, for one of those who did: by key only where they are in the same room. */
  const othersFor = (p: Person, n: Pick<Note, 'with'>): Others => {
    const all = (n.with ?? []).map((w) => w.key)
    const near = all.filter((key) => theirs(key).some((x) => x.via === p.via))
    return { ...(near.length ? { to: near } : {}), ...(all.length > near.length ? { more: all.length - near.length } : {}) }
  }
  async function sendNote(key: string, n: Note): Promise<void> {
    const lines = able(key)
    if (!lines.length || isBlocked(key)) return
    // Their tabs share the conversation, and one that sleeps would keep it from the others.
    const went = await Promise.all(lines.map((p) => host.send(p, { t: 'dm', id: n.id, ts: n.ts, text: n.text, ...othersFor(p, n) })))
    if (went.some(Boolean)) await edit(key, (x) => (x.id === n.id && x.state === 'waits' ? { ...x, state: 'sent' } : x))
    await sync(key)
  }
  async function sendFile(key: string, f: File, n: Pick<Note, 'with' | 'of'>, url: string): Promise<void> {
    const id = crypto.randomUUID()
    opened.set(id, { url, type: f.type })
    sentTo.set(id, key)
    await add(headOf(key), { id, mine: true, ts: Date.now(), text: f.name, size: f.size, state: 'sent', ...n }, false)
    await sync(key)
    for (const until = Date.now() + FRESH_MS; !able(key).length && fresh(key) && Date.now() < until;) await new Promise((r) => setTimeout(r, 100))
    const line = able(key)[0]
    // Their page takes it at once from somebody it knows, and asks them otherwise.
    if (line && (await host.sendFile(line, f, id, othersFor(line, n)).catch(() => false))) return
    await edit(key, (x) => (x.id === id ? { ...x, state: 'lost' } : x))
    await sync(key)
  }
  function send(text: string, files: File[]): boolean {
    const all = once.length ? once : boxFor()
    const stopped = all.filter(({ key }) => isBlocked(key))
    if (stopped.length) return (toast(t('You blocked {name}, so nothing goes to them', { name: namesOf(keysOf(stopped)) })), false)
    const off = files.length ? all.filter(({ key }) => !able(key).length && !fresh(key)) : []
    if (off.length) return (toast(t('Files go only while {name} is here', { name: namesOf(keysOf(off)) })), false)
    wrote = []
    // Whom the box is chosen for changes at a press; the box of a call is the room's again without one.
    last = to.length && !once.length ? null : { key: all[0].key, all: keysOf(all), at: Date.now() }
    const rest = (key: string) => (all.length > 1 ? { with: all.filter((w) => w.key !== key).map(({ key, name }) => ({ key, name })) } : {})
    if (text || files.length) noteUse('direct/message')
    void (async () => {
      if (text) {
        const [id, ts] = [crypto.randomUUID(), Date.now()]
        const sent = all.map(({ key }): [string, Note] => [key, { id, mine: true, ts, text, state: able(key).length ? 'sent' : 'waits', ...rest(key) }])
        for (const [key, n] of sent) await add(headOf(key), n, false)
        await Promise.all(sent.map(([key]) => sync(key)))
        for (const [key, n] of sent) void sendNote(key, n)
      }
      for (const f of files) {
        const url = URL.createObjectURL(f)
        const of = all.length > 1 ? { of: crypto.randomUUID() } : {}
        for (const { key } of all) await sendFile(key, f, { ...rest(key), ...of }, url)
      }
      await refresh()
      for (const { key } of all) await letters.give(key)
      letters.wrote()
    })()
    return true
  }
  async function take(o: FileOffer): Promise<boolean | null> {
    const ok = await o.accept().catch(() => null)
    if (ok) moved.set(o.id, 0)
    else
      toast(
        ok === null ? t('{name} left before the file could be sent', { name: nameOf(o.pubKeyHex) }) : t('Too much is arriving at once. Accept this one when the others finish.'),
      )
    for (const c of cards.values()) if (c.of.get(o.pubKeyHex)?.id === o.id) draw(c)
    return ok
  }

  // ---------- what comes ----------
  /** The others as this device knows them. A key it never met is one more person. */
  const othersOf = (m: Others): Pick<Note, 'with' | 'more'> => {
    const met = (m.to ?? []).filter((k) => theirs(k).length || list.some((h) => h.key === k))
    const more = (m.more ?? 0) + (m.to ?? []).length - met.length
    return { ...(met.length ? { with: met.map((k) => ({ key: k, name: nameOf(k) })) } : {}), ...(more ? { more } : {}) }
  }
  function came(key: string, n: Note, says: string): Promise<void> {
    return add(headOf(key), n, !host.reading()).then((fresh) => {
      if (fresh) {
        last = { key, all: [key, ...(n.with ?? []).map((w) => w.key)], at: Date.now() }
        host.arrived(host.screenShared() ? t('Something private came') : says)
      }
      return refresh(key)
    })
  }

  const calling = mountCalling(
    host,
    who,
    (key, n) => {
      const fresh = add(headOf(key), n, n.call === 'missed' && !host.reading())
      void fresh.then((yes) => {
        if (yes && n.call === 'missed') host.arrived(t('Missed call from {name}', { name: nameSeen(key) }))
        return refresh(key)
      })
    },
    callIs,
  )
  const { calls } = calling

  const letters = await mountLetters(host, who, {
    keys: () => list.map((h) => h.key),
    came: (key, m) =>
      came(
        key,
        { id: m.id, mine: false, ts: m.ts >= FIRST_TS && m.ts <= Date.now() ? m.ts : Date.now(), text: m.text, ...(m.more ? { more: m.more } : {}) },
        t('Private message from {name}', { name: nameOf(key) }),
      ),
    delivered,
    drawn: sync,
  })

  function signal(from: Line, m: DirectSignal): void {
    const { key } = from
    if (isBlocked(key)) return
    if (m.t === 'call') return m.op === 'with' ? calling.named(from, m) : calls.heard(from, m.id, m.op)
    if (m.t === 'dok') return void delivered(key, m.id)
    if (m.t === 'box') return void letters.got(key, m.k).then(drawBar)
    void letters
      .gone(key, m.id)
      .then((gone) => (gone ? undefined : came(key, { id: m.id, mine: false, ts: m.ts, text: m.text, ...othersOf(m) }, t('Private message from {name}', { name: nameOf(key) }))))
      .then(() => host.send(from, { t: 'dok', id: m.id }))
  }

  // One round for each connection: what waited for them, and what their page never confirmed.
  const met = new Set<string>()
  async function catchUp(): Promise<void> {
    const here = host.people().filter((p) => p.can)
    const lines = new Set(here.map((p) => `${p.via} ${p.peerId}`))
    for (const x of met) if (!lines.has(x)) met.delete(x)
    const fresh = new Set(here.filter((p) => !met.has(`${p.via} ${p.peerId}`)).map((p) => p.key))
    for (const x of lines) met.add(x)
    for (const key of fresh) {
      if (!list.some((h) => h.key === key) || isBlocked(key)) continue
      for (const n of await notes(key)) if (n.mine && !n.call && n.size === undefined && n.state !== 'got') await sendNote(key, n)
      await letters.give(key)
    }
  }

  onOtherTab((key) => void Promise.all([refresh(key), key ? null : letters.reread()]).then(drawBar))
  for (const kind of ['focus', 'visibilitychange'] as const) (kind === 'focus' ? window : document).addEventListener(kind, () => void seen())

  let shared = host.screenShared()
  const direct: Direct = {
    bar,
    call: calling.box,
    to: () => to,
    boxFor,
    boxOfCall: () => !!inCall && keysOf(boxFor()).join() === inCall,
    aiTakes(on) {
      if (!inCall || (on ? roomBox : !byAi)) return
      writeTo(on)
      byAi = on
    },
    pick,
    only: () => boxFor().length + once.length > 0,
    typed,
    unsure,
    send,
    roomSpoke: () => void (last = null),
    redraw() {
      drawBar()
      if (shared === host.screenShared()) return
      shared = host.screenShared()
      for (const c of cards.values()) c.open = false
      for (const f of folds.values()) if (shared) f.card.open = false
      redrawCards()
      void seen()
      if (calls.now) calling.draw()
    },
    signal,
    file(key, f) {
      if (isBlocked(key)) return URL.revokeObjectURL(f.url)
      const o = offers.get(f.id)
      offers.delete(f.id)
      opened.set(f.id, { url: f.url, type: f.ftype })
      moved.delete(f.id)
      const rest = asked.get(f.id) ?? othersOf(o ?? {})
      asked.delete(f.id)
      void came(key, { id: f.id, mine: false, ts: Date.now(), text: f.name, size: f.size, ...rest }, t('Private file from {name}', { name: nameOf(key) })).then(() => {
        for (const c of cards.values()) if (c.of.get(key)?.id === f.id) draw(c) // it was there as an offer
        for (const p of able(key)) void host.send(p, { t: 'dok', id: f.id })
      })
    },
    offer(key, o) {
      if (isBlocked(key)) return // a no would tell them; it runs out by itself
      if (offers.size >= MAX_OFFERS) return o.decline()
      const ask = () => {
        offers.set(o.id, o)
        void came(key, { id: o.id, mine: false, ts: Date.now(), text: o.name, size: o.size, ...othersOf(o) }, t('{name} wants to send you a private file', { name: nameOf(key) }))
      }
      if (!known(key)) return ask()
      asked.set(o.id, othersOf(o))
      if (asked.size > MAX_ASKED) asked.delete(asked.keys().next().value!)
      void take(o).then((ok) => {
        if (ok) return
        asked.delete(o.id)
        if (ok === false) ask() // too much arrives at once: it waits for a press
      })
    },
    offerEnd(id) {
      if (!offers.delete(id)) return
      for (const c of cards.values()) if ([...c.of.values()].some((n) => n.id === id)) draw(c)
    },
    fileOver(id, refused) {
      moved.delete(id)
      asked.delete(id)
      const key = sentTo.get(id)
      if (key) return void edit(key, (n) => (n.id === id && n.mine && n.state === 'sent' ? { ...n, state: refused ? 'no' : 'lost' } : n)).then(() => sync(key))
      for (const c of cards.values()) if ([...c.of.values()].some((n) => n.id === id)) draw(c)
    },
    fileMoved(id, done, total) {
      if (!opened.has(id) && !moved.has(id)) return
      const pct = Math.floor((100 * done) / total)
      if (moved.get(id) === pct) return
      moved.set(id, pct)
      for (const c of cards.values())
        if ([...c.of.values()].some((n) => n.id === id)) {
          const at = c.node.querySelector('.direct-pct')
          if (at) at.textContent = `${pct}%`
        }
    },
    said: (_key, text) => toast(host.screenShared() ? t('A private file did not arrive') : text, 6000),
    stream: calling.stream,
    peopleChanged() {
      drawBar()
      if (calls.now) calling.draw()
      letters.changed()
      void catchUp()
    },
    gone: (line) => calls.gone(line),
    // A connection that hangs must not keep this device in the room.
    leaving: (via) => Promise.race([calls.leave(via), new Promise((r) => setTimeout(r, 1000))]),
    hangUp: (key) => void (calls.now?.key === key && calls.hangUp()),
    heads: () => list,
    unread: (key) => list.find((h) => h.key === key)?.unread ?? 0,
    inCall: () => calls.now?.at === 'live' || calls.now?.at === 'joining',
    muted: () => (calls.now?.at === 'live' ? calls.now.mic.off : null),
    mute: calling.mute,
    shows: calling.shows,
    show: (kind) => void calling.toggle(kind),
    changeScreen: () => void calling.change(),
  }
  drawBar()
  direct.peopleChanged()
  if (to.length === 1) void unfold(to[0].key)
  return direct
}
