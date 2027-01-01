# urletc

Client-only TypeScript SPA: more than twenty utility modules plus encrypted
device-to-device chat, file transfer, voice, video and screen sharing over WebRTC. Vite, no
UI framework, no backend beyond two stateless functions: one renders shared pages, one passes
usage reports on. The production site counts page views by link kind and tool, and sends reports
on how connections and shared pictures perform, never messages, names, files, links or room keys.
A browser that asks sites not to track sends only that the site was opened, by what kind of link and
whether for the first time that day. Settings > Usage and quality reports changes that, down to
nothing.

Live: [urletc.vercel.app](https://urletc.vercel.app)

## Features

- Tools: clipboard and image text, speech, text and data utilities, URL check, test data
  generators, markets and weather, disposable email and link shortener, a two-player game.
  All run on the device except disposable email, link shortener, Markets, Weather and Watch
  together, which call outside services; model weights and blocklist feeds download from their
  sources and never carry what you typed.
- AI chat: with the robot button beside the message box on, what you type or paste goes to ChatGPT
  as well as to everyone connected, and so does the answer, unless you keep the chat to yourself.
  It reads the open cards, the room and its computers, and the commands it proposes run on a
  computer with urletc when you press Run, or by themselves if you say so, with the output sent
  back. No key and no account: the urletc program on a computer in the room asks for every device
  there, in a browser window of its own. Without the program you copy and paste. API keys (Gemini,
  OpenRouter, OpenAI, Anthropic, Groq, Mistral, DeepSeek, Venice) and local models (Ollama, LM
  Studio) are in its settings. With Helpers on, the AI hands parts of a big request to other chats
  and writes the answer from what they say. Room codes, links and keys are masked first. Routines
  ask something again every hour, day or week while urletc is open, and what a
  chat settles is kept for the next ones in the room, whichever AI answers.
- Dictation (`#/dictate`): a page of its own that keeps listening through pauses, takes
  spoken punctuation and autosaves notes; the browser's recognizer or Whisper on the device. The
  message box takes dictation too.
- Discovery: same network, a join code for anyone anywhere, or permanent pairing of your
  own devices; the public list is opt-in.
- End-to-end encryption: text and files use a per-session ratchet (forward secrecy);
  audio, video and screen use the browser's DTLS-SRTP.
- Private: talk only with the people you choose, or disconnect one. Nothing passes between you and
  the others, either way, until you connect them again. One person can be called. A message to
  somebody you met before and who is away waits for them on public relays, encrypted, for 30 days.
- Watch together: YouTube videos and Twitch or Kick channels, up to six at once, open for everyone in
  the room, and a video file goes out as a shared screen. YouTube stays in step; a Twitch or Kick
  channel has its live chat beside it.
- Emotes of Twitch, 7TV, BetterTTV and FrankerFaceZ, in messages and in a Twitch channel's chat: type
  `:` and two letters.
- Links: one to YouTube, X, Spotify or Twitch shows what it leads to, and pictures of GIPHY, Tenor,
  Imgur and Discord show under the message, loaded from there by each browser. Settings turn it off.
- Persistent rooms: chat saved encrypted on public Nostr relays; member link (`#/r/…`)
  reads and posts, read link (`#/v/…`) only reads; either reads all history: treat
  them like passwords. History expires after 90 days; a code room (`#/join/…`) saves
  nothing; pasting a link into an AI tool gives that company the key.
  `node scripts/urletc-room.mjs` lets a shell read and post.
- Terminal access: urletc on Windows (urletc.exe from GitHub releases) or Linux
  (`node urletc.mjs`), an icon with a menu on either, joins the room's shell room, opened
  from Tools > Shells. Each use by a device (terminal, mouse and keyboard, the computer's
  sound, the AI chat) waits for Allow on that computer, which counts down 3 s; a yes ends 2
  minutes after the device leaves. A password and idle turn-off are options, off by default; it
  asks before starting on an administrator/root-equivalent account. See ARCHITECTURE 5.8.
- Screen control: Control on a shared screen takes the mouse and keyboard of that computer, if it
  runs urletc on Windows, under the same rules as its terminal and with a switch of its own; its own
  mouse goes first.
- Sound of a shared screen: with urletc open on the same Windows computer, Programs under the screen
  chooses what viewers hear. Discord starts left out, and so do the room's own voices.
- Stage: video from outside your devices arrives covered until you press Show, and so does the
  first picture of anyone new; the eye beside the room code keeps it off the page and out of the
  address;
  `#/join/<code>?private` opens the room uncovered; the stage link is an OBS browser
  source.
- Late joiners: paired devices get the earlier feed by default; code rooms only when
  turned on.
- Workshop tools: Ed25519-signed, verified, and run in a null-origin sandbox behind two
  approvals.
- Files: any size up to 2 GiB, straight between devices; one from a nearby device you have not
  verified waits for Accept.
- Installable PWA: local tools work offline; image text and speech once used online. Local
  data is encrypted in IndexedDB under a non-extractable device key or a passphrase.
- Clipboard history: what the Clipboard tool reads, text and images, stays on the device,
  encrypted; it can be turned off, and entries deleted one by one or all at once.
- Interface: English, Brazilian Portuguese and Spanish.

Details, threat model and limits: [ARCHITECTURE.md](ARCHITECTURE.md).

🇧🇷 Alternativa ao compartilhamento de tela do Discord no Brasil: abra o site no navegador e
compartilhe o link, sem conta.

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

## Support

[GitHub Sponsors](https://github.com/sponsors/bernardovazm) or
[Buy Me a Coffee](https://buymeacoffee.com/bernardovazm).

## License

[MIT](./LICENSE)

Third-party code is vendored under `public/tesseract/` so the OCR worker and its WASM core
load from this origin rather than a CDN. Both are Apache-2.0 and ship with their license
text; see [`public/tesseract/README.md`](./public/tesseract/README.md) for versions.

The microphone's voice isolation is [RNNoise](https://github.com/xiph/rnnoise) (BSD-3-Clause,
[`public/licenses/rnnoise.txt`](./public/licenses/rnnoise.txt)) in the build of
[`@jitsi/rnnoise-wasm`](https://github.com/jitsi/rnnoise-wasm) (Apache-2.0).

The ringtone is Oberon from the Android Open Source Project (Apache-2.0,
[`public/licenses/ringtone.txt`](./public/licenses/ringtone.txt)).
