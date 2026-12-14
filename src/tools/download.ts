import type { ToolContext, ToolModule } from '../shell/registry'
import { commit, sha256 } from 'virtual:term-agent'
import { copyButton, el } from '../shell/ui'

// Where the urletc program is got. Today it gives a computer's terminal to devices that have
// its room, name and password (scripts/urletc.mjs, ARCHITECTURE 5.8); the browser end is the
// #/shell view (src/term/view.ts). Windows gets urletc.exe, the program inside Node, which sits
// in the notification area; it is a GitHub release asset because at 100 MB it would spend this
// origin's transfer allowance, so its SHA-256 and commit are on the release page. Linux, and
// Windows with Node, get the single file the build serves from this origin
// (scripts/term-bundle.mjs), whose SHA-256 and commit this card states. scripts/e2e-term.py
// downloads that file through this card and checks every command here against the program's
// own usage.

const AGENT = 'urletc.mjs'
const EXE = 'urletc.exe'
const EXE_SIZE = '102 MB' // scripts/term-exe.mjs's output for Node 26.14.0
const REPO = 'https://github.com/bernardovazm/urletc'
const EXE_URL = `${REPO}/releases/latest/download/${EXE}`
const RELEASE = `${REPO}/releases/latest`

const COMMANDS: [string, string][] = [
  ['Its room, name, password and link, and who is connected:', `node ${AGENT} status`],
  ['A new password, which ends every shell there at once:', `node ${AGENT} new-password`],
  ['Stop it:', `node ${AGENT} stop`],
  ["Another computer's terminal in this one; paste its link when asked:", `node ${AGENT} connect -`],
  ['One command there, which exits with its exit code:', `node ${AGENT} run - -- hostname`],
]
const LINK_NOTE =
  'A link on the command line is visible to other users of the computer and stays in shell history, so connect and run read it from standard input (-) or URLETC_TERM_LINK.'
const TRAY = (verb: string) => `${verb} it. Its icon goes to the notification area with a room, name and password.`
const RUN = 'Run it. It keeps running in the background and prints a room, name and password.'
const agentUrl = () => new URL(`/${AGENT}`, location.origin).href

// Commands wrap only between words, and a word wider than the card (the download URL on a
// phone) wraps inside itself rather than overflowing.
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

const small = (text: string): HTMLElement => el('span', { class: 'muted small', text })

const heading = (text: string): HTMLElement => el('p', { class: 'term-for', text })

type System = 'linux' | 'windows' | 'other'

