/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ImportMetaEnv {
  /** Set only by test builds; see APP_ID in src/p2p/session.ts. */
  readonly VITE_RENDEZVOUS_NS?: string
  /** Deployment TURN relay as a JSON iceServers array; compiled into the public bundle (see src/p2p/turn.ts). */
  readonly VITE_TURN_SERVERS?: string
}

/** The single-file terminal share agent served at /urletc-term.mjs (vite.config.ts, termAgent). */
declare module 'virtual:term-agent' {
  /** SHA-256 of the file, hex. */
  export const sha256: string
  /** The commit it was built from, or '' when the build had none. */
  export const commit: string
}
