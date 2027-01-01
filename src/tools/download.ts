import type { ToolContext, ToolModule } from '../shell/registry'
import { commit, sha256 } from 'virtual:term-agent'
import { t } from '../core/i18n'
import { copyButton, el } from '../shell/ui'

// Where the urletc program is got (scripts/urletc.mjs, ARCHITECTURE 5.8). It puts a computer in
// the shell room of this device's room, so any device in the room opens its terminal from
// Tools > Shells (src/tools/shells.ts); the card follows the console's room ('room'
// permission). Windows gets urletc.exe, the program inside Node, which sits in the
// notification area; it is a GitHub release asset because at 100 MB it would spend this
// origin's transfer allowance, so its SHA-256 and commit are on the release page. Its download
// link also copies this room's #/shell link, which a fresh install reads from the clipboard
// when it first starts, so a double-clicked exe needs no room typed in. Linux, and Windows
// with Node, get the single file the build serves from this origin (scripts/term-bundle.mjs),
// whose SHA-256 and commit this card states, and a command with the room's code; on a Linux
// desktop that command also puts it in the applications menu. It asks the person there before
// each use by a device; a password and turning off when unused are off by default. The card says
// where they are set: its icon's menu, or the commands, all there is on a computer with no desktop.
// scripts/e2e-term.py downloads that file through this card and checks every command here
// against the program's own usage.

const AGENT = 'urletc.mjs'
const EXE = 'urletc.exe'
const EXE_SIZE = '102 MB' // i18n-ignore; scripts/term-exe.mjs's output for Node 26.14.0
const REPO = 'https://github.com/bernardovazm/urletc'
const EXE_URL = `${REPO}/releases/latest/download/${EXE}`
const RELEASE = `${REPO}/releases/latest`

const COMMANDS: [() => string, string][] = [
  [() => t('Its room, name, options and link, who is connected and who is waiting:'), `node ${AGENT} status`],
  [() => t('Ask you before each use again, if that was turned off:'), `node ${AGENT} ask on`],
  [() => t('Let in a device that is waiting, by the code its tab shows:'), `node ${AGENT} allow <device>`],
  [() => t('Require a password, which it shows:'), `node ${AGENT} password on`],
  [() => t('Turn terminal access off after 15 minutes unused:'), `node ${AGENT} idle 15`],
  [() => t('Turn terminal access off, which ends every shell there at once:'), `node ${AGENT} access off`],
  [() => t('Open its room in the browser:'), `node ${AGENT} open`],
  [() => t('Stop answering the AI chat there:'), `node ${AGENT} ai off`],
  [() => t('Stop it:'), `node ${AGENT} stop`],
  [() => t("Another computer's terminal in this one; paste its link when asked:"), `node ${AGENT} connect -`],
  [() => t('One command there, which exits with its exit code:'), `node ${AGENT} run - -- hostname`],
]
const linkNote = () =>
  t('A link on the command line is visible to other users of the computer and stays in shell history, so connect and run read it from standard input (-) or URLETC_TERM_LINK.')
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

const OPTIONS: Record<'icon' | 'commands', () => string> = {
  icon: () =>
    t("Before a device in this room uses its terminal, mouse and keyboard, it asks you on screen. Its icon's menu can also require a password or turn it off when unused."),
  commands: () =>
    t(
      "Before a device in this room uses its terminal, it asks you on screen. Its icon's menu, or the commands under More options, can also require a password or turn it off when unused.",
    ),
}

/** Splits `text` on {name} placeholders and inserts each matching node. */
function withStrong(text: string, strongs: Record<string, HTMLElement>): (string | HTMLElement)[] {
  const out: (string | HTMLElement)[] = []
  const re = /\{(\w+)\}/g
  let last = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index))
    out.push(strongs[m[1]] ?? m[0])
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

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
    'SHA-256 ', // i18n-ignore
    el('code', { class: 'term-sha', text: sha256 }),
    ...(commit ? [t(' · commit '), external(`${REPO}/commit/${commit}`, commit.slice(0, 7))] : []),
  ])
}

