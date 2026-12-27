// The microphone's voice isolation on the audio thread (voice-core.ts, src/shell/mic.ts).
import { Denoiser, type VoiceModel } from './voice-core'

declare class AudioWorkletProcessor {
  readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: new (options: { processorOptions: VoiceModel }) => AudioWorkletProcessor): void

/** How many frames the model is timed over, and the share of real time it may take. The clock here
 *  counts whole milliseconds, which even out over this many. */
const TIMED = 300
const LIMIT = 0.5

class Voice extends AudioWorkletProcessor {
  private readonly voice: Denoiser
  private muted = false
  private over = false
  private frames = 0
  private spent = 0

  constructor({ processorOptions }: { processorOptions: VoiceModel }) {
    super()
    this.voice = new Denoiser(processorOptions)
    this.port.onmessage = ({ data }: MessageEvent<{ muted?: boolean; over?: boolean }>) => {
      this.muted = data.muted ?? this.muted
      this.over = data.over ?? this.over
    }
    this.port.postMessage({ ready: true })
  }

  process([input]: Float32Array[][], [output]: Float32Array[][]): boolean {
    if (this.over) return false
    if (this.muted) return true // silence, at no cost
    const from = Date.now()
    if (!this.voice.pass(input[0], output[0])) return true
    this.spent += Date.now() - from
    if (++this.frames === TIMED) {
      this.port.postMessage({ load: this.spent / (TIMED * 10), slow: this.spent > TIMED * 10 * LIMIT })
      this.frames = this.spent = 0
    }
    return true
  }
}
registerProcessor('voice', Voice)
