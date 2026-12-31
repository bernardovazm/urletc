import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { defineConfig, type Plugin } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'
import { extensionZip } from './scripts/extension-zip.mjs'
import { bundleTermAgent, TERM_AGENT } from './scripts/term-bundle.mjs'
import { trysteroClock } from './scripts/trystero-clock.mjs'
import { voiceModel } from './scripts/voice-model.mjs'

// Cross-origin isolation: enables SharedArrayBuffer / multithread WASM fast-paths.
// COEP=credentialless, not require-corp, so no-CORP subresources still load
// (ARCHITECTURE section 10).
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
}

// Static hardening headers, kept in sync with vercel.json. Preview only, like the CSP
// below: the dev server stays at isolation only. Strict-Transport-Security is absent
// here because vercel.json does not declare it either; Vercel adds it at the platform
// level, and preview serves over http where the header has no meaning. X-Frame-Options
// is set per path by previewPathHeaders, because the sandbox guests must be framable.
const hardening = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
}

// What the service worker's list holds of the build's lazy chunks (ARCHITECTURE section 2).
const SHELL_ASSET = /^assets\/(?:index-|workbox-window)/
const SMALL_CHUNK = 60_000

// Production CSP and Trusted Types, kept in sync with vercel.json. Applied to
// `vite preview`, which serves the built bundle the way the deploy does, so a Trusted
// Types or style-src regression fails the e2e run locally instead of in production. The
// dev server does not get it: HMR injects inline scripts and eval.
//
// vite preview reads this file once at startup, so a change here needs a restart and not
// just a rebuild.
const CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self'",
  "img-src 'self' data: blob: https://static-cdn.jtvnw.net/emoticons/ https://cdn.7tv.app/emote/ https://cdn.betterttv.net/emote/ https://cdn.frankerfacez.com/emote/ https://static-cdn.jtvnw.net/previews-ttv/ https://i.ytimg.com https://*.spotifycdn.com https://i.scdn.co https://*.giphy.com https://tenor.com https://*.tenor.com https://i.imgur.com https://cdn.discordapp.com https://media.discordapp.net",
  "media-src 'self' blob:",
  "font-src 'self'",
  "manifest-src 'self'",
  "connect-src 'self' https://api.mail.gw https://spoo.me https://raw.githubusercontent.com https://tessdata.projectnaptha.com https://huggingface.co https://*.huggingface.co https://*.hf.co https://*.xethub.hf.co https://cdn.jsdelivr.net https://api.coingecko.com https://api.frankfurter.dev https://api.coinbase.com https://api.open-meteo.com https://geocoding-api.open-meteo.com wss://relay.snort.social wss://bucket.coracle.social wss://purplerelay.com wss://relay.primal.net wss://relay.nostr.net wss://nostr.bitcoiner.social wss://offchain.pub wss://irc-ws.chat.twitch.tv https://7tv.io/v3/ https://api.betterttv.net/3/cached/ https://api.frankerfacez.com/v1/ https://generativelanguage.googleapis.com https://openrouter.ai https://api.openai.com https://api.anthropic.com https://api.groq.com https://api.mistral.ai https://api.deepseek.com https://api.venice.ai https://www.youtube.com https://publish.x.com https://open.spotify.com http://localhost:11434 http://127.0.0.1:11434 http://localhost:1234 http://127.0.0.1:1234",
  "frame-src 'self' https://www.youtube-nocookie.com https://player.twitch.tv https://player.kick.com https://kick.com",
  "frame-ancestors 'none'",
  "require-trusted-types-for 'script'",
  "base-uri 'none'",
].join('; ')

// The Workshop guests (public/sandbox/) take their own policy, as in vercel.json. They run
// untrusted code, so inline scripts and eval are allowed and the network is not, and there
// is no Trusted Types requirement. `sandbox allow-scripts` keeps the origin opaque even when
// a guest is opened top-level, and frame-ancestors 'self' replaces X-Frame-Options: DENY,
// which would stop the app from framing it.
const SANDBOX_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data:',
  "connect-src 'none'",
  "frame-ancestors 'self'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ')

// vercel.json's redirects, each from one exact path, so preview answers an old URL as the
// deploy does.
const REDIRECTS: { source: string; destination: string; permanent?: boolean }[] = JSON.parse(readFileSync(new URL('./vercel.json', import.meta.url), 'utf8')).redirects ?? []

// preview.headers is one map for every path, so the headers that differ under /sandbox/
// are set here, in a middleware that runs before the static server.
const previewPathHeaders: Plugin = {
  name: 'preview-path-headers',
  configurePreviewServer(server) {
    server.middlewares.use((req, res, next) => {
      const guest = (req.url ?? '').startsWith('/sandbox/')
      res.setHeader('Content-Security-Policy', guest ? SANDBOX_CSP : CSP)
      if (!guest) res.setHeader('X-Frame-Options', 'DENY')
      const moved = REDIRECTS.find((r) => r.source === (req.url ?? '').split('?')[0])
      if (!moved) return next()
      res.statusCode = moved.permanent ? 308 : 307
      res.setHeader('Location', moved.destination)
      res.end()
    })
  },
}

