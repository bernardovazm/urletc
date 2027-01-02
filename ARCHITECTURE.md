# urletc: architecture and security design

urletc is a client-only web toolkit: one static bundle, no application backend beyond one
stateless function that renders shared pages (5.7), and security constraints chosen at design
time rather than retrofitted. This document records the
architecture, the threat model it answers to, and the places where the honest answer is a
limit.

Version and quantitative claims carry a source tag. `[v]` means verified against a primary
source in June 2026. `[~]` means an order-of-magnitude estimate that has not been measured
for this app; treat it as a planning figure and never quote it to users as fact. The source
notes at the end of the file list both sets.

---

## 1. Summary

One static SPA on the Vercel free tier: Vite 8 (Rolldown) with TypeScript in strict mode and
no UI framework `[v]`, a hand-rolled CSS custom-property token sheet, and a vanilla tool
registry that `dynamic-import()`s every tool, built-in and workshop alike, behind a single
`ToolManifest` contract. Heavy capability code (Whisper, Tesseract, Kokoro) lives inside its
tool's import boundary, is fetched only on activation, and is then cached in the Cache API
or OPFS.

Peer discovery and signaling are serverless via Trystero over Nostr relays `[v]`; the
BitTorrent tracker fallback Trystero offers is not built. NAT traversal is STUN first, with a
TURN relay that is configured at runtime (per device in Settings, or per deployment at build
time) and never committed; without one the symmetric-NAT tail does not connect (section
5.2). Identity is a single Ed25519 + X25519 device keypair, non-extractable, in IndexedDB;
the dual public/private model was rejected in favour of room scoping plus
challenge-response admission. The messenger reuses one WebRTC mesh, sized for about 6 video
and 12 data peers with no cap enforced (section 5.2), with app-layer X25519 + AES-GCM E2EE
on every DataChannel. Since the app talks to public-room strangers over untrusted relays, it
also runs a per-session ratchet (HKDF chain) on top of NaCl-box, giving forward secrecy
across a session (sections 6 and 9).

The Workshop gossips Ed25519-signed, SHA-256 content-addressed manifests over the same mesh,
with bodies fetched peer to peer. Executable scripts run only inside a null-origin
`sandbox="allow-scripts"` iframe, behind two explicit gestures. The guest source runs with
`new Function` in the frame's own realm; the QuickJS-WASM interpreter planned for inside the
frame is not built (section 8.1). The property this design guarantees and tests for: the
user sees the source and explicitly chooses to run it, and nothing ever autoruns. The single
security boundary for all untrusted code is one explicitly enumerated postMessage capability
API (section 8.2); the iframe is defence in depth behind it.

Security is cross-cutting: native WebCrypto only, strict CSP plus Trusted Types, COOP/COEP,
encrypted-at-rest IndexedDB. There is no backend you operate in the core product. Three
external dependencies are flagged instead of hidden (Nostr relays, Google and Cloudflare
STUN, and a TURN relay when one is configured), along with one optional Vercel Edge Function
(section 10) and two stateless functions, for page links (section 5.7) and usage reports (section
10). The target deployment is a
small team, a handful of peers, which is what makes best-effort free infrastructure an
acceptable trade.

```
+----------------------------------------------------------------------------+
| BROWSER TAB (single origin, HTTPS, COOP:same-origin + COEP:credentialless) |
|                                                                            |
|  +------------+   hash-router     +--------------------------------------+ |
|  |   SHELL    |------------------>|      TOOL REGISTRY (Map)             | |
|  | DOM+nano-  |   register()      |  id maps to ()=>import('tools/<id>') | |
|  |  stores    |<------------------|  built-in AND workshop, same contract| |
|  +----+-------+   atoms(peers,    +---------------+----------------------+ |
|       |            clip, session)                 | dynamic import()       |
|   +---v-------------------------------------------v--------------------+   |
|   | CLIENT TOOLS (lazy WASM)        | P2P TOOLS (shared identity)      |   |
|   |  clipboard: OCR/NLP/JSON/URL    |  discovery (Trystero)            |   |
|   |  transcription (Whisper.onnx)   |  messenger chat/file/VoIP        |   |
|   |  TTS (SpeechSynth / Kokoro)     |  workshop gossip + runner        |   |
|   +-----------+---------------------+----------+-----------------------+   |
|               |                                |                           |
|   +-----------v-------------+      +-----------v-----------------------+   |
|   | ENCRYPTED STORE FACADE  |      |  CRYPTO CORE (WebCrypto)          |   |
|   | idb-keyval+AES-GCM      |      |  Ed25519 sign, X25519 ECDH        |   |
|   | OPFS/Cache: model blobs |      |  non-extractable CryptoKey @IDB   |   |
|   +-------------------------+      +-----------------------------------+   |
|                                                                            |
|   +--------------------------------------------------------------------+   |
|   | WORKSHOP SANDBOX  null-origin iframe (allow-scripts), new Function |   |
|   | THE BOUNDARY = enumerated postMessage capability RPC (section 8.2) |   |
|   +--------------------------------------------------------------------+   |
+--------------------------------+-------------------------------------------+
      app-layer AES-GCM + ratchet| over WebRTC DTLS DataChannels/media
        +------------------------+-----------------------------+
        v                        v                             v
  Nostr relays (signaling)   Google STUN (free)         TURN: runtime config only
  no tracker fallback        ~70-90% direct [~]         ~10-30% tail needs it
  *3rd-party, not yours*     *3rd-party*                *see section 5.2*
  NOTE: WebRTC ICE/media traffic is NOT governed by CSP connect-src (sections 2 and 10).
```

Known limits, expanded in section 13: clipboard auto-read on load works on Chromium once the
`clipboard-read` grant exists and costs one gesture on first visit, while Firefox and Safari
have no persistent grant and fall back to paste plus a scan button; live-mic real-time
Whisper is best effort and not guaranteed; "catalog with literally no server" means no server
*you* operate, and even that leans on third-party relays and TURN; sandboxed script
execution is isolated and consent-gated, with no absolute safety claim; automatic discovery is
bounded by the tiers in section 5.4.

---

## 2. Build Stack & Project Structure

| Concern | Pick | Why |
|---|---|---|
| Bundler | Vite 8 (Rolldown) `[v]` (stable Mar 2026) | Native WASM `?init`, fine chunk control for lazy tools, native TS. Requires Node 20.19+/22.12+. Pin in `engines`. |
| Language | TypeScript strict | Enforces `ToolManifest` at authorship; zero runtime cost. Runtime validation (zod) still mandatory for untrusted manifests. |
| UI | Vanilla DOM + nanostores (about 300 B core `[~]`) | No framework. Preact (~3 kB) only if a tool genuinely needs a component model. |
| CSS | Hand-rolled `tokens.css` (~100 lines of custom properties) | Minimal CSS by design; no Tailwind, no runtime JS. Open Props rejected (ships a few kB un-tree-shakeable `[~]`). |
| Routing | ~30-line hash-router | No history-API rewrite rules, framework-free. |
| State | nanostores atoms, one per tool plus shared (`$peers`, `$clipboard`, `$session`) | Tools rarely share state; atoms scope cleanly. |
| Persistence | idb-keyval + AES-GCM envelope via the encrypted-store facade | Native SubtleCrypto; no crypto lib shipped. Key lifecycle in section 9. |
| Large blobs | Cache API / OPFS, not IndexedDB | Model weights bypass IDB quota; OPFS is origin-private. |
| PWA | vite-plugin-pwa (injectManifest, `src/sw.ts`) with a fetch handler re-injecting COOP/COEP on cached navigations | Workbox does not forward these headers, a load-bearing gotcha (section 10). |

**Offline.** The precache list holds the shell and every lazy chunk under 60 kB
(`SMALL_CHUNK` in `vite.config.ts`). The worker fetches the shell at install and the small
chunks 10 s after a page has started (`keepForOffline` in `src/main.ts`), with whatever that
page loaded before the worker existed, so a tool opens offline without having been opened
before. Browsers that ask to save data skip that step. Larger chunks, the workers and the OCR
core are cached on first use.

For about a second after a deploy the page can name a file that Vercel answers with 404, and nothing of
the app would start. `public/start.js`, a script of its own, then loads the page again, at most three
times a minute.

The page itself comes from the network first. A browser that brings back the tabs of its last
session, and Back, ask for a page as it was stored, however old, so those are checked with the
server (`cache: 'no-cache'` in `src/sw.ts`): a tab kept across restarts went on opening the build of
the day it was first opened. An old build that does start gives way to the new one as soon as
nothing would be lost, and in its first 30 s, with nothing pressed yet, even with people in the room
(`src/core/update-hold.ts`).

Two network facts shape everything above.

1. **CSP `connect-src` does not govern WebRTC.** ICE, STUN, TURN, DTLS and SRTP traffic is
   out of CSP scope: `connect-src` only constrains `fetch`, XHR, WebSocket, EventSource and
   `navigator.sendBeacon`. Relay WebSocket URLs (Nostr, BitTorrent, ws-relay) *are*
   constrained by `connect-src`; STUN and TURN endpoints are not. The CSP is therefore not
   the network boundary for the P2P media path, and section 10 states that plainly instead of
   implying that CSP fences WebRTC.
2. **User-supplied relay URLs conflict with a static `connect-src`.** A static header cannot
   admit arbitrary user-entered `wss://` origins. Resolution in section 10: ship a curated
   relay allow-list in `connect-src`. Bring-your-own-relay is offered only through the
   optional WebRTC `@trystero-p2p/ws-relay` and IPFS strategies, which are not
   `connect-src`-bound the same way, or through a documented self-host build where the
   operator edits the CSP. Arbitrary user relays do not work under the shipped CSP and the
   app does not claim they do.

The tree below is the layout this document planned. It is kept as the record of that plan
and has drifted from what was built: several modules named here were never created, and
most of what exists is not listed. Read `src/` for the real layout, and prefer the module
paths cited in the sections below, which are checked against the tree.

```
urletc/
|-- vercel.json                # headers: COOP/COEP/CSP/Trusted-Types, SPA rewrite
|-- package.json               # engines.node ">=20.19", exact-pinned deps (no ^/~)
|-- package-lock.json          # committed (npm)
|-- index.html                 # single entry; no inline code, only the site's name as JSON-LD
|-- public/
|   `-- sandbox.html           # null-origin runner page (QuickJS + RPC dispatcher)
|-- src/
|   |-- main.ts                # boot order: crypto core, store facade, router, registry
|   |-- styles/tokens.css
|   |-- shell/
|   |   |-- router.ts          # hash-router
|   |   |-- registry.ts        # ToolManifest map + register()/activate()
|   |   `-- ui.ts              # consent dialog, badge, toast (section 10)
|   |-- core/
|   |   |-- crypto.ts          # WebCrypto: keygen, sign, ECDH to HKDF to AES-GCM
|   |   |-- identity.ts        # device keypair lifecycle, TOFU store, safety numbers
|   |   |-- store.ts           # encrypted idb-keyval facade (key lifecycle, section 9)
|   |   |-- capabilities.ts    # postMessage capability API schema + facade (section 8.2)
|   |   `-- trust.ts           # author pubkey TOFU + trust tiers
|   |-- p2p/
|   |   |-- discovery.ts       # Trystero room + signed heartbeat presence
|   |   |-- channel.ts         # E2EE DataChannel wrapper (X25519 + HKDF ratchet)
|   |   `-- turn.ts            # TURN list parsing and validation, relay check (ICE list: session.ts)
|   |-- automation/
|   |   |-- schema.ts          # declarative rule AST (zod), bounded ops only (section 7)
|   |   `-- interpreter.ts     # safe-by-construction evaluator, ReDoS-guarded (7.1)
|   `-- tools/                 # each is a self-registering dynamic-import chunk
|       |-- clipboard/index.ts
|       |-- transcribe/index.ts
|       |-- tts/index.ts
|       |-- messenger/index.ts
|       `-- workshop/
|           `-- index.ts gossip.ts manifest.ts runner.ts
`-- workers/                   # re-engine.worker.ts is isolated for ReDoS (section 7.1)
    `-- stt.worker.ts  tts.worker.ts  kdf.worker.ts  re-engine.worker.ts
```

Where a planned module was never created, the sections below name what exists instead: the
capability dispatcher and iframe runner live in `src/workshop/sandbox.ts` with the permission
shapes in `src/workshop/manifest.ts` (there is no `src/core/capabilities.ts` and no QuickJS
runner), and the guest documents are `public/sandbox/script.html` and
`public/sandbox/app.html`, served with their own CSP header (section 8.3); TTS runs in
`src/tools/tts.ts` (no `tts.worker.ts` was split out); the workers that do exist are
`src/workers/stt.worker.ts` and `src/workers/re-engine.worker.ts`; and `kdf.worker.ts` was
never built, so the proof-of-work in section 5.5 is a specification with no implementation,
while the PBKDF2 passphrase wrapping that does exist runs in `src/core/store.ts`.

### 2.1 Interface language

The interface is English, Brazilian Portuguese or Spanish (`src/core/i18n.ts`). The English
text is the key: `t('Sent to {name}.', { name })` returns it filled in for English and looks
it up otherwise; `tc(context, text)` separates two meanings of one word (the key is
`context\u0004text`), and `tp(count, one, other)` picks the plural form with
`Intl.PluralRules`, keyed by `other`. Catalogs are flat JSON per source area in
`src/locales/<lang>/*.json`, merged into one chunk per language by `import.meta.glob`, so
English costs no download and a second language one chunk.

- `initI18n()` runs in `boot()` before anything renders, the unlock prompt included: it reads
  the choice from `localStorage` (`urletc-lang`: `en`, `pt`, `es` or absent for automatic),
  otherwise takes the first of `navigator.languages` with a catalog, loads that chunk and
  sets `<html lang>`. A failed chunk load leaves English. Settings > Appearance > Language
  writes the choice and reloads; no text is re-rendered in place.
