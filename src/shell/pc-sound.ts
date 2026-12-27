// The sound of a whole screen shared from here, from the urletc on this computer (ARCHITECTURE
// 5.8). The browser captures everything the computer plays, a voice call in Discord included; the
// program leaves out what is unticked here, and its track takes the place of the browser's.

import { Volume2 } from 'lucide'
import { t } from '../core/i18n'
import { noteUse } from '../core/report'
import { getItem, setItem } from '../core/store'
import { normPassword } from '../p2p/term-core.mjs'
import { startPcSound, type PcSound, type SoundApp } from '../term/sound'
import { icon } from './icons'
import { button, el } from './ui'

/** Set once the program carried a share's sound here, so the next one waits for it. */
export const PC_SOUND = 'pc-sound'
const OUT = 'pc-sound-out'
const DISCORD = ['discord.exe', 'discordptb.exe', 'discordcanary.exe']
const FIND_MS = 20_000
const TRIES = 3
const MAX_OUT = 64 // as many as the program takes

export interface PcSoundOptions {
  code: string
  relayOnly: boolean
  /** The track the browser captured, silent until this ends; none where its box was not ticked. */
  own: MediaStreamTrack | undefined
  /** Puts a track in the place of the share's sound, for every viewer. */
  swap: (track: MediaStreamTrack) => void
  /** Whether this page plays anybody's voice, which that person would hear back. */
  voices: () => boolean
  /** Goes back to what the browser captured. */
  useOwn: () => void
  placeMenu: (menu: HTMLElement, r: DOMRect) => void
  /** Told once per browser, as the program first carries the sound. */
  tell: (text: string) => void
}

export interface PcSoundShare {
  /** What stands in the share's bar for the sound. `on` while the program carries it. */
  bar: HTMLElement
  on(): boolean
  changed: () => void
  /** The program was found, as this computer's agent id, or is gone (''). */
  found(agentId: string): void
  /** The voices this page plays started or stopped. */
  sync(): void
  /** The program confirmed that it leaves this browser out. */
  browserOut(): boolean
  close(): void
}

