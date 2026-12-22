import { Circle, CircleStop } from 'lucide'
import { locale, t } from '../../core/i18n'
import { getItem, setItem } from '../../core/store'
import { holdUpdateWhile } from '../../core/update-hold'
import { workerError } from '../../core/worker-error'
import { icon } from '../../shell/icons'
import type { ToolContext, ToolModule } from '../../shell/registry'
import { button, consent, el, setLabel, toast } from '../../shell/ui'

// Speech-to-text (ARCHITECTURE section 4.3). Files and mic recordings transcribe
// on-device via Whisper, running transformers.js in a worker. Audio is decoded and
// resampled to 16 kHz mono with the Web Audio API. There is no ffmpeg yet, so video may
// fail until that add-on lands. The live path uses the browser SpeechRecognition service
// and is opt-in and warned, because it sends audio to a third party.

// Download sizes are the pinned files' total (stt-assets.ts FILES).
const MODELS = [
  { id: 'Xenova/whisper-base', label: () => t('whisper-base: balanced, 80 MB') },
  { id: 'Xenova/whisper-small', label: () => t('whisper-small: most accurate, slower, 252 MB') },
  { id: 'Xenova/whisper-tiny', label: () => t('whisper-tiny: fastest, least accurate, 44 MB') },
]
const DEFAULT_MODEL = 'Xenova/whisper-base'
/** The model last picked in an STT card, also used for audio pasted on the feed. */
async function chosenModel(): Promise<string> {
  const v = await getItem<string>('stt-model').catch(() => undefined)
  return MODELS.some((m) => m.id === v) ? (v as string) : DEFAULT_MODEL
}

export interface Transcript {
  text: string
  model: string
  /** Whisper language code, e.g. 'pt'. */
  language: string | null
  /** True when the language was detected rather than chosen. */
  detected: boolean
}

/** A language's name in the page's language, as it reads inside a sentence ("Portuguese",
 *  "português"). */
function displayName(code: string): string {
  try {
    return new Intl.DisplayNames([locale()], { type: 'language' }).of(code) ?? code
  } catch {
    return code
  }
}

/** "Portuguese", from a Whisper code, for the line under a transcript. */
export function languageName(code: string | null): string {
  if (!code) return ''
  // A language chosen by hand comes back as Whisper's name for it ('portuguese').
  const named = LANGS.find((l) => l.v === code)
  return displayName(named ? named.bcp.split('-')[0] : code)
}

