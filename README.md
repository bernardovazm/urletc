# urletc

Client-only TypeScript SPA: more than twenty utility modules plus encrypted
device-to-device chat, file transfer, voice, video and screen sharing over WebRTC. Vite, no
UI framework, no backend beyond one stateless function that renders shared pages. The
production site counts page views by link kind and tool, never the URL fragment that holds
room keys.

Live: [urletc.vercel.app](https://urletc.vercel.app)

## Features

- Each tool is lazily loaded and has its own deep link: clipboard router, image to text,
  speech to text, text to speech, HTML to text, URL check (blocklist feeds plus a
  structural read), subtitle conversion and retiming, disposable email, link shortener,
  market prices, weather, text tools, JSON, Base64, hashing, diff, timestamps, regional
  test data generators, session uptime, microphone and camera check, and a two-player
  game over the peer channel. Everything runs on the device except the disposable email,
  the link shortener, Markets and Weather, whose tool list entries name the service they
  use; model weights and blocklist feeds download from their sources and never carry
  anything you typed.
- Markets asks CoinGecko, Frankfurter, Coinbase and currency-api for prices, sending only
  item ids and the quote currency. Weather asks Open-Meteo, sending only a place name you
  typed with your interface language, or coordinates rounded to about 1 km, and reads your
  position only when you press Use my location. Prices and weather pinned to the top bar
  keep refreshing with their card closed, only while the tab is visible.
- Discovery works over same-network peers, an eight character code for anyone anywhere, or a
  permanent pairing between your own devices. The presence list is opt-in.
- Text and files are end to end encrypted with a per-session HKDF ratchet for forward
  secrecy. Audio, video and screen use the browser's own DTLS-SRTP transport.
- A room can be made persistent under Connect. Its chat is then saved encrypted on 5 public
  Nostr relays, and two links reach it: the member link (`#/r/…`) reads and posts, the read
  link (`#/v/…`) only reads. Anyone holding either link can read the whole history with
  nobody online and without asking, so treat them like passwords; deleting is a request to
  the relays, and history expires after 90 days. A code room (`#/join/…`) saves nothing.
- Agents with a shell read or post with `node scripts/urletc-room.mjs read <link>`
  (`--since`, `--limit`, `--json`), `sync <link>` and
  `post <member-link> --from NAME TEXT`, on plain Node 22 or later. Pasting a link into an
  AI tool gives that company the key.
- Terminal access (Tools, Download App): urletc on a Linux or Windows computer joins the shell
  room of this room's join code, so any device there finds it under Tools > Shells and asks to use
  its terminal as that account. Approving each device key once per run (`ask on`), a generated
  password and `idle` are options, all off by default; `access off` cuts everyone off. It asks before starting on a
  root-equivalent account. On Windows it is `urletc.exe`, a GitHub release asset with Node inside:
  its icon goes to the notification area; a browser download meets SmartScreen (More info, Run
  anyway), a `curl.exe` download does not. On Linux, or Windows with Node 22+, it is one file,
  `urletc.mjs`: `node urletc.mjs --room <code>`; `status`, `ask`, `password`, `idle`, `allow`,
  `deny`, `stop`, `connect` and `run` manage or reach computers. End to end over WebRTC; see
  ARCHITECTURE 5.8 for what it refuses and why.
- The stage has multi source grid, spotlight and solo layouts, per source fullscreen and
  recording, plus a link usable as an OBS browser source. A screen share takes the stage
  over the feed on its own and gives it back when it ends. Video from outside your own
  devices arrives covered until you press Show, since a room link seen on a stream lets
  anyone join; a room link with `?private` (`#/join/<code>?private`) opens that room
  uncovered.
- A peer joining later can be sent what was already in the feed. Paired devices sync by
  default; a code room shares only when you turn it on, because a code travels to whoever
  it is forwarded to.
- Workshop tools are Ed25519-signed, shared between peers, verified before display, and
  run in a null-origin sandbox behind two separate approvals.
- Installable, with the service worker in `src/sw.ts` precaching the app shell and
  re-applying the isolation headers on cached navigations, so the local tools keep working
  with no network.
- Local data is encrypted in IndexedDB under a non-extractable device key, or under a
  passphrase you set in Settings, which also holds the proactivity switches.
- The interface is in English, Brazilian Portuguese or Spanish, following the browser's
  language unless Settings names one; dates, numbers and currency names follow it too.

## Develop

```bash
npm ci             # reproducible install from the lockfile
npm run dev        # dev server, isolation headers only (HMR needs inline scripts)
npm run build      # production build into dist/
npm run preview    # serve dist/ under the full production CSP
```

## Test and lint

```bash
npm run typecheck    # the build does not type check
npm run lint         # ESLint, including the machine-enforced security invariants
npm run format:check # Prettier
npm run i18n:check   # every interface text is wrapped and has a pt and an es entry
npm run e2e          # build, preview, room log checks, Playwright console suite
node scripts/room-log-smoke.mjs  # live write/read/delete on the real log relays (not in CI)
```

CI runs these plus the build on every push and pull request.

## Deploy

Static files on Vercel. `vercel.json` carries the COOP and COEP isolation headers, the
Content Security Policy and the single page rewrite; `npm run preview` applies the same
policy locally.

### TURN relay

Devices behind symmetric or carrier-grade NAT need a TURN relay, and none is committed.
Set `VITE_TURN_SERVERS` in the hosting provider's build environment to a JSON iceServers
array:

```json
[{ "urls": ["turn:global.relay.metered.ca:80", "turns:global.relay.metered.ca:443?transport=tcp"], "username": "...", "credential": "..." }]
```

Vite compiles the value into the public bundle, so anyone can extract the credentials and
spend the relay's quota. The alternative keeps them off the bundle: paste the provider's
iceServers list (JSON, or its JavaScript snippet as given) into Settings, Relay server
(TURN), which stores it encrypted on that device only and replaces the deployment value
while set. A relay on one side of a pair is enough. ARCHITECTURE.md section 5.2 covers
validation, the relay check and the `relay` roster badge.

## Reference

- [`ARCHITECTURE.md`](./ARCHITECTURE.md): design study, threat model, security invariants,
  roadmap.
- [`CONTRIBUTING.md`](./CONTRIBUTING.md): prerequisites, pre-pull-request checks,
  conventions.
- [`SECURITY.md`](./SECURITY.md): private vulnerability reporting.

## License

[MIT](./LICENSE)

Third-party code is vendored under `public/tesseract/` so the OCR worker and its WASM core
load from this origin rather than a CDN. Both are Apache-2.0 and ship with their license
text; see [`public/tesseract/README.md`](./public/tesseract/README.md) for versions.
