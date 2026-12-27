// How loud your own microphone is, drawn in its button: the head of the icon fills as you speak.
// Green alone says the track runs, not that anything is being picked up.
//
// Measured here from the tracks being sent, after whatever takes the noise out (mic.ts), so a
// quiet room stays empty. The context is open only while a track is on, since an open one keeps
// the audio device awake, and drawing stops by itself in a hidden tab.

import { Mic } from 'lucide'
import { icon } from './icons'

/** Loudness (dBFS, RMS) at which the head starts to fill, and at which it is full. Speech into a
 *  headset or a laptop sits between the two. */
const QUIET = -55
const LOUD = -15
const STEP_MS = 50
/** What the level may drop per step: the gaps between words would make it flicker. */
const FALL = 0.08

/** The filled copy of the head of the Mic icon, laid over the icon and cut at the level. */
export const micFill = (): SVGSVGElement =>
  icon(
    Mic.filter(([tag]) => tag === 'rect'),
    'filled mic-fill',
  )

/** Keeps `--level` (0 to 1) on `target` at the loudness of the tracks given last. */
export function micLevel(target: HTMLElement): (tracks: MediaStreamTrack[]) => void {
  let ctx: AudioContext | null = null
  let heard: MediaStreamTrack[] = []
  let frame = 0
  const show = (level: number) => target.style.setProperty('--level', level.toFixed(2))

  const stop = () => {
    cancelAnimationFrame(frame)
    ctx?.close().catch(() => {})
    ctx = null
    show(0)
  }
  const start = () => {
    ctx = new AudioContext()
    const meter = ctx.createAnalyser()
    meter.fftSize = 2048
    for (const t of heard) ctx.createMediaStreamSource(new MediaStream([t])).connect(meter)
    const buf = new Float32Array(meter.fftSize)
    let level = 0
    let last = 0
    const tick = (now: number) => {
      frame = requestAnimationFrame(tick)
      if (now - last < STEP_MS) return
      last = now
      meter.getFloatTimeDomainData(buf)
      const rms = Math.sqrt(buf.reduce((sum, v) => sum + v * v, 0) / buf.length)
      const loud = (20 * Math.log10(rms || 1e-9) - QUIET) / (LOUD - QUIET)
      level = Math.min(1, Math.max(0, loud, level - FALL))
      show(level)
    }
    frame = requestAnimationFrame(tick)
  }

  return (tracks) => {
    const on = tracks.filter((t) => t.enabled && t.readyState === 'live')
    if (on.length === heard.length && on.every((t, i) => t === heard[i])) return
    heard = on
    stop()
    if (!on.length) return
    try {
      start()
    } catch {
      stop() // no audio context to be had: the button stays plain green
    }
  }
}
