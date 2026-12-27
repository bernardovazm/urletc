// Plays the samples a program on this computer sends (sound.ts) into the graph, and into no
// speaker. They come off the main thread in bursts and at the sound card's rate, which is not this
// context's, so what waits is held near `target` by reading a little faster or slower.
const CAP = 1 << 16 // frames, 1.4 s

class Sound extends AudioWorkletProcessor {
  constructor() {
    super()
    this.l = new Float32Array(CAP)
    this.r = new Float32Array(CAP)
    this.w = 0 // written
    this.p = 0 // read, with a fraction
    this.run = false
    this.quiet = false // the program said it is silent: nothing is missing
    this.target = 2880 // 60 ms, and 20 more after each time it ran dry, up to 200
    this.fill = 0
    this.port.onmessage = ({ data }) => {
      const s = new Int16Array(data)
      this.quiet = !s.length
      for (let i = 0; i < s.length; i += 2) {
        const k = this.w++ & (CAP - 1)
        this.l[k] = s[i] / 32768
        this.r[k] = s[i + 1] / 32768
      }
      // 100 ms too many: a stall, and not the two clocks.
      if (this.w - this.p > this.target + 4800) this.p = this.w - this.target
    }
  }
  process(_, [out]) {
    const n = out[0].length
    const waits = this.w - this.p
    if (!this.run) {
      if (waits < this.target) return true
      this.run = true
      this.p = this.w - this.target
      this.fill = this.target
    } else if (waits < n + 4) {
      this.run = false
      if (!this.quiet) this.target = Math.min(this.target + 960, 9600)
      return true
    }
    this.fill += (this.w - this.p - this.fill) * 0.002
    const rate = 1 + Math.max(-0.002, Math.min(0.002, (this.fill - this.target) / 480000))
    const [L, R] = [out[0], out[1] ?? out[0]]
    for (let i = 0; i < n; i++) {
      const at = Math.floor(this.p)
      const f = this.p - at
      L[i] = between(this.l, at, f)
      R[i] = between(this.r, at, f)
      this.p += rate
    }
    return true
  }
}
/** The value `f` of the way from sample `at` to the next, on a cubic through its neighbours. */
function between(b, at, f) {
  const [w, x, y, z] = [b[(at - 1) & (CAP - 1)], b[at & (CAP - 1)], b[(at + 1) & (CAP - 1)], b[(at + 2) & (CAP - 1)]]
  return x + 0.5 * f * (y - w + f * (2 * w - 5 * x + 4 * y - z + f * (3 * (x - y) + z - w)))
}
registerProcessor('urletc-sound', Sound)