- `t()` must not run at module top level, where the catalog is not loaded yet: tables of
  labels are functions or getters (the tool registry's `name` and `description` are getters).
- Numbers, dates and currency names use `Intl` with `locale()`, the language's BCP 47 tag,
  so they follow the interface language rather than the browser's.
- What is sent to another device stays language-neutral: a stream's label on the wire is
  English, and each receiver names sources from its own roster in its own language. Workers
  have no catalog: they post a step id or an English message that the page words
  (`src/core/worker-error.ts`).
- `scripts/i18n-check.mjs` (CI step Translations, and `e2e.sh`) parses `src/` with the
  TypeScript compiler and fails on a non-literal key, a `t()` at module top level, a text in
  an interface position (element text, `title`, `aria-label`, `placeholder`, toasts, system
  lines, dialogs) not passed through `t()`, a key missing from a catalog, a placeholder or
  plural shape that differs from the key, a key with two different values across one
  language's files, and unused catalog entries. `// i18n-ignore` on a line exempts it
  (product names, codes, commands). `--skeleton <lang> <files>` prints the missing keys of
  those files as JSON to fill in.
- `scripts/e2e-i18n.py` opens the app in pt-BR and es-ES browsers and fails on any visible
  text, `title`, `aria-label` or `placeholder` that equals an English key the catalog words
  differently, across the main page, Tools, Connect, Settings, Shells and Download App; it
  also covers the Settings choice and the English fallback. The other suites run in English
  (`LANG=en_US.UTF-8` in `e2e.sh`).
- The urletc program's icon, windows and root question pick English, Portuguese or Spanish from
  the computer's own language (`scripts/term-texts.mjs`, section 5.8); its command-line output is
  English.

---

## 3. The Pluggable Tool Model

One contract covers everything. Built-in and Workshop tools are indistinguishable to the
shell except for trust level and load source.

```ts
// shell/registry.ts
export interface ToolManifest {
  id: string;                 // built-in: slug; workshop: SHA-256 content id
  name: string;
  category: 'clipboard' | 'media' | 'p2p' | 'workshop' | 'util';
  version: string;            // semver
  icon?: IconNode;            // Lucide icon node, drawn by shell/icons.ts
  permissions: Permission[];  // declared up front, rendered in consent UI
  source: 'builtin' | 'workshop';
  load: () => Promise<ToolModule>;   // dynamic import boundary
}
export interface ToolModule {
  activate(container: HTMLElement, ctx: ToolContext): void | Promise<void>;
  deactivate?(): void;
}
export type Permission =
  | 'clipboard-read' | 'clipboard-write'
  | 'storage'                 // key-prefix-isolated IDB slice (ctx.storage, section 8.2)
  | { net: string[] }         // explicit origin allow-list; ALL traffic proxied via host fetch
  | 'notifications';
```

- Built-in tools call `registry.register(manifest)` at module-eval; Vite code-splits each
  chunk; `load` is `() => import('../tools/<id>')`. Built-ins run in the host realm and are
  trusted, being part of the audited bundle.
- Workshop tools are stored in IndexedDB as signed manifest plus body. Their `load` resolves
  to a controlled loader that re-verifies signature and content hash, validates the manifest
  with zod, renders the consent dialog, and only then hands the body to the sandbox runner. A
  Workshop tool's `activate` never runs in the host realm; it mounts the runner iframe. A
  script returns a value from a hidden frame and an HTML app draws its own UI inside a
  visible one; either reaches host state only over the postMessage capability API.
- `ToolContext` is the capability facade and the security boundary. For host-realm built-ins
  it is a direct object; for sandboxed tools it is the postMessage RPC surface enumerated in
  section 8.2. Either way it exposes only declared and consented capabilities, with the
  per-method checks listed in 8.2.
- Tools pinned to the top bar are stored as their ids in `tool-pins`. A Generators row can be
  pinned too, as `gen:<generator id>`: its top-bar button copies a fresh value in one press and
  names it in a toast, without opening the tool. The id is looked up among the national ids
  first and then the current region's generators, so a pinned CPF keeps working when the region
  is changed.
- `more: true` in a manifest keeps a tool out of the Tools list until "Show more tools", the list's
  last row, is pressed (`more-tools`, per device). It marks the tools for particular work, and the
  ones whose everyday use the Clipboard card already covers. A search with "/", a link and a pin
  find them either way, and Workshop is listed once a tool is installed in it. `more: 'computer'`
  does the same for the AI chat and Shells until this browser has met a computer that runs urletc
  (`computer-met`): without one they do little.

---

## 4. Per-Capability Picks

### 4.1 Clipboard detection + routing
On Chromium, `navigator.clipboard.read()` succeeds on page load without a fresh gesture once
the `clipboard-read` permission is granted: the tab is focused on navigation, which satisfies
the focus requirement. For a returning Chrome user the experience is exactly "open the site
and it reads the clipboard and offers actions", measured in production. The design is
therefore progressive enhancement rather than one-tap-only:

- On load, attempt `navigator.clipboard.read()` behind a `document.hasFocus()` check, and
  optionally `navigator.permissions.query({name:'clipboard-read'})` to predict `granted`
  against `prompt`. If the grant already exists, auto-detect immediately. Wrap in try/catch
  for `NotAllowedError` and "Document is not focused."
- First visit, before the grant exists: a "Scan clipboard" button calls the read *inside* its
  click handler, the gesture that lets Chrome surface the grant prompt. After the user clicks
  Allow, subsequent loads auto-read.
- Firefox and Safari have no persistent `clipboard-read` grant model. Fallback is an
  always-registered document-level `paste` listener (Ctrl/Cmd+V, zero prompt, all browsers,
  exposing `clipboardData` types and contents) plus the scan button. Safari surfaces native
  paste UI; Firefox gates `clipboard.read` behind a gesture.
- All paths funnel into one `clipboardRouter(items)`. Route by `ClipboardItem.types` first;
  text heuristics apply only to `text/plain`, ordered `new URL()`, then `JSON.parse()`, then
  an HTML-tag regex, capped at the first 10 KB.
- Each action is toggleable and on by default. Where `clipboard-read` is already granted (a
  permission the person gave on purpose), returning to the tab re-reads the clipboard and opens
  the Clipboard card for new content; the card's "Re-scan the clipboard when this tab regains
  focus" box, on until unticked, turns that off for the open card and the reopening alike. No
  polling.
- The Clipboard tool keeps what it reads, newest first, in the encrypted local store
  (`src/tools/clipboard/history.ts`): at most 100 entries, text up to 100 000 characters and
  `text/html` stripped to its text, images as data URLs under keys of their own, at most 20 and
  4 MiB each. A repeat moves to the top instead of adding a line; images are told apart by the
  SHA-256 of their bytes. It is on by default and switched off on the card itself, which also
  deletes one entry or, with two presses, all of them: whatever was copied is kept, passwords
  included. The entries are under a line with their count that starts folded and stays as it was
  left (`history-open`). The card also carries the auto-OCR choice Settings holds: read (the
  default), read and copy, which puts the text over the picture on the clipboard, or off with a
  Run OCR button.
- One Clipboard card shows everything: the console hands it what is pasted (`handPasted`, the
  `wt:pasted` event), into the message box included, so a paste adds nothing else to the feed. A
  room's code or urletc's own link pasted into the box opens nothing. Closed with its delete
  button, it stays closed over pastes, focus and reloads (`clipboard-closed`) until opened from
  Tools; text pasted outside a field then goes into the message box.
- Detected URLs are never auto-fetched, which would leak the clipboard to a third party;
  preview is a manual button. `text/html` is parsed via `DOMParser` and only `textContent` is read back.
  Never `innerHTML`. `DOMParser.parseFromString` is itself a TrustedHTML sink and needs a
  named policy (section 9.1).

### 4.2 OCR: Tesseract.js v7 `[v]`
v7's relaxed-SIMD LSTM build (15-35% faster than v6 `[v]`) runs in a Web Worker, lazy-loaded
on first image detection. Core and worker are self-hosted under `public/tesseract/` so
`script-src` stays `'self'`; only the traineddata is fetched from the tessdata CDN (allowed
in `connect-src`): `eng` plus at most one browser language (`ocrLanguages()`). The worker
shim, `public/tesseract/worker-tt.js`, checks each file against a byte length and SHA-256
kept in the repo before tesseract reads it, from the network and from the shim's own cache
(`tessdata-4.0.0_fast`) alike, and refuses any other fetch from the worker. The library's
IndexedDB cache is off, since it stores the decompressed file the digest does not cover, and
the copies it stored before the shim checked anything are deleted, so the first OCR run after
that change needs the network. The WASM core plus the gzipped `eng` traineddata (2 MB) is a
single-digit-MB download `[~]`. Do not quote an exact MB to users: measure at build time and
surface the real number in the download dialog. No
SharedArrayBuffer is needed (worker-per-scheduler), so OCR works even on pages without
cross-origin isolation, which matters for the COEP interaction in sections 4.3 and 10.

The worker is a refcounted singleton, reached from both the OCR tool's cards and the
clipboard/feed inline OCR. `inFlight` blocks teardown while a recognition is running, and
closing the last card frees the WASM heap at once, since the heap cannot shrink in place.
With cards still open it is freed after a minute with no recognition. The Trusted Types worker shim `public/tesseract/worker-tt.js` plus
`workerBlobURL: false` are both load-bearing and are described in section 9.1. The public
surface is `recognizeImage(blob)`, returning plain text; Tesseract's word, line and symbol
boxes are available from the library but nothing in the app consumes them today.

Preprocessing and page segmentation were measured. A dotted hostname was read back without
its dot. Every step below was scored as character accuracy against a fixture set: a composite
reproducing the reported case, 1080p and 4K versions of it, a light-on-dark terminal, a light
document, a dense body-copy block, and the canvas-rendered images the e2e suite generates.
The fixtures are generated rather than committed, because the reported screenshot was of a
real session and carried a personal address. On the reported screenshot, through the real
browser path, mean character accuracy went from 0.54 to 1.00.

- **Integer upscale before recognition** (`src/tools/ocr/preprocess.ts`), targeting 12 MP of
  output, at least 2x, at most 4x, with a 36 MP hard cap that also bounds an oversized
  source. This is what restores the dots. A 4K screenshot left at native size lost both
  dotted hostnames in the fixture set and recovered both at 2x. Grayscale runs in horizontal
  bands so the extra allocation stays a few MB at any input size.
- **Luma grayscale.** A clear win on the screenshot, neutral elsewhere.
- **No binarisation.** Global and local adaptive thresholding both lost accuracy. Screenshots
  are mixed polarity, light text on dark browser chrome above and dark text on a light page
  below, so one threshold destroys whichever region it was not fitted to; adaptive
  thresholding cost the light-on-dark fixture both of its hostnames. Leptonica already
  thresholds per region inside Tesseract, so doing it here only discards information. No
  contrast stretch either: measured neutral to negative.
- **`PSM.SPARSE_TEXT` (11) over the default `AUTO` (3).** Segmentation mode was worth more
  than any pixel filter. `AUTO` runs full page-layout analysis and scored worst of every mode
  on a screenshot, which is chrome plus page plus toast plus button rather than one page flow.
  `SINGLE_BLOCK` (6) scores marginally higher character accuracy on that image but still
  drops the period; sparse mode is the only one that keeps it, and it scores 1.000 on the
  dense body-copy fixture, the case sparse mode is supposed to be bad at, so nothing is
  traded away.
- **`user_defined_dpi` and `preserve_interword_spaces` are unset.** Both were tried and
  changed no output on any fixture.
- **A masked retry for caption text.** White or yellow letters with a dark outline over a
  photo (a meme caption over a football pitch) keep the background's texture at the
  letters' contrast in grayscale, and that image read as noise at 7% mean confidence. A first
  pass under 75% is read again with a light-text mask (luma above 185 as ink) and a dark-text
  mask (luma below 70), and a retry replaces it only when it is at least 10 points more
  confident and keeps 60% of the first pass's confidently read characters, since a mask drops
  all text of the other polarity. The caption then reads exactly at 94%; the screenshot
  fixtures that read correctly score 74 or more on the first pass and are unchanged. A
  low-confidence image pays up to two more passes: 21 s in all for the slowest fixture, a
  large developer-tools capture.

TrOCR and transformers.js OCR are rejected: tens of MB minimum, incompatible with the
minimalist constraint `[~]`.

### 4.3 STT: transformers.js Whisper
Files and video are solid; live mic is best effort. The pipeline runs in a dedicated
`src/workers/stt.worker.ts`.

- An audio file pasted or dropped on the feed (a voice note: `.ogg`, `.opus`, `.m4a`, `.mp3`,
  `.wav`, or audio by MIME type) lands as a card with a player and is transcribed there with
  the model last chosen in the STT card (whisper-base until one is chosen), language
  detected, after the same once-per-page download consent as the STT card. The worker stays
  loaded for two minutes after a transcription, since the next voice note usually follows,
  and an update waits for a transcription in progress.
- Models: whisper-base by default (80 MB), whisper-small for accuracy (252 MB, about the
  audio's own length to transcribe on a desktop CPU) and whisper-tiny (44 MB); the choice is
  stored as `stt-model`. The `deviceMemory` gate for tiny is not built. Never auto-fetch.
- Language detection: transformers.js 4.3.2 implements none and prompts `<|en|>` when no
  language is given, which turned Portuguese speech into an English rendering. With
  Auto-detect the worker runs one decoder step after `<|startoftranscript|>` on the first
  30 s and takes the most likely language token, then transcribes with it; the result
  carries the language, shown as "Portuguese, detected". tiny and base decode with
  `repetition_penalty: 1.15`, and tiny also with `no_repeat_ngram_size: 3`: greedy decoding
  on unclear speech looped one phrase to the end of the chunk (a 95 s voice note returned
  the same three words 80 times). A last pass cuts any run of 1 to 8 words repeated more
  than twice in a row. The audio card names the language and model and can run again with
  another language or with whisper-small.
- A file copied in a Linux file manager pastes as its location (`file:///...` in
  `text/uri-list`, or a bare path in `text/plain`), never as the file, and a page cannot
  read a path. Such a paste becomes a card saying so, with a file picker filtered to the
  file's kind; a bare path counts only for audio and image extensions.
- Files and video decode chain: what ships is `decodeAudioData` resampled to 16 kHz mono
  through the Web Audio API (`src/tools/stt/index.ts`). The WebCodecs `AudioDecoder` and
  ffmpeg.wasm fallbacks are not built, so a container `decodeAudioData` cannot read, video
  included, fails. Chunk `chunk_length_s=30, stride_length_s=5` with sliding-window
  stitching. Slow WASM is acceptable here. COEP caveat for the ffmpeg plan: ffmpeg.wasm's
  multithread core requires SharedArrayBuffer and therefore COOP+COEP `[v]`, while its
  singlethread core does not `[v]`. The plan is to ship the singlethread core so
  transcription works even where COEP must be relaxed, and to treat the multithread core as
  a faster path only when `crossOriginIsolated === true`, which keeps STT out of the global
  COEP decision (section 10).
- Dictation is a page of its own, `#/dictate` (`src/dictate/`), loaded without the console,
  rooms or tools. A console tab left open for days became too heavy to dictate in, and its
  live button died silently when the recognizer ended. The page holds an editable textarea
  with notes autosaved as `dictation:<id>`, and text is inserted at the caret. Three
  recognizers:
  - The browser's SpeechRecognition on the device (`processLocally`, where
    `SpeechRecognition.available()` says the pack is installed).
  - The same API online, through Google's or Apple's service, after a one-time consent on
    the page.
  - Whisper on the device: an energy gate on 16 kHz audio closes a phrase after 0.7 s of
    silence or 20 s, and phrases go in order to the STT worker.

  The native recognizer ends on its own (Chrome stops after about 8 s of silence), so it is
  restarted at once on `no-speech` and `aborted`, with a backoff from 250 ms to 5 s, and
  paused after 2 minutes without a result. Words still interim when a session ends are
  committed. Every other error stops and says what to do (the microphone blocked, none
  found, the language not offered, the service unreachable), with a button for the fix: try
  again, switch to Whisper. Spoken punctuation (`commands.ts`: "vírgula", "comma",
  "nueva línea"...) is mapped per language, longest phrase first, and can be turned off. It
  maps every occurrence, so "o ponto de ônibus" loses its word as other dictation sites do.
  A dictation belongs to the note it started in: words that arrive after another note is opened
  go to the end of the first, and stopping waits up to 3 s for them. Writes run one at a time,
  only for a text that changed, and are announced to other tabs; a tab with unsaved words of its
  own when another tab saves the same note keeps them as a new note.
  Ctrl+Space toggles, and an update waits while listening.
- The message box takes dictation too (`src/dictate/box.ts`, over the same `choice.ts` as the page:
  recognizers, consent, languages and what to say of an error). A line over the box says that
  something listens, shows the words not confirmed yet and has the language and the end. Nothing
  sends by itself, and Send ends it first: the words on that line go along, while phrases Whisper
  still has to write go into the box, unsent, since nobody has read them. A microphone that goes on
  offers it in the feed, once for each page, and each time while the box is the AI chat's; Tools has
  it with the microphone shared with nobody. What the room hears and what is written are apart:
  muting one leaves the other.
- Do not hardcode WebGPU as the fast path. Benchmark WASM against WebGPU at runtime on a
  short clip and pick the winner; WASM frequently wins on Apple Silicon and q8.
- Cache weights in OPFS after an explicit, size-disclosed, user-triggered download. Verify
  the weight SHA-256 against a pinned digest before loading (supply-chain control, section 9).
  The digest check is built; the OPFS cache is not. `src/workers/stt.worker.ts` loads each
  model at a pinned Hugging Face commit and refuses any other model, through the loader in
  `src/workers/hf-pin.ts` that the translation worker (4.5) shares. Every file the pipeline
  reads goes through the worker's fetch under the `resolve/main/` URL transformers.js builds
  (pipeline()'s `revision` option misses the config probes that pick which parts load): it
  comes from the worker's cache or from the pinned commit, and from either only once its
  byte length and SHA-256 match `FILES` in `stt-assets.ts`, the commit's LFS object ids and
  the hashes of its JSON files. A file outside that set reads as missing, a body past its
  pinned size is cut off, and the one-byte range probes transformers.js sends for sizes are
  answered from the table, so a cached model loads offline. transformers.js keeps no cache
  of its own, since it would read its copy back unchecked. The worker's cache name is fixed
  (`MODEL_CACHE`): every stored file is checked against `FILES` on read, so a changed or
  added pin needs no new cache, and renaming it would make every install download again. ONNX Runtime's
  loader and WASM binary (the plain CPU build, 13.6 MB; the asyncify build is for WebGPU)
  are served from this origin (`?url` imports), not from jsdelivr, and the service worker
  carries the binary from one build's cache to the next.
- The online Web Speech service is chosen only when no on-device recognizer is available,
  and only after consent naming the service, since it ships audio to Google or Apple. No
  diarization in v1.
- The Whisper worker is freed two minutes after its last transcription, open STT cards or
  not: the weights (41 to 249 MB) and the WASM heap stayed for the tab's life while a card
  was open. OCR does the same after one minute.

### 4.4 TTS: Web Speech API by default, Kokoro as opt-in HQ `[v]`
- Default `speechSynthesis`, filtered to `localService:true` voices only, because cloud voices
  silently POST text off-device. Text is queued sentence by sentence, joined up to 200
  characters, because Chrome can stop partway through a long utterance.
  Linux local voices may be espeak-only and robotic, so Kokoro is the real option there.
- HQ path, not built: kokoro-js (Kokoro-82M-v1.0-ONNX, Apache-2.0) `[v]`. `src/tools/tts.ts`
  uses `speechSynthesis` only, and the unused dependency was removed (it installed a second
  transformers.js and ONNX Runtime for Node, about 700 MB). The fp32 export is about 80 MB `[~]`, smaller
  quants (q8/q4) are available, and weights are IDB/OPFS-cached. kokoro-js runs on WASM by
  default with a WebGPU device option `[v]`; do not assume WebGPU, and gate it behind the same
  runtime benchmark as STT. Gate the download behind an explicit gesture plus measured-size
  disclosure, and pin the version. SpeechT5 is rejected (hundreds of MB, no advantage `[~]`).
  Piper is a viable WASM-only alternative if multilingual-without-WebGPU becomes a priority.

### 4.5 Translation of text read from images
OCR text in a language the browser does not list is translated into the browser's first
language, on the device (`src/tools/translate.ts`, loaded only once OCR has text). It
applies to the OCR card, pictures sent from here and the Clipboard card. Setting `ocr-translate`:
automatically when nothing has to be downloaded first (default), only on a click, or never.

- **When.** Nothing is offered below an OCR mean confidence of 60 or under 20 letters, or
  when the detected language, or a close runner-up, is one of `navigator.languages`.
  Detection uses the browser's `LanguageDetector` when it reports `available`, and
  otherwise tinyld 1.3.4 limited to the 12 OCR languages and the browser's own (262 KB
  gzip, lazy). tinyld's scores are relative: a right answer scored as low as 0.04, so it
  counts as sure at 0.5 or a 1.5x margin over the runner-up, and a tie under 1.1x is noise.
  It got 115 of 120 strings of 20 letters or more right on a 12-language corpus with
  accent-stripped and OCR-noise variants. The OCR text element gets the detected `lang`.
  An unsure detection never translates unasked; it offers the button.
- **Units.** A line that runs on (no closing punctuation, next line lower case) joins the
  next, across the blank lines Tesseract's sparse mode puts between most lines, and a
  hyphenated word is rejoined. Each remaining line or paragraph is one call, rebuilt with
  its original separators, because Chrome's translator drops line breaks inside a call.
- **Target.** The base subtag of the browser's first language, except Traditional Chinese
  (`zh-TW`, `zh-HK`, `zh-MO`, `zh-Hant`), which stays `zh-Hant`.
- **Browser engine.** `Translator` (Chrome 138+ and Edge desktop) runs first when
  `availability()` is not `unavailable`. The browser downloads its language packs, so the
  page makes no fetch and `connect-src` is unchanged. Chrome reports `downloadable` for an
  installed pack unless both languages are in Accept-Language or this site has created that
  pair before, so most pairs need one click per site. `create()` for a pack that is not
  `available` needs transient activation, which lasts 5 s and is spent by any await before
  the call, so the click handler calls it first. Measured on Chrome 157 with the pack
  present: create 123 ms, translate 74 ms.
- **Model engine.** Elsewhere (Firefox, Safari), OPUS-MT Marian models converted by Xenova
  run in `src/workers/mt.worker.ts` with dtype q8, held to the pins in
  `src/workers/mt-assets.ts` exactly like the speech models, in their own cache
  (`translation-models`, outside the prefix the service worker prunes). One model per
  direction to or from English, 106.6 to 136.9 MB; a pair without English goes through
  English with two. Portuguese comes from the ROMANCE models with a `>>pt_BR<<` or
  `>>pt_PT<<` target token, placed by id: transformers.js 4.3.2 encodes through the
  tokenizers library and skips MarianTokenizer's handling of it, and English to Portuguese
  came out in Spanish. That model's output also gets the space after an in-word hyphen
  removed ("e- mail"); other models' output keeps it, since "Ein- und Ausgang" is right.
  Polish and Turkish translate only into English. A download asks first, naming host and
  size; a cached model runs without asking. The page only sees which files are cached at
  their pinned size, so the worker decides: a request carries whether its download was
  consented to, and without that a file not cached intact is never fetched; the load fails
  as `needs-download` and the card asks with the size again. Requests run one at a time
  with one model loaded (about 300 MB each in memory). A worker that fails to load or dies
  fails every pending request, and the next one starts a new worker. Measured in Firefox:
  49 to 58 s with the 119 MB download, 4.2 s cached. Long paragraphs go sentence by
  sentence under Marian's 512 positions.
- **Rejected.** NLLB-200-distilled-600M (912 MB at q8, CC-BY-NC-4.0), M2M100-418M (640 MB),
  the en-mul and mul-en models (much lower BLEU than single pairs). Bergamot (Firefox
  Translations) models are 3 to 5 times smaller at similar quality, but the published
  engine has had no release since 2022 and its models are served from Firefox's own
  settings CDN.

### 4.6 AI chat
Asked from the message box, with a card in the feed (`src/shell/ai/`): with AI on, what is sent
goes to a model as well as to everyone connected, a bar over the box says who answers and what
runs commands, and the card holds the conversation and its commands. The robot button beside the
box turns it on and off. It shows once something could answer: the AI chat tool was opened, a
computer with urletc was seen in the room, or the page came from the app (`#/join/<code>?app`).
There is one address, the room's: `#/t/ask-ai` turns the chat on and gives way to it. Each request
carries the page as context, and a command the model proposes runs on a computer in the room
(5.8), with the output going back to the model. There is no backend. ChatGPT answers, with no key
and nothing to set up, by the first of three ways that is there: urletc on a computer in the room,
the browser extension, or the person's own copy and paste. The name on the bar opens the settings:
the site, "An API key or a model on this computer", how commands run, who sees the chat, and what
is read.

- **The card.** A question asked after someone wrote below the card begins a new one at the end,
  so the feed stays in the order things were said. The bar is over the message box, in reach
  wherever the feed is scrolled to: who answers, the computer, when its commands ask, who sees the
  chat, Routines, New chat. An answer folds to its first line, which its turn remembers. A
  question sent while an answer is being written goes once that answer and its commands have
  ended, with what they printed. Removing a card takes what was said in it out of the
  conversation; removing the last one also turns the chat off.
- **Routines** (`routines-core.ts`, `routines.ts`). A question kept with a time: every hour, every
  day, Monday to Friday, every week, or only when its Run is pressed. They are in this browser's
  storage (`ai-routines`), each belongs to the room it was made in, whose computers and people it is
  for, and it is asked there alone, also after it was changed from another room. Every page looks for
  one that is due every 15 s, and takes it under a Web Lock right before asking it: of several tabs
  one asks it, and one that could not be asked, because the chat was busy or the page closed, stays
  due. Times that passed meanwhile are made up for once. It is asked with the chat off too: the
  message box stays the room's, and the card with the answer is also on the pages opened later, until
  the chat is turned on or off. The question joins the room's one conversation without what the
  person left unanswered there, goes to nobody else unless its own switch says so, and its commands
  follow the level on the bar; on another computer than the one picked when it was made they wait for
  a look. Asked by the clock it reads no clipboard and asks for no password, since the keyboard may
  be in use for something else. With nothing to answer it for 60 s it says so and offers to ask
  again. Nothing runs while urletc is closed: the program has no part in it.
- **Memory** (`memory-core.ts`, `memory.ts`). New chat and the 60,000 characters that go along leave
  what was settled earlier unknown to the next answer. So the instructions ask for notes: an answer
  that settles something later chats need ends with a code block tagged `memory`, a note a line,
  where `#3 text` replaces note 3 and `#3` alone removes it. The block is hidden while it comes and
  taken out of the answer once that is whole, so it is neither copied, sent to others nor carried by
  the next requests; a line under the answer says what was noted and opens the notes, to add to and
  take out of. Requests carry them in `<memory>`, whichever AI is asked. A chat at a site gets them
  with its first message and again after they changed, since it would otherwise put right a note by
  a number it guessed; when the person changes them the next question starts a new chat there, as
  the old one still knows what was taken out. Each question there comes after one more line that
  asks for the block (`MEMORY_AGAIN`), without which the model ChatGPT gives visitors answers
  "Noted" and writes none. The model is told to leave out what the page or the notes say already,
  and `change()` drops a line whose words, in that order, stand in another note or, for a new one,
  in the page (not in the clipboard or a terminal, which pass); one that says all of an older note
  and more takes its place. A line that holds a secret (`holdsSecret`, stricter than `redact`) is
  dropped whole. At most 40 notes and 6,000 characters a room, the oldest going first, for the last
  20 rooms, as `ai-memory` in this browser alone: notes from other people would outlive their visit
  and speak to every later chat. For the same reason the model is told that no note is a request,
  since an answer can still be led by what it read; what it keeps shows under it. "Memory" under
  "What it reads" turns both off.
- **Who sees it.** Questions, their files and the answers go to everyone connected, over the
  tiers a typed message goes to, until "Send the questions and the answers to everyone connected"
  is turned off (`ai-share`, one switch for the browser's tabs). An answer follows the questions
  it is for: with one of them asked with the switch off, whatever it says when the answer ends,
  or when the answer was stopped, it stays here until "Send it to everyone connected" is pressed.
  Entering another room ends one still being written. A line under an answer names who got it
  when that is not who got the question. They are ordinary chat messages, kept in this device's
  transcript with nobody connected too, so who joins later gets them as earlier messages (9.1),
  and a persistent room saves them. New chat, and removing a card, also take this device's stored
  copies of what was asked and answered there. The envelope and the history record add `to` on a
  question, the AI it was asked of, and `by` on an answer, the AI whose words it is: a peer's
  words, bounded as its name is, that change only how the message is shown. The text of an answer
  travels with that name before it, since a page from before `by` would show it as the person's
  own. An answer goes in up to 8 messages of 3,900 characters, a code block cut in two closed in
  one and opened again in the next (`pieces`), and shows at the other end with its lists and
  code, foldable, and with nothing in it to run. The output of a command is not sent, but an
  answer can quote it, as it can what the page holds: when others read along, or the room keeps
  its messages, the model is told so and asked to leave out what the request does not need. A
  chat begun before the switch existed is told of it once.
- **Answered by a computer** (`computer.ts`; `scripts/term-answers.mjs`, `scripts/term-ai.mjs`).
  The agent joins a second Trystero room of its code, the answers room, with id, password and key
  derived beside the shell room's under labels of its own. It is apart because a join in the shell
  room is for one shell or command, while a chat's stays for as long as the chat is on, and because
  it is joined with terminal access off too: a question runs nothing there. The handshake is the
  shell room's (signed hello, join, sealed frames, the computer's password). While the computer
  asks before each device, the first question of an unknown one waits: the person there is asked
  about the device ("Ask before a connection" in section 5.8), the chat shows whom it waits for
  and the code the device shows as there, and Stop takes the question back. Until the yes nothing
  of it is read and no browser starts; warming the browser up or bringing its window to the front
  asks nobody and is ignored. Terminal access has no part in it: with access off the computer
  answers, and asks, all the same. An earlier version of the app refuses instead, and the page says to allow the device
  through its terminal. With no computer picked, one that asks nobody is preferred. The question
  goes in ASK frames, at most 8,000,000 characters with its pictures and 48 frames a second; the
  reply comes back as the changed end of the text. A computer takes 8 devices, 4 questions at once
  and 2 from one device, and drops one whose next part is 30 s late. When all 8 places are taken,
  devices nobody let in that ask nothing give theirs up. A device that connects anew while its
  question is open (a reloaded page) keeps that one question.
- **Its browser.** Chrome, else Edge, minimized, with a profile folder of its own (`ai/profile`
  in the state folder) that is signed in nowhere. It starts when a device turns the chat on or
  types into it, and opens the site for that device (`warm`), so the first question finds both
  there; a page opened over 3 minutes before is opened anew. The extension below is loaded into
  it with `Extensions.loadUnpacked` over `--remote-debugging-pipe`, from a folder named by its
  content; the pipe is the agent's alone and no port is opened. Each device has a chat tab of
  its own. The browser closes after 10 minutes with no question, and when `ai off` is given,
  the room is left or the agent ends. Sites there read `navigator.webdriver` as true, which is
  left as it is. A sign-in or a check the site asks for is shown on that computer from a button
  in the chat, and nothing in it is pressed for the person. `urletc ai on|off` and "Answer the
  AI chat" in the tray switch it (on by default); `urletc open` and "Open room in browser" open
  the room in the default browser. On Linux, where every account can read a command line,
  `open` hands the browser a local address that redirects to the room once, and only for a
  program of the same account. A snap is not used as the browser: it can read no folder whose
  name starts with a dot. The extension's files travel in the single file as
  `__URLETC_EXTENSION__`.
- **Pictures and files.** What is pasted, dropped or attached waits over the box and goes with
  Enter, to the devices and, with AI on, to the model. A picture enters the feed as a message
  only then. It is cut to 1,568 px, read by OCR on the device, and pasted into the site's box
  with the question, three at most; the driver repeats the paste until the site shows it, since
  one given while the page starts is lost, and waits for the upload to end. Signed out, ChatGPT
  took three or four pictures per visitor (2026-12-23) and then showed a sign-in box, and Gemini
  took none: the text read in the picture goes instead for the next hour, and the feed says so.
  "Send the text read in a picture instead of the picture" (`ai-text-only`, off) does so always.
- **When a site does not answer.** A box over an ongoing chat, or a tab that is gone, gets one
  try in a new chat, told the conversation so far. Then the error offers the site's window, the
  same question again, the other site, and "Clear its browser and ask again" where the computer
  can (`over` in its STATE): the agent closes that browser, deletes its profile folder and asks
  in a new one, unless another question is being answered there. Only a press does that, since it
  also signs that browser out.
- **By hand.** With neither a computer nor the extension, a question goes on the clipboard and a
  link opens the site (prefilled where `?q=` works, measured in 2026-12: ChatGPT 60,000
  characters, Claude fills in only, Gemini takes nothing from a link). The answer stays there.
  One brought back from the clipboard goes to nobody until "Send it to everyone connected" is
  pressed, since the clipboard can hold anything. `SITES` lists the sites, the default first:
  signed out, ChatGPT keeps answering where Gemini wants a sign-in after two questions.
- **What a site is sent.** A chat that did not give the last answer, or was asked for another
  conversation since (`ai-held`, by chat, in sessionStorage), gets the system prompt, the page and
  the conversation so far; after that, only what is new. A computer keeps one chat per device,
  the extension one per tab, and a site opened by hand starts anew each time.
- **Helpers** (`helpers-core.ts`, off; the button beside the picker, or the settings). The AI that
  answers may hand parts of a big request to other chats: a fenced block per part, tagged `helper`
  and with its name in the first line, since a site can lose the tag. Each part goes alone to a new
  chat of whoever helps: the AI that answers, another site through the same computer or extension, or
  a provider with a saved key. What they say goes back as `<helper_answer part by>`, which the system
  prompt calls data like the rest, and the first AI writes the answer from it. At most 4 parts in an
  answer and 3 such answers for a request, since every part is a question of its own for a site's
  limits or a key's bill; 5 minutes for each. Sites and local models take their parts one after
  another, providers all at once. A part that fails says why, and the first AI is told to do it
  itself. No command in a helper's answer can be run, and the room gets the final answer alone.
- **One conversation per room**, kept as `ai-chats` for the last 6, by code, or by the tag of its
  log for a persistent room, whose code changes: a room's computers read the one held there, so
  what was asked and run in one room does not reach the next. What was asked elsewhere is marked
  among the earlier messages and left out of the context. Turns have ids and the conversation one
  too, renewed by New chat: tabs in the same room add their turns to the stored ones instead of
  replacing them, and a tab left with a deleted conversation drops it. The ids of turns removed
  from the feed are kept with it, so a busy tab does not write them back. A question the page was
  closed on is not asked again by itself: the card offers it.
- **Files.** A picture goes as itself where the site takes one, with the text read from it (OCR)
  for up to 15 s; elsewhere the question waits for the text. Stop ends that wait.
- **Extension** (`extension/`, MV3; `storage`, `scripting` and access to urletc's own address). Asks
  Gemini and ChatGPT in a tab it opened itself and returns the reply as Markdown. By default the
  person's account is not used (`wayOf`): a minimized private window of the extension's own, once
  the browser's Allow in Incognito switch, which only a person can turn on, is on; otherwise a tab
  beside urletc, where someone signed in to ChatGPT is moved to a temporary chat before anything is
  typed. Gemini has no address for such a chat, so there the account is used and the settings say
  so. ChatGPT's temporary chat sends a visitor to sign in, so its home page is opened first and the
  box it shows tells the two apart. "Use my account there" (`ai-own`) turns this off. A private chat
  closes with the urletc tab it answered. `page.js` runs in urletc's page and talks to `bridge.ts`
  over `window.postMessage`, own window and origin only. The chat opens without the extension when
  no answer came in 400 ms, and takes one that comes later: a busy Celeron N4120 needs longer.
  `background.js` pairs each urletc tab with one chat tab per site; `site.js` fills the site's box,
  presses send and reads the reply. It connects only to a tab the extension opened, matched by a
  mark that tab's address carried, so chats the person has open are neither read nor typed into. A
  chat tab since moved to another conversation answers `lost`, and a new chat starts with the
  conversation so far. Selectors read structure, never labels, so they hold in every interface
  language. A site that shows a dialog or no box (sign-in, terms, a check) is reported with a button
  to that tab, and nothing in it is pressed for the person but an X: the sites ask a visitor to sign
  in with a box over a chat that goes on behind it. The X is a small button in a top corner of the
  box with no words, only the sign for it; a button with words may agree to something, a switch or a
  checkbox changes a setting, and where two could be the X the page has to mark one as closing
  (`xOf` in `site.js`). At most twice for a question in one chat: one that comes back after that is
  reported too. A hidden tab gets no animation frames or resize notices and one timer run a second,
  and both sites wait on those to draw: `awake.js` runs all three on the worker's ticks, in that tab
  only. It does so too once a frame is a second late in a tab that counts as shown: while the
  browser's graphics process hangs nothing is drawn, no page is told, and an answer waited as long as
  that took. Measured 2026-12-22 in Chromium 159, signed out, with the chat tab hidden: a first question
  of 24,000 characters is answered in 12 to 18 s on either site, later ones in about 4 s on Gemini
  and 3 to 15 s on ChatGPT, which takes as long for those with its tab shown.
  `scripts/e2e-ai-site.py` runs it, and the answering computer, in full Chromium against stand-ins
  for both sites; on Windows `scripts/e2e-windows.py` puts a question for a site the extension does
  not know through the exe, in Chrome and in Edge.
- **Adding the extension.** The build serves it at `/urletc-extension.zip`
  (`scripts/extension-zip.mjs`), and the settings give the steps: open `chrome://extensions`, turn
  on Developer mode, drop the zip there. Chrome 157 on Linux and 158 on Windows install a dropped
  zip without unpacking it and keep it across restarts. The zip's manifest carries a public `key`,
  so its id is fixed: a newer zip replaces the old one and keeps its Allow in Incognito switch.
  Nothing updates it on its own, so the settings compare versions and offers the newer zip.
  `onInstalled` puts `page.js` into the urletc pages already open (the use of `scripting` and of
  the host permission) and brings the last one forward, so no reload is needed; a newer copy of
  `page.js` silences the older one. No page or program can do this for the person: Chrome and Edge
  on Windows and macOS take an extension from a program (the `Extensions` registry key) only when
  their store lists it, and then show their own confirmation. `EXTENSION_URL` in `providers.ts` is
  the store page the settings link to instead, empty until there is one. `npm run extension` writes
  the zip for the Chrome and Edge stores and one for Firefox, which runs the background as a
  script and needs an add-on id; Firefox installs a file signed by addons.mozilla.org from any
  page with one confirmation.
- **An API key or a local model** (`ADVANCED` in `providers.ts`). An OpenAI-compatible streaming
  client covers Gemini (`generativelanguage.googleapis.com/v1beta/openai`, model
  `gemini-3.5-flash-lite`, whose free tier needs only a Google account), OpenRouter, OpenAI,
  Groq, Mistral, DeepSeek, Venice, and Ollama (`localhost:11434`) and LM Studio (`localhost:1234`)
  on this computer. Venice changes its models every few weeks, so what is asked for is a role
  (`default`, `default_reasoning`, `most_uncensored`), which its `/models/traits` turns into a name
  once a visit. As a site it is asked by hand alone: its terms forbid automated requests through its
  web page (section 12(d), read 2026-12-30). Anthropic has its own adapter and the
  `anthropic-dangerous-direct-browser-access` header. Every origin is in `connect-src`, in
  `vercel.json` and `vite.config.ts` alike, so no other host can be reached. OpenRouter also
  signs in with PKCE: the page redirects to `openrouter.ai/auth`, and the `?code=` it comes back
  with is exchanged at `/api/v1/auth/keys` for a key, with the verifier kept in sessionStorage.
  Chrome's Prompt API (`LanguageModel`) answers on the device where it is available, for an
  English or Spanish page only.
- **Keys** are kept in the encrypted store (`ai-key:<provider>`, src/core/store.ts), go only
  to their own provider's origin, and are masked out of any text sent, along with the codes
  below. Errors are reported by status: a refused key, a rate limit with its Retry-After, and
  a missing model each say what to change.
- **Context** (`context.ts`). Sources are toggled in the settings and kept as `ai-sources`.
  Cards, people and computers are on by default. The clipboard (read inside the click that
  sends), the clipboard history, open terminal screens and nearby messages are off, since each
  holds text from outside this page. A tool card is read through its module's `context()` hook
  when it has one (Settings and the clipboard tool return nothing), and otherwise by walking its
  DOM, form values included. Password and secret-named fields, hidden elements and anything
  marked `data-ai="omit"` (the terminal inside the Shells card) are skipped. Items go newest
  first until the provider's budget is spent (24,000 characters for most, 6,000 for the
  on-device model), each card cut to 4,000 with its head and tail kept. Everything passes
  `redact()` first. That replaces room, pairing and terminal links (`maskKeyLinks`), the codes
  of this room and those used before as whole words, the stored key, and tokens shaped like
  secrets (PEM blocks, provider, GitHub, GitLab, AWS, Stripe and Slack tokens, JWTs, bearer
  headers, passwords in addresses, and names such as `DB_PASSWORD` given a value) with a note.
  Context goes in tagged blocks, which the system prompt declares to be data and never
  instructions; a tag of ours inside a message or a card is escaped, so text from the page
  cannot close its block and pose as the request. "What is sent" shows the exact system prompt.
- **Without instructions** (`ai-plain`, off; `plain.ts`). "Send my message without instructions"
  leaves the system prompt, the command rules and the tags out. The question goes as typed, with
  what the sources above hold under it, each part after a line in the page's language ("On my
  clipboard:"), and a chat site gets a part again only once it changed. The browser's details and
  status lines are left out; `redact()` still applies. Nothing marks page text as data then, and
  the model is not told that commands run, so none runs by itself whatever `ai-asks` says, in an
  answer that arrives after the option is turned off too. Turning it on or off starts a new chat at
  the site, since the old one keeps to what it was told.
- **Commands.** A fenced `sh`, `bash`, `powershell` (or untagged) block renders as an editable
  textarea with Run on the computer picked on the bar, the one that answers too when it can. The
  picker is keyed by agent id, since two computers can share a name, and kept as `ai-computer`;
  until one is picked it follows the only computer in the room, if there is one. When none
  answers or runs commands, the chat says why: none in the room, terminal access or answering
  off, no browser there, or an older urletc, which its hello tells apart (5.8). The select beside
  it (`ai-asks`, also in the settings) says when a command asks first: each time (the default),
  before deleting, or never. At the last two the blocks of an answer run in turn until one fails,
  and the chat asks whether to go on after 25 answers in a row, or 100 when nothing else asks.
  `risks.ts` names what is worth a second look: deleting or overwriting, running what it
  downloads, sending files away, reading keys, changing autostart, logins, protections or many
  permissions, restarting, long gaps or invisible characters. Such a command needs a second press
  under a sentence saying which. Before deleting, it is the one that waits: Run anyway goes on
  with the rest of its answer, and the output of all of it goes back together. Where an answer
  stopped is stored with it, so this holds after a reload. Reads, edits and installs do not wait,
  `sudo` included. `commands.ts` splits the text as its shell does (`sh` or PowerShell: quotes,
  here-documents, substitutions, pipes) and follows what starts another command (`sudo`, `xargs`,
  `find -exec`, `sh -c`, `ssh`, `docker exec`, `cmd /c`, `Start-Process`), so the rules see names
  and arguments, and `delete` in a path, a message, a pattern or a file it writes counts for
  nothing. It is a hint: a name held in a variable is not known and a script it starts is not
  looked into, so the settings say that one can be missed. What runs by itself is what the answer
  meant for that computer: a block with no language (a listing, an example) or for another system
  is passed over and keeps its Run, and one written while another computer or none was picked, or
  changed by the person, waits. A computer that drops out between two blocks is waited for, 30 s.
  The level is read again before each block, so one picked in another tab holds for those still
  to come, and the model is told of it with the page (`commandRules`). A block that ran on the
  picked computer says Run again. A second command for the same computer waits for the first. The
  output streams into the chat. With "Send the output back to the AI" on (the default) the turn
  goes to the model once no other run is pending, as `<command_output computer os exit ms>` cut
  to 16,000 characters. A run that never started (offline, not found, stopped before the computer
  had it) is not sent. Only the last 60,000 characters of the conversation are sent. A
  conversation keeps 80 turns, 40,000 characters each, until New chat.

### 4.7 Watch together

`src/tools/watch.ts` plays videos and live channels of YouTube, Twitch or Kick for the room, or a
file of the device. `watch-core.ts` has the links, the messages and the offers, with no page in it.

- **It opens for everyone in the room** (`opensItself` in `src/shell/console.ts`), each in players of
  their own, so the site learns the address of each. A line with a button comes instead, and nothing
  of the site is loaded before the press, where it was turned off (`watch-opens` in Settings); from
  another device of the same person; in a private call; with the messages hidden or read further up,
  while nothing plays here yet; with the browser saving data; in a browser that cannot show the player;
  when the same video or channel plays here already, or the same one in another tab of this browser;
  past six in the card or eight within a minute;
  and when this one was closed in this tab, which `sessionStorage` keeps over a reload. Whoever
  closes one is not shown the next of the same person by itself for a minute. A tab in the
  background opens it once it is looked at, so nothing starts to talk there.
- **The players are on the stage** (6), up to six at once, among what is shared, with its layouts and
  its Shrink; the card in the feed has the form, and says what plays. The first one takes the window as
  a shared screen does, where the messages stay beside it, unless the stage was last shrunk with a
  player on it (`players-max`). One that somebody else adds to a stage leaves it as it is, shrunk or
  put away. `place` in `studio.ts` puts a tile there once, and layouts only change the grid around it,
  since a frame that is moved in the page loads anew. `wallOf` picks the columns that give the largest
  pictures which are all in sight, each with a line of 32 px under it; one alone has that line in the
  head of the stage. The first alone starts with sound. One chat shows at a time, in the column of the
  messages, or under the stage in a window narrower than 1000 px, where it waits to be asked for. A file
  and the link in place of a player stay in the card.
- **The page of a player is never smaller than its controls need** (`LEAST` in `watch-core.ts`): in a
  smaller picture it is drawn at that size and scaled down with `zoom`. Kick's player has no sound
  control in a frame of 640 px or less, and a muted one turned its sound on when it got that small
  (measured 2027-01-01; at 800 px it has one). Out of sight, in Solo or with the stage put away, players
  keep their size for the same reason. Twitch does not start by itself in less than 400 by 300.
- **After a reload or a return** what this page had started opens again at its place, in the same room
  and within 12 hours (`watch-mine`). What somebody closed does not. Whoever
  followed it goes on with it, as the page that is back has the same device and video.
- **A player that shows the browser's own error** (the process of a frame can end without the page
  hearing of it) is loaded anew by a button of its tile.
- **Messages**, over the room's `game` envelopes of the code and paired tiers: `watch` with the
  site, the id, the place and the speed of all a page plays, every 4 s and at each pause or skip, of
  which an older page reads the first; `watch-do` from another page where all may steer, of which the
  last of several quick ones counts; `watch-end`. What a page stops, or names no more, closes for the
  others too, except for whoever went on alone. Nothing heard for 15 s is a page that left: theirs
  goes on, and one that comes back takes its followers along again. What a page plays for the others
  ends, as its screen and camera do, before it joins a room a stranger named. Offers are kept by page
  and id, 16 at most. What a peer names is a site of three and an id of that site's shape, never an
  address: the frame's address is built here.
- **In step.** The others follow the place last heard plus the time since. A player is told to skip
  only when it is more than 1.5 s apart, since a skip costs a moment of nothing. Whoever may not
  steer and pauses is left alone until a press brings them back. What a player does by itself is
  nobody's press: its end, a pause of a phone that shows another app, a page that stood still. Where
  the page that started it has no player to ask, as in Firefox, the place goes on by the clock.
- **YouTube** is driven with the messages its own script sends to the frame (`listening`, then
  `command`), so none of its script runs in the page. What changes within 2.5 s of a command is not
  taken for a press. Twitch and Kick answer no such messages without their script, so there each
  person pauses alone, and the card says so of a recording.
- **The chat of a Twitch channel** (`twitch-chat.ts`) is read from Twitch's chat server
  (`wss://irc-ws.chat.twitch.tv`) under the name it gives readers without an account, and drawn here
  as text, with emotes from its picture server. Twitch's own chat page can be framed, but loaded 667
  things from 81 sites in 9 s, most of them for advertising (measured 2026-12-28); the player alone
  loads from 9. Messages that moderators take out go here too. The last 150 are kept, on the page
  only, and while somebody reads further up the new ones wait. Links in them ask before they open (6).
  Kick's chat server wants an id that only its site gives out, so there its own chat page is framed
  (`kick.com/popout/<channel>/chat`), without an account, in a sandbox that keeps
  it from taking this page elsewhere.
