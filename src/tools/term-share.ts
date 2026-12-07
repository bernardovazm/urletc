import type { ToolContext, ToolModule } from '../shell/registry'
import { commit, sha256 } from 'virtual:term-agent'
import { copyButton, el } from '../shell/ui'

// A page cannot start a shell or read the desktop, so terminal and screen share run as a
// program on the computer being shared (scripts/urletc-term.mjs, ARCHITECTURE 5.8) and the
// browser side mounts only from the watch or control link it prints (src/term/view.ts). This
// card is the way to that program: the build serves it as one file from this origin
// (scripts/term-bundle.mjs), so it needs Node and nothing from git or npm, on Linux and on
// Windows alike. scripts/e2e-term.py downloads it through this card, runs it, and checks every
// command here against the agent's own usage line.

const AGENT = 'urletc-term.mjs'

const STEPS: [string, string][] = [
  ['Share a terminal from the folder it was saved in. This prints a watch link that shows it, read-only:', `node ${AGENT} share`],
  ['Or share the whole screen instead:', `node ${AGENT} screen`],
  ['To let one device type, or use the mouse and keyboard, add --control to either. You approve that device first:', `node ${AGENT} screen --control`],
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
    ...(commit
      ? ['Built from commit ', el('a', { href: `https://github.com/bernardovazm/urletc/commit/${commit}`, target: '_blank', rel: 'noopener noreferrer', text: short }), '. ']
      : []),
    'SHA-256 ',
    el('code', { class: 'term-sha', text: sha256 }),
  ])
}

const tool: ToolModule = {
  activate(container: HTMLElement, ctx: ToolContext) {
    const url = new URL(`/${AGENT}`, location.origin).href
    const steps = `${location.origin}/#/t/term-share`
    const system = hostSystem()
    // Windows PowerShell 5.1 aliases curl to Invoke-WebRequest; curl.exe ships with Windows 10
    // 1803 and later. A download from a terminal carries no mark of the web, and node.exe is
    // signed, so nothing here meets SmartScreen.
    const fetchers: [string, string][] = [
      ['Linux', `curl -fsSLO ${url}`],
      ['Windows', `curl.exe -fsSLO ${url}`],
    ]
    const shown = system === 'other' ? fetchers : fetchers.filter(([name]) => name.toLowerCase() === system)
    container.append(
      el('p', {
        text: 'Show the terminal or the screen of a Linux or Windows computer to someone through a link. Watching it, or controlling it, works in any browser.',
      }),
      ...(system === 'other'
        ? [
            el('p', {
              class: 'term-elsewhere small',
              text: 'This device runs neither Linux nor Windows. Do the steps below on the computer you want to share; this one can still open the links it prints.',
            }),
          ]
        : []),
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
      el(
        'p',
        { class: 'muted small' },
        prose(
          'Screen share on Linux needs an Xorg session, not Wayland. On Windows it shows nothing while the screen is locked or a UAC prompt is up, and a window run as administrator ignores the remote mouse and keyboard.',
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
