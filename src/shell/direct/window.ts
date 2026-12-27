// Private messages and calls with one person (ARCHITECTURE 5.10): the window at the corner, its own
// message box, the card of a call that rings and the bar of one that is on. It takes nothing from the
// room's box and puts nothing in the room's feed or on its stage, so neither can hold what is private.

import { Ban, Ellipsis, Mic, MicOff, Monitor, MonitorOff, Paperclip, Phone, PhoneOff, SendHorizontal, Trash, Video, VideoOff, X } from 'lucide'
import { locale, t } from '../../core/i18n'
import { noteUse } from '../../core/report'
import { holdUpdateWhile } from '../../core/update-hold'
import type { PrivateKind } from '../../core/call-ops'
import type { DirectSignal, FileOffer, ReceivedFile } from '../../p2p/session'
import { icon } from '../icons'
import { linked } from '../links'
import { openMic, type MicLine } from '../mic'
import { button, copyText, el, setLabel, toast, waitingText } from '../ui'
import { Calls, type Line } from './call'
import { callElsewhere, claimCall, hush, onHush, tellTabs } from './lock'
import { ring } from './ring'
import { add, block, blockedPeople, edit, forget, heads, notes, onOtherTab, setRead, type Blocked, type Head, type Note } from './threads'

/** A tab of somebody who is in a room with this device. */
export interface Person extends Line {
  name: string
  deviceId: string
  verified: boolean
  /** One of the devices paired with this one. */
  own: boolean
  /** Their page has private messages too. */
  can: boolean
}
export interface PrivateMeta {
  kind: PrivateKind
  label: string
  call: string
}
export interface DirectHost {
  people(): Person[]
  send(to: Line, m: DirectSignal): Promise<boolean>
  sendFile(to: Line, file: File, id: string): Promise<boolean>
  publish(to: Line, stream: MediaStream, meta: PrivateMeta): void
  unpublish(to: Line, stream: MediaStream): void
  /** Another microphone in a stream that is out, with nothing negotiated anew. */
  swap(to: Line, stream: MediaStream, old: MediaStreamTrack | undefined, track: MediaStreamTrack): void
  /** The call began, ended, or was muted: the room hears neither side of it meanwhile. */
  callChanged(): void
  /** Video of this person stays covered until asked for, as on the stage. */
  covered(from: Line): boolean
  uncover(from: Line): void
  /** The room sees the screen of this device, whichever tab of it shares it. */
  screenShared(): boolean
  /** Null where the browser captures no screen. */
  captureScreen: (() => Promise<MediaStream>) | null
  /** The marks in the people panel changed. */
  changed(): void
  attention(): void
  /** Copies what the clipboard card of the room's feed is not to show. */
  copy(text: string): Promise<void>
}
export interface Direct {
  open(key: string): void
  signal(from: Line, m: DirectSignal): void
  file(key: string, f: ReceivedFile): void
  offer(key: string, o: FileOffer): void
  offerEnd(id: string): void
  /** A file of either side that will not arrive. */
  fileOver(id: string, refused: boolean): void
  fileMoved(id: string, done: number, total: number): void
  /** A line about a private file, which the room's feed must not show. */
  said(key: string, text: string): void
  /** Takes a stream that is a call's. One that was not named as such is the room's: false. */
  stream(from: Line, stream: MediaStream, labelled: boolean): boolean
  peopleChanged(): void
  gone(line: { peerId: string; via: string }): void
  /** Ends a call over a room about to be left, once they were told. */
  leaving(via: string): Promise<unknown>
  /** Ends a call with somebody removed from the room. */
  hangUp(key: string): void
  /** The window is open, beside the room's message box. */
  showing(): boolean
  heads(): readonly Head[]
  unread(key: string): number
  blocked(key: string): boolean
  inCall(): boolean
  /** The own microphone in the call. Null without one. */
  muted(): boolean | null
  mute(off: boolean): void
}