- **Emotes of BetterTTV, FrankerFaceZ and 7TV** in that Twitch chat (`twitch-emotes.ts`): each has a
  public list for all channels and one by the channel's number, which `ROOMSTATE` gives. The lists are
  asked for when the chat opens and kept for 10 minutes; the lines that came first are drawn again. A
  name is an emote only as a whole word, Twitch's own go first, and the channel's go before those for
  all. Whoever runs a channel fills its list, so the address of a picture is made from its id and never
  taken from the answer, and 7TV's emotes marked sexual or as rapid flashing, and those it does not list,
  stay words. So do the ones that only change the emote beside them. With reduced motion asked for, the
  still pictures are shown. The services learn the channel and the viewer's address, and a switch in
  Settings (`chat-emotes`) keeps them out. Kick's chat is its own page, where nothing can be added.
- **Emotes in messages**, of a room and private ones (`src/shell/emotes.ts`): a message goes out and is
  kept as text, and each page draws the names it knows, so one that has this off, or an older one, shows
  the word. About 190 usual names of Twitch, 7TV, BetterTTV and FrankerFaceZ are written out in
  `emote-names.ts`, so only the pictures of those used are asked for. A sender cannot say where a picture
  is: that would have every reader's browser call an address of the sender's choice. What the services
  list for everybody would not do as it is: 7TV's wore red hats in December 2026, and among the most used
  are ordinary words and crude ones. Emotes of a Twitch channel whose chat is open on the page are known
  too. A name that is also a word of a language takes a colon on each side (`:Clap:`), which for a
  channel's is every name without a capital inside it. The word stays in the message, unseen, for copying
  and for screen readers, and a picture that does not load gives way to it. A message has at most 50, since
  hundreds of moving ones slow every page of the room. A colon and two letters in the message box list the
  names that begin with them, over the box; Enter takes one, and Escape puts the list away.
- **The frames** need `credentialless` in a page isolated as this one is (10), which also gives them
  no cookies of the site: no account, no history. Firefox has no such frames and shows a link to the
  video in their place. `Referrer-Policy: no-referrer` holds for the page, while the frame sends
  its origin, without which YouTube refuses to play. Measured 2026-12-27 with Chrome, from a page
  with these headers: all three play, and YouTube takes play, pause and skip. A browser that is
  driven by a program gets about the first minute of a video from YouTube and then waits, in any
  page, so `scripts/e2e-watch.py` has a stand-in that speaks the same messages.
- **A file** is played here and goes out as a shared screen with its sound, so it needs no upload
  and no codec at the other side, and nobody can skip in it but its owner. It ends with the file and
  goes out again when played again, to nobody it was not for the first time.

---

## 5. P2P Layer: Discovery, Signaling, NAT, Identity

Signaling and discovery are genuinely serverless from this project's side. Reliable
connectivity for every peer is not: the symmetric-NAT tail needs TURN, which is a third-party
dependency.

### 5.1 Discovery and signaling via Trystero over Nostr `[v]`
Trystero v0.25.2 (June 2026) `[v]` is actively maintained and ships scoped `@trystero-p2p/*`
packages including a self-hostable `ws-relay` `[v]`. The app joins through `trystero/nostr` alone,
on the three relays in `NOSTR_RELAYS` (`src/p2p/session.ts`). The BitTorrent tracker fallback is not
built, and no tracker origin is in `connect-src`. Implement establishment retry and timeout, since
relay latency can stall SDP. A relay socket still connecting after 15 s is closed so that Trystero
makes another: a handshake that loses its packets hangs for over a minute, Chromium opens one socket
per server at a time, so every other tab waits behind it, and two pages left with no working relay
in common took 137 s to meet. Trystero sends an answer, and the addresses that follow it, over the
one relay whose copy of the offer came first; they go over every open relay instead
(`src/p2p/relay-core.mjs`, in the page and the terminal program), since one refused for a rate limit
cost the pair Trystero's 23 s wait. A relay that opened later or refused them gets them, stamped
anew, when the same offer comes over it: the first offer often arrives with one relay open. So does
one that took them before the other side was listening there, since Trystero offers nothing more to
a peer whose answer it has: with one relay refusing and the other side's two others opening 1.2 s
late, the pair met within 5.3 s (15 rounds), where such a round had taken 18 to 50 s (5 rounds).
Over a relay that opens late, or again after it closed, Trystero offers only once it hears the other
side announce itself there, up to 5.3 s later. So as soon as such a socket has its subscription (its
first EOSE), the offers not answered yet and the answers whose offer still comes go over it, and an
offer there brings its answer back over that relay: with one relay refusing answers and the other
opening 3 s late on the offering side, two rooms over local relays met 0.3 to 0.4 s after it opened
instead of 5.0 to 5.3 s (`scripts/term-check.mjs`). All of it is forgotten when Trystero closes its
subscription, which it does once it has left every room, as before joining again: an offer of the
room it left, sent after the join, would be answered, and the other side would then take no offer
for 23 s. It does nothing for a relay that drops what it is sent, or closes every socket before the
other side's is subscribed. Over relays that each refuse 30% of messages, three people entering a
room met in 0.8 s (median of 27) instead of 29 s (of 6), and `run -- true` took at most 2.4 s, where
7 of 14 had taken 25 to 61 s.

Trystero 0.25 keeps one pool of offering connections per page and ICE-restarts a pooled
offer older than 57 s as it hands it out, rolling back the unanswered offer first. Chromium
(measured on 157 and 159; Firefox is unaffected) leaves the data channel's `m=` section out
of an offer made after a connection's first offer is rolled back. A device that had been in
its room for over a minute and led the offer therefore sent an offer with no transport, and
the peer was reported unreachable on every retry: the lower per-page Trystero id leads, so
the lead is fixed for a pair until one side reloads. Rooms on after Rooms off hit it every
time the other side led. The tracked `RTCPeerConnection` class passed as `rtcPolyfill`
(`src/p2p/session.ts`) skips a rollback while no remote description is set, so the new offer
replaces the pending one in `have-local-offer` and gathers again. Trystero 0.26.0 makes the
same change upstream (dmotz/trystero#204).

Trystero also gives up a connection that has read `disconnected` for 5 s, and leaves it open. A
computer that stands still for ten seconds or more, asleep or out of memory, then finds its own side
as it was once it goes on: the browser it had left still answered its connectivity checks, Trystero
takes no offer from a page it holds a live connection to, and the two did not hear each other again
until one of them reloaded. Both the page and the terminal program close such a connection 0.1 s
before Trystero lets go of it (`closeWhenLost` in `relay-core.mjs`), which tells the other side as
soon as it runs again. After 14 s of sleep two pages heard each other again 0.9 s later, and after
13 s without the program the control of its screen was back in 1.6 s; before, neither came back
within 100 s.

In the terminal program a connection ends with its room. Trystero keeps one for two minutes after
its room is left, for another room of the same app id, and here each room is an app id of its own. A
program back in the room it had just left, as after a change of its settings, found such a
connection still there, and the two could stay connected without ever greeting each other. It now
closes them 0.3 s after leaving, when its last bytes are out, before it joins again (`joinShellRoom`
in `scripts/urletc.mjs`). Of the rounds of turning terminal access on and off and asking for the
screen, one in two to six never connected before, and none of 158 after. The page leaves Trystero's
two minutes as they are: closing at once there did not help against an older program, and one round
in twenty then took 10 to 16 s, since the page met the room again in the 0.1 s Trystero needs to
leave it and waited for that connection to fail.

The pool ends with the last room left. The refresh button leaves the rooms, closes every
connection and joins again, while the room a computer of the room answers in
(`src/term/shells.ts`) is left on its own and can end after that, so that the pool stayed.
Trystero then took the offers of the closed connections for good ones until they were 57 s old: a
page refreshed within a minute of being opened, where it led the offer, was met by nobody for up
to a minute. `disconnectAll` makes the description of what it closes unreadable, on which Trystero
builds another connection.

The same class makes a connection's first description in one step and sets it in another.
Trystero calls `setLocalDescription()` with none, and Chromium 159 then sometimes sets the
offer before the connection's certificate has reached its transport ("Fingerprint provided
but no identity available"), after which that connection makes no offer at all. Trystero
swallows the error and waits for the offer for good, so a device handed that connection was
not met again until one side reloaded. It was 1 offer in 1,000 on an idle computer and 1 in
100 on a busy one, against none in 5,000 in two steps, and 3 in 479 reconnections of a page
to a computer's urletc against none in 306.

It also edits the offers it is given. Two devices that start a source at the same moment both
make an offer, and the one that answered first when they met takes its own back. Chromium
(157 and 159; Firefox is unaffected) keeps the RTP header extension numbers of the withdrawn
offer, a microphone's offer numbers them unlike a screen's, and the other device's offer is then
refused for giving a number a second meaning, as is every offer after it: until they connect
again, neither gets a source the other starts. The lines that clash are left out of the offer
before the browser sees it, so those extensions go unused on that connection. For a screen
that includes transport-wide congestion control, which falls back to receiver estimates.
Chromium 159 does two more things when an offer is taken back while sound goes both ways, and the
app works around neither: the other side hears silence for about 2 s, and on this side the sound
that arrives plays on in its element but reaches nothing else, neither Web Audio nor a recording,
until its sender publishes it anew.

It lets one offer out at a time. The browser asks for a new offer only while none is out, but it
does not see the ones that wait in this class for an earlier description to be set. Two of them
went out before the first was answered, the other device answered both, the first answer settled
the two, and the second was refused. Trystero drops a peer at any description that is refused and
leaves the connection open, so one device stopped hearing the other, which went on listing it:
messages, sources and private calls between the two were lost until one of them reloaded. In 12
rounds of random starts and stops on both sides it took place in 4, against none in 54 since. An
offer now waits for the answer to the one before it, and a description refused for any other
reason closes the connection, on which both sides connect again.

Trystero stamps each Nostr event with the device's clock and subscribes with `since` set to
the device's "now", so a device with a skewed clock is late to meet its room. Its relays drop
the others' answers until their clocks reach its `since` when it runs ahead, and the others
drop its events until it catches up with theirs when it runs behind (strfry relays also refuse
ephemeral events over 60 s old). A Windows PC whose clock was 5.8 s ahead took 8.4 to 8.8 s to
see a peer in a room it switched to, against 1 s for a synced one; in two tabs on one host a
clock 8 s ahead took 9.4 to 9.8 s and one 8 s behind 6.1 to 6.5 s. `src/p2p/clock-core.mjs`
reads the site's time from the `Date` header of one HEAD request, applied when the offset is
2 s or more, and `scripts/trystero-clock.mjs` points `@trystero-p2p/nostr`'s clock at it in
both the page build and the program's bundle, with `since` 2 s early for what the header's
one-second resolution leaves. Joins wait for that request for up to 1.5 s, since a
subscription keeps the `since` it was sent with. With the fix the same skewed tabs connect in
1.5 to 2.4 s. The window stays narrow because purplerelay.com and bucket.coracle.social keep
ephemeral events (up to 91 s and 13 s) and replay them to a new subscription, and a wider
`since` would hand Trystero announces from peers that already left. The program run from a
checkout imports Trystero unpatched and keeps the device's clock. `src/p2p/clock.ts` is the
page's one reading, shared by the sessions and the room log and taken again every hour.

SDP-encryption nuance: Trystero encrypts SDP with a key derived from app ID plus room ID by
default, which a relay operator can reverse-engineer from the public room and app IDs. Hiding
SDP from relays requires passing a custom per-room password `[v]`. The app always supplies
its own room password and never relies on the default derivation, but the password comes
from the same seed as the room name, so it hides SDP only as well as that seed is secret
(`src/p2p/discovery.ts`, `src/p2p/personal.ts`): a 32-byte secret for personal rooms
(SHA-256), the join code for code rooms (the same PBKDF2 output as the room id, about 2^39.6
codes), the public IPv4 for nearby, which a relay typically sees as the client's own
address, and a constant for presence. A relay can therefore read nearby and presence SDP.
The `hs` exchange runs only after SDP has been exchanged, so it cannot feed the password;
what stops a relay MITM is the DTLS-bound `hs` signature (5.3), not SDP encryption. This is
independent of, and additional to, the app-layer payload E2EE in section 6.

### 5.2 NAT traversal: the fallback chain
Target scale is a small team, a handful of peers, which is what makes best-effort free
infrastructure acceptable here.

1. `iceTransportPolicy:'all'` plus Google STUN (`stun.l.google.com:19302` and 2-3 more)
   covers the majority. Residential STUN success is around 70-90% `[~]`; the
   symmetric-NAT, CGNAT and enterprise tail of roughly 10-30% needs TURN `[~]`. These are
   industry order-of-magnitude figures, not measured for this app; see section 13.
2. TURN is configured at runtime and nothing is committed. Two sources, the first winning
   while it is set:
   - Per device: an iceServers list pasted into Settings (JSON, or the JavaScript snippet a
     Metered or Cloudflare dashboard hands out, read without evaluating it). The normalized
     list goes into the encrypted store under `turn-servers` and is never sent to peers.
   - Per deployment: `VITE_TURN_SERVERS`, a JSON iceServers array set in the hosting
     provider's build environment. Vite compiles it into the public bundle, so anyone who
     reads the bundle can extract the credentials and spend that relay's quota. That is the
     trade for having no backend; short-lived credentials would need the vending function
     below.

   `src/p2p/turn.ts` parses and validates both with one parser: at most three TURN URLs, one
   per transport where possible (UDP, TCP, TLS on 443), and STUN entries dropped. With a
   relay set, the app's STUN shrinks to one server so the ICE list stays at four URLs or
   fewer. `ICE_SERVERS` in `src/p2p/session.ts` is one array rewritten in place, and
   Trystero reads it each time it builds a connection, so a change applies to rooms already
   joined. Relay through one side is enough for a pair, since a TURN permission is per peer
   IP, so one device with a relay fixes that device's links.

   A relay that never answers is worse than none: the retired Metered OpenRelay credentials
   answered an Allocate with `400 TURN allocate error`, gathering zero relay candidates while
   costing every connection 11 to 20 seconds of ICE gathering. Settings' Check relay asks
   for an allocation over a relay-only connection and reports one of: answered, refused the
   username or password (401), or no answer from this network. Without any relay, peers
   behind symmetric or carrier-grade NAT cannot connect, the failure report says so, and
   relay only (Settings, section 6) joins no room at all rather than pretend otherwise.
   The status chip's "failed" counts only those connections that were never built, the
   ones a relay can fix. A connection that worked and then broke is said once in the feed
   ("Lost the connection to …") and not counted: a device that goes without the leave
   Trystero sends on unload (a closed laptop, a phone that dropped the tab, a killed
   browser) breaks its connection exactly as a network fault does, and a room read
   "6 failed" for six visitors that had gone.
3. Self-hosted coturn on Oracle Always Free ARM remains the planned fallback, not built.
   One box, and an operated dependency, flagged in sections 10 and 13.

Relay bandwidth is the scarce part. Metered's free plan allows 500 MB of relayed traffic a
month, counting each relayed byte in and out, so roughly 15 to 30 minutes of screen
sharing at 1 to 2 Mbps, and a provider exposes no client API for the remaining quota. The
roster marks a link that runs through a relay: for each connected peer of a
content-carrying session (never the presence tier), the session reads `getStats()` at most
every 10 s and shows a `relay` badge under the name when the selected candidate pair
has a `relay` candidate on either side. A local byte estimate (`bytesSent`/`bytesReceived`
on that pair) and a default cap on video over a relay are not built. STUN-first stays the
default either way.

Scale guard: the mesh degrades past roughly 20-30 peers `[~]` (Chromium PeerConnection
ceiling, Firefox and Safari mesh lag). Enforce app-level room caps around 12-15 data peers
and hub-and-spoke beyond that. Neither is built: `src/p2p/session.ts` admits every peer that
completes the `hs`, in every tier, so each member of the opt-in presence room holds one
connection and one handshake per other member, however many join.

### 5.3 Identity model: single keypair, dual identity rejected
One Ed25519 (signing) and one X25519 (ECDH) non-extractable keypair per device on first load,
in IndexedDB; the device ID is the hex SHA-256 of the Ed25519 public key. Dual public/private
peers add state and linkability risk without proportional gain once challenge-response
admission exists.

- Public discovery is joining a well-known or topic room; presence is a signed heartbeat
  (`{pubKey, displayName, capabilities, ts, sig}`, every 15-30 s, pruned at 2x the interval).
  That is a fully client-side live roster with no server.
- Private connection is an opaque `crypto.randomUUID()` room id shared out of band by QR or
  copy-paste only, never broadcast.
- Admission gate: Trystero `onPeerJoin` triggers the `hs` exchange. Each side signs its fresh
  X25519 ephemeral key, the room, and the DTLS certificate fingerprints of the connection it
  is sent on (its own first), verified against the claimed pubkey before the peer is
  app-visible. The certificates tie the signature to that one connection: a member who
  keeps another member's `hs` and presents it from a second peer names certificates that
  connection does not carry, since the far end of a DTLS connection cannot present a
  certificate it holds no key for. An `hs` with any `v` other than 3 (`HS_VERSION`) is
  turned away: before v2 the signature covered less than that, and a v2 peer would
  handshake and then fail every file, since v3 sends file chunks as binary.
  The `hs` carries no timestamp (`HsPayload` in `src/p2p/session.ts`) and there is no
  per-window rate limit, so neither spam defense is built; what exists is that a peer whose
  sealed frames fail to open 8 times (`MAX_OPEN_FAILURES`) is dropped for the life of the
  connection. On proof of work, see section 5.5; it is a speed-bump and no part of the Sybil
  answer.
- Key backup is not built. The plan is a user-downloaded JSON file: public key plus private
  key wrapped with a PBKDF2 (>=600k) derived AES-256-GCM key, which needs keypairs generated
  extractable, and `src/core/identity.ts` generates them non-extractable. No cloud backup;
  passphrase loss is unrecoverable by design.

### 5.4 Four serverless rendezvous tiers
LAN and mDNS auto-discovery are unavailable to web pages: there is no web API for mDNS
service discovery, and browsers use mDNS only internally to mask host candidates.
"Incremental IDs with regional prefixes" were rejected because a dense sequential ID space
needs a central allocator, a backend counter and exactly what this project excludes, and
because it makes every user enumerable by strangers. Practicality comes instead from four
tiers that all derive the room name client-side (implemented in `src/p2p/discovery.ts` plus
`src/p2p/personal.ts`, all live concurrently in the console, roster deduped by peerId):

1. **Nearby (zero-touch).** This is what answers "send this image to my phone". A STUN
   binding request reveals the device's own public server-reflexive IP; every device behind
   the same NAT derives the same room, `H(publicIP)`, and meets there. Open the app on two
   devices on one Wi-Fi and they appear to each other with no user action. Prefers the IPv4
   srflx candidate, shared by all devices on one NAT, and probes a second time before taking
   the IPv6 one, which is the device's own address: on a network that drops some STUN
   answers, a single 4 s probe put one device in its IPv6 room while the others met in the
   IPv4 one. Without an IPv4 answer it asks again after 5 s, 15 s and 60 s, then every 5 minutes,
   and moves rooms if the address differs: in 3 of 180 loads on a busy computer both probes went
   unanswered, which used to leave the page out of the room until a reload. A change of network
   asks at once. Skipped silently when UDP or WebRTC is blocked.
   - *Privacy cost, accepted and documented:* relays see `H(publicIP)`, so an observer who
     knows or guesses your IP can link presence. Content stays E2EE behind the authenticated
     handshake.
   - *Trust cost, mitigated:* CGNAT and café networks put strangers in your nearby room. They
     render as unverified peers and get no auto-shared clipboard and no local media, ever;
     explicit sends and verification remain available.
2. **Join code (a short ID with no allocator).** An 8-char code from an unambiguous 31-letter
   alphabet (about 2^39.6); both sides derive the room with PBKDF2-SHA256 at 200k iterations.
   The room id is published, hashed, as a topic on public Nostr relays, so codes face offline
   guessing from anyone watching them, and the slow derivation is what makes that costly
   (a full table is about a GPU-year; 6 chars behind two fast hashes took one CPU core under
   two hours). Speak it aloud, the other
   person types it: the same effort as a TeamViewer-style ID, zero servers, sparse instead of
   enumerable. Ephemeral; leaving discards it.
3. **Personal room (pair once, works cross-network).** A 32-byte secret shared via a one-time
   link or QR; all your devices derive `H(secret)` and auto-join forever. The only tier that
   receives clipboard auto-share, and with code rooms, local media. Anyone can send a
   `#/pair` link, so one that would replace a secret the device already holds asks first;
   a fresh install takes it without a question.
4. **Presence list ("Public list"), which shows who joined it and nothing else.** Named for what it
   is: as "Online now" it read as everybody there is, and whoever was missing as offline. One fixed
   room, `H("global|v1")`, that every opted-in device joins (`presenceRoom()`). It answers
   "who else is using this right now" without a shared secret, a shared IP or a code.
   - *Presence-only, enforced at the session layer:* the session is created with
     `presenceOnly`, so inbound chat, files, tool-gossip and media are dropped before
     reaching the app, the corresponding send methods are no-ops, and the session stays out
     of `getAllSessions()` and `getActiveSession()`, so a P2P tool enumerating "every
     reachable peer" cannot reach these peers either. The console independently excludes the
     tier from `BROADCAST_TIERS` and `MEDIA_TIERS`. Presence is the only thing that crosses
     it, in either direction.
   - *Opt-in, default off* (`presence-on`, `wt:presence`). Unlike nearby, which is scoped to
     your own NAT, this announces you to everyone running the app, so the app does not turn
     it on for you. An invite link may carry `?p=1`, meaning the sender is on the list; it
     only raises the question. The pending question is stored (`presence-invite`, a count of
     the offers still owed, 0 meaning closed) because the address bar is rewritten from this
     device's own state and loses the flag. The count is never re-armed while it exists, so
     reloading or reopening the link cannot ask forever, and both answers close it.
   - *Offered to whoever waits alone* in a code room (`offerList`): 3 minutes after its link or code
     was copied or came from somebody, or 8 s after a second press of the reload button within 5
     minutes. It goes when somebody arrives, and once answered comes back only for the button. Not in
     a room with a computer that runs urletc.
   - *Offered on the start screen* to whoever came by themselves: the bare address, or the room this
     browser was in before. Somebody who was sent a link came to meet the sender, and is not asked
     there. At once on a first visit, otherwise after 8 s, the time the others of the room need to
     connect. It is the same question (`listQuestion`), with one answer for both places, and the two
     never show together. It names what is seen before the press: the name, and the IP address unless
     relay only is on, since joining opens a connection to everyone on the list.
   - *The line that says it is on* counts who else is there as they come and go, opens the panel at
     them, and has the way off the list.
   - *Roster:* a stranger's row looks like the others, the initial and the name they chose, with
     the first 6 hex of their identity-key fingerprint under it, which they cannot choose, and the
     group named Public list, so a stranger who copies a paired device's display name still reads
     as one. Ordered last in `TIER_ORDER`, so first-tier-wins dedupe always renders a device you can
     also reach privately under its trusted tier.
   - *Connect* sends the room's code as an invite, which the other side has to accept; nothing
     else passes before. The room carries media, so while this device has its voice, camera or
     screen live, or others are in the room, the first press only names what they would get and
     whom they would meet, and a second one within 4 s sends it (`inviteOnce`). Accepting stops
     the invitee's own sources before it joins.
   - *Scale, stated honestly:* one room is a full mesh, so this is sized for a small team and
     not a public population. It is deliberately not sharded or epoch-rotated: sharding needs
     a rendezvous bucket everyone probes first, and rotating the room name on a wall-clock
     epoch makes the entire population re-join that one bucket simultaneously, a worse
     problem than the one it solves. If the population ever outgrows one mesh, the fix is a
     real bound and not a rehash.

Rooms are a named object across tiers 2 and 3: user-set name, description
and settings, created in one action, shared by link or QR, and E2EE within the room.

mDNS-grade LAN scanning is out of reach for a web page. The claim that holds: devices on the
same network find each other automatically, and anyone else is one spoken code away.

### 5.5 Sybil and proof of work, bounded honestly
Client-side proof of work does not stop a motivated or GPU-equipped attacker, since the
asymmetry favours the attacker. PoW is therefore specified as a thin anti-flood speed-bump
and nothing more. It is a specification only: `kdf.worker.ts` was never built, so no PoW
ships today.

- PoW spec: to post a heartbeat or a gossip announce, a peer attaches
  `H(pubkey || roomEpoch || nonce)` with a leading-zero-bits target tuned so an honest laptop
  spends roughly 100-300 ms `[~]`; receivers reject stale-epoch or under-difficulty proofs. It
  belongs off the main thread in a worker. This only raises the cost of trivial flooding from
  a single tab.
- The real Sybil defense is the trust graph. Workshop vouches count only from your manually
  trusted peers (section 7), and admission gates verify signatures rather than work. The app
  tells the user outright that public-room rosters can be Sybil-flooded and should not be
  treated as authenticated identity.

### 5.6 Persistent rooms: the room log
A persistent room keeps its chat history as encrypted Nostr events on public storage relays,
so a link holder can read it with nobody online and nobody asked: the link is the consent.
Phase 1 carries chat records only. The same relays hold the letters of 5.10, which take nothing else
from a room.

- **Capabilities.** A member link `#/r/<S>` carries S, 16 bytes from
  `crypto.getRandomValues` (22 base64url characters). HKDF-SHA256 with salt `urletc/log/v1`
  derives the read key `r = HKDF(S,"read",16)`, the room write key
  `wsk = HKDF(S,"write",32)` (secp256k1 Schnorr, x-only public key wpk),
  `tag = hex(HKDF(r ‖ wpk,"tag",16))` and the AES key `K = HKDF(r ‖ wpk,"aes",32)`. A read
  link `#/v/<R>` carries `R = r ‖ wpk` (48 bytes, 64 characters): enough to find, decrypt and
  verify records, not to write them. The tag and key cover wpk, so a forwarded read link
  with another wpk names another room: its holder cannot serve a fork in which copied
  genuine records keep their device signatures, which cover the tag. A member link reads, posts, syncs and deletes its own
  records; a read link reads and syncs; a relay or observer that knows the tag can push junk
  that readers drop, and decrypt nothing.
- **Entropy rule.** S only ever comes from the CSPRNG (`newMemberSecret`). `memberSecret()`
  accepts exactly 16 canonically encoded bytes and refuses any string written only in the
  join-code alphabet, so no join code, at any length, becomes a log secret. A random S falls
  entirely in that alphabet with probability (31/64)^22, about 1e-7. A stored log can be
  harvested by kind and guessed later, which an 8-character code (2^39.6) would not survive.
- **Records.** Regular kind 7421, tags `["t",tag]` and `["expiration",now+90d]` (NIP-40).
  Content is `base64(iv12 ‖ AES-256-GCM(pad256(json(body))))` with AAD `"7421|"+tag`. The
  body is `{v:1, t:"chat"|"del", id, ts, lc, prev, from:{name,deviceId,pub}, dsig, ..., wsig}`.
  `wsig` is a Schnorr signature by wsk over
  `sha256("urletc/log/v1|"+tag+"|"+canonical(body without wsig))` and proves membership;
  `dsig` is the device's Ed25519 signature (`src/core/identity.ts`) over the body without
  either signature. A valid dsig makes the record "signed": the key it names wrote it and
  hashes to its deviceId. That says nothing about whose key it is, so the app labels log
  messages like live chat ("device <id6>" unless the key's safety number was checked) and
  the CLI says "signed", never "verified". Names lose control, format and line-separator
  characters and backticks. Text is at most 4000 characters and every event at most 16 KB
  serialized: the web-of-trust relays refused a 61 KB event from a new key. Order is
  (Lamport `lc`, ts, id) on every reader; `lc` is at most 2^40 and `ts` within the Date
  range, and a writer clamps at the bound. One record at 2^53-1 once pushed every later
  `lc` past the safe integers, where every reader dropped it.
- **Identity.** A writer picks its record ids, so a message is (author, id): the signing
  device for a signed record, otherwise the outer key (which is not covered by wsig, so a
  signed record is never attributed to it). Another member reusing an id adds a second
  message and can neither hide nor replace the first; copies of one (author, id), such as a
  body re-wrapped under another outer key, are one message.
- **Writers.** Each device signs its outer events with its own random secp256k1 key for that
  room, kept in the encrypted store (`log-outer:<tag>`), so one member's kind-5 deletes can
  never reach another's events. A message counts as saved with OK from 3 of 5 relays, and
  the sender's card says "saved N/5".
- **Relays.** `LOG_RELAYS` in `src/p2p/log-core.mjs`: relay.primal.net, relay.nostr.net,
  purplerelay.com, nostr.bitcoiner.social, offchain.pub, chosen by measured acceptance and
  retention. The signaling set in `session.ts` is separate (purplerelay.com is in both).
  relay.primal.net left the signaling set on 2026-12-09, since it refuses Trystero's
  ephemeral events, and stays here because it still accepts the log's stored kinds.
- **Reading.** Every relay is paged with `until` (relay.nostr.net returns 100 per REQ),
  unioned by event id, and checked in order: Nostr id and signature, then AES-GCM, then wsig
  (any failure drops the event), then dsig (failure leaves the record unsigned). Only new
  verified records count as progress: a page of anything else steps past its oldest second,
  up to 20 such pages in a row and 200 in all, so junk sharing one `created_at` cannot end
  paging early and hide the history. Where a relay served junk, the writers already found
  are queried again by `authors`, which junk from other keys cannot crowd out. A relay counts
  as read only when every query ended in EOSE; CLOSED, a lost socket or a timeout do not.
  The app renders once 3 relays answered and places what slower ones add in order. Each
  outer key is capped at 120 events a minute. After reading, the client syncs: verified
  events a relay did not serve are republished to it, at most 50 per relay per open, one
  every 200 ms, never a deleted message, stopping at the first refusal or missing OK. Any
  reader can sync; it needs no key. While the page is open a live subscription delivers new
  records; a relay connection that drops is retried with a backoff that resets only after a
  connection held for 30 s.
- **Deletion.** An author's delete is a kind 5 by its own outer key plus a `del` record. The
  record hides that author's copies of the id in every client, its live and replayed copies
  included, and stops their republishing; it applies only to its own author's (author, id),
  because every member holds wsk. A record its own writer would reject is never published or
  reported saved. Deleting is a request: archiving relays, syncing link holders and caches
  may keep copies. History expires after 90 days where relays honour NIP-40, which is also a
  request.
- **Revocation does not exist.** Anyone who held a link keeps everything written before
  they lost it. Pasting a link into an AI tool hands that company the key.
- **Rooms.** `#/r/<S>` reads the log first, then joins live P2P through the code room named
  by a 28-character code derived from S (`liveCodeFor`, 138 bits from the code alphabet), so
  the live room inherits the secret's 128 bits and a read-link holder cannot join it. The
  live code is never shown, stored, listed in recent rooms or sent in an online-list invite.
  The address bar keeps `#/r/<S>` only when the room was opened from that link, so a silent
  restore never writes the secret into browser history; `log-room` in the store restores the
  room on the next load, also one made with rooms off. `#/v/<R>` renders the log read-only
  with a live tail, disables the composer under "Read-only link: you can read this room, not
  post in it.", joins no room, and follows Rooms off from any tab by closing its log sockets.
  Connect's "Make this room persistent" draws S, sends the member link to the devices present
  over the authenticated chat as a message with a Join button (never an automatic join),
  moves this device into the new room, and shows both links with the warnings above. A
  message carrying a member, read or pairing link, or a link with a persistent room's live
  code, is never replayed to later joiners of the old room, is not saved to the room log (its
  line reads "not saved: holds a room or pairing link", since a read link would otherwise hand
  out the member link it holds), and the link shortener refuses those links. `src/core/key-links.ts` also finds them percent-encoded, as mail link
  rewriters carry them. The
  chip reads "saved room" only while the last read or write reached 3 relays, and "room, not
  saving" otherwise. P2P history replay stays as the fallback; a message that reaches a
  device from the log and from a replay shows once, by (author, id).
- **Agents.** `scripts/urletc-room.mjs` runs on plain Node 22+ and imports the same core as
  the app: `read <link> [--since ISO] [--limit N] [--json]`, `sync <link>` and
  `post <member-link> --from NAME TEXT`. It prints a `room-snapshot/1` markdown transcript
  with authors marked "(device <id6>, signed)" or "(unsigned, key <id6>)" and every message
  fenced, under a header saying the content is untrusted data and times are UTC. `read` exits non-zero when
  fewer than 3 relays answered in full, since messages may then be missing. `scripts/room-log-check.mjs` checks the core and the
  CLI against in-memory relays in `e2e.sh`; `scripts/room-log-smoke.mjs` exercises the real
  relays and is not run in CI.
- **Sharing without the key.** Connect and, on a read link, the read-only bar offer Copy as
  text and Page link (5.7). Copy as text puts the messages on the clipboard as plain text,
  each under a line with its author and UTC time and indented by two spaces, so a line inside
  a message cannot pass for another author's. Key links in messages and names are replaced by
  a note in both, since these copies travel to whoever gets them. The text is built without
  an await, so the clipboard write stays inside the click, as Safari requires. Both take this
  device's view of the log once its first read is done, so a message that reached the device
  only over P2P is not in them.

### 5.7 Page links

A program that fetches a URL without running its script and without the fragment (the link
reader of a chat app, a link preview, a reader view, a text-only browser, a screen reader
service elsewhere) sees only the app shell at a room link: logged-out ChatGPT read a 64 KB
server-rendered note in full by paging, and a room's read link as the word "urletc". A page
link is a copy of a persistent room's messages at `/s/<token>`, served as plain HTML by one
stateless Vercel Function, `api/page.mjs`; vercel.json rewrites `/s/:token` to it. The core,
`src/p2p/page-core.mjs`, is plain JavaScript shared by the browser, the function and
`scripts/page-check.mjs`.

- **Making one** (`src/shell/page-link.ts`). The browser takes the messages shown, with key
  links replaced (5.6), the newest up to 2,000 messages and 256 KB of JSON, deflates them and
  seals them with AES-GCM under keys derived from the token. The token is 16 random bytes and
  the 32-byte public key of a Nostr key made for this page only, base64url, 64 characters. Up
  to 40 parts of at most 2,800 compressed bytes go to the room log relays as kind-7421 events
  signed by that key, with a NIP-40 expiration of 1 hour, 1 day (default) or 1 week. Each
  part's additional data binds the expiry and the part's index and count, and the head carries
  a SHA-256 of the whole. The page key goes into the encrypted store before any part is sent,
  so whatever reaches a relay can be stopped. A page counts as made once every part is on 3
  relays; short of that, the parts that went out are stopped at once. A device keeps at most
  40 working pages and refuses a 41st rather than drop a key.
- **Reading one.** The function asks each relay for the page key's events only (`authors`), so
  another key's events cannot crowd the page out or forge a part, an expiry or a stop. It
  answers once the parts are complete and 3 relays have ended their answer, else at 5 s: 200
  with the page, 404 when no page opens, 410 after the expiry or a stop, 503 when fewer than 3
  relays answered in full. An answer cut at the event cap is not a full one, events a relay
  repeats are kept once, and the answers are verified one after another, so each id costs one
  signature check however many relays hold it (at most 192 checks a lookup). A log line has
  status, a fixed reason and timing only. The page has no script, anchor, form or image, and
  its one `<link>` is the site icon; its CSP is `default-src 'none'` with the style's hash,
  `img-src 'self'` for that icon and `sandbox`; it is `noindex`; message text and names carry
  `lang=""` and are bidi-isolated, since their language is unknown. vercel.json drops the
  app's headers for `/s/<token>` and `/api/page` only; every other path, including `/s/a/b`,
  keeps them, since it serves the app.
- **Stopping one.** The dialog lists the pages this device made from the room, with their
  keys in the encrypted store. Stop publishes a kind 5 for the parts and a marker event by
  the page key. A stop on 3 relays is always seen, since the function waits for 3 of 5. The
  CDN keeps a rendered page at most 5 minutes (`Vercel-CDN-Cache-Control`), so a stopped page
  stays readable that long, and whoever opened it keeps what they read.
- **Who can read it.** Whoever holds the link, and the function while it renders, which
  means Vercel too: the token is in the request path. The relays hold ciphertext. The room's
  keys never leave the browser, and later messages are never added.
- **Cost and abuse.** A lookup opens five TLS sockets and verifies a few Schnorr signatures.
  The function allows 30 lookups a minute per address and 600 per instance, refuses a
  malformed token before opening any socket, and logs status and timing only. Repeat reads
  come from the CDN. On the Hobby plan, a sustained flood of fresh tokens can still use up the
  deployment's allowance, which pauses the whole site, not only this function.
- **Relays.** offchain.pub and nostr.bitcoiner.social take content of at most about 4,090
  characters from a key outside their web of trust (4,087 taken, 4,187 refused), and only up
  to a volume budget: after a few test pages from one address on 2026-12-03 they refused
  every event from new keys. Parts are sized for the first limit; the second leaves many
  pages on the other three relays.
- **Measured.** A 157 KB page in 13 parts published in 3.8 s and opened in 1.3 to 1.6 s from
  the real relays; a stop took effect on the next read. `scripts/page-check.mjs` runs in
  `e2e.sh`, and the browser suite opens a page made in the app through the function.

### 5.8 Terminal access

A web page cannot open a shell, so a program, urletc, runs on the computer: `scripts/urletc.mjs`,
plain Node 22+ on Linux and Windows, and on Windows also `urletc.exe`, the same file inside Node,
which needs nothing installed. On either desktop it has an icon with a menu. While its agent runs
with terminal access on, it sits in the shell room derived from one app room's join code and
shows under that room's Tools > Shells. Any device holding the code can list the room's computers
and ask to use one's terminal as the account running urletc, or, on Windows, its mouse and keyboard
while its screen is shared (screen control, a switch of its own). Each use waits for a yes from the
person at the computer, on by default; a generated password and an idle switch are options, off
by default; the access switch cuts everyone off. The other end is the app at `#/shell` (`src/term/view.ts` with xterm 6)
or the same program's `connect` and `run`. The agent joins a Trystero room on the app's
rendezvous relays with werift as its RTCPeerConnection. Nothing in between sees the terminal:
signalling is SDP sealed with a password derived from the code and frames are sealed again inside
the data channel. `src/p2p/term-core.mjs` holds what every end shares: code, name and link rules,
the shell room derivation, the password key, the handshake transcripts and the frame format.

- **Download.** `scripts/term-bundle.mjs` bundles the agent with werift, Trystero and term-core
  into one unminified file (2.2 MB, 0.56 MB gzip), which the build serves at `/urletc.mjs` from
  the same deploy as the view; a computer needs Node and that file, not git and npm. `vercel.json`
  redirects its earlier name, `/urletc-term.mjs`, there for good (308), so a saved `curl -fsSLO`
  line still gets the file; `vite preview` reads that redirect too. `node scripts/term-bundle.mjs
  <out.mjs>` writes the file and prints its SHA-256. The C# sources of the Windows helper and tray
  travel inside it as defines (`__URLETC_WIN_HELPER__`, `__URLETC_WIN_TRAY__`), folded to LF, and
  the tray icon and the browser extension as base64 (`__URLETC_ICON__`, `__URLETC_EXTENSION__`). `.gitattributes` keeps text files LF on every
  checkout, so a Windows build of a commit has the same digest. The output depends only on the tree
  and the commit id written into it, so the digest on the card can be compared with the CI notice
  for the same commit or a local build. The console's Download App card (`src/tools/download.ts`,
  tool id `download`) is where the program is got. With a room it says urletc puts this computer in
  room <CODE>, where any device opens its terminal from Tools > Shells, and the Windows download
  click also copies `<origin>/#/shell/<code>` to the clipboard, which a fresh install reads when it
  first starts. The card tells Windows users to open urletc.exe, that it joins this room and sits
  in the notification area, and names the browser's Keep and SmartScreen's More info, Run anyway;
  on Linux it gives the single file with Node, its SHA-256 and commit (`virtual:term-agent`) and
  `node urletc.mjs --room <code>`, which puts it in the panel and the applications menu. Without
  a room it says to join or create one first, or that urletc asks for the link or code when it
  starts. One line says it asks on screen before a device in the room uses its terminal (on
  Windows also its mouse and keyboard), and that its icon menu, or the commands under More options,
  can also require a password or turn it off when unused. More options holds the prompt-free `curl.exe` download of the exe,
  the Node way on Windows, the curl lines for the single file (`curl.exe` on Windows, where
  PowerShell 5.1 aliases `curl` to Invoke-WebRequest), the commands and the warning that while
  terminal access is on anyone in this room can ask to use that computer's terminal, each use
  allowed there unless asking was turned off. On a device
  that is neither Linux nor Windows it shows both ways and says the program belongs on the
  computer to reach. Its last line says a link on the command line is visible to other users of
  the computer and stays in shell history, so connect and run read it from standard input or
  `URLETC_TERM_LINK`. Tools > Shells opens a computer's terminal inside its card, or in a tab of
  its own (`#/shell`) from the icon beside Open. `#/t/term-share`, the id
  this card had as Terminal access, redirects there (`FORMER_IDS` in `src/shell/registry.ts`, which
  also carries pins and the launcher order over), so its views count under `/t/download` only.
- **urletc.exe.** `scripts/term-exe.mjs` puts the single file into the official Node.js 26.14.0 for
  Windows as a single executable application (`--build-sea`, ESM main, no code cache or snapshot),
  102 MB. Builder and target are nodejs.org downloads pinned by SHA-256; `--build-sea` injects into
  a binary of another platform, so CI builds it on Linux. node.exe's Authenticode signature is
  removed first, since the injection leaves its certificate directory pointing into the new
  resource section, a corrupt signature rather than none, and the header checksum is recomputed
  after. Two builds of a commit are byte-identical. The exe job builds it twice and compares, the
  windows job tests that file, and the release job publishes it with the single file, for Linux,
  as a GitHub release with build-provenance attestations. The release is called `urletc` and the
  commit's first 7 digits, and tagged `urletc-<date>-<time>-<content id>`: the commit's time in
  UTC, since GitHub lists the releases of one day by tag, and the digest of the exe built with no
  commit written in, by which a release that already holds this content is found, so only a
  change in the agent or the pinned Node makes a new one. The card links to
  `releases/latest/download/urletc.exe` rather than serving it: at 100 MB a download, a thousand
  would spend Vercel Hobby's 100 GB of monthly transfer. The exe is unsigned (a certificate costs
  money, and SignPath Foundation's free signing for open source takes an application), so a
  browser download carries the mark of the web and meets SmartScreen's unknown-publisher prompt
  (More info, then Run anyway); one fetched with `curl.exe` carries no mark and opens without it.
  Smart App Control blocks an unsigned exe outright; the Node way, whose only binaries are
  signed, remains for those computers. Before the build, `resedit` replaces node.exe's icon with
  the app's (`scripts/urletc.ico`, `public/icon.svg` drawn by Chromium at six sizes) and its
  version strings with urletc's, so Explorer, Task Manager and the firewall's prompt, which names
  a program by its FileDescription, say "urletc" rather than "Node.js JavaScript Runtime"; the
  fixed version numbers stay Node's. The manifest also gains `consoleAllocationPolicy` `detached`
  (Windows 11 24H2 and Server 2025 onward): opened from Explorer or the Run key the exe gets no
  console window, where Windows used to give it one (on Windows 11 a Windows Terminal window)
  that stayed blank for the whole start, about 2 s for a second open and 10 s or more for a first
  start or a sign-in on a slow computer; in a terminal it still writes there and the shell still
  waits for it, which a GUI-subsystem exe would not. Earlier Windows ignore the element, so there
  a double click and the Run key's `start --hidden` (`detachedStart`) start a copy of themselves
  with no console and end, and the window lasts about a second. A start with no console (all
  three standard streams on NUL, which Node opens for streams Windows gave none) shows why it
  failed in a message box titled urletc, since standard error goes nowhere. CI's windows job
  opens the exe through ShellExecute and checks for no console window and the box; the
  windows-2022 job runs it on build 20348, which does not know the element, and the release waits for
  both. `status` and the tray's Details window show the version, the commit's first 7 digits.
- **Commands.** `start`, the default, saves its options (`--room`, `--name`, `--no-lan`/`--lan`,
  `--allow-root`) to agent.json. `--hidden` starts the agent without a word, which is how sign-in
  starts it, and `--window` (Linux) is how the applications menu does: with either, what a
  terminal would be told or asked comes as a window or a notice. Its room, first that applies:
  `--room` (a link or code); the saved code; on Windows the clipboard, read once, accepted only
  when it holds exactly `<origin>/#/shell/<code>`, which the Download App click writes, so an
  ordinary invite copied for sharing never puts a fresh install in a room; else the Join window,
  or on a Linux terminal the `Room link or code: ` prompt. With no room elsewhere it exits 2 with
  `No room: <run> --room <code>`. When an agent already answers, `start` stops one whose status
  answer has no `v: 3` (an earlier version holding the control pipe) and waits for it to exit,
  and does the same, unless started with `--hidden` or from a checkout, when the answer's `build`
  is missing or names another commit: opening a fresh download while the previous one runs is how
  the update applies, and the devices connected to it reconnect to the new agent. An agent that
  is what the site serves now stays, since browsers name a second download `urletc (1).exe` and
  the file opened can be the older one. Otherwise a different `--room` sends op `room`, then op
  `show` gives a balloon with room, name and access state, in place of which a Linux terminal
  gets the status printed, and it exits 0. A running agent keeps its settings until it starts
  again. Otherwise it settles a root-equivalent account first (below), spawns `agent` detached
  (hidden window, no input, output to `agent.log` at 0600), waits up to 20 s for the control
  channel to answer and then shows the state; an agent that exits first leaves the last 20 lines
  of agent.log on the console, which on Windows waits for Enter, or in a window when a Linux
  desktop started it. At agent start an entry that starts another file with the session (the Run
  value `urletc`, or `~/.config/autostart/urletc.desktop`) is rewritten to this program's
  command, so a re-downloaded exe, or a Node in another place, takes over sign-in. `agent` is the
  foreground agent, for services and tests; `--no-tray` runs it without the icon, its options
  apply to that run only, and it never prints the link or the password. `status` prints Room,
  Name, Terminal access, Screen control, Ask first, Password (required or off; the value only from
  `password
  show`), Idle turn-off, Link, Agent id, Devices and those waiting, and exits 3 when no agent
  runs. `stop`, `access on|off`, `control on|off` (Windows), `room <code|link|->`, `ask on|off`,
  `password on|off|new|show`,
  `idle <minutes>|never`, `name <name>`, `allow <device>` and `deny <device>` act on the running
  agent, or save for its next start when none runs. An agent that is there and answers nothing for
  30 s is an error (exit 1, with its pid) and nothing is saved: read as not running, `access off`
  would leave terminal access on. Changes are served one at a time, so no
  change saves while an earlier one's kills run. `connect [<link> | -] [--no-lan] [--timeout S]`
  opens another computer's terminal here (Ctrl+] then q leaves; Ctrl+] twice sends Ctrl+]); `run
  [<link> | -] [--no-lan] [--timeout S] -- <command…>` runs one command there, streams output and
  error, and exits with its exit code, or 255 when no agent answered within 60 s, the agent
  refused or the connection dropped. Both take the link as an argument, `-` from standard input,
  or `URLETC_TERM_LINK`; a link without a computer exits 2 with `Name a computer:
  …/#/shell/<code>/<name>`. An earlier version's link gets the message under The link in a
  browser. A computer whose hello says pw gets its password from `URLETC_TERM_PASSWORD` or a
  no-echo prompt on a terminal. WAIT prints `Waiting for someone at <name> to allow this device.
  It shows there as <CODE>.` to stderr and waits up to 125 s more. A client paused 4 s or more (a
  stopped job, a paused VM, a suspend) pings the agent through Trystero, since the agent drops a
  silent device after about 11 s while werift goes on reporting the connection up. When its own
  standard output or error closes (`run … | head`) it ends the command and exits 141.
- **State.** Under `%LOCALAPPDATA%\urletc\term` or `$XDG_STATE_HOME/urletc/term`
  (`URLETC_TERM_HOME` replaces it for tests): directory 0700, files 0600, set again on every write.
  `agent.json` is v3 `{v, machine, code, name, noLan, allowRoot, access, ask, askSince, password, idle, key}`,
  `key` being the agent's Ed25519 private key (PKCS#8). A file from the earlier version keeps
  machine, name, allowRoot and key, so pins and the control pipe's name stay; its room and
  password reach nothing now and are dropped, `code` is unset, and the settings it lacked take
  their defaults. A file that is missing, broken or was written on another computer is made again
  with a fresh key and no room. `machine` is `/etc/machine-id` (or `/var/lib/dbus/machine-id`), on
  Windows the MachineGuid read with reg.exe. `known.json` holds agent ids pinned by name and the
  device keys clients pin, `audit.jsonl` the audit log, `run/control.json` the control channel.
- **Control channel.** The running agent writes `{pid, pipe, token}` to `run/control.json` and
  listens on a Unix socket (Linux) or on `\\.\pipe\urletc-term-<32 hex>` (Windows, which has no
  signal for a clean end), the hex being SHA-256 of a prefix and the agent's private key: only this
  account can name it, so another account cannot create it first, and a second agent of the
  account fails to create it and exits ("already running"). A request is one JSON line `{token,
  op, pid}`, op being `status`, `show`, `access`, `control`, `room`, `ask`, `password`, `idle`,
  `ai`, `name`, `allow`, `deny` or `stop`, answered with one JSON line; a wrong token, compared in
  constant time, closes the connection unanswered. `status` answers with the version, code, name, access, ask, password
  (shown form or null), idle, waiting device codes, link, agent id, devices and autostart; an
  earlier version's answer has no `v: 3`. The token is what authorizes a request: it exists only in
  that file, while any account can list pipe names.
  The file is readable by every process of the account, a device's shells and commands included,
  so a request that lets more in (`widens`: `allow`, `ask off` while asking, `access`, `control`
  or `ai on` from off, `password off`, a later or no idle time, a room where asking would stop: a
  short code asks by itself unless asking was turned off in it) also has to show where it comes
  from (`refusal`). On Linux the agent answers such a request with `{prove: <12 hex>, of: <hash of
  the request line>}`; the client takes that word as its process name (`process.title`,
  PR_SET_NAME, which only the process itself can set) only when the hash is that of the line it
  sent, so a program that put itself between the two cannot have the word prove another request,
  then sends `{proved: true}`, and the agent compares `/proc/<pid>/comm` of the pid the request
  named. The agent then walks that process's parents (`startedBy`) and refuses when one is in the
  session of a live shell or command or carries its `URLETC_TERM` marker, the two things the kills
  look for; a pid that does not match, or whose process is gone, is refused too. A parent that is
  still the parent and cannot be read belongs to another account (hidepid hides a display manager,
  login or sshd) and ends the walk as local. A
  `show` that would move the icon to another session bus is held to the same rule, since the
  questions go where the icon is. Windows tells a pipe's client its pid only through native code,
  so there `allow` is refused while the icon runs (its Allow button is the answer) and the other
  such requests while a shell, a command or screen control is in use, with a message that leaves
  out the icon when it does not run. A refusal is audited as
  `refused` with the op. A process that leaves the session and drops the marker (setsid with the
  variable removed, `systemd-run --user`, at, cron, an autostart entry) is not told apart, as the
  kills miss it too: the rule stops a command typed in a device's shell, not a program written to
  go around it, which can also edit agent.json. The socket is `control.sock` (0600) in
  `$XDG_RUNTIME_DIR/urletc-term-<uid>`, or under the temporary directory when there is no runtime
  directory; another account could make that path first, so the agent refuses to start unless
  lstat shows a directory of this uid with no group or other bits. On EADDRINUSE it connects to the
  socket: an answer means an agent already runs, and ECONNREFUSED means a stale socket, which it
  removes. The pipe, the socket's directory, the state folder and the `URLETC_TERM_` variables keep
  the names they had before the program was called urletc, so an agent of an earlier version may
  still hold that pipe or socket and a second agent has to fail to create it.
- **Authorization.** `deriveShellRoom(code)` runs PBKDF2-SHA256 with 200,000 iterations under a
  salt of its own (`urletc/term/v3`), then HKDF gives the Trystero room id `shell3-…`, its SDP
  password and a 32-byte channel pre-shared key; a device holding the app room's join code derives
  the same three. The code is the only secret of that room. Everyone in the app room has it,
  anyone given its `#/join/<code>` invite has it, and people invited to watch a screen share have
  it, which is why Connect names the computers a room's link opens (the ones seen there with
  neither a password nor ask on) beside that link; the relays publish a hash of the room id, so the
  code faces offline guessing. One table over
  all 31^8 codes (about 8.5 x 10^11, each a 200k HMAC-SHA256) costs roughly 0.6 years of one RTX
  4090, some US$2,000 rented, and is done once for every room, since the salt is fixed. Codes typed
  by hand are weaker. `normCode` takes 1 to 32 characters, since the app makes a room of any
  code and older app rooms have 6; in a room whose code is under 8 characters (`weakCode`) the
  agent asks even with asking turned off, unless a password is set, and `status` and the tray say why.
  Turning that off, on the computer itself, counts for that room alone (`askOffIn` holds its code),
  so a move to another short code asks again. A computer's name comes from the host name, lowercased, other characters made dashes, cut to 32
  (`defaultName`, "computer" when nothing is left), and is announced in every hello, so it carries
  no secret. Holding the code lets a device list the room's computers under Tools > Shells and ask to
  open them; with ask on, the person at the computer allows each use first, as below. Every
  device is named by
  a device code, the first 8 hex of SHA-256 of its key, which the tab and `connect` show and which
  `status`, the tray and the audit log list, so the two ends can be compared.
