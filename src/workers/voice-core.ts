// RNNoise (xiph.org) as the microphone's voice isolation: speech is kept and everything else a
// microphone picks up is taken out, frame by frame, on this device. The WebAssembly comes from
// @jitsi/rnnoise-wasm without its JavaScript (scripts/voice-model.mjs), so the two functions it
// calls are answered here.
//
// Runs in the audio worklet (voice.worklet.ts) and, for scripts/units-check.mjs, in Node.

/** The model hears 10 ms at a time, at this rate and no other. */
export const VOICE_RATE = 48_000
const FRAME = 480
/** What a worklet hands over at a time. */
const QUANTUM = 128
/** Frames and quanta meet every 32 samples, so this much has to be in hand never to run dry. */
const HELD = FRAME - 32
/** RNNoise takes samples as 16-bit numbers. */
const SCALE = 32_768

/** The binary, and what it calls the functions below. */
export interface VoiceModel {
  wasm: BufferSource
  calls: Record<string, string>
}
interface Model {
  memory: WebAssembly.Memory
  __wasm_call_ctors(): void
  malloc(bytes: number): number
  rnnoise_create(model: number): number
  rnnoise_process_frame(state: number, out: number, input: number): number
}

const PAGE = 65_536

function load({ wasm, calls }: VoiceModel): Model {
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(wasm), {
    a: {
      // More memory, and a copy of a large block.
      a: (size: number) => {
        try {
          memory().grow(Math.ceil((size - memory().buffer.byteLength) / PAGE))
          return 1
        } catch {
          return 0
        }
      },
      b: (to: number, from: number, size: number) => void new Uint8Array(memory().buffer).copyWithin(to, from, from + size),
    },
  })
  const memory = () => Object.values(exports).find((e) => e instanceof WebAssembly.Memory) as WebAssembly.Memory
  const model = { ...Object.fromEntries(Object.entries(calls).map(([name, as]) => [name, exports[as]])), memory: memory() } as unknown as Model
  model.__wasm_call_ctors()
  return model
}

/** One microphone going through the model. What comes out is 20 ms behind what went in, half of it
 *  the model's own, and the gathering of a frame on top. */
export class Denoiser {
  private readonly model: Model
  private readonly state: number
  private readonly frame: number
  private readonly gathered = new Float32Array(FRAME)
  private got = 0
  private readonly ready = new Float32Array(FRAME + HELD + QUANTUM)
  private held = HELD

  constructor(model: VoiceModel) {
    this.model = load(model)
    this.state = this.model.rnnoise_create(0)
    this.frame = this.model.malloc(FRAME * 4)
    if (!this.state || !this.frame) throw new Error('rnnoise: out of memory')
  }

  /** Takes one quantum and gives one back. Returns whether the model ran. */
  pass(input: Float32Array | undefined, output: Float32Array): boolean {
    let ran = false
    for (let from = 0; from < output.length;) {
      const n = Math.min(output.length - from, FRAME - this.got)
      if (input) this.gathered.set(input.subarray(from, from + n), this.got)
      else this.gathered.fill(0, this.got, this.got + n)
      from += n
      this.got += n
      if (this.got < FRAME) continue
      this.got = 0
      this.run()
      ran = true
    }
    output.set(this.ready.subarray(0, output.length))
    this.ready.copyWithin(0, output.length, this.held)
    this.held -= output.length
    return ran
  }

  private run(): void {
    // Looked up each time: the buffer is another one after the memory grew.
    const at = this.frame / 4
    let heap = new Float32Array(this.model.memory.buffer, 0, at + FRAME)
    for (let i = 0; i < FRAME; i++) heap[at + i] = this.gathered[i] * SCALE
    this.model.rnnoise_process_frame(this.state, this.frame, this.frame)
    heap = new Float32Array(this.model.memory.buffer, 0, at + FRAME)
    for (let i = 0; i < FRAME; i++) this.ready[this.held + i] = heap[at + i] / SCALE
    this.held += FRAME
  }
}
