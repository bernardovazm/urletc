import { delMany } from 'idb-keyval'
import { createWorker, OEM, PSM } from 'tesseract.js'
import { t } from '../../core/i18n'
import type { ToolContext, ToolModule } from '../../shell/registry'
import { textOf } from '../../shell/codes'
import { button, copyButton, el, toast } from '../../shell/ui'
import { prepareForOcr } from './preprocess'

/** Offer a translation under `out` when the text is in a language the browser does not
 *  list (src/tools/translate.ts, loaded only when there is text). */
export function offerTranslation(out: HTMLElement, text: string, confidence: number): void {
  const next = out.nextElementSibling
  if (next?.classList.contains('translation')) next.remove() // from an earlier reading
  if (!text) return
  void import('../translate').then((m) => m.attachTranslation(out, text, confidence)).catch(() => {})
}

// Tesseract.js v7, fully self-hosted core + worker (see public/tesseract/), so the
// strict CSP keeps script-src 'self'. Only the language data is fetched from a CDN
// (allowed in connect-src) on first use, checked against a pinned SHA-256 and cached by the
// worker shim (public/tesseract/worker-tt.js).

// The Tesseract worker is a shared singleton, since loading its WASM core twice is
// wasteful, and is reached from this tool's cards and from the clipboard tool's inline OCR.
// `inFlight` guards teardown so closing one consumer cannot terminate a recognition another
// is running, and `liveCards` refcounts this tool's cards so closing the last one frees the
// heap at once. An open card does not keep it past the idle timeout.
let workerPromise: ReturnType<typeof createWorker> | null = null
let progressCb: ((p: number) => void) | null = null
let inFlight = 0
let liveCards = 0
// The worker is also started by the clipboard card and the feed with no OCR card open, and
// a dispose skipped while a recognition ran was never retried, so the WASM heap stayed for
// the page's life. With no card holding it, it is freed once idle this long.
const IDLE_DISPOSE_MS = 60_000
let idleTimer = 0
function disposeWhenIdle(): void {
  window.clearTimeout(idleTimer)
  idleTimer = window.setTimeout(() => {
    if (inFlight === 0) void disposeOcr()
  }, IDLE_DISPOSE_MS)
}

/** Traineddata to load, from the browser's own languages.
 *
 *  English alone read a Portuguese page as "instrucGes" for "instrucoes" and dropped every
 *  accent, because the accented forms are not in the English character set. Tesseract
 *  accepts several languages at once ("eng+por") and picks per word, so adding the browser
 *  language costs one more traineddata download on first use and nothing in accuracy for
 *  the English it already got right. English stays in the list because interface chrome,
 *  URLs and error strings are usually English even on a translated page.
 *
 *  Only languages with a fast traineddata on the configured CDN are offered, and the result
 *  is capped, because every extra language slows recognition and widens the character set,
 *  which costs accuracy on short strings like a hostname. */
const LANG_BY_PREFIX: Record<string, string> = {
  pt: 'por',
  es: 'spa',
  fr: 'fra',
  de: 'deu',
  it: 'ita',
  nl: 'nld',
  pl: 'pol',
  ru: 'rus',
  tr: 'tur',
  id: 'ind',
  vi: 'vie',
}

export function ocrLanguages(langs: readonly string[] = navigator.languages ?? [navigator.language]): string {
  const out = ['eng']
  for (const raw of langs) {
    const hit = LANG_BY_PREFIX[(raw ?? '').toLowerCase().split('-')[0]]
    if (hit && !out.includes(hit)) out.push(hit)
    if (out.length === 2) break // one extra language only
  }
  return out.join('+')
}

// What the library cached in IndexedDB before the shim took over: the decompressed files,
// unchecked, under the default idb-keyval store. Nothing reads them now.
async function dropLegacyLanguageCache(): Promise<void> {
  if (!(await indexedDB.databases?.())?.some((d) => d.name === 'keyval-store')) return
  const langs = ['eng', ...Object.values(LANG_BY_PREFIX)]
  await delMany(langs.map((l) => `./${l}.traineddata`))
}