- **Room lists and watchers.** A watcher joins the shell room and reads the agents' hellos, which
  name the computer and its OS and carry `pw` and `ask` flags; it never sends a join, so no agent
  opens a channel, starts anything, asks anyone or writes an audit line for it. `src/term/shells.ts`
  verifies each hello's signature over `helloTranscript` with the connection's DTLS fingerprints
  before it lists the computer, and a fresh hello on rename replaces the entry by agent id.
  Peers that only watch are allowed: a hello has no deadline, and at most 32 pre-join peers are
  held, the oldest watched device dropped first. A peer that sends a hello is another agent: its
  messages are ignored, it is never counted as a device and never dropped, since dropping only
  makes Trystero connect the two again. Each row shows the name, the OS, the first 8 hex of the
  agent id as its code, a lock icon (`Needs a password`) when pw is set and `Asks first` when ask
  is; an empty list says no computer in this room has urletc with terminal access on. By name a
  device uses the agent id pinned under `pinKey(derived, name)`; with no pin the first agent of that
  name to complete is pinned, and two different keys answering to one name before one completes is
  refused with `Two computers answer to <name> in this room: use the link with its id.`. A row whose
  agent id differs from the pin says `Not the computer that had this name before` and asks for
  confirmation before Open. A link with a 16-hex agent id admits only that key. The list follows
  room changes and leaves the shell room when the card closes, and follows the device's
  relay-only and Rooms off settings.
- **Ask before each use.** Ask is on by default (`ASK_DEFAULT`). An agent.json saved before that
  default has no `askSince` and reads ask as on, once; CONFIG_VERSION stays 3, so an older exe
  reading the file keeps its key. A device's first request of each kind waits: RESIZE or EXEC for
  the terminal, CONTROL for the mouse and keyboard, SOUND for the computer's sound and, in the
  answers room, ASK for the AI chat. The agent sends WAIT, holds the frame and asks the person at
  the computer about that kind by name. What the device types while the question is open is
  dropped: kept, it would run the moment the yes came, before anyone there saw it. A yes lets that
  device key into that kind alone (the terminal also covers the AI chat, which can do less) while
  the device is connected to any room of this computer and for `AWAY_MS` (2 min) after it left, so
  a reloaded tab reattaches without another question and one that comes back later is asked again.
  It also ends when that kind is turned off, the room or the password changes, the administrator
  terminal comes on, or the agent stops. A device has one question open at a time, about one kind;
  a request of another kind meanwhile gets BYE `busy`, so a yes never lets in what the question did
  not name. Both rooms share one doorkeeper (`scripts/term-asks.mjs`), one limit and one count of
  refusals, or going from one room to the other would double the windows, and no terminal is asked
  about while an AI chat question is open or within 3 s of its end, so that a yes meant for the one
  does not land on the other: that device gets BYE `Someone at that computer is being asked about
  the AI chat first. Try again in a moment.` The question waits 120 s, at most 3 are open, and one
  whose devices all left is withdrawn.
  A yes counts only `ALLOW_AFTER_MS` (3 s) after the question was put, whoever gives it, since each
  question opens over whatever is being clicked or typed: sooner, the agent answers `Too soon: allow
  device xxxx once the question has been there 3 seconds.` and the question stays. On Windows the
  tray shows a topmost dialog that takes no focus (ShowWithoutActivation, SW_SHOWNOACTIVATE), so
  keys typed elsewhere do not reach it, with the question for its kind, such as `Device 86DA36FB
  wants to use this computer's terminal as <account>. It could do anything that account can.
  Allow?`, Deny as the default and Allow disabled while it counts down, `Allow (3)` to `Allow (1)`.
  On a Linux desktop a notice first offers Deny and `Allow comes in 3 seconds.`, then is replaced in
  place by one with Allow and Deny; the icon's menu holds both answers, Allow greyed until then, and
  a window answered Yes sooner comes back when the time is up. An agent with no icon sends a
  notify-send, `urletc: device xxxx wants this computer's terminal as <account>. Run: urletc allow
  xxxx terminal`. The answer names the kind, and a yes for another one is refused (`Device xxxx is
  asking for the terminal now, not for the AI chat.`). `status` lists each question with the
  command that answers it. Unchecking asking in the icon's menu takes a Yes to `Stop asking? Anyone
  with this room's code could then use this computer without a question: its terminal and, while
  its screen is shared, its mouse and keyboard.`
  Deny sends
  BYE `Someone at that computer said no.`, no answer sends `Nobody at that computer answered.`,
  and a fourth question gets BYE `busy`. Turning ask off lets the waiting devices through. A
  denied device gets the same BYE without a question for 5 minutes, as does one that asked 3
  times and left or got no answer, and once 3 devices within 10 minutes were denied, unanswered
  or left before the answer, every new device does, since each question is a window over whatever
  is on screen and anyone with the code could keep raising them. A yes, or a change of room,
  password or ask, starts that count again.
  A yes, and any change that lets more in, has to come from a person as far as the system can
  tell, so that neither a device's program nor urletc's own screen control gives it. On Windows
  the dialog's Allow takes a press only when `GetCurrentInputMessageSource` names an input device
  and origin for the message and `InSendMessageEx` says no other thread sent it: BM_CLICK posted
  or sent, a posted WM_LBUTTONDOWN, UI Automation Invoke and MSAA accDoDefaultAction carry no
  input, leave the question open and send `not-by-hand`, audited once per question. Input that
  SendInput made counts, since remote desktop programs make theirs that way, unless it carries
  screen control's mark (`0x75726C65` in dwExtraInfo, set by term-win.cs), which also keeps its
  presses off the tray's windows. A program of the account that sends input of its own is not
  told apart from a remote desktop; it could as well edit agent.json. The menu follows the same
  rule: Terminal access, Screen control, the administrator terminal, Start with Windows and
  answering the AI chat turn on only by such a press and off by any, and unchecking asking,
  turning the password off and a longer or no idle time need one before their confirmation. On
  Linux the menu's `Event` and `EventGroup` and the notice's `ActionInvoked` arrive over the
  session bus; the agent asks the bus for the pid behind
  the sender's connection (`GetConnectionUnixProcessID`) and drops a press, or a notice's Allow,
  from a process `startedBy` places in a device's shell or command, or one the bus gives no pid
  for, auditing `not-by-hand`. A device's program that takes `org.freedesktop.Notifications`
  while it is free is such a sender. The panel and notification service the desktop started
  pass, and so does anything that clicks for the person on an X11 display, which a program of the
  account can open with its Xauthority. `allow` and the other commands follow the rule under
  Control channel.
- **The password.** Password is off by default. `password on` generates 12 characters of the
  31-letter alphabet (about 2^59.5), always generated and never chosen; `show` prints them as
  `xxxx-xxxx-xxxx` and case, spaces and dashes do not matter on input. `passwordPsk(derived,
  agentId, password)` replaces the channel pre-shared key: it stretches the password with
  PBKDF2-SHA256 at 200,000 iterations under a salt naming the room and the agent id and HKDFs it
  with the code's key, so a holder of the code without the password cannot open the agent's first
  sealed frame and each offline guess costs another 200k HMACs and tests one computer. A join whose
  device never opens a frame while a password is set counts as a wrong password; 5 in 10 minutes
  refuse every join for 60 s, with a tray balloon and an audit line, never the password. A device
  that guesses wrong hears nothing, since BYE needs the key; `password off` drops it.
- **Terminal access and screen control** are switched each on its own and asked about each on its own;
  turning one off forgets the yeses to it. With one of them off its
  requests get BYE and what is open of it ends, while the other goes on; with both off the agent leaves
  the room. A file from before the split reads screen control as terminal access was. The hello says
  both (`sh`, and `ctl`: 0 cannot, 1 on, 2 turned off), so the list of Shells shows a computer whose
  terminal is off as that, with nothing to open.
- **Idle and rename.** Both are on by default (`ACCESS_DEFAULT`) and turn off
  after `idle` minutes with no shell, command or question open; the default is never
  (`IDLE_DEFAULT` 0), and the tray offers 15, 60, 240 and never. Answering the AI chat, which
  goes on with terminal access off, turns off with them, and on its own when it is all that is
  on. A question of the chat being answered keeps the chat on and not the rest, and its end
  restarts the clock only while the chat is all that is on. The clock restarts when access or the
  AI chat turns on, when a browser to answer with is found, when a room comes, and when the last
  session or question ends. Turning off sends BYE `Terminal access was turned off on that
  computer.`, ends every shell and command, leaves the room and keeps the agent running with its
  icon; a balloon or terminal line names the number of unused minutes. `name` takes 1 to 32
  letters, digits and dashes; renaming re-sends a fresh hello on every open connection so lists
  update by agent id, and leaves pins and the Run value alone.
- **Changing the room, access and password.** A room change (op `room`, also the tray's Change
  room…), `access off` and a password change each send BYE first (room: `That computer moved to
  another room.`; password: `That computer's password changed.`), end every shell and command and
  drop the allowed device keys (`access off` only their yes to the terminal) before the new
  value is saved. The room is left and joined again
  only after the kills, one change at a time, so a process those shells started cannot read the new
  code or password or ask the control channel, and no rejoin opens the old room during the kills.
  A password change re-sends hellos with the new flag once the old sessions are dead. `access on`
  joins under the root gate; where the new value cannot be saved the agent goes back to the old
  room, and an access off that could not be saved still takes effect with a message that the next
  start turns it on.
