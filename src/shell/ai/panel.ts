// The AI chat (ARCHITECTURE 4.6): a panel beside the feed that reads the page with every message,
// answers through the chat site or provider the person picked (providers.ts), and turns the
// shell commands in an answer into Run buttons for a computer in the room's Shells
// (term/run.ts). A command's output goes back to the model on its own, so a back-and-forth of
// commands needs no copying. Nothing runs without a press on its Run button, and the text run
// is the text shown, edits included.
//
// Loaded on first open (console.ts), so the console's chunk carries none of it.

import { BotMessageSquare, Copy, Eye, MessageSquarePlus, Play, Settings2, Square, SquareTerminal, X } from 'lucide'
import { t, tp } from '../../core/i18n'
import { getItem, removeItem, setItem } from '../../core/store'
import type { RunEnd } from '../../term/run'
import { openScreens, screenOf } from '../../term/screens'
import { watchShells, type ShellAgent } from '../../term/shells'
import { icon } from '../icons'
import { button, el, openModal, setLabel, toast, waitingText } from '../ui'
import { askSite, extensionSettings, findExtension, findWays, showSite, SiteError, siteErrorText, type Extension, type Way } from './bridge'
import { clip, readCard, redact, stripAnsi, systemPrompt, wrap, type Section } from './context'
import { commandFamily, commandText, parts, prose } from './render'
import {
  ADVANCED,
  EXTENSION_URL,
  listModels,
  onDevice,
  openRouterKey,
  openRouterSignIn,
  preset,
  PRESETS,
  ProviderError,
  SITES,
  siteTarget,
  stream,
  type Msg,
  type Preset,
  type ProviderId,
} from './providers'
import type { AiHost, AiPanel } from './types'

interface Turn {
  role: 'user' | 'assistant' | 'result'
  text: string
  ts: number
  /** assistant: who answered. */
  via?: string
  // result:
  computer?: string
  os?: string
  command?: string
  exit?: number | null
  end?: RunEnd
  ms?: number
  reason?: string
}

type SourceId = 'cards' | 'people' | 'computers' | 'nearby' | 'clipboard' | 'history' | 'terminals'
// Other people's nearby messages, the clipboard and its history, and what terminals show can
// hold anything, passwords included: each is sent only once switched on.
const SOURCE_DEFAULTS: Record<SourceId, boolean> = { cards: true, people: true, computers: true, nearby: false, clipboard: false, history: false, terminals: false }

const CHAT_KEY = 'ai-chat'
const MAX_TURNS = 80
const MAX_TURN_CHARS = 40_000
// What of the conversation goes with a message: the newest turns, up to this many characters.
const WIRE_BUDGET = 60_000
// The same for a chat site new to the conversation, whose box takes less.
const SITE_WIRE_BUDGET = 16_000
const OUTPUT_TO_MODEL = 16_000
const RUN_TIMEOUT = 120_000
const SHOWN_OUTPUT = 200_000

// Patterns worth a second look before running: each names what the command would do.
const RISKS: Array<[RegExp, () => string]> = [
  [/\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b|\biex\b|Invoke-Expression|\beval\b|base64\s+(?:-d|--decode)\s*\|/i, () => t('It runs code it downloads or builds.')],
  [/\bsudo\b|\bsu\s+-|-Verb\s+RunAs/i, () => t('It asks for administrator rights.')],
  [/\brm\s+-[a-z]*r|Remove-Item[^\n]*-Recurse|\bdd\s+if=|\bmkfs|\bformat\s+[a-z]:|\bshred\b/i, () => t('It deletes or overwrites files.')],
  [/\b(?:chmod|chown)\s+-R\b/i, () => t('It changes permissions of many files.')],
  [
    /\.ssh\b|authorized_keys|\bcrontab\b|systemctl\s+(?:--user\s+)?enable|\.(?:bash|zsh)rc\b|\.profile\b|CurrentVersion\\Run|\\Startup\\/i,
    () => t('It changes what starts on its own or who can log in.'),
  ],
  [/\bcurl\b[^\n]*(?:\s-d\s*@|--data[\w-]*\s+@|\s-T\s|--upload-file|\s-F\s)|\bscp\b|\bnc\s|\bftp\b|-InFile\b/i, () => t('It sends files somewhere else.')],
  [/\.gnupg|\.env\b|id_(?:rsa|ed25519)|\.aws[\\/]credentials|\.netrc|\.git-credentials/i, () => t('It reads keys or secrets.')],
  [/\bshutdown\b|\breboot\b|\bpoweroff\b|Restart-Computer|Stop-Computer/i, () => t('It restarts or shuts down the computer.')],
]
const risksOf = (cmd: string): string[] => RISKS.filter(([re]) => re.test(cmd)).map(([, say]) => say())

const OS_NAME: Record<string, string> = { linux: 'Linux', windows: 'Windows', darwin: 'macOS' } // i18n-ignore product names

