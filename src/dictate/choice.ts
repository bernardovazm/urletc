// What dictation uses, on its own page (view.ts) and in the message box (box.ts): the language, which of
// the engines hears it, and what somebody is asked before one does. Both places keep the same choice.

import { currentLang, locale, t } from '../core/i18n'
import { getItem, setItem } from '../core/store'
import { button } from '../shell/ui'
import { nativeEngine, nativeSupport, recognitionClass, whisperEngine, type Availability, type DictateError, type Engine, type EngineEvents } from './engines'

// The languages Speech to text offers, by their tag and Whisper's name.
export const LANGUAGES: Array<[string, string]> = [
  ['pt-BR', 'portuguese'],
  ['en-US', 'english'],
  ['es-ES', 'spanish'],
  ['fr-FR', 'french'],
  ['de-DE', 'german'],
  ['it-IT', 'italian'],
  ['nl-NL', 'dutch'],
  ['pl-PL', 'polish'],
  ['ru-RU', 'russian'],
  ['tr-TR', 'turkish'],
  ['ja-JP', 'japanese'],
  ['zh-CN', 'chinese'],
  ['ko-KR', 'korean'],
  ['hi-IN', 'hindi'],
  ['ar-SA', 'arabic'],
]
export const nameOf = (bcp: string): string => {
  try {
    const n = new Intl.DisplayNames([locale()], { type: 'language' }).of(bcp.split('-')[0]) ?? bcp
    return n.charAt(0).toLocaleUpperCase(locale()) + n.slice(1)
  } catch {
    return bcp
  }
}
/** The language last dictated in, or the page's. */
export async function keptLanguage(): Promise<string> {
  const kept = await getItem<string>('dictate-lang')
  const own = ({ pt: 'pt-BR', es: 'es-ES', en: 'en-US' } as Record<string, string>)[currentLang()] ?? 'en-US'
  return LANGUAGES.some(([bcp]) => bcp === kept) ? kept! : own
}
export const keepLanguage = (bcp: string): Promise<void> => setItem('dictate-lang', bcp)
/** Whether "comma" is written as the mark. */
export const spokenMarks = async (): Promise<boolean> => (await getItem<boolean>('dictate-commands')) ?? true

export type Choice = 'device' | 'cloud' | 'whisper'
export const keepEngine = (c: Choice): Promise<void> => setItem('dictate-engine', c)
// Safari's service is Apple's; every other browser with one online uses Google's.
const service = () => (/Safari/.test(navigator.userAgent) && !/Chrome|Chromium/.test(navigator.userAgent) ? 'Apple' : 'Google') // i18n-ignore company names
export const choiceLabel = (c: Choice): string =>
  c === 'whisper' ? t('Whisper, on this device') : c === 'device' ? t('The browser, on this device') : t('{service}, online', { service: service() })

/** The engines this browser has for a language, and the one to use. */
export async function enginesFor(lang: string): Promise<{ choices: Choice[]; pick: Choice }> {
  const SR = recognitionClass()
  const support: { local: Availability; cloud: Availability } = SR ? await nativeSupport(SR, lang) : { local: 'unavailable', cloud: 'unavailable' }
  const choices: Choice[] = []
  if (support.local !== 'unavailable') choices.push('device')
  if (support.cloud === 'available') choices.push('cloud')
  choices.push('whisper')
  const kept = await getItem<Choice>('dictate-engine')
  return { choices, pick: kept && choices.includes(kept) ? kept : support.local === 'available' ? 'device' : choices.includes('cloud') ? 'cloud' : choices[0] }
}
export function makeEngine(c: Choice, lang: string, events: EngineEvents, status: (s: string) => void): Engine | null {
  if (c === 'whisper') return whisperEngine({ language: LANGUAGES.find(([b]) => b === lang)?.[1] ?? '' }, events, status)
  const SR = recognitionClass()
  return SR && nativeEngine(SR, { lang, langName: nameOf(lang), local: c === 'device' }, events)
}

export interface Asks {
  say(text: string, actions?: HTMLElement[]): void
  start(): void
  /** Uses that engine from now on, and starts. */
  choose(c: Choice): void
}
const whisperButton = (a: Asks) => button(t('Use Whisper on this device'), () => a.choose('whisper'), 'ghost small')
/** An online engine hears everything said while it listens, so it is agreed to once. */
export async function agreed(c: Choice, a: Asks): Promise<boolean> {
  if (c !== 'cloud' || (await getItem<boolean>('stt-cloud-ok'))) return true
  a.say(t('{service} turns what you say into text on its servers, as it does for its own dictation.', { service: service() }), [
    button(t('Continue'), () => void setItem('stt-cloud-ok', true).then(a.start), 'primary small'),
    whisperButton(a),
  ])
  return false
}
export function sayError(err: DictateError, lang: string, a: Asks): void {
  const install = async () => {
    const SR = recognitionClass()
    if (!SR?.install) return
    a.say(t('Installing the speech pack…'))
    try {
      if (await SR.install({ langs: [lang], processLocally: true })) a.choose('device')
      else a.say(t('The speech pack was not installed.'), [whisperButton(a)])
    } catch (e) {
      a.say(t('The speech pack was not installed: {error}', { error: (e as Error).message }), [whisperButton(a)])
    }
  }
  a.say(
    err.message,
    err.fixes.map((f) =>
      f === 'retry' ? button(t('Try again'), a.start, 'ghost small') : f === 'whisper' ? whisperButton(a) : button(t('Install'), () => void install(), 'ghost small'),
    ),
  )
}
