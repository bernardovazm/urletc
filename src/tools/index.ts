// Built-in tool registration. Manifests are cheap and static, and the heavy module plus
// any WASM is fetched only when `load()` runs on activation, so boot stays light.

import {
  Binary,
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
  Timer,
  Toolbox,
  Type,
} from 'lucide'
import { registry } from '../shell/registry'

export function registerBuiltins(): void {
  registry.register({
    id: 'clipboard',
    name: 'Clipboard',
    description: 'Detect clipboard content and route it to the right action',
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
    id: 'generators',
    name: 'Generators',
    description: 'Test data by region: names, national IDs, cards, UUID',
    category: 'util',
    version: '0.4.0',
    icon: Dices,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./generators'),
  })

  registry.register({
    id: 'workshop',
    name: 'Workshop',
    description: 'Create, sign, share & run sandboxed tools',
    category: 'workshop',
    version: '0.1.0',
    icon: Toolbox,
    source: 'builtin',
    permissions: ['clipboard-read', 'clipboard-write', 'storage'],
    load: () => import('./workshop'),
  })

  registry.register({
    id: 'pong',
    name: 'Pong',
    description: 'Two-player Pong over P2P; open it on both devices in a room',
    category: 'p2p',
    version: '0.1.0',
    icon: TableTennis,
    source: 'builtin',
    permissions: [],
    load: () => import('./pong'),
  })

  registry.register({
    id: 'board',
    name: 'Whiteboard',
    description: 'Draw and write on a board every connected device shares',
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
    name: 'Download App',
    description: "Get urletc for Windows or Linux, so any device in this room can open that computer's terminal",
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
    name: 'Shells',
    description: 'Open the terminal of a computer in this room',
    category: 'p2p',
    version: '0.1.0',
    icon: SquareTerminal,
    source: 'builtin',
    // 'room': the list is of the computers in this device's room, and follows it.
    permissions: ['room', 'clipboard-write'],
    load: () => import('./shells'),
  })

  registry.register({
    id: 'ocr',
    name: 'OCR',
    description: 'Extract text from an image with Tesseract',
    category: 'media',
    version: '0.1.0',
    icon: ScanText,
    source: 'builtin',
    permissions: ['clipboard-read', 'clipboard-write'],
    load: () => import('./ocr'),
  })

  registry.register({
    id: 'stt',
    name: 'Speech to Text',
    description: 'Transcribe a file or the mic on-device with Whisper',
    category: 'media',
    version: '0.1.0',
    icon: Mic,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./stt'),
  })

  registry.register({
    id: 'tts',
    name: 'Text to Speech',
    description: 'Speak text aloud with on-device voices',
    category: 'media',
    version: '0.1.0',
    icon: Speech,
    source: 'builtin',
    permissions: ['clipboard-read'],
    load: () => import('./tts'),
  })

  registry.register({
    id: 'html-strip',
    name: 'HTML to Text',
    description: 'Strip HTML tags to plain text',
    category: 'util',
    version: '0.1.0',
    icon: CodeXml,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./html-strip'),
  })

  registry.register({
    id: 'text-utils',
    name: 'Text Utilities',
    description: 'Stats, case transforms, entity extraction',
    category: 'util',
    version: '0.1.0',
    icon: Type,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./text-utils'),
  })

  registry.register({
    id: 'json-format',
    name: 'JSON Formatter',
    description: 'Pretty-print or minify JSON',
    category: 'util',
    version: '0.1.0',
    icon: Braces,
    source: 'builtin',
    permissions: ['clipboard-read', 'clipboard-write'],
    load: () => import('./json-format'),
  })

  registry.register({
    id: 'base64',
    name: 'Base64',
    description: 'Encode and decode Base64, UTF-8 safe',
    category: 'util',
    version: '0.1.0',
    icon: Binary,
    source: 'builtin',
    permissions: ['clipboard-read', 'clipboard-write'],
    load: () => import('./base64'),
  })

  registry.register({
    id: 'hash',
    name: 'Hash',
    description: 'SHA-1/256/384/512 of text or a file',
    category: 'util',
    version: '0.2.0',
    icon: Hash,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./hash'),
  })

  registry.register({
    id: 'diff',
    name: 'Diff',
    description: 'Line-by-line diff of two texts',
    category: 'util',
    version: '0.1.0',
    icon: Diff,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./diff'),
  })

  registry.register({
    id: 'epoch',
    name: 'Timestamp',
    description: 'Convert between epoch, ISO and local time',
    category: 'util',
    version: '0.1.0',
    icon: Clock,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./epoch'),
  })

  registry.register({
    id: 'studio',
    name: 'Studio',
    description: 'Publish camera, mic or screen, arrange the stage, record, and copy an OBS link',
    category: 'p2p',
    version: '0.1.0',
    icon: Clapperboard,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./studio'),
  })

  registry.register({
    id: 'device-check',
    name: 'Device Check',
    description: 'Test mic, camera and speakers: preview, level meter, loopback, sample recording',
    category: 'media',
    version: '0.1.0',
    icon: SlidersHorizontal,
    source: 'builtin',
    permissions: [],
    load: () => import('./device-check'),
  })

  registry.register({
    id: 'uptime',
    name: 'Session Uptime',
    description: 'How long this tab has been open, and when it was opened',
    category: 'util',
    version: '0.1.0',
    icon: Timer,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./uptime'),
  })

  registry.register({
    id: 'tempmail',
    name: 'Disposable Email',
    description: 'A throwaway email address from mail.gw, received and read in the app',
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
    name: 'Link Shortener',
    description: 'Shorten a link with spoo.me, which receives the link you submit',
    category: 'util',
    version: '0.1.0',
    icon: LinkHorizontal,
    source: 'builtin',
    permissions: ['clipboard-write', { net: ['https://spoo.me'] }],
    load: () => import('./shorten'),
  })

  registry.register({
    id: 'url-check',
    name: 'URL Check',
    description: 'Check a link against live phishing feeds, plus a local read of the URL itself',
    category: 'util',
    version: '0.2.0',
    icon: ShieldCheck,
    source: 'builtin',
    permissions: ['clipboard-write', { net: ['https://raw.githubusercontent.com', 'https://cdn.jsdelivr.net'] }],
    load: () => import('./url-safety'),
  })

  registry.register({
    id: 'markets',
    name: 'Markets',
    description: 'Crypto prices from CoinGecko and currency rates from Frankfurter (ECB), with Coinbase and currency-api as fallbacks; pin any to the top bar',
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
    name: 'Weather',
    description: 'Current conditions, 24 hours and 7 days from Open-Meteo for a place you search or choose; pin it to the top bar',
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
    name: 'Subtitles',
    description: 'Convert, retime and repair SRT and WebVTT files, all on-device',
    category: 'util',
    version: '0.1.0',
    icon: Captions,
    source: 'builtin',
    permissions: ['clipboard-write'],
    load: () => import('./subtitles'),
  })

  registry.register({
    id: 'settings',
    name: 'Settings',
    description: 'Passphrase lock, auto-OCR and live captions',
    category: 'util',
    version: '0.2.0',
    icon: Settings,
    source: 'builtin',
    permissions: [],
    load: () => import('./settings'),
  })
}