/** `--room <code>` for a command, or nothing without a room: urletc then asks for one. */
const roomArg = (code: string | null) => (code ? ` --room ${code}` : '')

/** The exe, with the browser's and Windows' prompts named by the buttons that get past them.
 *  With a room, the click also copies the room's #/shell link: on the click, since a
 *  clipboard write needs the page's user activation. */
function windowsSteps(ctx: ToolContext, code: string | null): HTMLElement[] {
  // A new tab, which turns into the download and closes: a cross-origin link ignores
  // `download` and navigates this page, and the navigation's beforeunload makes Trystero
  // leave every room the page is in, the console's own and the Shells card's included.
  const link = el('a', {
    class: 'term-download term-exe',
    href: EXE_URL,
    target: '_blank',
    rel: 'noopener noreferrer',
    text: t('Download {name}', { name: EXE }),
  })
  const copied = el('p', {
    class: 'term-step muted small',
    role: 'status',
    text: t("The download also copies this room's link, which urletc reads when it first starts."),
  })
  if (code) {
    const roomLink = `${location.origin}/#/shell/${code}`
    link.addEventListener('click', () => {
      void ctx.clipboard.write(roomLink).then(
        () => (copied.textContent = t("Copied this room's link. urletc reads it when it first starts.")),
        () => (copied.textContent = t("Could not copy this room's link, so urletc asks for the room when it starts.")),
      )
    })
  }
  const steps = t('If the browser asks, choose {keep}. If Windows says {warn}, choose {more}, then {run}.')
  return [
    el('div', { class: 'row term-get' }, [
      link,
      el('span', { class: 'muted small' }, [t('Windows 10 or 11 · {size} · ', { size: EXE_SIZE }), external(RELEASE, t('SHA-256 and commit'))]),
    ]),
    ...(code ? [copied] : []),
    el('p', {
      class: 'term-step',
      text: code ? t('Open it. It joins this room and sits in the notification area.') : t("Open it. It asks for the room's link or code, then sits in the notification area."),
    }),
    el(
      'p',
      { class: 'term-step muted small' },
      withStrong(steps, {
        keep: ui(t('Keep')),
        warn: ui(t('Windows protected your PC')),
        more: ui(t('More info')),
        run: ui(t('Run anyway')),
      }),
    ),
    el('p', { class: 'term-step term-asks', text: OPTIONS.icon() }),
  ]
}

/** The single file under Node: the Linux way, and Windows' with Node installed. */
function nodeSteps(ctx: ToolContext, system: System, code: string | null): HTMLElement[] {
  const runStep =
    system === 'windows'
      ? code
        ? t('Run it. It joins this room and sits in the notification area.')
        : t("Run it. It asks for the room's link or code, then sits in the notification area.")
      : code
        ? t('Run it. It joins this room, shows an icon in the panel and adds itself to the applications menu.')
        : t("Run it. It asks for the room's link or code, shows an icon in the panel and adds itself to the applications menu.")
  return [
    el('div', { class: 'row term-get' }, [
      el('a', { class: 'term-download', href: agentUrl(), download: AGENT, text: t('Download {name}', { name: AGENT }) }),
      external('https://nodejs.org/en/download', t('Node.js 22 or later')),
    ]),
    el('p', { class: 'term-step', text: runStep }),
    commandRow(`node ${AGENT}${roomArg(code)}`, ctx),
    provenance(),
    el('p', { class: 'term-step term-asks', text: system === 'windows' ? OPTIONS.icon() : OPTIONS.commands() }),
  ]
}

/** What a person running it from a terminal needs: the downloads by command line and the
 *  commands. */
