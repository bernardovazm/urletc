import type { ToolContext, ToolModule } from '../shell/registry'
import { commit, sha256 } from 'virtual:term-agent'
import { copyButton, el } from '../shell/ui'

// A page cannot start a shell or read the desktop, so terminal and screen share run as a
// program on the computer being shared (scripts/urletc-term.mjs, ARCHITECTURE 5.8) and the
// browser side mounts only from the watch or control link it prints (src/term/view.ts). This
// card is the way to that program. Windows gets urletc-term.exe, the program inside Node
// (scripts/term-exe.mjs), which opens on a menu when double-clicked; it is a GitHub release
// asset because at 100 MB it would spend this origin's transfer allowance. Linux, and Windows
// with Node, get the single file the build serves from this origin (scripts/term-bundle.mjs).
// scripts/e2e-term.py downloads that file through this card, runs it, and checks every
// command here against the agent's own usage line.

const AGENT = 'urletc-term.mjs'
const EXE = 'urletc-term.exe'
const REPO = 'https://github.com/bernardovazm/urletc'
const EXE_URL = `${REPO}/releases/latest/download/${EXE}`
const RELEASE = `${REPO}/releases/latest`

// Naming a share instead of choosing it from the menu, for whoever runs it from a terminal.
const COMMANDS: [string, string][] = [
  ['Show a terminal through a watch link, read-only:', `node ${AGENT} share`],
  ['Add --control to share or screen to let one device type, or use the mouse and keyboard, once you allow it:', `node ${AGENT} screen --control`],
  ['End it from another terminal, or press Ctrl+] then q in the one that shares:', `node ${AGENT} stop`],
]
const SEND = "Send the link it shows. You'll be asked before anyone takes control."

// Flags and key names in the prose stay on one line: "add --" ending a line reads as a
// different flag. Commands wrap only between words, and a word wider than the card (the
// download URL on a phone) wraps inside itself rather than overflowing.
const prose = (text: string): (Node | string)[] =>
  text.split(/(--[a-z-]+|Ctrl\+\]|(?<=then )[q?](?= )|node --version)/).map((part, i) => (i % 2 ? el('code', { class: 'term-flag', text: part }) : part))

const command = (cmd: string): HTMLElement =>
  el(
    'pre',
    {},
    cmd.split(' ').flatMap((word, i) => [...(i ? [' '] : []), el('span', { class: 'term-word', text: word })]),
  )

const commandRow = (cmd: string, ctx: ToolContext): HTMLElement => el('div', { class: 'row term-cmd' }, [command(cmd), copyButton(() => cmd, ctx.clipboard.write)])

// A label on Windows' or the browser's own screen, set apart so it can be matched by eye.
const ui = (text: string): HTMLElement => el('strong', { class: 'term-ui', text })

const external = (href: string, text: string): HTMLElement => el('a', { href, target: '_blank', rel: 'noopener noreferrer', text })