// Whisper's name for each language, and the tag the live (cloud) path asks the browser for.
// `label` is the name as a list shows it, read when rendered so it is in the page's language.
export const LANGS: Array<{ v: string; label: string; bcp: string }> = [
  {
    v: '',
    bcp: 'en-US',
    get label() {
      return t('Auto-detect')
    },
  },
  ...(
    [
      ['english', 'en-US'],
      ['portuguese', 'pt-BR'],
      ['spanish', 'es-ES'],
      ['french', 'fr-FR'],
      ['german', 'de-DE'],
      ['italian', 'it-IT'],
      ['dutch', 'nl-NL'],
      ['polish', 'pl-PL'],
      ['russian', 'ru-RU'],
      ['turkish', 'tr-TR'],
      ['japanese', 'ja-JP'],
      ['chinese', 'zh-CN'],
      ['korean', 'ko-KR'],
      ['hindi', 'hi-IN'],
      ['arabic', 'ar-SA'],
    ] as const
  ).map(([v, bcp]) => ({
    v,
    bcp,
    get label() {
      const name = displayName(bcp.split('-')[0])
      return name.charAt(0).toLocaleUpperCase(locale()) + name.slice(1)
    },
  })),
]
export const MODEL_SMALL = 'Xenova/whisper-small'
export const modelLabel = (id: string): string => id.replace(/^Xenova\//, '')

// The Whisper worker is one shared instance, because loading the model twice would double
// the memory and the download. Requests are routed by monotonic `reqSeq` id, so several
// cards can share it safely. Teardown is per-card, keyed by container, and refcounted so
// closing one card never terminates a worker another card is still using.
let worker: Worker | null = null
let consented = false
let liveInstances = 0
const cleanups = new WeakMap<HTMLElement, () => void>()
let reqSeq = 0

function getWorker(): Worker {
  window.clearTimeout(idleTimer)
  worker ??= new Worker(new URL('../../workers/stt.worker.ts', import.meta.url), { type: 'module' })
  return worker
}

/** The model download is asked for once per page, from whichever place first needs it. */
async function askConsent(): Promise<boolean> {
  if (consented) return true
  consented = await consent({
    title: t('Download speech model'),
    permissions: [
      t('Download a Whisper model from huggingface.co (44 to 252 MB, depending on the model chosen in Speech to text), cached after the first use'),
      t('Run speech-to-text fully on your device'),
    ],
    runLabel: t('Download & transcribe'),
  })
  return consented
}

// Audio pasted or dropped on the feed (a voice note) is transcribed here too, with no STT
// card open. The worker then outlives the run for a while, since the next voice note
// usually follows and loading the model again costs seconds, and is freed once idle.
const IDLE_DISPOSE_MS = 120_000
let feedRuns = 0
let idleTimer = 0
let releaseFeedHold: (() => void) | null = null

function disposeWhenIdle(): void {
  window.clearTimeout(idleTimer)
  idleTimer = window.setTimeout(() => {
    if (feedRuns > 0 || liveInstances > 0) return
    worker?.terminate()
    worker = null
  }, IDLE_DISPOSE_MS)
}

/** Transcribe an audio file from the feed. Resolves null when the model download is
 *  declined; rejects when the file holds no audio the browser can decode. */
export async function transcribeFile(blob: Blob, onStatus: (s: string) => void, opts: { model?: string; language?: string } = {}): Promise<Transcript | null> {
  if (!(await askConsent())) return null
  feedRuns++
  // A reload would drop the transcript being made, so an update waits for it.
  releaseFeedHold ??= holdUpdateWhile(() => feedRuns > 0)
  try {
    onStatus(t('Decoding audio...'))
    let audio: Float32Array
    try {
      audio = await decodeToMono16k(blob)
    } catch {
      throw new Error(t('this browser cannot read the audio in this file'))
    }
    const model = opts.model && MODELS.some((m) => m.id === opts.model) ? opts.model : await chosenModel()
    const res = await transcribe(audio, model, opts.language ?? '', onStatus) // '' = detect the language
    return { ...res, text: res.text.trim() }
  } finally {
    if (--feedRuns === 0) {
      releaseFeedHold?.()
      releaseFeedHold = null
      if (liveInstances === 0) disposeWhenIdle()
    }
  }
}

async function decodeToMono16k(file: Blob): Promise<Float32Array> {
  const arrayBuf = await file.arrayBuffer()
  const ctx = new AudioContext()
  let decoded: AudioBuffer
  try {
    decoded = await ctx.decodeAudioData(arrayBuf)
  } finally {
    await ctx.close()
  }
  const rate = 16000
  const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * rate)), rate)
  const source = offline.createBufferSource()
  source.buffer = decoded
  source.connect(offline.destination)
  source.start(0)
  const rendered = await offline.startRendering()
  return rendered.getChannelData(0).slice()
}

// The worker has no catalog: it names the step and the text is worded here.
const STEPS: Record<string, () => string> = {
  load: () => t('Loading model. First run downloads and caches it...'),
  detect: () => t('Detecting the language...'),
  transcribe: () => t('Transcribing...'),
}

function transcribe(audio: Float32Array, model: string, language: string, onStatus: (s: string) => void): Promise<Transcript> {
  const id = ++reqSeq
  return new Promise((resolve, reject) => {
    const w = getWorker()
    const onMsg = (e: MessageEvent) => {
      const m = e.data
      if (m.id !== id) return // a different in-flight request
      if (m.type === 'status') onStatus(STEPS[m.step]?.() ?? m.text)
      else if (m.type === 'progress') {
        if (m.data?.status === 'progress' && typeof m.data.progress === 'number') {
          const pct = Math.round(m.data.progress)
          onStatus(m.data.file ? t('Downloading {file}... {pct}%', { file: m.data.file, pct }) : t('Downloading model... {pct}%', { pct }))
        }
      } else if (m.type === 'result') {
        w.removeEventListener('message', onMsg)
        resolve({ text: typeof m.text === 'string' ? m.text : '', model, language: typeof m.language === 'string' ? m.language : null, detected: m.detected === true })
      } else if (m.type === 'error') {
        w.removeEventListener('message', onMsg)
        reject(new Error(m.message))
      }
    }
    w.addEventListener('message', onMsg)
    w.postMessage({ id, audio, model, language })
  })
}