function getWorker(): ReturnType<typeof createWorker> {
  if (workerPromise) return workerPromise
  void dropLegacyLanguageCache().catch(() => {})
  // A failed traineddata download (offline, a blocked CDN) rejects its job inside
  // tesseract.js, which swallows it and never settles the promise createWorker returned, so
  // the cached promise would hang every later recognition until a reload. errorHandler is
  // the only signal of that failure. The Worker is only handed out once init succeeds, so it
  // is caught as it is constructed, synchronously inside the createWorker call, to be
  // terminated on failure rather than left holding its WASM heap.
  let fail: (e: Error) => void = () => {}
  const failed = new Promise<never>((_, reject) => {
    fail = reject
  })
  const NativeWorker = globalThis.Worker
  let spawned: Worker | null = null
  globalThis.Worker = class extends NativeWorker {
    constructor(...args: ConstructorParameters<typeof Worker>) {
      super(...args)
      spawned = this // eslint-disable-line @typescript-eslint/no-this-alias
    }
  }
  let created: ReturnType<typeof createWorker>
  try {
    created = createWorker(ocrLanguages(), OEM.LSTM_ONLY, {
      // Points at our shim rather than the vendored worker. A worker has its own Trusted
      // Types context, so the policy installed by the page does not cover its importScripts
      // call.
      workerPath: '/tesseract/worker-tt.js',
      // Load that shim by URL instead of the library's default of fetching it and wrapping
      // it in a blob: worker. Inside a blob worker `self.location` is the opaque blob URL, so
      // the shim cannot resolve the sibling script it needs to import.
      workerBlobURL: false,
      corePath: '/tesseract',
      // The shim pins every language under this path. The library's IndexedDB cache would
      // hand tesseract a decompressed copy no digest covers, so the shim caches instead.
      langPath: 'https://tessdata.projectnaptha.com/4.0.0_fast',
      cacheMethod: 'none',
      logger: (m) => {
        if (m.status === 'recognizing text') progressCb?.(m.progress)
      },
      errorHandler: (e: unknown) => fail(new Error(String(e))),
    })
  } finally {
    globalThis.Worker = NativeWorker
  }
  workerPromise = Promise.race([created, failed])
    .then(async (w) => {
      // Page segmentation mode moves accuracy more than any filter on the inputs this tool
      // gets. The default AUTO (PSM 3) runs full layout analysis and scored worst of every
      // mode measured on a browser screenshot. SPARSE_TEXT finds text wherever it sits
      // without ordering it into a single page flow, which suits a screenshot of chrome,
      // page, toast and button, and it was the only mode that kept the period in a small
      // dotted hostname (SINGLE_BLOCK scores marginally higher character accuracy on that
      // image and still drops the period). A dense body-copy fixture, the case sparse mode is
      // supposed to handle badly, scores 1.000 under it. `user_defined_dpi` and
      // `preserve_interword_spaces` were measured and changed no output on any fixture, so
      // neither is set.
      await w.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT })
      return w
    })
    .catch((e: unknown) => {
      ;(spawned as Worker | null)?.terminate()
      workerPromise = null // the next recognition retries from scratch
      throw e
    })
  return workerPromise
}

export interface OcrResult {
  text: string
  /** Tesseract's mean word confidence, 0 to 100, for the reading returned. */
  confidence: number
}

/** First passes at or above this mean confidence are kept as they are. Every screenshot in
 *  the fixture set that read correctly scored 74 or more; the meme caption that read as
 *  noise scored 7. */
const RETRY_BELOW = 75
/** A masked reading replaces the first one only when it is this much more confident and
 *  keeps most of its confident text. A mask always drops the text of the other polarity,
 *  and on a screenshot that cost whole paragraphs at a similar confidence. */
const RETRY_MARGIN = 10
const RETRY_KEEP = 0.6
/** The first pass's share of the reported progress, the rest is the two masked retries. */
const FIRST_SHARE = 0.6

interface Reading {
  text: string
  confidence: number
  /** Letters and digits in words read at 70% or more, two characters or longer. */
  mass: number
}

async function read(worker: Awaited<ReturnType<typeof getWorker>>, image: Parameters<typeof worker.recognize>[0]): Promise<Reading> {
  const { data } = await worker.recognize(image, {}, { text: true, blocks: true })
  let mass = 0
  for (const block of data.blocks ?? [])
    for (const para of block.paragraphs)
      for (const line of para.lines)
        for (const word of line.words) {
          const n = word.text.replace(/[^\p{L}\p{N}]/gu, '').length
          if (word.confidence >= 70 && n >= 2) mass += n
        }
  return { text: data.text, confidence: data.confidence, mass }
}

export function recognizeImage(image: Blob | string, onProgress?: (p: number) => void): Promise<OcrResult> {
  if (typeof image === 'string') return recognize(image, onProgress)
  // The Clipboard card and the AI chat both want the text of a picture just pasted.
  const known = results.get(image)
  if (known) return known
  const result = recognize(image, onProgress)
  results.set(image, result)
  result.catch(() => results.delete(image))
  return result
}
const results = new WeakMap<Blob, Promise<OcrResult>>()

