#!/usr/bin/env node
// Terminal access (ARCHITECTURE section 5.8): while this program runs with terminal access on,
// this computer's terminal can be used from devices in one room of the app, end-to-end
// encrypted over WebRTC with no server in between. Linux and Windows, Node 22+. The app serves
// it as one file at /urletc.mjs (scripts/term-bundle.mjs inlines its dependencies) and inside
// urletc.exe for Windows (scripts/term-exe.mjs); from a checkout it runs after `npm ci`.
//
//   urletc [start] [--room <code|link>] [--name N] [--lan] [--allow-root]
//   urletc status | stop | access on|off | room <code|link|->
//   urletc ask on|off | password on|off|new|show | idle <minutes>|never | name <name>
//   urletc allow <device> [terminal|control|sound|ai] | deny <device>
//   urletc agent [--no-tray] [options]           the agent in the foreground
//   urletc connect [<link> | -]                   another computer's terminal, here
//   urletc run [<link> | -] -- <command…>         one command there
//   urletc open | ai on|off                       its room in the browser; answering the AI chat
//
// `start` runs `agent` in the background. The agent sits in the shell room of an app room's
// join code under this computer's name, and the room's Tools > Shells lists it. On a desktop it
// shows an icon, "the tray" below: scripts/term-tray.cs on Windows, scripts/term-linux.mjs on
// Linux. A room's 8-character code
// behind one fixed-salt PBKDF2 can be tabled once for every room, so the code alone is weak
// protection:
//   - Before a device uses anything here, someone at this computer allows that device for that use
//     (ask, on by default): the terminal, the mouse and keyboard, the computer's sound or the AI
//     chat, each a question of its own (scripts/term-asks.mjs). The tray asks and counts down on
//     Allow, which on Windows takes input and no other program's message and, on Linux, a press
//     from the panel or the notification service but from no program a device started. `deny` answers anywhere;
//     `allow`, and every request that lets more in (`widens`), is refused from a device's shell or
//     command, and on Windows `allow` waits for the tray's button. A yes lasts while the device
//     stays, and until access turns off, the room or password changes, or the agent stops. The
//     options below are off by default:
//   - An optional generated password salts the channel key, so a holder of the code without it
//     cannot open the agent's first sealed frame; joins that never open a frame count as wrong
//     passwords, and 5 in 10 minutes refuse every join for a minute.
//   - `access off` (or the tray's Terminal access) ends every shell and command at once and
//     leaves the room; a room or password change does the same first. Access and the AI chat turn
//     themselves off after `idle` minutes with nothing running and nobody waiting (never by default).
//   - Shells and commands get an allow-listed environment: no ssh-agent, display, D-Bus or
//     tokens.
//   - Ending a shell or command kills everything it started, setsid and nohup jobs included (on
//     Windows, everything in its job object).
//   - From the first shell or command until the last one ends, the usual persistence points
//     (shell rc files, authorized_keys, crontab, user units, this program's own files; on
//     Windows the Run keys, the Startup folder, scheduled tasks, PowerShell profiles) are
//     compared, and what changed goes to the audit log and the tray.
//   - ICE runs on the interface of the default route only (routeSource): no VPN, container or
//     virtual-switch address is gathered, and werift's wildcard sockets, whose STUN requests
//     go unanswered on Windows, are not used. That interface's address and its IPv6 one go to
//     the other side, since two devices behind one home router reach each other only through
//     them (few routers loop a connection back to their own public address); --no-lan keeps
//     them back, leaving the addresses the STUN servers saw.
//   - On an account that can become root or administrator without a password, start, `access
//     on` and the agent with its tray ask before going on, and a yes is saved; where nobody can
//     answer, it is refused unless --allow-root.
//
// Write access is everything this account can do, and whoever has it can hide their tracks from
// this process; the checks above catch the common cases, not a determined one.

import { execFile, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import dgram from 'node:dgram'
import http from 'node:http'
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { syncClock } from '../src/p2p/clock-core.mjs'
import { cleanName } from '../src/p2p/name-core.mjs'
import { answersOverAll, closeWhenLost } from '../src/p2p/relay-core.mjs'
import * as core from '../src/p2p/term-core.mjs'
import { appExtension, browserName, chatBrowser, findBrowser } from './term-ai.mjs'
import { answersRoom } from './term-answers.mjs'
import { ASK_MS, doorkeeper, KINDS, MAX_QUESTIONS, REFUSED_MS } from './term-asks.mjs'
// Namespace imports: each is called only on its own system.
import * as linux from './term-linux.mjs'
import { fakeSound, SOUND_BUILD, soundWant, winSound } from './term-sound.mjs'
import * as win from './term-win.mjs'

const ORIGIN = process.env.URLETC_ORIGIN || 'https://urletc.vercel.app'
// The site's Date header sets the clock rendezvous events are stamped and filtered with
// (src/p2p/clock-core.mjs), so a computer whose clock is off still meets the room at once.
const CLOCK_URL = `${ORIGIN}/llms.txt`
const CLOCK_RESYNC_MS = 60 * 60_000
// A test build's namespace (VITE_RENDEZVOUS_NS in src/p2p/session.ts).
const APP_ID = process.env.URLETC_NS ? `urletc-${process.env.URLETC_NS}` : 'urletc'
// The commit the single-file build was made from; empty when running from a checkout.
const BUILD = typeof __URLETC_BUILD__ === 'string' ? __URLETC_BUILD__ : ''
// What status and the tray's Details show as the version: the commit, short.
const VERSION = /^[0-9a-f]{40}$/.test(BUILD) ? BUILD.slice(0, 7) : BUILD || 'checkout'
const WIN = process.platform === 'win32'
// The icon, the questions and the start with the session, by the same names on both.
const host = WIN ? win : linux

// Windows gives a console program it starts from Explorer or the Run key a console window of its
// own (on Windows 11, a Windows Terminal window), and start used to keep it on screen, blank, for
// as long as it waited for the agent and the tray: seconds on a slow computer, at every sign-in.
// urletc.exe's manifest asks Windows 11 24H2 and later for no console in that case
// (consoleAllocationPolicy, scripts/term-exe.mjs), while a terminal still lends it its own; on
// an earlier Windows, start runs again as a copy without one (detachedStart). Either way a
// failed start says why in a message box (main).

/** Whether this run has no console: Node opens the NUL device for each standard stream Windows
 *  gave it none for, which fstat names by its device type (FILE_DEVICE_NULL). */
function noConsole() {
  if (!WIN) return false
  try {
    return [0, 1, 2].every((fd) => fstatSync(fd).rdev === 0x15 << 16)
  } catch {
    return false
  }
}
/** How a person runs this program again, for the usage line and the hints: the exe by the name
 *  it was saved under (a second download is "urletc (1).exe"), else node and the file. */
export function runCommand({ sea, win, execPath, build }) {
  if (!sea) return build ? 'node urletc.mjs' : 'node scripts/urletc.mjs'
  const name = (win ? path.win32 : path.posix).basename(execPath)
  if (!win) return `./${name}`
  return /^[\w.-]+$/.test(name) ? `.\\${name}` : `& '.\\${name.replace(/'/g, "''")}'`
}
// node:sea is looked up at run time: an import would fail on Node before 20.12 while loading,
// before this program can say which Node it needs.
const isSea = () => {
  try {
    return !!process.getBuiltinModule?.('node:sea')?.isSea()
  } catch {
    return false
  }
}
const SEA = isSea()
const RUN = runCommand({ sea: SEA, win: WIN, execPath: process.execPath, build: BUILD })
// This program as a file, and how to start it again: process.execPath plus SELF_ARGV.
const SELF = SEA ? process.execPath : fileURLToPath(import.meta.url)
const SELF_ARGV = SEA ? [] : [SELF]
const SNAPSHOT = '__snapshot' // internal: prints the persistence points as JSON
const PREFIX = 0x1d // Ctrl+]
const RING = 256 * 1024 // a shell's output replayed when its device comes back
const FLUSH_MS = 8
const FLUSH_BYTES = 8192
const MAX_BACKLOG = 2 * 1024 * 1024 // a device this far behind is dropped
const RUN_PAUSE = 512 * 1024 // a command's output waits while this much is unsent
const EARLY_INPUT = 64 * 1024 // input held for a shell still starting
const STALL_MS = 30_000 // a data channel that takes nothing for this long is given up
const MAX_INBOUND_RATE = 1024 * 1024 // bytes per second per connection, counted before Trystero
const HANDSHAKE_MS = 15_000
const LINGER_MS = 2 * 60_000
const MAX_SHELLS = 3
const HANDS_OFF_MS = 60_000 // a device whose control somebody here stopped stays out this long
// The helper is compiled once a peer stayed this long without saying it only watches: a page that
// shares its screen does, and the computers of its room may be running a game.
const WARM_MS = 1500
// Peers that got a hello and never joined: a Tools > Shells list watching the room stays
// connected for as long as it is open, so these are capped rather than timed out.
const MAX_WATCHERS = 32
const NOTIFY_MS = 10 * 60_000 // one "opened a terminal" balloon per device in this time
/** Terminal access when agent.json does not say: on, so a fresh install is reachable from the
 *  room it was downloaded in. */
export const ACCESS_DEFAULT = true
/** Ask before each connection when agent.json does not say: on, since the room's code reaches
 *  everyone it was shared with and whoever is sent an invite. */
export const ASK_DEFAULT = true
/** Written beside `ask` since asking is on by default. A file without it holds the off that was
 *  the default before, which nobody chose, so asking is on again. */
const ASK_SINCE = 2
/** Minutes with no shell, command or question before terminal access turns itself off; 0 is
 *  never, the default. */
export const IDLE_DEFAULT = 0
export const IDLE_MAX = 7 * 24 * 60
// Tests only: an idle minute lasts this many seconds.
const IDLE_UNIT_MS = Number(process.env.URLETC_TERM_IDLE_SECONDS) > 0 ? Number(process.env.URLETC_TERM_IDLE_SECONDS) * 1000 : 60_000
// Tests only: a computer that is not Windows takes control requests too, with one made-up monitor,
// and writes what it would do to this file.
const CONTROL_FILE = process.env.URLETC_TERM_CONTROL_FILE || ''
const CAN_CONTROL = WIN || !!CONTROL_FILE
// Whether this computer can send its sound without some of its programs (term-sound.mjs).
const SOUND = !!CONTROL_FILE || (WIN && Number(os.release().split('.')[2]) >= SOUND_BUILD)
const SOUND_BEHIND = 40_000 // bytes on their way to the page, 0.2 s, past which more is left out
// Wrong passwords: this many joins that never opened a frame in PW_WINDOW_MS refuse every join
// for PW_LOCK_MS.
const PW_TRIES = 5
const PW_WINDOW_MS = 10 * 60_000
const PW_LOCK_MS = 60_000
// What a device is told when its session ends for a reason at this computer.
export const BYE = {
  denied: 'Someone at that computer said no.',
  noAnswer: 'Nobody at that computer answered.',
  chatFirst: 'Someone at that computer is being asked about the AI chat first. Try again in a moment.',
  accessOff: 'Terminal access was turned off on that computer.',
  controlOff: 'Screen control was turned off on that computer.',
  noTerminal: 'Terminal access is off on that computer.',
  noControl: 'Screen control is off on that computer.',
  adminOff: 'The administrator terminal was turned off on that computer.',
  adminOn: "That computer's terminal became an administrator one while this device waited: open it again to be asked about that.",
  moved: 'That computer moved to another room.',
  password: "That computer's password changed.",
  locked: 'Too many wrong passwords. Try again in a minute.',
  controlled: 'Another device controls that computer.',
  soundHere: 'Only a page on that computer can send its sound.',
  soundTaken: 'Another page on this computer sends its sound already.',
  controlStopped: 'Someone at that computer stopped the control. It can be asked for again in a minute.',
  stopped: 'urletc stopped on that computer.',
}
const CHECK_MS = 30_000
const CLOCK_JUMP_MS = 60_000
const START_WAIT_MS = 20_000
const SILENT_MS = 30_000
const TRAY_WAIT_MS = 60_000 // Windows PowerShell compiles the tray before it shows
const ROOT_GROUPS = ['docker', 'lxd', 'incus', 'libvirt', 'disk']
// start's exit code when its question about an administrator or root account is answered No.
export const DECLINED = 4
// Set on the agent start spawns: start asked already, before its wait began, so the agent
// refuses instead of asking while start waits.
const NO_ASK = 'URLETC_TERM_NO_ASK'
const USAGE = `usage: ${RUN} [start] [--room <code|link>] [--name N] [--no-lan] [--allow-root] [--hidden]
       ${RUN} status | stop | access on|off |${WIN ? ' control on|off |' : ''} room <code|link|->
       ${RUN} ask on|off | password on|off|new|show | idle <minutes>|never | name <name>
       ${RUN} allow <device> [terminal|control|sound|ai] | deny <device>
       ${RUN} agent [--no-tray] [--room <code|link>] [--name N] [--no-lan] [--allow-root]
       ${RUN} connect [<link> | -] [--no-lan] [--timeout S]
       ${RUN} run [<link> | -] [--no-lan] [--timeout S] -- <command…>
       ${RUN} open | ai on|off

start keeps this computer's terminal reachable in the background, in the room whose code or
link --room gives, under this computer's name, with an icon in the ${WIN ? 'notification area' : "desktop's panel"}. While
terminal access is on, devices in that room find it under Tools > Shells and can run commands
here as this account; access off cuts them off, and room moves it to another room. ${
  WIN
    ? `While screen control
is on they can use its mouse and keyboard, from the picture of a screen shared there. `
    : ''
}Options
given to start are saved; agent's apply to that run only. --hidden starts it without a word, as
${WIN ? 'Windows does at sign-in' : 'the desktop does at login once its menu says so'}.${
  WIN
    ? ''
    : `
On a desktop start also puts urletc in the applications menu, with a copy of this file in
~/.local/share/urletc: deleting that folder and ~/.local/share/applications/urletc.desktop
takes it out again.`
}
Ask is on by default: someone here allows each device before it uses anything, the terminal${WIN ? ', the mouse and keyboard, the sound' : ''}
or the AI chat, each asked about on its own. The icon asks, and allow or deny answers the device
code status lists; allow <device> <kind> says which use the yes is meant for.${WIN ? ' Where the icon asks,\nthe yes is its Allow button.' : ''}
allow, ask off and the other changes that let more in are refused from a shell or command a device
started here, and from what they start unless it leaves their session on purpose. A yes lasts while
the device stays, and ${LINGER_MS / 60_000} minutes after it leaves. password on makes devices give this computer's
password too; show prints it, new replaces it. idle turns terminal access${WIN ? ', screen control' : ''} and the AI chat
off after that many minutes with nothing running. Both are off by default, and all three are saved.
On an account that can become root or administrator without a password, start and access on
ask before going on (No exits ${DECLINED}); a yes, or start's --allow-root, is saved.
--no-lan keeps this computer's local and IPv6 addresses from the other side; a device behind
the same router then reaches it only if the router loops connections back, which few do.

connect opens another computer's terminal here (Ctrl+] then q leaves); run runs one command
there and exits with its exit code, or 255 when no agent answered within --timeout (60 s) or
the agent refused. Their link is …/#/shell/<code>/<computer>, the computer named by its name
or its agent id; a computer's password comes from URLETC_TERM_PASSWORD, or is asked for on a
terminal. A link on the command line is visible to other users of this computer and stays in
shell history: put it in URLETC_TERM_LINK or give "-" and paste it on standard input.

open opens this computer's room in your browser. With ai on, the default, this computer
answers the AI chat of the message box there, for every device in the room: it asks
ChatGPT in a Chrome or Edge window of its own, minimized, signed in nowhere, and leaves your own
browser as it is. That needs no terminal access.${BUILD ? `\nbuilt from https://github.com/bernardovazm/urletc/commit/${BUILD}` : ''}`

const COMMANDS = ['start', 'agent', 'status', 'stop', 'access', 'control', 'room', 'ask', 'password', 'idle', 'name', 'allow', 'deny', 'connect', 'run', 'open', 'ai']
/** The one-line reason a room given on the command line is refused with. */
export const BAD_ROOM = "That is not a room link or code: give the room's link, or its code of 1 to 32 letters and digits."
export const BAD_NAME = 'A name is 1 to 32 letters, digits and dashes.'
const DEVICE_CODE = /^[0-9a-f]{8}$/

/** The command and its options, or {error} (printed with the usage) or {error, brief} (alone). */
export function parseArgs(argv) {
  const cmd = !argv.length || argv[0].startsWith('-') ? 'start' : argv[0]
  if (!COMMANDS.includes(cmd)) return { error: `unknown command ${cmd}` }
  const o = {
    cmd,
    room: '',
    roomStdin: false,
    access: null,
    control: null,
    ask: null,
    ai: null,
    password: '',
    idle: null,
    device: '',
    name: '',
    lan: null,
    allowRoot: false,
    tray: true,
    hidden: false,
    window: false,
    link: '',
    timeout: 60_000,
    command: [],
  }
  const client = cmd === 'connect' || cmd === 'run'
  const configures = cmd === 'start' || cmd === 'agent'
  let i = cmd === argv[0] ? 1 : 0
  if (['access', 'control', 'ask', 'ai'].includes(cmd)) {
    if (argv.length !== 2 || !['on', 'off'].includes(argv[1])) return { error: `${cmd} takes on or off` }
    o[cmd] = argv[1] === 'on'
    return o
  }
  if (cmd === 'password') {
    if (argv.length !== 2 || !['on', 'off', 'new', 'show'].includes(argv[1])) return { error: 'password takes on, off, new or show' }
    o.password = argv[1]
    return o
  }
  if (cmd === 'idle') {
    const v = argv[1]
    const n = /^\d{1,6}$/.test(v ?? '') ? Number(v) : v === 'never' ? 0 : -1
    if (argv.length !== 2 || n < 0 || n > IDLE_MAX) return { error: `idle takes minutes, 1 to ${IDLE_MAX}, or never` }
    o.idle = n
    return o
  }
  if (cmd === 'name') {
    if (argv.length !== 2) return { error: 'name takes the name this computer shows in its room' }
    if (!(o.name = core.normName(argv[1]) ?? '')) return { error: BAD_NAME, brief: true }
    return o
  }
  if (cmd === 'allow' || cmd === 'deny') {
    o.device = String(argv[1] ?? '').toLowerCase()
    o.kind = cmd === 'allow' && KINDS.includes(argv[2]) ? argv[2] : ''
    if (argv.length !== (o.kind ? 3 : 2) || !DEVICE_CODE.test(o.device))
      return { error: `${cmd} takes the 8-character code of a device waiting, as status lists it${cmd === 'allow' ? `, and what it is allowed: ${KINDS.join(', ')}` : ''}` }
    return o
  }
  if (cmd === 'room') {
    if (argv.length !== 2) return { error: 'room takes a room link or code, or "-" to read one from standard input' }
    if (argv[1] === '-') o.roomStdin = true
    else if (!(o.room = core.parseRoomInput(argv[1]) ?? '')) return { error: BAD_ROOM, brief: true }
    return o
  }
  for (; i < argv.length; i++) {
    const a = argv[i]
    if (cmd === 'run' && a === '--') {
      o.command = argv.slice(i + 1)
      break
    }
    // --lan is what a start or agent before --no-lan took to share addresses, now the default.
    if ((a === '--lan' || a === '--no-lan') && (client || configures)) o.lan = a === '--lan'
    else if (configures && a === '--allow-root') o.allowRoot = true
    else if (configures && a === '--room') {
      o.room = core.parseRoomInput(argv[++i]) ?? ''
      if (!o.room) return { error: BAD_ROOM, brief: true }
    } else if (configures && a === '--name') {
      o.name = core.normName(argv[++i]) ?? ''
      if (!o.name) return { error: '--name takes 1 to 32 letters, digits and dashes' }
    } else if (cmd === 'agent' && a === '--no-tray') o.tray = false
    else if (cmd === 'start' && a === '--hidden') o.hidden = true
    else if (cmd === 'start' && a === '--window' && !WIN) o.window = true // as the applications menu starts it
    else if (client && a === '--timeout') {
      const s = Number(argv[++i])
      if (!(s >= 1 && s <= 3600)) return { error: '--timeout takes 1 to 3600 seconds' }
      o.timeout = s * 1000
    } else if (client && !o.link && (a === '-' || !a.startsWith('-'))) o.link = a
    else return { error: `unknown option ${a}` }
  }
  if (cmd === 'run' && !o.command.join(' ').trim()) return { error: 'run takes a command after --' }
  return o
}

/** The room in a clipboard that Windows start reads when nothing is saved: only a whole
 *  `<origin>/#/shell/<code>` link, which is what Download App copies, so neither an invite nor
 *  a computer's link (…/#/shell/<code>/<computer>, copied to open someone else's terminal)
 *  ever puts a fresh install in a room. */
export function clipboardRoom(text, origin = ORIGIN) {
  const t = String(text ?? '').trim()
  if (!t.startsWith(`${origin.replace(/\/+$/, '')}/#/shell/`)) return null
  const link = core.parseShellLink(t)
  return link && !link.id && !link.name ? link.code : null
}

/** The shell's environment: what a login shell needs, and nothing that reaches other
 *  programs of this account (ssh-agent, the display, D-Bus, keyrings) or holds a token. */
export function cleanEnv(env, shell, marker) {
  const out = {}
  for (const k of ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LANGUAGE', 'TZ']) if (env[k]) out[k] = env[k]
  for (const [k, v] of Object.entries(env)) if (k.startsWith('LC_')) out[k] = v
  out.SHELL = shell
  out.TERM = 'xterm-256color'
  out.COLORTERM = 'truecolor'
  out.URLETC_TERM = marker
  return out
}

/** An SDP with its host candidates removed: they name this computer's LAN, VPN and container
 *  addresses. Server-reflexive and relay candidates are what reaching it across NAT takes. */
export const stripHostCandidates = (sdp) =>
  sdp
    .split(/\r\n/)
    .filter((l) => !/^a=candidate:\S+ \d+ \S+ \d+ \S+ \d+ typ host\b/.test(l))
    .join('\r\n')

/** Why the agent may not run on this account, or null. */
export function rootEquivalence({ uid, groups, sudoOk }) {
  if (uid === 0) return 'this account is root'
  if (sudoOk) return 'sudo works without a password right now'
  const g = groups.filter((x) => ROOT_GROUPS.includes(x))
  return g.length ? `the account is in the ${g.join(', ')} group${g.length > 1 ? 's' : ''}` : null
}

/**
 * What start or the agent does when the account can become root or administrator without a
 * password (`why`, rootRefusal) and allowRoot is not set: 'ask' where someone can answer, else
 * 'refuse'. start asks with a dialog on Windows, at sign-in too, and on Linux when the desktop
 * started it (`window`), else on a terminal; the agent asks only with its tray, since --no-tray
 * is how services and tests run it. The agent start spawned (noAsk) never asks: start already
 * did, before its wait began.
 */
export function rootAction({ why, allowRoot, cmd, win, tray, tty, window, noAsk }) {
  if (!why || allowRoot) return 'run'
  if (noAsk) return 'refuse'
  if (cmd === 'start') return win || tty || window ? 'ask' : 'refuse'
  return cmd === 'agent' && tray ? 'ask' : 'refuse'
}

/** What terminal access gives on such an account: one sentence, after the reason. */
export const rootRisk = (why) => `${why}, so anyone in the room this computer joins could take over this whole computer, not just this account.`

const START_ANYWAY = 'Start anyway?'
/** The question, as the Windows dialog and the terminal show it; `act` is what Yes does. */
export function rootQuestion(why, tty = false, act = START_ANYWAY) {
  const risk = rootRisk(why)
  return `${risk[0].toUpperCase()}${risk.slice(1)}${tty ? `\n${act} [y/N] ` : `\n\n${act}`}`
}
/** What a device in the room can be let into, each with a setting of its own. */
const OFFERS = {
  access: { name: 'Terminal access', anyway: 'Turn terminal access on anyway?', off: BYE.accessOff, ends: 'shell' },
  control: { name: 'Screen control', anyway: 'Turn screen control on anyway?', off: BYE.controlOff, ends: 'control' },
}
/** Whether anything is on that a device in the room could use. */
const offers = (c) => c.access || (CAN_CONTROL && c.control)

/** An answer typed at "Start anyway? [y/N]": y or yes in any case; anything else is No. */
export const isYes = (line) => /^\s*y(es)?\s*$/i.test(String(line ?? ''))

/**
 * A streaming filter that removes exact byte sequences from terminal output, across chunk
 * boundaries: a tail that could begin one is held until the next chunk.
 */
export function dropSequences(seqs) {
  const list = seqs.map((s) => Buffer.from(s, 'latin1'))
  const longest = Math.max(...list.map((s) => s.length))
  let carry = Buffer.alloc(0)
  return (chunk) => {
    let b = Buffer.concat([carry, chunk])
    for (const s of list) for (let i = b.indexOf(s); i >= 0; i = b.indexOf(s, i)) b = Buffer.concat([b.subarray(0, i), b.subarray(i + s.length)])
    let keep = 0
    for (let n = Math.min(longest - 1, b.length); n > 0 && !keep; n--) if (list.some((s) => s.subarray(0, n).equals(b.subarray(b.length - n)))) keep = n
    carry = Buffer.from(b.subarray(b.length - keep))
    return b.subarray(0, b.length - keep)
  }
}

// Windows' pseudo console asks its terminal for win32-input-mode (CSI ? 9001 h) when it starts.
// That request is for the agent, which writes plain bytes to it; passed on to the console that
// `connect` runs in, it switches that console's input to one escape sequence per key event,
// after which Ctrl+] no longer arrives as a byte and the console cannot leave. A program in the
// remote shell could print it too, so `connect` removes it from everything it writes.
export const HOST_DROPPED = ['\x1b[?9001h', '\x1b[?9001l']

/**
 * A streaming filter that drops the OSC sequences numbered in `dropped` from terminal output,
 * across chunk boundaries. systemd's shell integration (/etc/profile.d, systemd 257+) prints
 * OSC 3008 context on every prompt, carrying the machine id, boot id and hostname: invisible
 * on screen, so nothing a person expects to be handing out. An unterminated sequence is let go
 * after 4 KiB, so a stray one cannot swallow the session.
 */
export function oscFilter(dropped = ['3008']) {
  let st = 'text'
  let held = []
  let num = ''
  let swallowed = 0
  return (chunk) => {
    const out = []
    for (const b of chunk) {
      if (st === 'text') {
        if (b === 0x1b) {
          st = 'esc'
          held = [b]
        } else out.push(b)
      } else if (st === 'esc') {
        if (b === 0x5d) {
          st = 'num'
          num = ''
          held.push(b)
        } else {
          out.push(...held, b)
          held = []
          st = 'text'
        }
      } else if (st === 'num') {
        if (b >= 0x30 && b <= 0x39 && num.length < 8) {
          num += String.fromCharCode(b)
          held.push(b)
        } else if (b === 0x3b && dropped.includes(num)) {
          st = 'drop'
          held = []
          swallowed = 0
        } else {
          out.push(...held, b)
          held = []
          st = 'text'
        }
      } else {
        // inside a dropped sequence: BEL or ESC \ ends it
        if (++swallowed > 4096) st = 'text'
        else if (st === 'dropEsc') st = b === 0x5c ? 'text' : 'drop'
        else if (b === 0x07) st = 'text'
        else if (b === 0x1b) st = 'dropEsc'
      }
    }
    return Uint8Array.from(out)
  }
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sha = (b) => createHash('sha256').update(b).digest('hex')
const hhmm = (t) => new Date(t).toTimeString().slice(0, 5)
const b64 = (s, n) => {
  try {
    const x = core.fromB64u(String(s ?? ''))
    return x.length === n ? x : null
  } catch {
    return null
  }
}
const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

// ---------- files ----------

// On Windows under %LOCALAPPDATA%, which only this account can read.
function stateDir() {
  const base = WIN ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local') : process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state')
  const d = process.env.URLETC_TERM_HOME || path.join(base, 'urletc', 'term')
  mkdirSync(path.join(d, 'run'), { recursive: true, mode: 0o700 })
  chmodSync(d, 0o700)
  return d
}
const statePath = (...f) => path.join(stateDir(), ...f)
function writePrivate(file, text) {
  writeFileSync(file, text, { mode: 0o600 })
  chmodSync(file, 0o600)
}

/** Where the Linux control socket lives: XDG_RUNTIME_DIR, or a directory in /tmp, which another
 *  account could have made first, so it is used only when it is this account's alone. */
function runDir() {
  if (WIN || process.env.URLETC_TERM_HOME) return statePath('run')
  const base = process.env.XDG_RUNTIME_DIR && existsSync(process.env.XDG_RUNTIME_DIR) ? process.env.XDG_RUNTIME_DIR : os.tmpdir()
  // Named as before the program was called urletc: an agent of an earlier version still
  // running listens here, and a second agent has to find it.
  const d = path.join(base, `urletc-term-${process.getuid()}`)
  mkdirSync(d, { recursive: true, mode: 0o700 })
  const st = lstatSync(d)
  if (!st.isDirectory() || st.uid !== process.getuid() || st.mode & 0o077) throw new Error(`${d} has to be a directory of this account that no one else can open.`)
  return d
}

function machineId() {
  if (WIN) return win.machineGuid() ?? ''
  for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id'])
    try {
      const s = readFileSync(f, 'utf8').trim()
      if (s) return s
    } catch {
      /* the next one */
    }
  return ''
}

const CONFIG_VERSION = 3

function saveConfig(c) {
  const { machine, code, name, lan, allowRoot, access, control, ask, askOffIn, password, idle, ai, key } = c
  writePrivate(
    statePath('agent.json'),
    `${JSON.stringify({ v: CONFIG_VERSION, machine, code: code || undefined, name, noLan: !lan, allowRoot, access, control, ask, askSince: ASK_SINCE, askOffIn: askOffIn || undefined, password: password || null, idle, ai, key }, null, 2)}\n`,
  )
}

/**
 * agent.json as {v, machine, code, name, lan, allowRoot, access, control, ask, askOffIn, password, idle, ai, key};
 * code is '' when no room is known, askOffIn is the short code asking was turned off in (askPatch),
 * and password null when none is required. A file of the version
 * before shell rooms (v 1) keeps its name, options and key, so the pins devices hold and the
 * control pipe's name stay; its room and password reach nothing now and are dropped, and the
 * settings it did not have take their defaults. A file that is missing, broken or was written
 * on another computer is made again with a fresh key and no room: a home folder shared between
 * computers must not make two agents answer with one key.
 */
async function loadConfig() {
  const c = readJson(statePath('agent.json'))
  // An id that could not be read (reg.exe slow at sign-in, or refused) says nothing about the
  // computer: the file's own id stands, so its key, room and settings stay.
  const machine = machineId() || (typeof c?.machine === 'string' ? c.machine : '')
  const known = (c?.v === 1 || c?.v === CONFIG_VERSION) && c.machine === machine && typeof c.key === 'string'
  let key = known ? c.key : ''
  try {
    if (key) await agentKeys(key)
  } catch {
    key = ''
  }
  if (!key) {
    const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])
    key = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64')
  }
  const same = known && key === c.key
  const v3 = same && c.v === CONFIG_VERSION
  const cfg = {
    v: CONFIG_VERSION,
    machine,
    code: (v3 && core.normCode(c.code)) || '',
    name: (same && core.normName(c.name)) || core.defaultName(os.hostname()),
    // Two earlier names are ignored, because each came to hold a "no" nobody had chosen: lan,
    // whose false was the default, and hideLan, set by any setting changed on a running agent.
    lan: !(same && c.noLan === true),
    allowRoot: same && !!c.allowRoot,
    access: same && typeof c.access === 'boolean' ? c.access : ACCESS_DEFAULT,
    // A file from before it was a setting of its own: it came with terminal access then.
    control: same && typeof c.control === 'boolean' ? c.control : same && typeof c.access === 'boolean' ? c.access : ACCESS_DEFAULT,
    ask: v3 && c.askSince === ASK_SINCE && typeof c.ask === 'boolean' ? c.ask : ASK_DEFAULT,
    askSince: ASK_SINCE,
    askOffIn: (v3 && core.normCode(c.askOffIn)) || '',
    password: (v3 && core.normPassword(c.password)) || null,
    idle: v3 && Number.isInteger(c.idle) && c.idle >= 0 && c.idle <= IDLE_MAX ? c.idle : IDLE_DEFAULT,
    ai: !(v3 && c.ai === false),
    key,
  }
  const stored = c && {
    v: c.v,
    machine: c.machine,
    code: c.code || '',
    name: c.name,
    lan: typeof c.noLan === 'boolean' ? !c.noLan : undefined,
    allowRoot: c.allowRoot,
    access: c.access,
    control: c.control,
    ask: c.ask,
    askSince: c.askSince,
    askOffIn: c.askOffIn || '',
    password: c.password,
    idle: c.idle,
    ai: c.ai,
    key: c.key,
  }
  if (JSON.stringify(stored) !== JSON.stringify(cfg)) saveConfig(cfg)
  return cfg
}