const tool: ToolModule = {
  activate(container: HTMLElement, ctx: ToolContext) {
    liveInstances++
    let torn = false // set on deactivate; teardown must not transcribe or respawn the worker
    const modelSel = el('select') as HTMLSelectElement
    modelSel.append(...MODELS.map((m) => el('option', { value: m.id, text: m.label() })))
    void chosenModel().then((m) => (modelSel.value = m))
    modelSel.addEventListener('change', () => void setItem('stt-model', modelSel.value).catch(() => {}))
    const langSel = el('select') as HTMLSelectElement
    langSel.append(...LANGS.map((l) => el('option', { value: l.v, text: l.label })))

    const fileInput = el('input', { type: 'file', accept: 'audio/*,video/*' }) as HTMLInputElement
    const status = el('div', { class: 'muted' })
    const out = el('pre', { text: '' })

    const ensureConsent = askConsent

    let transcribing = 0
    const runAudio = async (blob: Blob, append: boolean) => {
      if (torn) return // deactivated before or while this fired, so never respawn or prompt
      if (!(await ensureConsent())) return
      status.textContent = t('Decoding audio...')
      transcribing++
      try {
        let audio: Float32Array
        try {
          audio = await decodeToMono16k(blob)
        } catch {
          // The browser decodes the audio track of common video files (MP4, WebM) as well;
          // what it cannot read, nothing here can.
          status.textContent = t('Could not read audio from this file. Try an audio file or an MP4 or WebM video.')
          return
        }
        if (torn) return // closed while decoding: transcribing now would respawn the worker
        const res = await transcribe(audio, modelSel.value, langSel.value, (s) => {
          status.textContent = s
        })
        const clean = res.text.trim() || t('(no speech detected)')
        out.textContent = append && out.textContent ? `${out.textContent}\n${clean}` : clean
        status.textContent = res.detected && res.language ? t('Done. Detected language: {language}.', { language: languageName(res.language) }) : t('Done.')
      } catch (e) {
        status.textContent = t('Failed: {message}', { message: workerError((e as Error).message) })
      } finally {
        transcribing--
      }
    }

    const runFile = () => {
      const f = fileInput.files?.[0]
      if (!f) {
        toast(t('Choose an audio/video file'))
        return
      }
      void runAudio(f, false)
    }

    // --- Private mic recording, transcribed by Whisper ---
    let recorder: MediaRecorder | null = null
    let chunks: Blob[] = []
    // Set while the mic permission prompt is up. A second click then would start a second
    // recorder whose stream nothing could stop, and a card closed meanwhile has no Stop.
    let arming = false
    const recBtn = button([icon(Circle, 'rec'), t('Record')], () => void toggleRecord(), 'ghost', t('Record the mic, transcribe on-device'))
    async function toggleRecord() {
      if (recorder && recorder.state === 'recording') {
        recorder.stop()
        return
      }
      if (arming) return
      arming = true
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
        if (torn) {
          stream.getTracks().forEach((t) => t.stop())
          return
        }
        chunks = []
        recorder = new MediaRecorder(stream)
        recorder.ondataavailable = (ev) => {
          if (ev.data.size) chunks.push(ev.data)
        }
        recorder.onstop = () => {
          stream.getTracks().forEach((t) => t.stop())
          setLabel(recBtn, [icon(Circle, 'rec'), t('Record')])
          if (torn) return // stopped by teardown rather than by a click, so do not transcribe
          const blob = new Blob(chunks, { type: chunks[0]?.type || 'audio/webm' })
          void runAudio(blob, true)
        }
        recorder.start()
        setLabel(recBtn, [icon(CircleStop), t('Stop & transcribe')])
      } catch {
        toast(t('Microphone blocked'))
      } finally {
        arming = false
      }
    }

    // --- Opt-in live cloud transcription via Web Speech ---
    const SR = window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown }
    const SpeechRec = (SR.SpeechRecognition ?? SR.webkitSpeechRecognition) as (new () => SpeechRecognitionLike) | undefined
    let recognition: SpeechRecognitionLike | null = null
    const liveBtn = button(t('Live (cloud)'), toggleLive, 'ghost', t('Real-time via the browser speech service, which sends audio to a third party'))
    function toggleLive() {
      if (recognition) {
        recognition.stop()
        return
      }
      if (!SpeechRec) {
        toast(t('Live recognition not supported here'))
        return
      }
      if (!confirm(t('Live transcription uses your browser speech service, which sends audio to a third party such as Google on Chrome. Continue?'))) return
      const r = new SpeechRec()
      recognition = r
      r.continuous = true
      r.interimResults = true
      // Web Speech does not detect the language: Auto-detect asks for the browser's own.
      r.lang = langSel.value ? (LANGS.find((l) => l.v === langSel.value) ?? LANGS[0]).bcp : navigator.language || locale()
      let finalText = out.textContent ?? ''
      r.onresult = (ev) => {
        let interim = ''
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const res = ev.results[i]
          if (res.isFinal) finalText += res[0].transcript
          else interim += res[0].transcript
        }
        out.textContent = finalText + interim
      }
      r.onend = () => {
        recognition = null
        liveBtn.textContent = t('Live (cloud)')
      }
      r.onerror = () => toast(t('Live recognition error'))
      r.start()
      setLabel(liveBtn, [icon(CircleStop), t('Stop live')])
    }

    const copy = async () => {
      try {
        await ctx.clipboard.write(out.textContent ?? '')
        toast(t('Copied'))
      } catch {
        toast(t('Copy blocked'))
      }
    }

    container.append(
      el('div', { class: 'row' }, [
        el('label', { class: 'row' }, [el('span', { text: t('Model') }), modelSel]),
        el('label', { class: 'row' }, [el('span', { text: t('Language') }), langSel]),
      ]),
      el('div', { class: 'row gap' }, [fileInput, button(t('Transcribe file'), runFile, 'primary', t('Transcribe the chosen file on-device'))]),
      el('div', { class: 'row gap' }, [recBtn, liveBtn, button(t('Copy'), copy, 'ghost', t('Copy the transcript'))]),
      el('p', {
        class: 'muted',
        text: t('Files and recordings transcribe privately on your device with Whisper. Live (cloud) uses the browser speech service and sends audio to a third party.'),
      }),
      status,
      out,
    )

    // A dictation being recorded, heard or transcribed is lost to a reload, so an update
    // waits for it. Transcribing after Stop can take minutes on a first model download.
    const releaseUpdate = holdUpdateWhile(() => recorder?.state === 'recording' || recognition !== null || transcribing > 0)
    cleanups.set(container, () => {
      releaseUpdate()
      torn = true
      try {
        recognition?.stop()
      } catch {
        /* ignore */
      }
      try {
        if (recorder?.state === 'recording') recorder.stop()
      } catch {
        /* ignore */
      }
    })
  },

  deactivate(container: HTMLElement) {
    cleanups.get(container)?.()
    cleanups.delete(container)
    // Only terminate the shared worker when the last card closes, and not under a feed
    // transcription still running; that one frees it once idle.
    if (--liveInstances <= 0) {
      liveInstances = 0
      if (feedRuns > 0) return
      worker?.terminate()
      worker = null
    }
  },
}

// Minimal structural type for the Web Speech API, which lib.dom does not type across engines.
interface SpeechRecognitionLike {
  continuous: boolean
  interimResults: boolean
  lang: string
  onresult: ((ev: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null
  onend: (() => void) | null
  onerror: (() => void) | null
  start(): void
  stop(): void
}

export default tool
