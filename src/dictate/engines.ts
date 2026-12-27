// Where dictated speech becomes text (ARCHITECTURE 4.3, Dictation). Two engines with one shape:
//
// - The browser's SpeechRecognition: Chrome's sends audio to Google unless an on-device pack
//   is installed; Firefox's runs on the device only; Safari's goes to Apple. A session ends by
//   itself after seconds of silence (Chrome: 8 s before any speech, then 15 s), so it is
//   restarted at once, then with a growing pause, until the person stops or nothing has been
//   heard for two minutes. Text the service had not confirmed when a session ended is kept.
// - Whisper on this device (the Speech to text worker): the mic is cut into phrases at pauses
//   by an energy gate, and each phrase is transcribed in order, none dropped.

import { t } from '../core/i18n'
import { micDevice } from '../shell/mic'

export interface DictateError {
  code: string
  message: string
  fixes: Array<'retry' | 'whisper' | 'install'>
}

export interface EngineEvents {
  /** A confirmed piece of text, in order. */
  onFinal(text: string): void
  /** Words heard but not yet confirmed; '' clears them. */
  onInterim(text: string): void
  onState(state: 'listening' | 'paused' | 'stopped', detail?: string): void
  /** It stopped and cannot go on alone. */
  onError(e: DictateError): void
}

export interface Engine {
  start(): void
  stop(): void
  /** Phrases recorded and not yet transcribed (Whisper). */
  pending(): number
}

// ---------- the browser's own ----------