// userAgentData is Chromium only; navigator.platform is frozen but still names the OS.
// Android reports Linux, and is not a computer this program runs on.
function hostSystem(): System {
  const platform = (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || ''
  if (/^win/i.test(platform)) return 'windows'
  return /linux/i.test(platform) && !/android/i.test(navigator.userAgent) ? 'linux' : 'other'
}

// The single file states its source: its SHA-256, which `sha256sum urletc.mjs` prints for a
// good download and which the CI run for the same commit shows as a notice from a separate
// build (scripts/term-bundle.mjs keeps the output reproducible), and that commit.
function provenance(): HTMLElement {
  return el('span', { class: 'muted small term-digest' }, [
    'SHA-256 ',
    el('code', { class: 'term-sha', text: sha256 }),
    ...(commit ? [' · commit ', external(`${REPO}/commit/${commit}`, commit.slice(0, 7))] : []),
  ])
}

/** The exe, with the browser's and Windows' prompts named by the buttons that get past them. */
function windowsSteps(): HTMLElement[] {
  return [
    el('div', { class: 'row term-get' }, [
      el('a', { class: 'term-download term-exe', href: EXE_URL, text: `Download ${EXE}` }),
      el('span', { class: 'muted small' }, [`Windows 10 or 11 · ${EXE_SIZE} · `, external(RELEASE, 'SHA-256 and commit')]),
    ]),
    el('p', { class: 'term-step', text: TRAY('Open') }),
    el('p', { class: 'term-step muted small' }, [
      'If the browser asks, choose ',
      ui('Keep'),
      '. If Windows says ',
      ui('Windows protected your PC'),
      ', choose ',
      ui('More info'),
      ', then ',
      ui('Run anyway'),
      '.',
    ]),
  ]
}

/** The single file under Node: the Linux way, and Windows' with Node installed. */
function nodeSteps(ctx: ToolContext, system: System): HTMLElement[] {
  return [
    el('div', { class: 'row term-get' }, [
      el('a', { class: 'term-download', href: agentUrl(), download: AGENT, text: `Download ${AGENT}` }),
      external('https://nodejs.org/en/download', 'Node.js 22 or later'),
    ]),
    el('p', { class: 'term-step', text: system === 'windows' ? TRAY('Run') : RUN }),
    commandRow(`node ${AGENT}`, ctx),
    provenance(),
  ]
}

/** What a person running it from a terminal needs: the downloads by command line and the
 *  commands. */
function more(ctx: ToolContext, system: System): HTMLElement[] {
  const url = agentUrl()
  // Windows PowerShell 5.1 aliases curl to Invoke-WebRequest; curl.exe ships with Windows 10
  // 1803 and later. A download from a terminal carries no mark of the web, and node.exe is
  // signed, so nothing here meets SmartScreen.
  const fetchers: [string, string][] = [
    ['Linux', `curl -fsSLO ${url}`],
    ['Windows', `curl.exe -fsSLO ${url}`],
  ]
  const shown = system === 'other' ? fetchers : fetchers.filter(([name]) => name.toLowerCase() === system)
  return [
    ...(system === 'linux'
      ? []
      : [
          heading('Without the Windows prompt'),
          small('A file PowerShell downloads opens without that prompt. In PowerShell:'),
          commandRow(`curl.exe -fsSLo ${EXE} ${EXE_URL}`, ctx),
          commandRow(`.\\${EXE}`, ctx),
          ...(system === 'windows' ? [heading('With Node.js'), ...nodeSteps(ctx, system)] : []),
        ]),
    small(`Downloading ${AGENT} in a terminal:`),
    ...shown.flatMap(([name, cmd]) => [...(shown.length > 1 ? [small(`${name}:`)] : []), commandRow(cmd, ctx)]),
    heading('Commands'),
    ...COMMANDS.flatMap(([label, cmd]) => [small(label), commandRow(cmd, ctx)]),
    small(system === 'linux' ? LINK_NOTE : `${EXE} takes the same commands. ${LINK_NOTE}`),
  ]
}

const tool: ToolModule = {
  activate(container: HTMLElement, ctx: ToolContext) {
    const system = hostSystem()
    const steps = `${location.origin}/#/t/download`
    container.append(
      el('p', {
        text: `The urletc program gives ${system === 'other' ? 'a Windows or Linux' : 'this'} computer's terminal to any device that has its room, name and password.`,
      }),
      ...(system === 'other' ? [el('p', { class: 'term-elsewhere small', text: 'This device runs neither Windows nor Linux: get the program on the computer to reach.' })] : []),
      ...(system === 'linux' ? [] : [...(system === 'other' ? [heading('Windows')] : []), ...windowsSteps()]),
      ...(system === 'windows' ? [] : [...(system === 'other' ? [heading('Linux, or Node.js')] : []), ...nodeSteps(ctx, system)]),
      // Its own tab: the console here keeps running, and the view connects to nothing else.
      el('div', { class: 'row term-get' }, [
        el('a', { class: 'term-connect', href: '/#/shell', target: '_blank', rel: 'noopener', text: 'Connect to a computer' }),
        small('From any device, with its room, name and password.'),
      ]),
      el('details', { class: 'note term-more' }, [
        el('summary', {}, [el('span', { class: 'chev', text: '>' }), el('span', { text: 'More options' })]),
        el('div', { class: 'note-body' }, [...more(ctx, system), el('div', { class: 'row' }, [copyButton(() => steps, ctx.clipboard.write, 'Copy link to these steps')])]),
      ]),
      el('p', {
        class: 'term-warn small',
        text: "Anyone with the room, name and password can use that computer's terminal. A link you open stays in that browser's history: New password revokes it.",
      }),
    )
  },
}

export default tool
