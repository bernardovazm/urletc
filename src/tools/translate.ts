// Translation of text read from images, on this device (ARCHITECTURE section 4.5). Loaded
// only once OCR has text to offer.
//
// Two engines. The browser's own Translator (Chrome and Edge desktop) runs first: the
// browser downloads and runs its language packs, so the page fetches nothing. Elsewhere a
// pinned OPUS-MT model runs in a worker (mt.worker.ts), downloaded from huggingface.co only
// after a consent dialog that names its size. The text never leaves the device either way.
//
// Nothing is translated when the text is in one of the browser's languages, too short to
// tell, or read by OCR with low confidence (junk from a script the loaded traineddata does
// not cover reads as a confident guess in some Latin language).

import { locale, t } from '../core/i18n'
import { getTranslateMode } from '../core/prefs'
import { workerError } from '../core/worker-error'
import { textOf } from '../shell/codes'
import { button, consent, copyButton, el } from '../shell/ui'
import { FILES, FROM_EN, MT_CACHE, TO_EN, modelBytes } from '../workers/mt-assets'

type Availability = 'unavailable' | 'downloadable' | 'downloading' | 'available'
interface Pair {
  sourceLanguage: string
  targetLanguage: string
}
interface BuiltinTranslator {
  translate(input: string): Promise<string>
  destroy(): void
}
interface TranslatorApi {
  availability(o: Pair): Promise<Availability>
  create(o: Pair & { monitor?: (m: EventTarget) => void }): Promise<BuiltinTranslator>
}
interface LanguageDetectorApi {
  availability(o?: { expectedInputLanguages?: string[] }): Promise<Availability>
  create(o?: { expectedInputLanguages?: string[] }): Promise<{ detect(input: string): Promise<Array<{ detectedLanguage: string; confidence: number }>> }>
}
const api = globalThis as unknown as { Translator?: TranslatorApi; LanguageDetector?: LanguageDetectorApi }

// ---------------------------------------------------------------------------------------
// Languages

const base = (tag: string): string => (tag ?? '').toLowerCase().split(/[-_]/)[0]

function browserTags(): string[] {
  const list = navigator.languages?.length ? navigator.languages : [navigator.language || 'en']
  return list.filter(Boolean)
}

/** The language to translate into: the browser's first, by its base subtag, except that
 *  Traditional Chinese stays apart from Simplified, as the browser's Translator keeps it. */
export function targetLanguage(): string {
  const first = browserTags()[0] ?? 'en'
  if (/^zh-(?:hant|tw|hk|mo)\b/i.test(first)) return 'zh-Hant'
  return base(first) || 'en'
}

/** Every language the browser says its user reads. */
function ownLanguages(): Set<string> {
  return new Set(browserTags().map(base))
}

/** The name of a language in the page's language, as it reads inside a sentence ("português"). */
export function languageName(code: string): string {
  try {
    return new Intl.DisplayNames([locale()], { type: 'language' }).of(code) ?? code
  } catch {
    return code
  }
}

/** Languages the detector chooses among: the OCR languages' and the browser's own. */
const DETECTABLE = ['en', 'pt', 'es', 'fr', 'de', 'it', 'nl', 'pl', 'ru', 'tr', 'id', 'vi']

// Fewer letters than this say too little: "Salvar alterações" reads as Spanish as often as
// Portuguese.
const MIN_LETTERS = 20
// Below this OCR mean confidence the text is mostly misread glyphs.
export const MIN_OCR_CONFIDENCE = 60

export interface Detection {
  lang: string
  /** Sure enough to translate without being asked. */
  confident: boolean
  /** The runner-up, when it was close. */
  runnerUp: string | null
}

let detectorPromise: Promise<{ detect(input: string): Promise<Array<{ detectedLanguage: string; confidence: number }>> } | null> | null = null

/** The language of `text`, or null when it cannot be told. */
export async function detectLanguage(text: string): Promise<Detection | null> {
  if ((text.match(/\p{L}/gu) ?? []).length < MIN_LETTERS) return null
  // The browser's detector, when it is ready without a download. It reports probabilities.
  const LD = api.LanguageDetector
  if (LD) {
    detectorPromise ??= LD.availability()
      .then((a) => (a === 'available' ? LD.create() : null))
      .catch(() => null)
    const detector = await detectorPromise
    if (detector) {
      const ranked = (await detector.detect(text).catch(() => [])).filter((r) => r.detectedLanguage !== 'und')
      const [top, second] = ranked
      if (!top) return null
      return { lang: base(top.detectedLanguage), confident: top.confidence >= 0.7, runnerUp: second && second.confidence >= 0.15 ? base(second.detectedLanguage) : null }
    }
  }
  // Otherwise an n-gram model limited to the languages that can come out of OCR here and
  // the browser's own. Its scores are relative, not probabilities: a right answer measured
  // as low as 0.04, so the margin over the runner-up is what says it is sure.
  const { detectAll } = await import('tinyld')
  const only = [...new Set([...DETECTABLE, ...ownLanguages()])]
  const [top, second] = detectAll(text, { only })
  if (!top) return null
  const ratio = second?.accuracy ? top.accuracy / second.accuracy : Infinity
  if (ratio < 1.1) return null // a tie is noise, measured on junk read from a foreign script
  return { lang: top.lang, confident: top.accuracy >= 0.5 || ratio >= 1.5, runnerUp: ratio < 1.5 && second ? second.lang : null }
}

