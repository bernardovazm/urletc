// Points @trystero-p2p/nostr's clock at src/p2p/clock-core.mjs, so the events it signs and the
// "since" of its subscriptions use the site's time and not the device's (the reason and the
// numbers are in clock-core.mjs). A transform shared by vite.config.ts (the page) and
// scripts/term-bundle.mjs (the program); the program run from a checkout imports Trystero
// unpatched and keeps the device's clock. The exact text is matched and counted, so a Trystero
// upgrade that changes it fails the build instead of shipping an unpatched clock.

import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CLOCK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'p2p', 'clock-core.mjs')
const FILE = /[\\/]@trystero-p2p[\\/]nostr[\\/]dist[\\/]index\.mjs$/
const NOW = 'const now = () => Math.floor(Date.now() / 1e3);'
const SINCES = ['const since = now();', 'since: now(),']

export function trysteroClock() {
  return {
    name: 'trystero-clock',
    enforce: 'pre',
    transform(code, id) {
      if (!FILE.test(id.split('?')[0])) return null
      const counts = [NOW, ...SINCES].map((s) => code.split(s).length - 1)
      if (counts.some((n) => n !== 1)) throw new Error(`trystero-clock: expected each of ${JSON.stringify([NOW, ...SINCES])} once in ${id}, found ${counts.join(', ')}`)
      const out = code
        .replace(NOW, `import { nostrNow as now, SINCE_SLACK_S } from ${JSON.stringify(CLOCK)};`)
        .replace(SINCES[0], 'const since = now() - SINCE_SLACK_S;')
        .replace(SINCES[1], 'since: now() - SINCE_SLACK_S,')
      return { code: out, map: null }
    },
  }
}
