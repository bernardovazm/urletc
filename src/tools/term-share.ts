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

const STEPS: [string, string][] = [
  ['Start it from the folder it was saved in, and choose what to share from its menu:', `node ${AGENT}`],
  ['Or name the share. This one shows a terminal through a watch link, read-only:', `node ${AGENT} share`],
  ['To let one device type, or use the mouse and keyboard, add --control to share or screen. You approve that device first:', `node ${AGENT} screen --control`],
  ['End it from another terminal, or press Ctrl+] then q in the one that shares:', `node ${AGENT} stop`],
]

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

/** The exe: one download, a SmartScreen prompt it cannot avoid without a paid certificate, and
 *  a menu. The prompt is named exactly, so its buttons are the ones a person looks for. */
function windowsSteps(ctx: ToolContext): HTMLElement[] {
  return [
    el('div', { class: 'row term-get' }, [
      el('a', { class: 'term-download term-exe', href: EXE_URL, text: 'Download for Windows' }),
      el('span', { class: 'muted small', text: `${EXE}, about 100 MB. Windows 10 or 11, 64-bit. Nothing to install, Node.js included.` }),
    ]),
    el('ol', { class: 'term-steps' }, [
      el('li', {}, [
        el('span', {}, [
          'Open it. Windows has not seen this app before, so it says ',
          ui('Windows protected your PC'),
          ': choose ',
          ui('More info'),
          ', then ',
          ui('Run anyway'),
          '. If the browser calls the file uncommon, choose ',
          ui('Keep'),
          ' first. If it says Smart App Control blocked it, use Node.js instead, below.',
        ]),
      ]),
      el('li', {}, [el('span', { text: 'Press a number to choose: this screen or a terminal, to watch only or with control. Control waits until you allow it in that window.' })]),
      el('li', {}, [el('span', { text: 'Send the link it shows to the person who should see it, and keep the window open. Closing it ends the share.' })]),
    ]),
    el('details', { class: 'note term-more' }, [
      el('summary', {}, [el('span', { class: 'chev', text: '>' }), el('span', { text: 'Without the Windows prompt' })]),
      el('div', { class: 'note-body' }, [
        el('span', {
          class: 'muted small',
          text: 'A file PowerShell downloads is not marked as coming from the internet, so Windows opens it without that prompt. In PowerShell:',
        }),
        commandRow(`curl.exe -fsSLo ${EXE} ${EXE_URL}`, ctx),
        commandRow(`.\\${EXE}`, ctx),
        el('span', { class: 'muted small' }, ['The SHA-256 of each build, and how to check it against its source, are on its ', external(RELEASE, 'release page'), '.']),
      ]),
    ]),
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
        el('span', {}, prose('On the computer to share, download the program. It needs Node.js 22 or later; node --version shows yours.')),
        el('div', { class: 'row term-get' }, [
          el('a', { class: 'term-download', href: url, download: AGENT, text: `Download ${AGENT}` }),
          el('a', { href: 'https://nodejs.org/en/download', target: '_blank', rel: 'noopener noreferrer', class: 'small', text: 'Get Node.js' }),
        ]),
        el('span', { class: 'muted small', text: 'Or download it in a terminal:' }),
        ...shown.flatMap(([name, cmd]) => [...(shown.length > 1 ? [el('span', { class: 'muted small', text: `${name}:` })] : []), commandRow(cmd, ctx)]),
        provenance(),
      ]),
      ...STEPS.map(([label, cmd]) => el('li', {}, [el('span', {}, prose(label)), commandRow(cmd, ctx)])),
    ]),
    el('p', { class: 'muted small' }, prose('Links end after 1 hour (--ttl) or 15 minutes without activity (--idle). Ctrl+] then ? lists the keys.')),
  ]
}

const tool: ToolModule = {
  activate(container: HTMLElement, ctx: ToolContext) {
    const steps = `${location.origin}/#/t/term-share`
    const system = hostSystem()
    const heading = (text: string) => el('p', { class: 'term-for', text })
    container.append(
      el('p', {
        text: 'Show the screen or a terminal of a Windows or Linux computer to someone through a link. Watching it, or controlling it, works in any browser.',
      }),
      ...(system === 'other'
        ? [
            el('p', {
              class: 'term-elsewhere small',
              text: 'This device runs neither Windows nor Linux. Do the steps below on the computer you want to share; this one can still open the links it prints.',
            }),
            heading('On Windows'),
            ...windowsSteps(ctx),
            heading('On Linux, or on Windows with Node.js'),
            ...nodeSteps(ctx, system),
          ]
        : system === 'windows'
          ? [
              ...windowsSteps(ctx),
              el('details', { class: 'note term-more' }, [
                el('summary', {}, [el('span', { class: 'chev', text: '>' }), el('span', { text: 'With Node.js instead: one 2 MB file' })]),
                el('div', { class: 'note-body' }, nodeSteps(ctx, system)),
              ]),
            ]
          : nodeSteps(ctx, system)),
      el(
        'p',
        { class: 'muted small' },
        prose(
          'On Windows a share shows nothing while the screen is locked or a UAC prompt is up, and a window run as administrator ignores the remote mouse and keyboard. Screen share on Linux needs an Xorg session, not Wayland.',
        ),
      ),
      el('div', { class: 'row' }, [copyButton(() => steps, ctx.clipboard.write, 'Copy link to these steps')]),
      el('p', {
        class: 'term-warn small',
        text: 'A control link types into your shell, or uses your mouse and keyboard, as you. Never start one because someone asked you to by phone, chat or email.',
      }),
    )
  },
}

export default tool