export interface Recognition {
  continuous: boolean
  interimResults: boolean
  lang: string
  processLocally?: boolean
  onresult: ((ev: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null
  onend: (() => void) | null
  onerror: ((ev: { error: string; message?: string }) => void) | null
  start(): void
  stop(): void
}
export type Availability = 'available' | 'downloadable' | 'downloading' | 'unavailable'
export interface RecognitionClass {
  new (): Recognition
  available?(o: { langs: string[]; processLocally: boolean }): Promise<Availability>
  install?(o: { langs: string[]; processLocally: boolean }): Promise<boolean>
}

export const recognitionClass = (): RecognitionClass | null => {
  const w = window as unknown as { SpeechRecognition?: RecognitionClass; webkitSpeechRecognition?: RecognitionClass }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

/** Whether the browser can recognise `lang` on the device and through its service. Where
 *  available() is missing (older Safari), the service is assumed. */
export async function nativeSupport(SR: RecognitionClass, lang: string): Promise<{ local: Availability; cloud: Availability }> {
  if (!SR.available) return { local: 'unavailable', cloud: 'available' }
  const ask = (processLocally: boolean) => SR.available!({ langs: [lang], processLocally }).catch((): Availability => 'unavailable')
  const [local, cloud] = await Promise.all([ask(true), ask(false)])
  return { local, cloud }
}

const PAUSE_MS = 120_000
const MAX_BACKOFF = 5_000

export function nativeEngine(SR: RecognitionClass, o: { lang: string; langName: string; local: boolean }, ev: EngineEvents): Engine {
  let want = false
  let rec: Recognition | null = null
  let backoff = 0
  let heard = 0
  let netFails = 0
  let fatal: DictateError | null = null
  let timer = 0

  const open = () => {
    const r = new SR()
    rec = r
    r.continuous = true
    r.interimResults = true
    r.lang = o.lang
    if ('processLocally' in r) r.processLocally = o.local
    let interim = ''
    const done = new Set<number>()
    r.onresult = (e) => {
      backoff = 0
      netFails = 0
      heard = Date.now()
      let next = ''
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i]
        if (!res.isFinal) next += res[0].transcript
        else if (!done.has(i)) {
          done.add(i)
          ev.onFinal(res[0].transcript)
        }
      }
      interim = next
      ev.onInterim(interim)
    }
    r.onerror = (e) => {
      const fail = (message: string, fixes: DictateError['fixes']) => (fatal = { code: e.error, message, fixes })
      switch (e.error) {
        // Silence and a restart are no failure in dictation.
        case 'no-speech':
        case 'aborted':
          return
        case 'network':
          if (++netFails >= 3) fail(t('The speech service cannot be reached. Check the connection, or dictate on this device with Whisper.'), ['retry', 'whisper'])
          return
        case 'not-allowed':
          if (/download/i.test(e.message ?? '')) fail(t('The browser has to download its speech model once (about 800 MB) to dictate on this device.'), ['install', 'whisper'])
          else fail(t('The microphone is blocked for this site. Allow it from the icon beside the address, then try again.'), ['retry'])
          return
        case 'audio-capture':
          fail(t('No microphone was found, or another app is using it.'), ['retry'])
          return
        case 'service-not-allowed':
          fail(
            o.local ? t('The on-device speech pack for {language} is not installed.', { language: o.langName }) : t('This browser does not allow its speech service here.'),
            o.local ? ['install', 'whisper'] : ['whisper'],
          )
          return
        case 'language-not-supported':
          fail(t('This browser does not recognize {language}.', { language: o.langName }), ['whisper'])
          return
        default:
          fail(t('Dictation stopped ({code}).', { code: e.error }), ['retry', 'whisper'])
      }
    }
    r.onend = () => {
      if (rec !== r) return
      rec = null
      // What the service had not confirmed yet is kept, as said.
      if (interim.trim()) ev.onFinal(interim)
      interim = ''
      ev.onInterim('')
      if (fatal) {
        want = false
        const f = fatal
        fatal = null
        return ev.onError(f)
      }
      if (!want) return ev.onState('stopped')
      if (Date.now() - heard > PAUSE_MS) {
        want = false
        return ev.onState('paused')
      }
      timer = window.setTimeout(open, backoff)
      backoff = backoff ? Math.min(backoff * 2, MAX_BACKOFF) : 250
    }
    try {
      r.start()
      ev.onState('listening')
    } catch (e) {
      rec = null
      want = false
      ev.onError({ code: 'start', message: t('Dictation could not start: {error}', { error: (e as Error).message }), fixes: ['retry'] })
    }
  }

  return {
    start() {
      want = true
      fatal = null
      backoff = 0
      netFails = 0
      heard = Date.now()
      clearTimeout(timer)
      if (!rec) open()
    },
    stop() {
      want = false
      clearTimeout(timer)
      if (rec) rec.stop()
      else ev.onState('stopped')
    },
    pending: () => 0,
  }
}

// ---------- Whisper on this device ----------

const BLOCK = 2048
const PRE_BLOCKS = 3 // about 0.4 s kept from before the voice starts
const END_SILENCE = 0.7 // s of quiet that ends a phrase
const MAX_PHRASE = 20 // s
const MIN_VOICE = 0.35 // s of voice for a phrase to count
const FLOOR_MIN = 0.008 // the RMS gate of captions.ts

/** Whisper writes sounds and one-letter noise for near-silence. */
const keepLine = (s: string) => s.length > 1 && !/^[[(].*[\])]$/s.test(s)

export function whisperEngine(o: { language: string }, ev: EngineEvents, status: (s: string) => void): Engine {
  let want = false
  let stream: MediaStream | null = null
  let ctx: AudioContext | null = null
  let node: ScriptProcessorNode | null = null
  const queue: Float32Array[] = []
  let working = false

  let floor = 0.003
  let speaking = false
  let voiced = 0
  let quiet = 0
  let pre: Float32Array[] = []
  let phrase: Float32Array[] = []

  const toPhrase = (blocks: Float32Array[], rate: number): Float32Array => {
    const all = new Float32Array(blocks.reduce((n, b) => n + b.length, 0))
    let at = 0
    for (const b of blocks) {
      all.set(b, at)
      at += b.length
    }
    if (rate === 16000) return all
    const k = rate / 16000
    const out = new Float32Array(Math.floor(all.length / k))
    for (let i = 0; i < out.length; i++) out[i] = all[Math.floor(i * k)]
    return out
  }

  const pump = async () => {
    if (working) return
    const next = queue.shift()
    if (!next) {
      if (!want && !speaking) ev.onState('stopped')
      return
    }
    working = true
    ev.onInterim(t('Transcribing…'))
    try {
      const { transcribePcm } = await import('../tools/stt/index')
      const res = await transcribePcm(next, status, { language: o.language })
      const text = res?.text.trim() ?? ''
      if (text && keepLine(text)) ev.onFinal(text)
    } catch (e) {
      status(t('Failed: {message}', { message: (e as Error).message }))
    } finally {
      working = false
      ev.onInterim(speaking ? '…' : '')
      void pump()
    }
  }

  const endPhrase = (rate: number) => {
    speaking = false
    if (voiced * (BLOCK / rate) >= MIN_VOICE) queue.push(toPhrase(phrase, rate))
    phrase = []
    voiced = 0
    quiet = 0
    if (!working) ev.onInterim('')
    void pump()
  }

  const hear = (buf: Float32Array, rate: number) => {
    let sum = 0
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i]
    const rms = Math.sqrt(sum / buf.length)
    const gate = Math.max(FLOOR_MIN, floor * 3)
    if (!speaking) {
      pre.push(buf)
      if (pre.length > PRE_BLOCKS) pre.shift()
      if (rms > gate) {
        speaking = true
        phrase = pre
        pre = []
        voiced = 1
        quiet = 0
        if (!working) ev.onInterim('…')
      } else floor = floor * 0.95 + rms * 0.05
      return
    }
    phrase.push(buf)
    if (rms > gate) {
      voiced++
      quiet = 0
    } else quiet++
    const secs = (n: number) => (n * BLOCK) / rate
    if (secs(quiet) >= END_SILENCE || secs(phrase.length) >= MAX_PHRASE) endPhrase(rate)
  }