/** Whether a room asks by itself: its code is short enough to guess (core.weakCode), no password
 *  guards it, and asking was not turned off in that very room. */
export const askForcedIn = (c) => core.weakCode(c.code) && !c.password && c.askOffIn !== c.code
/** Whether each device is asked about, by the ask setting or by the room. */
export const asksFirst = (c) => askForcedIn(c) || (c.ask && !(c.askOffIn && c.askOffIn === c.code))
/** What turning that on or off saves. Off where the room asks by itself counts for that room alone:
 *  the setting stays as it is for the others, and the next short code asks again. */
export const askPatch = (on, c) => (on ? { ask: true, askOffIn: '' } : askForcedIn(c) ? { askOffIn: c.code } : { ask: false, askOffIn: '' })
/** Whether control request `op` would let a device in or widen what this computer offers: such a
 *  request needs a person here, which a command cannot show (the agent's `refusal`). Turning
 *  something off, asking on, a new password or a shorter idle time never does. */
export function widens(op, req, c) {
  if (op === 'allow') return true
  if (op === 'ask') return req?.on === false && asksFirst(c)
  if (op === 'access' || op === 'control') return req?.on === true && !c[op]
  if (op === 'ai') return req?.on === true && !c.ai
  if (op === 'password') return req?.to === 'off' && !!c.password
  if (op === 'idle') return Number.isInteger(req?.minutes) && c.idle > 0 && (req.minutes === 0 || req.minutes > c.idle)
  // Asking can hang on the room: a short code asks by itself, and one where it was turned off does not.
  if (op === 'room') {
    const code = core.parseRoomInput(req?.code)
    return !!code && code !== c.code && asksFirst(c) && !asksFirst({ ...c, code })
  }
  return false
}
/** Why `refusal` turns a request away. */
export const NOT_HERE = {
  window: "Allow it in its question on this computer's screen: a yes from a command could come from any program here.",
  busy: "Not while a device uses this computer's terminal or mouse and keyboard: a program it started could be the one asking. Use the icon's menu, or turn access and control off first.",
  busyBare: "Not while a device uses this computer's terminal or mouse and keyboard: a program it started could be the one asking. Turn access and control off first, or start urletc with its icon and use its menu.",
  device: 'Not from a shell or command of a device connected here: someone at this computer does that, from a terminal of their own or the icon\'s menu.',
  unknown: 'urletc could not tell which program asked, so it changes nothing that lets someone in. Run it again from a terminal of this computer.',
}

/** agent.json as it is on disk now when it is still the file `cfg` came from (this version,
 *  this machine, this key), with lan as saveConfig takes it, else null. */
function savedConfig(cfg) {
  const c = readJson(statePath('agent.json'))
  return c?.v === CONFIG_VERSION && c.machine === cfg.machine && c.key === cfg.key ? { ...c, lan: c.noLan !== true } : null
}

/** The agent's signing key and its public half, from agent.json's pkcs8. */
async function agentKeys(pkcs8) {
  const der = Buffer.from(pkcs8, 'base64')
  const jwk = await crypto.subtle.exportKey('jwk', await crypto.subtle.importKey('pkcs8', der, 'Ed25519', true, ['sign']))
  const pub = core.fromB64u(jwk.x)
  return { privateKey: await crypto.subtle.importKey('pkcs8', der, 'Ed25519', false, ['sign']), pub, id: await core.agentId(pub) }
}

// ---------- processes ----------

function procStat(pid) {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const f = s.slice(s.lastIndexOf(')') + 2).split(' ')
    return { state: f[0], ppid: Number(f[1]), pgrp: Number(f[2]), sid: Number(f[3]) }
  } catch {
    return null
  }
}

/** Every process this account can see that belongs to one shell or command: in its session, or
 *  carrying its environment marker (setsid and nohup jobs keep it). */
export function sessionProcesses(sid, marker, self = process.pid) {
  const out = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (pid === self) continue
    const st = procStat(pid)
    if (!st) continue
    let tagged = st.sid === sid
    if (!tagged) {
      try {
        tagged = readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').includes(`URLETC_TERM=${marker}`)
      } catch {
        /* another account's process, or gone */
      }
    }
    if (tagged) out.push(pid)
  }
  return out
}

/**
 * Whether process `pid` was started by a device's shell or command: it, or a process it comes
 * from, is in the session of one of `tags` ({sid, marker}) or carries its marker, as killSession
 * finds them. 'device', 'local', or 'gone' when a process on the way cannot be read. A process
 * that left its session, dropped the marker and was handed to init reads as local: killSession
 * misses it too, and it can as well edit agent.json and start the agent again.
 */
export function startedBy(pid, tags, self = process.pid) {
  const sids = new Set(tags.map((t) => t.sid).filter(Boolean))
  const marks = new Set(tags.map((t) => `URLETC_TERM=${t.marker}`))
  let child = 0
  for (let p = pid, n = 0; p > 1 && p !== self && n < 4096; n++) {
    const st = procStat(p)
    if (!st) {
      // A parent that exited is gone from /proc only once its children have another. One that is
      // still the parent and cannot be read belongs to another account, hidden by hidepid (a display
      // manager, login, sshd): this account's processes end there.
      const again = child && procStat(child)
      if (!again) return 'gone'
      if (again.ppid === p) return 'local'
      p = again.ppid
      continue
    }
    if (sids.has(st.sid)) return 'device'
    try {
      if (readFileSync(`/proc/${p}/environ`, 'latin1').split('\0').some((e) => marks.has(e))) return 'device'
    } catch {
      /* another account's process: none of these runs as another */
    }
    child = p
    p = st.ppid
  }
  return 'local'
}

function signalAll(pids, sig) {
  for (const pid of pids) {
    try {
      process.kill(pid, sig)
    } catch {
      /* gone */
    }
  }
}

/** Hangs up a session, then kills what is left of it. */
async function killSession(sid, marker) {
  const members = () => sessionProcesses(sid, marker)
  signalAll(members(), 'SIGHUP')
  signalAll(members(), 'SIGCONT')
  for (let i = 0; i < 20 && members().length; i++) await sleep(100)
  signalAll(members(), 'SIGKILL')
}

const loginShell = () => (process.env.SHELL && existsSync(process.env.SHELL) ? process.env.SHELL : '/bin/sh')
// Shells that read `eval " $VAR"` the POSIX way; any other login shell (nushell, xonsh,
// pwsh, …) runs commands through /bin/sh.
const EVAL_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'yash', 'fish', 'busybox'])

/** A login shell in the home folder, on a pseudo-terminal of its own through util-linux
 *  script(1), in a session of its own. */
async function linuxPty({ cols, rows, marker }) {
  const shell = loginShell()
  // script(1) runs its -c string with $SHELL -c, so it gets /bin/sh: a nushell or pwsh login
  // shell cannot read the POSIX line. The login shell gets its own SHELL back through exec.
  const line = `stty rows ${rows} cols ${cols} 2>/dev/null; SHELL=${shq(shell)} exec ${shq(shell)} -l`
  const child = spawn('script', ['-qfec', line, '/dev/null'], {
    env: cleanEnv(process.env, '/bin/sh', marker),
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: os.homedir(),
    detached: true,
  })
  // A failed fork (EAGAIN at the account's process limit) arrives as 'error'; unheard, it
  // would end the agent and every other session.
  let failed = null
  child.on('error', (e) => (failed = e))
  let shellPid = 0
  let slave = ''
  // Until the child has moved the pty onto fd 0, fd 0 is still the agent's pipe.
  for (let i = 0; i < 100 && !failed && !slave.startsWith('/dev/pts/'); i++) {
    await sleep(20)
    try {
      shellPid = Number(readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8').trim().split(/\s+/)[0]) || 0
      if (shellPid) slave = readlinkSync(`/proc/${shellPid}/fd/0`)
    } catch {
      /* not forked yet */
    }
  }
  if (failed || !slave.startsWith('/dev/pts/')) {
    if (!failed) child.kill('SIGKILL')
    throw new Error('Could not start a terminal for the shell.')
  }
  const shellSid = procStat(shellPid)?.sid ?? shellPid
  let resizeTimer = null
  child.stderr.on('data', () => {})
  // Input that arrives after script(1) is gone fails with EPIPE; 'exit' ends the shell.
  child.stdin.on('error', () => {})
  return {
    sid: shellSid,
    write: (b) => child.stdin.write(b),
    onData: (fn) => child.stdout.on('data', fn),
    pause: () => child.stdout.pause(),
    resume: () => child.stdout.resume(),
    onExit: (fn) => child.on('exit', fn),
    resize(c, r) {
      clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => spawn('stty', ['-F', slave, 'rows', String(r), 'cols', String(c)], { stdio: 'ignore' }).on('error', () => {}), 100)
    },
    async kill() {
      try {
        child.stdin.end()
      } catch {
        /* closed */
      }
      await killSession(shellSid, marker)
      child.kill('SIGKILL')
    },
  }
}

/** One command through the login shell, with no terminal and no input, in a session of its own. */
// The command goes through the environment, which only this account can read, rather than
// argv, which every account sees in ps.
function linuxRun({ command, marker }) {
  const login = loginShell()
  const shell = EVAL_SHELLS.has(path.basename(login)) ? login : '/bin/sh'
  let child
  try {
    // The space keeps a command that starts with "-" from being read as an option to eval.
    child = spawn(shell, ['-c', 'eval " $URLETC_TERM_COMMAND"'], {
      env: { ...cleanEnv(process.env, shell, marker), URLETC_TERM_COMMAND: command },
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: os.homedir(),
      detached: true,
    })
  } catch (e) {
    return Promise.reject(e)
  }
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('spawn', () =>
      resolve({
        sid: child.pid,
        onData(fn) {
          child.stdout.on('data', (b) => fn('out', b))
          child.stderr.on('data', (b) => fn('err', b))
        },
        // Its output is complete when the pipes close; a job it left running can hold them open,
        // so exit counts half a second after the process is gone.
        onExit(fn) {
          let code = null
          const fire = () => {
            if (code === null) return
            fn(code)
            code = null
          }
          child.on('exit', (c, sig) => {
            code = c ?? 128 + (os.constants.signals[sig] ?? 0)
            setTimeout(fire, 500)
          })
          child.on('close', fire)
        },
        pause() {
          child.stdout.pause()
          child.stderr.pause()
        },
        resume() {
          child.stdout.resume()
          child.stderr.resume()
        },
        kill: () => killSession(child.pid, marker),
      }),
    )
  })
}

const windowsPty = ({ cols, rows, marker, admin }) =>
  win.winPty({ dir: stateDir(), admin, argv: [win.sys32('WindowsPowerShell\\v1.0\\powershell.exe'), '-NoLogo'], cwd: os.homedir(), env: win.cleanWinEnv(process.env, marker), cols, rows })
const windowsRun = ({ command, marker, admin }) => win.winExec({ dir: stateDir(), admin, command, cwd: os.homedir(), env: win.cleanWinEnv(process.env, marker) })

// ---------- persistence points ----------

/** Label → digest of the places a program makes itself start again. Spawns and reads
 *  synchronously, so the agent runs it in a child (snapshot below). */
