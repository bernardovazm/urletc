// The sound of a call that rings. The browser plays none on a page nobody has touched yet; the card
// and the tab's title are there then too.

/** Rings until the returned function is called: loud enough to hear for who is called, faint for who calls. */
export function ring(mine: boolean): () => void {
  let engine: AudioContext | null = null
  let timer = 0
  const beep = (at: number, hz: number, secs: number) => {
    if (!engine) return
    const tone = engine.createOscillator()
    const loud = engine.createGain()
    const top = mine ? 0.03 : 0.12
    tone.frequency.value = hz
    loud.gain.setValueAtTime(0, at)
    loud.gain.linearRampToValueAtTime(top, at + 0.02)
    loud.gain.setValueAtTime(top, at + secs - 0.05)
    loud.gain.linearRampToValueAtTime(0, at + secs)
    tone.connect(loud).connect(engine.destination)
    tone.start(at)
    tone.stop(at + secs)
  }
  const round = () => {
    if (!engine || engine.state !== 'running') return
    const t = engine.currentTime + 0.05
    if (mine) return beep(t, 425, 1)
    for (const [after, hz] of [
      [0, 660],
      [0.22, 880],
      [0.44, 660],
      [0.66, 880],
    ])
      beep(t + after, hz, 0.2)
  }
  try {
    engine = new AudioContext()
    void engine.resume().catch(() => {})
    engine.onstatechange = round
    round()
    timer = window.setInterval(round, mine ? 4000 : 2500)
  } catch {
    // no sound engine: the card says it alone
  }
  return () => {
    clearInterval(timer)
    if (!engine) return
    engine.onstatechange = null
    void engine.close().catch(() => {})
  }
}
