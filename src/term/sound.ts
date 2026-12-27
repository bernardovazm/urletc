// The sound of this computer from the urletc running on it, without the programs its person leaves
// out (ARCHITECTURE 5.8): samples over the shell room, played into a track the share carries.

import { t } from '../core/i18n'
import * as core from '../p2p/term-core.mjs'
import { byeReason, dial } from './dial'
import workletUrl from './sound.worklet.js?url&no-inline'

export interface SoundApp {
  /** The program's file, which is what it is left out by. */
  exe: string
  name: string
  /** It played something in the last 2 s. */
  loud: boolean
  /** Why it is not heard: left out here, because this page plays the room's voices in it, or because
   *  it started a program that is left out. */
  left: '' | 'you' | 'voices' | 'with'
}
export interface SoundWant {
  out: string[]
  voices: boolean
}
export interface PcSound {
  set(want: SoundWant): void
  close(): void
}

const FIND_MS = 30_000
const START_MS = 60_000 // its capture is compiled first, 2 s on most computers and 30 on a busy small one
const ASK_WAIT = 125_000 // the agent waits ASK_MS (120 s) for an answer there

/** Asks the computer `agentId`, which is this one, for its sound until `close`. */
export function startPcSound(o: {
  code: string
  agentId: string
  relayOnly: boolean
  want: SoundWant
  password: (computer: string, wrong: boolean) => Promise<string | null>
  /** What it waits for, in words; '' while it does not. */
  onWait: (what: string) => void
  onTrack: (track: MediaStreamTrack) => void
  onApps: (apps: SoundApp[]) => void
  /** Why it ended, once, and not after close; `dropped` when only the connection or the program went,
   *  which may be back in seconds. */
  onEnd: (reason: string, dropped: boolean) => void
  /** A command of this page has the connection now; asked again, the sound goes on after it. */
  onYield: () => void
}): PcSound {
  let want = o.want
  let ended = false
  let on = false
  let asking = false // it waits for a person, there or here
  let wanted = false
  let track: MediaStreamTrack | null = null
  let timer = 0
  let audio: AudioContext | null = null
  let node: AudioWorkletNode | null = null

  const silence = () => {
    track?.stop()
    void audio?.close().catch(() => {})
  }
  const stop = () => {
    ended = true
    clearTimeout(timer)
    window.removeEventListener('pagehide', stop)
    line.hangUp()
    silence()
  }
  const end = (reason: string, dropped = false) => {
    if (ended) return
    stop()
    o.onEnd(reason, dropped)
  }
  const within = (ms: number) => {
    clearTimeout(timer)
    timer = window.setTimeout(() => end(t('urletc on this computer did not answer.')), ms)
  }
  const starting = () => {
    asking = false
    o.onWait(t('Starting the sound of this computer…'))
    within(START_MS)
  }
  const say = (body: unknown) => void line.send(core.F.SOUND, core.encodeJson(body)).catch(() => {})

  const close = () => {
    if (ended) return
    // Told, the computer keeps this connection for the next request.
    if (!on) return stop()
    ended = true
    clearTimeout(timer)
    window.removeEventListener('pagehide', stop)
    silence()
    void line
      .send(core.F.SOUND, core.encodeJson({ op: 'stop' }))
      .catch(() => {})
      .finally(() => setTimeout(() => line.release(), 200))
  }

  /** A command goes first. A start under way is let finish, which takes seconds and would be lost; one
   *  that waits for a person is not. */
  const yieldLine = () => {
    if (ended || !wanted || !(on || asking)) return
    close()
    o.onYield()
  }

  /** The graph from the program's samples to a track, with no speaker in it. */
  const play = async () => {
    // At 48 kHz, as the samples are. It needs no output device where the browser can say so.
    const ctx = (audio = new AudioContext({ sampleRate: 48_000, latencyHint: 'interactive', ...({ sinkId: { type: 'none' } } as object) }))
    await ctx.audioWorklet.addModule(workletUrl)
    if (ended) return
    node = new AudioWorkletNode(ctx, 'urletc-sound', { numberOfInputs: 0, outputChannelCount: [2] })
    const out = new MediaStreamAudioDestinationNode(ctx, { channelCount: 2 })
    node.connect(out)
    await ctx.resume()
    if (ended) return
    ;[track] = out.stream.getAudioTracks()
    track.contentHint = 'music'
    o.onTrack(track)
  }

  o.onWait(t('Connecting to urletc on this computer…'))
  within(FIND_MS)
  const line = dial({
    code: o.code,
    agentId: o.agentId,
    relayOnly: o.relayOnly,
    password: o.password,
    onWait(what) {
      if (what === 'computer') {
        asking = false
        return within(FIND_MS)
      }
      clearTimeout(timer)
      if (what === 'password') {
        asking = true
        yieldLine()
      }
      if (what === 'queue') o.onWait(t('Waiting for what this page already runs on this computer…'))
    },
    onWanted() {
      wanted = true
      yieldLine()
    },
    async onOpen() {
      starting()
      await line.send(core.F.SOUND, core.encodeJson({ op: 'start', ...want }))
    },
    onFrame(type, payload) {
      if (type === core.F.PCM) return void node?.port.postMessage(payload.buffer, [payload.buffer])
      if (type === core.F.WAIT) {
        o.onWait(t('Allow device {mark} in the urletc window on this computer to share its sound.', { mark: line.mark }))
        asking = true
        within(ASK_WAIT)
        return yieldLine()
      }
      if (type === core.F.STATE) return starting()
      if (type === core.F.BYE) return end(byeReason(payload) || t('The other side ended the session.'), stopped(payload))
      if (type !== core.F.SOUND) return
      const m = core.decodeJson(payload) as { on?: unknown; apps?: unknown } | null
      if (m?.on === 1 && !on) {
        on = true
        clearTimeout(timer)
        if (wanted) return yieldLine()
        o.onWait('')
        void play().catch(() => end(t('This browser could not play the sound of this computer.')))
        // Changed while it was being started.
        say({ op: 'set', ...want })
      }
      if (Array.isArray(m?.apps))
        o.onApps((m.apps as SoundApp[]).slice(0, 40).map((a) => ({ exe: String(a.exe), name: String(a.name).slice(0, 60), loud: a.loud === true, left: a.left })))
    },
    onEnd: (why, reason) => end(reason || t('The connection dropped.'), why === 'dropped' && !reason),
  })
  window.addEventListener('pagehide', stop)
  return {
    set(next) {
      want = next
      if (on) say({ op: 'set', ...want })
    },
    close,
  }
}

/** Whether the BYE is the program's own end, for a new version say. */
function stopped(payload: Uint8Array): boolean {
  try {
    return (core.decodeJson(payload) as { stopped?: unknown } | null)?.stopped === 1
  } catch {
    return false
  }
}
