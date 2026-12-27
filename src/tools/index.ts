// Built-in tool registration. Manifests are cheap and static, and the heavy module plus
// any WASM is fetched only when `load()` runs on activation, so boot stays light.

import {
  Binary,
  BotMessageSquare,
  Braces,
  Captions,
  ChartLine,
  Clapperboard,
  Clipboard as ClipboardIcon,
  Clock,
  CloudSun,
  CodeXml,
  Dices,
  Diff,
  Download,
  Hash,
  LinkHorizontal,
  Mail,
  Mic,
  PenLine,
  ScanText,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Speech,
  SquareTerminal,
  TableTennis,
  TvMinimalPlay,
  Timer,
  Toolbox,
  Type,
} from 'lucide'
import { t } from '../core/i18n'
import { registry } from '../shell/registry'

export function registerBuiltins(): void {
  registry.register({
    id: 'clipboard',
    get name() {
      return t('Clipboard')
    },
    get description() {
      return t('Detect clipboard content and route it to the right action')
    },
    get keywords() {
      return t('history copy paste')
    },
    category: 'clipboard',
    version: '0.2.0',
    icon: ClipboardIcon,
    source: 'builtin',
    // 'storage' carries one flag: whether focus re-scan is on. Without it the tool's
    // storage facade is the denied one and the choice cannot survive a reload.
    permissions: ['clipboard-read', 'clipboard-write', 'storage'],
    load: () => import('./clipboard'),
  })

  registry.register({
    id: 'ask-ai',
    get name() {
      return t('AI chat')
    },
    get description() {
      return t('Ask about the page, with its cards and computers read in, and run the commands it proposes on your computers')
    },
    get keywords() {
      return t('chatgpt gemini claude assistant question')
    },
    category: 'util',
    more: 'computer',
    version: '0.1.0',
    icon: BotMessageSquare,
    source: 'builtin',
    permissions: [],
    load: () => import('./ask-ai'),
  })

  registry.register({
    id: 'generators',
    get name() {
      return t('Generators')
    },
    get description() {
      return t('Test data by region: names, national IDs, cards, UUID')
    },
    get keywords() {
      return t('password uuid random fake cpf phone')
    },
    category: 'util',
    more: true,
    version: '0.4.0',
    icon: Dices,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./generators'),
  })

  registry.register({
    id: 'workshop',
    get name() {
      return t('Workshop')
    },
    get description() {
      return t('Create, sign, share & run sandboxed tools')
    },
    category: 'workshop',
    more: true,
    version: '0.1.0',
    icon: Toolbox,
    source: 'builtin',
    permissions: ['clipboard-read', 'clipboard-write', 'storage'],
    load: () => import('./workshop'),
  })

  registry.register({
    id: 'pong',
    get name() {
      return t('Pong')
    },
    get description() {
      return t('Two-player Pong over P2P; open it on both devices in a room')
    },
    category: 'p2p',
    version: '0.1.0',
    icon: TableTennis,
    source: 'builtin',
    permissions: [],
    load: () => import('./pong'),
  })

  registry.register({
    id: 'watch',
    get name() {
      return t('Watch together')
    },
    get description() {
      return t('Play a video or a live channel for the whole room, everyone in step')
    },
    get keywords() {
      return t('youtube twitch kick movie video party stream file')
    },
    category: 'p2p',
    version: '0.1.0',
    icon: TvMinimalPlay,
    source: 'builtin',
    permissions: [],
    load: () => import('./watch'),
  })

  registry.register({
    id: 'board',
    get name() {
      return t('Whiteboard')
    },
    get description() {
      return t('Draw and write on a board every connected device shares')
    },
    get keywords() {
      return t('draw paint sketch')
    },
    category: 'p2p',
    version: '0.1.0',
    icon: PenLine,
    source: 'builtin',
    permissions: [],
    load: () => import('./board'),
  })

  registry.register({
    // Formerly 'term-share' (FORMER_IDS in shell/registry.ts).
    id: 'download',
    get name() {
      return t('Download App')
    },
    get description() {
      return t("Get urletc for Windows or Linux, so any device in this room can open that computer's terminal")
    },
    get keywords() {
      return t('agent computer terminal remote install windows linux')
    },
    category: 'p2p',
    version: '0.3.0',
    icon: Download,
    source: 'builtin',
    // 'room': the card names the room and puts its code in the commands and the copied link.
    permissions: ['clipboard-write', 'room'],
    load: () => import('./download'),
  })

  registry.register({
    id: 'shells',
    get name() {
      return t('Shells')
    },
    get description() {
      return t('Open the terminal of a computer in this room')
    },
    get keywords() {
      return t('terminal remote command line ssh powershell computer')
    },
    category: 'p2p',
    more: 'computer',
    version: '0.1.0',
    icon: SquareTerminal,
    source: 'builtin',
    // 'room': the list is of the computers in this device's room, and follows it.
    permissions: ['room', 'clipboard-write'],
    load: () => import('./shells'),
  })

  registry.register({
    id: 'ocr',
    get name() {
      return t('OCR')
    },
    get description() {
      return t('Extract text from an image with Tesseract')
    },
    get keywords() {
      return t('image photo picture scan read translate translation')
    },
    category: 'media',
    more: true,
    version: '0.1.0',
    icon: ScanText,
    source: 'builtin',
    permissions: ['clipboard-read', 'clipboard-write'],
    load: () => import('./ocr'),
  })

  registry.register({
    id: 'stt',
    get name() {
      return t('Speech to Text')
    },
    get description() {
      return t('Transcribe a file or the mic on-device with Whisper')
    },
    get keywords() {
      return t('dictation dictate voice microphone audio captions')
    },
    category: 'media',
    version: '0.1.0',
    icon: Mic,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./stt'),
  })

  registry.register({
    id: 'tts',
    get name() {
      return t('Text to Speech')
    },
    get description() {
      return t('Speak text aloud with on-device voices')
    },
    get keywords() {
      return t('voice read aloud speak')
    },
    category: 'media',
    version: '0.1.0',
    icon: Speech,
    source: 'builtin',
    permissions: ['clipboard-read'],
    load: () => import('./tts'),
  })

  registry.register({
    id: 'html-strip',
    get name() {
      return t('HTML to Text')
    },
    get description() {
      return t('Strip HTML tags to plain text')
    },
    category: 'util',
    more: true,
    version: '0.1.0',
    icon: CodeXml,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./html-strip'),
  })

  registry.register({
    id: 'text-utils',
    get name() {
      return t('Text Utilities')
    },
    get description() {
      return t('Stats, case transforms, entity extraction')
    },
    get keywords() {
      return t('count words uppercase lowercase')
    },
    category: 'util',
    more: true,
    version: '0.1.0',
    icon: Type,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./text-utils'),
  })

  registry.register({
    id: 'json-format',
    get name() {
      return t('JSON Formatter')
    },
    get description() {
      return t('Pretty-print or minify JSON')
    },
    category: 'util',
    more: true,
    version: '0.1.0',
    icon: Braces,
    source: 'builtin',
    permissions: ['clipboard-read', 'clipboard-write'],
    load: () => import('./json-format'),
  })

  registry.register({
    id: 'base64',
    get name() {
      return t('Base64')
    },
    get description() {
      return t('Encode and decode Base64, UTF-8 safe')
    },
    category: 'util',
    more: true,
    version: '0.1.0',
    icon: Binary,
    source: 'builtin',
    permissions: ['clipboard-read', 'clipboard-write'],
    load: () => import('./base64'),
  })

  registry.register({
    id: 'hash',
    get name() {
      return t('Hash')
    },
    get description() {
      return t('SHA-1/256/384/512 of text or a file')
    },
    get keywords() {
      return t('checksum md5 sha')
    },
    category: 'util',
    more: true,
    version: '0.2.0',
    icon: Hash,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./hash'),
  })

  registry.register({
    id: 'diff',
    get name() {
      return t('Diff')
    },
    get description() {
      return t('Line-by-line diff of two texts')
    },
    get keywords() {
      return t('compare difference')
    },
    category: 'util',
    more: true,
    version: '0.1.0',
    icon: Diff,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./diff'),
  })

  registry.register({
    id: 'epoch',
    get name() {
      return t('Timestamp')
    },
    get description() {
      return t('Convert between epoch, ISO and local time')
    },
    get keywords() {
      return t('date time clock')
    },
    category: 'util',
    more: true,
    version: '0.1.0',
    icon: Clock,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./epoch'),
  })

  registry.register({
    id: 'studio',
    get name() {
      return t('Studio')
    },
    get description() {
      return t('Publish camera, mic or screen, arrange the stage, record, and copy an OBS link')
    },
    get keywords() {
      return t('camera microphone screen share record obs')
    },
    category: 'p2p',
    more: true,
    version: '0.1.0',
    icon: Clapperboard,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./studio'),
  })

  registry.register({
    id: 'device-check',
    get name() {
      return t('Device Check')
    },
    get description() {
      return t('Test mic, camera and speakers: preview, level meter, loopback, sample recording')
    },
    get keywords() {
      return t('webcam camera microphone sound test')
    },
    category: 'media',
    more: true,
    version: '0.1.0',
    icon: SlidersHorizontal,
    source: 'builtin',
    permissions: [],
    load: () => import('./device-check'),
  })

  registry.register({
    id: 'uptime',
    get name() {
      return t('Session Uptime')
    },
    get description() {
      return t('How long this tab has been open, and when it was opened')
    },
    category: 'util',
    more: true,
    version: '0.1.0',
    icon: Timer,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./uptime'),
  })

  registry.register({
    id: 'tempmail',
    get name() {
      return t('Disposable Email')
    },
    get description() {
      return t('A throwaway email address from mail.gw, received and read in the app')
    },
    get keywords() {
      return t('mail inbox temporary')
    },
    category: 'util',
    version: '0.1.0',
    icon: Mail,
    source: 'builtin',
    // 'storage' holds the address, password and token so a reload keeps the same inbox.
    // Without it createContext hands out deniedStorage and every get and set throws.
    permissions: ['storage', 'clipboard-write', { net: ['https://api.mail.gw'] }],
    load: () => import('./tempmail'),
  })

  registry.register({
    id: 'shorten',
    get name() {
      return t('Link Shortener')
    },
    get description() {
      return t('Shorten a link with spoo.me, which receives the link you submit')
    },
    get keywords() {
      return t('url short')
    },
    category: 'util',
    version: '0.1.0',
    icon: LinkHorizontal,
    source: 'builtin',
    permissions: ['clipboard-write', { net: ['https://spoo.me'] }],
    load: () => import('./shorten'),
  })

  registry.register({
    id: 'url-check',
    get name() {
      return t('URL Check')
    },
    get description() {
      return t('Check a link against live phishing feeds, plus a local read of the URL itself')
    },
    get keywords() {
      return t('phishing safe virus link')
    },
    category: 'util',
    more: true,
    version: '0.2.0',
    icon: ShieldCheck,
    source: 'builtin',
    permissions: ['clipboard-write', { net: ['https://raw.githubusercontent.com', 'https://cdn.jsdelivr.net'] }],
    load: () => import('./url-safety'),
  })

  registry.register({
    id: 'markets',
    get name() {
      return t('Markets')
    },
    get description() {
      return t('Crypto prices from CoinGecko and currency rates from Frankfurter (ECB), with Coinbase and currency-api as fallbacks; pin any to the top bar')
    },
    get keywords() {
      return t('crypto bitcoin dollar euro currency exchange')
    },
    category: 'util',
    version: '0.1.0',
    icon: ChartLine,
    source: 'builtin',
    // Only item ids and the quote currency are sent. jsDelivr serves the currency-api fallback.
    permissions: ['clipboard-write', { net: ['https://api.coingecko.com', 'https://api.frankfurter.dev', 'https://api.coinbase.com', 'https://cdn.jsdelivr.net'] }],
    load: () => import('./markets'),
  })

  registry.register({
    id: 'weather',
    get name() {
      return t('Weather')
    },
    get description() {
      return t('Current conditions, 24 hours and 7 days from Open-Meteo for a place you search or choose; pin it to the top bar')
    },
    get keywords() {
      return t('forecast temperature rain')
    },
    category: 'util',
    version: '0.1.0',
    icon: CloudSun,
    source: 'builtin',
    // Only a typed place name with the interface language, or coordinates rounded to about
    // 1 km, are sent.
    permissions: [{ net: ['https://api.open-meteo.com', 'https://geocoding-api.open-meteo.com'] }],
    load: () => import('./weather'),
  })

  registry.register({
    id: 'subtitles',
    get name() {
      return t('Subtitles')
    },
    get description() {
      return t('Convert, retime and repair SRT and WebVTT files, all on-device')
    },
    get keywords() {
      return t('captions video')
    },
    category: 'util',
    more: true,
    version: '0.1.0',
    icon: Captions,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./subtitles'),
  })

  registry.register({
    id: 'settings',
    get name() {
      return t('Settings')
    },
    get description() {
      return t('Passphrase lock, auto-OCR and live captions')
    },
    get keywords() {
      return t('language theme dark light privacy passphrase nearby offline')
    },
    category: 'util',
    version: '0.2.0',
    icon: Settings,
    source: 'builtin',
    permissions: [],
    load: () => import('./settings'),
  })
}
