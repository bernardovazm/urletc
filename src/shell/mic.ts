// The microphone on its way out: which one, and what is done to it before anybody hears it
// (ARCHITECTURE 5.9). Everything that sends a microphone opens it here, so the choice made in one
// place holds in all of them and a change is heard at once, with nothing published again.
//
// The browser's own noise reduction takes out a fan and leaves the keyboard. RNNoise
// (src/workers/voice-core.ts) leaves only the voice, so it is what a computer starts with; a phone
// starts with its own, which its maker tuned to its microphones.

import { calls, url as voiceModelUrl } from 'virtual:voice-model'
import { getItem, setItem } from '../core/store'
import { markRaw } from '../p2p/uplink'
import { VOICE_RATE } from '../workers/voice-core'
import voiceWorkletUrl from '../workers/voice.worklet?worker&url'

export type MicProfile = 'voice' | 'standard' | 'studio' | 'custom'
export type MicNoise = 'voice' | 'browser' | 'off'
export interface MicSound {
  noise: MicNoise
  echo: boolean
  gain: boolean
  /** 1 as it comes, up to 2. */
  volume: number
}
export interface MicPrefs {
  profile: MicProfile
  /** The deviceId, '' for the one the browser picks. */
  device: string
  custom: MicSound
}

const PROFILES: Record<Exclude<MicProfile, 'custom'>, MicSound> = {
  voice: { noise: 'voice', echo: true, gain: true, volume: 1 },
  standard: { noise: 'browser', echo: true, gain: true, volume: 1 },
  studio: { noise: 'off', echo: false, gain: false, volume: 1 },
}
export const MAX_VOLUME = 2
const KEY = 'mic'

/** What is stored, made whole: a value from another version or a damaged one falls to its default. */
export function readMicPrefs(stored: unknown, phone: boolean): MicPrefs {
  const v = (stored ?? {}) as { profile?: unknown; device?: unknown; custom?: Partial<Record<keyof MicSound, unknown>> }
  const start = PROFILES[phone ? 'standard' : 'voice']
  const c = v.custom ?? {}
  return {
    profile: v.profile === 'custom' || (typeof v.profile === 'string' && Object.hasOwn(PROFILES, v.profile)) ? (v.profile as MicProfile) : phone ? 'standard' : 'voice',
    device: typeof v.device === 'string' ? v.device : '',
    custom: {
      noise: c.noise === 'voice' || c.noise === 'browser' || c.noise === 'off' ? c.noise : start.noise,
      echo: typeof c.echo === 'boolean' ? c.echo : true,
      gain: typeof c.gain === 'boolean' ? c.gain : true,
      volume: typeof c.volume === 'number' && c.volume >= 0 && c.volume <= MAX_VOLUME ? c.volume : 1,
    },
  }
}
export const micSound = (p: MicPrefs): MicSound => (p.profile === 'custom' ? p.custom : PROFILES[p.profile])

const onPhone = () => matchMedia('(pointer: coarse)').matches
export const micPrefs = async (): Promise<MicPrefs> => readMicPrefs(await getItem(KEY).catch(() => null), onPhone())
/** Every open microphone and every open copy of the settings follows this event. */
export const MIC_EVENT = 'wt:mic'
export async function setMicPrefs(p: MicPrefs): Promise<void> {
  await setItem(KEY, p)
  window.dispatchEvent(new CustomEvent<MicPrefs>(MIC_EVENT, { detail: p }))
}

/** Why the voice isolation asked for is not what is heard, while a microphone is open. */
export type VoiceTrouble = '' | 'failed' | 'slow'
const open = new Set<() => VoiceTrouble>() // one for each microphone that is
export const voiceTrouble = (): VoiceTrouble => [...open].map((f) => f()).find(Boolean) ?? ''
export const TROUBLE_EVENT = 'wt:mic-trouble'
let known: VoiceTrouble = ''
function tellTrouble(): void {
  const now = voiceTrouble()
  if (now === known) return
  known = now
  window.dispatchEvent(new Event(TROUBLE_EVENT))
}