export async function sharePcSound(o: PcSoundOptions): Promise<PcSoundShare> {
  const kept = await getItem<string[]>(OUT)
  const out = new Set(Array.isArray(kept) ? kept.filter((x) => typeof x === 'string') : DISCORD)
  let agent = ''
  let line: PcSound | null = null
  let on = false
  let closed = false
  let voices = false
  let tries = 0
  let apps: SoundApp[] = []
  let menu: HTMLElement | null = null
  let shutMenu = () => {}
  const want = () => ({ out: [...out].slice(-MAX_OUT), voices })

  const says = el('span', { class: 'small share-pcsound', role: 'status' })
  const slot = el('span', { class: 'share-pcask' })
  const again = button(t('Try again'), () => begin(), 'ghost small hidden')
  const own = button(t("Use the browser's sound"), o.useOwn, 'ghost small share-ownsound', t('Everything this computer plays, with every program in it'))
  const pick = button(t('Programs'), () => (menu ? shutMenu() : openMenu()), 'ghost small share-programs')
  pick.setAttribute('aria-haspopup', 'dialog')
  const bar = el('span', { class: 'share-pc' }, [says, slot, again, own, pick])

  const draw = () => {
    pick.classList.toggle('hidden', !on)
    own.classList.toggle('hidden', on || !o.own)
    const gone = apps.filter((a) => a.left).map((a) => a.name)
    pick.title = gone.length ? t('Choose which programs viewers hear. Left out now: {names}.', { names: gone.join(', ') }) : t('Choose which programs viewers hear.')
    share.changed()
  }
  const say = (what: string, retry = false) => {
    says.textContent = what
    slot.replaceChildren()
    again.classList.toggle('hidden', !retry)
    draw()
  }

  const askPassword = (computer: string, wrong: boolean) =>
    new Promise<string | null>((resolve) => {
      say(wrong ? t('Wrong password.') : t('{name} requires a password', { name: computer }))
      const input = el('input', { class: 'control-password', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', 'aria-label': t('Password') }) as HTMLInputElement
      const form = el('form', {}, [input, el('button', { type: 'submit', class: 'small', text: t('Connect') })])
      form.addEventListener('submit', (e) => {
        e.preventDefault()
        if (normPassword(input.value)) resolve(input.value)
        else says.textContent = t('The password is 12 letters and digits.')
      })
      slot.replaceChildren(form)
    })

  // The program answers the room within seconds; one that is not running never does.
  const missing = () => {
    noteUse('pc-sound/missing')
    say(t('No urletc that sends the sound was found on this computer, so viewers hear nothing. It takes the newest version.'))
  }
  let looking = window.setTimeout(missing, FIND_MS)
  const begin = () => {
    clearTimeout(looking)
    line?.close()
    line = null
    on = false
    if (!agent) {
      say(t('Looking for urletc on this computer…'))
      looking = window.setTimeout(missing, FIND_MS)
      return
    }
    voices = o.voices()
    line = startPcSound({
      code: o.code,
      agentId: agent,
      relayOnly: o.relayOnly,
      want: want(),
      password: askPassword,
      onWait: (what) => say(what),
      onTrack(track) {
        on = true
        noteUse('pc-sound/on')
        o.swap(track)
        say('')
        void getItem(PC_SOUND).then((known) => {
          if (known) return
          void setItem(PC_SOUND, true)
          o.tell(t('urletc on this computer now sends the sound of your screen, without Discord. Programs, under your screen, chooses what viewers hear.'))
        })
      },
      onApps(list) {
        apps = list
        fill()
        draw()
      },
      onEnd(reason, dropped) {
        line = null
        const was = on
        on = false
        shutMenu()
        if (was && dropped && tries++ < TRIES) return begin()
        noteUse('pc-sound/failed')
        say(reason, true)
      },
      onYield: () => {
        line = null
        begin()
      },
    })
  }

  // ---------- the list of programs ----------
  const rows = new Map<string, { row: HTMLElement; box: HTMLInputElement; name: HTMLElement; loud: SVGElement | HTMLElement; note: HTMLElement }>()
  const list = el('div', { class: 'sound-apps' })
  const nothing = el('div', { class: 'muted small', text: t('No program plays anything now. Each is listed here once it does.') })
  const fill = () => {
    for (const a of apps) {
      let r = rows.get(a.exe)
      if (!r) {
        const box = el('input', { type: 'checkbox' }) as HTMLInputElement
        const [name, note, loud] = [el('span'), el('span', { class: 'muted small' }), icon(Volume2, 'xs')]
        box.addEventListener('change', () => {
          if (box.checked) out.delete(a.exe)
          else out.add(a.exe)
          void setItem(OUT, [...out])
          line?.set(want())
        })
        r = { box, name, loud, note, row: el('label', { class: 'row sound-app' }, [box, el('span', { class: 'sound-app-name' }, [name, note]), loud]) }
        rows.set(a.exe, r)
      }
      r.box.checked = !out.has(a.exe)
      r.name.textContent = a.name
      r.loud.classList.toggle('quiet', !a.loud)
      r.note.textContent =
        a.left === 'voices' ? t('Left out while this page plays the voices of the room') : a.left === 'with' ? t('Left out because it started a program that is left out') : ''
    }
    for (const [exe, r] of rows)
      if (!apps.some((a) => a.exe === exe)) {
        r.row.remove()
        rows.delete(exe)
      }
    // In order, and moved only where that changed: a moved checkbox loses the focus.
    apps.forEach((a, i) => {
      const { row } = rows.get(a.exe)!
      if (list.children[i] !== row) list.insertBefore(row, list.children[i] ?? null)
    })
    nothing.classList.toggle('hidden', apps.length > 0)
  }
  const openMenu = () => {
    const m = (menu = el('div', { class: 'menu sound-menu', role: 'dialog', 'aria-label': t('Viewers hear these programs') }, [
      el('strong', { class: 'small', text: t('Viewers hear these programs') }),
      nothing,
      list,
      ...(o.own ? [el('hr', { class: 'menu-sep' }), button(own.textContent!, () => (shutMenu(), o.useOwn()), 'ghost menu-item', own.title)] : []),
    ]))
    const outside = (e: Event) => {
      if (!m.contains(e.target as Node) && !pick.contains(e.target as Node)) shutMenu()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      shutMenu()
      pick.focus()
    }
    shutMenu = () => {
      m.remove()
      menu = null
      shutMenu = () => {}
      pick.setAttribute('aria-expanded', 'false')
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', onKey, true)
    }
    fill()
    document.body.append(m)
    o.placeMenu(m, pick.getBoundingClientRect())
    pick.setAttribute('aria-expanded', 'true')
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', onKey, true)
    ;(m.querySelector('input, button') as HTMLElement | null)?.focus()
  }

  const share: PcSoundShare = {
    bar,
    on: () => on,
    changed: () => {},
    found(id) {
      if (closed || id === agent) return
      agent = id
      // One that went ended its own connection; back, after an update say, it goes on.
      if (id && !line) begin()
    },
    sync() {
      if (voices === o.voices()) return
      voices = !voices
      line?.set(want())
    },
    browserOut: () => voices && apps.some((a) => a.left === 'voices'),
    close() {
      closed = true
      clearTimeout(looking)
      shutMenu()
      line?.close()
      line = null
      on = false
    },
  }
  say(t('Looking for urletc on this computer…'))
  return share
}