async function recognize(image: Blob | string, onProgress?: (p: number) => void): Promise<OcrResult> {
  inFlight++
  try {
    const worker = await getWorker()
    // Upscale and grayscale first. Preprocessing returns null if the bitmap cannot be
    // decoded, and a string source (a URL) is handed straight through, because every caller
    // in this app passes a Blob and fetching a URL here would break the no-auto-fetch rule.
    const prepared = typeof image === 'string' ? null : await prepareForOcr(image)
    progressCb = onProgress ? (p) => onProgress(p * FIRST_SHARE) : null
    const first = await read(worker, prepared ?? image)
    if (typeof image === 'string' || !prepared || first.confidence >= RETRY_BELOW) return { text: first.text, confidence: first.confidence }
    let best = first
    const modes = ['light', 'dark'] as const
    for (const [i, mode] of modes.entries()) {
      const masked = await prepareForOcr(image, mode)
      if (!masked) continue
      progressCb = onProgress ? (p) => onProgress(FIRST_SHARE + ((1 - FIRST_SHARE) * (i + p)) / modes.length) : null
      const r = await read(worker, masked)
      if (r.confidence >= first.confidence + RETRY_MARGIN && r.mass >= first.mass * RETRY_KEEP && r.confidence > best.confidence) best = r
    }
    return { text: best.text, confidence: best.confidence }
  } finally {
    if (--inFlight === 0) disposeWhenIdle()
  }
}

/** Free the OCR worker and WASM heap, which cannot shrink while alive. No-op while a
 *  recognition is in flight, since another card or the clipboard tool may still need it. */
export async function disposeOcr(): Promise<void> {
  if (inFlight > 0 || !workerPromise) return
  const w = await workerPromise.catch(() => null)
  if (!w) return // init failed and already cleaned up after itself
  await w.terminate()
  workerPromise = null
  progressCb = null
}

const tool: ToolModule = {
  activate(container: HTMLElement, ctx: ToolContext) {
    liveCards++
    window.clearTimeout(idleTimer)
    const file = el('input', { type: 'file', accept: 'image/*' }) as HTMLInputElement
    const status = el('div', { class: 'muted' })
    // Hidden until it has an image: an img with no src draws the broken-image icon.
    const preview = el('img', { class: 'preview hidden', alt: t('OCR input preview') }) as HTMLImageElement
    const out = el('pre', { class: 'muted', text: t('extracted text') })
    let previewUrl = ''

    const run = async (src: Blob) => {
      if (previewUrl) URL.revokeObjectURL(previewUrl) // drop a prior preview replaced before it loaded
      const url = URL.createObjectURL(src)
      previewUrl = url
      preview.src = url
      preview.classList.remove('hidden')
      preview.onload = () => URL.revokeObjectURL(url)
      preview.onerror = () => URL.revokeObjectURL(url) // decode failure would otherwise leak the URL
      status.textContent = t('Loading the OCR engine and language. The first run downloads the model.')
      try {
        const { text, confidence } = await recognizeImage(src, (p) => {
          status.textContent = t('Recognizing... {pct}%', { pct: Math.round(p * 100) })
        })
        const clean = text.trim()
        out.classList.remove('muted')
        out.textContent = clean || t('(no text found)')
        status.textContent = t('Done.')
        offerTranslation(out, clean, confidence)
      } catch (e) {
        status.textContent = t('OCR failed: {message}', { message: (e as Error).message })
      }
    }

    file.addEventListener('change', () => {
      const f = file.files?.[0]
      if (f) void run(f)
    })

    const fromClipboard = async () => {
      try {
        const items = await ctx.clipboard.read()
        for (const it of items) {
          const type = it.types.find((x) => x.startsWith('image/'))
          if (type) {
            void run(await it.getType(type))
            return
          }
        }
        toast(t('No image in clipboard'))
      } catch {
        toast(t('Clipboard image read blocked'))
      }
    }

    container.append(
      el('div', { class: 'row' }, [file, button(t('Use clipboard image'), () => void fromClipboard())]),
      status,
      preview,
      el('div', { class: 'row' }, [copyButton(() => textOf(out), ctx.clipboard.write, t('Copy text'))]),
      out,
    )
  },
  deactivate() {
    if (--liveCards > 0) return // another card is still open, so keep the worker warm
    liveCards = 0
    if (inFlight > 0) disposeWhenIdle()
    else void disposeOcr()
  },
}

export default tool
