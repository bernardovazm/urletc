// Dictation into the console's message box: what is said goes in at the caret as it would be typed, for
// whoever reads it over before it is sent. It is apart from the microphone the room hears, so either can
// be on without the other, and a line over the box shows for as long as something listens.

import { Speech, X } from 'lucide'
import { t } from '../core/i18n'
import { holdUpdateWhile } from '../core/update-hold'
import { icon } from '../shell/icons'
import { button, el, waitingText } from '../shell/ui'
import { LANGUAGES, agreed, enginesFor, keepEngine, keepLanguage, keptLanguage, makeEngine, nameOf, sayError, spokenMarks, type Asks, type Choice } from './choice'
import { applyCommands, fit } from './commands'
import type { Engine } from './engines'

export interface BoxDictation {
  row: HTMLElement
  start(): void
  on(): boolean
  /** Ends it because the box is about to be sent. False where words are still to come that nobody has
   *  read: the box is then sent at the next press. */
  finish(): Promise<boolean>
}

const LAST_WORDS_MS = 3000
const MAX_SHOWN = 90 // characters: what was said last is what is looked at

export async function mountBoxDictation(box: HTMLTextAreaElement): Promise<BoxDictation> {
  const status = el('span', { class: 'dictate-status', role: 'status' })
  const interim = el('span', { class: 'dictate-interim muted', 'aria-hidden': 'true' })
  const asked = el('span', { class: 'row dictate-asks' })
  const langSel = el(
    'select',
    { class: 'dictate-lang small', 'aria-label': t('Language') },
    LANGUAGES.map(([bcp]) => el('option', { value: bcp, text: nameOf(bcp) })),
  ) as HTMLSelectElement
  langSel.value = await keptLanguage()
  const end = button(icon(X), () => close(), 'icon sm', t('Stop dictating'))
  const row = el('div', { class: 'dictate-row hidden' }, [icon(Speech), el('div', { class: 'dictate-said' }, [status, interim]), langSel, end, asked])

  let engine: Engine | null = null
  let turn = 0 // a start that was overtaken by another, or by the end
  let marks = true
  const over: (() => void)[] = []
  holdUpdateWhile(() => !!engine)

  const say = (text: string, actions: HTMLElement[] = []) => {
    status.replaceChildren(...waitingText(text))
    asked.replaceChildren(...actions)
    row.classList.remove('hidden')
  }
  const idle = () => {
    engine = null
    interim.textContent = ''
    for (const then of over.splice(0)) then()
  }
  function insert(raw: string, lang: string): void {
    const [from, to] = [box.selectionStart, box.selectionEnd]
    const piece = fit(box.value.slice(0, from), marks ? applyCommands(raw, lang) : raw, lang)
    if (!piece) return
    box.setRangeText(piece, from, to, 'end')
    box.dispatchEvent(new InputEvent('input', { bubbles: true }))
    box.scrollTop = box.scrollHeight
  }
  const asks: Asks = {
    say,
    start: () => start(),
    choose: (c) => void keepEngine(c).then(() => start(c)),
  }
  function start(chosen?: Choice): void {
    if (engine) return
    const mine = ++turn
    const lang = langSel.value
    say(t('Starting…'))
    void (async () => {
      marks = await spokenMarks()
      const c = chosen ?? (await enginesFor(lang)).pick
      if (mine !== turn || !(await agreed(c, asks)) || mine !== turn) return
      engine = makeEngine(
        c,
        lang,
        {
          onFinal: (text) => insert(text, lang),
          onInterim: (text) => (interim.textContent = text.length > MAX_SHOWN ? `…${text.slice(-MAX_SHOWN)}` : text),
          onState(state) {
            if (state === 'listening') return say(t('Listening…'))
            idle()
            if (state === 'paused') say(t('Paused: nothing was heard for two minutes.'), [button(t('Resume'), () => start(), 'ghost small')])
            else if (mine === turn) row.classList.add('hidden')
          },
          onError(err) {
            idle()
            sayError(err, lang, asks)
          },
        },
        (s) => say(s),
      )
      engine?.start()
    })()
  }
  const ended = () => new Promise<void>((resolve) => (engine ? over.push(resolve) : resolve()))
  function close(): void {
    if (!engine) turn++
    row.classList.toggle('hidden', !engine)
    engine?.stop()
  }
  langSel.addEventListener('change', () => {
    void keepLanguage(langSel.value)
    if (!engine) return
    void ended().then(() => start())
    engine.stop()
  })

  return {
    row,
    start: () => start(),
    on: () => !!engine,
    async finish() {
      if (!engine) return true
      const [last, now] = [ended(), engine]
      now.stop()
      if (now.pending()) return false
      await Promise.race([last, new Promise((r) => setTimeout(r, LAST_WORDS_MS))])
      return true
    },
  }
}