async function persistenceSnapshot() {
  const home = os.homedir()
  const snap = new Map()
  // meta: size and time instead of the content, for trees too big to read before each shell.
  const file = (p, label = p, meta = false) => {
    try {
      const st = statSync(p)
      if (st.isDirectory()) {
        for (const n of readdirSync(p).sort()) file(path.join(p, n), path.join(label, n), meta)
      } else snap.set(label, meta ? `${st.size}:${st.mtimeMs}` : sha(readFileSync(p)))
    } catch {
      snap.set(label, 'absent')
    }
  }
  if (WIN) await win.windowsPersistence(snap, file, sha)
  else {
    for (const f of [
      '.bashrc',
      '.bash_profile',
      '.bash_login',
      '.profile',
      '.zshrc',
      '.zprofile',
      '.zshenv',
      '.config/fish/config.fish',
      '.ssh/authorized_keys',
      '.ssh/config',
      '.config/systemd/user',
    ])
      file(path.join(home, f), `~/${f}`)
    // What Start with the computer writes has a label of its own, by which the report tells the
    // tray's change from a device's. The folder comes with the first entry, and alone starts nothing.
    if (existsSync(linux.autostartDir())) file(linux.autostartDir(), '~/.config/autostart')
    snap.delete('~/.config/autostart/urletc.desktop')
    snap.set(linux.OWN_RUN_LABEL, await linux.ownRunEntry(sha))
  }
  // Whoever edits this program owns the next session too. The single file or the exe is all of
  // it; a checkout runs scripts/ plus the shared core and whatever npm installs.
  if (BUILD) file(SELF, 'this program')
  else {
    const root = path.resolve(path.dirname(SELF), '..')
    for (const f of ['scripts', 'src/p2p/term-core.mjs', 'package.json', 'package-lock.json']) file(path.join(root, f), `checkout/${f}`)
  }
  if (WIN) return snap
  const cmd = (label, bin, args, pick = (s) => s) => {
    const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 5000 })
    snap.set(label, r.error ? 'unavailable' : sha(pick(String(r.stdout))))
  }
  cmd('crontab', 'crontab', ['-l'])
  // Without scopes: every terminal tab, tmux pane, snap or desktop app launch anywhere in the
  // session adds a transient one for the processes it already started, and a scope starts
  // nothing. A transient service, timer, path or socket is still listed here and below. Nor the
  // unit systemd generates from this program's own autostart entry, which has its label above.
  cmd('systemd user unit files', 'systemctl', ['--user', 'list-unit-files', '--no-legend', '--no-pager'], (s) =>
    s
      .split('\n')
      .filter((l) => !/^(\S+\.scope|app-urletc@autostart\.service\s+generated)\s/.test(l))
      .join('\n'),
  )
  // Names only, of the kinds that start something: a transient `systemd-run --user` service
  // shows up, while the states of devices, mounts, app scopes and timer runs, which change on
  // their own over hours, do not.
  cmd('systemd user units', 'systemctl', ['--user', 'list-units', '--all', '--no-legend', '--no-pager', '--plain', '--type=service,timer,path,socket'], (s) =>
    s
      .split('\n')
      .map((l) => l.split(/\s+/)[0])
      .join('\n'),
  )
  return snap
}

/** persistenceSnapshot from a child process, or null when it failed. */
function snapshot() {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [...SELF_ARGV, SNAPSHOT], { encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, out) => {
      try {
        resolve(err ? null : new Map(Object.entries(JSON.parse(out))))
      } catch {
        resolve(null)
      }
    })
    if (WIN) win.ahead(child.pid)
  })
}

/** What differs between two snapshots: `changed`, `lost`, which only the first could read, and
 *  `late`, which only the second could. A device can bring about a lost one, with a key too long to
 *  read in time, so it is told like a change; a late one says nothing either way. */
export const persistenceDiff = (before, after) => {
  const d = { changed: [], lost: [], late: [] }
  for (const k of new Set([...before.keys(), ...after.keys()]))
    if (before.get(k) !== after.get(k)) (after.get(k) === 'unavailable' ? d.lost : before.get(k) === 'unavailable' ? d.late : d.changed).push(k)
  return d
}

// ---------- WebRTC ----------

/** The local address of the default route for `family` (4 or 6), or '': a connected UDP socket
 *  takes the address the routing table would send from, and connecting sends nothing. */
function routeSource(family) {
  return new Promise((resolve) => {
    const s = dgram.createSocket(family === 6 ? 'udp6' : 'udp4')
    const done = (a) => {
      try {
        s.close()
      } catch {
        /* closed */
      }
      resolve(a)
    }
    s.on('error', () => done(''))
    try {
      s.connect(53, family === 6 ? '2606:4700:4700::1111' : '1.1.1.1', () => {
        try {
          done(s.address().address)
        } catch {
          done('')
        }
      })
    } catch {
      done('')
    }
  })
}

/** The default route's addresses, read again every 30 s so a change of network is followed by
 *  the next connection. */
const ROUTE = { udp4: '', udp6: '' }
/** What the agent saw of its connections since it started, for the tray's Details window. */
const NET = { tried: 0, connected: 0, failed: 0, lastFailed: 0, srflx: false }
let routeTimer = null
export async function watchRoute() {
  const read = async () => {
    const [udp4, udp6] = await Promise.all([routeSource(4), routeSource(6)])
    ROUTE.udp4 = udp4
    // A link-local or unique-local IPv6 source reaches nothing outside this network.
    ROUTE.udp6 = /^(fe80|fc|fd)/i.test(udp6) ? '' : udp6
  }
  await read()
  if (!routeTimer) {
    routeTimer = setInterval(() => void read(), 30_000)
    routeTimer.unref?.()
  }
}

/** werift's RTCPeerConnection with this program's transport rules: ICE on the default route's
 *  interface (ROUTE), host and IPv6 candidates kept back under --no-lan, and on the agent inbound
 *  bytes counted per connection before Trystero buffers anything (its reassembly has no cap). */
function peerConnection(Base, lan, metered) {
  const meter = (channel, pc) => {
    let inner = null
    let windowStart = Date.now()
    let windowBytes = 0
    const wrapped = (e) => {
      const n = e?.data?.byteLength ?? e?.data?.length ?? 0
      const now = Date.now()
      if (now - windowStart > 1000) {
        windowStart = now
        windowBytes = 0
      }
      windowBytes += n
      if (windowBytes > MAX_INBOUND_RATE) {
        pc.close()
        return
      }
      inner?.(e)
    }
    Object.defineProperty(channel, 'onmessage', {
      configurable: true,
      get: () => (inner ? wrapped : null),
      set: (fn) => {
        inner = fn
      },
    })
  }
  return class extends Base {
    constructor(config = {}) {
      const udp6 = lan ? ROUTE.udp6 : ''
      const iface = ROUTE.udp4 ? { iceInterfaceAddresses: { udp4: ROUTE.udp4, ...(udp6 ? { udp6 } : {}) } } : {}
      super({ ...config, iceUseIpv4: true, iceUseIpv6: !!udp6, ...iface })
      closeWhenLost(this)
      if (metered) {
        this.connectionStateChange?.subscribe?.((state) => {
          if (state === 'connecting') NET.tried++
          else if (state === 'connected') NET.connected++
          else if (state === 'failed') {
            NET.failed++
            NET.lastFailed = Date.now()
          }
        })
        this.onIceCandidate?.subscribe?.((c) => {
          if (/ typ srflx\b/.test(c?.candidate ?? '')) NET.srflx = true
        })
      }
    }
    get localDescription() {
      const d = super.localDescription
      return d && !lan ? { type: d.type, sdp: stripHostCandidates(d.sdp) } : d
    }
    get onicecandidate() {
      return super.onicecandidate
    }
    set onicecandidate(fn) {
      super.onicecandidate = fn && !lan ? (ev) => (/ typ host\b/.test(ev?.candidate?.candidate ?? '') ? undefined : fn(ev)) : fn
    }
    get ondatachannel() {
      return super.ondatachannel
    }
    set ondatachannel(fn) {
      super.ondatachannel = fn
        ? (ev) => {
            this.urletcChannel = ev.channel
            if (metered) meter(ev.channel, this)
            fn(ev)
          }
        : fn
    }
    createDataChannel(label, opts) {
      const ch = super.createDataChannel(label, opts)
      this.urletcChannel = ch
      if (metered) meter(ch, this)
      return ch
    }
  }
}

/**
 * Resolves true once the peer's data channel can take `n` more bytes without Trystero waiting
 * on it, false when it closed or took nothing for STALL_MS. Trystero waits at most 10 s for a
 * full channel and then drops the rest of the message while its send still resolves; the next
 * sealed frame would then arrive out of order. Each frame is held here instead, before it is
 * handed over.
 */
async function channelRoom(pc, n) {
  if (!pc) return false
  const ch = pc.urletcChannel
  if (!ch) return true
  const limit = Math.max(0, ch.bufferedAmountLowThreshold - n)
  const deadline = Date.now() + STALL_MS
  while (ch.readyState === 'open' && ch.bufferedAmount > limit) {
    if (Date.now() > deadline) return false
    await sleep(10)
  }
  return ch.readyState === 'open'
}

let trystero = null
/** Trystero, whose answers go over every open relay (src/p2p/relay-core.mjs). */
async function rendezvous() {
  if (trystero) return trystero
  trystero = await import('trystero/nostr')
  globalThis.WebSocket = answersOverAll(globalThis.WebSocket, trystero.getRelaySockets, trystero.createEvent)
  return trystero
}

// How long a connection outlives its room: until the last bytes are on the wire. Trystero's own two
// minutes are for another room of the same app, and each room here is an app of its own. A program
// back in its room within them found such a connection still there, and the two could stay connected
// without ever greeting each other.
const LAST_BYTES_MS = 300

export function joinShellRoom(joinRoom, PC, d) {
  const room = joinRoom(
    {
      appId: `${APP_ID}/${d.roomId}`,
      password: d.password,
      relayConfig: { urls: core.TERM_RELAYS },
      rtcConfig: { iceServers: core.STUN_SERVERS },
      rtcPolyfill: PC,
      _test_only_sharedPeerIdleMs: LAST_BYTES_MS,
    },
    d.roomId,
  )
  return {
    room,
    roomId: d.roomId,
    psk: d.psk,
    th: room.makeAction('th'),
    tf: room.makeAction('tf'),
    /** Leaves once the goodbyes had time to be read, and is back when the room's connections are
     *  closed: the same room can be joined again then. They stay open until it has left, because a
     *  room still in place offers another to a page that lost its own, and that one ends with it. */
    async leave() {
      if (Object.keys(room.getPeers()).length) await sleep(600)
      await Promise.race([room.leave().catch(() => {}), sleep(2000)])
      await sleep(LAST_BYTES_MS + 100)
    },
  }
}

/** Whether the other end of a connection is on this computer: ICE settled on an address of its own.
 *  A page gives its local addresses as .local names, and what it sends still comes from one. */
async function portHere(pc) {
  try {
    const stats = [...(await pc.getStats()).values()]
    const by = (id) => stats.find((s) => s.id === id)
    const remote = by(by(stats.find((s) => s.type === 'transport')?.selectedCandidatePairId)?.remoteCandidateId)
    const address = remote?.address ?? remote?.ip
    return address && Object.values(os.networkInterfaces()).some((list) => list?.some((a) => a.address === address)) ? remote.port : 0
  } catch {
    return 0
  }
}

// ---------- control channel ----------

const controlFile = () => statePath('run', 'control.json')

/** The running agent's answer to one request (`args` go along with op), or null when none
 *  answers; `silent` is called when one is there and lets the time run out. An agent that asks
 *  this process to show it is the one asking (`prove`) gets the word as its name for a moment. */
export function control(op, timeoutMs = 5000, args = {}, silent = null) {
  const info = readJson(controlFile())
  if (typeof info?.pipe !== 'string' || typeof info?.token !== 'string') return Promise.resolve(null)
  return new Promise((resolve) => {
    let got = ''
    let title = null
    const line = JSON.stringify({ ...args, token: info.token, op, pid: process.pid })
    const c = net.connect(info.pipe, () => c.write(`${line}\n`))
    const done = (v) => {
      c.destroy()
      if (title !== null) process.title = title
      title = null
      resolve(v)
    }
    c.setTimeout(timeoutMs, () => {
      silent?.()
      done(null)
    })
    c.on('error', () => done(null))
    c.on('end', () => done(null))
    c.on('data', (d) => {
      got += d.toString('utf8')
      for (let i = got.indexOf('\n'); i >= 0; i = got.indexOf('\n')) {
        let m = null
        try {
          m = JSON.parse(got.slice(0, i))
        } catch {
          return done(null)
        }
        got = got.slice(i + 1)
        // The word counts for this request alone: whoever stands between this process and the agent
        // could otherwise have it prove another one.
        if (typeof m?.prove !== 'string' || !PROOF.test(m.prove) || m.of !== proofOf(line) || title !== null) return done(m)
        title = process.title
        process.title = m.prove
        c.write('{"proved":true}\n')
      }
    })
  })
}
/** The word an agent asks a requesting process to take as its name: 15 characters at most, as
 *  /proc/<pid>/comm holds. */
const PROOF = /^[0-9a-f]{12}$/
/** What the agent names the request by when it asks for the word. */
const proofOf = (line) => createHash('sha256').update(line).digest('hex').slice(0, 32)

/** What the running agent says of itself, or null when none runs. One that is there and says nothing
 *  is an error: taken for not running, it would keep terminal access on after `access off` or `stop`
 *  said otherwise. A computer short of memory can need longer than the 5 s of control. */
async function whoRuns() {
  let silent = false
  const i = await control('status', SILENT_MS, {}, () => (silent = true))
  if (!silent) return i
  const pid = readJson(controlFile())?.pid
  throw new Error(`it is running (pid ${pid}) and has not answered for ${SILENT_MS / 1000} s, so it goes on as it was. Try again, or end it: ${WIN ? 'taskkill /F /PID' : 'kill -9'} ${pid}`)
}

const listen = (server, where) =>
  new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(where, () => {
      server.off('error', reject)
      resolve()
    })
  })

/** Serves `handle(op, request, prove)` to whoever presents the token in control.json; returns the
 *  close. The Windows pipe is named from the agent key, which only this account can read: a second
 *  agent of the account fails to create it, and another account cannot create it first.
 *
 *  `prove()` resolves to the pid of the process that asked, or 0 where that cannot be shown. On
 *  Linux a process says its pid and is asked to take a random word as its name, which only that
 *  process can do (/proc/<pid>/comm, PR_SET_NAME); the token only says it runs as this account.
 *  Windows tells a pipe's client only to native code, so there it is 0. */
export async function serveControl(handle, secret) {
  const token = randomBytes(16).toString('hex')
  const server = net.createServer((c) => {
    let got = ''
    let req = null
    let asked = '' // the request as it came
    let next = null // what waits for the line after the request
    c.setTimeout(5000, () => c.destroy())
    c.on('error', () => {})
    c.on('close', () => next?.(''))
    const prove = () =>
      new Promise((resolve) => {
        const pid = req.pid
        if (WIN || !Number.isSafeInteger(pid) || pid < 2 || next) return resolve(0)
        const word = randomBytes(6).toString('hex')
        const timer = setTimeout(() => next?.(''), 5000)
        next = (line) => {
          clearTimeout(timer)
          next = null
          let said = ''
          try {
            said = line && readFileSync(`/proc/${pid}/comm`, 'utf8').trim()
          } catch {
            /* gone */
          }
          resolve(said === word ? pid : 0)
        }
        c.write(`${JSON.stringify({ prove: word, of: proofOf(asked) })}\n`)
      })
    const onData = (d) => {
      got += d.toString('utf8')
      if (got.length > 4096) return c.destroy()
      const i = got.indexOf('\n')
      if (i < 0) return
      const line = got.slice(0, i)
      got = got.slice(i + 1)
      if (req) return next?.(line)
      asked = line
      try {
        req = JSON.parse(line)
      } catch {
        /* dropped below */
      }
      const t = Buffer.from(String(req?.token ?? ''))
      if (t.length !== token.length || !timingSafeEqual(t, Buffer.from(token))) return c.destroy()
      c.setTimeout(0)
      Promise.resolve()
        .then(() => handle(String(req.op), req, prove))
        .then(
          (ans) => c.end(`${JSON.stringify(ans)}\n`),
          (e) => c.end(`${JSON.stringify({ error: String(e?.message ?? e) })}\n`),
        )
    }
    c.on('data', onData)
  })
  let where
  if (WIN) {
    // Named as before the program was called urletc, so a second agent fails to create it
    // while one of an earlier version still runs.
    where = `\\\\.\\pipe\\urletc-term-${sha(`urletc/term/pipe|${secret}`).slice(0, 32)}`
    try {
      await listen(server, where)
    } catch (e) {
      if (e?.code === 'EADDRINUSE') throw new Error('urletc is already running for this account.', { cause: e })
      throw e
    }
  } else {
    where = path.join(runDir(), 'control.sock')
    if (Buffer.byteLength(where) > 107) throw new Error(`${where} is too long for a Unix socket: give URLETC_TERM_HOME a shorter path.`)
    try {
      await listen(server, where)
    } catch (e) {
      if (e?.code !== 'EADDRINUSE') throw e
      const alive = await new Promise((resolve, reject) => {
        const c = net.connect(where, () => {
          c.destroy()
          resolve(true)
        })
        c.on('error', (err) => (err.code === 'ECONNREFUSED' ? resolve(false) : reject(err)))
      })
      if (alive) throw new Error('urletc is already running for this account.', { cause: e })
      unlinkSync(where)
      await listen(server, where)
    }
    chmodSync(where, 0o600)
  }
  writePrivate(controlFile(), JSON.stringify({ pid: process.pid, pipe: where, token }))
  return () => {
    server.close()
    if (readJson(controlFile())?.pid === process.pid)
      try {
        unlinkSync(controlFile())
      } catch {
        /* gone */
      }
    if (!WIN)
      try {
        unlinkSync(where)
      } catch {
        /* gone */
      }
  }
}

// ---------- audit ----------

/** audit(ev, fields): one line in audit.jsonl (0600), and in journald when there is one. Never
 *  input, a command, the room's code or a link: the code is what admits a device. */
function auditLog() {
  const file = statePath('audit.jsonl')
  let journal = null
  if (!WIN)
    try {
      journal = spawn('systemd-cat', ['-t', 'urletc'], { stdio: ['pipe', 'ignore', 'ignore'] })
      journal.on('error', () => (journal = null))
      journal.stdin.on('error', () => (journal = null))
    } catch {
      journal = null
    }
  const audit = (ev, extra = {}) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), ev, ...extra })
    try {
      appendFileSync(file, `${line}\n`, { mode: 0o600 })
      chmodSync(file, 0o600)
    } catch {
      /* the audit file is a record, not a gate */
    }
    journal?.stdin.write(`${line}\n`)
  }
  audit.close = () => journal?.stdin.end()
  return audit
}

// ---------- agent ----------

function platformProblem() {
  if (process.platform !== 'linux' && !WIN) return 'urletc runs on Linux and Windows for now.'
  if (Number(process.versions.node.split('.')[0]) < 22) return `urletc needs Node 22 or newer; this is ${process.version}.`
  if (!WIN) {
    const sv = spawnSync('script', ['--version'], { encoding: 'utf8' })
    if (sv.error || !/util-linux/.test(sv.stdout)) return 'urletc needs util-linux script(1).'
  }
  return null
}

function rootRefusal() {
  if (WIN) return win.windowsRootEquivalenceHere()
  const groups = String(spawnSync('id', ['-Gn'], { encoding: 'utf8' }).stdout ?? '')
    .trim()
    .split(/\s+/)
  const sudo = spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore', timeout: 3000 })
  return rootEquivalence({ uid: process.getuid(), groups, sudoOk: !sudo.error && sudo.status === 0 })
}

const trayIcon = () => (typeof __URLETC_ICON__ === 'string' ? Buffer.from(__URLETC_ICON__, 'base64') : readFileSync(path.join(path.dirname(SELF), 'urletc.ico')))
/** What starts this program with the session: a command line on Windows, arguments on Linux, where
 *  the copy in the applications menu outlives the download. */
const autostartCommand = () =>
  WIN ? `${[process.execPath, ...SELF_ARGV].map((a) => `"${a}"`).join(' ')} start --hidden` : [process.execPath, linux.installed() || SELF, 'start', '--hidden']

/** The dialog for rootQuestion, worded in the language the computer shows (term-win.mjs and
 *  term-linux.mjs carry the Portuguese and Spanish). `env` is the Linux desktop session's. */
const askWindow = (why, act = START_ANYWAY, env = process.env) => host.ask(host.questionTexts(why, act, rootQuestion(why, false, act)), env)

/** The answer to `prompt` on this terminal: 'yes' for y or yes, else 'no', end of input too. */
async function askTerminal(prompt) {
  process.stderr.write(prompt)
  return isYes(await nextLine()) ? 'yes' : 'no'
}

/**
 * Resolves to null when this run may go on, else to its exit code. On an account that can
 * become root or administrator without a password, with allowRoot not set, it asks once where
 * someone can answer (rootAction): Yes calls `saveYes`, so later starts and those with the
 * computer go on without asking, and No resolves to DECLINED with nothing printed. A session
 * with nothing to show the dialog with, and every case where nobody can answer, refuse with the
 * reason and --allow-root.
 */
async function rootGate(o, allowRoot, saveYes) {
  if (allowRoot) return null
  const why = rootRefusal()
  const tty = !!(process.stdin.isTTY && process.stderr.isTTY)
  const action = rootAction({ why, allowRoot, cmd: o.cmd, win: WIN, tray: o.tray, tty, window: o.window || o.hidden, noAsk: !!process.env[NO_ASK] })
  if (action === 'run') return null
  if (action === 'ask') {
    const answer = WIN || !tty ? await askWindow(why) : await askTerminal(rootQuestion(why, true))
    if (answer === 'yes') {
      saveYes()
      return null
    }
    if (answer === 'no') return DECLINED
  }
  return fail(`urletc did not start: ${rootRisk(why)} \`${RUN} start --allow-root\` starts it anyway.`, 1)
}

/** The agent in the foreground. Resolves to an exit code if it could not start, else to
 *  undefined while it runs. */
