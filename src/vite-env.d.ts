/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ImportMetaEnv {
  /** Set only by test builds; see APP_ID in src/p2p/session.ts. */
  readonly VITE_RENDEZVOUS_NS?: string
  /** Deployment TURN relay as a JSON iceServers array; compiled into the public bundle (see src/p2p/turn.ts). */
  readonly VITE_TURN_SERVERS?: string
}

/** The urletc program as one file, served at /urletc.mjs (vite.config.ts, termAgent). */
declare module 'virtual:term-agent' {
  /** SHA-256 of the file, hex. */
  export const sha256: string
  /** The commit it was built from, or '' when the build had none. */
  export const commit: string
}

/** RNNoise's WebAssembly, for the microphone's voice isolation (scripts/voice-model.mjs). */
declare module 'virtual:voice-model' {
  export const url: string
  /** What the binary calls each function voice-core.ts uses. */
  export const calls: Record<string, string>
}