// userAgentData is Chromium only; navigator.platform is frozen but still names the OS.
// Android reports Linux, and is not a computer this program runs on.
function hostSystem(): 'linux' | 'windows' | 'other' {
  const platform = (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || ''
  if (/^win/i.test(platform)) return 'windows'
  return /linux/i.test(platform) && !/android/i.test(navigator.userAgent) ? 'linux' : 'other'
}

// The file states its source: the commit it was built from and its SHA-256, which
// `sha256sum urletc-term.mjs` prints for a good download and which the CI run for the same
// commit shows as a notice from a separate build (scripts/term-bundle.mjs keeps the output reproducible).
function provenance(): HTMLElement {
  const short = commit.slice(0, 7)
  return el('span', { class: 'muted small term-digest' }, [
    ...(commit ? ['Built from commit ', external(`${REPO}/commit/${commit}`, short), '. '] : []),
    'SHA-256 ',
    el('code', { class: 'term-sha', text: sha256 }),
  ])
}

const heading = (text: string): HTMLElement => el('p', { class: 'term-for', text })

/** The exe: one download, the browser's and Windows' prompts named by the buttons that get
 *  past them, and the menu. */
function windowsSteps(): HTMLElement[] {
  return [
    el('div', { class: 'row term-get' }, [
      el('a', { class: 'term-download term-exe', href: EXE_URL, text: 'Download for Windows' }),
      el('span', { class: 'muted small', text: 'Windows 10 or 11 · 100 MB · nothing to install' }),
    ]),
    el('ol', { class: 'term-steps' }, [
      el('li', {}, [
        el('span', {}, [
          'Open it. If the browser asks, choose ',
          ui('Keep'),
          '. If Windows says ',
          ui('Windows protected your PC'),
          ', choose ',
          ui('More info'),
          ', then ',
          ui('Run anyway'),
          '.',
        ]),
      ]),
      el('li', {}, [el('span', { text: 'Press the number of what to share.' })]),
      el('li', {}, [el('span', { text: SEND })]),
    ]),
  ]
}

/** The exe fetched by PowerShell: no mark of the web, so no SmartScreen prompt. */
function windowsQuiet(ctx: ToolContext): HTMLElement[] {
  return [
    heading('Without the Windows prompt'),
    el('span', { class: 'muted small', text: 'A file PowerShell downloads opens without that prompt. In PowerShell:' }),
    commandRow(`curl.exe -fsSLo ${EXE} ${EXE_URL}`, ctx),
    commandRow(`.\\${EXE}`, ctx),
    el('span', { class: 'muted small' }, ["Each build's SHA-256, and how to check it against its source, are on its ", external(RELEASE, 'release page'), '.']),
  ]
}

/** The single file under Node: the Linux way, and Windows' with Node installed. */
function nodeSteps(ctx: ToolContext, system: 'linux' | 'windows' | 'other'): HTMLElement[] {
  const url = new URL(`/${AGENT}`, location.origin).href
  // Windows PowerShell 5.1 aliases curl to Invoke-WebRequest; curl.exe ships with Windows 10
  // 1803 and later. A download from a terminal carries no mark of the web, and node.exe is
  // signed, so nothing here meets SmartScreen.
  const fetchers: [string, string][] = [
    ['Linux', `curl -fsSLO ${url}`],
    ['Windows', `curl.exe -fsSLO ${url}`],
  ]
  const shown = system === 'other' ? fetchers : fetchers.filter(([name]) => name.toLowerCase() === system)
  return [
    el('ol', { class: 'term-steps' }, [
      el('li', {}, [
        el('span', {}, prose('Download the program. It needs Node.js 22 or later.')),
        el('div', { class: 'row term-get' }, [
          el('a', { class: 'term-download', href: url, download: AGENT, text: `Download ${AGENT}` }),
          external('https://nodejs.org/en/download', 'Get Node.js'),
        ]),
        el('span', { class: 'muted small', text: 'Or in a terminal:' }),
        ...shown.flatMap(([name, cmd]) => [...(shown.length > 1 ? [el('span', { class: 'muted small', text: `${name}:` })] : []), commandRow(cmd, ctx)]),
        provenance(),
      ]),
      el('li', {}, [el('span', { text: 'Run it from the folder it was saved in and choose what to share:' }), commandRow(`node ${AGENT}`, ctx)]),
      el('li', {}, [el('span', { text: SEND })]),
    ]),
  ]
}

/** The same program by name, and its limits: for whoever runs it from a terminal. */
function nodeCommands(ctx: ToolContext): HTMLElement[] {
  return [
    ...COMMANDS.flatMap(([label, cmd]) => [el('span', { class: 'small' }, prose(label)), commandRow(cmd, ctx)]),
    el('span', { class: 'muted small' }, prose('Links end after 1 hour (--ttl), or 15 minutes with nobody connected (--idle). Ctrl+] then ? lists the keys.')),
  ]
}

const WINDOWS_NOTE = 'Nothing shows while the screen is locked or a UAC prompt is up, and a window run as administrator ignores remote control.'
const LINUX_NOTE = 'Screen share on Linux needs an Xorg session, not Wayland.'

const tool: ToolModule = {
  activate(container: HTMLElement, ctx: ToolContext) {
    const system = hostSystem()
    const steps = `${location.origin}/#/t/term-share`
    // Everything past the one way that fits this device waits behind a single disclosure.
    const more: HTMLElement[] =
      system === 'linux'
        ? [...nodeCommands(ctx), el('span', { class: 'muted small', text: LINUX_NOTE })]
        : [
            ...windowsQuiet(ctx),
            heading(system === 'windows' ? 'With Node.js, if Windows blocks the app' : 'On Linux, or with Node.js'),
            ...nodeSteps(ctx, system),
            ...nodeCommands(ctx),
            el('span', { class: 'muted small', text: system === 'windows' ? WINDOWS_NOTE : `${WINDOWS_NOTE} ${LINUX_NOTE}` }),
          ]
    container.append(
      el('p', {
        text: `Let someone see the screen or a terminal of ${system === 'other' ? 'a Windows or Linux' : 'this'} computer through a link, and control it if you allow. They only need a browser.`,
      }),
      ...(system === 'other' ? [el('p', { class: 'term-elsewhere small', text: 'This device runs neither Windows nor Linux: do these steps on the computer to share.' })] : []),
      ...(system === 'linux' ? nodeSteps(ctx, system) : windowsSteps()),
      el('details', { class: 'note term-more' }, [
        el('summary', {}, [el('span', { class: 'chev', text: '>' }), el('span', { text: 'More options' })]),
        el('div', { class: 'note-body' }, [...more, el('div', { class: 'row' }, [copyButton(() => steps, ctx.clipboard.write, 'Copy link to these steps')])]),
      ]),
      el('p', { class: 'term-warn small', text: 'Only share with people you know, never because someone called or messaged you.' }),
    )
  },
}

export default tool