function more(ctx: ToolContext, system: System, code: string | null): HTMLElement[] {
  const url = agentUrl()
  // Windows PowerShell 5.1 aliases curl to Invoke-WebRequest; curl.exe ships with Windows 10
  // 1803 and later. A download from a terminal carries no mark of the web, and node.exe is
  // signed, so nothing here meets SmartScreen.
  const fetchers: [string, string][] = [
    ['Linux', `curl -fsSLO ${url}`], // i18n-ignore
    ['Windows', `curl.exe -fsSLO ${url}`], // i18n-ignore
  ]
  const shown = system === 'other' ? fetchers : fetchers.filter(([name]) => name.toLowerCase() === system)
  return [
    ...(system === 'linux'
      ? []
      : [
          heading(t('Without the Windows prompt')),
          small(t('A file PowerShell downloads opens without that prompt. In PowerShell:')),
          commandRow(`curl.exe -fsSLo ${EXE} ${EXE_URL}`, ctx),
          commandRow(`.\\${EXE}${roomArg(code)}`, ctx),
          ...(system === 'windows' ? [heading(t('With Node.js')), ...nodeSteps(ctx, system, code)] : []),
        ]),
    small(t('Downloading {name} in a terminal:', { name: AGENT })),
    ...shown.flatMap(([name, cmd]) => [...(shown.length > 1 ? [small(`${name}:`)] : []), commandRow(cmd, ctx)]),
    heading(t('Commands')),
    ...COMMANDS.flatMap(([label, cmd]) => [small(label()), commandRow(cmd, ctx)]),
    small(system === 'linux' ? linkNote() : t('{exe} takes the same commands. {note}', { exe: EXE, note: linkNote() })),
  ]
}

function render(container: HTMLElement, ctx: ToolContext, code: string | null): void {
  const system = hostSystem()
  const steps = `${location.origin}/#/t/download`
  const other = system === 'other'
  const intro = code
    ? other
      ? t('urletc puts a Windows or Linux computer in room {code}, where any device in the room opens its terminal from Tools > Shells.', { code: code.toUpperCase() })
      : t('urletc puts this computer in room {code}, where any device in the room opens its terminal from Tools > Shells.', { code: code.toUpperCase() })
    : other
      ? t(
          "urletc puts a Windows or Linux computer in a room, where any device in the room opens its terminal from Tools > Shells. Join or create a room first, or give urletc the room's link or code when it asks.",
        )
      : t(
          "urletc puts this computer in a room, where any device in the room opens its terminal from Tools > Shells. Join or create a room first, or give urletc the room's link or code when it asks.",
        )
  // A re-render on a room change keeps More options as it was.
  const open = !!container.querySelector<HTMLDetailsElement>('details.term-more')?.open
  container.replaceChildren(
    el('p', { text: intro }),
    small(t('It also answers the AI chat in the message box, for every device in the room, with no key or account.')),
    ...(system === 'other' ? [el('p', { class: 'term-elsewhere small', text: t('This device runs neither Windows nor Linux: get the program on the computer to reach.') })] : []),
    ...(system === 'linux' ? [] : [...(system === 'other' ? [heading(t('Windows'))] : []), ...windowsSteps(ctx, code)]),
    ...(system === 'windows' ? [] : [...(system === 'other' ? [heading(t('Linux, or Node.js'))] : []), ...nodeSteps(ctx, system, code)]),
    el('details', { class: 'note term-more', ...(open ? { open: '' } : {}) }, [
      el('summary', {}, [el('span', { class: 'chev', text: '>', 'aria-hidden': 'true' }), el('span', { text: t('More options') })]),
      el('div', { class: 'note-body' }, [...more(ctx, system, code), el('div', { class: 'row' }, [copyButton(() => steps, ctx.clipboard.write, t('Copy link to these steps'))])]),
    ]),
    el('p', {
      class: 'term-warn small',
      text: code
        ? t("Anyone in this room can ask to use that computer's terminal, and on Windows its mouse and keyboard; someone there allows each use unless asking was turned off.")
        : t("Anyone in its room can ask to use that computer's terminal, and on Windows its mouse and keyboard; someone there allows each use unless asking was turned off."),
    }),
  )
}

const cards = new WeakMap<HTMLElement, () => void>()

const tool: ToolModule = {
  activate(container: HTMLElement, ctx: ToolContext) {
    const body = el('div')
    container.append(body)
    render(body, ctx, ctx.room.code())
    cards.set(
      container,
      ctx.room.subscribe((code) => render(body, ctx, code)),
    )
  },
  deactivate(container: HTMLElement) {
    cards.get(container)?.()
    cards.delete(container)
  },
}

export default tool