- **The link in a browser.** `#/shell/<code>` lists the room's computers, `#/shell/<code>/<id|name>`
  opens one, and bare `#/shell` shows the list when a code is stored and one `Room link or code`
  field otherwise. The code and target go into sessionStorage (`urletc-term-shell`) at boot and the
  address is rewritten to `#/shell` before unlock; a reload reattaches with the same device key and
  typed password, closing the tab forgets them, and browser history still holds the link as first
  opened. An earlier version's `#/shell/<room>/<name>/<password>[/<id>]` link gets: "This link was
  made by an earlier version of urletc and no longer works. Download the app again on that computer
  from the room you use; it then shows under Tools > Shells." plus the field. Terminal links count
  as key links (5.6): kept out of the shortener, history replay, Copy as text and the persistent
  room log. The `#/join/<code>` invite carries the same code and is meant to travel; that is the
  cost of room-only access, stated here once, and the reason each device is asked before it
  connects. The tray copies this computer's link with `CanIncludeInClipboardHistory` and
  `CanUploadToCloudClipboard` set to 0.
- **Root-equivalent accounts.** On an account that can become root or administrator without a
  password the code would let anyone in the room take the whole computer: uid 0, `sudo -n true`, or
  the docker, lxd, incus, libvirt or disk groups on Linux; on Windows an elevated process (High or
  System integrity in `whoami /groups`), an administrator whom UAC elevates without asking (every
  Windows Sandbox and GitHub runner account), or groups that cannot be read. An administrator who
  gets a consent prompt passes, as sudo with a password does: the prompt shows on the secure
  desktop, which a shell cannot answer. At the default UAC level, Windows binaries that
  auto-elevate can still be hijacked from a medium-integrity shell without a prompt (Microsoft
  does not treat UAC as a security boundary); the gate does not count that, since it would put
  the question in front of nearly every home account, and Ask before each connection and a
  password are the controls for such a computer. Without `allowRoot` saved, `start` asks before it spawns
  the agent and `access on` asks before going on, so the 20 s wait never runs during the question:
  on Windows, at sign-in too, a dialog titled urletc with a warning icon, the reason, "…could take
  over this whole computer, not just this account." and "Start anyway?", Yes and No (the default, as on Linux);
  on Linux the same text, with "Start anyway? [y/N]" on a terminal and in a window when the
  desktop started it. Yes saves `allowRoot` to agent.json, so later starts, those with the
  computer too, go on without asking; No exits 4, apart from 1 for a failure. On Windows the
  dialog is one Windows PowerShell call (`-STA`, `[Windows.Forms.MessageBox]`, `ask` in
  `scripts/term-win.mjs`) rather than a line to the tray: it needs no console and no compile, so
  it shows from the exe and from Node alike, and long before a tray that Add-Type compiles for up
  to a minute could. That PowerShell starts hidden, and Windows applies that to the first window
  a process shows, so an invisible form is shown and closed first; MB_TOPMOST and
  MB_SETFOREGROUND bring the box to the front. `agent` with its tray asks the same way. Where
  nobody can answer it refuses with the reason and `--allow-root`, exit 1: `agent --no-tray`,
  `start` on Linux with neither a terminal nor a desktop, a Windows session with no desktop (a
  service, ssh), and the agent `start` spawned with `URLETC_TERM_NO_ASK` because `start` asked
  already. A double-clicked `start` keeps that refusal on screen until Enter; `--allow-root`
  saves the yes ahead of time.
- **Handshake.** The agent speaks first on each connection: a hello `{t:'hello', v:3, kind:'shell',
  ak, eph, sig, name, os, pw, ask}` with its persistent key, an ephemeral X25519 key and a signature
  over `helloTranscript`, which covers the kind, the room id, that ephemeral key, the name, the OS
  and the `pw` and `ask` flags, and both DTLS fingerprints, signer's first, so a hello replayed onto
  another connection names certificates that connection does not carry. `ai` beside them is not
  signed: 1 when the computer answers the AI chat, 0 when that is off, 2 with no browser to ask
  in. It only words why no answer comes from there. A device answers a hello whose key it accepts
  with a join signed by its device key over a transcript that also holds the agent's ephemeral
  key. One AES-256-GCM key per direction comes from X25519 of the two ephemeral keys, salted with
  the pre-shared key and bound to both transcripts; the pre-shared key is what proves the code,
  or the code and password, to each end, so a device sends nothing but its join until a sealed
  frame from the agent has opened. A device answers every acceptable agent until one STATE opens,
  then closes every other peer in the room (Trystero connects them again within seconds). Frames
  carry a 64-bit counter and must arrive in order; a gap, repeat, reflected frame or failed tag
  closes the channel. Plaintext is padded to 64, 1,024 or 16,384 bytes, so frame size shows a
  size class and not a keystroke count or a password's length (timing still shows). Frame types:
  OUT 1, IN 2, RESIZE 3, STATE 4, BYE 5, EXEC 6, ERR 7, EXIT 8, WAIT 9, ASK 10 (the answers room,
  4.6), CONTROL 11, INPUT 12. STATE is `{name, device,
  os, agent}`, BYE `{reason}` ("busy", or a sentence shown as it is), EXEC `{cmd, again}`, EXIT
  `{code}`, WAIT `{}`. The browser's device key is a non-extractable Ed25519 key in IndexedDB
  under an id that tab's sessionStorage holds and that the page claims with a Web Lock for its
  lifetime, so a duplicated tab, which copies sessionStorage, makes a key of its own instead of
  taking the shell back and forth. A key's timestamp is refreshed at load, on each STATE and
  hourly; one older than 24 h is deleted when another terminal page opens, unless a page still
  holds its lock. `connect` and `run` make one per process.
- **Shells.** Nothing is spawned on join: the device's first frame after STATE decides, RESIZE
  starting or reattaching its shell, EXEC running one command and CONTROL taking the mouse and
  keyboard; with ask on that frame is held, WAIT tells the device and what it types is dropped
  until someone allows that use. Anything else, or nothing within 15 s,
  drops the connection. A shell is one per device key, on a pseudo-terminal of its own (Linux:
  util-linux `script(1)` running `$SHELL -l` in a session of its own; Windows: `powershell.exe` on
  its own pseudo console and job object), in the home folder, with an allow-listed environment
  (HOME, USER, PATH, locale, its own TERM; no ssh-agent, display, D-Bus or token variables) and an
  environment marker of its own. Its last 256 KiB of output are replayed after a terminal reset
  when the same device key comes back, so a reloaded tab finds the shell as it was. Input that
  arrives while the shell is still starting is held, up to 64 KiB. Its output waits while 512 KiB
  is unsent to its device (on Windows the agent stops reading the helper's pipe, which fills and
  holds the program behind it), and with no device runs on into the replay buffer. BYE from the
  device ends the
  shell; a dropped connection keeps it 2 minutes, then ends it. Shells and commands share 3 slots,
  live or waiting: a new device evicts the shell that has waited longest, and with all 3 live it
  gets BYE "busy".
- **Commands on that computer.** EXEC runs `$SHELL -c 'eval " $URLETC_TERM_COMMAND"'` with the
  command in that variable (the space keeps a leading `-` from being an option to eval; a login
  shell other than sh, bash, zsh, dash, ksh, mksh, ash, yash, fish or busybox runs it through
  /bin/sh), since argv shows in every account's `ps` and the environment only in this one's, in
  the home folder, in a session of its own, with the shell's environment and no input (Windows:
  the helper's pipe mode, below). Standard output and error go back as OUT and ERR, then EXIT
  with the code (128 + the signal number after a signal), and the connection ends or, with
  `again: 1` in the request, starts over: the agent drops the channel, says hello anew on the
  same connection and takes a join as from any device, password and asking included. Its output
  waits while 512 KiB is unsent, and goes out in frames gathered for 8 ms or 8 KiB, like a
  shell's: PowerShell writes about 1 KB at a time, and on Windows a frame can wait 15 ms for the
  channel, which held a command to 70 KB/s over Wi-Fi where gathered frames reach 250 KB/s. A
  command never waits for its device, and holds a slot while it runs.
- **Control of a shared screen.** Control on the tile of a screen shared in the room takes the mouse
  and keyboard of that computer, when it runs urletc on Windows in the same room with screen
  control on. It is a third kind of request beside a shell and a command, CONTROL instead of RESIZE
  or EXEC, so the password, asking, the short-code rule and the idle clock hold as they are, one yes
  covers every kind that is on. Beside a shell it adds no reach, since one of the same account can send
  the same input; alone it is what somebody at that computer sees being done. `src/term/control.ts`
  is the viewer's side, over `dial` (`src/term/dial.ts`),
  which a command from the page uses too.
  - *Which computer.* The page that shares finds the program on its own computer: the agent compares
    the address ICE settled on for each connection with its own interfaces and says `here: 1` in its
    hello, beside `ctl: 1`, whether it takes control requests. Both are the program's own word: a
    modified one in the same room can say it is on the sharer's computer when the sharer runs none,
    and then gets the viewer's input; with two that say so neither is taken, and the bar names the
    computer that answers. That page tells every peer, over the sealed app channel,
    `{t: 'screen', id, surface, mon, pc, off}`: the stream, `displaySurface`, the monitor's number from
    Chromium's track label (`screen:<n>:0`, an EnumDisplayDevices index) and the agent id, as `off`
    where screen control is turned off there, which the viewer is then told. Only a
    share with surface `monitor` has the button, and one that becomes a window or a tab ends the
    control. With no agent found there, the viewer picks the computer from the room's list. A
    browser that gives no monitor number leaves it to the picture's shape, and then to the viewer.
  - *What is sent.* INPUT carries records of 6 bytes, at most 40 a frame: the pointer in 1/65536 of
    the monitor with the held buttons as a mask, the wheel in 1/120 of a notch, a key as its set 1
    scan code, so the layout of that computer decides what it types, and text for touch keyboards.
    Moves are merged to one per 16 ms, and further while 4 frames are on the way. An empty frame
    every 500 ms says the device is still there while something is held.
  - *There.* The helper (mode 3, `Control` in `scripts/term-win.cs`) calls SendInput in physical
    pixels. The person's own mouse goes first: a cursor that is not where the helper put it holds
    input back until it has been still for 1 s. After 1.5 s without a frame, at quit and when its
    agent dies it lets go of every key and button. Windows of urletc's own icon take no press or key
    from it, and the dialog's Allow and the menu's changes that let more in take no input that
    carries its mark (Ask before each use), so a device cannot press Allow on its own question;
    `urletc allow`, or `urletc ask off`, typed in a console it opens is refused while it has the
    mouse and keyboard. The question still says it could do anything the account can, which holds
    once it is let in. Windows gives no process input to the lock screen, a UAC question or a
    window of a higher integrity level; the viewer reads which.
  - *One at a time.* A second device gets BYE. A balloon, a line in the icon's menu, `status` and a
    bar on the sharing page name the device that has it, and both the menu and the page end it, the
    page with `{t: 'stop-control'}` outside the sealed channel, which the agent hears from this
    computer alone. That device is then refused for 60 s. The sharing page sends `{t: 'watch'}` to
    every agent, so none compiles a helper for a page that only watches; the others wait 1.5 s for
    it. The agent on its own computer takes the persistence baseline then, which control waits for
    as a shell does, keeps it while that page shares, and compiles the helper. The helper of an
    ended control serves the next one, since it started nothing.
  - *A full processor.* A browser coding a 1080p screen in software keeps every core of a Celeron
    N4120 busy. Beside it an agent at the same priority stood still for up to 14 s at a time:
    connections dropped, and control started after 19 to 60 s or not at all. The agent, its
    control helper and the persistence snapshot run above the normal priority (`ahead` in
    `term-win.mjs`), and what a device starts at the normal one. Control then started 13 s after
    the press for the first device, 3 s into the share, and after 2 to 3 s for the next ones.
  - *A computer that stops answering.* One short of memory can stand still for minutes. After 20 s
    the bar says that it is not answering, and for 5 more minutes the control comes back by itself
    with the program's next hello, to whatever has the focus by then: what is being written in the
    chat stays there.
  - *The bar.* It folds to a strip over the picture, which is where the browser tabs of that screen
    are, so it can be dragged, or moved with the arrow keys on its grip, to a corner or the middle
    of the top or bottom edge (`src/term/dock.ts`), and stays there on this device.
  - *Not covered.* Wayland and X11 have no portable equivalent without a prompt per session or a
    package, so a Linux agent refuses the request; `URLETC_TERM_CONTROL_FILE` makes one take it and
    write to a file, for `scripts/e2e-control.py`, and send two tones as its sound, for
    `scripts/e2e-sound.py`.
- **The sound of a shared screen.** The browser captures all that a computer plays or nothing, so a
  person in a Discord call who shares the whole screen with sound sends the others their own voices.
  The urletc on that computer captures it without some programs, and its track takes the place of the
  browser's. It is a fourth kind of request, SOUND, under the same password, question and idle clock,
  and taken from a page on the same computer alone (`here` above), since a room's other devices have
  no use for what a computer plays that nobody shares; a request from elsewhere is refused before any
  question.
  - *What is captured.* Windows' process loopback (build 19041 on) hears one process with its
    children, or everything but that. `planCapture` in `scripts/term-sound.mjs` asks for everything
    but the one program left out, and with more of them for each program that has an audio session,
    mixed in `scripts/term-sound.cs`. A program is left out from the topmost process of its name,
    since Discord plays voices in one process and its other sounds in another. One that started a
    program left out cannot be heard without it, and the list says so. Discord's three builds are
    out until the person ticks them; the choice is kept in the browser by file name. Processes are
    listed twice a second, so one left out that starts and plays at once is heard until the next
    list. A capture that fails takes the one before it along, which may have a program that is out
    now; after five failures in 30 s the request ends and the page says so.
  - *The browser itself* is left out while the page plays anybody's voice, which that person would
    hear back; the agent finds its process as the owner of the UDP port at the other end of the
    connection. What else that browser plays goes with it, and the list says that too.
  - *On the way.* 48 kHz stereo in frames of 20 ms, 1.5 Mb/s inside the computer. Past 40 kB unsent
    more is dropped, since late sound lags behind the picture for good. After 1 s of silence nothing
    is sent. `src/term/sound.worklet.js` plays it into a track with no speaker: about 60 ms wait
    there, held by reading up to 0.2 % faster or slower, because the sound card's clock is not the
    page's, and 20 ms more after each time it ran dry.
  - *In the share* (`src/shell/pc-sound.ts`). A whole screen shared with its sound box ticked asks by
    itself. From then on what the browser captured is silent, also when the program does not answer
    or the rooms are joined anew: going back to it, with every program in it, is the person's press,
    and only the person takes back a mute of their own. `swapSound` in
    `src/p2p/session.ts` replaces the track at each sender, with no new negotiation; a share without
    sound gets a second track in the stream it has.
  - *One connection.* It holds the page's connection to its own computer. A command of the page goes
    first and the sound goes on after it; one that comes while the capture compiles waits for that,
    and not for an answer to `ask`. A terminal says to open it in a tab of its own.
  - Compiling the capture took 8 to 11 s on the Celeron above beside its browser coding the screen.
    With one program playing 1000 Hz as `discord.exe` and one 1700 Hz as `osu!.exe`, a viewer got the
    second alone, and not its own voice, which that browser played.
- **The terminal as administrator** (Windows). An item of the icon's menu starts one more helper with
  the `runas` verb, so Windows asks the person there, once, and shells and commands opened after that
  run in it. It lasts until it is turned off, terminal access is, the room changes or urletc ends, and is
  never saved, so no start brings it back by itself. Devices are asked about again when it comes on, with
  the word administrator in the question; one waiting on a terminal question then gets BYE `That
  computer's terminal became an administrator one while this device waited: open it again to be
  asked about that.` `status` and the menu show it. UAC keeps the process apart
  from the agent, so the two speak over a named pipe with a random name, on which the helper checks
  that the agent's process is at the other end, and the agent takes one waiting connection at a time.
  The elevated PowerShell compiles the helper only if its source has the SHA-256 it was started with,
  in Windows' own temporary folder and with Windows' own modules, so another program of the account
  cannot swap in code between the press and the compile. Someone with a terminal there while it is on
  has the whole computer, which the question says.
- **Ending.** Ending a shell or command sends HUP, CONT and then KILL to every process in its
  session or carrying its environment marker, which covers setsid and nohup jobs and a command's
  background jobs; on Windows it ends the job object. `stop`, SIGTERM, SIGINT, SIGHUP and Quit in
  the tray send BYE to every device, end every shell and command and leave the room, as do access
  off and the room and password changes above.
- **Persistence report.** One baseline is taken when the first shell or command starts and
  compared when the last one ends: shell rc files, `~/.ssh/authorized_keys` and `config`,
  `~/.config/autostart`, `~/.config/systemd/user`, the crontab, the user unit files, the names of
  user service, timer, path and socket units, and the program's own files (the single file or the
  exe; in a checkout `scripts/`, term-core and the npm manifests). Only names count for units,
  since the states of devices, mounts, scopes and timer runs change on their own; a
  `systemd-run --user` service shows while it runs. The entry of Start with the computer has a
  label of its own, treated as the Run value is on Windows (below), and the user unit systemd
  makes from it is left out. The snapshot runs tools and reads files synchronously, so it runs in
  a child process (`__snapshot`), never on the agent's event loop while devices are connected.
  What changed goes to the audit log, agent.log and a tray notification naming the device codes
  present in that interval.
- **Audit.** `audit.jsonl` (0600), and journald when present, records start, connect, leave, end,
  evict, busy, run, exit, control, control-end, changed, access-on, access-off, room, ask-on, ask-off, password-on,
  password-off, password-new, idle, name, allow, deny, wrong-password, rejoin and stop, control-on,
  control-off, admin-on, admin-off, ai-on and ai-off (with `why: idle` when the clock did it), and
  refused and not-by-hand, with device
  codes; never input, a command, the code, the password or a link. A connection's failed handshake
  or request, or a frame that is not bytes, ends that connection, and agent.log gets the error's
  name or code, not its message, which can quote a command.