async function agent(o) {
  const problem = platformProblem()
  if (problem) return fail(problem, 1)
  if (WIN) win.ahead(0)
  let saved = await loadConfig()
  const cfg = { ...saved, code: o.room || saved.code, name: o.name || saved.name, lan: o.lan ?? saved.lan, allowRoot: o.allowRoot || saved.allowRoot }
  const useTray = o.tray && (WIN || linux.desktop())
  // Only the tray can ask for a room once running; elsewhere a room has to be known up front.
  if (!cfg.code && !useTray) return fail(NO_ROOM(), 2)
  /** Writes `patch` into agent.json over what is on disk now, so a value this run took from its
   *  options (agent's apply to that run only) is not saved with it. */
  const persist = (patch) => {
    saved = { ...(savedConfig(saved) ?? saved), ...patch }
    saveConfig(saved)
  }
  // Asked only while something is on: an agent with nothing on holds no room, and turning it on
  // asks then.
  if (offers(cfg)) {
    const refused = await rootGate({ ...o, tray: useTray }, cfg.allowRoot, () => {
      persist({ allowRoot: true })
      cfg.allowRoot = true
    })
    if (refused !== null) return refused
  }
  const running = await control('status')
  if (running) return fail(current3(running) ? 'urletc is already running for this account.' : EARLIER(running), 1)

  const keys = await agentKeys(cfg.key)
  const audit = auditLog()
  const OS = WIN ? 'windows' : 'linux'
  const account = os.userInfo().username
  const [{ joinRoom, getRelaySockets }, { RTCPeerConnection }, found] = await Promise.all([rendezvous(), import('werift'), findBrowser(), syncClock(fetch, CLOCK_URL)])
  let browser = found // the one that answers the AI chat
  setInterval(() => void syncClock(fetch, CLOCK_URL), CLOCK_RESYNC_MS).unref()
  await watchRoute()
  const PC = peerConnection(RTCPeerConnection, cfg.lan, true)
  /** @type {Map<string, any>} connections by Trystero peer id */
  const peers = new Map()
  /** @type {Map<string, any>} shells by device key */
  const shells = new Map()
  /** @type {Set<any>} commands running */
  const runs = new Set()
  /** The page here that sends this computer's sound: {p, want, source, ...}, or null. */
  let sound = null
  /** The device that has this computer's mouse and keyboard: {p, by, screen, ...}, or null. */
  let hands = null
  /** What starts shells and commands as administrator (win.elevate), or null; and what the icon shows
   *  of it: '' where there is no such thing, '0', '1', 'wait' while Windows asks, 'always' when this
   *  program runs as administrator itself. */
  let admin = null
  let adminShown = ''
  const handsOff = new Map() // device keys somebody here stopped, and until when they stay out
  const work = new Set() // kills and persistence reports in flight
  let current = null // the joined room
  let roomQ = Promise.resolve()
  let ending = false
  let tray = null
  let session = process.env // Linux: names the desktop session the tray is in
  let autostart = host.autostartOn()
  let stopControl = () => {}
  let checkTimer = null
  let idleTimer = null
  let pwFails = [] // when joins under the password ended without opening a frame
  let lockUntil = 0
  let pwChanging = false // no hello goes out while the password changes
  /** What marks the processes of each shell and command, from its start until all it started is
   *  dead: {sid, marker}, as killSession finds them (Linux). */
  const tags = new Set()

  const track = (pr) => {
    const t = Promise.resolve(pr)
      .catch((e) => process.stderr.write(`${e?.stack ?? e}\n`))
      .finally(() => work.delete(t))
    work.add(t)
    return t
  }
  const link = () => (cfg.code ? core.shellLink(ORIGIN, cfg.code, keys.id) : '')
  let lastRoom = { code: '', derived: null }
  const derive = (code) => {
    if (lastRoom.code !== code) lastRoom = { code, derived: core.deriveShellRoom(code) }
    return lastRoom.derived
  }
  const devices = () => [
    ...[...peers.values()].filter((p) => p.mode).map((p) => ({ code: p.code, kind: p.mode, since: p.since, connected: true })),
    ...[...shells.values()].filter((s) => !s.peer).map((s) => ({ code: s.code, kind: 'shell', since: s.since, connected: false })),
  ]
  const askForced = () => askForcedIn(cfg)
  const asking = () => asksFirst(cfg)
  const info = () => ({
    v: core.TERM_VERSION,
    pid: process.pid,
    code: cfg.code,
    name: cfg.name,
    access: cfg.access,
    control: CAN_CONTROL && cfg.control,
    admin: !!admin || adminShown === 'always',
    ask: asking(),
    askForced: askForced(),
    password: cfg.password ? core.showPassword(cfg.password) : null,
    idle: cfg.idle,
    ai: cfg.ai,
    aiBrowser: browser ? browserName(browser) : '',
    waiting: door.open().map((q) => q.code),
    waitingAi: door
      .open()
      .filter((q) => q.ai)
      .map((q) => q.code),
    waitingFor: Object.fromEntries(door.open().map((q) => [q.code, q.kind])),
    allowHere: !(WIN && tray),
    link: link(),
    agent: keys.id,
    os: OS,
    devices: devices(),
    autostart,
    build: VERSION,
  })
  // Tray lines carry message keys and values; the tray words them in its own language.
  const showState = () =>
    tray?.send([
      'state',
      cfg.code,
      cfg.name,
      cfg.access ? '1' : '0',
      link(),
      autostart ? '1' : '0',
      devices()
        .filter((d) => d.connected && d.kind !== 'sound') // a page of this computer's own browser
        .map((d) => d.code)
        .join(','),
      asking() ? '1' : '0',
      cfg.password ? core.showPassword(cfg.password) : '',
      String(cfg.idle),
      askForced() ? '1' : '0',
      browser ? (cfg.ai ? '1' : '0') : '',
      roomLink(cfg.code),
      hands ? hands.p.code.toUpperCase() : '',
      CAN_CONTROL ? (cfg.control ? '1' : '0') : '',
      adminShown,
    ])
  // The tray's Details window: what the state line lacks, and what the agent can tell about
  // being reached. `open` shows the window; otherwise it refreshes one already open.
  const sendDetails = (open) => {
    const relays = Object.values(getRelaySockets?.() ?? {})
    tray?.send([
      'details',
      open ? '1' : '0',
      keys.id,
      String(relays.filter((w) => w?.readyState === 1).length),
      String(relays.length || core.TERM_RELAYS.length),
      ROUTE.udp4,
      NET.srflx ? '1' : '0',
      cfg.lan ? '1' : '0',
      String(Math.max(NET.tried, NET.connected + NET.failed)),
      String(NET.connected),
      String(NET.failed),
      NET.lastFailed ? hhmm(NET.lastFailed) : '',
      door
        .open()
        .map((q) => q.code.toUpperCase())
        .join(','),
      VERSION,
    ])
  }
  /** Tells the person at this computer: the tray gets `line`, the agent's output `text`, and a
   *  Linux computer with no tray a desktop notification when notify-send is there. */
  const announce = (line, text, summary = '') => {
    tray?.send(line)
    process.stdout.write(`${text}\n`)
    if (WIN || tray || !summary) return
    try {
      const n = spawn('notify-send', [summary, text], { stdio: 'ignore', detached: true })
      n.on('error', () => {})
      n.unref()
    } catch {
      /* no desktop notifications here */
    }
  }
  // One balloon per device in NOTIFY_MS, so a reloading tab does not repeat it.
  const notified = new Map()
  const notifyOpened = (code, what = 'opened') => {
    if (!tray) return
    const now = Date.now()
    const key = `${what} ${code}`
    if (now - (notified.get(key) ?? -Infinity) < NOTIFY_MS) return
    notified.set(key, now)
    for (const [k, t] of notified) if (now - t >= NOTIFY_MS) notified.delete(k)
    tray.send(['notify', what, code.toUpperCase()])
  }

  // ----- persistence: one baseline from the first shell or command until the last one ends -----
  let watch = null
  // On Windows the snapshot takes seconds (6 s on a Celeron N4120, 11 s with it full), which the
  // first shell or command would wait for, so one is taken as a device connects, and the last
  // session's closing one is kept, to serve a request that comes within EARLY_BASE_MS. A
  // request still waits for its baseline to be complete before anything runs, and one taken
  // earlier can add a change made in between to the report, never leave one out. While a page on
  // this computer shares its screen, whose control can be asked for at any time, it stays good.
  const EARLY_BASE_MS = 60_000
  let early = null
  const watched = () => [...peers.values()].some((p) => p.here && p.watches)
  const hasBase = () => early && (Date.now() - early.at < EARLY_BASE_MS || watched())
  function prepareBase() {
    if (watch || hasBase()) return
    early = { at: Date.now(), base: snapshot() }
  }
  function watchStart(code) {
    if (!watch) {
      const base = hasBase() ? early.base : snapshot()
      early = null
      watch = { n: 0, ends: 0, devices: new Set(), base, closing: false }
    }
    watch.n++
    watch.devices.add(code)
    return watch
  }
  function watchEnd(w) {
    if (--w.n > 0) return
    w.ends++
    if (!w.closing) track(report(w))
  }
  /** Reports what changed while anything of `w` was open. A session that starts while the closing
   *  snapshot is read joins `w`, whose baseline it can use at once, and the report then waits for
   *  its end: commands run one after another make one report, that names all their devices, and one
   *  snapshot at a time. */
  async function report(w) {
    w.closing = true
    const before = await w.base
    let after, ends
    do {
      ends = w.ends
      after = await snapshot()
    } while (!w.n && w.ends !== ends)
    w.closing = false
    if (w.n) return
    watch = null
    // Taken once the last session ended, it is also the next one's baseline, if one comes soon.
    if (WIN && after) early = { at: Date.now(), base: Promise.resolve(after) }
    if (!before || !after) return audit('changed', { error: 'the persistence points could not be read' })
    // This program's own entry is left out only when the tray changed it in this interval and it
    // still holds what that change left; a device that writes it, even with the agent's own
    // command, is reported.
    const own = after.get(host.OWN_RUN_LABEL)
    const { changed, lost } = persistenceDiff(before, after)
    const items = changed.filter((k) => !(k === host.OWN_RUN_LABEL && w.ownEntry !== undefined && own === w.ownEntry))
    if (tray && own && own !== 'unavailable') {
      autostart = own !== 'absent'
      showState()
    }
    if (!items.length && !lost.length) return
    const codes = [...w.devices]
    audit('changed', { items, ...(lost.length ? { unread: lost } : {}), devices: codes })
    const said = [...items, ...lost.map((k) => `${k} (could not be read)`)]
    process.stdout.write(`Changed while ${codes.join(', ')} ${codes.length > 1 ? 'were' : 'was'} connected: ${said.join(', ')}\n`)
    tray?.send(['notify', 'changed', codes.join(', '), [...items, ...lost.map((k) => `${k}\u001e`)].join('\u001f')])
  }

  // ----- idle: everything turns off after cfg.idle minutes with no shell, command or question -----
  /** Whether this computer answers its room's AI chat: a way in too, which idle turns off. */
  const answersAi = () => cfg.ai && !!browser && !!cfg.code
  let askedAi = () => false // whether a question of the AI chat is open; answersRoom's, once it is made
  const busy = () => shells.size + runs.size + door.open().length > 0 || !!hands || !!sound
  /** Restarts the idle clock; called when something turns on and when the last session or question
   *  ends. A clock that runs out while something is busy does nothing: the end restarts it. */
  function armIdle() {
    clearTimeout(idleTimer)
    idleTimer = null
    if (ending || !(offers(cfg) || answersAi()) || !cfg.idle) return
    idleTimer = setTimeout(idleOut, cfg.idle * IDLE_UNIT_MS)
  }
  const idleCheckpoint = () => {
    if (!busy()) armIdle()
  }
  function idleOut() {
    idleTimer = null
    if (ending || !(offers(cfg) || answersAi()) || !cfg.idle || busy()) return
    const minutes = cfg.idle
    // A question of the AI chat keeps the chat on, not the terminal or the mouse and keyboard; its end
    // starts the clock again.
    const was = [...Object.keys(OFFERS).filter((k) => cfg[k] && (k !== 'control' || CAN_CONTROL)), ...(answersAi() && !askedAi() ? ['ai'] : [])]
    if (!was.length) return
    void inTurn(async () => {
      if (busy()) return null
      let r = null
      for (const k of was) r = k !== 'ai' ? await offerOff(k, 'idle') : askedAi() ? r : changeAi(false, 'idle')
      return r
    }).then(
      (r) => {
        const off = was.filter((k) => (k === 'ai' ? !answersAi() : !cfg[k]))
        if (!r || !off.length) return
        const what = off.map((k) => (k === 'ai' ? 'the AI chat' : OFFERS[k].name)).join(' and ')
        announce(
          ['notify', 'idle', String(minutes)],
          `${what[0].toUpperCase()}${what.slice(1)} turned off after ${minutes} minute${minutes === 1 ? '' : 's'} unused. ${off.map((k) => `\`${RUN} ${k} on\``).join(' and ')} ${off.length > 1 ? 'turn them' : 'turns it'} on.`,
        )
      },
      (e) => process.stderr.write(`${e?.stack ?? e}\n`),
    )
  }

  // ----- sending -----
  /** Queues one sealed frame; `last` still goes out after the connection was dropped (BYE). */
  function send(p, type, payload = new Uint8Array(0), last = false) {
    if (!p.channel || (p.gone && !last)) return
    const n = payload.length
    if (p.backlog + n > MAX_BACKLOG && !last) return drop(p, 'too far behind', 'This connection could not keep up.')
    p.backlog += n
    p.q = p.q
      .then(async () => {
        if (p.gone && !last) return
        const frame = await p.channel.seal(type, payload)
        if (!(await channelRoom(p.room.room.getPeers()[p.peerId], frame.length))) {
          // Gone quiet: the device reconnects, and a shell replays its output from the ring.
          if (!p.gone) drop(p, 'stalled')
          return
        }
        await p.room.tf.send(frame, { target: p.peerId })
      })
      .catch(() => drop(p, 'send failed'))
      .finally(() => {
        p.backlog -= n
        p.run?.drained()
        p.shell?.drained()
      })
  }
  const sendBytes = (p, type, bytes) => {
    for (let i = 0; i < bytes.length; i += core.MAX_PAYLOAD) send(p, type, bytes.subarray(i, i + core.MAX_PAYLOAD))
  }

  // Why a connection under the password ended before any frame of its device opened: the device
  // could not open the agent's STATE, or sealed under another key, so it holds another password.
  const NO_KEY = new Set(['no request', 'bad frame', 'disconnected'])

  function drop(p, why, bye = '') {
    if (p.gone) return
    if (bye) send(p, core.F.BYE, core.encodeJson({ reason: bye, stopped: Number(bye === BYE.stopped) }), true)
    p.gone = true
    clearTimeout(p.timer)
    clearTimeout(p.warm)
    if (p.here_) door.away(p.here_)
    p.here_ = ''
    if (peers.get(p.peerId) === p) peers.delete(p.peerId)
    const pc = p.room.room.getPeers()[p.peerId]
    // Its page would take the closed connection for a good one for 10 s, and find this computer
    // again only then.
    const stays = () => current === p.room && !ending
    if (pc && !p.channel && why !== 'disconnected' && stays()) void p.room.th.send({ t: 'bye' }, { target: p.peerId }).catch(() => {})
    // What is queued for the device leaves first. A room that is left closes its own (joinShellRoom).
    void p.q.then(() => setTimeout(() => stays() && pc?.close(), p.channel ? 500 : 200))
    p.unask?.(why)
    p.unask = p.held = null
    if (p.pw && p.channel && !p.opened && NO_KEY.has(why)) wrongPassword(p)
    const s = p.shell
    if (s?.peer === p) {
      s.peer = null
      s.drained()
      if (!s.ended) {
        s.lingerSince = Date.now()
        s.linger = setTimeout(() => endShell(s, 'not back in time'), LINGER_MS)
        audit('leave', { device: p.code, why })
      }
    }
    if (p.run) endRun(p.run, why)
    if (p.hands) endHands(p.hands, why)
    if (p.sound) endSound(p.sound, why)
    showState()
  }

  /** Counts a join under the password that never opened a frame; PW_TRIES of them in
   *  PW_WINDOW_MS refuse every join for PW_LOCK_MS. An offline guess costs the same 200k HMACs,
   *  so this mostly tells the person at the computer that someone is guessing. */
  function wrongPassword(p) {
    const now = Date.now()
    pwFails = pwFails.filter((t) => now - t < PW_WINDOW_MS)
    pwFails.push(now)
    const locked = pwFails.length >= PW_TRIES
    audit('wrong-password', { device: p.code, ...(locked ? { refusing: PW_LOCK_MS / 1000 } : {}) })
    if (!locked) return
    pwFails = []
    lockUntil = now + PW_LOCK_MS
    announce(['notify', 'wrongpw'], 'Several wrong passwords for this computer: every device is refused for a minute.', 'urletc')
  }

  // ----- questions: someone at this computer allows each device key once per run -----
  const door = doorkeeper({
    perDevice: MAX_SHELLS,
    audit,
    show(q) {
      const what = {
        terminal: `this computer's terminal as ${account}${admin ? ', as administrator' : ''}`,
        control: `this computer's mouse and keyboard as ${account}`,
        sound: "this computer's sound, for the screen a page on it shares",
        ai: "this computer's AI chat",
      }[q.kind]
      announce(
        askLine(q),
        `Device ${q.code} wants ${what}: ${WIN && tray ? 'Allow in its question on this screen' : `\`${RUN} allow ${q.code} ${q.kind}\``} lets it in, \`${RUN} deny ${q.code}\` refuses. It waits ${ASK_MS / 60_000} minutes.`,
        `urletc: device ${q.code} wants ${what}. Run: ${RUN} allow ${q.code} ${q.kind}`,
      )
    },
    hide: (q) => tray?.send(['unask', q.code.toUpperCase()]),
    locked: () =>
      announce(['notify', 'refused'], `Several devices asked for this computer and none was allowed: new ones are refused for ${REFUSED_MS / 60_000} minutes.`, 'urletc'),
    changed() {
      idleCheckpoint()
      showState()
    },
  })
  // With what a yes would let it use.
  const askLine = (q) => ['ask', q.code.toUpperCase(), account, q.kind]
  /** Holds the device's first request until somebody here answers about its key and that use. */
  function askFor(p, req) {
    p.held = { ...req }
    p.unask = door.ask(p.dev, p.code, useOf(req), (why) => {
      const held = p.held
      p.unask = p.held = null
      if (p.gone || why === 'ended') return
      if (why === 'busy') return drop(p, 'busy', 'busy')
      if (why) return drop(p, why, why === 'no answer' ? BYE.noAnswer : why === 'chat first' ? BYE.chatFirst : BYE.denied)
      // For a command that prints nothing: its limit counts from here, not the question's.
      send(p, core.F.STATE, core.encodeJson({}))
      void Promise.resolve()
        .then(() => begin(p, held))
        .catch((e) => {
          process.stderr.write(`could not start: ${e?.code || e?.name || 'error'}\n`)
          drop(p, 'could not start')
        })
    })
    if (p.unask) send(p, core.F.WAIT, core.encodeJson({}))
  }

  // ----- shells -----
  /** Makes room for one more shell or command: the oldest shell waiting for its device goes when
   *  all are taken; with every one in use, this device hears it is busy. */
  function roomFor(p) {
    if (shells.size + runs.size < MAX_SHELLS) return true
    const idle = [...shells.values()].filter((s) => !s.peer).sort((a, b) => a.lingerSince - b.lingerSince)[0]
    if (idle) {
      audit('evict', { device: idle.code })
      endShell(idle, 'evicted')
      return true
    }
    audit('busy', { device: p.code })
    drop(p, 'busy', 'busy')
    return false
  }

  function flush(s) {
    clearTimeout(s.flushTimer)
    s.flushTimer = null
    const out = Buffer.concat(s.pending, s.pendingBytes)
    s.pending = []
    s.pendingBytes = 0
    if (out.length && s.peer) sendBytes(s.peer, core.F.OUT, out)
    // The shell waits while its device is behind, as a command does; with no device it runs on
    // into the ring.
    if (s.peer && s.peer.backlog > RUN_PAUSE && s.pty?.pause && !s.paused) {
      s.paused = true
      s.pty.pause()
    }
  }
  function onShellData(s, raw) {
    const buf = s.filter(raw)
    if (!buf.length) return
    s.ring.push(buf)
    s.ringBytes += buf.length
    while (s.ringBytes > RING && s.ring.length > 1) s.ringBytes -= s.ring.shift().length
    if (!s.peer) return
    s.pending.push(buf)
    s.pendingBytes += buf.length
    if (s.pendingBytes >= FLUSH_BYTES) flush(s)
    else s.flushTimer ??= setTimeout(() => flush(s), FLUSH_MS)
  }
  /** Keyboard input for a shell, held while it is still starting. */
  function shellInput(s, b) {
    if (b.length > core.MAX_IN || s.ended) return
    if (s.pty) s.pty.write(b)
    else if (s.earlyBytes + b.length <= EARLY_INPUT) {
      s.early.push(b)
      s.earlyBytes += b.length
    }
  }

  async function openShell(p, size) {
    p.mode = 'shell'
    p.since = Date.now()
    const old = shells.get(p.dev)
    if (old) {
      const prev = old.peer
      clearTimeout(old.linger)
      flush(old)
      old.peer = p
      p.shell = old
      if (prev) drop(prev, 'replaced')
      old.drained()
      old.watch?.devices.add(p.code)
      audit('connect', { device: p.code, again: true })
      notifyOpened(p.code)
      sendBytes(p, core.F.OUT, Buffer.concat([Buffer.from('\x1bc'), ...old.ring]))
      old.size = size
      old.pty?.resize(size.cols, size.rows)
      return showState()
    }
    if (!roomFor(p)) return
    const s = {
      dev: p.dev,
      code: p.code,
      peer: p,
      size,
      since: p.since,
      marker: randomBytes(12).toString('hex'),
      filter: oscFilter(),
      ring: [],
      ringBytes: 0,
      pending: [],
      pendingBytes: 0,
      flushTimer: null,
      linger: null,
      lingerSince: 0,
      ended: false,
      pty: null,
      spawning: null,
      paused: false,
      early: [], // input that came before the shell was up
      earlyBytes: 0,
      drained() {
        if (s.paused && (!s.peer || s.peer.backlog < RUN_PAUSE / 4)) {
          s.paused = false
          s.pty?.resume?.()
        }
      },
      watch: watchStart(p.code),
    }
    p.shell = s
    shells.set(p.dev, s)
    audit('connect', { device: p.code })
    notifyOpened(p.code)
    showState()
    await s.watch.base
    if (s.ended) return
    s.admin = !!admin
    s.tag = { sid: 0, marker: s.marker }
    tags.add(s.tag)
    s.spawning = (WIN ? windowsPty : linuxPty)({ cols: size.cols, rows: size.rows, marker: s.marker, admin }).catch((e) => {
      endShell(s, 'could not start', `The shell could not start: ${e?.message ?? e}`)
      return null
    })
    const pty = await s.spawning
    if (pty) s.tag.sid = pty.sid ?? 0
    if (!pty || s.ended) return
    s.pty = pty
    if (s.size !== size) pty.resize(s.size.cols, s.size.rows)
    for (const b of s.early.splice(0)) pty.write(b)
    s.earlyBytes = 0
    pty.onData((b) => onShellData(s, b))
    pty.onExit(() => endShell(s, 'exited', 'The shell ended.'))
  }

  /** Ends a shell; resolves once everything it started is dead. */
  function endShell(s, why, bye = '') {
    if (s.ended) return s.killed
    s.ended = true
    clearTimeout(s.linger)
    if (shells.get(s.dev) === s) shells.delete(s.dev)
    const p = s.peer
    if (p) {
      flush(s)
      // The last it put out goes ahead of the goodbye.
      if (why === 'exited') void p.q.then(() => drop(p, why, bye))
      else drop(p, why, bye)
    }
    audit('end', { device: s.code, why })
    showState()
    s.killed = track(
      Promise.resolve(s.spawning)
        .then((pty) => pty?.kill())
        .finally(() => {
          tags.delete(s.tag)
          watchEnd(s.watch)
        }),
    )
    idleCheckpoint()
    return s.killed
  }

  // ----- commands -----
  async function startRun(p, command, again) {
    if (!roomFor(p)) return
    p.mode = 'run'
    p.since = Date.now()
    const run = { p, again, paused: false, done: false, child: null, spawning: null, watch: watchStart(p.code) }
    run.drained = () => {
      if (run.paused && p.backlog < RUN_PAUSE / 4) {
        run.paused = false
        run.child?.resume?.()
      }
    }
    p.run = run
    runs.add(run)
    audit('run', { device: p.code })
    notifyOpened(p.code)
    showState()
    await run.watch.base
    if (run.done) return
    run.admin = !!admin
    run.tag = { sid: 0, marker: randomBytes(12).toString('hex') }
    tags.add(run.tag)
    run.spawning = (WIN ? windowsRun : linuxRun)({ command, marker: run.tag.marker, admin }).catch((e) => {
      sendBytes(p, core.F.ERR, Buffer.from(`The command could not start: ${e?.message ?? e}\n`))
      send(p, core.F.EXIT, core.encodeJson({ code: 127 }))
      endRun(run, 'could not start')
      return null
    })
    const child = await run.spawning
    if (child) run.tag.sid = child.sid ?? 0
    if (!child || run.done) return
    run.child = child
    // Gathered as a shell's output is: a program that writes a line at a time would send a frame
    // for each, and a frame waits up to 15 ms for the channel on Windows.
    let type = 0
    let pending = []
    let bytes = 0
    let timer = null
    const flushRun = () => {
      clearTimeout(timer)
      timer = null
      const out = Buffer.concat(pending, bytes)
      pending = []
      bytes = 0
      if (out.length) sendBytes(p, type, out)
      if (p.backlog > RUN_PAUSE && child.pause && !run.paused) {
        run.paused = true
        child.pause()
      }
    }
    child.onData((stream, b) => {
      const next = stream === 'err' ? core.F.ERR : core.F.OUT
      if (next !== type) flushRun()
      type = next
      pending.push(b)
      bytes += b.length
      if (bytes >= FLUSH_BYTES) flushRun()
      else timer ??= setTimeout(flushRun, FLUSH_MS)
    })
    child.onExit((code) => {
      if (run.done) return
      flushRun()
      send(p, core.F.EXIT, core.encodeJson({ code }))
      audit('exit', { device: p.code, code })
      endRun(run, 'finished')
    })
  }

  /** Ends a command: whatever it left running is killed, and its device is let go once the
   *  frames queued for it are out, or greeted again when it asked for that. Resolves once the
   *  kill is done. */
  function endRun(run, why) {
    if (run.done) return run.killed
    run.done = true
    runs.delete(run)
    if (why !== 'finished') audit('end', { device: run.p.code, why })
    if (!run.p.gone) void run.p.q.then(() => (run.again ? restart(run.p) : drop(run.p, why)))
    showState()
    run.killed = track(
      Promise.resolve(run.spawning)
        .then((child) => child?.kill())
        .finally(() => {
          tags.delete(run.tag)
          watchEnd(run.watch)
        }),
    )
    idleCheckpoint()
    return run.killed
  }

  // ----- mouse and keyboard: one device at a time, for the screen it watches -----
  /** The monitors, and where the device's input goes: win.winControl's, or the tests' file. */
  const openHands = () =>
    WIN
      ? win.winControl({ dir: stateDir(), pids: tray?.pid ? [tray.pid] : [] })
      : {
          screens: [{ i: 0, x: 0, y: 0, w: 1920, h: 1080, main: true }],
          input: (b) => appendFileSync(CONTROL_FILE, `${Buffer.from(b).toString('hex')}\n`),
          screen: (i) => appendFileSync(CONTROL_FILE, `screen ${i}\n`),
          exited: new Promise(() => {}),
          kill: () => appendFileSync(CONTROL_FILE, 'end\n'),
        }

  async function startHands(p, req) {
    p.mode = 'control'
    p.since = Date.now()
    if ((handsOff.get(p.dev) ?? 0) > Date.now()) return drop(p, 'stopped here', BYE.controlStopped)
    if (hands && hands.p.dev !== p.dev) {
      audit('busy', { device: p.code })
      return drop(p, 'busy', BYE.controlled)
    }
    const before = hands
    const h = { p, by: req.name, screen: -1, done: false, input: null, starting: null, watch: watchStart(p.code) }
    p.hands = hands = h
    // The same device again, whose last connection is not known to be gone yet.
    if (before) drop(before.p, 'replaced')
    audit('control', { device: p.code })
    notifyOpened(p.code, 'control')
    showState()
    tellHands()
    h.starting = Promise.all([h.watch.base, before?.killed]).then(() => (h.done ? null : openHands()))
    const input = await h.starting.catch((e) => {
      process.stderr.write(`control: ${e?.message ?? e}\n`)
      drop(p, 'could not start', 'The control could not start on that computer.')
    })
    if (!input || h.done) return
    h.input = input
    h.screen = core.pickScreen(input.screens, req.screen, req.w, req.h)
    input.screen(h.screen)
    const say = (what) => send(p, core.F.CONTROL, core.encodeJson(what))
    input.onStatus = (status) => say({ status })
    input.onScreens = (screens) => {
      if (!screens.some((s) => s.i === h.screen)) input.screen((h.screen = core.pickScreen(screens, -1, req.w, req.h)))
      say({ screens, screen: h.screen })
    }
    void input.exited.then(() => h.done || drop(p, 'helper ended', 'The control stopped working on that computer.'))
    say({ on: 1, screens: input.screens, screen: h.screen })
    if (input.status) say({ status: input.status })
  }

  function handsFrame(h, f) {
    if (h.done) return
    if (f.type === core.F.INPUT) {
      if (!core.validInput(f.payload)) return drop(h.p, 'bad frame')
      return h.input?.input(f.payload)
    }
    if (f.type !== core.F.CONTROL) return
    const m = core.decodeJson(f.payload)
    if (m?.op === 'stop') {
      endHands(h, 'left')
      // The page may stay in the room, and ask for this or a terminal again.
      return void h.p.q.then(() => restart(h.p))
    }
    if (m?.op === 'screen' && h.input?.screens.some((s) => s.i === m.i)) h.input.screen((h.screen = m.i))
  }

  /** Takes the mouse and keyboard back; resolves once what was held down is let go. */
  function endHands(h, why) {
    if (h.done) return h.killed
    h.done = true
    if (hands === h) hands = null
    audit('control-end', { device: h.p.code, why })
    tellHands()
    showState()
    h.killed = track(
      Promise.resolve(h.starting)
        .catch(() => null)
        .then((input) => input?.kill())
        .finally(() => watchEnd(h.watch)),
    )
    idleCheckpoint()
    return h.killed
  }
  /** Somebody at this computer ended it, in the tray or on the page that shares the screen. */
  function stopHands() {
    if (!hands) return
    handsOff.set(hands.p.dev, Date.now() + HANDS_OFF_MS)
    drop(hands.p, 'stopped here', BYE.controlStopped)
  }
  /** Who has the mouse and keyboard, for the pages open on this computer that asked. */
  function tellHands(to = [...peers.values()].filter((p) => p.watches && p.here)) {
    const what = { t: 'control', by: hands ? hands.p.code.toUpperCase() : '', name: hands?.by ?? '' }
    for (const p of to) void p.room.th.send(what, { target: p.peerId }).catch(() => {})
  }

  /** A request let through: the shell (with the input that came while it waited), the mouse and
   *  keyboard, or the command. */
  // ----- the sound of this computer: for one page here, which sends it with the screen it shares -----
  const openSound = (o) => (CONTROL_FILE ? fakeSound(o, (line) => appendFileSync(CONTROL_FILE, `${line}\n`)) : winSound({ dir: stateDir(), port: o.port, ...o }))

  async function startSound(p, req) {
    p.mode = 'sound'
    p.since = Date.now()
    if (!p.here) return drop(p, 'not here', BYE.soundHere)
    if (sound && sound.p.dev !== p.dev) {
      audit('busy', { device: p.code })
      return drop(p, 'busy', BYE.soundTaken)
    }
    const before = sound
    const s = { p, want: req.want, done: false, source: null, starting: null, killed: null }
    p.sound = sound = s
    if (before) drop(before.p, 'replaced')
    audit('sound', { device: p.code })
    showState()
    // What a page that fell behind misses is gone: played later, it would lag behind the picture.
    const onPcm = (b) => p.backlog < SOUND_BEHIND && send(p, core.F.PCM, b)
    const onApps = (apps) => send(p, core.F.SOUND, core.encodeJson({ apps }))
    s.starting = Promise.resolve(before?.killed).then(() => (s.done ? null : openSound({ port: p.port, onPcm, onApps })))
    const source = await s.starting.catch((e) => {
      process.stderr.write(`sound: ${e?.message ?? e}\n`)
      drop(p, 'could not start', 'The sound of that computer could not be captured.')
    })
    if (!source || s.done) return
    s.source = source
    void source.exited.then(() => s.done || drop(p, 'helper ended', 'The sound of that computer could not be captured.'))
    source.set(s.want)
    void source.up.then(() => s.done || send(p, core.F.SOUND, core.encodeJson({ on: 1 })))
  }

  function soundFrame(s, f) {
    if (s.done || f.type !== core.F.SOUND) return
    const m = core.decodeJson(f.payload)
    if (m?.op === 'stop') {
      endSound(s, 'left')
      return void s.p.q.then(() => restart(s.p))
    }
    const want = m?.op === 'set' && soundWant(m)
    if (!want) return drop(s.p, 'bad frame')
    s.want = want
    s.source?.set(want)
  }

  function endSound(s, why) {
    if (s.done) return
    s.done = true
    if (sound === s) sound = null
    audit('sound-end', { device: s.p.code, why })
    showState()
    s.killed = track(
      Promise.resolve(s.starting)
        .catch(() => null)
        .then((source) => source?.kill()),
    )
    idleCheckpoint()
  }

  function begin(p, req) {
    if (req.type === core.F.SOUND) return startSound(p, req)
    if (req.type === core.F.CONTROL) return startHands(p, req)
    if (req.type !== core.F.RESIZE) return startRun(p, req.command, req.again)
    return openShell(p, req.size)
  }

  /** What a request is for: 'shell' (a command too), 'control' or 'sound'. */
  const kindOf = (req) => (req.type === core.F.CONTROL ? 'control' : req.type === core.F.SOUND ? 'sound' : 'shell')
  /** What the person is asked to allow it: the terminal (a shell or a command), 'control' or 'sound'. */
  const useOf = (req) => (kindOf(req) === 'shell' ? 'terminal' : kindOf(req))
  /** Every shell and command ends, and every device with a channel or a join on the way is let
   *  go with `bye`; lists watching the room stay. With `only` it is what is of that kind, open or
   *  still asked about. Resolves once all they started is dead. */
  function endSessions(bye, only = '') {
    const killed = []
    const all = (kind) => !only || only === kind
    if (all('shell')) killed.push(...endShells(bye))
    if (hands && all('control')) {
      const h = hands
      drop(h.p, 'ended', bye)
      killed.push(h.killed)
    }
    if (sound && all('sound')) {
      const s = sound
      drop(s.p, 'ended', bye)
      killed.push(s.killed)
    }
    for (const p of [...peers.values()]) if (only ? p.held && kindOf(p.held) === only : p.channel || p.joinTaken) drop(p, 'ended', bye)
    return Promise.all(killed)
  }
  /** The shells and commands `which` picks end, and their devices are let go with `bye`. */
  function endShells(bye, which = () => true) {
    const killed = [...shells.values()].filter(which).map((s) => endShell(s, 'ended', bye))
    for (const run of [...runs].filter(which)) {
      drop(run.p, 'ended', bye)
      killed.push(endRun(run, 'ended'))
    }
    return killed
  }
  /** endSessions, and every other connection is dropped too, before the room is left. */
  function endAll(bye) {
    const killed = endSessions(bye)
    for (const p of [...peers.values()]) drop(p, 'ended')
    return killed
  }

  // ----- room -----
  /** Pre-join peers past MAX_WATCHERS: the oldest device first, another agent only when no
   *  device is left to drop. */
  function capWatchers() {
    const waiting = [...peers.values()].filter((x) => !x.channel && !x.gone)
    for (let n = waiting.length - MAX_WATCHERS; n > 0; n--) {
      const i = Math.max(
        0,
        waiting.findIndex((x) => !x.agent),
      )
      drop(waiting.splice(i, 1)[0], 'too many watching')
    }
  }

  /** The channel key of a room under `password`, worked out once per room and password: 200k
   *  PBKDF2 iterations. */
  function passwordKey(r, password) {
    if (r.pwKey?.password !== password) r.pwKey = { password, psk: core.passwordPsk(r, keys.id, password) }
    return r.pwKey.psk
  }

  async function onPeer(r, peerId) {
    if (ending || current !== r || peers.has(peerId)) return
    // No handshake deadline: a Tools > Shells list reads this hello and never joins, and stays
    // as long as it is open. capWatchers bounds how many such peers are held.
    const p = { peerId, room: r, q: Promise.resolve(), backlog: 0, gone: false, frames: 0, mode: null, agent: false, gen: 0, made: null }
    peers.set(peerId, p)
    capWatchers()
    if (p.gone) return
    const fps = core.dtlsFingerprints(r.room.getPeers()[peerId])
    if (!fps) return drop(p, 'no certificates')
    p.fps = fps
    p.port = await portHere(r.room.getPeers()[peerId])
    p.here = p.port > 0
    // Someone in the room may open a shell or run a command: a helper waits compiled for it,
    // and a persistence baseline is taken.
    if (WIN) p.warm = setTimeout(() => warm(p), WARM_MS)
    await sendHello(p)
  }
  function warm(p, joins = false) {
    clearTimeout(p.warm)
    if (!WIN || p.gone || (p.watches && !joins)) return
    win.warmHelper(stateDir())
    prepareBase()
  }

  /** Starts a connection over once its command ended, with a fresh hello: the device's next join
   *  is one like any other, without the seconds Trystero takes to connect the two anew. */
  function restart(p) {
    if (p.gone) return
    p.gone = true
    if (peers.get(p.peerId) === p) peers.delete(p.peerId)
    showState()
    p.room.greet(p.peerId)
  }

  /**
   * Signs and sends a hello with the name, OS, password flag and ask flag as they are now, with
   * a fresh ephemeral key. Each call supersedes the ones before on that connection (gen): only
   * the latest is answered, so a join made against a hello sent before a password change never
   * gets a channel under the key it named. Outside the signature: `ai`, which only words why no
   * answer comes from here (1 answers the AI chat, 0 does not, 2 has no browser to ask in), `sh`,
   * whether terminal access is on, `ctl`, whether it takes control requests (2: that is turned off),
   * and `here`, whether that page is on this computer.
   */
  async function sendHello(p) {
    const gen = ++p.gen
    const r = p.room
    const password = cfg.password
    const psk = password ? await passwordKey(r, password) : r.psk
    if (p.gone || p.gen !== gen || pwChanging || cfg.password !== password) return
    const made = await core.makeHello({ kind: core.TERM_KIND, roomId: r.roomId, keys, fps: p.fps, name: cfg.name, os: OS, pw: !!password, ask: asking() })
    if (p.gone || p.gen !== gen) return
    Object.assign(p, { made, psk, pw: !!password })
    const ai = browser ? Number(cfg.ai) : 2
    await r.th.send({ ...made.message, ai, sh: Number(cfg.access), ctl: !CAN_CONTROL ? 0 : cfg.control ? 1 : 2, snd: SOUND ? 1 : 0, here: Number(p.here) }, { target: p.peerId }).catch(() => drop(p, 'send failed'))
  }
  /** A fresh hello on every connection still before its join, so lists watching the room show
   *  a new name, password flag or ask flag by agent id. Connections with a channel keep theirs.
   *  `invalidate` refuses a join to the hello sent before at once, rather than once the new one
   *  is out: the password changed, and that hello named the old key. */
  function rehello(invalidate = false) {
    for (const p of [...peers.values()]) {
      if (p.gone || p.agent || p.channel || p.joinTaken || p.room !== current) continue
      if (invalidate) {
        p.made = null
        p.gen++
        continue
      }
      void sendHello(p).catch((e) => {
        process.stderr.write(`bad handshake: ${e?.code || e?.name || 'error'}\n`)
        drop(p, 'bad handshake')
      })
    }
  }

  async function onJoin(r, data, peerId) {
    const p = peers.get(peerId)
    if (!p || p.room !== r || p.agent || p.gone) return
    // From a page that shares its screen: it opens nothing here, and on this computer it is told who
    // has the mouse and keyboard, and can take them back.
    if (data?.t === 'watch') {
      p.watches = true
      if (!p.here) return
      if (WIN) {
        win.warmHelper(stateDir())
        prepareBase()
      }
      return tellHands([p])
    }
    if (data?.t === 'stop-control') return p.here ? stopHands() : undefined
    if (p.joinTaken) return
    // Another computer's agent in the same room says hello as this one does. It is no device:
    // nothing it sends is answered, and it is not dropped, which would only make Trystero
    // connect the two again.
    if (data?.t === 'hello') {
      p.agent = true
      clearTimeout(p.warm)
      return
    }
    // A join to a hello a newer one replaced: the device reconnects and gets the new one.
    if (!p.made) return drop(p, 'stale handshake')
    p.joinTaken = true
    // Also from a page that shares its screen, which goes on hearing who controls it.
    warm(p, true)
    const { gen, made, psk, pw } = p
    const { channel, dev, code, error } = await core.acceptJoin({ kind: core.TERM_KIND, roomId: r.roomId, fps: p.fps, psk, made, data })
    if (error) return drop(p, error)
    if (p.here_ !== dev) {
      if (p.here_) door.away(p.here_)
      door.here(dev)
      p.here_ = dev
    }
    p.dev = dev
    p.code = code
    if (p.gone) return
    if (p.gen !== gen) return drop(p, 'stale handshake')
    p.channel = channel
    p.pw = pw
    const state = core.encodeJson({ name: cfg.name, device: p.code, os: OS, agent: keys.id })
    // Refusing every join while someone guesses at the password. A device with the right one
    // opens STATE and reads why; one without opens nothing and is not counted again.
    if (pw && Date.now() < lockUntil) {
      send(p, core.F.STATE, state, true)
      return drop(p, 'locked', BYE.locked)
    }
    // Its first frame says shell or command; one that never comes is dropped.
    p.timer = setTimeout(() => drop(p, 'no request'), HANDSHAKE_MS)
    send(p, core.F.STATE, state)
  }

  /** The request a device's first frame makes, or null when it is no request. */
  function readRequest(f) {
    if (f.type === core.F.RESIZE) {
      const size = core.decodeSize(f.payload)
      return size && { type: core.F.RESIZE, size, input: [] }
    }
    if (f.type !== core.F.EXEC && f.type !== core.F.CONTROL && f.type !== core.F.SOUND) return null
    let r = null
    try {
      r = core.decodeJson(f.payload)
    } catch {
      /* no request */
    }
    if (f.type === core.F.SOUND) {
      const want = SOUND && r?.op === 'start' ? soundWant(r) : null
      return want && { type: f.type, want }
    }
    if (f.type === core.F.CONTROL)
      return CAN_CONTROL && r?.op === 'start' ? { type: f.type, name: cleanName(r.name ?? '', 32), screen: Number(r.screen), w: Number(r.w), h: Number(r.h) } : null
    return typeof r?.cmd === 'string' && r.cmd.trim() ? { type: core.F.EXEC, command: r.cmd, again: r.again === 1 } : null
  }

  async function onFrame(r, data, peerId) {
    const p = peers.get(peerId)
    if (!p?.channel || p.gone || p.room !== r) return
    // Before decrypting: only a device with a shell, the mouse and keyboard or the sound has more to send
    // than its request and a goodbye, and what it sends is capped well above what a person makes.
    p.frames++
    const now = Date.now()
    if (!p.rateStart || now - p.rateStart > 1000) {
      p.rateStart = now
      p.rateFrames = 0
    }
    if ((!['shell', 'control', 'sound'].includes(p.mode) && p.held?.type !== core.F.RESIZE && p.frames > 8) || ++p.rateFrames > 400) return drop(p, 'flooding')
    // Only bytes: new Uint8Array() of an array-like object walks it element by element.
    if (!(data instanceof Uint8Array || data instanceof ArrayBuffer)) return drop(p, 'bad frame')
    let f
    try {
      f = await p.channel.open(data instanceof Uint8Array ? data : new Uint8Array(data))
    } catch {
      return drop(p, 'bad frame')
    }
    if (p.gone) return
    p.opened = true
    if (f.type === core.F.BYE) {
      const s = p.mode !== 'control' && p.mode !== 'sound' && shells.get(p.dev)
      if (s) endShell(s, 'left')
      return drop(p, 'left')
    }
    if (p.held) {
      const h = p.held
      if (h.type !== core.F.RESIZE) return drop(p, 'bad request')
      // What is typed while the question is open is dropped: kept, it would run the moment
      // somebody here said yes, before they saw any of it.
      if (f.type === core.F.RESIZE) h.size = core.decodeSize(f.payload) ?? h.size
      return
    }
    if (!p.mode) {
      clearTimeout(p.timer)
      const req = readRequest(f)
      if (!req) return drop(p, 'bad request')
      const kind = kindOf(req)
      if (kind === 'shell' && !cfg.access) return drop(p, 'off', BYE.noTerminal)
      if (kind === 'control' && !cfg.control) return drop(p, 'off', BYE.noControl)
      // Before the question: a yes could not make a page elsewhere one on this computer.
      if (kind === 'sound' && !p.here) return drop(p, 'not here', BYE.soundHere)
      if (asking() && !door.allows(p.dev, useOf(req))) return askFor(p, req)
      return begin(p, req)
    }
    if (p.hands) return handsFrame(p.hands, f)
    if (p.sound) return soundFrame(p.sound, f)
    const s = p.mode === 'shell' && p.shell
    if (!s) return
    if (f.type === core.F.IN) shellInput(s, f.payload)
    else if (f.type === core.F.RESIZE) {
      const size = core.decodeSize(f.payload)
      if (size) {
        s.size = size
        s.pty?.resize(size.cols, size.rows)
      }
    }
  }

  const answering = () =>
    browser &&
    chatBrowser({
      dir: statePath('ai'),
      files: typeof __URLETC_EXTENSION__ === 'object' ? __URLETC_EXTENSION__ : appExtension(),
      browser,
      env: () => (WIN ? process.env : linux.inSession(session)),
    })
  const answers = answersRoom({
    cfg,
    keys,
    os: OS,
    derive,
    join: (d) => joinShellRoom(joinRoom, PC, d),
    channelRoom,
    asking,
    door,
    browser: answering(),
    audit,
    // With the terminal or the mouse and keyboard on, the AI chat does not keep them so.
    closed: () => void (offers(cfg) || idleCheckpoint()),
  })
  askedAi = () => answers.busy()

  /** Whether the agent belongs in a room now: something on and a room known. */
  const wanted = () => !ending && offers(cfg) && !!cfg.code
  async function join() {
    const code = cfg.code
    const d = await derive(code)
    if (!wanted() || current || cfg.code !== code) return
    const r = joinShellRoom(joinRoom, PC, d)
    current = r
    // What one connection sends can fail only that connection. The error's name goes to the
    // log, not its message, which can quote a command.
    const guard = (pr, peerId, why) =>
      void pr.catch((e) => {
        process.stderr.write(`${why}: ${e?.code || e?.name || 'error'}\n`)
        const p = peers.get(peerId)
        if (p?.room === r) drop(p, why)
      })
    r.greet = (peerId) => guard(onPeer(r, peerId), peerId, 'bad handshake')
    r.room.onPeerJoin = r.greet
    r.room.onPeerLeave = (peerId) => {
      const p = peers.get(peerId)
      if (p?.room === r) drop(p, 'disconnected')
    }
    r.th.onMessage = (data, ctx) => guard(onJoin(r, data, ctx.peerId), ctx.peerId, 'bad handshake')
    r.tf.onMessage = (data, ctx) => guard(onFrame(r, data, ctx.peerId), ctx.peerId, 'bad request')
  }
  /** Leaves a room; shells of devices still in it wait for them to come back. */
  async function leaveRoom(r) {
    if (WIN) win.coolHelper()
    for (const p of [...peers.values()]) if (p.room.room === r.room) drop(p, 'room left')
    await r.leave()
  }
  /** Leaves a room and, while one is wanted, joins the one for the current code, one switch at
   *  a time. `current` is empty from here on, so no device connects to the old room meanwhile. */
  function rejoin(old = current) {
    current = null
    roomQ = roomQ
      .then(async () => {
        if (old) await leaveRoom(old)
        if (wanted() && !current) await join()
      })
      .catch((e) => process.stderr.write(`${e?.stack ?? e}\n`))
    return roomQ
  }

  // Changes of access, room, password, ask, idle and name, and the timer's rejoins, one at a
  // time: a change must not save or join while an earlier one's kills run, and a rejoin in that
  // window would join the old room again.
  let changeQ = Promise.resolve()
  const inTurn = (fn) => {
    const next = changeQ.then(fn)
    changeQ = next.catch(() => {})
    return next
  }
  /** Forgets who was allowed and who guessed wrong: what they were allowed into is gone. */
  const forgetDevices = (ai = true) => {
    door.forget(ai)
    handsOff.clear()
    pwFails = []
    lockUntil = 0
  }

  /** Turns terminal access ('access') or screen control ('control') on or off; resolves to info(),
   *  or to {error} when on was refused. */
  const setOffer = (what, on) => inTurn(() => (on ? offerOn(what) : offerOff(what)))
  async function offerOn(what) {
    if (what === 'control' && !CAN_CONTROL) return { error: 'Screen control works on Windows only.' }
    if (cfg[what]) return info()
    const { name, anyway } = OFFERS[what]
    // A yes saved since this agent started counts: `access on` asks on its own terminal, and
    // `start --allow-root` saves one, while this agent runs.
    if (!cfg.allowRoot && savedConfig(saved)?.allowRoot === true) cfg.allowRoot = true
    if (!cfg.allowRoot) {
      const why = rootRefusal()
      const action = rootAction({ why, allowRoot: false, cmd: 'agent', win: WIN, tray: !!tray, tty: false, window: false, noAsk: false })
      if (action === 'ask') {
        const answer = await askWindow(why, anyway, session)
        if (answer === 'no') return info()
        if (answer === 'yes') {
          cfg.allowRoot = true
          persist({ allowRoot: true })
        }
      }
      if (!cfg.allowRoot && action !== 'run')
        return { error: `${name} stays off: ${rootRisk(why)} \`${RUN} ${what} on\` on a terminal asks first; elsewhere \`${RUN} start --allow-root\` saves a yes.` }
    }
    persist({ [what]: true })
    cfg[what] = true
    audit(`${what}-on`)
    showState()
    if (current) rehello()
    else await rejoin(null)
    armIdle()
    return info()
  }
  // Off takes effect even when it cannot be saved: the sessions end and the room is left, and the
  // answer says the next start turns it on again.
  async function offerOff(what, why = '') {
    if (!cfg[what]) return info()
    const { name, off, ends } = OFFERS[what]
    audit(`${what}-off`, why ? { why } : {})
    cfg[what] = false
    // Turned on again, it is asked about again.
    door.forgetKind(what === 'access' ? 'terminal' : 'control')
    armIdle()
    if (what === 'access') endAdmin()
    let unsaved = null
    const save = () => {
      try {
        persist({ [what]: false })
      } catch (e) {
        unsaved = e
      }
    }
    if (offers(cfg)) {
      // The other one goes on: so does the room, for those who were let into it.
      const killed = endSessions(off, ends)
      showState()
      save()
      await killed
      rehello()
    } else {
      forgetDevices(false) // a yes to the AI chat alone opened no terminal
      const old = current
      current = null
      showState()
      save()
      try {
        await endAll(off)
      } finally {
        await rejoin(old)
        showState()
      }
    }
    if (unsaved) return { error: `${name} is off, but that could not be saved, so the next start turns it on: ${unsaved?.message ?? unsaved}` }
    return info()
  }

  // ----- the terminal as administrator (Windows) -----
  // On until it is turned off, terminal access is, the room changes or this program ends: never saved, so a start
  // neither asks for it nor has it without a person here saying yes to Windows.
  let launched = () => {} // what the icon says of Windows' question
  async function adminOn() {
    if (adminShown !== '0' || !cfg.access || !tray) return
    adminShown = 'wait'
    showState()
    let made = null
    try {
      made = await win.elevate({
        dir: stateDir(),
        launch: (exe, args) =>
          new Promise((resolve, reject) => {
            launched = (said, why) => (said === 'yes' ? resolve(true) : said === 'no' ? resolve(false) : reject(new Error(why || 'Windows did not start it.')))
            tray.send(['elevate', exe, args])
          }),
      })
    } catch (e) {
      tray?.send(['notify', 'error', 'admin', e?.message ?? String(e)])
    }
    // It could be turned off, or this program told to end, while Windows asked.
    if (made && (!cfg.access || ending)) {
      made.end()
      made = null
    }
    adminShown = made ? '1' : '0'
    admin = made
    if (made) {
      audit('admin-on')
      door.forgetAllowed() // they were asked about without it
      // So was whoever waits for an answer now: each asks again, and hears administrator.
      for (const p of [...peers.values()]) if (p.held && kindOf(p.held) === 'shell') drop(p, 'ended', BYE.adminOn)
      void made.over.then(() => {
        if (admin === made) endAdmin()
      })
    }
    showState()
  }
  function endAdmin() {
    if (!admin) return
    const was = admin
    admin = null
    adminShown = '0'
    audit('admin-off')
    void Promise.all(endShells(BYE.adminOff, (x) => x.admin)).finally(() => was.end())
    showState()
  }

  /** Moves this computer to the shell room of `code`; resolves to info(). */
  const setRoom = (code) => inTurn(() => changeRoom(code))
  async function changeRoom(code) {
    if (code === cfg.code) return info()
    audit('room')
    forgetDevices()
    endAdmin() // other people
    const old = current
    current = null
    try {
      // A process the shells started runs as this account and can read agent.json or ask the
      // control channel, so the new code is there only once they are all dead.
      await endAll(BYE.moved)
      persist({ code })
      cfg.code = code
    } finally {
      // In a room either way: the new one, or the old one when the code could not be saved.
      void answers.sync()
      await rejoin(old)
      armIdle() // the AI chat answers a room only once there is one
      showState()
    }
    return info()
  }

  /** password on (keeps one already set), new (a fresh one, on) or off; resolves to info(),
   *  which shows the password. Everyone connected is cut off and the allowed keys are forgotten
   *  before the new value is saved, for the reason changeRoom waits; then lists get a hello with
   *  the new flag. */
  const setPassword = (op) => inTurn(() => changePassword(op))
  async function changePassword(op) {
    if (!['on', 'off', 'new'].includes(op)) return { error: 'password takes on, off or new' }
    const next = op === 'off' ? null : op === 'on' && cfg.password ? cfg.password : core.newPassword()
    if (next === cfg.password) return info()
    audit(!next ? 'password-off' : cfg.password ? 'password-new' : 'password-on')
    forgetDevices()
    pwChanging = true
    rehello(true)
    try {
      await endSessions(BYE.password)
      persist({ password: next })
      cfg.password = next
    } finally {
      pwChanging = false
      rehello()
      answers.changed(true)
      void answers.sync()
      showState()
    }
    return info()
  }

  const setAsk = (on) =>
    inTurn(() => {
      if (on ? cfg.ask && asking() : !asking()) return info()
      const patch = askPatch(on, cfg)
      persist(patch)
      Object.assign(cfg, patch)
      audit(on ? 'ask-on' : 'ask-off')
      door.forgetRefusals()
      if (!asking()) door.letAll('ask turned off')
      rehello()
      answers.changed()
      showState()
      return info()
    })

  const setIdle = (minutes) =>
    inTurn(() => {
      if (!Number.isInteger(minutes) || minutes < 0 || minutes > IDLE_MAX) return { error: `idle takes 0 (never) to ${IDLE_MAX} minutes` }
      if (minutes !== cfg.idle) {
        persist({ idle: minutes })
        cfg.idle = minutes
        audit('idle', { minutes })
        idleCheckpoint()
      }
      showState()
      return info()
    })

  /** Whether this computer answers the AI chat of its room. */
  const setAi = (on) => inTurn(() => changeAi(on))
  function changeAi(on, why = '') {
    if (on !== cfg.ai) {
      persist({ ai: on })
      cfg.ai = on
      audit(on ? 'ai-on' : 'ai-off', why ? { why } : {})
      if (!on) door.forgetAi()
      rehello()
      void answers.sync()
      armIdle()
    }
    showState()
    return info()
  }

  /** Renames this computer; pins are per name, so devices that pinned the old one keep it. */
  const setName = (raw) =>
    inTurn(() => {
      const name = core.normName(raw)
      if (!name) return { error: BAD_NAME }
      if (name !== cfg.name) {
        persist({ name })
        cfg.name = name
        audit('name', { name })
        rehello()
        answers.changed()
        showState()
      }
      return info()
    })

  /**
   * Why a control request that lets a device in or widens what is offered is refused, or ''. The
   * token in control.json reaches every program of this account, a device's shell and what it
   * starts included. On Linux the process that asked shows its pid (serveControl's `prove`) and
   * is refused when a device's shell or command started it. Windows does not say who opened the
   * pipe, so while a device has a shell, a command or the mouse and keyboard nothing is widened
   * from a command, and a yes comes from the question on the screen, which takes input and not
   * another program's message or urletc's screen control (term-tray.cs).
   */
  async function refusal(prove, yes) {
    if (WIN) return yes && tray ? NOT_HERE.window : tags.size || hands ? (tray ? NOT_HERE.busy : NOT_HERE.busyBare) : ''
    const pid = await prove()
    const by = pid ? startedBy(pid, [...tags]) : 'gone'
    return by === 'local' ? '' : by === 'device' ? NOT_HERE.device : NOT_HERE.unknown
  }

  /** allow or deny the device waiting as `code`. */
  const answerDevice = (code, yes, kind) => {
    const error = door.answer(code, yes, kind)
    return error ? { error } : info()
  }

  async function shutdown(why, code = 0) {
    if (ending) return
    ending = true
    audit('stop', { why })
    clearInterval(checkTimer)
    clearTimeout(idleTimer)
    door.end()
    endAll(BYE.stopped)
    endAdmin()
    if (WIN) win.coolHelper()
    await Promise.all([answers.end(), current?.leave()])
    for (let i = 0; i < 10 && work.size; i++) await Promise.race([Promise.allSettled([...work]), sleep(60_000)])
    stopControl()
    tray?.close()
    audit.close()
    process.exit(code)
  }

  // ----- go -----
  process.on('SIGHUP', () => void shutdown('the terminal closed'))
  process.on('SIGTERM', () => void shutdown('stopped'))
  process.on('SIGINT', () => void shutdown('interrupted'))
  process.on('uncaughtException', (e) => {
    process.stderr.write(`${e?.stack ?? e}\n`)
    void shutdown('internal error', 1)
  })
  process.on('unhandledRejection', (e) => {
    process.stderr.write(`${e?.stack ?? e}\n`)
    void shutdown('internal error', 1)
  })
  // The control channel first: on Windows its pipe is what keeps a second agent from starting.
  let trayReady = null
  let trayFailed = ''
  const trayUp = new Promise((resolve) => (trayReady = resolve))
  try {
    stopControl = await serveControl(async (op, req, prove) => {
      if (op === 'status') return info()
      if (widens(op, req, cfg)) {
        const refused = await refusal(prove, op === 'allow')
        if (refused) {
          audit('refused', { op })
          return { error: refused }
        }
      }
      if (op === 'show') {
        await trayUp
        if (!WIN && o.tray) await (trayQ = trayQ.then(() => follow(req, prove)))
        if (tray) {
          autostart = host.autostartOn()
          showState()
          // With no room the one thing to show is where to give one. A start with nothing to
          // change, as a second launch of the program, opens Details, on Linux the menu; one that
          // changed something says so in a balloon. A terminal has its own answer (quiet).
          if (req.quiet === true) return { ok: true }
          if (!cfg.code) tray.send(['join'])
          else if (req.details !== true) tray.send(['show'])
          else if (WIN) sendDetails(true)
          else tray.send(['again'])
        }
        return trayFailed ? { error: trayFailed } : { ok: true }
      }
      if (op === 'access' || op === 'control') {
        if (typeof req.on !== 'boolean') return { error: `${op} takes on: true or false` }
        return setOffer(op, req.on)
      }
      if (op === 'room') {
        const code = core.parseRoomInput(req.code)
        return code ? setRoom(code) : { error: BAD_ROOM }
      }
      if (op === 'ask') {
        if (typeof req.on !== 'boolean') return { error: 'ask takes on: true or false' }
        return setAsk(req.on)
      }
      if (op === 'password') return setPassword(req.to)
      if (op === 'idle') return setIdle(req.minutes)
      if (op === 'ai') {
        if (typeof req.on !== 'boolean') return { error: 'ai takes on: true or false' }
        return setAi(req.on)
      }
      if (op === 'name') return setName(req.name)
      if (op === 'allow' || op === 'deny') return answerDevice(req.device, op === 'allow', KINDS.includes(req.kind) ? req.kind : req.ai === true ? 'ai' : '')
      if (op === 'stop') {
        setImmediate(() => void shutdown('stopped'))
        return { ok: true }
      }
      return { error: 'unknown request' }
    }, cfg.key)
  } catch (e) {
    audit.close()
    return fail(String(e?.message ?? e), 1)
  }
  /** A change asked for from the tray; a refusal or failure shows as a balloon. */
  const fromTray = (what, pr) =>
    void pr.then(
      (r) => {
        if (r?.error) tray?.send(['notify', 'error', what, r.error])
        showState()
      },
      (e) => {
        tray?.send(['notify', 'error', what, e?.message ?? String(e)])
        showState()
      },
    )
  /** What the person pressed in the tray. */
  const onTray = (f) => {
    if (f[0] === 'quit') void shutdown('quit from the tray')
    else if (f[0] === 'details') sendDetails(f[1] === '1')
    else if (f[0] === 'stop-control') stopHands()
    // A press that no hand here made: another program's, or input sent to this computer.
    else if (f[0] === 'not-by-hand') audit('not-by-hand', { what: String(f[1] ?? '').slice(0, 32) })
    else if (f[0] === 'access' || f[0] === 'control') fromTray(f[0], setOffer(f[0], f[1] === '1'))
    else if (f[0] === 'admin') void (f[1] === '1' ? adminOn() : endAdmin())
    else if (f[0] === 'elevated') launched(f[1], f[2])
    else if (f[0] === 'ask') fromTray('setting', setAsk(f[1] === '1'))
    else if (f[0] === 'password') fromTray('setting', setPassword(f[1]))
    else if (f[0] === 'idle') fromTray('setting', setIdle(Number(f[1])))
    else if (f[0] === 'allow') {
      const r = answerDevice(f[1], f[2] === '1', KINDS.includes(f[3]) ? f[3] : '')
      // Shown again, where it was closed with the answer that could not be taken (Allow too soon).
      if (r.error) {
        showState()
        for (const q of door.open()) if (q.code === String(f[1]).toLowerCase()) tray?.send(askLine(q))
      }
    } else if (f[0] === 'name') {
      // The tray checks the name too; this is the check that counts, and a refusal reopens the
      // Rename window with the reason.
      if (!core.normName(f[1])) tray?.send(['rename', 'bad'])
      else fromTray('setting', setName(f[1]))
    } else if (f[0] === 'room') {
      // The tray checks what was typed too; this is the check that counts. The Join window hid
      // when it sent the room, so a refusal reopens it with the reason under the entry.
      const code = core.parseRoomInput(f[1])
      if (!code) tray?.send(['join', 'bad'])
      else
        void setRoom(code).then(
          () => tray?.send(['show']),
          (e) => tray?.send(['join', 'failed', e?.message ?? String(e)]),
        )
    } else if (f[0] === 'ai') {
      fromTray('setting', setAi(f[1] === '1'))
    } else if (f[0] === 'autostart') {
      try {
        host.setAutostart(f[1] === '1', autostartCommand())
        autostart = f[1] === '1'
      } catch (e) {
        tray?.send(['notify', 'error', 'autostart', e?.message ?? String(e)])
        autostart = host.autostartOn()
      }
      // What this change left there, so the persistence report can tell it from a device's write.
      const w = watch
      if (w) void host.ownRunEntry(sha).then((e) => (w.ownEntry = e))
      // A baseline taken before it, for a session yet to come, would have it as that session's.
      else early = null
      if (WIN && watched()) prepareBase()
      showState()
    }
  }
  /** Puts the tray up. On Linux it leaves with the desktop session of `env` and the agent goes on,
   *  unless it has no room to be in either: a start in the next session puts it back. */
  async function putTray(env) {
    const before = tray
    const next = await host.startTray({
      dir: stateDir(),
      icon: trayIcon(),
      onLine: onTray,
      open: (url) => openPage(url, linux.inSession(env)),
      command: linux.installed() ? `node ${linux.installed()}` : RUN,
      env,
      fromDevice: (pid) => startedBy(pid, [...tags]) !== 'local',
    })
    tray = next
    session = env
    before?.close()
    void next.exited.then(() => {
      if (WIN) return shutdown('the tray closed')
      if (tray !== next) return
      tray = null
      if (!cfg.code) void shutdown('its desktop session ended')
    })
  }
  let trayQ = Promise.resolve()
  /** Takes the tray to the desktop session a start came from: when there is none yet, or when the
   *  session itself made that start (its menu or login) and it is another one than before. */
  async function follow(req, prove) {
    const env = linux.sessionEnv(req.env)
    if (!linux.desktop(env) || (tray && (req.own !== true || JSON.stringify(env) === JSON.stringify(linux.sessionEnv(session))))) return
    // The questions go where the icon goes: a device's shell could start a session bus of its own,
    // with a notification service that answers them.
    if (await refusal(prove, false)) return void audit('refused', { op: 'show' })
    try {
      await putTray(env)
      if (!browser && (browser = await findBrowser(linux.inSession(env)))) {
        void answers.use(answering())
        armIdle()
      }
      showState()
      for (const q of door.open()) tray.send(askLine(q))
    } catch (e) {
      process.stderr.write(`No icon: ${e?.message ?? e}\n`)
    }
  }
  if (useTray) {
    // An entry left by another copy of this program (an earlier download, another folder) would
    // start that copy with the session; the copy running now takes it over.
    try {
      host.takeOverAutostart(autostartCommand())
    } catch (e) {
      process.stderr.write(`The start with the computer was not taken over: ${e?.message ?? e}\n`)
    }
    autostart = host.autostartOn()
    try {
      await putTray(process.env)
    } catch (e) {
      trayFailed = String(e?.message ?? e)
      if (WIN || !cfg.code) {
        stopControl()
        audit.close()
        return fail(WIN ? trayFailed : `No icon: ${trayFailed}\n${NO_ROOM()}`, 1)
      }
      process.stderr.write(`No icon: ${trayFailed}\n`)
    } finally {
      trayReady()
    }
  } else trayReady()
  if (WIN && tray)
    void win.runsElevated().then((yes) => {
      adminShown = yes ? 'always' : '0'
      showState()
    })
  audit('start', {
    pid: process.pid,
    agent: keys.id,
    name: cfg.name,
    lan: cfg.lan,
    allowRoot: cfg.allowRoot,
    access: cfg.access,
    control: CAN_CONTROL && cfg.control,
    ask: cfg.ask,
    password: !!cfg.password,
    idle: cfg.idle,
  })
  process.stdout.write(
    `urletc is running as ${cfg.name} (agent ${keys.id}, pid ${process.pid}), terminal access ${cfg.access ? 'on' : 'off'}${cfg.code ? '' : ', no room yet'}. \`${RUN} status\` shows how to reach it, \`${RUN} stop\` stops it.\n`,
  )
  showState()
  void answers.sync()
  await rejoin(null)
  armIdle()
  // An agent that start spawned is shown by start; one started any other way asks for its room.
  if (tray && !cfg.code && !process.env[NO_ASK]) tray.send(['join'])

  // A suspend, or a new network, leaves the relays and the devices holding dead offers.
  const addresses = () =>
    Object.values(os.networkInterfaces())
      .flat()
      .filter((a) => a && !a.internal && !/^(fe80:|169\.254\.)/i.test(a.address))
      .map((a) => a.address)
      .sort()
      .join(',')
  // A connection still up after an address change is not on the address that went away; a
  // rejoin would end its command. The change is acted on once none is.
  const live = () => answers.live() || [...peers.values()].some((p) => p.channel && !p.gone && p.room.room.getPeers()[p.peerId]?.connectionState === 'connected')
  let lastWall = Date.now()
  let lastMono = performance.now()
  let lastNet = addresses()
  checkTimer = setInterval(() => {
    const wall = Date.now()
    const mono = performance.now()
    const addrs = addresses()
    const jumped = Math.abs(wall - lastWall - (mono - lastMono)) > CLOCK_JUMP_MS
    const moved = addrs !== lastNet && (jumped || !live())
    const why = jumped ? 'the clock jumped' : moved ? 'the network changed' : ''
    lastWall = wall
    lastMono = mono
    if (jumped || moved) lastNet = addrs
    if (why && cfg.code) {
      audit('rejoin', { why })
      void answers.sync(true)
      void inTurn(() => (wanted() ? rejoin() : undefined))
    }
  }, CHECK_MS)
  return undefined
}

