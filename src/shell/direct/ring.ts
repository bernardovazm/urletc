// The sound of a call that rings: a ringtone for who is called, and for who calls the tone the line
// gives meanwhile, faintly. The browser plays none on a page nobody has touched yet; the card and the
// tab's title are there then too.
// ring.mp3 is half of Android's Oberon (Apache-2.0, public/licenses/ringtone.txt). It goes round with
// no gap: its notes fade out by its end.

import ringUrl from './ring.mp3?url'

const EVERY_MS = 5000
const TONE = { hz: 425, secs: 1, top: 0.03 }
const RINGTONE = 0.7

/** Rings until the returned function is called. */
export function ring(mine: boolean): () => void {
  let engine: AudioContext | null = null
  let timer = 0
  const tone = () => {
    if (!engine || engine.state !== 'running') return
    const at = engine.currentTime + 0.05
    const top = mine ? TONE.top : TONE.top * 4
    const from = engine.createOscillator()
    const loud = engine.createGain()
    from.frequency.value = TONE.hz
    loud.gain.setValueAtTime(0, at)
    loud.gain.linearRampToValueAtTime(top, at + 0.02)
    loud.gain.setValueAtTime(top, at + TONE.secs - 0.05)
    loud.gain.linearRampToValueAtTime(0, at + TONE.secs)
    from.connect(loud).connect(engine.destination)
    from.start(at)
    from.stop(at + TONE.secs)
  }
  const tones = () => {
    if (!engine) return
    engine.onstatechange = tone
    tone()
    timer = window.setInterval(tone, EVERY_MS)
  }
  const ringtone = async () => {
    const bytes = await (await fetch(ringUrl)).arrayBuffer()
    const buffer = await engine?.decodeAudioData(bytes)
    if (!engine || !buffer) return
    const from = new AudioBufferSourceNode(engine, { buffer, loop: true })
    from.connect(new GainNode(engine, { gain: RINGTONE })).connect(engine.destination)
    from.start() // at once, or from its first note when the page is touched
  }
  try {
    engine = new AudioContext()
    void engine.resume().catch(() => {})
    if (mine) tones()
    else void ringtone().catch(tones) // out of reach: it rings with the tone
  } catch {
    // no sound engine: the card says it alone
  }
  return () => {
    clearInterval(timer)
    const was = engine
    engine = null
    if (!was) return
    was.onstatechange = null
    void was.close().catch(() => {})
  }
}