const HOLD_MS = 700 // a press meant for what was under the card a moment ago is not taken for Answer
const UNSURE_MS = 10_000 // a message their page did not confirm by then is said to be so
const EARLY_MS = 6_000 // a picture or voice that comes ahead of its name or the answer waits this long
const MAX_EARLY = 4
const MAX_OFFERS = 10
const ARM_MS = 3_000
const TOAST_MS = 6_000
const MAX_NAMED = 20
const HIDDEN = '•••' // i18n-ignore

interface Mine {
  line: MicLine
  /** The stream that goes out: the first one, with the track of whichever microphone is open now. */
  out: MediaStream
  off: boolean
  more: Map<'cam' | 'screen', MediaStream>
}

export async function mountDirect(host: DirectHost): Promise<Direct> {
  let list: Head[] = await heads().catch(() => [])
  let blocks: Blocked[] = await blockedPeople().catch(() => [])
  let shown = '' // whose conversation the window shows
  const isBlocked = (key: string) => blocks.some((b) => b.key === key)
  const theirs = (key: string) => host.people().filter((p) => p.key === key)
  const able = (key: string) => theirs(key).filter((p) => p.can)
  const nameOf = (key: string) => theirs(key)[0]?.name || list.find((h) => h.key === key)?.name || blocks.find((b) => b.key === key)?.name || t('peer')
  const deviceOf = (key: string) => theirs(key)[0]?.deviceId || list.find((h) => h.key === key)?.deviceId || ''
  const known = (key: string) => theirs(key).some((p) => p.own || p.verified) || !!list.find((h) => h.key === key)?.wrote
  /** Somebody else goes by that name here, now or before. */
  const twin = (key: string) => {
    const name = nameOf(key).trim().toLowerCase()
    return !theirs(key).some((p) => p.verified || p.own) && [...list, ...host.people()].some((p) => p.key !== key && p.name.trim().toLowerCase() === name)
  }
  const TWIN = t('Another device goes by this name too, so make sure this is the one you mean.')
  const whoIs = (key: string) => ({ key, name: nameOf(key), deviceId: deviceOf(key), known: theirs(key).some((p) => p.own || p.verified) })
  /** Their name, for what shows without anybody having opened the conversation. */
  const nameSeen = (key: string) => (host.screenShared() ? HIDDEN : nameOf(key))

  // ---------- the window ----------
  const callBox = el('div', { class: 'direct-call hidden' })
  const talk = el('section', { class: 'direct-talk hidden' })
  const root = el('div', { class: 'direct' }, [callBox, talk])
  // Above everything, dialogs and a picture in full screen too, and away from where people type.
  const ringBox = el('div', { class: 'direct-ring', role: 'alertdialog', popover: 'manual' })
  document.body.append(root, ringBox)
  const showRing = (on: boolean) => {
    ringBox.classList.toggle('on', on) // for a browser without popovers
    if (typeof ringBox.showPopover !== 'function' || on === ringBox.matches(':popover-open')) return
    if (on) ringBox.showPopover()
    else ringBox.hidePopover()
  }
  // The page takes pictures and files dropped or pasted anywhere for the room's message box.
  for (const kind of ['paste', 'drop', 'dragover'] as const) root.addEventListener(kind, (e) => e.stopPropagation())
  root.addEventListener('copy', (e) => {
    const text = e.target instanceof HTMLTextAreaElement ? e.target.value.slice(e.target.selectionStart, e.target.selectionEnd) : String(getSelection() ?? '')
    if (!text) return
    e.preventDefault()
    void host.copy(text)
  })

  // ---------- the conversation ----------
  const title = el('strong')
  const sub = el('span', { class: 'muted small' })
  const callBtn = button(icon(Phone), () => void call(), 'icon', t('Call'))
  const menu = el('div', { class: 'direct-menu row hidden' })
  const menuBtn = button(icon(Ellipsis), () => showMenu(menu.classList.contains('hidden')), 'icon', t('More'))
  const about = el('div', { class: 'direct-about small muted' })
  const feed = el('div', { class: 'direct-feed', role: 'log', 'aria-live': 'polite', tabindex: '0' })
  const tray = el('div', { class: 'direct-tray row hidden' })
  const box = el('textarea', { rows: '2', maxlength: '4000' }) as HTMLTextAreaElement
  const pick = el('input', { type: 'file', multiple: '', class: 'hidden' }) as HTMLInputElement
  const attachBtn = button(icon(Paperclip), () => pick.click(), 'icon', t('Attach a file'))
  const sendBtn = button(icon(SendHorizontal), () => void send(), 'primary icon', t('Send'))
  talk.append(
    el('div', { class: 'row direct-head' }, [el('div', { class: 'who' }, [title, sub]), callBtn, menuBtn, button(icon(X), () => close(), 'icon', t('Close'))]),
    menu,
    about,
    feed,
    tray,
    el('div', { class: 'row direct-box' }, [attachBtn, box, sendBtn, pick]),
  )

  const drafts = new Map<string, { text: string; files: File[] }>()
  let files: File[] = []
  const opened = new Map<string, { url: string; type: string }>() // files this tab holds, by note
  const moved = new Map<string, number>() // how far one is, in percent
  const sentTo = new Map<string, string>() // whose conversation a file sent from this tab is in
  const passing = new Map<string, string>() // the last line about a file of theirs that failed

  const when = (ts: number) => {
    const d = new Date(ts)
    const today = d.toDateString() === new Date().toDateString()
    return d.toLocaleString(locale(), { ...(today ? {} : { day: 'numeric', month: 'short' }), hour: '2-digit', minute: '2-digit' })
  }
  const lasted = (secs: number) => `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`
  const callText = (name: string, n: Pick<Note, 'call' | 'secs'>): string => {
    switch (n.call) {
      case 'talked':
        return t('Call, {time}', { time: lasted(n.secs ?? 0) })
      case 'missed':
        return t('Missed call from {name}', { name })
      case 'refused':
        return t('You declined a call')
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

  const noteEl = (n: Note, last: boolean): HTMLElement => {
    const at = el('time', { class: 'muted small', text: when(n.ts), title: new Date(n.ts).toLocaleString(locale()) })
    if (n.call) return el('div', { class: `direct-event small${n.call === 'missed' ? ' missed' : ' muted'}`, 'data-id': n.id }, [callText(nameOf(shown), n), ' ', at])
    const body: (Node | string)[] = []
    if (n.size === undefined) body.push(el('div', { class: 'bubble' }, linked(n.text)))
    else {
      const f = opened.get(n.id)
      if (f?.type.startsWith('image/')) body.push(el('img', { class: 'preview', src: f.url, alt: n.text }))
      const pct = moved.get(n.id)
      const o = offers.get(n.id)
      body.push(
        el('div', { class: 'bubble direct-file' }, [
          el('span', { text: n.text }),
          el('span', { class: 'muted small', text: pct === undefined ? sizeText(n.size) : `${pct}%` }),
          ...(f
            ? [el('a', { href: f.url, download: n.text, text: t('Download') })]
            : o
              ? [button(t('Accept'), () => void take(o), 'primary small'), button(t('Decline'), () => o.decline(), 'ghost small')]
              : pct === undefined
                ? [el('span', { class: 'muted small', text: t('Not on this page') })]
                : []),
        ]),
      )
    }
    const line = el('div', { class: 'direct-at row' }, [at])
    if (n.mine && n.state === 'waits') {
      line.append(
        el('span', { class: 'muted small', text: t('Waiting') }),
        button(icon(X), () => void edit(shown, (x) => (x.id === n.id && x.state === 'waits' ? null : x)).then(refresh), 'icon sm', t('Do not send it')),
      )
    } else if (n.mine && n.size !== undefined && (n.state === 'no' || n.state === 'lost' || (n.state === 'sent' && !opened.has(n.id)))) {
      line.append(el('span', { class: 'muted small', text: n.state === 'no' ? t('Declined') : t('Not confirmed by their page') }))
    } else if (n.mine && n.state === 'sent') {
      const late = Date.now() - n.ts > UNSURE_MS && !moved.has(n.id)
      line.append(el('span', { class: 'muted small' }, late ? [n.size === undefined ? t('Not confirmed by their page') : t('Waits for their yes')] : waitingText(t('Sending...'))))
      if (late && n.size === undefined && able(shown).length) line.append(button(t('Send again'), () => void sendNote(shown, n), 'ghost small'))
    } else if (n.mine && last) line.append(el('span', { class: 'muted small', text: t('Delivered') }))
    if (n.size === undefined) line.append(button(t('Copy'), () => void copyText(n.text, host.copy), 'ghost small direct-copy'))
    return el('div', { class: `msg direct-note${n.mine ? ' me' : ''}`, 'data-id': n.id }, [...body, line])
  }

  // The last message stays in view when the call above takes some of the room.
  let atEnd = true
  feed.addEventListener('scroll', () => (atEnd = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60))
  if ('ResizeObserver' in window) new ResizeObserver(() => void (atEnd && (feed.scrollTop = feed.scrollHeight))).observe(feed)

  let drawn = 0
  async function drawFeed(): Promise<void> {
    if (!shown) return
    const [mine, key] = [++drawn, shown]
    const all = await notes(key).catch((): Note[] => [])
    if (mine !== drawn || key !== shown) return
    const down = atEnd || !feed.childElementCount
    const lastMine = [...all].reverse().find((n) => n.mine && !n.call)
    const failed = passing.get(key)
    feed.replaceChildren(
      ...(all.length
        ? all.map((n) => noteEl(n, n === lastMine))
        : [
            el('p', {
              class: 'muted small',
              text: t('Only you and {name} see what is written here. It goes straight to their device, encrypted, and is no part of the room.', { name: nameOf(key) }),
            }),
          ]),
      ...(failed ? [el('div', { class: 'direct-event small missed', text: failed })] : []),
    )
    if (down) feed.scrollTop = feed.scrollHeight
    // Looks again once the ones just sent had their time to be confirmed.
    const due = all.filter((n) => n.mine && n.state === 'sent' && Date.now() - n.ts < UNSURE_MS)
    if (due.length) setTimeout(() => key === shown && void drawFeed(), UNSURE_MS + 200)
  }

  function drawHead(): void {
    if (!shown) return
    const key = shown
    const here = theirs(key)
    const name = nameOf(key)
    title.textContent = name
    const id = deviceOf(key).slice(0, 6)
    sub.textContent = here.some((p) => p.verified) ? t('verified, device {id}', { id }) : t('device {id}', { id })
    talk.setAttribute('aria-label', t('Private with {name}', { name }))
    box.placeholder = t('Only to {name}', { name })
    box.setAttribute('aria-label', box.placeholder)
    const can = here.some((p) => p.can)
    const lines: string[] = []
    if (twin(key)) lines.push(TWIN)
    if (isBlocked(key)) lines.push(t('You blocked {name}: nothing they send gets here.', { name }))
    else if (!here.length) lines.push(t('{name} is in no room with you now. What you write waits here and goes when you meet again.', { name }))
    else if (!can) lines.push(t('The page {name} has open is from before private messages. They have to reload it.', { name }))
    if (host.screenShared()) lines.push(t('You are sharing your screen, so the room may see this window.'))
    about.replaceChildren(...lines.map((text) => el('div', { text })))
    ;(callBtn as HTMLButtonElement).disabled = !can || isBlocked(key) || !!calls.now
    ;(attachBtn as HTMLButtonElement).disabled = !can || isBlocked(key)
    ;(sendBtn as HTMLButtonElement).disabled = isBlocked(key) || (here.length > 0 && !can)
  }

  const showing = () => !talk.classList.contains('hidden')
  const reading = () => showing() && document.visibilityState === 'visible' && document.hasFocus()
  async function refresh(): Promise<void> {
    if (reading()) await setRead(shown).catch(() => {})
    ;[list, blocks] = await Promise.all([heads().catch(() => list), blockedPeople().catch(() => blocks)])
    drawHead()
    host.changed()
    await drawFeed()
  }

  function drawTray(): void {
    tray.classList.toggle('hidden', !files.length)
    tray.replaceChildren(
      ...files.map((f) =>
        el('span', { class: 'row small direct-held' }, [
          el('span', { text: f.name }),
          button(
            icon(X),
            () => {
              files = files.filter((x) => x !== f)
              drawTray()
            },
            'icon sm',
            t('Leave out {name}', { name: f.name }),
          ),
        ]),
      ),
    )
  }
  const hold = (more: Iterable<File>) => {
    files = [...files, ...more]
    drawTray()
  }

  function open(key: string): void {
    if (key !== shown) {
      if (shown) drafts.set(shown, { text: box.value, files })
      shown = key
      atEnd = true
      feed.replaceChildren()
      const draft = drafts.get(key)
      box.value = draft?.text ?? ''
      files = draft?.files ?? []
      drawTray()
    }
    showMenu(false)
    talk.classList.remove('hidden')
    syncCall()
    noteUse('direct')
    void refresh()
    if (!matchMedia('(pointer: coarse)').matches) box.focus()
  }
  function close(): void {
    talk.classList.add('hidden')
    syncCall()
    host.changed()
  }

  /** A button that does it at the second press, as the ones that delete do elsewhere. */
  const twice = (label: string, sure: string, then: () => void, node: Node) => {
    let armed = 0
    const b = button(
      [node, label],
      () => {
        if (armed) {
          clearTimeout(armed)
          armed = 0
          return then()
        }
        setLabel(b, [node, sure])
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
  function showMenu(on: boolean): void {
    menu.classList.toggle('hidden', !on)
    menuBtn.setAttribute('aria-expanded', String(on))
    if (!on) return
    const key = shown
    const who = { key, name: nameOf(key) }
    menu.replaceChildren(
      isBlocked(key)
        ? button(
            [icon(Ban), t('Unblock')],
            () =>
              void block(who, false)
                .then(refresh)
                .then(() => showMenu(false)),
            'ghost small',
          )
        : twice(
            t('Block'),
            t('Press again to block'),
            () => {
              direct.hangUp(key)
              void block(who, true).then(refresh)
              showMenu(false)
            },
            icon(Ban),
          ),
      twice(
        t('Delete this conversation here'),
        t('Press again: {name} keeps their copy', { name: who.name }),
        () => {
          for (const n of feed.querySelectorAll<HTMLElement>('[data-id]')) drop(n.dataset.id ?? '')
          drafts.delete(key)
          void forget(key).then(refresh)
          close()
        },
        icon(Trash),
      ),
    )
  }
  const drop = (id: string) => {
    const f = opened.get(id)
    if (f) URL.revokeObjectURL(f.url)
    opened.delete(id)
  }

  // ---------- sending ----------
  async function sendNote(key: string, n: Note): Promise<void> {
    const to = able(key)
    if (!to.length || isBlocked(key)) return
    // Their tabs share the conversation, and one that sleeps would keep it from the others.
    const went = await Promise.all(to.map((p) => host.send(p, { t: 'dm', id: n.id, ts: n.ts, text: n.text })))
    if (went.some(Boolean)) await edit(key, (x) => (x.id === n.id && x.state === 'waits' ? { ...x, state: 'sent' } : x))
    if (key === shown) void drawFeed()
  }
  async function send(): Promise<void> {
    const key = shown
    const text = box.value.trim()
    const held = files
    if ((!text && !held.length) || (sendBtn as HTMLButtonElement).disabled) return
    const to = able(key)[0]
    if (held.length && !to) return toast(t('Files go only while {name} is here', { name: nameOf(key) }))
    box.value = ''
    files = []
    drafts.delete(key)
    drawTray()
    if (text) {
      const n: Note = { id: crypto.randomUUID(), mine: true, ts: Date.now(), text, state: to ? 'sent' : 'waits' }
      await add(whoIs(key), n, false)
      noteUse('direct/message')
      void refresh()
      await sendNote(key, n)
    }
    for (const f of held) await sendFile(key, to!, f)
  }
  async function sendFile(key: string, to: Person, f: File): Promise<void> {
    const id = crypto.randomUUID()
    opened.set(id, { url: URL.createObjectURL(f), type: f.type })
    sentTo.set(id, key)
    await add(whoIs(key), { id, mine: true, ts: Date.now(), text: f.name, size: f.size, state: 'sent' }, false)
    void refresh()
    // Their page takes it at once from somebody it knows, and asks them otherwise.
    if (await host.sendFile(to, f, id).catch(() => false)) return
    passing.set(key, t('"{name}" was not sent.', { name: f.name }))
    await edit(key, (n) => (n.id === id ? null : n))
    drop(id)
    void refresh()
  }
  const offers = new Map<string, FileOffer>()
  async function take(o: FileOffer): Promise<void> {
    const ok = await o.accept().catch(() => null)
    if (ok) moved.set(o.id, 0)
    else
      toast(
        ok === null ? t('{name} left before the file could be sent', { name: nameOf(o.pubKeyHex) }) : t('Too much is arriving at once. Accept this one when the others finish.'),
      )
    void refresh()
  }
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      if (!e.repeat) void send()
    }
  })
  talk.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    e.stopPropagation()
    close()
  })
  box.addEventListener('paste', (e) => {
    const got = [...(e.clipboardData?.files ?? [])]
    if (!got.length || (attachBtn as HTMLButtonElement).disabled) return
    e.preventDefault()
    hold(got)
  })
  talk.addEventListener('dragover', (e) => e.preventDefault())
  talk.addEventListener('drop', (e) => {
    e.preventDefault()
    if (!(attachBtn as HTMLButtonElement).disabled) hold(e.dataTransfer?.files ?? [])
  })
  pick.addEventListener('change', () => {
    hold(pick.files ?? [])
    pick.value = ''
  })

  // ---------- a call ----------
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
    lines: (key) => (isBlocked(key) ? [] : able(key)),
    known,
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
      void add(whoIs(key), n, how === 'missed').then((fresh) => {
        if (fresh && how === 'missed') tellOf(key, t('Missed call from {name}', { name: nameOf(key) }))
        else if (fresh && how !== 'refused' && key !== shown) toast(how === 'talked' ? t('The call with {name} is over', { name: nameSeen(key) }) : callText(nameSeen(key), n))
        return refresh()
      })
    },
    changed: () => drawCall(),
    now: () => Date.now(),
    newId: () => crypto.randomUUID(),
    after(ms, then) {
      const timer = window.setTimeout(then, ms)
      return () => clearTimeout(timer)
    },
  })
  onHush((c) => calls.calm(c))
  holdUpdateWhile(() => !!calls.now || !!box.value.trim() || files.length > 0)
  /** The name goes first, over the sealed channel, and only to them. */
  const publish = (to: Line, id: string, s: MediaStream, kind: PrivateKind) =>
    void host.send(to, { t: 'call', id, op: 'with', stream: s.id, kind }).then(() => {
      const c = calls.now
      if (c?.at === 'live' && c.id === id && (c.mic.out === s || [...c.mic.more.values()].includes(s))) host.publish(to, s, { kind, label: '', call: id })
    })

  async function call(): Promise<void> {
    const key = shown
    const why = await calls.start(key)
    if (why === 'away') toast(t('{name} is not here now', { name: nameOf(key) }))
    if (why === 'elsewhere') toast(t('Another tab of this browser is in a call'))
    if (why === 'mic') toast(t('The microphone did not open, so nobody was called'), 5000)
    drawHead()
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
      return drawCall()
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
    drawCall()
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
        name.kind === 'cam' ? t('{name} turned the camera on. Show it', { name: nameSeen(from.key) }) : t('{name} shares a screen. Show it', { name: nameSeen(from.key) }),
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

  function drawCall(): void {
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
    drawHead()
    host.callChanged()
    host.changed()
  }
  let syncCall = () => {}
  function buildCall(): void {
    const c = calls.now
    if (!c) return
    const name = nameSeen(c.key)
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
    const mic = button(icon(Mic), () => direct.mute(!c.mic.off), 'icon')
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
    const read = button(t('Messages'), () => open(c.key), 'ghost small')
    syncCall = () => {
      const more = c.mic.more
      read.classList.toggle('hidden', showing() && shown === c.key)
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
  function drawRing(): void {
    const c = calls.now
    const on = c?.at === 'ringing' ? c : null
    if (!on) {
      ringBox.dataset.id = ''
      return showRing(false)
    }
    const state = `${on.id} ${host.screenShared()}`
    if (ringBox.dataset.id === state) {
      ;(ringBox.querySelector('.direct-answer') as HTMLButtonElement).disabled = on.answering
      return
    }
    ringBox.dataset.id = state
    const name = nameOf(on.key)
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
    const who = el('div', { class: 'who' })
    const tellWho = () => {
      ringBox.setAttribute('aria-label', t('{name} is calling you', { name }))
      who.replaceChildren(
        el('strong', { text: t('{name} is calling you', { name }) }),
        el('span', { class: 'muted small', text: t('device {id}', { id: deviceOf(on.key).slice(0, 6) }) }),
        ...(twin(on.key) ? [el('span', { class: 'small direct-twin', text: TWIN })] : []),
      )
    }
    // Whoever watches this screen reads the card too.
    if (host.screenShared()) {
      ringBox.setAttribute('aria-label', t('A private call'))
      who.append(el('strong', { text: t('A private call') }), button(t('Show who'), tellWho, 'ghost small'))
    } else tellWho()
    ringBox.replaceChildren(who, el('div', { class: 'row' }, [button([icon(PhoneOff), t('Decline')], () => void calls.hangUp(), 'ghost'), el('span', { class: 'spacer' }), yes]))
    showRing(true)
  }

  // ---------- what comes ----------
  /** Says that something came, with nothing of it, and no name on a screen the room sees. */
  function tellOf(key: string, text: string): void {
    host.attention()
    if (reading() && key === shown) return
    const line = el('div', { class: 'toast direct-toast' }, [
      el('span', { text: host.screenShared() ? t('Something private came') : text }),
      button(
        t('Open'),
        () => {
          line.remove()
          open(key)
        },
        'ghost small',
      ),
    ])
    document.querySelectorAll('.direct-toast').forEach((x) => x.remove())
    document.getElementById('toasts')?.append(line)
    setTimeout(() => line.remove(), TOAST_MS)
  }

  function signal(from: Line, m: DirectSignal): void {
    const { key } = from
    if (isBlocked(key)) return
    if (m.t === 'call' && m.op === 'with') {
      const c = calls.now
      if ((c?.at !== 'joining' && c?.at !== 'live') || c.id !== m.id || c.to.peerId !== from.peerId || c.to.via !== from.via) return
      if (named.size >= MAX_NAMED) named.delete(named.keys().next().value!)
      named.set(nameKey(from, m.stream!), { kind: m.kind!, call: m.id })
      return settleEarly()
    }
    if (m.t === 'call') return calls.heard(from, m.id, m.op)
    if (m.t === 'dok') {
      moved.delete(m.id)
      void edit(key, (n) => (n.id === m.id && n.mine && n.state !== 'got' ? { ...n, state: 'got' } : n)).then(() => void (key === shown && drawFeed()))
      return
    }
    void add(whoIs(key), { id: m.id, mine: false, ts: m.ts, text: m.text }, !(reading() && key === shown)).then((fresh) => {
      void host.send(from, { t: 'dok', id: m.id })
      if (fresh) tellOf(key, t('Private message from {name}', { name: nameOf(key) }))
      return refresh()
    })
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

  onOtherTab((key) => {
    if (!key || key === shown) void refresh()
    else
      void heads().then((h) => {
        list = h
        host.changed()
      })
  })
  for (const kind of ['focus', 'visibilitychange'] as const) (kind === 'focus' ? window : document).addEventListener(kind, () => void (reading() && refresh()))
  // A ring goes on in the other tabs, so closing this one is no answer to it.
  window.addEventListener('pagehide', () => void (calls.now && calls.now.at !== 'ringing' && calls.hangUp()))

  const direct: Direct = {
    open,
    signal,
    file(key, f) {
      if (isBlocked(key)) return URL.revokeObjectURL(f.url)
      offers.delete(f.id)
      opened.set(f.id, { url: f.url, type: f.ftype })
      moved.delete(f.id)
      passing.delete(key)
      void add(whoIs(key), { id: f.id, mine: false, ts: Date.now(), text: f.name, size: f.size }, !(reading() && key === shown)).then((fresh) => {
        for (const p of able(key)) void host.send(p, { t: 'dok', id: f.id })
        if (fresh) tellOf(key, t('Private file from {name}', { name: nameOf(key) }))
        return refresh()
      })
    },
    offer(key, o) {
      if (isBlocked(key)) return // a no would tell them; it runs out by itself
      if (offers.size >= MAX_OFFERS) return o.decline()
      if (known(key)) return void take(o)
      offers.set(o.id, o)
      void add(whoIs(key), { id: o.id, mine: false, ts: Date.now(), text: o.name, size: o.size }, true).then(() => {
        tellOf(key, t('{name} wants to send you a private file', { name: nameOf(key) }))
        return refresh()
      })
    },
    offerEnd(id) {
      if (offers.delete(id)) void drawFeed()
    },
    fileOver(id, refused) {
      moved.delete(id)
      const key = sentTo.get(id)
      if (!key) return void drawFeed()
      void edit(key, (n) => (n.id === id && n.mine && n.state === 'sent' ? { ...n, state: refused ? 'no' : 'lost' } : n)).then(drawFeed)
    },
    fileMoved(id, done, total) {
      if (!opened.has(id) && !moved.has(id)) return
      const pct = Math.floor((100 * done) / total)
      if (moved.get(id) === pct) return
      moved.set(id, pct)
      const at = feed.querySelector(`[data-id="${CSS.escape(id)}"] .direct-file .muted`)
      if (at) at.textContent = `${pct}%`
    },
    said(key, text) {
      if (isBlocked(key)) return
      passing.set(key, text)
      if (key === shown) void drawFeed()
    },
    stream,
    peopleChanged() {
      drawHead()
      if (calls.now) drawCall()
      void catchUp()
    },
    gone: (line) => calls.gone(line),
    // A connection that hangs must not keep this device in the room.
    leaving: (via) => Promise.race([calls.leave(via), new Promise((r) => setTimeout(r, 1000))]),
    hangUp: (key) => void (calls.now?.key === key && calls.hangUp()),
    showing,
    heads: () => list,
    unread: (key) => list.find((h) => h.key === key)?.unread ?? 0,
    blocked: isBlocked,
    inCall: () => calls.now?.at === 'live' || calls.now?.at === 'joining',
    muted: () => (calls.now?.at === 'live' ? calls.now.mic.off : null),
    mute(off) {
      if (calls.now?.at !== 'live') return
      const mine = calls.now.mic
      const say = () => {
        mute(mine, off)
        syncCall()
      }
      if (off || sound(mine)?.readyState === 'live') return say()
      void again(mine).then((ok) => (ok ? say() : void toast(t('The microphone did not open'))))
    },
  }
  direct.peopleChanged()
  return direct
}