  const release = () => {
    node?.disconnect()
    node = null
    stream?.getTracks().forEach((tr) => tr.stop())
    stream = null
    void ctx?.close().catch(() => {})
    ctx = null
  }

  return {
    start() {
      if (want) return
      want = true
      void (async () => {
        const { speechModelConsent } = await import('../tools/stt/index')
        if (!(await speechModelConsent())) {
          want = false
          return ev.onError({ code: 'declined', message: t('Whisper needs its model downloaded once to dictate on this device.'), fixes: ['retry'] })
        }
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: { ...(await micDevice()), echoCancellation: true, noiseSuppression: true, channelCount: 1 } })
        } catch (e) {
          want = false
          const blocked = (e as DOMException).name === 'NotAllowedError'
          return ev.onError({
            code: blocked ? 'not-allowed' : 'audio-capture',
            message: blocked
              ? t('The microphone is blocked for this site. Allow it from the icon beside the address, then try again.')
              : t('No microphone was found, or another app is using it.'),
            fixes: ['retry'],
          })
        }
        if (!want) return release()
        try {
          ctx = new AudioContext({ sampleRate: 16000 })
        } catch {
          ctx = new AudioContext()
        }
        const rate = ctx.sampleRate
        const src = ctx.createMediaStreamSource(stream)
        // ScriptProcessor rather than an AudioWorklet: a worklet's module would be one more
        // script URL for the Trusted Types policy, for blocks of 128 ms.
        node = ctx.createScriptProcessor(BLOCK, 1, 1)
        node.onaudioprocess = (e) => {
          if (want) hear(e.inputBuffer.getChannelData(0).slice(), rate)
        }
        src.connect(node)
        node.connect(ctx.destination)
        ev.onState('listening')
      })()
    },
    stop() {
      if (!want) return
      want = false
      if (speaking && ctx) endPhrase(ctx.sampleRate)
      release()
      if (!working && !queue.length) ev.onState('stopped')
    },
    pending: () => queue.length + (working ? 1 : 0),
  }
}