// ---------- start, status and the settings ----------

const roomLink = (code) => (code ? `${ORIGIN}/#/join/${code}` : '')
const NO_ROOM = () => `No room: ${RUN} --room <code>`
const roomLabel = (code) => (code ? code.toUpperCase() : 'none')
const minutes = (m) => (m % 60 === 0 ? `${m / 60} hour${m === 60 ? '' : 's'}` : `${m} minute${m === 1 ? '' : 's'}`)
const idleLabel = (m) => (m ? `after ${minutes(m)} with nothing running` : 'never')

/** status as a person reads it. The password itself is left to `password show`: status is what
 *  gets pasted when asking for help. */
function printInfo(i, extra = []) {
  const list = (connected) =>
    i.devices
      .filter((d) => d.connected === connected)
      .map((d) => `${d.code} (${{ run: 'a command', control: 'the mouse and keyboard', sound: 'the sound of this computer' }[d.kind] ?? 'a shell'} since ${hhmm(d.since)})`)
      .join(', ')
  const now = list(true)
  const waiting = list(false)
  const asking = i.waiting ?? []
  const user = os.userInfo().username
  const what = [...(i.access ? ['terminal'] : []), ...(i.control ? ['mouse and keyboard'] : [])].join(', or its ')
  const on = Object.keys(OFFERS).filter((k) => i[k])
  const while_ = `While ${on.map((k) => OFFERS[k].name.toLowerCase()).join(' or ')} is on`
  const cutOff = `${on.map((k) => `\`${RUN} ${k} off\``).join(' and ')} ${on.length > 1 ? 'cut' : 'cuts'} everyone off.`
  process.stdout.write(
    [
      `Room             ${i.code ? roomLabel(i.code) : `none (\`${RUN} room <code>\` sets one)`}`,
      `Name             ${i.name}`,
      `Terminal access  ${i.access ? (i.admin ? 'on, as administrator' : 'on') : `off (\`${RUN} access on\` turns it on)`}`,
      ...(CAN_CONTROL ? [`Screen control   ${i.control ? 'on' : `off (\`${RUN} control on\` turns it on)`}`] : []),
      `Ask first        ${i.ask ? (i.askForced ? `on: a room code shorter than ${core.STRONG_CODE} characters can be guessed (\`${RUN} ask off\` stops it for this room)` : 'on') : `off (\`${RUN} ask on\` turns it on)`}`,
      `Password         ${i.password ? `required (\`${RUN} password show\` prints it)` : 'off'}`,
      `Idle turn-off    ${idleLabel(i.idle)}`,
      `AI chat          ${!i.aiBrowser ? 'not answered: it takes Chrome or Edge on a desktop' : i.ai ? `answered through ${i.aiBrowser}` : `not answered (\`${RUN} ai on\` turns it on)`}`,
      ...(i.link ? [`Link             ${i.link}`] : []),
      `Agent id         ${i.agent}`,
      ...(i.build ? [`Version          ${i.build}`] : []),
      `Devices          ${now || 'none connected'}`,
      ...(waiting ? [`Waiting          ${waiting}: kept 2 minutes for the device to come back`] : []),
      // With the command that answers this question and no other: the next one of that device may be
      // about the terminal.
      ...asking.map((d, n) => {
        const kind = i.waitingFor?.[d] ?? (i.waitingAi?.includes(d) ? 'ai' : 'terminal')
        const yes = i.allowHere === false ? "Allow in its question on this computer's screen lets it in" : `\`${RUN} allow ${d} ${kind}\` lets it in`
        return `${n ? '                 ' : 'Asking about     '}${d} for ${USES[kind]}: ${yes}, \`${RUN} deny ${d}\` refuses it`
      }),
      '',
      ...(on.length ? [`${while_}, anyone in this room can ${i.ask ? 'ask to ' : ''}use this computer's ${what} as ${user}. ${cutOff}`] : []),
      ...extra,
      '',
    ].join('\n'),
  )
}
const SHELLS_HINT = 'Open it from any device in that room with Tools > Shells.'
const USES = { terminal: 'the terminal', control: 'the mouse and keyboard', sound: "this computer's sound", ai: 'the AI chat' }