// 1.4 MB, 1.2 on the way, once: the service worker keeps it.
let model: Promise<ArrayBuffer> | null = null
/** The model, fetched the first time it is asked for. Called ahead when the pointer reaches the
 *  microphone's button. */
export function loadVoice(): Promise<ArrayBuffer> {
  model ??= fetch(voiceModelUrl).then((r) => {
    if (!r.ok) throw new Error(`voice model: ${r.status}`)
    return r.arrayBuffer()
  })
  model.catch(() => (model = null)) // the next microphone asks again
  return model
}
/** Has the model on its way before a microphone is asked for, where it will be used. */
export async function warmMic(): Promise<void> {
  if (micSound(await micPrefs()).noise === 'voice') await loadVoice().catch(() => {})
}
/** How long a microphone waits for the model before it goes out with the browser's own reduction. */
const MODEL_WAIT = 4_000
const START_WAIT = 2_000
const within = <T>(p: Promise<T>, ms: number): Promise<T | null> => Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(r, ms, null))])

/** The microphone chosen in Settings, for what listens with processing of its own (speech to text). */
export async function micDevice(): Promise<MediaTrackConstraints> {
  const { device } = await micPrefs()
  return device ? { deviceId: { ideal: device } } : {}
}

export interface MicOptions {
  /** The camera to open with it, in the one question the browser asks. */
  video?: MediaTrackConstraints | boolean
  /** This device and no other, whatever the settings say (Studio, the device check). */
  device?: string
  /** The change asked for cannot be made on the track that is out: open it again. */
  onStale?: () => void
}

/** An open microphone. Its stream holds one sound track, the same for as long as it is open, and the
 *  camera's picture where one was asked for. Stopping that track closes the microphone. */
export interface MicLine {
  stream: MediaStream
  /** The device's own name: the track that goes out has none. */
  label: string
  /** What takes the noise out now. */
  noise(): MicNoise
  /** Muted for a moment, the device is let go, so that the browser stops saying it is in use, and taken
   *  again when it is not. */
  mute(on: boolean): void
}
/** A cough does not close it: it takes some tenths of a second to come back. */
const LET_GO_MS = 3_000

