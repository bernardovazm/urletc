// Private messages, files and calls (ARCHITECTURE 5.10), on the page's one message box and in its one
// feed. The box is for everybody or for chosen people, and says so over it whenever it is not for
// everybody; only a press makes it for more people than it was. What is private is in the feed on
// cards marked `data-private`, which nothing that keeps, shares or reads a room takes along.

import { Ban, Check, Ellipsis, Lock, Mic, Phone, Reply, Trash, X } from 'lucide'
import { locale, t, tp } from '../../core/i18n'
import { noteUse } from '../../core/report'
import type { DirectSignal, FileOffer, ReceivedFile } from '../../p2p/session'
import { icon } from '../icons'
import { linked } from '../links'
import { button, el, setLabel, toast, waitingText } from '../ui'
import type { Line } from './call'
import { lasted, mountCalling } from './calling'
import { keepTo, TWIN, type DirectHost, type Others, type People, type Person, type Who } from './host'
import { add, block, blockedPeople, edit, forget, heads, notes, onOtherTab, setRead, type Blocked, type Head, type Note } from './threads'

export interface Direct {
  /** What stands over the message box while it is not for everybody. */
  bar: HTMLElement
  /** Whom the box is for, none for everybody. */
  to(): readonly Who[]
  pick(keys: readonly string[]): void
  openPicker(at: HTMLElement): void
  /** What the box holds changed. */
  typed(holds: boolean): void
  /** Asks first where the box holds what was meant for fewer people than would get it now. */
  unsure(): boolean
  /** False when it stays in the box. */
  send(text: string, files: File[]): boolean
  /** The room said something, so what was said in private is not the last word any more. */
  roomSpoke(): void
  /** What the bar shows of the microphone, or who sees this screen, changed. */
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
const ANSWER_MS = 10 * 60_000 // for this long what is typed next may be the answer to it
const MAX_OFFERS = 10
const MAX_ASKED = 100
const ARM_MS = 3_000
const HIDDEN = '•••' // i18n-ignore

export async function mountPrivate(host: DirectHost, before: Who[]): Promise<Direct> {
  let list: Head[] = await heads().catch(() => [])
  let blocks: Blocked[] = await blockedPeople().catch(() => [])
  let to: Who[] = before
  const theirs = (key: string) => host.people().filter((p) => p.key === key)
  const nameOf = (key: string): string =>
    theirs(key)[0]?.name || list.find((h) => h.key === key)?.name || to.find((w) => w.key === key)?.name || blocks.find((b) => b.key === key)?.name || t('peer')
  const who: People = {
    able: (key) => theirs(key).filter((p) => p.can),
    isBlocked: (key) => blocks.some((b) => b.key === key),
    known: (key) => theirs(key).some((p) => p.own || p.verified) || !!list.find((h) => h.key === key)?.wrote,
    nameOf,
    nameSeen: (key) => (host.screenShared() ? HIDDEN : nameOf(key)),
    deviceOf: (key) => theirs(key)[0]?.deviceId || list.find((h) => h.key === key)?.deviceId || to.find((w) => w.key === key)?.deviceId || '',
    twin(key) {
      const name = nameOf(key).trim().toLowerCase()
      return !theirs(key).some((p) => p.verified || p.own) && [...list, ...host.people()].some((p) => p.key !== key && p.name.trim().toLowerCase() === name)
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
    const waits = at('waits')
    say(waits, t('Waiting'))
    if (waits.length)
      out.push(
        button(
          icon(X),
          () => waits.forEach(([key, n]) => void edit(key, (x) => (x.id === n.id && x.state === 'waits' ? null : x)).then(() => refresh(key))),
          'icon sm',
          t('Do not send it'),
        ),
      )
    return out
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
      ...(timed ? [at] : []),
    ])
    const out: (Node | string)[] = [line]
    if (!n.mine && who.twin(key)) out.push(el('div', { class: 'small direct-twin', text: TWIN() }))
    if (n.size === undefined) out.push(el('div', { class: 'bubble' }, linked(n.text)))
    else {
      const f = opened.get(n.id)
      if (f?.type.startsWith('image/')) {
        const img = el('img', { class: 'preview', src: f.url, alt: n.text })
        img.addEventListener('load', () => host.keepEnd(() => img.classList.remove('hidden')))
        img.classList.add('hidden')
        out.push(img)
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
              ? [button(t('Accept'), () => void take(o), 'primary small'), button(t('Decline'), () => o.decline(), 'ghost small')]
              : pcts.length
                ? []
                : [el('span', { class: 'muted small', text: t('Not on this page') })]),
        ]),
      )
    }
    const state = n.mine ? stateOf(of) : []
    if (!n.mine && !timed) {
      const all = [key, ...(n.with ?? []).map((w) => w.key).filter((k) => theirs(k).length)]
      if (keysOf(to).join() !== all.join())
        state.push(button([icon(Reply, 'xs'), t('Answer in private')], () => pick(all), 'ghost small', t('Write only to {names}', { names: namesOf(all) })))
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
        void edit(key, (y) => (y.id === x.id && y.mine === x.mine ? null : y)).then(() => sync(key))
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
    for (const n of all) {
      const id = idOf(key, n)
      let c = cards.get(id)
      if (!c && ((n.at ?? 0) < began || away.has(id))) continue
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
      }
    }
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

  // ---------- whom the box is for ----------
  const bar = el('div', { class: 'to-bar hidden' })
  let menuOpen = false
  let asking: { says: string; keys: string[] } | null = null
  let sure = false
  let wrote: string[][] = [] // whom the box was for while what it holds was put there
  let last: { key: string; all: string[]; at: number } | null = null // the last word here was private

  function pick(keys: readonly string[]): void {
    const own = [...new Set(keys)]
    to = own.map((key) => ({ key, name: nameOf(key), deviceId: deviceOf(key) }))
    keepTo(to)
    menuOpen = false
    asking = null
    drawBar()
    for (const c of cards.values()) if ([...c.of.values()].some((n) => !n.mine)) draw(c) // whether it has an answer button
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
    const now = keysOf(to)
    if (!wrote.some((x) => x.join() === now.join())) wrote.push(now)
  }
  function unsure(): boolean {
    if (sure) return (sure = false)
    const now = keysOf(to)
    const covers = (x: string[]) => !x.length || (now.length > 0 && now.every((k) => x.includes(k)))
    const narrow = wrote.find((x) => !covers(x))
    if (narrow) asking = { says: t('This was written for {names} alone.', { names: namesOf(narrow, nameSeen) }), keys: narrow }
    else if (!now.length && last && Date.now() - last.at < ANSWER_MS && !isBlocked(last.key))
      asking = { says: t('The last message was private, from {name}.', { name: nameSeen(last.key) }), keys: last.all }
    else return false
    drawBar()
    bar.querySelector<HTMLElement>('.to-less')?.focus()
    return true
  }
  const resend = () => {
    asking = null
    wrote = []
    last = null
    sure = true
    drawBar()
    host.focusBox()
    host.resend()
    sure = false
  }

  /** A button that does it at the second press, as the ones that delete do elsewhere. */
  const twice = (label: string, ask: string, then: () => void, node: Node) => {
    let armed = 0
    const b = button(
      [node, label],
      () => {
        if (armed) {
          clearTimeout(armed)
          armed = 0
          return then()
        }
        setLabel(b, [node, ask])
        b.classList.add('armed')
        armed = window.setTimeout(() => {
          armed = 0
          setLabel(b, [node, label])
          b.classList.remove('armed')
        }, ARM_MS)
      },
      'ghost small',
    )
    return b
  }
  const everyone = () => {
    pick([])
    host.focusBox()
  }
  /** Of those the box is for, who can hear this device: not somebody who is only nearby. */
  const hearers = () => to.filter(({ key }) => !theirs(key).length || theirs(key).some((p) => p.calls))
  let drawn = ''
  function drawBar(): void {
    const by = host.heardBy()
    const one = to.length === 1 ? to[0].key : ''
    const here = one ? theirs(one) : []
    const warn: string[] = []
    for (const { key } of to) {
      const name = nameOf(key)
      if (who.twin(key)) warn.push(TWIN())
      if (isBlocked(key)) warn.push(t('You blocked {name}: nothing they send gets here.', { name }))
      else if (!theirs(key).length) warn.push(t('{name} is in no room with you now. What you write waits here and goes when you meet again.', { name }))
      else if (!able(key).length) warn.push(t('The page {name} has open is from before private messages. They have to reload it.', { name }))
    }
    if (to.length && host.screenShared()) warn.push(t('You are sharing your screen, so the room may see whom this is for.'))
    const canCall = !!one && !calling.calls.now && !isBlocked(one) && able(one).some((p) => p.calls)
    const canVoice = to.length > 0 && host.micOpen() && keysOf(by).join() !== keysOf(hearers()).join() && to.some(({ key }) => theirs(key).some((p) => p.calls))
    // Drawn anew only when it says something else, so that no press or focus is lost to a roster event.
    const state = JSON.stringify([
      to.map(({ key }) => [key, nameOf(key)]),
      by.map(({ key }) => [key, nameOf(key)]),
      warn,
      canCall,
      canVoice,
      menuOpen,
      asking,
      here.some((p) => p.verified),
    ])
    if (state === drawn) return
    drawn = state
    bar.classList.toggle('hidden', !to.length && !by.length && !asking)
    bar.classList.toggle('only', to.length > 0)
    const rows: HTMLElement[] = []
    if (asking) {
      const { says, keys } = asking
      const row = el('div', { class: 'row to-ask', role: 'alert' }, [
        el('span', { text: says }),
        button(
          t('Send only to {names}', { names: namesOf(keys, nameSeen) }),
          () => {
            pick(keys)
            resend()
          },
          'primary small to-less',
        ),
        button(to.length ? t('Send to {names}', { names: namesOf(keysOf(to)) }) : t('Send to everyone'), resend, 'ghost small to-more'),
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
      const chips = to.map(({ key }) => {
        const name = el('strong', {
          text: nameOf(key),
          title: here.some((p) => p.verified) ? t('verified, device {id}', { id: deviceOf(key).slice(0, 6) }) : t('device {id}', { id: deviceOf(key).slice(0, 6) }),
        })
        return el('span', { class: 'to-chip' }, [
          name,
          ...(to.length > 1 ? [button(icon(X), () => pick(keysOf(to).filter((k) => k !== key)), 'icon sm', t('Leave out {name}', { name: nameOf(key) }))] : []),
        ])
      })
      rows.push(
        el('div', { class: 'row to-row' }, [
          icon(Lock),
          el('span', { class: 'to-names', role: 'group', 'aria-label': t('Only to') }, chips),
          el('span', { class: 'spacer' }),
          ...(canVoice
            ? [
                button(
                  [icon(Mic), t('My voice too')],
                  () => host.hearMe(hearers()),
                  'ghost small to-voice',
                  t('Let only {names} hear you in the room', { names: namesOf(keysOf(hearers())) }),
                ),
              ]
            : []),
          ...(canCall
            ? [button([icon(Phone), t('Call')], () => void calling.start(one), 'ghost small to-call', t('Call {name}: they answer or decline', { name: nameOf(one) }))]
            : []),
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
          button(icon(X), everyone, 'icon sm to-all', t('Write to everyone again')),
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
    if (by.length)
      rows.push(
        el('div', { class: 'row to-row to-heard' }, [
          icon(Mic),
          el('span', { text: t('Your voice goes only to {names}', { names: namesOf(keysOf(by)) }) }),
          el('span', { class: 'spacer' }),
          button(t('Let everyone hear you'), () => host.hearMe([]), 'ghost small'),
        ]),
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
            t('Press again to block'),
            () => {
              direct.hangUp(key)
              void block({ key, name }, true).then(done)
            },
            icon(Ban),
          ),
      twice(
        t('Delete this conversation here'),
        t('Press again: {name} keeps their copy', { name }),
        () => {
          for (const c of cards.values()) if (c.of.has(key)) drop(c.of.get(key)!.id)
          void forget(key).then(() => {
            pick([])
            done()
          })
        },
        icon(Trash),
      ),
    ])
  }

  let closePicker = () => {}
  function openPicker(at: HTMLElement): void {
    if (at.getAttribute('aria-expanded') === 'true') return closePicker()
    const menu = el('div', { class: 'menu to-menu', role: 'menu', 'aria-label': t('Who gets what you write') })
    const people = new Map<string, Person | null>()
    for (const p of host.people()) if (!isBlocked(p.key) && (!people.has(p.key) || (p.can && !people.get(p.key)?.can))) people.set(p.key, p)
    for (const { key } of to) if (!people.has(key)) people.set(key, null)
    const listed = [...people].sort((a, b) => nameOf(a[0]).localeCompare(nameOf(b[0]), locale()))
    const row = (on: boolean, name: string, more: string, press: () => void) =>
      el('button', { class: `ghost to-pick${on ? ' on' : ''}`, role: 'menuitemcheckbox', 'aria-checked': String(on), onClick: press }, [
        icon(Check),
        el('span', { class: 'name', text: name }),
        ...(more ? [el('span', { class: 'muted small', text: more })] : []),
      ])
    const paint = () => {
      const at = [...menu.children].indexOf(document.activeElement as Element)
      const has = keysOf(to)
      menu.replaceChildren(
        row(!to.length, t('Everyone here'), '', () => {
          closePicker()
          everyone()
        }),
        ...listed.map(([key, p]) => {
          const about = !p
            ? t('not here now')
            : !p.can
              ? t('has to reload the page')
              : p.own
                ? t('your device')
                : p.calls
                  ? t('device {id}', { id: p.deviceId.slice(0, 6) })
                  : t('nearby')
          const b = row(has.includes(key), nameOf(key), about, () => {
            pick(has.includes(key) ? has.filter((k) => k !== key) : [...has, key])
            paint()
          })
          if (p && !p.can && !has.includes(key)) (b as HTMLButtonElement).disabled = true
          return b
        }),
      )
      ;(menu.children[at] as HTMLElement | undefined)?.focus()
    }
    const outside = (e: Event) => {
      if (!menu.contains(e.target as Node) && !at.contains(e.target as Node)) closePicker()
    }
    closePicker = () => {
      closePicker = () => {}
      menu.remove()
      at.setAttribute('aria-expanded', 'false')
      document.removeEventListener('pointerdown', outside, true)
    }
    menu.addEventListener('keydown', (e) => {
      const all = [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key]
      if (step) all[(all.indexOf(document.activeElement as HTMLButtonElement) + step + all.length) % all.length]?.focus()
      else if (e.key === 'Escape' || e.key === 'Tab') {
        closePicker()
        host.focusBox()
      } else return
      e.preventDefault()
      e.stopPropagation()
    })
    paint()
    document.body.append(menu)
    host.place(menu, at)
    at.setAttribute('aria-expanded', 'true')
    document.addEventListener('pointerdown', outside, true)
    menu.querySelector<HTMLElement>('.on')?.focus()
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
    const line = able(key)[0]
    const id = crypto.randomUUID()
    opened.set(id, { url, type: f.type })
    sentTo.set(id, key)
    await add(headOf(key), { id, mine: true, ts: Date.now(), text: f.name, size: f.size, state: 'sent', ...n }, false)
    await sync(key)
    // Their page takes it at once from somebody it knows, and asks them otherwise.
    if (line && (await host.sendFile(line, f, id, othersFor(line, n)).catch(() => false))) return
    await edit(key, (x) => (x.id === id ? { ...x, state: 'lost' } : x))
    await sync(key)
  }
  function send(text: string, files: File[]): boolean {
    const all = to
    const stopped = all.filter(({ key }) => isBlocked(key))
    if (stopped.length) return (toast(t('You blocked {name}, so nothing goes to them', { name: namesOf(keysOf(stopped)) })), false)
    const off = files.length ? all.filter(({ key }) => !able(key).length) : []
    if (off.length) return (toast(t('Files go only while {name} is here', { name: namesOf(keysOf(off)) })), false)
    wrote = []
    last = null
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
    (key) => {
      pick([key])
      host.focusBox()
    },
  )
  const { calls } = calling

  function signal(from: Line, m: DirectSignal): void {
    const { key } = from
    if (isBlocked(key)) return
    if (m.t === 'call') return m.op === 'with' ? calling.named(from, m) : calls.heard(from, m.id, m.op)
    if (m.t === 'dok') {
      moved.delete(m.id)
      return void edit(key, (n) => (n.id === m.id && n.mine && n.state !== 'got' ? { ...n, state: 'got' } : n)).then(() => sync(key))
    }
    void came(key, { id: m.id, mine: false, ts: m.ts, text: m.text, ...othersOf(m) }, t('Private message from {name}', { name: nameOf(key) })).then(
      () => void host.send(from, { t: 'dok', id: m.id }),
    )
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
    }
  }

  onOtherTab((key) => void refresh(key))
  for (const kind of ['focus', 'visibilitychange'] as const) (kind === 'focus' ? window : document).addEventListener(kind, () => void seen())

  let shared = host.screenShared()
  const direct: Direct = {
    bar,
    to: () => to,
    pick,
    openPicker,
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
  }
  drawBar()
  direct.peopleChanged()
  if (to.length === 1) void unfold(to[0].key)
  return direct
}