/** Whether a control answer comes from an agent of this version; an earlier one answers status
 *  with its room, name and password and knows no access or room requests. */
const current3 = (i) => i?.v === core.TERM_VERSION
const EARLIER = (i) => `An earlier version of urletc is running (pid ${i.pid}): \`${RUN} start\` replaces it.`

async function holdWindow() {
  if (!WIN || !process.stdin.isTTY) return
  process.stderr.write('\nPress Enter to close this window.\n')
  process.stdin.resume()
  await new Promise((resolve) => process.stdin.once('data', resolve))
}

/** Lines typed on standard input, one per call, null at its end. One reader for the whole run,
 *  so a second question gets the line after the first answer when both were piped in at once. */
let stdinLines = null
function nextLine() {
  if (!stdinLines) {
    const rl = createInterface({ input: process.stdin, terminal: false })
    const lines = []
    const waiting = []
    let closed = false
    rl.on('line', (l) => (waiting.length ? waiting.shift()(l) : lines.push(l)))
    rl.on('close', () => {
      closed = true
      for (const w of waiting.splice(0)) w(null)
    })
    stdinLines = () => (lines.length ? Promise.resolve(lines.shift()) : closed ? Promise.resolve(null) : new Promise((r) => waiting.push(r)))
  }
  return stdinLines()
}