// ---------------------------------------------------------------------------------------
// Text units

export interface Unit {
  text: string
  /** What followed this unit in the original: a line break, a blank line, or nothing. */
  sep: string
}

/**
 * Split OCR output into the units translated one call each, keeping its layout. A line
 * that runs on into the next (no closing punctuation, the next starts in lower case) is
 * joined to it, across a blank line too, since Tesseract's sparse mode puts one between
 * most lines of a paragraph; a word hyphenated across the break is rejoined. Every other
 * line break and blank line stays where it was. The browser's translator drops line breaks
 * inside one call, which turned a list or a screenshot of a form into one paragraph.
 */
export function units(text: string): Unit[] {
  const out: Unit[] = []
  // [line, separator, line, separator, ..., line]
  const bits = text
    .replace(/\r\n?/g, '\n')
    .trim()
    .split(/(\n[ \t]*(?:\n\s*)?)/)
  let cur = ''
  for (let i = 0; i < bits.length; i += 2) {
    const line = bits[i].trim()
    const raw = bits[i + 1] ?? ''
    const sep = !raw ? '' : /\n\s*\n/.test(raw) ? '\n\n' : '\n'
    if (!line) continue
    cur += line
    const next = bits[i + 2]?.trim()
    if (next && /^\p{Ll}/u.test(next) && !/[.!?:;…]["')\]]?$/u.test(cur)) {
      cur = /\p{L}-$/u.test(cur) ? cur.slice(0, -1) : `${cur} `
      continue
    }
    out.push({ text: cur, sep })
    cur = ''
  }
  if (out.length) out[out.length - 1].sep = ''
  return out
}

export const rebuild = (parts: Unit[], texts: string[]): string => parts.map((u, i) => (texts[i] ?? '') + u.sep).join('')

// ---------------------------------------------------------------------------------------
// Engines

export type Plan =
  | { engine: 'builtin'; source: string; target: string; state: Availability }
  | { engine: 'model'; source: string; target: string; steps: Array<{ model: string; token: string }>; download: number }

/** Portuguese out of the ROMANCE model needs a variant token; Brazil's unless the browser says Portugal. */
function romanceToken(target: string): string {
  if (target !== 'pt') return ''
  return browserTags().some((t) => /^pt-pt$/i.test(t)) ? '>>pt_PT<<' : '>>pt_BR<<'
}

function modelSteps(source: string, target: string): Array<{ model: string; token: string }> | null {
  const to = (lang: string) => (Object.hasOwn(FROM_EN, lang) ? { model: FROM_EN[lang], token: FROM_EN[lang].endsWith('-ROMANCE') ? romanceToken(lang) : '' } : null)
  const from = (lang: string) => (Object.hasOwn(TO_EN, lang) ? { model: TO_EN[lang], token: '' } : null)
  if (source === target) return null
  if (source === 'en') return to(target) && [to(target)!]
  if (target === 'en') return from(source) && [from(source)!]
  const a = from(source)
  const b = to(target)
  return a && b ? [a, b] : null
}

/** Bytes still to download for `model`: zero when every pinned file is in the cache at its
 *  pinned size. The worker also checks the digest and refuses to fetch without consent
 *  (mt.worker.ts), so a stored copy that fails it ends in the dialog, not a silent download. */
async function missingBytes(model: string): Promise<number> {
  try {
    const cache = await caches.open(MT_CACHE)
    let missing = 0
    for (const [path, [size]] of Object.entries(FILES[model] ?? {})) {
      const hit = await cache.match(`https://huggingface.co/${model}/resolve/main/${path}`)
      if ((await hit?.blob().catch(() => null))?.size !== size) missing += size
    }
    return missing
  } catch {
    return modelBytes(model)
  }
}

/** How `source` can become `target` here, or null when it cannot. */
export async function planTranslation(source: string, target: string): Promise<Plan | null> {
  if (source === target) return null
  const T = api.Translator
  if (T) {
    const state = await T.availability({ sourceLanguage: source, targetLanguage: target }).catch((): Availability => 'unavailable')
    if (state !== 'unavailable') return { engine: 'builtin', source, target, state }
  }
  const steps = modelSteps(source, target)
  if (!steps) return null
  let download = 0
  for (const s of steps) download += await missingBytes(s.model)
  return { engine: 'model', source, target, steps, download }
}

// One built-in translator per pair for the page's life; Chrome keeps one service for them.
const builtins = new Map<string, Promise<BuiltinTranslator>>()

/**
 * Start the browser's translator for a pair. Call it synchronously from the click that asked
 * for it: creating one whose language pack is not on the device needs the click's
 * activation, which Chrome ends 5 s after the click and any await before this call spends.
 */
export function createBuiltin(source: string, target: string, onProgress: (loaded: number) => void): Promise<BuiltinTranslator> {
  const key = `${source}>${target}`
  const had = builtins.get(key)
  if (had) return had
  const made = api.Translator!.create({
    sourceLanguage: source,
    targetLanguage: target,
    monitor: (m) => m.addEventListener('downloadprogress', (e) => onProgress((e as ProgressEvent).loaded)),
  })
  builtins.set(key, made)
  made.catch(() => builtins.delete(key))
  return made
}

let worker: Worker | null = null
let reqSeq = 0
let idleTimer = 0
const IDLE_DISPOSE_MS = 120_000
/** Requests the worker has not answered yet, so a worker that fails can fail them all. */
const pending = new Map<number, (e: Error) => void>()

/** The worker refused to fetch a model file nobody consented to download (mt.worker.ts). */
const NEEDS_DOWNLOAD = 'needs-download'

function mtWorker(): Worker {
  window.clearTimeout(idleTimer)
  if (worker) return worker
  const w = new Worker(new URL('../workers/mt.worker.ts', import.meta.url), { type: 'module' })
  // A worker that fails to load (its chunk gone after a deploy) or dies posts nothing, so
  // every request on it would wait for good and later ones would be sent to it as well.
  const broken = () => {
    if (worker === w) worker = null
    w.terminate()
    for (const reject of pending.values()) reject(new Error(t('the translation worker stopped')))
    pending.clear()
  }
  w.addEventListener('error', broken)
  w.addEventListener('messageerror', broken)
  worker = w
  return w
}

function runModel(model: string, token: string, texts: string[], download: boolean, onStatus: (s: string) => void): Promise<string[]> {
  const id = ++reqSeq
  const w = mtWorker()
  return new Promise<string[]>((resolve, reject) => {
    const done = () => {
      w.removeEventListener('message', onMsg)
      pending.delete(id)
    }
    const onMsg = (e: MessageEvent) => {
      const m = e.data
      if (m.id !== id) return
      // The worker has no catalog: it names the step and the text is worded here.
      if (m.type === 'status') onStatus(m.step === 'translate' ? t('Translating {done}/{total}...', { done: m.done, total: m.total }) : t('Loading the translation model...'))
      else if (m.type === 'progress') {
        if (m.data?.status === 'progress' && typeof m.data.progress === 'number') onStatus(t('Downloading the translation model... {pct}%', { pct: Math.round(m.data.progress) }))
      } else if (m.type === 'result' || m.type === 'error') {
        done()
        if (m.type === 'result' && Array.isArray(m.texts)) resolve(m.texts.map((s: unknown) => (typeof s === 'string' ? s : '')))
        else reject(new Error(m.message ?? t('translation failed')))
      }
    }
    pending.set(id, (e) => {
      done()
      reject(e)
    })
    w.addEventListener('message', onMsg)
    w.postMessage({ id, model, token, texts, download })
  }).finally(() => {
    if (pending.size > 0) return
    window.clearTimeout(idleTimer)
    idleTimer = window.setTimeout(() => {
      if (pending.size > 0) return
      worker?.terminate()
      worker = null
    }, IDLE_DISPOSE_MS)
  })
}

const mb = (bytes: number) => new Intl.NumberFormat(locale(), { style: 'unit', unit: 'megabyte' }).format(Math.max(1, Math.round(bytes / 1e6)))

/** Translate with the pinned models, after consent for anything not yet downloaded. Rejects
 *  with NEEDS_DOWNLOAD when a file turned out to be missing or damaged after all. */
async function translateWithModels(plan: Extract<Plan, { engine: 'model' }>, texts: string[], onStatus: (s: string) => void): Promise<string[] | null> {
  const download = plan.download > 0
  if (download) {
    const ok = await consent({
      title: t('Download translation model'),
      permissions: [
        plan.steps.length > 1
          ? t('Download two OPUS-MT models (through English) from huggingface.co: {size}, cached after the first use', { size: mb(plan.download) })
          : t('Download an OPUS-MT model from huggingface.co: {size}, cached after the first use', { size: mb(plan.download) }),
        t('Translate fully on your device; the text is not sent anywhere'),
      ],
      runLabel: t('Download & translate'),
    })
    if (!ok) return null
  }
  let cur = texts
  for (const s of plan.steps) cur = await runModel(s.model, s.token, cur, download, onStatus)
  return cur
}

// ---------------------------------------------------------------------------------------
// UI

/** Remove the translation shown for `out`, before its text is replaced. */
export function dropTranslation(out: HTMLElement): void {
  const next = out.nextElementSibling
  if (next?.classList.contains('translation')) next.remove()
  out.removeAttribute('lang')
}

/**
 * Offer a translation of `text`, the OCR output shown in `out`, right after it. Sets the
 * detected language on `out` (screen readers, the browser's own translate-selection) and
 * renders nothing when the text needs no translation or cannot be translated here.
 */
export async function attachTranslation(out: HTMLElement, text: string, ocrConfidence: number): Promise<void> {
  dropTranslation(out)
  const mode = await getTranslateMode()
  if (mode === 'off' || ocrConfidence < MIN_OCR_CONFIDENCE) return
  const found = await detectLanguage(text).catch(() => null)
  if (!found) return
  out.setAttribute('lang', found.lang)
  const own = ownLanguages()
  // Unsure between a foreign language and one the user reads: leave it.
  if (own.has(found.lang) || (found.runnerUp && own.has(found.runnerUp))) return
  const target = targetLanguage()
  let plan = await planTranslation(found.lang, target)
  if (!plan || !out.isConnected) return

  const parts = units(text)
  const from = languageName(found.lang)
  const to = languageName(target)
  const status = el('span', { class: 'muted small' })
  const result = el('pre', { class: 'translation-out hidden', lang: target })
  const copy = copyButton(() => textOf(result), undefined, t('Copy translation'))
  copy.classList.add('hidden')
  const head = el('div', { class: 'row small translation-head' }, [status, copy])
  const block = el('div', { class: 'translation', role: 'group', 'aria-label': t('Translation into {language}', { language: to }) }, [head, result])
  out.after(block)

  const show = (texts: string[], engine: string) => {
    result.textContent = rebuild(parts, texts)
    result.classList.remove('hidden')
    copy.classList.remove('hidden')
    status.textContent = t('Translated from {language} on this device ({engine})', { language: from, engine })
  }
  const fail = (e: unknown) => {
    status.textContent = t('Translation failed: {message}', { message: workerError(String((e as Error)?.message ?? e)) })
  }

  const runBuiltin = (translator: Promise<BuiltinTranslator>) =>
    translator
      .then(async (tr) => {
        status.textContent = t('Translating from {language}...', { language: from })
        const texts: string[] = []
        for (const u of parts) texts.push(await tr.translate(u.text))
        show(texts, t('browser'))
      })
      .catch(fail)

  const runModels = (p: Extract<Plan, { engine: 'model' }>) =>
    translateWithModels(
      p,
      parts.map((u) => u.text),
      (s) => (status.textContent = s),
    )
      .then((texts) => {
        if (texts) show(texts, 'OPUS-MT')
        else offer()
      })
      .catch(async (e: unknown) => {
        if ((e as Error)?.message !== NEEDS_DOWNLOAD) return fail(e)
        // A cached file was missing or failed its digest: ask, with the size it really takes.
        const again = await planTranslation(p.source, p.target)
        if (again?.engine !== 'model') return fail(e)
        // The worker drops a copy that fails its digest, so the size is known again; should
        // it still read as cached, the dialog names the whole model rather than nothing.
        plan = again.download > 0 ? again : { ...again, download: again.steps.reduce((n, st) => n + modelBytes(st.model), 0) }
        offer()
      })

  const ready = found.confident && (plan.engine === 'builtin' ? plan.state === 'available' : plan.download === 0)
  function offer() {
    const note =
      plan!.engine === 'builtin'
        ? plan!.state === 'available'
          ? ''
          : t('The browser downloads the language pack once.')
        : plan!.download > 0
          ? t('Downloads {size} once.', { size: mb(plan!.download) })
          : ''
    const go = button(
      t('Translate from {language}', { language: from }),
      () => {
        go.remove()
        status.textContent = t('Starting...')
        if (plan!.engine === 'builtin') {
          // Synchronously, inside the click (createBuiltin).
          void runBuiltin(
            createBuiltin(plan!.source, plan!.target, (loaded) => (status.textContent = t('Downloading the language pack... {pct}%', { pct: Math.round(loaded * 100) }))),
          )
        } else void runModels(plan!)
      },
      'ghost',
      t('Translate this text into {language} on this device', { language: to }),
    )
    status.textContent = note
    head.prepend(go)
  }
  if (mode === 'auto' && ready) {
    status.textContent = t('Translating from {language}...', { language: from })
    if (plan.engine === 'builtin') void runBuiltin(createBuiltin(plan.source, plan.target, () => {}))
    else void runModels(plan)
  } else offer()
}