// xterm 6 (the terminal view, src/term/view.ts) writes one style attribute and three <style>
// elements, all refused by style-src 'self'. The attribute write becomes a CSSOM write and
// the elements become src/term/xterm-style.ts's, which adopts a constructed stylesheet. The
// exact minified text is matched and counted, so an xterm upgrade that moves any of them
// fails the build instead of shipping a terminal with invisible rows.
const XTERM_ATTR = 't.setAttribute("style",`${t.getAttribute("style")||""}${e};`)'
const XTERM_STYLE_EL = 'createElement("style")'
const xtermCsp: Plugin = {
  name: 'xterm-csp',
  enforce: 'pre',
  transform(code, id) {
    if (!/[\\/]@xterm[\\/]xterm[\\/]lib[\\/]xterm\.mjs$/.test(id.split('?')[0])) return null
    const attrs = code.split(XTERM_ATTR).length - 1
    const els = code.split(XTERM_STYLE_EL).length - 1
    if (attrs !== 1 || els !== 3) throw new Error(`xterm-csp: expected 1 style attribute write and 3 <style> elements in xterm.mjs, found ${attrs} and ${els}`)
    return { code: code.replace(XTERM_ATTR, 't.style.cssText+=`;${e};`').replaceAll(XTERM_STYLE_EL, 'createElement("urletc-xterm-style")'), map: null }
  },
}

// The urletc program as one file (scripts/term-bundle.mjs), emitted at the site root.
// The console card reads its digest and commit from `virtual:term-agent`, so the page states
// which file it offers. Bundled once per build, before the app chunks that import the digest.
const TERM_VIRTUAL = 'virtual:term-agent'
function termAgent(): Plugin {
  let agent: ReturnType<typeof bundleTermAgent> | null = null
  const get = () => (agent ??= bundleTermAgent())
  return {
    name: 'term-agent',
    buildStart() {
      agent = null
    },
    resolveId: (id) => (id === TERM_VIRTUAL ? `\0${TERM_VIRTUAL}` : null),
    async load(id) {
      if (id !== `\0${TERM_VIRTUAL}`) return null
      const { sha256, commit } = await get()
      return `export const sha256 = ${JSON.stringify(sha256)}\nexport const commit = ${JSON.stringify(commit)}\n`
    },
    async generateBundle() {
      if (!this.getModuleInfo(`\0${TERM_VIRTUAL}`)) return
      this.emitFile({ type: 'asset', fileName: TERM_AGENT, source: (await get()).code })
    },
    configureServer(server) {
      server.middlewares.use(`/${TERM_AGENT}`, (_req, res, next) => {
        bundleTermAgent().then(({ code }) => {
          res.setHeader('Content-Type', 'text/javascript')
          res.end(code)
        }, next)
      })
    },
  }
}

// The browser extension as the zip a person drops on chrome://extensions (the AI chat's setup
// links to it), so it always matches the page that offers it.
const EXTENSION = 'urletc-extension.zip'
const extensionFile: Plugin = {
  name: 'extension-zip',
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: EXTENSION, source: extensionZip('page') })
  },
  configureServer(server) {
    server.middlewares.use(`/${EXTENSION}`, (_req, res) => {
      res.setHeader('Content-Type', 'application/zip')
      res.end(extensionZip('page'))
    })
  },
}

// RNNoise for the microphone (scripts/voice-model.mjs), as a file named after its content like
// everything under /assets/, and `virtual:voice-model`, which says where it is and how to call it.
const VOICE_VIRTUAL = 'virtual:voice-model'
function voiceFile(): Plugin {
  const { wasm, calls } = voiceModel()
  const file = `assets/rnnoise-${createHash('sha256').update(wasm).digest('hex').slice(0, 10)}.wasm`
  return {
    name: 'voice-model',
    resolveId: (id) => (id === VOICE_VIRTUAL ? `\0${VOICE_VIRTUAL}` : null),
    load: (id) => (id === `\0${VOICE_VIRTUAL}` ? `export const url = ${JSON.stringify(`/${file}`)}\nexport const calls = ${JSON.stringify(calls)}\n` : null),
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: file, source: wasm })
    },
    configureServer(server) {
      server.middlewares.use(`/${file}`, (_req, res) => {
        res.setHeader('Content-Type', 'application/wasm')
        res.end(wasm)
      })
    },
  }
}

export default defineConfig({
  server: { headers: isolation },
  preview: { headers: { ...isolation, ...hardening } },
  build: { target: 'es2022', sourcemap: true },
  plugins: [
    xtermCsp,
    trysteroClock(),
    termAgent(),
    extensionFile,
    voiceFile(),
    previewPathHeaders,
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'autoUpdate',
      // No inline registration script: the CSP forbids inline <script>. main.ts calls
      // registerSW() instead.
      injectRegister: false,
      injectManifest: {
        // Precache only the app shell. The entry's static imports are added at install
        // from index.html's modulepreload list (sw.ts), since no glob can name them apart
        // from the lazy chunks. The small lazy chunks are listed too, but the worker fetches
        // them only when the page says it is idle (sw.ts), so install stays light; the larger
        // ones and the workers are cached on first use. Heavy self-hosted OCR core is never
        // precached.
        //
        // Do not add manifest.webmanifest: vite-plugin-pwa injects it into the precache
        // list itself, and a duplicate URL makes Cache.addAll reject with InvalidStateError,
        // which fails the install event and leaves nothing precached.
        globPatterns: ['index.html', 'assets/*.{js,css}'],
        manifestTransforms: [
          (entries) => ({
            manifest: entries.filter((e) => !e.url.startsWith('assets/') || SHELL_ASSET.test(e.url) || e.size < SMALL_CHUNK),
          }),
        ],
        maximumFileSizeToCacheInBytes: 3_000_000,
      },
      manifest: {
        name: 'urletc',
        short_name: 'urletc',
        description: 'Client-only productivity and P2P toolkit',
        theme_color: '#060707',
        background_color: '#060707',
        display: 'standalone',
        start_url: '/',
        // Self-hosted SVG (keeps script-src/img-src 'self'); scalable, so one asset covers all sizes.
        icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
        shortcuts: [{ name: 'Dictation', url: '/#/dictate', icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }] }],
      },
      devOptions: { enabled: false },
    }),
  ],
})