/** Asks the running agent at `i.pid` to stop and waits for it to exit; resolves to whether it did. */
async function stopRunning(i) {
  await control('stop')
  // An exited agent its parent has not reaped yet still answers kill(pid, 0).
  const alive = () => {
    try {
      process.kill(i.pid, 0)
      return WIN || procStat(i.pid)?.state !== 'Z'
    } catch {
      return false
    }
  }
  for (let n = 0; n < 150 && alive(); n++) await sleep(100)
  return !alive()
}

/**
 * The room start puts this computer in when --room gives none, first that applies: the saved
 * code, on Windows the room link Download App copied, else on a Linux terminal a typed answer.
 * Resolves to {code}, '' where the tray then asks (Windows, or started by a Linux desktop), or
 * {exit} when there is none.
 */
async function startRoom(o, cfg) {
  if (cfg.code) return { code: cfg.code }
  if (WIN) return { code: clipboardRoom(await win.readClipboard()) ?? '' }
  if (o.window || o.hidden) return { code: '' }
  if (!(process.stdin.isTTY && process.stderr.isTTY)) return { exit: fail(NO_ROOM(), 2) }
  process.stderr.write('Room link or code: ')
  const answer = (await nextLine())?.trim() ?? ''
  if (!answer) return { exit: 2 }
  const code = core.parseRoomInput(answer)
  return code ? { code } : { exit: fail(BAD_ROOM, 2) }
}

/** The short commit of the program the site serves now, from its first lines; '' when the site
 *  does not answer. */
async function releasedBuild() {
  try {
    const res = await fetch(`${ORIGIN}/urletc.mjs`, { headers: { Range: 'bytes=0-1999' }, signal: AbortSignal.timeout(5000) })
    let text = ''
    for await (const chunk of res.body) {
      text += Buffer.from(chunk).toString('latin1')
      if (text.length >= 2000) break
    }
    return /\/blob\/([0-9a-f]{7})[0-9a-f]{33}\//.exec(text)?.[1] ?? ''
  } catch {
    return ''
  }
}

/** Puts this file in the applications menu of a Linux desktop, and gives the arguments that run it:
 *  its copy there, or itself where that is not done. */
function inMenu() {
  if (WIN || SEA || !BUILD || !linux.desktop()) return SELF_ARGV
  try {
    return [linux.install(SELF, process.execPath, trayIcon())]
  } catch (e) {
    process.stderr.write(`urletc could not be put in the applications menu: ${e?.message ?? e}\n`)
    return SELF_ARGV
  }
}
const MENU_HINT = 'urletc is in the applications menu: opening it there shows its options, as its icon in the panel does.'

async function start(o) {
  const problem = platformProblem()
  if (problem) {
    process.stderr.write(`${problem}\n`)
    await holdWindow()
    return 1
  }
  let cfg = await loadConfig()
  const lanBefore = cfg.lan
  // The room is saved further down: a running agent saves a new one itself, once the shells of
  // the old room are dead, since a process they started can read agent.json.
  if (o.name || o.lan !== null || o.allowRoot) {
    cfg = { ...cfg, name: o.name || cfg.name, lan: o.lan ?? cfg.lan, allowRoot: o.allowRoot || cfg.allowRoot }
    saveConfig(cfg)
  }
  let running = await whoRuns()
  // An agent of the version before shell rooms (the exe downloaded before) holds the control
  // pipe this one needs: it is stopped, and this start takes its place. So is one of another
  // build when this file was opened by hand: a download opened while the previous one runs is
  // the update, and its agent then takes over Start with Windows. Sign-in (--hidden) and a run
  // from a checkout leave the running agent alone; so does an agent run from a checkout.
  const otherBuild = (i) => /^[0-9a-f]{7}$/.test(VERSION) && !o.hidden && (i.build === undefined || (/^[0-9a-f]{7}$/.test(i.build) && i.build !== VERSION))
  // Browsers name a second download "urletc (1).exe", so the file opened by hand can be the older
  // one: when the running agent is what the site serves now, it stays.
  if (running && (!current3(running) || (otherBuild(running) && !(running.build && running.build === (await releasedBuild()))))) {
    if (!(await stopRunning(running))) {
      process.stderr.write(`urletc could not stop the earlier version running (pid ${running.pid}).\n`)
      await holdWindow()
      return 1
    }
    running = null
  }
  // The icon speaks for a start with no terminal of its own: any on Windows, on Linux the desktop's.
  // One at sign-in says something only when there is no room to be in.
  const speaks = (code) => (o.hidden ? !code : WIN || o.window)
  const show = (code, details = false) => control('show', TRAY_WAIT_MS, { details, ...(WIN ? {} : { quiet: !speaks(code), own: o.window || o.hidden, env: linux.sessionEnv() }) })
  const say = (i, program) => {
    if (!WIN && !o.window && !o.hidden) printInfo(i, [SHELLS_HINT, ...(program === SELF_ARGV ? [] : [MENU_HINT])])
  }
  if (running) {
    // An agent still without a room is given one as a first start would be.
    const room = o.room || running.code ? { code: o.room } : await startRoom(o, cfg)
    if (room.exit !== undefined) return room.exit
    const { code } = room
    if (code && code !== running.code) {
      const moved = await control('room', 60_000, { code })
      if (!current3(moved)) {
        process.stderr.write(`The room could not be changed: ${moved?.error ?? 'urletc did not answer.'}\n`)
        await holdWindow()
        return 1
      }
      running = moved
    }
    if (o.name && o.name !== running.name) {
      const renamed = await control('name', 60_000, { name: o.name })
      if (current3(renamed)) running = renamed
    }
    if (o.lan !== null && o.lan !== lanBefore)
      process.stderr.write(`Saved. The running agent ${lanBefore ? 'shares' : 'keeps back'} its local addresses until it starts again: \`${RUN} stop\`, then \`${RUN} start\`.\n`)
    const program = running.build === VERSION ? inMenu() : SELF_ARGV
    if (WIN ? speaks(running.code) : linux.desktop()) await show(running.code, !o.room && !o.name && o.lan === null)
    say(running, program)
    return 0
  }
  const room = o.room ? { code: o.room } : await startRoom(o, cfg)
  if (room.exit !== undefined) return room.exit
  if (room.code !== cfg.code) {
    cfg = { ...cfg, code: room.code }
    saveConfig(cfg)
  }
  // Asked here, before the agent is spawned, so the wait below cannot run out during it. With
  // nothing on the agent holds no room, and turning something on asks then.
  if (offers(cfg)) {
    const refused = await rootGate(o, cfg.allowRoot, () => saveConfig({ ...cfg, allowRoot: true }))
    if (refused === DECLINED) return refused
    if (refused !== null) {
      await holdWindow()
      return refused
    }
  }
  const program = inMenu()
  const log = statePath('agent.log')
  const fd = openSync(log, 'w', 0o600)
  chmodSync(log, 0o600)
  const child = spawn(process.execPath, [...program, 'agent'], { detached: true, windowsHide: true, stdio: ['ignore', fd, fd], env: { ...process.env, [NO_ASK]: '1' } })
  closeSync(fd)
  let exited = false
  child.on('exit', () => (exited = true))
  child.unref()
  const deadline = Date.now() + START_WAIT_MS
  let info = null
  while (!info && !exited && Date.now() < deadline) {
    await sleep(250)
    info = await control('status', 2000)
  }
  info ??= await control('status', 2000) // another start's agent may have won the race
  const logTail = () => {
    try {
      return readFileSync(log, 'utf8').trimEnd().split('\n').slice(-20).join('\n')
    } catch {
      return ''
    }
  }
  if (!info) {
    if (!exited) child.kill()
    process.stderr.write(`urletc did not start${exited ? '' : ` within ${START_WAIT_MS / 1000} s`}.\n${logTail()}\n`)
    await holdWindow()
    return 1
  }
  // The Windows icon is compiled after the control channel answers: an agent that could not make
  // it (Constrained Language Mode, a refused compile) exits, and its reason is shown here rather
  // than only in agent.log. A show that timed out while the compile is still running is not a
  // failure.
  if (speaks(info.code)) {
    const shown = await show(info.code)
    if (!shown?.ok && !(await control('status', 2000))) {
      process.stderr.write(`urletc stopped: ${shown?.error ?? 'its icon could not start.'}\n${shown?.error ? '' : `${logTail()}\n`}`)
      await holdWindow()
      return 1
    }
  }
  say(info, program)
  return 0
}

async function status() {
  const i = await whoRuns()
  if (!i) {
    process.stderr.write('urletc is not running.\n')
    return 3
  }
  if (!current3(i)) process.stdout.write(`${EARLIER(i)}\n`)
  else printInfo(i)
  return 0
}

/** access on|off or control on|off on the running agent, or saved for its next start when none runs. */
async function offerCommand(what, on) {
  const { name, anyway } = OFFERS[what]
  if (what === 'control' && !CAN_CONTROL) return fail('Screen control works on Windows only.', 1)
  const i = await whoRuns()
  if (!i) {
    const cfg = await loadConfig()
    saveConfig({ ...cfg, [what]: on })
    process.stdout.write(`urletc is not running. ${name} is ${on ? 'on' : 'off'} from its next start.\n`)
    return 0
  }
  if (!current3(i)) return fail(EARLIER(i), 1)
  if (on && !i[what]) {
    // On an account that can become root or administrator without a password the question is
    // asked here, where a person just typed the command; the agent asks again only with its
    // tray, and refuses otherwise. A yes is saved, which the agent reads when it turns on.
    const cfg = await loadConfig()
    const why = cfg.allowRoot ? null : rootRefusal()
    if (why && (WIN || (process.stdin.isTTY && process.stderr.isTTY))) {
      const answer = WIN ? await askWindow(why, anyway) : await askTerminal(rootQuestion(why, true, anyway))
      if (answer === 'no') return DECLINED
      if (answer === 'yes') saveConfig({ ...(await loadConfig()), allowRoot: true })
    }
  }
  const r = await control(what, 60_000, { on })
  if (!current3(r)) return fail(r?.error ?? 'urletc did not answer.', 1)
  printInfo(r)
  return 0
}

/** room <code|link|->: moves the running agent, or saves the room for its next start. */
async function roomCommand(o) {
  let code = o.room
  if (o.roomStdin) {
    if (process.stdin.isTTY) process.stderr.write('Room link or code: ')
    code = core.parseRoomInput(await readLine(process.stdin)) ?? ''
    if (!code) return fail(BAD_ROOM, 2)
  }
  const i = await whoRuns()
  if (!i) {
    const cfg = await loadConfig()
    saveConfig({ ...cfg, code })
    process.stdout.write(`urletc is not running. It joins room ${roomLabel(code)} from its next start.\n`)
    return 0
  }
  if (!current3(i)) return fail(EARLIER(i), 1)
  const r = await control('room', 60_000, { code })
  if (!current3(r)) return fail(r?.error ?? 'urletc did not answer.', 1)
  printInfo(r)
  return 0
}

/**
 * A setting changed on the running agent (control `op` with `args`), or saved for its next start
 * when none runs: `offline(cfg)` gives [the agent.json patch, the sentence to print]. Resolves to
 * the exit code and the agent's answer.
 */
async function settingCommand(op, args, offline) {
  const i = await whoRuns()
  if (!i) {
    const cfg = await loadConfig()
    const [patch, text] = offline(cfg)
    saveConfig({ ...cfg, ...patch })
    process.stdout.write(`urletc is not running. ${text}\n`)
    return { code: 0, info: { ...cfg, ...patch } }
  }
  if (!current3(i)) return { code: fail(EARLIER(i), 1) }
  const r = await control(op, 60_000, args)
  if (!current3(r)) return { code: fail(r?.error ?? 'urletc did not answer.', 1) }
  printInfo(r)
  return { code: 0, info: r }
}

const askCommand = async (o) =>
  (await settingCommand('ask', { on: o.ask }, (cfg) => [askPatch(o.ask, cfg), `Ask before each connection is ${o.ask ? 'on' : 'off'} from its next start.`])).code

const aiCommand = async (o) =>
  (await settingCommand('ai', { on: o.ai }, () => [{ ai: o.ai }, `This computer ${o.ai ? 'answers' : 'does not answer'} the AI chat from its next start.`])).code

const idleCommand = async (o) =>
  (await settingCommand('idle', { minutes: o.idle }, () => [{ idle: o.idle }, `Terminal access turns off ${idleLabel(o.idle)} from its next start.`])).code

const nameCommand = async (o) => (await settingCommand('name', { name: o.name }, () => [{ name: o.name }, `This computer shows as ${o.name} from its next start.`])).code

/** password on|off|new|show: on keeps a password already set, new makes another; both print it. */
async function passwordCommand(o) {
  if (o.password === 'show') {
    const i = await whoRuns()
    const shown = i ? (current3(i) ? i.password : null) : ((p) => p && core.showPassword(p))((await loadConfig()).password)
    if (!shown) return fail(`No password is set: \`${RUN} password on\` sets one.`, 1)
    process.stdout.write(`${shown}\n`)
    return 0
  }
  const r = await settingCommand('password', { to: o.password }, (cfg) => {
    const next = o.password === 'off' ? null : o.password === 'on' && cfg.password ? cfg.password : core.newPassword()
    return [{ password: next }, next ? `Its password is ${core.showPassword(next)} from its next start.` : 'It needs no password from its next start.']
  })
  if (r.code === 0 && r.info?.password && o.password !== 'off')
    process.stdout.write(`Password: ${core.showPassword(core.normPassword(r.info.password))}. A device needs it, as well as the room's code, to use this terminal.\n`)
  return r.code
}

/** allow|deny <device>: answers the question about a device waiting. */
async function answerCommand(o) {
  const i = await whoRuns()
  if (!i) return fail('urletc is not running.', 3)
  if (!current3(i)) return fail(EARLIER(i), 1)
  const r = await control(o.cmd, 60_000, { device: o.device, kind: o.kind, ai: o.kind === 'ai' })
  if (!current3(r)) return fail(r?.error ?? 'urletc did not answer.', 1)
  const kind = i.waitingFor?.[o.device] ?? (i.waitingAi?.includes(o.device) ? 'ai' : 'terminal')
  process.stdout.write(
    o.cmd === 'deny'
      ? `Device ${o.device} was refused.\n`
      : `Device ${o.device} is allowed to use ${USES[kind]}, and nothing else, while it stays connected.\n`,
  )
  return 0
}

async function stop() {
  const i = await whoRuns()
  if (!i) {
    process.stdout.write('urletc is not running.\n')
    return 0
  }
  if (!(await stopRunning(i))) return fail(`urletc (pid ${i.pid}) is still stopping.`, 1)
  process.stdout.write('Stopped.\n')
  return 0
}

// ---------- connect and run ----------

const knownFile = () => statePath('known.json')

/**
 * A device's way to one computer in the shell room of `t.code`: the agent whose id `t.id`
 * names, or else the one called `t.name`. Every agent in the room says hello; only hellos whose
 * signature holds over their name and OS count. By id only that key is answered. By name the
 * agent id pinned in known.json for that name in that room is, or with no pin the first agent of
 * that name to complete, which is then pinned; a second key answering to the name before one
 * completes makes it refuse, since the device could not tell which computer it reached. A pin
 * is written for the name a computer said hello with whenever none is stored, so a link naming
 * an agent never overwrites one. A computer whose hello says pw gets a join sealed under
 * passwordPsk with what `password(name)` resolves to; null refuses. Set onState, onFrame, onDrop
 * and onRefuse, then wait. After a drop the same key is answered again, so a shell comes back to
 * the same device key.
 */