/** Rejects as getUserMedia does. */
export async function openMic(opts: MicOptions = {}): Promise<MicLine> {
  // Heard from here on: what is chosen while the browser asks or the model loads counts too.
  let prefs = readMicPrefs(null, onPhone())
  let chosen = false
  let apply = () => {}
  const changed = (e: Event) => {
    prefs = (e as CustomEvent<MicPrefs>).detail
    chosen = true
    apply()
    tellTrouble()
  }
  /** The model does not run here, or not fast enough. */
  let without = false
  let why: VoiceTrouble = ''
  let bytes: ArrayBuffer | null = null
  const wanted = () => micSound(prefs)
  const trouble = () => (wanted().noise === 'voice' ? why : '')
  const noise = (): MicNoise => (wanted().noise === 'voice' && (without || !bytes) ? 'browser' : wanted().noise)
  /** What the browser is asked to do to it. Its own noise reduction is off ahead of the model,
   *  which takes a voice that has been through another one for a damaged one. */
  const asked = (as: MicNoise): MediaTrackConstraints => ({
    echoCancellation: wanted().echo,
    autoGainControl: wanted().gain,
    noiseSuppression: as === 'browser',
    ...(opts.device ? { deviceId: { exact: opts.device } } : prefs.device ? { deviceId: { ideal: prefs.device } } : {}),
  })
  let opened = ''
  const capture = (as: MicNoise, video: MediaTrackConstraints | boolean = false) => {
    opened = JSON.stringify(asked(as))
    return navigator.mediaDevices.getUserMedia({ audio: asked(as), video })
  }
  const stale = () => opened !== JSON.stringify(asked(noise()))
  const needsGraph = () => !onPhone() || wanted().noise === 'voice' || wanted().volume !== 1
  const over = () => {
    window.removeEventListener(MIC_EVENT, changed)
    open.delete(trouble)
    tellTrouble()
  }

  window.addEventListener(MIC_EVENT, changed)
  open.add(trouble)
  let first: MediaStream | null = null
  let picture: MediaStreamTrack[] = []
  let mic: MediaStreamTrack | undefined
  try {
    const stored = await micPrefs()
    if (!chosen) prefs = stored
    if (wanted().noise === 'voice') void loadVoice().catch(() => {})
    first = await capture(wanted().noise, opts.video)
    picture = first.getVideoTracks()
    mic = first.getAudioTracks()[0]
    if (!mic) throw new DOMException('', 'NotFoundError')
    let tried = false
    for (;;) {
      if (needsGraph() && !tried) {
        tried = true
        const line = await graph().catch(() => null) // no worklet, or an engine that takes no microphone at this rate
        if (line) return line
        without = true
        why = 'failed'
        tellTrouble()
      }
      if (mic.readyState !== 'live') opened = ''
      while (stale()) {
        mic.stop()
        mic = (await capture(noise())).getAudioTracks()[0]
      }
      if (tried || !needsGraph()) return direct(mic, tried)
    }
  } catch (e) {
    for (const t of [...(first?.getTracks() ?? []), mic]) t?.stop()
    over()
    throw e
  }

  /** The browser's track as it is: what a phone sends with its own processing, and what is left
   *  where there is no sound engine to run anything in. */
  function direct(mic: MediaStreamTrack, tried: boolean): MicLine {
    apply = () => {
      if (mic.readyState === 'live' && (stale() || (needsGraph() && !tried))) opts.onStale?.()
    }
    const stop = mic.stop.bind(mic)
    mic.stop = () => {
      stop()
      over()
    }
    mic.addEventListener('ended', over)
    markRaw(mic, noise() === 'off')
    let idle = 0
    const mute = (on: boolean) => {
      clearTimeout(idle)
      // What goes out is the device itself here, so another one takes its place. With a camera beside it
      // that would close the camera too.
      if (on && opts.onStale && !picture.length) idle = window.setTimeout(() => mic.stop(), LET_GO_MS)
      else if (!on && mic.readyState === 'ended') opts.onStale?.()
    }
    return { stream: new MediaStream([mic, ...picture]), label: mic.label, noise, mute }
  }

  async function graph(): Promise<MicLine | null> {
    const engine = new AudioContext({ sampleRate: VOICE_RATE, latencyHint: 'interactive' })
    let closed = false
    let given = false // from then on, whoever has the track is told
    let queue = Promise.resolve()
    try {
      await within(engine.resume(), START_WAIT)
      if (engine.state !== 'running') throw new Error('no sound engine')
      if (
        !(await within(
          engine.audioWorklet.addModule(voiceWorkletUrl).then(() => true),
          MODEL_WAIT,
        ))
      )
        throw new Error('no worklet')

      const out = engine.createMediaStreamDestination()
      out.channelCount = 1
      const volume = engine.createGain()
      volume.connect(out)
      const track = out.stream.getAudioTracks()[0]
      let source: MediaStreamAudioSourceNode | null = null
      let joined: AudioNode | null = null
      let voice: AudioWorkletNode | null = null
      let muted = false
      let idle = 0
      let away = false // let go while it is muted

      const stopTrack = track.stop.bind(track)
      const close = (byBrowser: boolean) => {
        if (closed) return
        closed = true
        clearTimeout(idle)
        voice?.port.postMessage({ over: true })
        mic?.stop()
        stopTrack()
        void engine.close().catch(() => {})
        if (!given) return
        over()
        // stop() fires no `ended`, and whoever sends the track waits for one when a microphone is
        // unplugged.
        if (byBrowser) track.dispatchEvent(new Event('ended'))
      }
      track.stop = () => close(false)
      const watch = () => {
        const mine = mic
        mine?.addEventListener('ended', () => mine === mic && close(true))
      }

      const giveUp = (reason: VoiceTrouble) => {
        if (without) return
        without = true
        why = reason
        voice?.port.postMessage({ over: true })
        void follow()
        tellTrouble()
      }
      const isolate = (): AudioWorkletNode => {
        const node = new AudioWorkletNode(engine, 'voice', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          channelCount: 1,
          channelCountMode: 'explicit',
          processorOptions: { wasm: bytes, calls },
        })
        node.port.onmessage = ({ data }: MessageEvent<{ slow?: boolean }>) => data.slow && giveUp('slow')
        node.onprocessorerror = () => giveUp('failed')
        node.connect(volume)
        return node
      }
      /** Joins the microphone to the way out: through the model, or straight. */
      const join = () => {
        if (!mic) return
        const isolated = noise() === 'voice'
        const to = isolated ? (voice ??= isolate()) : volume
        if (to !== joined || source?.mediaStream.getAudioTracks()[0] !== mic) {
          const next = engine.createMediaStreamSource(new MediaStream([mic]))
          source?.disconnect()
          next.connect(to)
          source = next
          joined = to
        }
        voice?.port.postMessage({ muted: muted || !isolated })
        volume.gain.setTargetAtTime(wanted().volume, engine.currentTime, 0.02)
        markRaw(track, noise() === 'off')
      }

      /** Brings what is heard to what is asked for now. The browser's part belongs to the capture,
       *  and Chromium goes on with the old one while the old track lives, so that one is closed
       *  first: a gap of some milliseconds. */
      const settle = async (): Promise<void> => {
        if (closed || (away && muted)) return
        if (away) {
          away = false
          opened = '' // to be captured again
          await within(engine.resume(), START_WAIT)
        }
        if (wanted().noise === 'voice' && !without && !bytes) {
          bytes = await within(loadVoice(), MODEL_WAIT)
          if (bytes) why = ''
          else
            void loadVoice().then(follow, () => {
              why = 'failed'
              tellTrouble()
            })
        }
        if (closed) return
        if (stale()) {
          mic?.stop()
          const next = (await capture(noise())).getAudioTracks()[0]
          if (closed) return next.stop()
          mic = next
          watch()
        }
        join()
        tellTrouble()
      }
      const letGo = async (): Promise<void> => {
        if (closed || away || !muted) return
        away = true
        mic?.stop()
        source?.disconnect()
        source = joined = null
        await engine.suspend()
      }
      const follow = (): Promise<void> => (queue = queue.then(settle).catch(() => close(true)))
      apply = () => void follow()
      if (mic?.readyState !== 'live') opened = '' // unplugged meanwhile: settle opens what is there
      watch()
      queue = settle()
      for (let last; last !== queue;) await (last = queue)
      if (closed) throw new Error('the microphone went away')
      given = true
      // A phone call or the system takes the sound engine away and may not give it back unasked.
      engine.addEventListener('statechange', () => {
        if (!closed && !away && engine.state !== 'running') void engine.resume().catch(() => {})
      })
      return {
        stream: new MediaStream([track, ...picture]),
        label: mic?.label ?? '',
        noise,
        mute(on) {
          muted = on
          voice?.port.postMessage({ muted: muted || noise() !== 'voice' })
          clearTimeout(idle)
          if (on) idle = window.setTimeout(() => (queue = queue.then(letGo).catch(() => {})), LET_GO_MS)
          else if (away) void follow()
        },
      }
    } catch (e) {
      closed = true // whatever is still under way leaves the microphone to the way without an engine
      apply = () => {}
      void engine.close().catch(() => {})
      throw e
    }
  }
}