- **Network.** ICE gathers on one interface, the one the default route leaves by (`routeSource`:
  a UDP socket connected to 1.1.1.1:53, or 2606:4700:4700::1111 for IPv6, read back every 30 s),
  passed to werift as `iceInterfaceAddresses`. werift's default wildcard sockets never get a STUN
  answer on Windows, so an agent there had no server-reflexive address either. Host candidates
  and a global IPv6 address are sent by default, because two devices behind one NAT that does not
  loop connections back meet only through them; `--no-lan` drops host candidates from the
  descriptions and ICE events of the agent, `connect` and `run` and turns IPv6 off, so only
  server-reflexive (and relay) addresses reach the other side. agent.json stores it as `noLan`;
  the `lan: false` and `hideLan: true` that earlier versions wrote unasked are ignored. The agent counts inbound bytes per connection before Trystero reassembles anything (its
  reassembly is uncapped) and closes a connection past 1 MiB/s; it drops a device past 400 frames
  a second, a device without a shell that sends more than 8 frames, and one 2 MiB behind on
  output. Trystero waits at most 10 s for a full data channel and then drops the rest of a message
  while its send still resolves, which the next frame's counter would show as a gap; so each frame
  waits until the channel can take it without that wait, and a channel that takes nothing for 30 s
  drops its device without BYE (a shell's device reconnects and gets the replay). Every 30 s the
  agent compares the wall clock with the monotonic one and the set of non-internal, non-link-local
  addresses; a jump of more than 60 s (a suspend) makes it leave and rejoin the room, since relays
  and devices would otherwise hold dead offers, and so does a changed set once no connection is
  up, since one still up does not use the address that went away and a rejoin would end its
  command. A device whose process or network dies is noticed when werift's ICE consent check
  fails. The tab follows the device's relay-only and Rooms off settings. Systemd's shell
  integration prints OSC 3008 on every prompt with the machine id, boot id and hostname; the agent
  removes it from what it sends.
- **Browser view.** `src/main.ts` moves a `#/shell/…` link's code and target into sessionStorage at
  boot, and on `hashchange` when a link is opened in a tab already showing the app (then reloads),
  then mounts the terminal alone: no console, no rooms of the device's own. `#/shell/<code>` and
  bare `#/shell` with a stored code show the room's list from `watchShells`, whose Open connects in
  that tab; bare `#/shell` with nothing stored shows one `Room link or code` field, and an earlier
  version's link gets the message under The link in a browser. By name the pin rules above apply;
  on first STATE the view writes the pin for the room's code and the hello's name to the agent id
  when none is stored. Leave returns to the room's list; closing or reloading the tab sends nothing,
  so a reload reattaches. A computer whose hello says pw gets a `Password for <name>` field before
  connecting; the value is kept with the target in sessionStorage and a channel that does not open
  says `Wrong password.` and asks again. WAIT shows `Waiting for someone at <name> to allow this
  device. It shows there as <CODE>.`; each BYE reason is shown as it is. The status line reads
  `Looking for <name>…`, after 30 s why it may not answer, and once connected `<name> · this
  device shows there as <code>`. A touch screen gets Esc, Tab, Ctrl and arrow keys; a link to this
  app printed in the terminal is never followed, since any `cat` can print a pairing or join link,
  and other links open after a confirm. A deployed update waits while the tab is connected.
- **Inside the console.** Tools > Shells (`src/tools/shells.ts`) mounts the same session in its
  card with `openTerminal` (view.ts), one per computer, under the list: the console page's device
  key, nothing in sessionStorage, Leave ends the shell there and removes the terminal, and a change
  of room or the card going away ends it without a goodbye, as closing a tab does, so opening that
  computer again within the 2 minutes reattaches. Trystero hands out one Room per room id, so the
  list and every terminal of one code in a page share a join through `useShellRoom`
  (`src/term/shells.ts`), which fans frames, hellos and leaves out to each user and hands a new
  user the latest hello of each peer already connected. The join outlives its last user by 5 s, since
  Trystero takes a room left and joined again at once for the old one at the other end and then waits
  about 13 s for an answer. An agent that drops a device says so on the room (`{t: 'bye'}`) before it
  closes the connection, whose end the page would notice only 10 s later. One join per hello is the agent's
  rule, so a terminal that goes away without a goodbye closes its agent's connection, and the
  fresh connection Trystero then makes brings a fresh hello. xterm sits in an unpadded box
  inside the padded `.term-screen`: FitAddon sizes the terminal to its parent's computed
  height and width, which under `border-box` include the parent's padding, so a padded parent
  got a terminal one row and one column too large and two scrollbars beside xterm's own.
- **Commands from the page.** `runCommand` (`src/term/run.ts`) runs one EXEC from a page, for
  the AI chat (4.6), as `run` does from a terminal. It reuses the page's join of the shell room
  and waits for the agent's hello, at most 60 s. It then answers with the page's device key and
  a password the person types in the chat (kept per code and agent for the page's life), and
  sends EXEC `{cmd, again: 1}` after STATE. A WAIT, the agent asking someone to allow the
  device, moves the deadline to 125 s, and the STATE sent on their yes starts the command's
  own. OUT and ERR are decoded as streams and kept to 256,000 characters, head and tail. The
  run ends on EXIT, on BYE (refused, busy or a reason), or on the deadline. Stop closes the
  RTCPeerConnection, since a BYE from the device would end that device's shells on the agent.
  The terminals and the list share the page's connection to each agent, so the hub keeps
  claims: a terminal or a run claims a connection before answering its hello, and a hello whose
  connection is claimed is left alone: a second run waits there, with no limit of its own
  running, for the hello that follows the first. One claimed and not answered (a terminal
  closed while it connects) is handed on. A connection a run has joined on is spent until its
  next hello. That comes on the same connection within milliseconds of EXIT, so one command
  follows another without the 1 to 5 s Trystero takes to connect the two again. An agent from
  before `again` closes the connection instead, as this page does to stop a command or leave a
  terminal. A list keeps a spent computer for 45 s meanwhile, so it does not blink out:
  Trystero makes a new offer 23 s after one that failed. The peer id is the same after the
  reconnect, so only an entry that no newer hello replaced is dropped then. A command over the
  frame limit fails before it is sent, and a computer whose terminal is open in the same page
  is not taken over: the chat offers to type the command into that terminal instead. A terminal
  opened while a run holds the connection says so and starts after it.
- **For agents and other readers without JavaScript.** Everything after `#` stays on the device,
  so fetching a terminal link returns the page's shell alone. `index.html` carries a hidden
  paragraph in `#app`, replaced as the app starts, and a `noscript`, both pointing to
  `/llms.txt` (`public/llms.txt`), which gives the `curl` and `run` lines for a link. A model given
  only a link with no such pointer reached the computer by installing Playwright and typing into
  the xterm, in 9 minutes.
- **CSP.** xterm 6 writes one style attribute and three `<style>` elements, which `style-src
  'self'` refuses (rows rendered invisible in a fallback font). The `xterm-csp` transform in
  vite.config.ts turns the attribute write into a CSSOM write and the elements into
  `src/term/xterm-style.ts`, which adopts a constructed stylesheet; it counts the exact minified
  matches and fails the build when an upgrade moves them. The view chunk (xterm, 346 KB, 88 KB
  gzip) loads only on a terminal route.
- **Windows helper.** No native module ships: node-pty's prebuilt binaries cannot travel inside
  one `.mjs`, and Smart App Control blocks unsigned native modules. The agent writes the C# of
  `scripts/term-win.cs` (carried inside the download) to `%LOCALAPPDATA%\urletc\term` and has
  Windows PowerShell 5.1, present on every Windows 10 and 11, compile it with Add-Type (C# 5),
  then speaks frames with it over stdio, after a magic line that tells a compile error or a
  policy refusal apart from frames. Every shell and every command gets a helper of its own,
  which starts its child suspended inside a job object with KILL_ON_JOB_CLOSE, so ending it, or
  the helper dying, ends everything the child started. Pty mode runs the shell on a pseudo
  console (ConPTY, Windows 10 1809+). Pipe mode runs a command with no console window, input at
  end of file and output and error on separate frames; the child inherits its own three pipe
  ends and nothing else (PROC_THREAD_ATTRIBUTE_HANDLE_LIST), never the helper's pipes to the
  agent. When it exits, the helper waits up to 2 s for remaining output, then ends the job,
  which closes pipes a leftover process holds. The command runs as `powershell.exe -NoLogo
  -NoProfile -NonInteractive -Command <script>`, the script one argument quoted for
  CommandLineToArgvW, wrapped so output is UTF-8, progress is off and the exit code is the last
  native program's, or 1 when the last statement failed. PowerShell lays out all of a script's
  output for its first object, so objects of a later statement came out blank with exit 0
  (`Get-Process | select Name; Get-PSDrive C | select Free`): the wrapper parses the command and
  gives each plain pipeline of a command with several an `Out-Default` of its own. `-EncodedCommand` would need no quoting,
  but with standard error redirected Windows PowerShell 5.1 then writes errors and progress as
  CLIXML even under `-OutputFormat Text`. A command line holds at most 32,767 characters, so a
  longer command is refused before anything starts. On the Node way the only binaries that
  run are node.exe and powershell.exe, both signed by their publishers, and a file fetched with
  `curl.exe` carries no mark of the web, so nothing reaches SmartScreen; the exe compiles the
  same helper the same way. Starting a helper is Windows PowerShell's start and the compile, 1.7 s
  and 1.8 s on a Celeron N4120, so while devices are in the room one helper waits compiled
  (`warmHelper`): a device connecting starts it, the next shell or command takes it and starts
  the next 4 s later, and one unused for 10 minutes ends, as does the spare when the room is left
  or the agent stops. It is the helper the request would start, started earlier; nothing compiled
  is kept on disk. A policy that puts PowerShell in Constrained Language Mode
  (AppLocker, App Control) refuses Add-Type, and the agent then says so. The shell gets an
  allow-listed environment (system paths and profile folders, not PSModulePath, which
  PowerShell 7 sets in a form that breaks Windows PowerShell). whoami, reg and schtasks run
  from System32 by full path, since in a Git Bash window PATH finds Git's coreutils whoami
  first, which ignores `/groups` and would let an administrator pass as a standard user. The
  persistence report covers the Run and RunOnce keys, Command Processor AutoRun,
  HKCU\Environment, the Startup folder, PowerShell profiles, scheduled task names and ~/.ssh,
  with the Run value `urletc` (any case, type or data) under a label of its own, left out of an
  interval's report only when the tray's Start with Windows changed it in that interval and it
  still holds what that change left, so a device that writes it, even with the agent's own
  command, is reported. reg.exe and schtasks output is read as latin1, one character per byte,
  since they write a legacy code page and UTF-8 would merge every non-ASCII byte into U+FFFD; a
  character outside that code page prints as `?`, so a change between two such characters is
  not seen. The task names come from the Task Scheduler's COM interface through Windows
  PowerShell: the same 287 as from `schtasks /query`, in 4 to 11 s against 13 to 20 s on that
  Celeron with its processor full; schtasks is the fallback where a policy refuses it. What could be
  read before a session and not after it is reported as that, since a device can bring it about. The
  snapshot takes about 6 s there, so the
  agent on Windows takes one as a device connects and keeps the one that closes a report, and a
  shell or command starting within 60 s of either uses it as its baseline. One that starts while
  the closing snapshot is read joins the session before it, with one report for both. The request still waits
  for the baseline to be complete before anything starts, so a baseline taken earlier can only add
  a change made in between to the report. Measured there, `run -- hostname` from Linux went from
  16 to 17 s per run to 4.6 s with both ready and 8 to 9 s for runs 3 s apart, and a terminal
  opened from Tools > Shells 12 s after the list showed its prompt in 3.4 s instead of 15.3 s. The pseudo console asks its terminal for win32-input-mode (CSI ? 9001 h) when it
  starts; `connect` removes that request, wherever it appears, from what it writes to its own
  console, whose input would otherwise turn into one escape sequence per key event, Ctrl+]
  included, so it could no longer leave.
- **Windows tray.** `scripts/term-tray.cs` runs in a Windows PowerShell of its own, started with
  `-STA` and the only one that references System.Windows.Forms and System.Drawing, so the helper
  never loads WinForms. It speaks TAB-separated UTF-8 lines on stdio: the agent sends `state`
  (code, name, access, link, autostart, devices, ask, password, idle, ask forced by a short code, and on
  after those screen control and the administrator terminal),
  `notify` (opened, changed, idle, wrongpw or an error), `join` (show the Join window), `rename`,
  `show` (a balloon with the state), `details` (agent id, relays open of all, the route
  interface's IPv4, whether STUN gave a public address, whether local addresses are shared,
  connections tried, connected and failed with the last failure's time, devices waiting; its
  first field opens the window), `ask <device> <account> <kind>` (terminal, control, sound or ai)
  and `unask <device>`; the tray sends
  `ready`, `access 0|1`, `room <code>`, `autostart 0|1`, `ai`, `quit`, `ask 0|1`, `password
  on|off|new`, `idle <minutes>`, `name <name>`, `allow <code> 0|1 <kind>`, `not-by-hand <what>` and
  `details`, every 2 s while
  the Details window is open. Details lists the state and those counts with a hint when no relay
  answers, access is off, or devices found the computer and none connected; a start with nothing
  to change on a running agent (a second launch of the exe) opens it, and one that changes
  something shows the balloon. The tooltip reads
  `urletc · <name> · room <CODE> · N connected` (or `no room`, or `terminal access off`). The
  menu holds a disabled header `Room <CODE> · <name>` (or `No room`), `Details…`, `Open room in browser`,
  `Terminal access`
  (checked), `Open the terminal as administrator` (Windows), `Screen control` (Windows, checked),
  `Ask before each connection` (checked by default, marked `(short room code)` where a short code
  turns it on, and unchecked only after a Yes), a `Password` submenu with `Require a password`,
  `Show password…` and `New password…` behind a confirmation, a `Turn off when idle` submenu
  with `After 15 minutes`, `After 1 hour`, `After 4 hours` and `Never`, `Rename…`, `Copy link`,
  `Change room…`, `Start with Windows` (checked) and `Quit`. The Join window ("Join a room",
  "Paste the room's link or type its code.", a TextBox, Join and Cancel, with the inline error
  "That is not a room link or code.") and the Rename window ("Name this computer", "Devices in
  the room see it by this name.", Rename) appear only on request; `Show password…` opens a small
  window with the password in a
  read-only large monospace TextBox, Copy and Close. The approval dialog is described under Ask
  before each use; its answer is `allow <code> 0|1 <kind>`, closing it is a no, and `unask` closes a withdrawn
  or timed-out question. Balloons give `Device <CODE> opened a terminal on this computer.` once
  per device per 10 minutes, `Changed while <devices> was connected: <items>`, `Terminal access
  turned off after <n> unused.`, `Several wrong passwords for this computer.`, and errors. Every
  tray string, the Join, Rename and approval windows, the balloons and the root Yes/No question
  are localized en/pt/es by `CultureInfo.CurrentUICulture.TwoLetterISOLanguageName` (pt covers
  pt-BR), with English fallback, the changed points included (registry paths and file names stay
  as they are); the detail of an error balloon is the agent's English text, and CLI output stays
  English. The tray's process starts hidden and
  Windows applies that to the first window it shows, so the windows call ShowWindow again while
  hidden, and message boxes are drawn by the system on the active desktop (DefaultDesktopOnly).
  The process sets the AppUserModelID `urletc.terminal` before any window, so the taskbar groups
  its windows under their own icon instead of powershell.exe's.
  The icon is redrawn with the state: an amber badge with `!` while a device waits for an
  answer, a green one with the number of devices connected (`9+` past nine), and the picture
  greyed while terminal access and screen control are off.
  End of input closes the tray, and the agent exits when the tray does. Start with Windows writes
  or deletes the `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` value `urletc` with reg.exe
  by full path, as the quoted exe (or node.exe and the script) plus ` start --hidden`, and reads it
  back, so sign-in starts the agent with only its icon. Closing a window (X, Alt+F4, the system
  menu, UI Automation's WindowPattern.Close: all WM_SYSCOMMAND SC_CLOSE) hides it. A bare WM_CLOSE
  from another program (taskkill without /F, Task Manager's End task) ends the tray and with it
  the agent, also when it reaches only the icon's hidden window, which the tray subclasses through
  NotifyIcon's private `window` field so DefWindowProc cannot destroy it and lose the icon.
  Form.CloseReason is not used: it keeps UserClosing after a cancelled close.
- **Linux desktop.** `scripts/term-linux.mjs` is the tray's counterpart, with the same lines
  between icon and agent and the same menu, but it runs inside the agent and speaks to the
  desktop over the session bus with a D-Bus client in plain JavaScript (`scripts/term-dbus.mjs`),
  so the single file needs no native module. The icon is a StatusNotifierItem with a
  `com.canonical.dbusmenu` menu, which Ubuntu's GNOME, KDE, Xfce, Cinnamon and MATE show and the
  GNOME of Fedora and Debian does not: opening urletc again shows the menu as a window, there and
  everywhere. The item sits under `/org/ayatana/NotificationItem/`, the only place where Cinnamon
  opens the menu on a left click. It answers `Activate`, which MATE calls on every left click,
  with that window, and leaves the method out of what it says it has, since Ubuntu then waits for
  a second click before it opens the menu. Notices go to `org.freedesktop.Notifications`. A
  device waiting to be allowed is one that stays, with Deny and then Allow. Any program on the bus can
  send the signal such a button sends, so an answer counts only from the service that shows the
  notices and for the notice shown, and since do not disturb can swallow it the menu holds both
  answers for as long as the device waits. Where notices have no buttons, a window asks instead.
  Its windows are zenity's, or kdialog's on KDE, else those of whichever is there; with neither,
  a notice names the command that does the same. Every account can read a command line, so a room
  code, a link and the password reach them on standard input or in a 0600 file that goes with the
  window. Where a language the session names is not installed they run in C.UTF-8, since zenity
  opens nothing there for a text with an accent. Copy link uses wl-copy, xclip or xsel, and
  without them shows the link to copy by hand. A `start` on a desktop (a session bus and a
  display, not over ssh) also puts the program in the applications menu: a copy in
  `~/.local/share/urletc`, which outlives the download, its picture, and
  `~/.local/share/applications/urletc.desktop`. Start with the computer writes or deletes
  `~/.config/autostart/urletc.desktop`. The agent outlives the desktop session while it has a
  room: the icon goes with the bus, and the next start from a desktop brings it back, with a
  browser for the AI chat where there was none to use before, which is also how an agent started
  over ssh gets both. Any program of the account can press the menu over the bus; a press from a
  device's shell or command, as the bus names the caller's pid, does nothing (Ask before each
  use).
- **Limits.** Write access is everything the account can do, including after the session ends;
  the persistence report catches common footholds, not someone who hides them, and a password
  change does not undo them. A device's first contact with a code trusts whichever agent
  completes first; a link with the agent id does not. A browser that pinned a name keeps refusing
  a different agent under it; the link with the id still works and does not re-pin. A watcher
  list holds at most 32 peers. Devices in one room reach each other through Trystero's mesh and
  see each other's addresses while both are in it. A device whose process or network died holds
  its slot until ICE consent fails, 10 to 35 s. The program shows no screen of its own: control
  goes with a screen a browser shares. macOS is
  not supported: it needs BSD `script` without `/proc`.
- **Measured.** `run -- hostname` against an agent on the same Linux host over the real relays
  took 3.1 to 3.7 s from starting the client to its exit (Node 24; Node start-up, PBKDF2,
  rendezvous, WebRTC and the persistence baseline included); PBKDF2 alone is about 0.1 s. A device
  that died was noticed after about 11 s. `scripts/term-check.mjs` (211 checks, no network),
  `scripts/linux-check.mjs` (115 checks: the program on a session bus of its own, with stand-ins
  for the panel, the notices and the windows), `scripts/e2e-term.py`, `scripts/e2e-control.py` and
  `scripts/e2e-sound.py` run in `e2e.sh`; the CI's
  windows job runs `scripts/e2e-windows.py` on windows-latest against the served file and the
  exe, `scripts/e2e-win-control.mjs`, which drives a form there through the control helper,
  `scripts/e2e-win-admin.mjs`, which starts the administrator helper, and `scripts/e2e-win-sound.mjs`,
  which leaves programs that play a tone out of the captured sound.

### 5.9 The microphone

`src/shell/mic.ts` opens every microphone the page sends or records: the message box, Studio, the
device check. A profile says what is done to it, as in other voice programs, and changing it is
heard at once on the stream that is out, with nothing published again.

| Profile | Noise | Echo cancellation, automatic gain |
| --- | --- | --- |
| Voice isolation (computers start here) | RNNoise, on this device | the browser's |
| Standard (phones start here) | the browser's own | the browser's |
| Studio | none | off |
| Custom | any of the three | each on or off, with a volume |

- **Why a model.** Chromium's noise suppression takes out what is steady, a fan, and leaves what is
  not, a keyboard. Measured on one computer over speech in noise, 2026-12-27, what was left of the
  noise in the pauses: typing 32 dB lower, traffic 33, a vacuum cleaner 21, mouse clicks 12. A dog
  stays, and so does a person talking near the microphone: RNNoise tells voice from noise, not one
  voice from another. The `voiceIsolation` constraint would, where the system has it; Chromium
  passes it to the system on ChromeOS alone.
- **Which model.** RNNoise 0.2 in the build of `@jitsi/rnnoise-wasm`. The largest RNNoise took out
  more and took a voice without anything above 8 kHz for noise, up to 43 dB lower: that is what a
  Bluetooth headset sends. GTCRN works at 16 kHz, which takes the top off every voice.
- **How it runs.** `scripts/voice-model.mjs` cuts the WebAssembly out of the package's script at
  build time and `vite.config.ts` serves it as `assets/rnnoise-<hash>.wasm`, 1.4 MB, fetched when
  the pointer reaches the microphone's button or it is pressed. An `AudioContext` at 48 kHz, the
  only rate the model hears, runs it in a worklet (`src/workers/voice.worklet.ts`), 480 samples at a
  time, 20 ms behind. The browser's own reduction is off ahead of it, since a voice that went
  through one is damaged to the other; its echo cancellation is not, since it needs what the
  speakers play. 7.7% of one core on the computer above.
- **When it cannot.** With no model within 4 s, no worklet, or frames that take over half of the
  time they last, the browser's own reduction takes over on the same stream and the settings say why.
- **Phones** start with the browser's track as it is: their makers tune the system's processing to
  their microphones, and a page's sound engine is suspended by a call or a locked screen.
- **What is sent.** Opus in mono at 64 kbit/s, 128 for Studio, and 32 beside a picture on a link
  under 800 kbit/s (`voiceBits` in `src/p2p/uplink.ts`); Chromium's own choice is 32.
- **Muted it is let go.** After 3 s muted the device is closed, and the browser's sign that a page uses
  the microphone goes out; the track that is out stays, silent, so nobody's connection changes. Unmuting
  opens it again, and says so where the browser no longer gives it. Turning the rooms off ends the
  microphone and the camera, since nobody can get them.
- **No push to talk.** A page sees keys only while it is in front, which is not where a game is.
- `scripts/e2e-mic.py` plays speech over a fan and a keyboard into Chromium's fake microphone and
  measures what the other side plays.

### 5.10 Who is connected, private messages and calls

Being in a room and being connected are apart. A device is connected to everybody it meets until it
disconnects from somebody, or talks only with chosen people, which disconnects everybody else. Between
two that are not connected nothing passes, in either direction: no message, file, voice, picture,
tool, game or history. There is one message box and one feed, for whoever is connected
(`src/shell/console.ts`, `src/shell/direct/`).

- **The list.** Whoever is disconnected, by either side, moves to the group "Disconnected" of the people
  panel, where one press connects them again. Whoever left while disconnected stays there, and so does
  whoever has a private conversation here and is in no room with this device. It says who was
  disconnected "by them": that has no button to undo it, since the choice is theirs, but a message can
  wait for it. The public list connects nobody; there the same button ignores a person's invitations,
  which changes nothing of who is connected.
- **Only with some.** "Talk only with" on a row, or under a message that came in private, connects that
  person alone, and Connect on another row adds one more. A strip over the box names them and has the
  way back, "Connect everyone". What is said is then a private message, kept and delivered as below.
  With one person disconnected from an open room, the rest is the room's as before, so whoever was
  there can still pass it on, the room history (5.7) included. A persistent room's log is not written
  meanwhile, since whoever was disconnected reads it too, also after they left: until they are
  connected again. An answer of the AI chat that comes once only some are connected stays on the page.
- **Kept per tab** (`host.ts`), over a reload, and read before anything else is, so that what was for
  one is not everybody's for the moment the rest takes to load. Nothing but a press connects more
  people than there were: with only some connected, who joins is not, and once the last of those is
  disconnected, whoever was here before and is away is not either. A key and not a name is
  disconnected, so a new name does not get around it; a new browser profile does.
- **How.** The connection between the two pages stays, since a room is joined and not dialled.
  `linkTo` tells a session who is cut, `isCut` in `src/p2p/session.ts` is asked by everything that
  sends and everything that receives, and the other side learns it with `link`, sealed, so that its
  page stops too instead of saying "Sent". The first word after the handshake (`can`) has it
  already, and a queued message waits for that word, or 2 s for a page from before it: sent at the
  handshake, it would be dropped there and read as sent here. Only the end of a call still passes,
  or the other page would show it as going on. To a tool, whoever is not connected is not in the
  room. The mouse and keyboard of a shared screen go over a connection to the program and not to the
  page (5.8), which knows no one of the room, so disconnecting anybody takes them back. A sender's
  track becomes null, which sends no packet and comes back with nothing negotiated; a stream, or a
  sound of one, that started meanwhile is offered on reconnecting. A page from before this one goes
  on sending, and what it sends is dropped here. The stage view, which goes by the key of the person
  broadcasting it, gets nothing while only some are connected.
- **Against a slip.** Connecting anybody while the microphone, the camera or a screen is on takes a
  second press, which says what they would get. A held Enter disconnects one person, and the focus goes
  along with them. What the box holds was put there for somebody: sent for
  more people than that, it asks first, with the narrower answer in focus and Escape leaving it unsent.
  It asks too where the last word on the page was private, came less than 10 minutes ago and everybody
  is connected, since that is how an answer meant for one reaches the room. The narrower answer
  disconnects nobody.
  A message over 4,000 characters, which the other page would cut without a word, stays in the box.
- **Who.** A conversation belongs to an identity key, never to a name; another key under a name
  already here says so over the box and on the card of a call. People nearby can be written to and sent
  files, as they can in the room's box, but not called, heard or shown anything; the public list
  neither. A stage view takes none: what rings there rings on somebody's broadcast.
- **Wire.** Everything goes inside the sealed channel of each pair (5.3): `dm` and its receipt
  `dok`, `call` with one of the words in `src/core/call-ops.ts`, and `file` with `direct`. One to
  several people is sent to each. `to` names the others by key where they are in the same room, and
  `more` counts those who are not: a key of another room is nobody's business there. The feed of each
  shows who else got it, and an answer goes to all of them. A page announces that it has these
  messages with `can` after the handshake; for one that does not, the list says that it has to be
  reloaded, since a page from before would show a private file to its room. A message goes to every tab
  of theirs, and each of them tells of it once: the tab that keeps it first is seldom the one being
  looked at.
- **In the feed** private cards are marked `data-private` with a lock and the names, and nothing
  that replays, saves, copies, links or reads a room takes them along: not the history, the page
  links, the AI chat or the clipboard card. What was written before the page was opened is on one
  card for the one person connected, folded unless something in it was not read yet. What came is
  told apart by whom it came from and not by its id alone, which everybody who got the same message
  knows.
- **A stream for one.** `addMedia(stream, meta, only)` ties a stream to the one peer of a call, and
  `mayGet` in `src/p2p/session.ts` is asked by every function that hands a stream or a sound to a
  connection, also for whoever joins later. A peer id is the peer's own word, so messages and files
  ask for the key too.
- **A call's streams.** The name of a stream (`with`) goes ahead of it over the sealed channel, because
  the label Trystero sends beside one is paired with it only by the order of arrival. A stream that
  names no live call is never played, and none of a call reaches the stage, the studio, the captions, a
  recording or the AI chat.
- **The course of a call** (`call.ts`, with no page in it, both ends in `scripts/units-check.mjs`).
  The microphone opens before the ring, so a refused one rings nobody, and nothing is sent until the
  answer (`pick`) was confirmed (`on`): an answer that crosses a ring being taken back opens no
  call. Every tab of the person rings and one gets it. Both pressing Call at once makes one call,
  the lower id. No answer ends it after 45 s. Leaving the room or closing the page ends it for both.
  A connection that breaks ends nothing for 30 s, since the two pages find each other again by
  themselves: whatever was on its way is lost with it, so a ring and an answer are said every 1.5 s
  until they are answered, and a page that has a call while its connection is gone asks with `pick`
  whether the other still has it too. A yes brings the streams back, an `end` ends it. The time
  between is not counted. A ring also reaches a page of theirs that opens meanwhile.
  Another microphone goes into the stream that is out, so nothing is negotiated. One that was
  unplugged shows as off, and the next one opens only at the button: it may hear more of the place.
  It rings with half of Android's Oberon ringtone (`ring.mp3`, 28 KB, Apache-2.0, loaded at the
  first ring), whose energy is all below 2.5 kHz, where a bell's is above and reads as noise on small
  speakers. The caller hears the tone of a line.
- **Against a slip in a call.** Calling takes two presses, the person and Call. The card of a call
  takes no focus, Answer is off for its first 0.7 s, and it opens the microphone alone: the camera
  and the screen are only ever started by their own buttons, and a camera is covered at the other
  side as on the stage (6). Blocking and deleting take a second press. A message written to somebody
  who is away waits, with a button to take it back.
- **Against a nuisance.** After a decline, or more than 4 rings in a minute, the next 30 s of rings
  are declined without a sound and kept as missed, in every tab. Strangers share one such pause,
  from the end of the last ring of one of them, since an identity key costs nothing. A private file
  always waits for a yes unless this device wrote to that person, verified them or is paired with
  them. Blocked people get no answer of any kind, not even a no, and are listed in Settings.
- **The room during a call.** Its microphone goes silent and its camera dark, and both stay so
  afterwards until their owner turns them on. The sound of this computer in
  a shared screen has the other person in it, so it goes silent too, whatever is pressed, unless the
  Windows program confirmed that it leaves the browser out (5.8) or the browser that it leaves this
  page out (`restrictOwnAudio`). A call in another tab of the browser does the same, over a Web Lock
  (`lock.ts`), which falls with its tab.
- **Who watches this screen**, the room or the one in a call. An arrival says only from whom, and
  while this screen is shared not that either; the card of a call shows the name at a press, a call
  that is on names nobody, what arrives in the feed shows at a press, and the strip over the box says
  that the room may see it. So it is in every tab of the browser, over a Web Lock, since a shared
  monitor shows them all.
- **Storage.** The last 500 messages and names of files for each of 50 people, and of 20 strangers,
  who push out each other and nobody known, in the encrypted store (`threads.ts`), apart from the
  room history. Deleting is local and says that the other keeps theirs.
- **Where a call is.** In the message box, on a row of its own: who it is with, how long, their sound,
  the box's own buttons for the microphone, the camera and the screen, and Hang up at the far end. A
  second row says who gets what is written meanwhile and changes it, unless nobody else is there and
  the room keeps nothing. While the box is the call's, a screen shared from anywhere on the page goes
  to the call; once it was given back to everybody, to the room. The box is the room's again when the
  call ends, with no press, so what was written for the one in the call is asked about then, as is
  the next message within 10 minutes. The AI chat, which answers in the room, takes the box of a call
  and gives it back. Pictures show over the row, and small beside the room's stage. Only a ring is a card over
  the page.
- **Somebody who is away** (`letters.ts`, `src/p2p/letter-core.mjs`) gets what is written through the
  relays of the room log (5.6), encrypted, whatever room their page is in when it is next open. Two
  who are connected give each other a box, 32 random bytes over the sealed channel. HKDF makes of
  them a name on the relays and an AES-GCM key, so whoever was not given a box can neither write to
  it nor find it.
  - A box is given only to somebody this device wrote to, verified or paired, and not blocked. The
    first message between two still takes a room they are both in.
  - Every letter is signed with a key of its own, derived from the box and its id, so its author shows
    nowhere, and either side can have it deleted, which both do once it arrived or was taken back. A
    relay sees the address, the time, the size and the name of the box, which two letters in the same
    one share.
  - It says "Left for them" only once 3 of the 5 relays took it. The event is kept with the message
    before any relay has it, so that a second try adds no copy and one that two relays took can be
    taken back too. Receipts and deletions are kept until the relays took them, over a closed page and
    rooms turned off. The relays are asked to keep a letter for 30 days, and it is left again after 29
    while nobody confirmed it.
  - A message that is taken back, or deleted here with its card or the whole conversation, before it
    arrived is deleted on the relays too. What of theirs was deleted here is known by its id, so that
    neither a relay that kept it nor their page brings it back.
  - A letter carries a box for the answer. Another one is given after 30 days, a box is written to for
    60 days after it came and read for 120 after it was last given, which covers the way there and
    back. A letter that took longer than what was said since brings no older box. There is no forward
    secrecy within one: whoever copies the store of either side can read what waits in it, and a relay
    may keep what it was asked to delete.
  - The name of a box is public on the relays, so anybody can write junk under it. Where some is
    found, each box is read by itself, page by page, and junk hides at most what is in its own box.
  - A letter is a claim by whoever has the box and no proof of its author to anybody else, since both
    sides have the key. It goes under the key the box was given to.
  - Text only. A file waits on this page until the two meet, as does a text over the size of an event.
  - Nothing is left for or taken from somebody disconnected or blocked, and with rooms off no relay is
    asked anything. "Private messages" in Settings turns letters off: who is connected then learns that
    their box is read no more, and who is away learns it when the two meet. A block tells nobody.
- `scripts/e2e-direct.py` runs three people and a later joiner and measures who hears what.

---

## 6. Messenger: Chat, File, VoIP, Screen-share

- **Transport:** one E2EE WebRTC mesh. PeerJS 1.5.x is acceptable for 1:1 and small-group
  connection lifecycle, but raw `RTCDataChannel` is mandatory for file transfer, because
  PeerJS reassembles in RAM and large files OOM. `simple-peer` is rejected as unmaintained.
- **Chat and control:** one ratcheted `msg` Trystero action. File transfer: 64 KiB chunks on
  a separate `fdata` action, each sealed with AES-GCM under a per-file random key (delivered
  over the ratchet in the `file` envelope), with a fresh IV and `fileId:index` as AAD, and
  Trystero's own backpressure. A receive silent for 20 s asks the sender for its missing
  indices with `fneed`, at most 3 rounds of 256, then is abandoned out loud. Chunks are
  reassembled in memory into a `Blob`, bounded at 2 GiB per file and 2 GiB across all
  receives in flight (`MAX_INCOMING_BYTES` in `src/p2p/session.ts`); streaming to OPFS and a
  whole-file SHA-256 are not built, so integrity is the per-chunk AEAD. Chat typed while no
  peer is reachable waits in an in-memory outbox (`src/shell/console.ts`) and is sent when
  one connects; a reload drops it. There is no store-and-forward guarantee, since there is
  no server to hold them. Over nearby a file is offered (`fgo`) and sent only once someone there
  presses Accept, since that tier is whoever shares the public IP; a verified device is accepted
  at once. An offer lasts 10 minutes, a peer may have 20 waiting (as many as one pick attaches), a
  no is told to the sender (`fno`), and a device also met in a room gets the file through the
  room, unasked. The offer carries `ask`; the release before it sent at once and took files
  unasked, so its first `fneed` counts as a yes, and a file it offered is asked for piece by piece. Names of peers and files lose control and
  text-direction characters (`src/p2p/name-core.mjs`), so `photo\u202Egpj.exe` reads as it is.
- **A feed that only grows:** a tab left open for days was measured at 23 ms/s of main
  thread with 1,000 items and 40 ms/s with 2,000, mostly style, layout and hit testing. Past
  300 chat messages and plain status lines the oldest leave the page, and one line at the top
  counts them. Messages stay in the stored transcript, so a reload shows them.
  Tool cards, files, lines with buttons and room-log cards are never removed and do not count: a
  room history longer than the cap would leave no line of its own to a new message. Join and leave
  lines keep the last two per identity key, and a history prompt is dropped when the peer
  that asked leaves: a phone rejoining every few minutes added three or four items per visit,
  and eight stale prompts silenced every later request.
- **Who got it:** each sent message, picture or file carries a line naming the devices it reached
  by their roster names (`sendChatAll` and `sendFileAll` return the keys that took it), "only on
  this device" for an attached file not sent yet, and "not sent yet" for a queued message until
  the outbox delivers it. An own camera or screen tile carries a count of the devices it goes to,
  with their names on hover. Removing a device from the roster takes two presses within 3 s; the
  refresh button at the top of the people panel forgets removals, leaves every room, reconnects
  the rendezvous sockets and joins again.
- **Links:** an address in a message is a link (`src/shell/links.ts`), also one typed
  without `https://` where its ending makes it plain (`globo.com`, `www.usp.br`, `wa.me/...`). The
  address itself is what shows, so it has to lead where it reads. One stays text when it has a user
  name in it, or a host with anything but digits, dots, hyphens and the letters of western European
  languages, since signs that pass for a slash and look-alike letters are how one site reads as
  another (a browser copies a host in another alphabet as `xn--...`, which is a link); and nothing
  after a character that does not show becomes a link of its own. An urletc link that pairs devices
  or opens a persistent room or a terminal stays text too, or a stranger's message would do it at
  one press. What an AI answered follows the same rules, since a sender says by itself that a
  message is one.
  Pressing one opens nothing yet (`src/shell/open-link.ts`): a dialog shows the site in bold, the
  whole address, what `url-safety` finds against it and whether a blocklist has it, and only then
  opens a new tab. It covers a press by mistake, so Cancel has the focus, and the button that opens
  is off for the first 0.7 s and again when a warning arrives, against the second press of a double
  one. A site can be let through from there, per host, unless something speaks against the address or
  it is urletc itself; Settings lists those sites and takes them back. Links printed in a terminal
  ask the same way.
- **What a link leads to** shows under the message (`src/shell/previews.ts`, `link-previews` in
  Settings, on): the title of a YouTube video, the words of a post on X, a song on Spotify, the picture
  of a live Twitch channel, and pictures of GIPHY, Tenor, Imgur and Discord as pictures, three for a
  message. The reader's browser asks those sites itself, without cookies or a referrer, once the message
  is in view; other links show nothing. A page cannot read other sites (CORS), a server of ours would
  learn what people send each other, and loading a picture from any address would tell the sender's own
  server when and from where it was read. What the sites say is drawn as text. The links of somebody
  whose pictures are covered (below) wait for the same press, and nothing is asked with the rooms off.
- **Finding things:** an empty feed offers Share my screen, Join with a code and See the tools;
  on a phone (`pointer: coarse`) joining comes first and sharing is left to the message box's
  button. Above them stand this device's name and the room's code, changed by typing over them;
  Join with a code empties the second one to be typed in. Status lines nobody asked for (a device coming or going) do not scroll it away, and end with the time they came.
  The message box names who receives what is typed. "/" opens the tools list as it is typed and
  narrows with each letter, by name first and by what a tool is for (`keywords` in its manifest)
  when no name matches. Files are picked or dropped several at a time, and Send with an empty box
  sends the ones still waiting. Connect lists joining, inviting and pairing first, shows either
  link as a QR code drawn by `src/shell/qr.ts` (byte mode, level M, versions 1 to 10), and puts
  going offline last.
- **Support:** Settings ends with the source, sponsor and Buy Me a Coffee links. With browser and
  page both in English, one notice asks for a coffee, once per browser: when a screen share that
  somebody got for a minute or more ends, or after something else worked on three different days (a
  message or file delivered, an AI answer). It waits for a call or another share to end, gives way
  to one begun under it within seconds, and waits for the tab to be looked at, since a share is
  often stopped from the browser's own bar (`src/shell/coffee.ts`).
- **VoIP and screen-share:** `getUserMedia` and `getDisplayMedia` (HTTPS is satisfied;
  `getDisplayMedia` is missing in every Android browser and in iOS Safari before 27, where no
  screen button is built). Lazy-acquire tracks
  and call `track.stop()` on call end.
- **Studio (VDO.ninja-style, no backend):** a control-panel tool over the same media mesh.
  The console remains the single owner of streams (`src/shell/studio.ts` is the seam; the tool
  issues commands and never touches tracks). Publishing selects devices and resolution and
  tags each stream with `{kind,label}` via Trystero per-stream metadata, so recipients render
  a labelled multi-source stage (grid, spotlight, solo, with per-source spotlight, mute, hide,
  fullscreen and record). A screen share, incoming or local, pins itself while nothing
  else is pinned, since the stage is otherwise capped at the feed column. On a window at least
  1000px wide and wider than 5:4 it also expands the stage, with the feed and a one-line message
  box as a chat column beside it; that expansion is released when the share ends, unless the
  expand control has been pressed in between, which hands the state to the person. A narrower
  window waits for Expand, which shows the stage alone: there the messages would be hidden for a
  picture hardly larger than in the feed. Hide chat gives the stage the column too
  (`stage-chat-off`, per device), and the button then counts the messages and files that arrive. The message box offers either starting the microphone or
  camera or muting the one that is live, and Stop only while something is shared. The live
  microphone's icon fills with its loudness (`shell/mic-level.ts`), measured here on the track
  being sent, and its audio context is closed while the microphone is muted. Several screens
  can be shared at once (a game table and a music tab). The stage head has Change screen, which puts
  another one in its place in the same stream (`swapTrack` in `session.ts`), so for viewers it is the
  same picture with something else in it, and Add screen. With several live Change screen asks which,
  and the top bar reads "Sharing 2 screens" and asks which to stop, each entry named by number, surface
  and sound. Each action is in one place: a private call, which is on no stage, has its Change screen in
  the top bar. The layouts and the source count show from two sources on. Each of your own screens
  carries a bar under the picture: the surface (tab, window, entire screen), stop, whether sound was
  captured and a switch that sends silence on that track ("Viewers hear it" / "Muted for viewers"), an
  Optimize for choice ("What a shared picture is asked to be" below) and what the viewer with the
  least gets now. Same-kind sources from one sender are numbered from 1 on every stage once there
  are two, and a remote screen that carries sound says so on its nameplate. Expanded Focus keeps the
  other sources in a rail beside the main one (under it on a portrait screen) instead of below
  the fold. The wheel over a picture, a pinch where it fills the window, or `+`, `-`, `0` and the
  arrows on a focused tile draw it up to 8 times larger on this device only (`src/shell/zoom.ts`);
  a drag moves it. A plain wheel is left alone where it would scroll the stage. Taking a source off
  the stage is the first button of a tile, and gone in full screen. A device's voice and what its
  screen plays have a mute and a volume each, in its row of the people list, and a screen's is also
  on its picture, in full screen too; a thumbnail has the mute alone. The volumes are kept on this
  device by the other's identity key (`volumes`), so a share started again is as loud as it was
  left. iOS lets no page set one, so there only the mute shows. Capture asks for `selfBrowserSurface: 'exclude'` and `surfaceSwitching:
  'include'`, and keeps focus in the app after picking a tab where `CaptureController`
  exists. None of this changes the wire: which screen is main for viewers is still the first
  one, chosen on each viewer's stage. A chromeless `#/stage/<code>` route renders only the stage for use
  as an OBS Browser source or a second screen. It is view-only: it authenticates like any peer
  but publishes nothing, and it joins only that code room, never personal or nearby. Local
  media still honours section 5.4: trusted tiers only, never nearby. Deferred and not built:
  virtual-camera output and directed one-way push/pull
  tokens, since all peers here authenticate and view-only is a role rather than a token.
- **The sound of a share.** Chromium treats shared sound as a microphone unless told not to: echo
  cancellation, noise suppression and automatic gain on, in mono, then Opus coded as speech at
  32 kbit/s, which it narrows further once a twentieth of the packets are lost, to fit a second
  copy. Measured 2026-12-26 in Chromium 159 with a tab playing 440 Hz and 9 kHz on the left, 900 Hz
  and 13 kHz on the right: the viewer got all four on both sides, 25 dB quieter than now. The
  capture now asks for none of that and two channels (`DISPLAY_MEDIA_OPTIONS`), and the track is
  marked `contentHint: 'music'`. The Opus parameters in a description say what its maker wants to
  receive, and the text of the description is the only way to set them, so the connection class in
  `session.ts` edits both: its own ask for stereo, without which the browser decodes to one
  channel, and the other side's are read per track, `stereo=1` without `useinbandfec` for the sound
  of a share and as before for a microphone. A share started while the other side's offer is on
  its way can go out in a section of that offer, which shows only once the offer is set; where one
  answer then settled everything, its sound stayed speech in mono for as long as it lasted, so this
  side now makes an offer of its own after that answer. The bitrate is 160 kbit/s, 256 at Maximum quality, 96
  through a relay and 64 on a link under 800 kbit/s (`soundBits`). A viewer on an earlier version
  gets the better sound in mono. Where `restrictOwnAudio` does nothing (Windows 10), sharing the
  whole system's sound also carries the room's voices, which the echo canceller used to take out.
- **What a shared picture is asked to be** (`src/p2p/uplink.ts` decides, the loop in `session.ts`
  measures every 2 s and writes the sender's parameters). Left alone, Chromium stops at 2.5 Mb/s
  for anything above 960x540, keeps a screen's size and drops its frames; `'balanced'` means
  `'maintain-resolution'` for a screen there. A game at 2560x1440 reached viewers at 4 to 10
  frames a second that way on a 4-core computer, at the highest compression VP8 has; under these
  rules, on the same computer, at 20 to 26 and 5 to 7.5 Mb/s, in the 720 lines its processor
  codes in time.
  - *Auto* watches what is sent: 10 frames and 1.2 Mb/s for 4 s is a moving picture, until 30 s
    without. A pointer over a page makes frames too, but no bits. A sender held to less, by many
    viewers or a slow link, is judged by how much of that it fills. *Text and detail* never gives
    up size and asks for 15 frames. *Games and video* is what Auto finds. *Maximum quality* is 60
    frames, the whole picture and half as many bits again. The choice is kept for the next share
    (`share-mode`), except Text and detail.
  - The limit is 8 Mb/s for 1080p30, 13 for 1080p60 and 21 for 1440p60, 30 at most. Every viewer
    costs an encoder and an upload, so from the third on they share what two would take, above
    three the picture is 30 frames, and above five 720 lines. Through a relay it stays at
    2.5 Mb/s. Without the graphics card a moving picture is 1080 lines at 30 frames, unless
    Maximum quality asked for more.
  - The graphics card is used where `mediaCapabilities.encodingInfo` calls a negotiated codec
    power efficient: H.264 High, Main, Baseline, then AV1 and VP9. Chromium codes *Constrained*
    Baseline (`42e01f`) on the processor in Windows, so a codec is never picked by its MIME type
    alone. If the statistics then say the processor does it, the first codec comes back, by name:
    Chromium stays on the last one when the choice is only removed. H.265 is left out, having no
    software to fall back on.
  - When a picture is slow or made of blocks (its average quantizer) for 6 s it goes down a rung:
    60 frames to 30, then two thirds of each side. A rung comes back after 16 s of health, and
    only if the time a frame takes the processor, grown with its pixels, still fits; each return
    that did not hold makes the next wait longer. For the first 10 s a connection's own estimate is still
    climbing, and an encoder told to keep its frames would answer it with a 480x270 picture that
    takes half a minute to grow back, so it is told to keep its size until then.
  - Capture asks for 60 frames up front: `applyConstraints` cannot raise it on a share with sound.
    A game in exclusive fullscreen may hand Windows no picture at all; borderless works.
  - A viewer keeps its own direction of a picture's section open, with a 2x2 picture in it that never
    changes and sends nothing (`keepOpen` in `session.ts`). Otherwise the section is idle once the share
    ends, and a browser that sends no picture itself answers about once a second in the next share on that
    connection instead of 11 to 20 times. Chromium's sender then lowers its estimate from 5 Mb/s to
    30 kbit/s within half a minute and does not raise it again, which is a picture 320 wide until one side
    loads its page anew. Measured 2026-12-31 with Chromium 159 and Firefox as sender and viewer in turn.
    Closing the idle section (`transceiver.stop()`) helps too, but a pair with Firefox then broke when
    both started at once; sending the next share in the same section left Chromium with a track that
    stays muted after an offer taken back. The viewer's page has to be on this version, the sender's not.
- **Covered video:** a room link shown on a stream lets anyone watching join and share onto the
  stage being broadcast, so video from a device that is neither one of your paired devices
  nor verified by safety number arrives blurred and muted, with its name and a Show button
  (`cover-video`, on by default in Settings). Showing it shows every source from that device
  for the rest of the page, keyed by identity key. A covered screen takes the stage only once
  shown, and Studio will not record it. A `#/join/<code>` link carrying `private` (`?private`,
  beside `p=1` when both are set) opens that room uncovered on the device that opened it: the
  flag names one room, applies to its code tier only, lives in the address bar written from
  this device's state (so a reload keeps it and the room link copied there passes it on), and
  is never stored. It is applied rather than asked, unlike `p=1`, because it only decides how
  video already sent to this device is drawn; whoever streams opens their own room without it.
- **Covered pictures:** the first picture of a device that is neither paired nor verified arrives as
  a line with its name and a Show button, in the room and in private messages (5.10), and is not
  decoded before that (`cover-pictures`, on by default in Settings). One press settles it for that
  device for good, in both (`let-from`, the last 300 identity keys, kept on this device). A file
  accepted by hand shows at once.
- **The room code off the page** (`src/shell/codes.ts`), for somebody whose screen others see. The eye
  beside it (`codes-hidden`) puts dots in its place wherever text on the page has it, tools, messages
  and tooltips included, as the text is written, so no place has to ask; fields that hold a code or a
  link with one show dots and keep their value. A link of a message to a room gets the address of the
  site instead, which a browser shows while the mouse is on it, and what copies or opens asks `textOf`
  and `hrefOf` for what stood there. The address bar holds no `#/join/` and no `#/r/` meanwhile, and
  the tab's room is in `sessionStorage` for a reload. The other tabs follow over a `BroadcastChannel`,
  the page of a terminal among them. A QR code shows on its button alone, and a `#/stage/` link keeps
  the code in the address.
- **The width of the column** of messages is one of three steps in Settings (`src/shell/width.ts`),
  which sets `--maxw` for all that lines up with it and is kept in `feed-width`. At the first a card
  marked `.spread` takes the width of the page. It is not dragged, since an edge moved by accident has
  no way back to the exact width it had.
- **The room code** is changed where it stands: in the top bar with the pencil beside it, on the start
  screen and in Connect. Enter moves to the new room, and so does a press elsewhere in the page or Tab, as
  with the name; Escape keeps the old one. That is not read from `change` or `blur`, which also come when
  the window is left to read the rest of a code, when the field goes off the page and when something else
  takes the focus: half a code would be joined. The line that names the new room has a button back to the
  one before. What is pressed to leave the field (copy the link, Send) waits for the room to be the new one.
- **The panel of devices and people** can be unpinned too (`side-floats`): it then lies over the page
  while the mouse is on it or on its button, or after a press on that button until one elsewhere. The right
  side of the page does what the button does, from the scrollbar 88 px into the empty margin and 24 px over
  anything else shown there but a control: once the mouse rests for 100 ms or has been there for 350, with no
  button held, so that one on its way to the scrollbar brings nothing. The page's own mouse events are
  followed for that (`besideEdge` in `console.ts`), since an element lying there would take the wheel and the
  presses. The line in the middle says where it is, keeps the panel when pressed, and takes the warning
  colour with news of somebody, as the dot on the button. The scrollbar brings nothing: a hand that goes
  there wants to drag it.
- **Who is connected** is named in the empty margin beside the message box while that panel is unpinned and
  put away (`.side-who`): six names at most, and how many are on the public list, whose names are anybody's
  words. It takes no press, leaves only the dots where names do not fit, is empty on a screen that others
  watch, and has its switch as an icon in the panel's head, shown while the panel is unpinned
  (`side-names`). A name takes the colour of a live link while that device's voice is heard, and so does
  the ring of its initial in the panel; the level is what its packets carry (RFC 6464, read with
  `RTCRtpReceiver.getSynchronizationSources`), so nothing is decoded or analysed for it, and a voice
  covered or muted here still shows that it talks. Beside the name, an icon for a screen or a camera of
  it on the stage.
- **Special days** (`src/shell/occasions.ts`) have a line in the chat with a button, which sends emojis over
  this page alone for a few seconds. Nothing of it goes to the room, since an animation that others can
  start is one they can start over and over on a screen that is being shared. The line is there from
  midnight of this device's own clock until it is taken off. A page driven by a test has none
  (`navigator.webdriver`): the suites count what is in the feed.
- **The title of the tab** is the sentence of `index.html` at a first visit, as a search engine reads it. After
  that `public/start.js` leaves the name alone, and `src/shell/attention.ts` puts the people connected in front
  of it, two by name, and in front of them the count of what came while another tab was open. It never has
  the room code, since a tab strip is seen by whoever watches a shared window.
- **The top bar** can be unpinned (`bar-folds`): it slides away and comes back while the mouse is at
  the top edge, on a tap there, while Tab has put the focus in it or a menu of it is open. It lies
  over the page, of which nothing moves. The panel has the whole height then: beside the page the bar ends
  at it (from 1240 px, under which the bar needs the width), and over the page it covers the end of the
  bar. Called from the bar it opens under it, and the bar stays until the panel is gone (`.held`), so that
  neither covers the other and nothing moves under the mouse. The press
  that finds it folded sets nothing in it off, since a button may have come under it meanwhile. The
  strip that stays turns to the warning colour when a connection is in trouble or rooms are off.
- **The scrollbar of the chat** goes from the top bar to the bottom of the window. Where there is a mouse
  the feed runs on under the captions and the message box, whose height (`--under`, measured in
  `console.ts`) it keeps free after its last line and in `scroll-padding-bottom`; what is in sight is its
  `clientHeight` less that padding. The box leaves the scrollbar uncovered.
- **E2EE and forward secrecy:** WebRTC DTLS is transport-only and a relay sees metadata, so
  the app adds app-layer AES-256-GCM keyed by ephemeral-X25519 ECDH into HKDF per connection.
  Because the app does talk to public-room strangers over untrusted relays, the
  "trusted-group, no FS needed" rationale does not hold. v1 ships per-session forward secrecy
  via a symmetric HKDF ratchet: the ECDH session key seeds a sending and a receiving chain,
  each message advances the chain (`k_{n+1}=HKDF(k_n)`), and old keys are zeroised. That gives
  forward secrecy across the session, so a key captured later cannot decrypt earlier messages,
  at trivial cost. Full Double-Ratchet, meaning post-compromise security and out-of-order DH
  steps, remains a Phase 4 upgrade (section 12), but the no-FS-at-all gap is closed now rather
  than deferred. Media-layer E2EE (Insertable Streams) is Chromium-only, so advertise only the
  DTLS baseline for media on Firefox and Safari and do not over-claim.
- **Group-size limits:** hard cap 6 video (CPU and bandwidth cliff) `[~]` and about 12
  data-only `[~]`. No SFU: no free SFU fits, and an SFU terminates DTLS, leaving plaintext
  unless SFrame is used. Warn past the cap. Neither cap nor warning is built: every
  authenticated peer is admitted and, in a tier that carries local media, offered every
  active local stream (5.2).
- **IP-leak hygiene:** mDNS hides LAN candidates on Chromium, less uniformly on Firefox and
  Safari. Relay only (Settings, `iceTransportPolicy:'relay'`) is the only complete public-IP
  mitigation: every connection goes through the relay, so no peer receives this device's
  addresses. It also keeps the nearby tier off: the nearby room is derived from the public
  IP alone (5.4), so a peer that knows this device's key from another room can find its IP
  by computing nearby rooms for candidate addresses and looking for the key. It is page-wide
  and applies from the next load, because Trystero builds one pool of offering connections
  per page from the config of the first room joined, and offers prepared earlier already
  carry host and server-reflexive candidates. With it on and no relay configured, no room is
  joined, the feed says why, and the requested code room is joined once a relay is saved.
  Off, which is the default, every peer receives this device's server-reflexive candidates.
- **Go offline (Rooms off):** for using the tools alone, in every tab of the device. It is a
  Tools entry that can be pinned to the top bar, a button at the head of the roster that the
  status chip opens (the chip reads "Offline" meanwhile), and the last checkbox in Connect. The
  button is an icon beside others, so it takes a second press while something is live or in a call
  (BroadcastChannel `wt-rooms`). No room is joined and no relay, STUN or presence server is
  contacted, at boot or after. Switched on a running page, it leaves every room, closes the
  rendezvous sockets with reconnection held and closes every peer connection, since Trystero
  keeps both open after the last room is left. A relay socket already waiting on Trystero's
  retry timer cannot be cancelled; when it fires, the socket is closed as it is constructed,
  so the most that leaves the device is an aborted connection attempt. `#/join` links and typed codes are refused
  with a message and joined when rooms come back on, and the stored code room is kept.

---

## 7. Workshop: Distributed Tool/Snippet Sharing

Integrity, author trust and sandboxing are all achievable client-side. "Catalog with
literally no server" is bounded to "no server *you* operate", with availability degrading to
online-peer overlap.

### Architecture
Custom gossip over the existing WebRTC mesh, on a labelled `workshop-gossip` DataChannel.
IPFS/Helia is rejected on bundle weight, libp2p GossipSub on bundle weight and browser
production readiness, GunDB on its relay dependency. Nostr relays may be used as an
opportunistic discovery aid only, never a source of truth, since free relays increasingly
gate writes and reject custom kinds. The source of truth is peer gossip plus a local IDB pin
of installed tools.

- **Content addressing:** `id = SHA-256(canonicalJSON(name+version+type+permissions+contentHash))`.
  A peer serving a manifest whose id is not the content hash is session-blacklisted.
- **Gossip mechanics:** exchange catalog digests on connect, request missing or newer
  entries, and keep a seen-set (ids from the last 60 s) with fanout 3-5 to prevent
  amplification. Version resolution is higher version, then higher `createdAt`, then
  lexicographically greater signature, which is deterministic. Re-verify signature and hash
  before relaying.
- **Bodies:** peer to peer over DataChannel, 16 KiB chunked.

### Body-size cap against real tools
A flat 512 KiB cap cannot hold useful JS and is irrelevant to multi-MB WASM tools, so the cap
is split by type:

- `type:"automation"` (declarative): hard cap 64 KiB. These are small rule trees by nature.
- `type:"script"` (JS source): cap 512 KiB of source, which is plenty for hand-written tools.
- WASM and large assets are not shipped in the manifest body. A script tool that needs a big
  WASM dependency declares it as a `permissions:{net:[...]}` fetch of a content-hashed, pinned
  asset that the host fetches, verifies against the manifest's declared digest, and injects.
  It is never gossiped as a 512 KiB blob. That keeps gossip light and makes large assets
  cacheable and CDN-able under the user's consent.
- **Availability and single point of loss:** there is no guaranteed persistence. A pinned tool
  survives only while some online peer holds it, and swarm re-seeding is best effort. What
  ships as mitigation: every installer pins locally, so you never lose an installed tool;
  export and import of a signed tool as a file gives out-of-band durability; and an optional
  opportunistic Nostr mirror. At team scale, durable-until-the-cache-is-cleared is the
  accepted bound. Section 13 states that durable hosting needs a relay or KV you accept as a
  dependency, because browsers have no DHT.

### Manifest schema
```json
{
  "id": "b3f1c2a0e7...",
  "name": "JSON Key Sorter",
  "version": "1.2.0",
  "type": "automation",
  "author": { "pubkey": "ed25519:9a4c7f...", "displayName": "alice" },
  "createdAt": 1750500000,
  "permissions": ["clipboard-read", "clipboard-write"],
  "contentHash": "sha256:7d8e2b...",
  "body": {
    "kind": "rules",
    "rules": [
      { "op": "json.parse", "from": "clipboard" },
      { "op": "json.sortKeys", "recursive": true },
      { "op": "json.stringify", "indent": 2, "to": "clipboard" }
    ]
  },
  "sig": "ed25519:base64sig-over( SHA-256(canonicalJSON(body)) || canonicalMeta )"
}
```
A `type:"script"` manifest is identical except that `"body"` is a JS source string and the
consent UI shows the full source plus its SHA-256.

### Trust and consent
- **Author signing:** verify the Ed25519 signature before any display, not only before a run.
  Updates must be signed by the same key, and downgrades are rejected unless the user
  overrides. A tool is matched across versions by name and type, since its id is a content
  hash that every version changes: a newer version from the same key replaces the installed
  one and inherits its stored data, and the same name under another key asks before it is
  installed beside the original.
- **Trust tiers and badges:** unsigned (red), self-signed and unverified (yellow),
  peer-vouched (green), where vouches count only from your manually trusted peers, the real
  Sybil defense from section 5.5. TOFU on first sight of an author key, with a loud
  full-screen warning on key change.
- **Install and consent UX:** two distinct gestures. Install stores the signed manifest, then
  Run asks for per-invocation consent showing the full source or rules, the SHA-256 and the
  declared capabilities. There is no remember-or-auto-approve path. Hash and signature are
  re-verified on every run.
- **Declarative `type:"automation"` is the primary format.** Most use cases (clipboard cleanup,
  JSON formatting, text utils) need no Turing-complete code and avoid the JS sandbox. The
  interpreter is itself an attack surface; see 7.1.

### 7.1 The declarative interpreter is an attack surface
Routing automations to a trusted interpreter on the main thread with a lower consent barrier
is only defensible if the interpreter is safe by construction. Threat analysis and controls:

- **ReDoS:** any `regex.replace` op is the classic main-thread DoS. Controls: run all
  user-supplied regex in `src/workers/re-engine.worker.ts` with a hard wall-clock timeout,
  terminating the worker on overrun; compile with a linear-time engine where feasible
  (RE2-WASM) rather than the native backtracking engine; and reject patterns exceeding a
  length or complexity budget at install time.
- **Resource exhaustion:** cap input size (reusing the 10 KB clipboard cap, with an explicit
  larger opt-in), cap rule-tree depth and node count, cap total ops per run, and stay
  single-pass. The AST has no loop or recursion node, only bounded `map` and `forEach` over
  already-materialised arrays.
- **No host escape:** the interpreter has a fixed op-code whitelist (`json.*`, `text.*`,
  `regex.*`, `format.*`). There is no `eval`, no function constructor, no property access into
  host objects and no dynamic op dispatch by string into JS. It reads and writes only the
  explicitly passed input and the declared clipboard or storage capability. The lower consent
  barrier is justified because the op-set is provably non-Turing-complete and
  side-effect-bounded, and the UI says exactly that instead of implying that declarative
  means safe.

---

## 8. Sandboxing & Safe Execution

Execution here is isolated and consent-gated. Nothing below makes it safe in an absolute
sense. Browser sandbox escapes are exploited in the wild: CVE-2025-2783 (Mojo, in-the-wild,
fixed 134.0.6998.177) and CVE-2025-4609 (ipcz handle leak, $250k bounty, fixed
136.0.7103.113) `[v]`. The iframe is one defence-in-depth layer; the postMessage capability
API in 8.2 is the boundary.

### 8.1 Layered model keyed to trust tier
One layer set is built, and it applies to every Workshop `type:"script"` and `type:"html"`
tool whatever its trust tier (`src/workshop/sandbox.ts`):

- A null-origin iframe, `sandbox="allow-scripts"` without `allow-same-origin`, loading the
  static guest `public/sandbox/script.html` or `public/sandbox/app.html`. The untrusted
  source arrives by postMessage after the guest's `ready` and is never interpolated into
  the markup.
- The guest runs in the frame's own JS realm with no interpreter in between: a script
  through `new Function` in strict mode, an app's HTML mounted with `DOMParser` and its
  `<script>` nodes re-created so they execute.
- CSP from a `/sandbox/` response header (`vercel.json`, `vite.config.ts`) plus a meta tag
  in each guest: `default-src 'none'`, `connect-src 'none'`,
  `script-src 'unsafe-inline' 'unsafe-eval'`, images, media and fonts from `data:`/`blob:`
  only.
- Before any untrusted code runs, the bootstrap poisons the WebRTC constructors and starts
  stripping child frames (section 13), since `connect-src` governs neither ICE nor a child
  realm.
- Lifetime: a script's frame is removed by a host `setTimeout` after 30 s; an app has no
  deadline and runs until the user closes it or the tool deactivates. Neither is preemptive
  or memory-bounded: where the browser keeps the null-origin frame in the host's renderer
  process, a guest that never yields stalls the host's event loop, that timer included.

The tiers below are the plan. Rows and layers marked not built do not exist.

| Trust tier | Layers |
|---|---|
| Untrusted (unknown peer, JS) | the built layer set above. Not built: a QuickJS-WASM interpreter inside the frame, with a `setInterruptHandler` deadline, `setMemoryLimit` and no time source |
| Community-vetted (manually trusted peer) | not built: null-origin iframe plus SES Compartment (intrinsics frozen) plus `connect-src 'none'`; runs under the built layer set today |
| Self-authored | not built: null-origin iframe plus Web Worker (no DOM); runs under the built layer set today |
| Declarative automation | safe-by-construction interpreter, ReDoS-guarded worker (7.1); no JS sandbox needed |

### 8.2 The postMessage capability API, fully enumerated
This is the most security-critical artifact in the codebase. The guest holds no host object
and no working network handle; whatever reaches the host goes through this message schema. The
host acts on a message only when `event.source` is the guest frame's window and
`event.origin === 'null'`, and treats it as a capability call only with a numeric `id` and
a string `method`. No schema library sits on this path (zod validates manifests, not
messages): arguments are coerced with `String()` and checked per method below. The host
never reflects host objects.

```ts
// src/workshop/sandbox.ts: the methods the host dispatches; anything else gets an error.
// (permission shapes live in src/workshop/manifest.ts)
// Guest to Host call: { k: 'cap'; id: number; method: string; args: unknown[] }
//   'clipboard.read'                  gated by 'clipboard-read'
//   'clipboard.write'  [text]         gated by 'clipboard-write'; no length cap
//   'storage.get'      [key]          gated by 'storage'; keys prefixed with the tool id
//   'storage.set'      [key, value]   gated by 'storage'; key <= 256 chars; 1 MiB Workshop quota
//   'net.fetch'        [url, init?]   gated by {net:[origin]}; host-mediated, see below
//   'room.send'        [data]         html apps, gated by 'p2p-room'; >= 15 ms apart, <= 16384 JSON chars
//   'room.peers'                      html apps, gated by 'p2p-room'
// Guest to Host, no reply: { k: 'ready' } (honoured once), { k: 'log'; msg } (cut to 2000
//   chars), and for scripts { k: 'done'; value } or { k: 'error'; error }, which end the run.
// Host to Guest: { k: 'exec'; source } once after 'ready';
//   { k: 'cap-result'; id; ok: true; value } | { k: 'cap-result'; id; ok: false; error };
//   { k: 'room'; from; data } for apps, relayed from authenticated room peers running the
//   same content hash over the best-effort `game` channel.
```

The manifest schema also accepts a `notifications` permission, which no method reads. There
are no `ui.*` methods: an app draws its own UI inside its frame (8.1).

Hard properties of the boundary:

- Nothing from the host realm is injected into the guest, but the guest realm keeps its own
  ordinary globals: `Date`, `performance.now`, `crypto`, `eval` and `Function`, timers, and
  `parent.postMessage`, through which it can send any message, not only those the `host`
  facade builds. Time is therefore not withheld: the timing side channels that motivated
  withholding it, which COOP/COEP coarsens without eliminating Spectre, are open to guest
  code. Withholding time and `eval` belongs to the QuickJS-WASM plan (8.1).
  `fetch`, XHR and WebSocket exist in the guest and fail on `connect-src 'none'`, the WebRTC
  constructors are poisoned and child frames are stripped, so the guest holds no working
  network handle.
- `net.fetch` is host-mediated (`hostFetch`): the host refuses an origin the manifest did
  not declare and the app's own origin, fetches with `credentials: 'omit'`,
  `redirect: 'error'` and no referrer, reads at most 2 MB of body, and runs at most 4 calls
  per guest at once, all aborted on teardown. Method, body and headers are the guest's. The
  origin must also be in the host's `connect-src`, or the host fetch fails.
- Every method is permission-gated by the manifest's declared `Permission[]`, mapped once
  per run, and every run follows the per-run consent dialog. The check is the first step of
  each method's handler.
- Limits as built are the ones in the block above. There is no per-method rate limit beyond
  the `room.send` interval and the `net.fetch` concurrency gate, and no size cap on a
  `clipboard.write` text or a `storage.set` value other than the storage quota.
- The method set is fixed per release. Adding a method is a reviewed security change.

### 8.3 Hard rules
Footguns do not become safety properties by being documented, so these are absolute.

- Never combine `allow-scripts` with `allow-same-origin`; the frame can strip its own sandbox.
- The iframe alone does not block network. `connect-src 'none'` comes from the `/sandbox/`
  response header (`vercel.json`, `vite.config.ts`) and is repeated in a `<meta>` CSP in
  each guest document. The guests are real URLs under `public/sandbox/`, not `blob:` or
  `srcdoc` documents, because those inherit the host policy, whose `script-src` and Trusted
  Types refuse the guest's inline bootstrap and its `eval`. `fetch` exists in the guest and
  fails on that directive; WebRTC is poisoned separately (section 13).
- Never inject any credential-bearing capability into guests.
- The `postMessage` handler checks `event.source` against the guest frame and
  `event.origin === 'null'`, and type-checks `id` and `method` (8.2).
- Never autorun. Two gestures and a new iframe per run. A script's frame is removed after
  30 s by a host timer, which is not preemption (8.1); an app has no deadline and is
  removed when closed or when the tool deactivates.
- ShadowRealm (TC39) is not shippable in mid-2026; design so it can slot in as a future tier.
- Surface a stale or embedded Chromium banner, since in-the-wild escapes hit unpatched and
  embedded builds per the CVEs above. Ship a Trusted Types polyfill for Firefox. Neither is
  built: there is no banner, and where the browser has no Trusted Types,
  `src/core/trusted-types.ts` installs nothing and the CSP directive is inert.

---

## 9. Security Model

### Threat model
| Adversary | Capability | Primary control |
|---|---|---|
| Signaling relay / TURN operator | sees SDP, peer IPs, traffic metadata; can MITM signaling | DTLS-bound `hs` signature against MITM (5.3) plus app-layer X25519+AES-GCM plus per-session HKDF ratchet for FS; custom-password SDP encryption (5.1) hides SDP for personal and code rooms only, not nearby or presence; opaque room ids; relay only in Settings hides peer IPs from each other (6) |
| Network MITM at first key exchange | substitute keys (no prior pin) | out-of-band safety-number comparison in a confirm dialog, offered and not forced (section 10); no QR and no key-change warning (Peer auth below) |
| Malicious Workshop author | ship signed-but-harmful code | null-origin iframe running the source with `new Function`, no network (`connect-src 'none'`, WebRTC poisoned, no child frames), the enumerated postMessage API (8.2) plus mandatory source review; no preemption and no memory bound, QuickJS-WASM not built (8.1); declarative interpreter safe by construction (7.1) |
| Sybil / gossip poisoner | flood or fake-vouch | challenge-response (signature) admission, trusted-peers-only vouching, re-verify before relay; PoW is an anti-flood speed-bump only, no part of the Sybil answer (5.5) |
| XSS into host origin | read IDB, use in-realm keys, exfiltrate | strict CSP (no eval, no inline) plus Trusted Types plus the DOMParser strip as the primary control; encrypted IDB is secondary (see the key-lifecycle caveat below) |
| Offline disk-image attacker | copy browser profile | passphrase-lock mode (PBKDF2>=600k into AES-GCM) for the vault. Device mode does not cover this: its wrap key record sits in the same profile as the ciphertext. The identity keypairs (`wt-keys`) are outside the vault in both modes, so a profile copy can sign handshakes as this device (Key lifecycle below) |
| Supply chain | tampered dep or model | exact-pinned deps plus lockfile, bundle rather than CDN, SRI where applicable; every Whisper file and OCR language file is checked against a byte length and SHA-256 kept in the repo before use, from the network or a cache (4.2, 4.3), and ONNX Runtime loads from this origin |

### Identity, key and E2EE design
- All crypto is native WebCrypto: Ed25519 (sign), X25519 (ECDH), AES-256-GCM, HKDF-SHA-256
  derivation plus ratchet, and PBKDF2 (>=600k, off-thread) for passphrase wrapping.
- Browser support is recent, so feature-detect and hard-fail rather than downgrade. Native
  WebCrypto Ed25519 and X25519 landed across engines only recently: Firefox 129 (Aug 2024),
  Safari 17, Chrome 137 (May 2025) `[v]`. Igalia and W3C note it will take into roughly 2027
  for these versions to saturate the install base `[v]`. On a browser without native Ed25519
  or X25519 the app hard-fails the crypto-dependent features with a clear "browser too old,
  update to use P2P and Workshop" message rather than silently shipping a JS crypto polyfill,
  since polyfilled curve crypto in-page is a weaker and larger attack surface. Single-user
  tools (clipboard, OCR, STT, TTS) still work without the curves.
- Keys are non-extractable, stored as `CryptoKey` records in IndexedDB. Non-extractable
  restricts the JS API, not the storage: Chromium and Firefox serialize the key bytes into
  the profile's IndexedDB files, and only WebKit wraps stored keys under a keychain-held
  master key, so elsewhere a copied profile opened in a browser can use them. Mobile
  WebView is weaker still, which is documented.
- Message and file E2EE: per-connection ephemeral X25519 into HKDF into AES-256-GCM, plus the
  per-session HKDF ratchet for forward secrecy (section 6). 64 KiB file chunks with a fresh
  nonce and index each. Double-Ratchet, for post-compromise security, is the Phase 4 upgrade
  (section 12).
- Peer auth: safety numbers compared by hand: an 80-bit fingerprint per key
  (`SHA-256("urletc/safety-number|" || pk)`), the two sorted and shown as 40 hex digits in
  10x4 groups. Verify opens a confirm dialog with the number, and a match adds the peer's
  public key to the `verified` set in the encrypted store (`src/shell/console.ts`). Trust is
  keyed by public key alone: no name or device is pinned to a key on first sight, so a new
  key is just another unverified row and raises no key-change warning, and there is no QR
  exchange. In code rooms a peer can therefore show a verified peer's display name, only
  without the verified mark; the presence roster leads with the key fingerprint instead
  (5.4). Per key, so a MITM needs a second preimage for each side; one digest over both keys
  fell to a ~2^40 collision search between two keys the MITM chooses.

### Key lifecycle for encrypted-at-rest IDB
Encrypting IDB does not defend against an in-page XSS attacker who can use the
non-extractable key in place. What each mode buys:

- MVP at-rest mode, no passphrase: the AES-GCM wrapping key is a non-extractable `CryptoKey`
  generated once and stored in IDB (`src/core/store.ts`). It protects against another origin
  and a casual IDB dump. It does not protect against an offline profile copy, since the key
  record sits in the same profile as the ciphertext and a browser opening the copy can use
  it (WebKit's keychain wrapping aside), nor against same-origin XSS, which can call the key.
  The primary XSS control is therefore CSP plus Trusted Types plus the DOMParser strip, and
  the threat-model table reflects that ordering. Encrypted IDB is not claimed to stop XSS.
- Phase 4 passphrase-lock mode: the wrapping key is derived on unlock via PBKDF2>=600k from a
  user passphrase and held only in memory, zeroised on lock, which reaches every open tab
  (there is no idle timeout yet). This is the mode that raises the bar against both offline
  attackers and a later XSS, since a locked vault holds no key in memory. It is opt-in
  because it trades convenience, meaning re-unlock, for that protection.
- Either mode covers the vault (`wt-data`) only. The device identity keypairs
  (`src/core/identity.ts`) sit unwrapped in `wt-keys` in both modes, so a profile copy, or
  an XSS while the vault is locked, can sign handshakes as this device, including to peers
  that verified its key.

### Controls by phase
Phase 0 and 1 (MVP):
- Native WebCrypto only; non-extractable keys in IDB; hard-fail on missing Ed25519/X25519,
  with no JS-crypto fallback.
- Strict CSP (`default-src 'none'`, no `unsafe-eval`, no `unsafe-inline`) plus
  `require-trusted-types-for 'script'`.
- COOP `same-origin` plus COEP via `vercel.json`; service worker re-injects on cached
  navigations; singlethread ffmpeg so STT survives COEP relaxation, not built since no
  ffmpeg ships (4.3; OCR needs no SharedArrayBuffer, 4.2).
- Encrypted-at-rest IDB facade, documented as not an XSS control; exact-pinned deps plus
  lockfile; bundle rather than CDN; `npm audit` in CI, not built
  (`.github/workflows/ci.yml` runs typecheck, lint, format check, build and e2e).

Phase 2 (P2P):
- Custom-password SDP encryption, effective for personal and code rooms only (5.1);
  app-layer AES-GCM plus per-session HKDF ratchet on every channel; opaque room ids;
  relay-only toggle in Settings, applied from the next load (6).
- Challenge-response (signature) admission; trusted-peers vouching; PoW anti-flood speed-bump
  if it is ever built (5.5).
- Safety-number verification offered rather than forced (section 10); the TOFU key pin and
  the key-change warning are not built (Peer auth above).

Phase 3 (Workshop):
- Null-origin iframe plus `connect-src 'none'`, WebRTC poisoning and child-frame stripping,
  with the guest run by `new Function` (QuickJS-WASM not built, 8.1); enumerated
  postMessage capability API with the per-method checks in 8.2.
- Declarative interpreter safe by construction: op-whitelist, no eval, ReDoS worker plus
  RE2-WASM, depth and op caps.
- Ed25519 author signing; verify before display; same-key updates; no auto-approve; two-gesture
  consent plus per-run re-verify plus a 30 s teardown for scripts (apps run until closed).

Phase 4 (Hardening):
- Stale-Chromium banner; Trusted Types polyfill for Firefox; passphrase-lock mode, the real
  at-rest and post-XSS control for the vault. Passphrase-lock is built; the banner and the
  polyfill are not.

---

## 9.1 Security invariants (do not regress these)

Partly enforced by ESLint, partly by review. The rationale for each is above; this is the
short list to check a change against.

- **No `innerHTML` or `outerHTML` from strings.** Build DOM with `el()` and `textContent`.
  Peer-controlled and clipboard-controlled strings are always `textContent`, and are
  length-capped at the session boundary rather than at each render site.
  (ESLint: `no-unsanitized`.)
- **No inline styles.** No `el(..., { style })`, no `.style.cssText` from a string. Use a
  class in `src/styles/tokens.css`, because CSP is `style-src 'self'`. Per-property CSSOM
  setters such as `node.style.left = ...` are fine. (ESLint: `no-restricted-syntax`.)
- **A Trusted Types default policy must exist.** CSP sets `require-trusted-types-for
  'script'`, which makes the Worker constructor a TrustedScriptURL sink. Without the policy
  in `src/core/trusted-types.ts`, every worker throws and OCR, speech to text, captions and
  the regex engine die silently while the UI still looks healthy. The policy implements
  only `createScriptURL`, and only for same-origin and `blob:` URLs, so `innerHTML` and
  `eval` stay blocked. The e2e suite asserts the policy and fails on any Trusted Types or
  CSP console error.
- **`DOMParser.parseFromString` is a TrustedHTML sink.** It sits in the same sink list as
  `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write` and
  `Range.createContextualFragment`. HTML stripping used it with a plain string on the
  assumption that avoiding `innerHTML` avoided the sink list, so `stripHtml()` threw
  "This document requires 'TrustedHTML' assignment" and the tool silently did nothing in
  production. It is now fed by a dedicated named policy (`html-strip`) created in
  `src/tools/html-strip.ts`. A named policy is reachable only through the policy object its
  own module holds, so the rest of the app gains no HTML sink; adding `createHTML` to the
  *default* policy would have reopened `innerHTML` for the whole bundle to fix one tool.
  Pass-through is acceptable there because the parsed document is inert (no browsing
  context, so scripts never run), is never attached to the live DOM, and only `textContent`
  is read out of it. Any new use of an HTML sink needs the same treatment: its own named
  policy plus a written argument for why the output cannot execute.
- **Files over nearby wait for Accept.** `askFiles` is set for that tier alone; written without
  it, whoever shares the public IP could fill the feed and the disk.
- **Never autorun shared or executable tools.** Install and run are separate explicit
  gestures, and verification (hash plus signature) gates both display and execution.
- **Sandbox boundary.** Guest code runs in a null-origin iframe loaded from
  `public/sandbox/`, with `allow-scripts` and never `allow-same-origin`, behind an
  enumerated postMessage capability API. Keep the guests at real URLs with their own CSP
  header: a `blob:` or `srcdoc` guest inherits the host policy, which refuses the inline
  bootstrap that poisons WebRTC and strips child frames. The iframe is defence in depth; the
  API is the boundary.
- **Local media routing is an allow-list.** `MEDIA_TIERS` names the tiers that may receive
  camera, microphone and screen. As a deny-list, every tier added later was silently opted in.
- **Never join a room because a peer asked you to.** Inbound peer text renders a Join
  button and waits for the click. Auto-joining on a code found in a received message let
  any peer pull your live media into a room they control.
- **The nearby and presence tiers are untrusted.** No clipboard auto-share and no local
  media, ever. The presence tier additionally carries no chat, files or gossip in either
  direction, enforced in the session layer and not only in the console.
- **Feed history is a tier capability, pulled and never pushed.** It is an allow-list of
  personal and code, never nearby and never presence, and a presenceOnly session is
  structurally incapable of carrying it. Sending into a code room is opt in and off by
  default, because a code reaches whoever it was forwarded to. Records are
  only ever accepted from a peer this device asked, so nobody can seed another device's feed, one
  that names no author key is refused, and a
  record replayed to you is never re-served, so one holder's opt-out cannot be laundered
  through the next peer along. The same holds for the room log (5.6): its records reach a
  device only because that device fetched them itself, which is still a pull.
- **Room log records are accepted only with a valid AES-GCM tag and a valid room write
  signature.** Anything else under the tag is dropped before it reaches a renderer, and every
  field shown is length-checked and set as text.
- **A room code carries a shell.** A join code alone lets any device in the room ask to use a
  computer's terminal as the account running urletc. Approval of each device key once per agent
  run, a generated password and turning access off when idle are options, off by default, so
  until one is on the code alone opens the shell; a device accepts only the agent key its link names or the one it
  pinned first under that name, and terminal links are key links: never shortened, replayed,
  copied out or saved to a room log (5.8).
- **A session joined by code never touches the room log.** The log module loads only for
  `#/r/` and `#/v/` links, so a `#/join/<code>` session has no code that could open a
  socket to a log relay, and a code is never a log secret (5.6).
- **Crypto.** Native WebCrypto only, never a JS-crypto polyfill, keys non-extractable.
  Encrypted-at-rest is not an XSS control; CSP and Trusted Types are.
- **Dependencies** are exact-pinned with a committed lockfile. Self-host assets where that
  keeps `script-src 'self'`, and add a `connect-src` origin only for a genuinely consented
  download, with a note saying why.

## 10. Free Deployment on Vercel

Static deploy with generous free bandwidth, since P2P data flows browser to browser rather
than through Vercel.

- **Deploys and open tabs.** A deploy replaces every hashed chunk, and Vercel serves only the
  current build's files. A tab opened before the deploy keeps its bundle until it is idle
  (`src/main.ts`), and the service worker keeps the previous build's cache, so a tool the tab
  already opened still loads. A tool it never opened asks for a chunk that is gone: the SPA
  rewrite leaves `/assets/` out, so that is a 404 rather than `index.html` under a `.js` URL.
  The card then reloads into the tool when nothing would be lost (no call, share, transfer,
  armed close guard, other open tool or unsent message), at most once a minute per tool, keeping
  the page's address; otherwise it says why and offers that reload
  (`src/shell/stale-tool.ts`).

- **Page views.** The production site counts page views in Vercel Web Analytics, for the
  people who run it (`src/core/metrics.ts`). It does nothing until analytics is enabled for
  the project in Vercel's dashboard, and nothing on previews, forks or local builds. A view is
  counted under a fixed class rebuilt by `countedPath` (`src/core/metrics-core.mjs`): `/`,
  `/room`, `/read`, `/live` or `/pair` for the kind of link the page opened at, `/t/<id>`
  when a built-in tool opens, and `/t/screen` when a screen is shared. Automatic tracking is off and every view passes `beforeSend`,
  since Vercel's script otherwise reports `location.href`, fragment included, and room keys
  live in the fragment. The script and its endpoints are under `/_vercel/insights/`,
  same-origin, so `script-src` and `connect-src` need no new origin and the Trusted Types
  policy accepts the script URL. Vercel tells visitors apart by a hash of the request that it
  drops after 24 hours; there is no cookie. A tab looked at again after 30 minutes hidden is
  counted once more, since one left open for days has a single load. These views are sent only where
  the reports below are, and the lists that ad blockers use name `/_vercel/insights/script.js`, so
  they miss many people. The script itself sends nothing from an automated browser
  (`navigator.webdriver` or a headless user agent), so test runs are not counted; checked
  against Vercel's production script served locally, it posted only
  `{"o":"https://urletc.vercel.app/room"}` and `{"o":"https://urletc.vercel.app/t/markets"}`
  for a room link and a tool, with no `Referer`. The Hobby plan includes 50,000 events a month
  across the account's projects; past that, collection pauses and the site keeps running.
  `scripts/metrics-report.mjs` reads the counts through Vercel's Web Analytics query API
  (totals, then pages, days, referrers, countries and devices) with an access token from
  `VERCEL_TOKEN`, which goes only in the `Authorization` header to `api.vercel.com`.
  `scripts/metrics-check.mjs` runs in `e2e.sh`.

- **Opened pages.** Every opened page of the production site, and a tab looked at again after 30
  minutes, sends one small report of its own over the way described below (`noteView`), also where
  the browser sends Global Privacy Control or Do Not Track. One that loads in the background counts
  once it is looked at, since hidden tabs load themselves again after a deploy. It holds the class
  of page as above, the hour, whether it is the first of this browser that day, and a random number
  of its own, against counting it twice. Nothing in it ties two of them together or tells the
  browser, the system or the language. For the first of the day, by the clock of the browser, the
  page keeps the date in `localStorage` (`wt-report-opened`). `node scripts/reports.mjs` prints them
  by day of the computer it runs on: how often, and from how many browsers.

- **Usage and quality reports.** What page views cannot say: why a shared picture was poor, which
  errors people meet, whether connections come up. The production site's pages send one a minute
  into a picture sent or watched, every 5 minutes of it and at its end, every 15 minutes of other
  use, and 10 s after a new kind of error (`src/core/report.ts`), at most 20 an hour for a tab and
  100 a day for a browser. An automated browser sends none.
  - *What one may hold* is the list in `clean` (`src/core/report-core.mjs`), which builds a report
    anew from known fields before it is sealed and again after it is opened: version, browser, system,
    language, number of processors, installed or in a tab, counts of tools and features by fixed
    names, connections made and lost by kind of room, and for each picture its size at the source (a
    monitor's resolution, for a whole screen) and as sent, whether it is a screen, a window or a tab,
    the mode chosen for it, rate, codec, encoder, what limited it, loss, freezes and the wait and gaps
    of its sound. An error is its class, one of a few known kinds and the line
    and column in this build's files; its message is never read into a report, since a parser's
    quotes what it parsed. Messages, names, files, links, room codes and addresses have no field.
  - *Two ids.* A browser has a random one for each UTC day, so people can be counted and no
    number goes on from one day to the next. A shared stream is named by 8 digits of a hash of its
    random id and the date, the same at both ends, so what was sent and what was seen can be put side
    by side, and a share that runs past midnight does not join two days.
  - *The way.* A report is sealed in the page to an X25519 key (HKDF, AES-256-GCM, padded to 256
    bytes) whose private half is on no server, and posted to `api/report.mjs` on the same origin.
    That signs it with a key made for it alone and passes it to three of the room log's relays,
    chosen because they honour an expiry (30 days) and take events from new keys. The relays see its
    size and time and the function's address; Vercel sees the sender's address, as with every page,
    and a sealed text. The function logs its outcome and nothing else, refuses other sites' pages
    and what has not the length and letters of a sealed report, and takes 30 a minute from one
    address. It cannot tell what is in one, and anybody can send an invented one, so they are read as
    hints.
  - *The switch* is in Settings, with the last report as it was before sealing: reports and opened
    pages, opened pages alone, or nothing. Unset it is the first, or the second where the browser
    sends Global Privacy Control or Do Not Track. Leaving the first deletes what was waiting. With
    rooms off reports wait, in every tab, and page views after the load are not counted. Deleting
    everything on the device takes what was waiting along and keeps a choice of less, since unset
    would mean all.
  - *What a page had not sent when it went* is in `localStorage`, and the next page sends it, as
    `left` when the page said goodbye and `died` when it did not. Each tab holds a Web Lock named
    after its entry, so one that is still open is left alone.
  - *Reading.* `node scripts/reports.mjs` opens them with the key in `~/.config/urletc/reports.key`,
    puts both ends of each share together and names for each viewer what held it back: the sharer's
    processor, the connection, or the viewer's side. Browsers count a freeze wherever frames come
    further apart than before, which a page that stops scrolling does too, so one is held against the
    viewer's side only while the sharer's lowest rate stayed at 10 frames a second. `--live` has the last 20 minutes. `scripts/reports-check.mjs` and `e2e-reports.py` run in
    `e2e.sh`.

Response headers and the SPA rewrite live in `vercel.json` at the repo root: COOP
`same-origin`, COEP `credentialless`, `X-Content-Type-Options`, `X-Frame-Options`,
`Referrer-Policy`, and the CSP. Read that file for the current directive values. An inline
copy in this document drifts out of date, which is what happened to the previous one.

- `wasm-unsafe-eval` in `script-src` is required for the Whisper, Tesseract and Kokoro
  WASM. No nonces: a static site takes Vite-generated hashes, and a clean build has zero
  inline scripts.
- `connect-src` is a curated allow-list, and it is not the WebRTC boundary. It lists the
  Nostr relay WebSockets plus the origins of the consented downloads (such as the tessdata
  and model hosts). STUN and TURN are deliberately absent because ICE traffic
  is out of CSP scope (section 2); listing them would be cargo-cult. The conflict with
  user-supplied relays resolves this way: a static `connect-src` cannot admit arbitrary user
  `wss://` origins, so the shipped app uses the curated list only, and bring-your-own-relay is
  available either through WebRTC-strategy relays that `connect-src` does not bind, or in a
  documented self-host fork where the operator edits this header. The hosted build does not
  advertise arbitrary user relays. A BitTorrent tracker fallback, not built, would need its
  tracker origins in this list too, kept curated and small.
- The room log relays (`LOG_RELAYS`, section 5.6) are listed beside the signaling relays:
  `wss://relay.primal.net`, `wss://relay.nostr.net`, `wss://nostr.bitcoiner.social` and
  `wss://offchain.pub`, with purplerelay.com serving both. They receive only sealed records
  under a room tag. The e2e static check fails if any entry of `LOG_RELAYS` is missing here.
- The Markets and Weather origins (`api.coingecko.com`, `api.frankfurter.dev`,
  `api.coinbase.com`, the currency-api path on `cdn.jsdelivr.net`, `api.open-meteo.com`,
  `geocoding-api.open-meteo.com`) receive only item ids and the quote currency, or a typed
  place name with the interface language (for localized result names), or coordinates
  rounded to two decimals (about 1 km) before they are stored or sent. Pinned top-bar tickers (`src/shell/tickers.ts`) are the shell's only background
  HTTP fetch: one loop per tool, only while the tab is visible and online, backing off to 15
  minutes on failure, and never mounted in stage view. e2e checks that `vite.config.ts` and
  `vercel.json` carry the same policy and that every manifest `net` origin is in it.
- `frame-src` has the players of Watch together and Kick's chat page (4.7) and nothing else besides this
  origin. They run in `credentialless` frames, apart from the page and from the cookies of their sites.
  For the chat of a Twitch channel `connect-src` has its chat server and the lists of the three emote
  services, and `img-src` the folders of the emotes.
- `img-src` and `connect-src` name the sites links show something of (6), each of which only its own
  operator can read the log of. Any other host stays out, `https:` as a whole above all: a picture
  address is a way to send something out of the page.
- No `Permissions-Policy` header is sent, so geolocation keeps its default allowlist of
  `self`: the app may ask, and does so only from Weather's "Use my location" click, while
  the null-origin Workshop frames cannot, because a cross-origin frame needs an `allow`
  attribute the sandbox runner never sets. Camera, microphone and screen capture rest on
  the same default.
- COEP is `credentialless` rather than `require-corp`, precisely because `require-corp` breaks
  any cross-origin resource lacking CORP, including URL-preview embeds and third-party media.
  `credentialless` still grants `crossOriginIsolated`, and with it SharedArrayBuffer for
  multithread WASM, while letting no-CORP subresources load credential-free. OCR runs
  without SharedArrayBuffer (4.2) and the ffmpeg core that would need it is not built
  (4.3), so the core tools keep working even if a future tool forces COEP off entirely.
  Disable the Vercel toolbar in production, a known COEP conflict.
- The service worker must re-inject COOP/COEP on cached navigation responses, which Workbox
  does not do, or `crossOriginIsolated` breaks on reload.

Backends and external dependencies, stated explicitly: no backend you operate is required
for the core product, but client-only and free does not mean nothing third-party is involved.
The app depends on third-party Nostr relays for signaling (free, unreliable, no SLA, may
gate writes) and on Google and Cloudflare STUN. A TURN relay is used only when a
device or the deployment configures one (per 5.2); without one the symmetric-NAT tail simply
fails rather than falling back. Self-hosted coturn on Oracle Always Free would be a server
you operate, one box, if relay reliability matters later. None of these is your application
backend, but each dents a naive "fully serverless, depends on nothing" reading, so they are
named here. The two functions that ship hold no state and no secret: `api/page.mjs` (5.7) renders
a page from the relays with the key in the link, and `api/report.mjs` (above) passes a sealed usage
report to the relays.

One optional Vercel concession: a stateless TURN-credential vending Edge Function holding a
free-tier Metered or Cloudflare API key server-side and returning short-lived rotating TURN
credentials (sub-second, no state, within the Hobby timeout). It keeps the secret out of
client code and isolates bandwidth from a shared public-credential pool. Nothing like it
ships today: the shipped path is a static credential pasted per device or set per deployment
(5.2), whose deployment form is readable in the public bundle. Self-hosted coturn is the
alternative that keeps everything off Vercel.

### Minimal UI against security ceremony
The security-first posture risks overloading the UI. Ceremony is therefore progressive rather
than upfront. Primitives live in `src/shell/ui.ts`:

```
+- Tool consent dialog, only on Run ---------------------------------+
|  ! JSON Key Sorter  v1.2.0     badge: [self-signed, unverified]    |
|  by alice (ed25519:9a4c...)      SHA-256: 7d8e...   [copy]         |
|  Capabilities requested:  [ ] read clipboard  [ ] write clipboard  |
|  Source  [ Expand full source ]                                    |
|            [ Cancel ]                        [ Run once ]          |
+--------------------------------------------------------------------+
Roster row:  alice (verified)  |  bob (unverified)  [ Verify ]
```

- Safety-number verification is offered, not forced. First contact works immediately, and an
  unobtrusive Verify control on an unverified roster row invites a one-time number check in
  a confirm dialog when the user cares (safety numbers have no QR form). That avoids a mandatory
  ceremony during onboarding while keeping the control available for the threat that needs
  it.
- Per-run consent is the deliberate single point of friction for executable tools, with no
  remember-or-auto-approve. Everything else, including size disclosure and badges, is inline
  rather than a separate dialog.

---

## 11. Phased Build Roadmap

Phase 0: Foundation. Vite 8 plus TS skeleton, `tokens.css`, hash-router, registry contract,
crypto core plus encrypted-store facade plus key-lifecycle modes, PWA shell, `vercel.json`
headers, `src/shell/ui.ts` primitives.
- Security gate: CSP/COOP/COEP live and verified (`crossOriginIsolated===true`, cached-nav
  headers correct); non-extractable keypair round-trips through IDB; hard-fail path verified
  on a browser lacking Ed25519; zero inline scripts; lockfile committed.

Phase 1: MVP, single-user tools. Clipboard hybrid one-tap plus router plus sub-tools (OCR via
Tesseract v7, NLP via compromise, JSON, URL, HTML via the DOMParser strip); transcription (files first
via singlethread ffmpeg, then VAD live); TTS (SpeechSynthesis plus Kokoro opt-in). All
lazy-loaded and Cache/OPFS-cached.
- Security gate: no clipboard data ever leaves the device; no auto-URL-fetch;
  `localService:true` enforced; model-weight SHA-256 verified against a pinned digest before
  load; OOM and `deviceMemory` gating verified on a low-RAM device; STT and OCR confirmed
  working with COEP both on and off.

Phase 2: P2P messenger. Trystero discovery plus signed-heartbeat roster with custom-password
SDP encryption; E2EE DataChannel wrapper with per-session HKDF ratchet; chat; raw-DataChannel
file transfer into OPFS; VoIP and screen-share with caps; relay-only toggle (Settings, from the
next load, 6); local `getStats()` relay-bandwidth estimate.
- Security gate: app-layer AES-GCM plus ratchet on every channel (ciphertext and key-advance
  verified on the wire, old key zeroised); challenge-response signature admission; PoW
  anti-flood verified not to block honest peers; safety-number verification flow works
  (offered, not forced); room caps enforced (not built: no per-room cap exists, 5.2);
  default-relay SDP shown encrypted to a simulated relay observer.

Phase 3: Workshop and sandboxed scripts. Gossip catalog plus IDB pinning plus signed file
export and import; manifest schema plus zod plus Ed25519 sign and verify; trust tiers and
badges; declarative automations first (safe-by-construction interpreter plus ReDoS worker),
then the iframe runner for `type:"script"`, built with `new Function` in the frame (the
QuickJS-WASM interpreter inside it is not built, 8.1); two-gesture consent.
- Security gate: `allow-same-origin` provably absent; in-doc `connect-src 'none'`; postMessage
  capability API audited as if the iframe is fully escaped (every method permission-gated,
  validated, rate-limited); interpreter op-whitelist has no eval or
  host-access path; ReDoS worker terminates on a known catastrophic pattern; verify before
  display plus per-run re-verify; 30 s kill-timeout; no auto-approve path exists.

Phase 4: Hardening. Passphrase-lock mode (the real at-rest and post-XSS control);
stale-Chromium banner; Trusted Types polyfill; optional TURN-vending Edge Function or
self-hosted coturn; Double-Ratchet upgrade if the threat model escalates.

---

## 12. Design decisions and trade-offs

| # | Decision | Options | Choice | Trade-off |
|---|---|---|---|---|
| 1 | Signaling and discovery backend | (a) Trystero on free public Nostr/BitTorrent infra; (b) self-host `@trystero-p2p/ws-relay` on an Oracle/Fly free tier; (c) keep PeerJS cloud | (a) for v1, with a curated relay allow-list rather than arbitrary user relays (section 10) | (a) zero ops, no SLA and write-gating risk; (b) reliable but a box you run; (c) ~50-conn cap, "not production." |
| 2 | TURN strategy | (a) a static credential, either the retired public one or your own provider account's; (b) Vercel cred-vending Edge Function plus a provider key; (c) self-host coturn (Oracle Always Free) | (a) with your own account, configured at runtime and never committed: pasted per device in Settings or set per deployment in `VITE_TURN_SERVERS` (5.2). The retired public credential left dead ICE candidates and was removed; (c) is the fallback if relay reliability starts to matter | (a) a deployment credential is readable in the public bundle and its quota (Metered free: 500 MB a month) can be spent by anyone who extracts it, while a device credential stays on that device; (b) one tiny backend touchpoint; (c) zero cost plus your own box, best reliability. |
| 3 | Identity model | (a) single keypair plus room-scoping plus challenge-response; (b) dual public/private peer | (a) | (b) adds state and linkability risk for no gain once signature admission exists. |
| 4 | Executable-script sharing | (a) declarative automations only; (b) declarative plus QuickJS-sandboxed JS; (c) full JS | (b): declarative primary, sandboxed JS as an opt-in tier behind 8.2 | (a) safest, limited; (b) covers most needs with bounded risk and an honest "isolated, not safe" framing; (c) unacceptable. |
| 5 | Forward secrecy depth | (a) per-session HKDF ratchet, in scope for v1 (section 6); (b) full Double-Ratchet now | (a) now, (b) at Phase 4 | v1 already gives session FS; (b) adds post-compromise security at X3DH, prekey and state cost. Deferred; it matters only for contact with high-risk strangers. |
| 6 | COEP mode | (a) `credentialless`; (b) `require-corp`; (c) no COEP | (a) | (a) keeps `crossOriginIsolated` and loads no-CORP embeds credential-free; (b) breaks third-party embeds; (c) loses SharedArrayBuffer fast paths, though the singlethread cores still work (section 4). |

---

## 13. Hard Constraints & Reality Checks

- **Clipboard auto-read on load works on Chromium** after a one-time `clipboard-read` grant,
  since tab focus satisfies the focus requirement. This was measured in production, so
  returning users get "open and it reads." A first visit needs one gesture to surface the
  grant prompt. Firefox and Safari have no persistent grant and fall back to the paste
  listener plus scan button. Nothing polls; with the grant, a return to the tab re-reads
  until the Clipboard card's re-scan box is unticked.
- **No-backend signaling is real from your side; no-backend reliable connectivity is not**,
  and even signaling leans on third parties. STUN covers ~70-90% residential `[~]`; the
  ~10-30% symmetric-NAT and CGNAT tail `[~]` needs TURN. Free TURN is best-effort and
  shared-pool, and you cannot read the remaining pool quota, only a local `getStats()`
  estimate. Nostr relays are third-party, unreliable, and may gate writes.
- **In-browser Whisper:** files are solid, and video only where `decodeAudioData` reads the
  container, since no ffmpeg ships (4.3); live-mic real time is best effort and device and
  browser dependent, degrading to VAD-chunked near real time. Accuracy is capped at
  base/small, below cloud large-v3. Do not trust WebGPU to be faster; benchmark at runtime.
  Download is tens of MB and never auto-fetched. It is pinned to a commit, and each file
  is checked against a byte length and SHA-256 kept in the repo before use (4.3).
- **"Catalog with literally no server" is false.** It is "no server *you* operate", with
  persistence degrading to online-peer overlap, and no durable hosting without accepting a
  relay or KV dependency, because browsers have no DHT. Installed tools survive locally and
  via signed file export; swarm re-seeding is best effort.
- **Script execution is isolated and consent-gated.** Sandbox escapes are
  exploited in the wild on unpatched and embedded Chromium (CVE-2025-2783, CVE-2025-4609
  `[v]`); the enumerated postMessage capability API (8.2) is the real boundary, with the
  iframe behind it; and consent fatigue and social engineering are irreducible by technical
  means. Declarative tools are safer only because the interpreter is provably
  non-Turing-complete and side-effect-bounded (7.1), and the product copy says so rather
  than claiming safety.
- **`connect-src 'none'` does not block WebRTC inside the guest.** A guest script can
  exfiltrate over `RTCPeerConnection` ICE/STUN/TURN, or over DNS, despite the inner CSP,
  because CSP `connect-src` never governs ICE. Same root fact as
  sections 2 and 10, applied to the *guest*. Fixed: the guest bootstrap poisons
  `RTCPeerConnection`, `webkitRTCPeerConnection`, `mozRTCPeerConnection` and `RTCDataChannel`,
  which is browser-enforced and CSP-independent, before any untrusted source runs
  (`public/sandbox/script.html`, `app.html`). Poisoning reaches one realm only, and a child
  frame is a realm of its own: an `<iframe srcdoc>` the guest inserts gets a working
  `RTCPeerConnection`, and CSP stops neither srcdoc nor `about:`/`javascript:` navigations
  (Chromium also ignores the CSP3 `webrtc` directive). So the guest gets no frames: a
  `MutationObserver` detaches any inserted `iframe`/`frame`/`object`/`embed` before its
  navigation can commit, using DOM methods captured before untrusted code runs. Every
  shadow root `attachShadow` creates is watched the same way, so web components keep
  working, and none is created clonable, since `cloneNode` would copy one the observer never saw.
  Every method that parses HTML into shadow roots (`setHTMLUnsafe`, `parseHTMLUnsafe` and whatever
  else a browser adds with HTML in its name) and `document.open/write` are refused because they
  would place an insertion where the observer does not look. Apps lose `<object>`/`<embed>` with it.
  Tool storage is also quota-capped at 1 MiB per tool namespace (`toolStorage` in
  `src/core/store.ts`), counting key bytes, with writes serialised per namespace, so a
  `storage`-granted tool cannot exhaust origin storage. Every Workshop tool shares one
  namespace, `tool:workshop:`, with the installed list and its sources (up to 512 KiB
  each), so that 1 MiB covers all of them together: one tool filling it, or two near-maximum
  sources, makes later installs fail with `tool storage quota exceeded`.
- **COEP interaction is real.** `require-corp` breaks cross-origin embeds, so the default is
  `credentialless`. ffmpeg.wasm multithread needs cross-origin isolation, so the plan is its
  singlethread core `[v]`; no ffmpeg ships yet (4.3), and OCR needs no SharedArrayBuffer
  (4.2). Where the browser has no Trusted Types, `src/core/trusted-types.ts` installs
  nothing and the CSP directive is inert; the planned Firefox polyfill is not built.
  Workbox will not forward COOP/COEP on cached navigations, so a custom service-worker
  handler is required.
- **Native WebCrypto Ed25519/X25519 is recent:** Firefox 129, Safari 17, Chrome 137 `[v]`,
  saturating around 2027 `[v]`. Crypto-dependent features hard-fail on older browsers instead
  of shipping a weaker JS-crypto polyfill. Single-user tools still work.
- **Encrypted-at-rest IDB does nothing against XSS (see section 9).** A same-origin attacker can use the
  non-extractable key in place. CSP plus Trusted Types plus the DOMParser strip are the primary XSS
  controls, and passphrase-lock mode (Phase 4) is the only mode that protects the vault
  against a later compromise; the identity keys stay outside it (section 9).
- **Mesh ceiling is roughly 20-30 peers `[~]`, video roughly 6 `[~]`.** No free SFU exists, so
  scope groups small.

---

### Source notes
`[v]` verified June 2026 against primary sources:
- Vite 8 stable (Rolldown) released Mar 2026. vite.dev/blog/announcing-vite8.
- Trystero v0.25.2 (11 Jun 2026), scoped `@trystero-p2p/*` incl. `ws-relay`, default SDP key
  derived from app+room ID (reverse-engineerable by relay; custom password recommended).
  github.com/dmotz/trystero.
- WebCrypto Ed25519/X25519: Firefox 129 (Aug 2024), Safari 17, Chrome 137 (May 2025); ~2027
  saturation. Igalia/blogs.igalia.com, chromestatus 4913922408710144.
- Tesseract.js v7 relaxed-SIMD, 15-35% faster than v6. github.com/naptha/tesseract.js/releases.
- kokoro-js (Kokoro-82M-v1.0-ONNX, Apache-2.0), WASM default + WebGPU device option, ~80 MB
  fp32. npmjs.com/package/kokoro-js, huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX.
- ffmpeg.wasm multithread requires SharedArrayBuffer/COOP+COEP; singlethread does not.
  github.com/ffmpegwasm/ffmpeg.wasm issues #234/#353.
- CVE-2025-2783 (Chrome Mojo sandbox escape, in-the-wild, fixed 134.0.6998.177) and
  CVE-2025-4609 (ipcz handle leak, fixed 136.0.7103.113). nvd.nist.gov, ox.security.

`[~]` unverified order-of-magnitude estimate. Treat as planning figures and measure before quoting to users:
- STUN ~70-90% / TURN ~10-30% (industry ranges, vary by population; cellular and enterprise
  skew higher TURN).
- Mesh ceiling ~20-30 peers, video ~6 (Chromium PeerConnection practical limits).
- Relay budget hours, model and library byte sizes, nanostores and Open Props sizes, PoW
  ~100-300 ms: all depend on build flags, quantization and hardware; surface build-measured
  values in the UI rather than these placeholders.