export async function reachAgent(t, { lan = true, key = null, password = async () => null } = {}) {
  const [{ joinRoom }, { RTCPeerConnection }] = await Promise.all([rendezvous(), import('werift'), watchRoute(), syncClock(fetch, CLOCK_URL)])
  const derived = await core.deriveShellRoom(t.code)
  const dev = key ?? (await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']))
  const devPub = new Uint8Array(await crypto.subtle.exportKey('raw', dev.publicKey))
  const pinned = t.id ? '' : (readJson(knownFile())?.[await core.pinKey(derived, t.name)] ?? '')
  const { room, th, tf } = joinShellRoom(joinRoom, peerConnection(RTCPeerConnection, lan, false), derived)
  const peers = new Map() // peer id → {channel, id, name, opened, pw}
  const psks = new Map() // agent id → its password key: 200k PBKDF2 iterations, once
  const named = new Set() // agent ids that answered to t.name before one completed
  const s = {
    peer: '', // the agent's peer id while connected
    agentId: '', // its id, once one STATE opened
    otherKey: false, // a computer of that name answered with another key than the pinned one
    onState: () => {},
    onFrame: () => {},
    onDrop: () => {},
    onRefuse: () => {},
    q: Promise.resolve(),
    send(type, payload) {
      const target = s.peer
      const ch = peers.get(target)?.channel
      if (ch)
        s.q = s.q
          .then(async () => {
            const frame = await ch.seal(type, payload)
            if (await channelRoom(room.getPeers()[target], frame.length)) await tf.send(frame, { target })
            else room.getPeers()[target]?.close()
          })
          .catch(() => {})
      return s.q
    },
    /** Ends the shell or command there. Trystero's send resolves before werift has the bytes on
     *  the wire, so the room is left only half a second later. */
    async bye(reason) {
      if (!s.peer) return
      await s.send(core.F.BYE, core.encodeJson({ reason }))
      await sleep(500)
    },
    leave: () => Promise.race([room.leave().catch(() => {}), sleep(2000)]),
    /** Whether the agent still answers a Trystero ping within `ms`. */
    alive: (ms) =>
      Promise.race([
        room.ping(s.peer).then(
          () => true,
          () => false,
        ),
        sleep(ms).then(() => false),
      ]),
    drop: () => room.getPeers()[s.peer]?.close(),
  }
  const close = (id) => {
    peers.delete(id)
    room.getPeers()[id]?.close()
  }
  th.onMessage = (data, ctx) => void answer(data, ctx.peerId).catch(() => close(ctx.peerId))
  const answer = async (data, id) => {
    if (s.peer || peers.has(id)) return
    const ak = b64(data?.ak, 32)
    const eph = b64(data?.eph, 32)
    const sig = b64(data?.sig, 64)
    const name = typeof data?.name === 'string' && core.normName(data.name) === data.name ? data.name : ''
    const system = core.OSES.includes(data?.os) ? data.os : ''
    const flag = (v) => (v === 0 || v === 1 ? v : null)
    const pw = flag(data?.pw)
    const asks = flag(data?.ask)
    if (data?.t !== 'hello' || data?.v !== core.TERM_VERSION || data?.kind !== core.TERM_KIND || !ak || !eph || !sig || !name || !system || pw === null || asks === null) return
    // Other computers in the room say hello too.
    if (t.name && name !== t.name) return
    const aid = await core.agentId(ak)
    if (t.id && aid !== t.id) return
    const fps = core.dtlsFingerprints(room.getPeers()[id])
    if (!fps) return
    const hello = core.helloTranscript(core.TERM_KIND, derived.roomId, eph, fps[1], fps[0], name, system, pw, asks)
    if (!(await core.verifyWith(ak, sig, hello))) return
    if (!t.id) {
      const want = s.agentId || pinned
      if (want && aid !== want) {
        s.otherKey = true
        return
      }
      if (!want && named.add(aid).size > 1) return s.onRefuse(`Two computers answer to ${t.name} in this room: use the link with its id.`)
    }
    let psk = derived.psk
    if (pw) {
      const secret = await password(name)
      if (!secret) return s.onRefuse(`${name} needs its password: put it in URLETC_TERM_PASSWORD, or run this on a terminal to be asked for it.`)
      if (!psks.has(aid)) psks.set(aid, core.passwordPsk(derived, aid, secret))
      psk = await psks.get(aid)
    }
    const { channel, message } = await core.makeJoin({
      kind: core.TERM_KIND,
      roomId: derived.roomId,
      psk,
      h: { eph, transcript: hello, fps },
      dev: { pub: devPub, privateKey: dev.privateKey },
    })
    if (s.peer || peers.has(id)) return
    peers.set(id, { channel, id: aid, name, opened: false, pw: !!pw })
    await th.send(message, { target: id }).catch(() => {})
  }
  tf.onMessage = (data, ctx) => void receive(data, ctx.peerId).catch(() => close(ctx.peerId))
  const receive = async (data, id) => {
    const pr = peers.get(id)
    if (!pr || (pr.opened && id !== s.peer)) return
    if (!(data instanceof Uint8Array || data instanceof ArrayBuffer)) return close(id)
    let f
    try {
      f = await pr.channel.open(data instanceof Uint8Array ? data : new Uint8Array(data))
    } catch {
      if (id === s.peer) s.onRefuse('The connection failed a security check and was closed.')
      // The agent seals its first frame under its password: one that does not open says the
      // password given is not that computer's.
      else if (!pr.opened && pr.pw) s.onRefuse(`Wrong password for ${pr.name}.`)
      return close(id)
    }
    if (pr.opened) return s.onFrame(f)
    pr.opened = true
    if (f.type !== core.F.STATE) return close(id)
    if (s.agentId && pr.id !== s.agentId) return s.onRefuse(`Two computers answer to ${t.name || pr.name} in this room: use the link with its id.`)
    if (s.peer) return close(id)
    s.peer = id
    s.agentId = pr.id
    const pin = await core.pinKey(derived, pr.name)
    const known = readJson(knownFile()) ?? {}
    if (!known[pin]) {
      known[pin] = pr.id
      writePrivate(knownFile(), `${JSON.stringify(known, null, 2)}\n`)
    }
    for (const other of Object.keys(room.getPeers())) if (other !== id) close(other)
    let state = {}
    try {
      state = core.decodeJson(f.payload)
    } catch {
      /* shown without details */
    }
    s.onState(state)
  }
  room.onPeerLeave = (id) => {
    peers.delete(id)
    if (id !== s.peer) return
    s.peer = ''
    s.onDrop()
  }
  return s
}

const readLine = (stream) =>
  new Promise((resolve) => {
    let got = Buffer.alloc(0)
    const finish = () => {
      stream.off('data', onData)
      stream.off('end', finish)
      stream.pause()
      resolve(got.toString('utf8').split(/\r?\n/)[0])
    }
    const onData = (d) => {
      got = Buffer.concat([got, d])
      if (got.includes(0x0a)) finish()
    }
    stream.on('data', onData)
    stream.on('end', finish)
  })

/** The computer a link names, {code, id, name}, or {error, exit}. */
async function clientTarget(o) {
  let raw = o.link
  if (raw === '-') {
    if (process.stdin.isTTY) process.stderr.write('Link: ')
    raw = await readLine(process.stdin)
  }
  raw = (raw || process.env.URLETC_TERM_LINK || '').trim()
  if (!raw) return { error: 'Give a link, or "-" to read one from standard input, or set URLETC_TERM_LINK.', exit: 255 }
  if (core.isOldShellLink(raw))
    return {
      error:
        'This link was made by an earlier version of urletc and no longer works. Download the app again on that computer from the room you use; it then shows under Tools > Shells.',
      exit: 255,
    }
  const t = core.parseShellLink(raw)
  if (!t) return { error: 'That is not a urletc terminal link (…/#/shell/<code>/<computer>).', exit: 255 }
  if (!t.id && !t.name) return { error: 'Name a computer: …/#/shell/<code>/<name>', exit: 2 }
  return t
}

/** A line typed on this terminal without echo, or null at Ctrl+C, Ctrl+D or with no terminal. */
function promptHidden(prompt) {
  if (!(process.stdin.isTTY && process.stderr.isTTY)) return Promise.resolve(null)
  process.stderr.write(prompt)
  process.stdin.setRawMode(true)
  process.stdin.resume()
  return new Promise((resolve) => {
    let typed = ''
    const done = (v) => {
      process.stdin.off('data', onData)
      process.stdin.setRawMode(false)
      process.stdin.pause()
      process.stderr.write('\n')
      resolve(v)
    }
    const onData = (b) => {
      for (const ch of b.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done(typed)
        if (ch === '\x03' || (ch === '\x04' && !typed)) return done(null)
        if (ch === '\x7f' || ch === '\b') typed = typed.slice(0, -1)
        else if (ch >= ' ') typed += ch
      }
    }
    process.stdin.on('data', onData)
  })
}
const NOT_A_PASSWORD = "That is not a urletc password: 12 letters and digits, dashes and spaces don't matter."

const exitCode = (c) => (!Number.isInteger(c) ? 1 : c === 0 ? 0 : c & 0xff || 1)
const flushed = (stream) => new Promise((resolve) => (stream.writable ? stream.write('', () => resolve()) : resolve()))

/** connect and run: resolves never; ends the process with the code. */
async function client(o) {
  if (Number(process.versions.node.split('.')[0]) < 22) return fail(`urletc needs Node 22 or newer; this is ${process.version}.`, 255)
  const t = await clientTarget(o)
  if (t.error) return fail(t.error, t.exit)
  // EXEC travels as one frame: a longer command would be refused by the channel unsent.
  const exec = o.cmd === 'run' ? core.encodeJson({ cmd: o.command.join(' ') }) : null
  if (exec && exec.length > core.MAX_PAYLOAD)
    return fail(`The command is too long (${exec.length} bytes encoded, at most ${core.MAX_PAYLOAD}). Send a script file in parts, or fetch it there, and run that.`, 2)
  const given = process.env.URLETC_TERM_PASSWORD
  if (given && !core.normPassword(given)) return fail(`URLETC_TERM_PASSWORD: ${NOT_A_PASSWORD}`, 2)
  // The password of a computer whose hello says pw: from the environment, else asked once on
  // this terminal, with the wait for an agent paused meanwhile.
  let asked = null
  const password = (name) =>
    (asked ??= (async () => {
      if (given) return core.normPassword(given)
      clearTimeout(timer)
      const typed = await promptHidden(`Password for ${name}: `)
      if (typed === null) return null
      const pw = core.normPassword(typed)
      if (!pw) void finish(255, NOT_A_PASSWORD)
      else timer = setTimeout(() => void finish(255, unreachable()), o.timeout)
      return pw
    })())
  const s = await reachAgent(t, { lan: o.lan ?? true, password })
  // What the computer is called here: its name, from the link or else from its STATE.
  let label = t.name || `agent ${t.id}`
  const tty = o.cmd === 'connect' && process.stdin.isTTY
  let raw = false
  let ending = false
  const say = (text) => {
    if (process.stderr.writable) process.stderr.write(`${raw ? '\r\n' : ''}[urletc] ${text}${raw ? '\r\n' : '\n'}`)
  }
  const finish = async (code, text = '') => {
    if (ending) return
    ending = true
    clearTimeout(timer)
    clearTimeout(approving)
    if (raw) process.stdin.setRawMode(false)
    raw = false
    if (text) say(text)
    await s.leave()
    await Promise.all([flushed(process.stdout), flushed(process.stderr)])
    process.exit(code)
  }
  const unreachable = () =>
    s.otherKey
      ? `${t.name} in this room is not the computer this device reached under that name before: its key changed. If it was set up again, use the link with its id, or remove its entry from ${knownFile()}.`
      : `No agent answered within ${o.timeout / 1000} s. urletc has to be running on ${label} with terminal access on, in the room of this link.`
  // BYE carries {reason}: "busy" when every shell there is taken, else a sentence.
  const bye = (payload) => {
    let reason = ''
    try {
      reason = String(core.decodeJson(payload)?.reason ?? '').slice(0, 300)
    } catch {
      /* none */
    }
    if (reason === 'busy') return void finish(255, `${label} is busy: it has ${MAX_SHELLS} devices connected, or ${MAX_QUESTIONS} waiting to be allowed.`)
    // Refused before anything ran: a failure for connect too.
    const refused = [BYE.denied, BYE.noAnswer, BYE.chatFirst, BYE.locked].includes(reason)
    void finish(o.cmd === 'run' || refused ? 255 : 0, reason || 'The other side ended the session.')
  }
  // WAIT: the request opened and someone at the computer is being asked, for up to ASK_MS; the
  // agent says no answer itself, so this is only for an agent that went quiet.
  let device = ''
  let approving = null
  const waitApproval = () => {
    if (approving) return
    say(`Waiting for someone at ${label} to allow this device. It shows there as ${device.toUpperCase()}.`)
    approving = setTimeout(() => void finish(255, `Nobody at ${label} answered.`), ASK_MS + 5000)
  }
  const approved = () => {
    clearTimeout(approving)
    approving = null
  }
  let timer = setTimeout(() => void finish(255, unreachable()), o.timeout)
  s.onRefuse = (why) => void finish(255, why)
  // After this process was stopped (a stopped job, a paused VM, a suspend, which the monotonic
  // clock does not count), the agent may have dropped it, about 11 s into the pause, while
  // werift goes on reporting the connection as up. A ping the agent does not answer closes it,
  // which runs the drop path: connect reconnects, run reports the lost connection.
  let wall = Date.now()
  let mono = performance.now()
  let checking = false
  setInterval(() => {
    const gap = Math.max(Date.now() - wall, performance.now() - mono)
    wall = Date.now()
    mono = performance.now()
    const peer = s.peer
    if (gap < 4000 || !peer || checking || ending) return
    checking = true
    void s.alive(10_000).then((ok) => {
      checking = false
      if (!ok && s.peer === peer && !ending) s.drop()
    })
  }, 1000).unref()
  // A closed standard output or error (`run … | head`, `2>&1 | head`) ends the shell or command
  // there, as a pipe's writer would end.
  const closed = () => void s.bye('output closed').then(() => finish(141))
  process.stdout.on('error', closed)
  process.stderr.on('error', closed)

  if (o.cmd === 'run') {
    let sent = false
    s.onState = (st) => {
      if (sent) return void finish(255, 'The connection was lost before the command finished.')
      sent = true
      if (typeof st.name === 'string' && core.normName(st.name) === st.name) label = st.name
      device = typeof st.device === 'string' ? st.device : '?'
      clearTimeout(timer)
      s.send(core.F.EXEC, exec)
    }
    s.onFrame = (f) => {
      if (f.type === core.F.WAIT) return waitApproval()
      if (f.type !== core.F.BYE) approved()
      if (f.type === core.F.OUT && process.stdout.writable) process.stdout.write(f.payload)
      else if (f.type === core.F.ERR && process.stderr.writable) process.stderr.write(f.payload)
      else if (f.type === core.F.EXIT) {
        let code = 1
        try {
          code = core.decodeJson(f.payload)?.code
        } catch {
          /* 1 */
        }
        void finish(exitCode(code))
      } else if (f.type === core.F.BYE) bye(f.payload)
    }
    s.onDrop = () => void finish(255, 'The connection was lost before the command finished.')
    // A harness that times the command out (SIGTERM) or a closed terminal (SIGHUP) stops the
    // command there too, rather than leaving it to run until the connection times out.
    for (const [sig, n] of [
      ['SIGINT', 2],
      ['SIGTERM', 15],
      ['SIGHUP', 1],
    ])
      process.on(sig, () => void s.bye('interrupted').then(() => finish(128 + n)))
    return new Promise(() => {})
  }

  say(`Looking for ${label}…`)
  const toConsole = dropSequences(HOST_DROPPED)
  const size = () => core.encodeSize(process.stdout.columns || 80, process.stdout.rows || 24)
  let connected = false
  let prefix = false
  const onKey = (buf) => {
    const out = []
    for (const b of buf) {
      if (prefix) {
        prefix = false
        if (b === 0x71 || b === 0x51) return void s.bye('left').then(() => finish(0, s.peer ? '' : 'Left while reconnecting: the shell there ends after its 2 minutes.'))
        if (!s.peer) say('Reconnecting. Ctrl+] then q leaves.')
        else if (b === PREFIX) out.push(PREFIX)
        else say('Ctrl+] then q leaves; Ctrl+] twice sends Ctrl+].')
      } else if (b === PREFIX) prefix = true
      else out.push(b)
    }
    if (!s.peer) return
    const bytes = Uint8Array.from(out)
    for (let i = 0; i < bytes.length; i += core.MAX_IN) s.send(core.F.IN, bytes.subarray(i, i + core.MAX_IN))
  }
  s.onState = (st) => {
    clearTimeout(timer)
    if (!connected) {
      if (typeof st.name === 'string' && core.normName(st.name) === st.name) label = st.name
      device = typeof st.device === 'string' ? st.device : '?'
      say(`Connected to ${label}. This device shows there as ${device}. Ctrl+] then q leaves.`)
      connected = true
      if (tty) {
        process.stdin.setRawMode(true)
        raw = true
      }
      process.stdin.on('data', onKey)
      process.stdin.resume()
      process.stdout.on('resize', () => s.peer && s.send(core.F.RESIZE, size()))
    } else say('Connected again.')
    s.send(core.F.RESIZE, size())
  }
  s.onFrame = (f) => {
    if (f.type === core.F.WAIT) return waitApproval()
    if (f.type !== core.F.BYE) approved()
    if (f.type === core.F.OUT) process.stdout.write(toConsole(Buffer.from(f.payload)))
    else if (f.type === core.F.BYE) bye(f.payload)
  }
  s.onDrop = () => {
    if (ending) return
    say('The connection dropped. Reconnecting…')
    timer = setTimeout(() => void finish(255, 'The connection did not come back.'), o.timeout)
  }
  return new Promise(() => {})
}

// ---------- the room in the browser ----------

/** Opens this computer's room in the person's browser: the running agent's, which `agent
 *  --room` does not save, else the saved one. */
async function openRoom() {
  const code = core.normCode((await control('status'))?.code || readJson(statePath('agent.json'))?.code)
  if (!code) return fail(NO_ROOM(), 2)
  const url = `${roomLink(code)}?app`
  return openPage(url).then(
    () => 0,
    (e) => fail(`${e.message} The room is at ${url}`, 1),
  )
}

/** Opens `url` in the person's browser; rejects when none did. `env` is the environment a Linux
 *  browser starts with. */
function openPage(url, env = process.env) {
  const none = () => new Error('No browser opened.')
  if (WIN)
    return new Promise((resolve, reject) => {
      const child = spawn(win.sys32('rundll32.exe'), ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' })
      child.on('error', () => reject(none()))
      child.on('spawn', () => {
        child.unref()
        resolve()
      })
    })
  // Every account of a Linux computer can read a command line, and a browser keeps the address
  // it was started with on its own for as long as it runs. It gets a local one that leads to
  // the room, once, and only for a program of this account.
  const token = randomBytes(16).toString('hex')
  return new Promise((resolve, reject) => {
    let late
    const done = (end) => {
      clearTimeout(late)
      server.close()
      server.closeAllConnections()
      end()
    }
    const failed = () => done(() => reject(none()))
    const server = http.createServer((q, r) => {
      if (q.url !== `/${token}` || peerUid(q.socket) !== process.getuid()) return void r.writeHead(404).end()
      r.writeHead(302, { location: url, 'cache-control': 'no-store', connection: 'close' }).end(() => done(resolve))
    })
    server.on('error', failed)
    server.listen(0, '127.0.0.1', () => {
      const child = spawn('xdg-open', [`http://127.0.0.1:${server.address().port}/${token}`], { detached: true, stdio: 'ignore', env })
      child.on('error', failed)
      child.on('exit', (code) => code && failed())
      child.unref()
      late = setTimeout(failed, 180_000) // a browser with many tabs to bring back takes a while
    })
  })
}

/** The account at the other end of a loopback connection, from the kernel's table, or -1. */
function peerUid(socket) {
  const at = (port) => `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`
  const row = `${at(socket.remotePort)} ${at(socket.localPort)} `
  const line = readFileSync('/proc/net/tcp', 'utf8')
    .split('\n')
    .find((l) => l.includes(row))
  return line ? Number(line.trim().split(/\s+/)[7]) : -1
}

// ---------- main ----------

/**
 * On a Windows before 11 24H2, which ignores the manifest's console policy, the two starts that
 * come with a console window of their own, a double click (no arguments) and the Run key's
 * `start --hidden`, run again as a copy with no console, and this run ends: the window goes
 * after about a second instead of staying for the whole start. Typed in a terminal, those two
 * show nothing there on Windows either way; the tray speaks for them.
 */
function detachedStart(argv) {
  if (!WIN || !process.stdin.isTTY || Number(os.release().split('.')[2]) >= 26100) return false
  if (!(argv.length === 0 || (argv.length === 2 && argv[0] === 'start' && argv[1] === '--hidden'))) return false
  spawn(process.execPath, [...SELF_ARGV, ...argv], { detached: true, windowsHide: true, stdio: 'ignore' }).unref()
  return true
}

function fail(msg, code = 2) {
  process.stderr.write(`${msg}\n`)
  return code
}

export async function main(argv) {
  if (['-h', '--help', 'help'].includes(argv[0])) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (argv[0] === SNAPSHOT) {
    process.stdout.write(JSON.stringify(Object.fromEntries(await persistenceSnapshot())))
    return 0
  }
  const o = parseArgs(argv)
  if (o.error) return fail(o.brief ? o.error : `${o.error}\n${USAGE}`)
  if (o.cmd === 'start' && detachedStart(argv)) return 0
  if (o.cmd === 'start') return start(o)
  if (o.cmd === 'agent') return agent(o)
  if (o.cmd === 'status') return status()
  if (o.cmd === 'access' || o.cmd === 'control') return offerCommand(o.cmd, o[o.cmd])
  if (o.cmd === 'room') return roomCommand(o)
  if (o.cmd === 'ask') return askCommand(o)
  if (o.cmd === 'password') return passwordCommand(o)
  if (o.cmd === 'idle') return idleCommand(o)
  if (o.cmd === 'name') return nameCommand(o)
  if (o.cmd === 'allow' || o.cmd === 'deny') return answerCommand(o)
  if (o.cmd === 'stop') return stop()
  if (o.cmd === 'ai') return aiCommand(o)
  if (o.cmd === 'open') return openRoom()
  return client(o)
}

// Inside urletc.exe this file is the entry point, whatever path form started the exe.
if (SEA || import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  // A start with no console, or by a Linux desktop, shows why it failed in a message box: what it
  // wrote to standard error, which nobody would see.
  let unseen = ''
  const argv = process.argv.slice(2)
  const quietStart = WIN ? noConsole() && (!argv.length || argv[0] === 'start' || argv[0].startsWith('-')) : argv[0] === 'start' && (argv.includes('--window') || argv.includes('--hidden'))
  if (quietStart) {
    const write = process.stderr.write.bind(process.stderr)
    process.stderr.write = (chunk, ...rest) => {
      unseen += String(chunk)
      return write(chunk, ...rest)
    }
  }
  const told = async (code) => {
    if (quietStart && code && code !== DECLINED && unseen.trim()) await host.tell(unseen.trim().split('\n').slice(-24).join('\n')).catch(() => {})
  }
  main(argv).then(
    async (code) => {
      if (code === undefined) return
      await Promise.all([flushed(process.stdout), flushed(process.stderr), told(code)])
      process.exit(code)
    },
    async (e) => {
      process.stderr.write(`urletc: ${e?.message ?? e}\n`)
      await told(1)
      process.exit(1)
    },
  )
}
