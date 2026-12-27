// RNNoise for the microphone's voice isolation (src/workers/voice-core.ts), taken out of
// @jitsi/rnnoise-wasm. The package carries its WebAssembly as text inside a script meant for a
// window or a worker, which an audio worklet is not, and names its functions with single letters.
// vite.config.ts serves the binary as a file and tells the page the names; scripts/units-check.mjs
// runs it in Node.
//
// That build and not a newer one: of four tried on thirteen voices, clean and in noise, the largest
// RNNoise model took out the noise best and took a voice recorded at 16 kHz for noise altogether,
// which is what a Bluetooth headset sends.

import { readFileSync } from 'node:fs'

const SCRIPT = new URL('../node_modules/@jitsi/rnnoise-wasm/dist/rnnoise-sync.js', import.meta.url)
const CALLS = ['__wasm_call_ctors', 'malloc', 'rnnoise_create', 'rnnoise_process_frame']

/** The binary, and what it calls each function that is used. */
export function voiceModel() {
  const script = readFileSync(SCRIPT, 'latin1')
  const found = script.match(/"data:application\/octet-stream;base64,(AGFzbQ[A-Za-z0-9+/=]+)"/)
  if (!found) throw new Error('voice-model: no WebAssembly in @jitsi/rnnoise-wasm')
  const calls = Object.fromEntries(
    CALLS.map((name) => {
      const as = script.match(new RegExp(`Module\\["_${name}"\\] = asm\\["(\\w+)"\\]`))
      if (!as) throw new Error(`voice-model: @jitsi/rnnoise-wasm has no ${name}`)
      return [name, as[1]]
    }),
  )
  return { wasm: Buffer.from(found[1], 'base64'), calls }
}