export function mountAiPanel(aside: HTMLElement, host: AiHost): AiPanel {
  let turns: Turn[] = []
  let providerId: ProviderId = 'paste'
  let model = ''
  let key = ''
  let site = SITES[0].name
  // Whether a chat site is asked with the person's account there, and how it is otherwise.
  let own = false
  let ways: Record<string, Way> = {}
  let autoSend = true
  const on: Record<SourceId, boolean> = { ...SOURCE_DEFAULTS }
  let computers: ShellAgent[] = []
  // The computer picked, by agent id (two computers can share a name), kept while it is away.
  // Until the person picks, it is the only one in the room.
  let wanted = { id: '', name: '' }
  let picked = false
  let stopWatch: (() => Promise<void>) | null = null
  let watching: string | null = null
  let answering: AbortController | null = null
  const runs = new Set<AbortController>()
  let chromeState: Awaited<ReturnType<typeof onDevice>> = 'unavailable'
  let loaded: Promise<void> | null = null
  let extension: Extension | null = null
  // The page as the chat site last read it, to send it again only once it changed.
  let pageSent = ''

  const current = (): Preset => preset(providerId)
  const siteOf = (name: string) => SITES.find((x) => x.name === name) ?? SITES[0]
  const drives = (name: string): string | null => {
    const id = siteOf(name).drive
    return id && extension?.sites.includes(id) ? id : null
  }
  const wayOf = (name: string): Way => (own ? 'own' : (ways[siteOf(name).drive ?? ''] ?? 'own'))

  // ---------- the frame ----------

  const providerBtn = button('', () => showSetup(), 'ghost small ai-provider', t('How it answers'))
  const head = el('div', { class: 'ai-head' }, [
    el('h2', { class: 'ai-title' }, [icon(BotMessageSquare), t('AI')]),
    providerBtn,
    el('span', { class: 'spacer' }),
    button(icon(MessageSquarePlus), () => newChat(), 'icon sm', t('New chat')),
    button(icon(X), () => host.close(), 'icon sm', t('Close the AI panel')),
  ])

  const pick = el('select', { class: 'ai-computer', 'aria-label': t('Computer to run commands on') }) as HTMLSelectElement
  const pickNote = el('span', { class: 'muted small ai-computer-note' })
  const machine = el('div', { class: 'ai-machine' }, [
    el('label', { class: 'row tight' }, [icon(SquareTerminal), el('span', { class: 'small', text: t('Runs on') }), pick]),
    pickNote,
  ])

  const log = el('div', { class: 'ai-log', role: 'log', 'aria-label': t('Conversation') })
  // On Windows urletc.exe opens this chat in a browser window with the extension in it
  // (scripts/term-ai.mjs), which no program can add to the person's own browser.
  const appHint = (): HTMLElement[] =>
    extension || !/Windows/.test(navigator.userAgent)
      ? []
      : [
          el('p', { class: 'muted small' }, [
            t('To have ChatGPT answer here with nothing to paste, use the urletc app: Open AI chat, in the menu of its icon by the clock.'),
            ' ',
            el('a', { href: '#/t/download', text: t('Download App') }),
          ]),
        ]
  const introHint = el('div')
  const intro = el('div', { class: 'ai-intro' }, [
    el('p', { text: t('Ask about anything on this page. The cards, the room and its computers go with each message, so there is nothing to copy.') }),
    el('p', { class: 'muted small', text: t('Pick a computer above to let it propose commands: each one runs only when you press Run, and its output comes back to it.') }),
    introHint,
  ])

  const sources = el('div', { class: 'ai-sources', role: 'group', 'aria-label': t('What it reads') })
  const input = el('textarea', { rows: '2', class: 'ai-input', placeholder: t('Ask something…'), 'aria-label': t('Message to the AI') }) as HTMLTextAreaElement
  const sendBtn = button([icon(Play), t('Send')], () => (answering ? answering.abort() : void send(input.value)), 'primary small ai-send')
  const auto = el('input', { type: 'checkbox' }) as HTMLInputElement
  auto.addEventListener('change', () => {
    autoSend = auto.checked
    void setItem('ai-autosend', autoSend)
  })
  const foot = el('p', { class: 'muted small ai-foot' })
  const compose = el('div', { class: 'ai-compose' }, [
    sources,
    input,
    el('div', { class: 'row ai-bar' }, [
      el('label', { class: 'row tight small', title: t("A command's output goes back to the AI as soon as it ends") }, [auto, el('span', { text: t('Send results back') })]),
      button([icon(Eye), t('What is sent')], () => void peek(), 'ghost small'),
      el('span', { class: 'spacer' }),
      sendBtn,
    ]),
    foot,
  ])
  const chat = el('div', { class: 'ai-chat' }, [machine, log, compose])
  const setup = el('div', { class: 'ai-setup hidden' })
  aside.append(head, chat, setup)

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      if (!answering) void send(input.value)
    }
  })

  const save = () =>
    void setItem(
      CHAT_KEY,
      turns.slice(-MAX_TURNS).map((x) => ({ ...x, text: x.text.slice(0, MAX_TURN_CHARS) })),
    ).catch(() => {})

  const setBusy = (busy: boolean) => {
    setLabel(sendBtn, busy ? [icon(Square), t('Stop')] : [icon(Play), t('Send')])
    sendBtn.title = busy ? t('Stop the answer') : ''
    aside.classList.toggle('ai-busy', busy)
  }

  const refreshHead = () => {
    const p = current()
    setLabel(providerBtn, [icon(Settings2), p.kind === 'paste' ? site : `${p.name}${model ? ` · ${model}` : ''}`])
    const where = () => {
      if (p.local || p.kind === 'chrome') return t('Answered on this computer.')
      if (p.kind !== 'paste') return t('Goes to {name} with your key, under its terms.', { name: p.name })
      if (!drives(site)) return t('Goes to {site} only when you paste it there.', { site })
      const way = wayOf(site)
      if (way === 'private') return t('Asked in {site}, in a private window without your account.', { site })
      if (way === 'unsaved') return t('Asked in {site}, in a temporary chat that stays out of your history there.', { site })
      return t('Asked in {site}, with your account there if you are signed in.', { site })
    }
    foot.textContent = `${where()} ${t('Room codes, links that carry a key, passwords and keys are left out.')}`
  }

  // ---------- what it reads ----------

  const SOURCE_LABEL: Record<SourceId, () => string> = {
    cards: () => t('Cards'),
    people: () => t('Room'),
    computers: () => t('Computers'),
    nearby: () => t('Nearby messages'),
    clipboard: () => t('Clipboard'),
    history: () => t('Clipboard history'),
    terminals: () => t('Terminal screens'),
  }
  const SOURCE_TITLE: Record<SourceId, () => string> = {
    cards: () => t('The tool cards, files and messages in the feed'),
    people: () => t('The kind of room and the names in it, never its code'),
    computers: () => t("The computers in the room's Shells, by name and system"),
    nearby: () => t('Messages from people nearby or online, who are not in your room'),
    clipboard: () => t('What is on the clipboard when you send'),
    history: () => t("The Clipboard tool's history on this device"),
    terminals: () => t('What the terminals open in this page show'),
  }
  const counts = (): Partial<Record<SourceId, number>> => {
    const feed = host.feed()
    const nearby = feed.filter((f) => f.kind === 'message' && (f.tier === 'nearby' || f.tier === 'presence')).length
    return { cards: feed.length - nearby, computers: computers.length, nearby, terminals: openScreens.size }
  }
  const renderSources = () => {
    const n = counts()
    sources.replaceChildren(
      ...(Object.keys(SOURCE_DEFAULTS) as SourceId[])
        // Nothing to switch on: a chip for no nearby messages or no open terminal is noise.
        .filter((id) => !((id === 'nearby' || id === 'terminals') && !n[id] && !on[id]))
        .map((id) => {
          const b = button(
            [SOURCE_LABEL[id](), ...(n[id] !== undefined ? [el('span', { class: 'ai-count', text: String(n[id]) })] : [])],
            () => {
              on[id] = !on[id]
              void setItem('ai-sources', on)
              renderSources()
            },
            `ai-chip${on[id] ? ' on' : ''}`,
            SOURCE_TITLE[id](),
          )
          b.setAttribute('aria-pressed', String(on[id]))
          b.dataset.source = id
          return b
        }),
    )
  }
  // The panel lives as long as the page, so these are never stopped.
  let sourcesTimer = 0
  host.watchFeed(() => {
    clearTimeout(sourcesTimer)
    sourcesTimer = window.setTimeout(renderSources, 300)
  })

  /** The page as tagged blocks, newest cards first within the budget. `clipboard` was read
   *  inside the click that sent, where every browser allows it. */
  const gather = async (budget: number, clipboard: Promise<string | null> | null): Promise<{ text: string; hidden: number }> => {
    const codes = host.codes()
    let hidden = 0
    const clean = (s: string) => {
      const r = redact(s, codes, key ? [key] : [])
      hidden += r.hidden
      return r.text
    }
    const fixed: Section[] = [{ tag: 'page', body: pageLine() }]
    if (on.people) fixed.push({ tag: 'room', body: clean(host.people()) })
    if (on.computers && computers.length)
      fixed.push({
        tag: 'computers',
        body: computers
          .map((c) => `${shownName(c)} (${OS_NAME[c.os] ?? c.os}${c.ask ? ', asks before each device' : ''}${c.pw ? ', password' : ''})${c.id === wanted.id ? ' [selected]' : ''}`)
          .join('\n'),
      })
    if (on.clipboard && clipboard) {
      const text = await clipboard
      if (text?.trim()) fixed.push({ tag: 'clipboard', body: clean(clip(text, 4000)) })
    }
    if (on.history) {
      const { loadHistory } = await import('../../tools/clipboard/history')
      const items = (await loadHistory().catch(() => [])).filter((h) => h.kind !== 'image').slice(0, 20)
      if (items.length) fixed.push({ tag: 'clipboard_history', body: clean(items.map((h) => `- ${new Date(h.ts).toISOString()}: ${clip(h.text, 400)}`).join('\n')) })
    }
    if (on.terminals) for (const s of openScreens) fixed.push({ tag: 'terminal', attrs: { computer: s.name }, body: clean(clip(stripAnsi(s.read()), 6000)) })
    let room = budget - fixed.reduce((n, s) => n + s.body.length + 40, 0)
    const feed: string[] = []
    let left = 0
    if (on.cards || on.nearby) {
      const items = host.feed()
      for (let i = items.length - 1; i >= 0; i--) {
        const f = items[i]
        let s: Section | null = null
        if (f.kind === 'line') s = on.cards ? { tag: 'line', body: f.text } : null
        else if (f.kind === 'message') {
          const third = f.tier === 'nearby' || f.tier === 'presence'
          if (third ? on.nearby : on.cards) s = { tag: 'message', attrs: { from: f.from, ...(f.tier ? { where: f.tier } : {}) }, body: f.text }
        } else if (on.cards) {
          let body = f.text
          if (f.read) body = (await Promise.resolve(f.read()).catch(() => null)) ?? ''
          else if (f.body) body = readCard(f.body)
          if (body.trim()) s = { tag: 'card', attrs: { title: f.title }, body: clip(body, 4000) }
        }
        if (!s) continue
        const text = wrap({ ...s, body: clean(s.body) })
        if (text.length > room) {
          left = i + 1
          break
        }
        room -= text.length
        feed.unshift(text)
      }
    }
    const out = fixed.map((s) => wrap(s))
    if (left) out.push(`<note>${left} older feed items were left out for length.</note>`)
    out.push(...feed)
    return { text: out.join('\n\n'), hidden }
  }

  const pageLine = (): string => {
    const ua = (navigator as { userAgentData?: { platform?: string; brands?: { brand: string; version: string }[] } }).userAgentData
    const browser = ua?.brands?.find((b) => !/Not.?A.?Brand|Chromium/i.test(b.brand)) ?? ua?.brands?.[0]
    const device = ua ? `${browser ? `${browser.brand} ${browser.version}` : 'browser'} on ${ua.platform ?? 'unknown'}` : navigator.userAgent
    const installed = matchMedia('(display-mode: standalone)').matches ? 'installed app' : 'browser tab'
    return `urletc in a ${installed}; ${device}; ${innerWidth}x${innerHeight}; ${navigator.onLine ? 'online' : 'offline'}.`
  }

  const selected = (): ShellAgent | null => computers.find((c) => c.id === wanted.id) ?? null
  /** The name, with the id's start when another computer in the room has the same name. */
  const shownName = (c: ShellAgent) => (computers.some((x) => x !== c && x.name === c.name) ? `${c.name} · ${c.id.slice(0, 8)}` : c.name)

  const buildSystem = async (clipboard: Promise<string | null> | null) => {
    const p = current()
    const ctx = await gather(p.budget, clipboard)
    const c = selected()
    return {
      page: ctx.text,
      system: systemPrompt({ computer: c ? { name: c.name, os: c.os } : null, computers, sections: ctx.text, now: new Date() }),
      hidden: ctx.hidden,
    }
  }

  const peek = async () => {
    const clipboard = on.clipboard ? navigator.clipboard.readText().catch(() => null) : null
    const { system, hidden } = await buildSystem(clipboard)
    const m = openModal(t('What is sent'), { cls: 'modal ai-peek' })
    m.box.append(
      el('div', { class: 'row' }, [el('h3', { text: t('What is sent') }), el('span', { class: 'spacer' }), button(t('Close'), m.close, 'ghost small')]),
      el('p', {
        class: 'muted small',
        text: hidden
          ? tp(
              hidden,
              'With each message, before the conversation. {n} code, link or secret was replaced by a note.',
              'With each message, before the conversation. {n} codes, links or secrets were replaced by a note.',
            )
          : t('With each message, before the conversation.'),
      }),
      el('pre', { class: 'ai-peek-text', text: system }),
    )
    m.box.querySelector('button')?.focus()
  }

  // ---------- computers ----------

  const renderPick = () => {
    const code = host.room.code()
    const offline = host.offline()
    pick.replaceChildren(el('option', { value: '', text: t('None') }), ...computers.map((c) => el('option', { value: c.id, text: `${shownName(c)} (${OS_NAME[c.os] ?? c.os})` })))
    if (wanted.id && !selected()) pick.append(el('option', { value: wanted.id, text: t('{name} (not connected)', { name: wanted.name }) }))
    pick.value = wanted.id
    pick.disabled = !code || offline
    pickNote.textContent = offline
      ? t('Rooms are off on this device.')
      : !code
        ? t('Join the room your computer is in to run commands on it.')
        : !computers.length
          ? t('No computer with urletc in this room yet.')
          : ''
  }
  // Each command block's Run names the computer, and warns when it was written for another
  // system.
  const relabels = new WeakMap<HTMLElement, () => void>()
  const relabelAll = () => log.querySelectorAll<HTMLElement>('.ai-cmd').forEach((n) => relabels.get(n)?.())
  pick.addEventListener('change', () => {
    const c = computers.find((x) => x.id === pick.value)
    if (c) wanted = { id: c.id, name: c.name }
    else if (pick.value !== wanted.id) wanted = { id: '', name: '' }
    picked = true
    void setItem('ai-computer', wanted)
    renderPick()
    renderSources()
    relabelAll()
  })
  const watchRoom = (code: string | null) => {
    if (code === watching) return
    void stopWatch?.()
    stopWatch = null
    watching = code
    computers = []
    if (code && !host.offline())
      stopWatch = watchShells(code, host.relayOnly, (list) => {
        computers = list
        if (!picked) wanted = list.length === 1 ? { id: list[0].id, name: list[0].name } : { id: '', name: '' }
        renderPick()
        renderSources()
        relabelAll()
      })
    renderPick()
    renderSources()
  }
  host.room.subscribe((code) => {
    if (!aside.classList.contains('hidden')) watchRoom(code)
  })

  // ---------- the conversation ----------

  const whoAnswered = (x: Turn) => x.via || t('AI')

  const renderTurn = (x: Turn, i: number): HTMLElement => {
    if (x.role === 'user') return el('div', { class: 'ai-turn ai-user' }, [el('div', { class: 'bubble', text: x.text })])
    if (x.role === 'result') return resultNode(x)
    const node = el('div', { class: 'ai-turn ai-assistant' })
    fillAnswer(node, x, i === turns.length - 1 && !!answering)
    return node
  }

  const fillAnswer = (node: HTMLElement, x: Turn, streaming: boolean, waiting = t('Thinking…')) => {
    const body: HTMLElement[] = [el('div', { class: 'ai-who small muted', text: whoAnswered(x) })]
    for (const p of parts(x.text)) {
      if (p.kind === 'text') body.push(prose(p.text))
      else body.push(codeBlock(p.lang, p.code, p.closed && !streaming))
    }
    if (streaming && !x.text) body.push(el('p', { class: 'muted small' }, waitingText(waiting)))
    node.replaceChildren(...body)
  }

  /** A fenced block: a command with Run on the picked computer, or code to copy. */
  const codeBlock = (lang: string, code: string, ready: boolean): HTMLElement => {
    const family = commandFamily(lang)
    if (!family || !ready) {
      const pre = el('pre', { class: 'ai-code', text: code })
      return el('div', { class: 'ai-block' }, [pre, ...(ready ? [button(icon(Copy), () => copy(code), 'icon sm ai-copy', t('Copy'))] : [])])
    }
    const text = commandText(lang, code)
    const box = el('textarea', {
      class: 'ai-cmd-text',
      rows: String(Math.min(12, text.split('\n').length)),
      spellcheck: 'false',
      autocapitalize: 'none',
      'aria-label': t('Command'),
    }) as HTMLTextAreaElement
    box.value = text
    const warn = el('p', { class: 'ai-warn small hidden', role: 'alert' })
    let armed = false
    const run = button(
      [icon(Play), t('Run')],
      () => {
        const c = selected()
        if (!c) {
          toast(t('Pick the computer to run it on, above the chat.'))
          pick.focus()
          return
        }
        const cmd = box.value.trim()
        if (!cmd) return
        const risks = risksOf(cmd)
        if (risks.length && !armed) {
          armed = true
          warn.textContent = `${risks.join(' ')} ${t('Read it, then press Run anyway.')}`
          warn.classList.remove('hidden')
          setLabel(run, [icon(Play), t('Run anyway')])
          return
        }
        armed = false
        warn.classList.add('hidden')
        setLabel(run, [icon(Play), t('Run on {name}', { name: c.name })])
        void runOn(c, cmd)
      },
      'primary small ai-run',
    )
    const other = el('p', { class: 'ai-warn small hidden' })
    const label = () => {
      const c = selected()
      if (!armed) setLabel(run, [icon(Play), c ? t('Run on {name}', { name: c.name }) : t('Run')])
      const mismatch = !!c && family !== 'any' && (family === 'windows') !== (c.os === 'windows')
      other.textContent = c && mismatch ? t('Written for {shell}; {name} runs {os}.', { shell: lang, name: c.name, os: OS_NAME[c.os] ?? c.os }) : ''
      other.classList.toggle('hidden', !mismatch)
    }
    label()
    box.addEventListener('input', () => {
      armed = false
      warn.classList.add('hidden')
      label()
    })
    const node = el('div', { class: 'ai-cmd' }, [
      box,
      other,
      warn,
      el('div', { class: 'row tight ai-cmd-bar' }, [run, button(icon(Copy), () => copy(box.value), 'icon sm', t('Copy'))]),
    ])
    relabels.set(node, label)
    return node
  }

  const copy = (text: string) =>
    navigator.clipboard.writeText(text).then(
      () => toast(t('Copied')),
      () => toast(t('Copy blocked')),
    )

  const resultNode = (x: Turn, live?: { pre: HTMLElement; status: HTMLElement; actions: HTMLElement }): HTMLElement => {
    const pre = live?.pre ?? el('pre', { class: 'ai-out', text: stripAnsi(x.text) })
    const status = live?.status ?? el('span', { class: 'small', text: resultLine(x) })
    const details = el('details', { class: 'ai-result-body' }, [el('summary', {}, [el('code', { text: (x.command ?? '').split('\n')[0].slice(0, 120) })]), pre])
    if (live || x.text.length < 2000) details.setAttribute('open', '')
    return el('div', { class: 'ai-turn ai-result' }, [
      el('div', { class: 'row tight ai-result-head' }, [icon(SquareTerminal), status, el('span', { class: 'spacer' }), ...(live ? [live.actions] : [])]),
      details,
    ])
  }
  const resultLine = (x: Turn): string => {
    const secs = ((x.ms ?? 0) / 1000).toFixed(1)
    if (x.end === 'exit') return t('{name}: exit {code} · {s} s', { name: x.computer ?? '', code: x.exit ?? '?', s: secs })
    return `${x.computer ?? ''}: ${x.reason || x.end || ''}`
  }

  const renderAll = () => {
    log.replaceChildren(...(turns.length ? turns.map(renderTurn) : [intro]))
    log.scrollTop = log.scrollHeight
  }

  const atBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 40
  const append = (node: HTMLElement) => {
    intro.remove()
    const stick = atBottom()
    log.append(node)
    if (stick) log.scrollTop = log.scrollHeight
    return node
  }

  const errorNode = (message: string, ...fixes: Array<[label: string, fix: (node: HTMLElement) => void]>) => {
    const node = el('div', { class: 'ai-error', role: 'alert' }, [el('span', { text: message }), ...fixes.map(([label, fix]) => button(label, () => fix(node), 'ghost small'))])
    return append(node)
  }

  // ---------- running a command ----------

  const askPassword = (where: HTMLElement, name: string, wrong: boolean): Promise<string | null> =>
    new Promise((resolve) => {
      const field = el('input', {
        class: 'full',
        autocomplete: 'off',
        autocapitalize: 'none',
        spellcheck: 'false',
        'aria-label': t('Password for {name}', { name }),
      }) as HTMLInputElement
      const form = el('form', { class: 'ai-pw row tight' }, [
        el('span', { class: 'small', text: wrong ? t('Wrong password. Password for {name}:', { name }) : t('Password for {name}:', { name }) }),
        field,
        el('button', { type: 'submit', class: 'primary small', text: t('Connect') }),
        button(t('Cancel'), () => done(null), 'ghost small'),
      ])
      const done = (v: string | null) => {
        form.remove()
        resolve(v)
      }
      form.addEventListener('submit', (e) => {
        e.preventDefault()
        done(field.value)
      })
      where.append(form)
      field.focus()
    })

  const runOn = async (c: ShellAgent, command: string) => {
    const code = host.room.code()
    if (!code) return void toast(t('Join the room your computer is in to run commands on it.'))
    const ctrl = new AbortController()
    runs.add(ctrl)
    const pre = el('pre', { class: 'ai-out' })
    const status = el('span', { class: 'small' }, waitingText(t('Connecting to {name}…', { name: c.name })))
    const stop = button([icon(Square), t('Stop')], () => ctrl.abort(), 'ghost small')
    const actions = el('div', { class: 'row tight' }, [stop])
    const shell: Turn = { role: 'result', text: '', ts: Date.now(), computer: c.name, os: c.os, command }
    const node = append(resultNode(shell, { pre, status, actions }))
    let shown = 0
    const { runCommand } = await import('../../term/run')
    const r = await runCommand(code, c.id, command, {
      relayOnly: host.relayOnly,
      signal: ctrl.signal,
      timeout: RUN_TIMEOUT,
      password: (name, wrong) => askPassword(node, name, wrong),
      onWait: (mark) => status.replaceChildren(...waitingText(t('Waiting for someone at {name} to allow this device. It shows there as {mark}...', { name: c.name, mark }))),
      onRunning: () => status.replaceChildren(...waitingText(t('Running on {name}…', { name: c.name }))),
      onOutput: (s) => {
        if (shown > SHOWN_OUTPUT) return
        const stick = atBottom()
        pre.append(stripAnsi(s))
        shown += s.length
        if (stick) log.scrollTop = log.scrollHeight
      },
    })
    runs.delete(ctrl)
    stop.remove()
    const x: Turn = { ...shell, text: r.output, exit: r.exitCode, end: r.end, ms: r.ms, reason: r.reason }
    status.textContent = resultLine(x)
    pre.textContent = stripAnsi(r.output)
    // It never ran: nothing for the model to read.
    if (r.end === 'in-use') {
      const s = screenOf(code, c.id)
      if (s)
        actions.append(
          button(
            t('Type it into the terminal'),
            () => {
              s.type(`${command}\r`)
              toast(t('Typed into the terminal on {name}', { name: c.name }))
            },
            'ghost small',
          ),
        )
      return
    }
    if (r.end === 'not-found' || r.end === 'too-long' || r.end === 'offline' || (r.end === 'stopped' && !r.output && r.ms < 1000)) return
    turns.push(x)
    save()
    if (autoSend && !runs.size) void sendBack()
  }

  /** The results since the last answer, back to the model, or onto the clipboard for a chat
   *  site. */
  const sendBack = async () => {
    const p = current()
    if (answering) return
    if (p.kind === 'paste' && !drives(site)) {
      const text = pending().join('\n\n')
      if (!text) return
      try {
        await navigator.clipboard.writeText(text)
        toast(t('Result copied. Paste it into {site}.', { site }))
      } catch {
        toast(t('Copy blocked'))
      }
      pasteBox(text)
      return
    }
    await send('')
  }

  // ---------- sending ----------

  const resultWire = (x: Turn): string => {
    const r = redact(stripAnsi(x.text), host.codes(), key ? [key] : [])
    const attrs: Record<string, string> = {
      computer: x.computer ?? '',
      os: x.os ?? '',
      ...(x.end === 'exit' ? { exit: String(x.exit ?? '') } : { ended: x.end ?? '' }),
      ms: String(x.ms ?? 0),
    }
    const cmd = redact(x.command ?? '', host.codes(), key ? [key] : []).text
    return wrap({ tag: 'command_output', attrs, body: `$ ${cmd}\n${clip(r.text, OUTPUT_TO_MODEL)}${x.reason && x.end !== 'exit' ? `\n(${x.reason})` : ''}` })
  }
  const wire = (budget = WIRE_BUDGET): Msg[] => {
    const out: Msg[] = []
    let room = budget
    for (let i = turns.length - 1; i >= 0; i--) {
      const x = turns[i]
      const content = x.role === 'result' ? resultWire(x) : x.text
      if (content.length > room && out.length) break
      room -= content.length
      out.unshift({ role: x.role === 'assistant' ? 'assistant' : 'user', content })
    }
    while (out[0]?.role === 'assistant') out.shift()
    return out
  }
  /** Turns after the last answer, as sent to a chat site. */
  const pending = (): string[] => {
    const out: string[] = []
    for (let i = turns.length - 1; i >= 0 && turns[i].role !== 'assistant'; i--) out.unshift(turns[i].role === 'result' ? resultWire(turns[i]) : turns[i].text)
    return out
  }

  /** What a chat site is sent, which keeps a conversation of its own: everything when it has
   *  not seen this one (`fresh`), and otherwise only what is new. */
  const sitePrompt = async (clipboard: Promise<string | null> | null, fresh: boolean): Promise<{ prompt: string; page: string }> => {
    const body = pending().join('\n\n')
    const { system, page } = await buildSystem(clipboard)
    if (!fresh) return { prompt: page === pageSent ? body : `The page changed. It now reads:\n\n${page}\n\n---\n\n${body}`, page }
    const earlier = wire(SITE_WIRE_BUDGET).slice(0, -pending().length)
    const before = earlier.length ? `The conversation so far:\n\n${earlier.map((m) => wrap({ tag: m.role, body: m.content })).join('\n\n')}\n\n---\n\n` : ''
    return { prompt: `${system}\n\n---\n\n${before}${body}`, page }
  }
  /** Whether the site holds this conversation: it gave the last answer. */
  const known = () => [...turns].reverse().find((x) => x.role === 'assistant')?.via === site

  const send = async (text: string) => {
    if (answering) return
    const p = current()
    if (p.needsKey && !key) return showSetup()
    // Read inside the click: Firefox and Safari allow the clipboard nowhere else.
    const clipboard = on.clipboard ? navigator.clipboard.readText().catch(() => null) : null
    const q = text.trim()
    if (q) {
      turns.push({ role: 'user', text: q, ts: Date.now() })
      append(renderTurn(turns[turns.length - 1], turns.length - 1))
      input.value = ''
      save()
    }
    if (!turns.length || turns[turns.length - 1].role === 'assistant') return
    const drive = p.kind === 'paste' ? drives(site) : null
    if (p.kind === 'paste' && !drive) return pasteSend(clipboard)

    const ctrl = new AbortController()
    answering = ctrl
    setBusy(true)
    // A command can finish while this answer streams (its Run shows once the block closes,
    // or it came from an earlier answer). Its result is pushed meanwhile, so the answer goes
    // in at the place it started, ahead of those results, which then count as new.
    const at = turns.length
    const x: Turn = { role: 'assistant', text: '', ts: Date.now(), via: drive ? site : model ? `${p.name} · ${model}` : p.name }
    const node = append(el('div', { class: 'ai-turn ai-assistant' }))
    let waiting = drive
      ? wayOf(site) === 'private'
        ? t('Asking {site}, in a private window…', { site })
        : t('Asking {site}, in a tab beside this one…', { site })
      : t('Thinking…')
    fillAnswer(node, x, true, waiting)
    let frame = 0
    const paint = () => {
      frame = 0
      const stick = atBottom()
      fillAnswer(node, x, true, waiting)
      if (stick) log.scrollTop = log.scrollHeight
    }
    try {
      if (drive) {
        const ask = async (fresh: boolean) => {
          const { prompt, page } = await sitePrompt(clipboard, fresh)
          const onSent = () => {
            waiting = t('Thinking…')
            paint()
          }
          for await (const reply of askSite({ site: drive, prompt, fresh, own, signal: ctrl.signal, onSent })) {
            x.text = reply
            if (!frame) frame = requestAnimationFrame(paint)
          }
          pageSent = page
        }
        const fresh = !known()
        try {
          await ask(fresh)
        } catch (e) {
          // Its tab was closed, or shows another conversation: a new one, told this one.
          if (fresh || !(e instanceof SiteError) || e.code !== 'lost') throw e
          await ask(true)
        }
        return
      }
      const { system } = await buildSystem(clipboard)
      if (!model && p.kind !== 'chrome') {
        model = (await listModels(p, key))[0] ?? ''
        if (!model) throw new ProviderError(t('{name} lists no model. Pick one in the settings.', { name: p.name }))
        void setItem(`ai-model:${p.id}`, model)
        x.via = `${p.name} · ${model}`
        refreshHead()
      }
      for await (const s of stream({ preset: p, key, model, system, messages: wire(), signal: ctrl.signal })) {
        x.text += s
        if (!frame) frame = requestAnimationFrame(paint)
      }
    } catch (e) {
      const err = e as Error
      if (err.name !== 'AbortError') {
        cancelAnimationFrame(frame)
        if (!x.text) node.remove()
        if (err instanceof SiteError)
          errorNode(
            siteErrorText(err.code, site),
            ...(drive && err.code !== 'reload' ? [[t('Show {site}', { site }), () => showSite(drive)] as [string, () => void]] : []),
            err.code === 'reload'
              ? [t('Reload'), () => location.reload()]
              : [
                  t('Ask again'),
                  (node) => {
                    node.remove()
                    void send('')
                  },
                ],
          )
        else if (err instanceof ProviderError) errorNode(err.message, [t('Settings'), () => showSetup()])
        else errorNode(t('The answer failed: {error}', { error: err.message }))
      }
    } finally {
      cancelAnimationFrame(frame)
      answering = null
      setBusy(false)
      if (x.text) {
        if (ctrl.signal.aborted) x.text += `\n\n${t('(stopped)')}`
        turns.splice(at, 0, x)
        save()
        fillAnswer(node, x, false)
      } else if (ctrl.signal.aborted) node.remove()
      if (atBottom()) log.scrollTop = log.scrollHeight
      if (x.text && !ctrl.signal.aborted && autoSend && !runs.size && turns[turns.length - 1]?.role === 'result') void sendBack()
    }
  }

  // ---------- copy and paste with a chat site ----------

  const pasteSend = async (clipboard: Promise<string | null> | null) => {
    const s = siteOf(site)
    const first = !known()
    const prompt = first ? (await sitePrompt(clipboard, true)).prompt : pending().join('\n\n')
    let copied = true
    try {
      await navigator.clipboard.writeText(prompt)
    } catch {
      copied = false
    }
    toast(copied ? t('Copied. Paste it into {site}.', { site: s.name }) : t('Copy blocked'))
    pasteBox(prompt, first ? siteTarget(s, prompt) : { href: s.home, filled: false }, copied)
  }

  /** Where a chat site's reply is pasted, and a way to open the site. */
  const pasteBox = (prompt: string, target = { href: siteOf(site).home, filled: false }, copied = true) => {
    log.querySelector('.ai-paste')?.remove()
    const area = el('textarea', { rows: '3', placeholder: t('Paste the reply here'), 'aria-label': t('Reply from {site}', { site }) }) as HTMLTextAreaElement
    const add = (text: string) => {
      const reply = text.trim()
      if (!reply) return
      box.remove()
      turns.push({ role: 'assistant', text: reply, ts: Date.now(), via: site })
      save()
      append(renderTurn(turns[turns.length - 1], turns.length - 1))
    }
    area.addEventListener('paste', (e) => {
      const text = e.clipboardData?.getData('text/plain') ?? ''
      if (text.trim()) {
        e.preventDefault()
        add(text)
      }
    })
    // A link, so the browser's own menu can open it in a private window.
    const open = el('a', { class: 'ai-open', href: target.href, target: '_blank', rel: 'noopener noreferrer', text: t('Open {site}', { site }) })
    const box = el('div', { class: 'ai-paste stack' }, [
      el('p', {
        class: 'small',
        text: target.filled
          ? t('Opening {site} fills it in.', { site })
          : copied
            ? t('It is on the clipboard: paste it into {site}, then paste its reply below.', { site })
            : t('Copy it into {site}, then paste its reply below.', { site }),
      }),
      ...(copied ? [] : [el('pre', { class: 'ai-peek-text', text: prompt })]),
      el('div', { class: 'row tight' }, [open, button(icon(Copy), () => copy(prompt), 'icon sm', t('Copy again'))]),
      area,
      el('div', { class: 'row tight' }, [button(t('Add the reply'), () => add(area.value), 'primary small')]),
    ])
    append(box)
    area.focus()
  }

  // ---------- setup ----------

  const showSetup = () => {
    void (async () => {
      ;[chromeState, extension] = await Promise.all([onDevice(), findExtension()])
      if (extension) ways = await findWays()
      const keys = Object.fromEntries(await Promise.all(PRESETS.filter((p) => p.needsKey).map(async (p) => [p.id, (await getItem<string>(`ai-key:${p.id}`)) ?? ''] as const)))
      const p0 = current()
      let choice: ProviderId = p0.kind !== 'paste' ? p0.id : ADVANCED[0].id
      const list = el('div', { class: 'ai-presets', role: 'radiogroup', 'aria-label': t('API key or local model') })
      const detail = el('div', { class: 'stack ai-preset-detail' })
      const renderList = () =>
        list.replaceChildren(
          ...ADVANCED.filter((p) => p.id !== 'chrome' || chromeState !== 'unavailable').map((p) => {
            const radio = el('input', { type: 'radio', name: 'ai-provider', value: p.id }) as HTMLInputElement
            radio.checked = p.id === choice
            radio.addEventListener('change', () => {
              choice = p.id
              renderDetail()
            })
            return el('label', { class: 'ai-preset' }, [
              radio,
              el('span', { class: 'stack tight' }, [el('strong', { text: p.name }), ...(keys[p.id] ? [el('span', { class: 'muted small', text: t('Key saved') })] : [])]),
            ])
          }),
        )
      const renderDetail = () => {
        const p = preset(choice)
        const parts: HTMLElement[] = [el('p', { class: 'small', text: p.note() })]
        let keyField: HTMLInputElement | null = null
        let modelField: HTMLInputElement | null = null
        if (p.needsKey) {
          keyField = el('input', {
            type: 'password',
            class: 'full',
            autocomplete: 'off',
            spellcheck: 'false',
            placeholder: keys[p.id] ? t('Saved. Type a new one to replace it.') : t('Paste the key'),
            'aria-label': t('API key'),
          }) as HTMLInputElement
          parts.push(
            el('label', { class: 'stack tight' }, [el('span', { class: 'small', text: t('API key') }), keyField]),
            el('div', { class: 'row tight' }, [
              ...(p.keyUrl ? [el('a', { href: p.keyUrl, target: '_blank', rel: 'noopener noreferrer', class: 'small', text: t('Get a key') })] : []),
              ...(p.id === 'openrouter'
                ? [button(t('Sign in with OpenRouter'), () => void openRouterSignIn(), 'ghost small', t('Makes a key for this browser, with no copying'))]
                : []),
              ...(keys[p.id]
                ? [
                    button(
                      t('Forget the key'),
                      () => {
                        void removeItem(`ai-key:${p.id}`).then(() => {
                          keys[p.id] = ''
                          if (p.id === providerId) key = ''
                          toast(t('Key forgotten'))
                          renderList()
                          renderDetail()
                        })
                      },
                      'ghost small',
                    ),
                  ]
                : []),
            ]),
          )
        }
        if (p.kind === 'openai' || p.kind === 'anthropic') {
          const listId = `ai-models-${p.id}`
          const options = el(
            'datalist',
            { id: listId },
            p.models.map((m) => el('option', { value: m })),
          )
          modelField = el('input', {
            class: 'full',
            list: listId,
            spellcheck: 'false',
            autocapitalize: 'none',
            placeholder: p.model || t('The first it lists'),
            'aria-label': t('Model'),
          }) as HTMLInputElement
          void getItem<string>(`ai-model:${p.id}`).then((m) => {
            if (modelField) modelField.value = m ?? p.model
          })
          const load = button(
            t('List models'),
            () => {
              const k = keyField?.value.trim() || keys[p.id] || ''
              if (p.needsKey && !k) return void toast(t('Paste the key first'))
              load.setAttribute('disabled', '')
              void listModels(p, k)
                .then((ids) => {
                  options.replaceChildren(...ids.map((m) => el('option', { value: m })))
                  toast(tp(ids.length, '{n} model listed', '{n} models listed'))
                  modelField?.focus()
                })
                .catch((e: Error) => toast(e.message))
                .finally(() => load.removeAttribute('disabled'))
            },
            'ghost small',
          )
          parts.push(el('label', { class: 'stack tight' }, [el('span', { class: 'small', text: t('Model') }), el('div', { class: 'ai-model-row' }, [modelField, load]), options]))
        }
        const saveBtn = button(
          t('Use it'),
          () => {
            void (async () => {
              const typed = keyField?.value.trim() ?? ''
              if (p.needsKey && !typed && !keys[p.id]) {
                toast(t('Paste the key first'))
                keyField?.focus()
                return
              }
              if (typed) await setItem(`ai-key:${p.id}`, typed)
              if (modelField) await setItem(`ai-model:${p.id}`, modelField.value.trim())
              await setItem('ai-provider', p.id)
              await choose(p.id)
              hideSetup()
            })()
          },
          'primary small',
        )
        parts.push(
          el('div', { class: 'row tight' }, [saveBtn]),
          el('p', { class: 'muted small', text: t("Keys stay in this browser's encrypted storage and go only to their own provider.") }),
        )
        detail.replaceChildren(...parts)
      }
      renderList()
      renderDetail()
      const sites = el(
        'div',
        { class: 'ai-sites' },
        SITES.map((s) => {
          const b = button(
            [el('strong', { text: s.name }), ...(extension ? [el('span', { class: 'muted small', text: drives(s.name) ? t('Answers here') : t('Copy and paste') })] : [])],
            () => {
              void (async () => {
                site = s.name
                await setItem('ai-site', site)
                await setItem('ai-provider', 'paste')
                await choose('paste')
                hideSetup()
              })()
            },
            'ai-site',
          )
          b.setAttribute('aria-pressed', String(p0.kind === 'paste' && s.name === site))
          b.dataset.site = s.name
          return b
        }),
      )
      const advanced = el('details', { class: 'ai-advanced' }, [
        el('summary', { text: t('Advanced: API key or a model on this computer') }),
        el('div', { class: 'stack' }, [list, detail]),
      ]) as HTMLDetailsElement
      advanced.open = p0.kind !== 'paste'
      const account = el('input', { type: 'checkbox', class: 'ai-own' }) as HTMLInputElement
      account.checked = own
      account.addEventListener('change', () => {
        own = account.checked
        void setItem('ai-own', own)
        refreshHead()
      })
      setup.replaceChildren(
        el('h3', { text: t('Where it answers') }),
        el('p', { class: 'muted small', text: t('Your questions go to this chat site, with what is on this page. No key needed.') }),
        sites,
        ...(extension
          ? [
              el('p', { class: 'muted small', text: t('The urletc extension is on: it asks in a tab of its own and brings the answer here. Your other chats are never read.') }),
              el('label', { class: 'row tight small' }, [account, el('span', { text: t('Use my account there') })]),
              el('p', {
                class: 'muted small',
                text: Object.values(ways).includes('private')
                  ? t('Without it, a private window of its own is used, so nothing reaches your account or its history.')
                  : t(
                      'Without it, ChatGPT opens a temporary chat, which stays out of your history. To use no account at all, on any site, allow the extension in private windows.',
                    ),
              }),
              ...(Object.values(ways).includes('private')
                ? []
                : [
                    el('div', { class: 'row tight' }, [
                      button(t('Allow private windows'), extensionSettings, 'ghost small', t("Opens the extension's page in the browser, where the switch is")),
                    ]),
                  ]),
            ]
          : [el('p', { class: 'muted small', text: t('Each question is copied for you to paste there, and you paste the reply back here.') }), ...appHint()]),
        ...(!extension && EXTENSION_URL
          ? [
              el('p', { class: 'small', text: t('With the urletc extension, Gemini and ChatGPT answer here, with nothing to copy or paste.') }),
              el('div', { class: 'row tight' }, [
                el('a', { class: 'small', href: EXTENSION_URL, target: '_blank', rel: 'noopener noreferrer', text: t('Get the extension') }),
                button(t('Reload once it is added'), () => location.reload(), 'ghost small'),
              ]),
            ]
          : []),
        advanced,
        button(t('Back to the chat'), hideSetup, 'ghost small ai-setup-cancel'),
      )
      setup.classList.remove('hidden')
      chat.classList.add('hidden')
      ;(setup.querySelector('.ai-site[aria-pressed=true], .ai-site') as HTMLElement | null)?.focus()
    })()
  }
  const hideSetup = () => {
    setup.classList.add('hidden')
    chat.classList.remove('hidden')
    input.focus()
  }

  const choose = async (id: ProviderId) => {
    providerId = id
    const p = preset(id)
    key = p.needsKey ? ((await getItem<string>(`ai-key:${id}`)) ?? '') : ''
    model = p.kind === 'openai' || p.kind === 'anthropic' ? ((await getItem<string>(`ai-model:${id}`)) ?? p.model) : ''
    refreshHead()
  }

  const newChat = () => {
    if (turns.length && !confirm(t('Start a new chat? This conversation is deleted.'))) return
    answering?.abort()
    for (const r of runs) r.abort()
    turns = []
    pageSent = ''
    void removeItem(CHAT_KEY)
    renderAll()
    input.focus()
  }

  const load = async () => {
    const [stored, pid, s, mine, a, src, comp] = await Promise.all([
      getItem<Turn[]>(CHAT_KEY),
      getItem<ProviderId>('ai-provider'),
      getItem<string>('ai-site'),
      getItem<boolean>('ai-own'),
      getItem<boolean>('ai-autosend'),
      getItem<Partial<Record<SourceId, boolean>>>('ai-sources'),
      getItem<{ id?: unknown; name?: unknown }>('ai-computer'),
      findExtension().then(async (x) => {
        extension = x
        if (x) ways = await findWays()
      }),
    ])
    turns = Array.isArray(stored) ? stored.filter((x) => x && typeof x.text === 'string' && ['user', 'assistant', 'result'].includes(x.role)) : []
    if (s && SITES.some((x) => x.name === s)) site = s
    own = mine === true
    autoSend = a ?? true
    auto.checked = autoSend
    for (const id of Object.keys(SOURCE_DEFAULTS) as SourceId[]) if (typeof src?.[id] === 'boolean') on[id] = src[id]
    if (typeof comp?.id === 'string' && typeof comp.name === 'string') {
      wanted = { id: comp.id, name: comp.name }
      picked = true
    }
    if (pid && PRESETS.some((p) => p.id === pid)) await choose(pid)
    refreshHead()
    introHint.replaceChildren(...appHint())
    renderAll()
  }

  return {
    open() {
      loaded ??= load()
      void loaded.then(() => {
        watchRoom(host.room.code())
        renderSources()
        if (setup.classList.contains('hidden')) input.focus()
      })
    },
    signedIn(code: string) {
      loaded ??= load()
      void loaded
        .then(() => openRouterKey(code))
        .then(async (k) => {
          await setItem('ai-key:openrouter', k)
          await setItem('ai-provider', 'openrouter')
          await choose('openrouter')
          hideSetup()
          toast(t('Signed in with OpenRouter'))
        })
        .catch((e: Error) => errorNode(e.message, [t('Settings'), () => showSetup()]))
    },
  }
}
