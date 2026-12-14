#!/usr/bin/env node
// Terminal access (ARCHITECTURE section 5.8): while this program runs, this computer's terminal
// can be used from anywhere with a room, a name and a password, or one link holding them,
// end-to-end encrypted over WebRTC with no server in between. Linux and Windows, Node 22+. The
// app serves it as one file at /urletc.mjs (scripts/term-bundle.mjs inlines its dependencies)
// and inside urletc.exe for Windows (scripts/term-exe.mjs); from a checkout it runs after
// `npm ci`.
//
//   urletc [start] [--room R] [--name N] [--lan] [--allow-root]
//   urletc status | new-password | stop
//   urletc agent [--no-tray] [options]           the agent in the foreground
//   urletc connect [<link> | -]                   another computer's terminal, here
//   urletc run [<link> | -] -- <command…>         one command there
//
// `start` runs `agent` in the background. On Windows the agent shows an icon in the
// notification area (scripts/term-tray.cs); on Linux `start` prints the values. Whoever holds
// them gets a shell as this account with nobody approving, so:
//   - The password is always generated (term-core says why), and new-password ends every shell
//     and command at once, then makes the old values stop working.
//   - Shells and commands get an allow-listed environment: no ssh-agent, display, D-Bus or
//     tokens.
//   - Ending a shell or command kills everything it started, setsid and nohup jobs included (on
//     Windows, everything in its job object).
//   - From the first shell or command until the last one ends, the usual persistence points
//     (shell rc files, authorized_keys, crontab, user units, this program's own files; on
//     Windows the Run keys, the Startup folder, scheduled tasks, PowerShell profiles) are
//     compared, and what changed goes to the audit log and the tray.
//   - No local network addresses reach the other side (host ICE candidates are dropped and IPv6
//     is off) unless --lan.
//   - On an account that can become root or administrator without a password, start (and on
//     Windows the agent with its tray) asks before going on, and a yes is saved; where nobody
//     can answer, it is refused unless --allow-root.
//
// Write access is everything this account can do, and whoever has it can hide their tracks from
// this process; the checks above catch the common cases, not a determined one.

import { execFile, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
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
import * as core from '../src/p2p/term-core.mjs'
// A namespace import: on Linux none of it is called.
import * as win from './term-win.mjs'

const ORIGIN = process.env.URLETC_ORIGIN || 'https://urletc.vercel.app'
// A test build's namespace (VITE_RENDEZVOUS_NS in src/p2p/session.ts).
const APP_ID = process.env.URLETC_NS ? `urletc-${process.env.URLETC_NS}` : 'urletc'
// The commit the single-file build was made from; empty when running from a checkout.
const BUILD = typeof __URLETC_BUILD__ === 'string' ? __URLETC_BUILD__ : ''
const WIN = process.platform === 'win32'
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
const CHECK_MS = 30_000
const CLOCK_JUMP_MS = 60_000
const START_WAIT_MS = 20_000
const TRAY_WAIT_MS = 60_000 // Windows PowerShell compiles the tray before it shows
const ROOT_GROUPS = ['docker', 'lxd', 'incus', 'libvirt', 'disk']
// start's exit code when its question about an administrator or root account is answered No.
export const DECLINED = 4
// Set on the agent start spawns: start asked already, before its wait began, so the agent
// refuses instead of asking while start waits.
const NO_ASK = 'URLETC_TERM_NO_ASK'
const USAGE = `usage: ${RUN} [start] [--room R] [--name N] [--lan] [--allow-root]${WIN ? ' [--hidden]' : ''}
       ${RUN} status | new-password | stop
       ${RUN} agent [--no-tray] [--room R] [--name N] [--lan] [--allow-root]
       ${RUN} connect [<link> | -] [--lan] [--timeout S]
       ${RUN} run [<link> | -] [--lan] [--timeout S] -- <command…>

start keeps this computer's terminal reachable in the background${WIN ? ', with an icon in the notification area' : ' and prints its room, name, password and link'}.
Whoever has them can run commands here as this account; new-password cuts everyone off.
Options given to start are saved; agent's apply to that run only.${WIN ? ' --hidden starts it without opening its window, as Windows does at sign-in.' : ''}
On an account that can become root or administrator without a password, start asks before
going on (No exits ${DECLINED}); a yes, or --allow-root, is saved.

connect opens another computer's terminal here (Ctrl+] then q leaves); run runs one command
there and exits with its exit code, or 255 when no agent answered within --timeout (60 s),
which is also what a wrong password looks like. A link on the command line is visible to other
users of this computer and stays in shell history: put it in URLETC_TERM_LINK or give "-" and
paste it on standard input. URLETC_TERM_ROOM, _NAME and _PASSWORD work as well.${BUILD ? `\nbuilt from https://github.com/bernardovazm/urletc/commit/${BUILD}` : ''}`

const COMMANDS = ['start', 'agent', 'status', 'new-password', 'stop', 'connect', 'run']

export function parseArgs(argv) {
  const cmd = !argv.length || argv[0].startsWith('-') ? 'start' : argv[0]
  if (!COMMANDS.includes(cmd)) return { error: `unknown command ${cmd}` }
  const o = { cmd, room: '', name: '', lan: false, allowRoot: false, tray: true, hidden: false, link: '', timeout: 60_000, command: [] }
  const client = cmd === 'connect' || cmd === 'run'
  const configures = cmd === 'start' || cmd === 'agent'
  for (let i = cmd === argv[0] ? 1 : 0; i < argv.length; i++) {
    const a = argv[i]
    if (cmd === 'run' && a === '--') {
      o.command = argv.slice(i + 1)
      break
    }
    if (a === '--lan' && (client || configures)) o.lan = true
    else if (configures && a === '--allow-root') o.allowRoot = true
    else if (configures && (a === '--room' || a === '--name')) {
      const v = a === '--room' ? core.normRoom(argv[++i]) : core.normName(argv[++i])
      if (!v) return { error: `${a} takes ${a === '--room' ? 4 : 1} to 32 letters, digits and dashes` }
      o[a.slice(2)] = v
    } else if (cmd === 'agent' && a === '--no-tray') o.tray = false
    else if (cmd === 'start' && a === '--hidden') o.hidden = true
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
 * 'refuse'. start asks on Windows with a dialog, at sign-in too, and on Linux on a terminal;
 * the agent asks only on Windows with its tray, since --no-tray is how services and tests run
 * it. The agent start spawned (noAsk) never asks: start already did, before its wait began.
 */
export function rootAction({ why, allowRoot, cmd, win, tray, tty, noAsk }) {
  if (!why || allowRoot) return 'run'
  if (noAsk) return 'refuse'
  if (cmd === 'start') return win || tty ? 'ask' : 'refuse'
  return cmd === 'agent' && win && tray ? 'ask' : 'refuse'
}

/** What the values give on such an account: one sentence, after the reason. */
export const rootRisk = (why) => `${why}, so whoever has the room, name and password could take over this whole computer, not just this account.`

/** The question, as the Windows dialog and the terminal show it. */
export function rootQuestion(why, tty = false) {
  const risk = rootRisk(why)
  return `${risk[0].toUpperCase()}${risk.slice(1)}${tty ? '\nStart anyway? [y/N] ' : '\n\nStart anyway?'}`
}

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

function saveConfig(c) {
  const { v, machine, room, name, password, lan, allowRoot, key } = c
  writePrivate(statePath('agent.json'), `${JSON.stringify({ v, machine, room, name, password, lan, allowRoot, key }, null, 2)}\n`)
}

/** agent.json, made again when it is missing, broken or was written on another computer: a home
 *  folder shared between computers must not make two agents answer to one password. */
async function loadConfig() {
  const c = readJson(statePath('agent.json'))
  const machine = machineId()
  const same = c?.v === 1 && c.machine === machine
  if (same && core.normRoom(c.room) === c.room && core.normName(c.name) === c.name && core.normPassword(c.password) === c.password && typeof c.key === 'string') return c
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])
  const key = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64')
  const fresh = {
    v: 1,
    machine,
    room: core.newRoom(),
    name: (same && core.normName(c.name)) || core.defaultName(os.hostname()),
    password: core.newPassword(),
    lan: same && !!c.lan,
    allowRoot: same && !!c.allowRoot,
    key,
  }
  saveConfig(fresh)
  return fresh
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
  const child = spawn('script', ['-qfec', `stty rows ${rows} cols ${cols} 2>/dev/null; exec ${shq(shell)} -l`, '/dev/null'], {
    env: cleanEnv(process.env, shell, marker),
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: os.homedir(),
    detached: true,
  })
  let shellPid = 0
  let slave = ''
  for (let i = 0; i < 100 && !slave; i++) {
    await sleep(20)
    try {
      shellPid = Number(readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8').trim().split(/\s+/)[0]) || 0
      if (shellPid) slave = readlinkSync(`/proc/${shellPid}/fd/0`)
    } catch {
      /* not forked yet */
    }
  }
  if (!slave.startsWith('/dev/pts/')) {
    child.kill('SIGKILL')
    throw new Error('Could not start a terminal for the shell.')
  }
  const shellSid = procStat(shellPid)?.sid ?? shellPid
  let resizeTimer = null
  child.stderr.on('data', () => {})
  // Input that arrives after script(1) is gone fails with EPIPE; 'exit' ends the shell.
  child.stdin.on('error', () => {})
  return {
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

const windowsPty = ({ cols, rows, marker }) =>
  win.winPty({ dir: stateDir(), argv: [win.sys32('WindowsPowerShell\\v1.0\\powershell.exe'), '-NoLogo'], cwd: os.homedir(), env: win.cleanWinEnv(process.env, marker), cols, rows })
const windowsRun = ({ command, marker }) => win.winExec({ dir: stateDir(), command, cwd: os.homedir(), env: win.cleanWinEnv(process.env, marker) })

// ---------- persistence points ----------

/** Label → digest of the places a program makes itself start again. Spawns and reads
 *  synchronously, so the agent runs it in a child (snapshot below). */
async function persistenceSnapshot() {
  const home = os.homedir()
  const snap = new Map()
  const file = (p, label = p) => {
    try {
      const st = statSync(p)
      if (st.isDirectory()) {
        for (const n of readdirSync(p).sort()) file(path.join(p, n), path.join(label, n))
      } else snap.set(label, sha(readFileSync(p)))
    } catch {
      snap.set(label, 'absent')
    }
  }
  if (WIN) await win.windowsPersistence(snap, file, sha)
  else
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
      '.config/autostart',
      '.config/systemd/user',
    ])
      file(path.join(home, f), `~/${f}`)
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
  cmd('systemd user unit files', 'systemctl', ['--user', 'list-unit-files', '--no-legend', '--no-pager'])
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
    execFile(process.execPath, [...SELF_ARGV, SNAPSHOT], { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, out) => {
      try {
        resolve(err ? null : new Map(Object.entries(JSON.parse(out))))
      } catch {
        resolve(null)
      }
    })
  })
}

const persistenceDiff = (before, after) => [...new Set([...before.keys(), ...after.keys()])].filter((k) => before.get(k) !== after.get(k))

// ---------- WebRTC ----------

/** werift's RTCPeerConnection with this program's transport rules: host candidates stay off the
 *  wire unless --lan, and on the agent inbound bytes are counted per connection before Trystero
 *  buffers anything (its reassembly has no cap). */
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
      super({ ...config, iceUseIpv4: true, iceUseIpv6: lan })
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

function joinShellRoom(joinRoom, PC, d) {
  const room = joinRoom(
    { appId: `${APP_ID}/${d.roomId}`, password: d.password, relayConfig: { urls: core.TERM_RELAYS }, rtcConfig: { iceServers: core.STUN_SERVERS }, rtcPolyfill: PC },
    d.roomId,
  )
  return { room, roomId: d.roomId, psk: d.psk, th: room.makeAction('th'), tf: room.makeAction('tf') }
}

// ---------- control channel ----------

const controlFile = () => statePath('run', 'control.json')

/** The running agent's answer to one request, or null when none answers. */
function control(op, timeoutMs = 5000) {
  const info = readJson(controlFile())
  if (typeof info?.pipe !== 'string' || typeof info?.token !== 'string') return Promise.resolve(null)
  return new Promise((resolve) => {
    let got = ''
    const c = net.connect(info.pipe, () => c.write(`${JSON.stringify({ token: info.token, op })}\n`))
    const done = (v) => {
      c.destroy()
      resolve(v)
    }
    c.setTimeout(timeoutMs, () => done(null))
    c.on('error', () => done(null))
    c.on('end', () => done(null))
    c.on('data', (d) => {
      got += d.toString('utf8')
      const i = got.indexOf('\n')
      if (i < 0) return
      try {
        done(JSON.parse(got.slice(0, i)))
      } catch {
        done(null)
      }
    })
  })
}

const listen = (server, where) =>
  new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(where, () => {
      server.off('error', reject)
      resolve()
    })
  })

/** Serves `handle(op)` to whoever presents the token in control.json; returns the close. The
 *  Windows pipe is named from the agent key, which only this account can read: a second agent of
 *  the account fails to create it, and another account cannot create it first. */
async function serveControl(handle, secret) {
  const token = randomBytes(16).toString('hex')
  const server = net.createServer((c) => {
    let got = ''
    c.setTimeout(5000, () => c.destroy())
    c.on('error', () => {})
    const onData = (d) => {
      got += d.toString('utf8')
      if (got.length > 4096) return c.destroy()
      const i = got.indexOf('\n')
      if (i < 0) return
      c.off('data', onData)
      let req = null
      try {
        req = JSON.parse(got.slice(0, i))
      } catch {
        /* dropped below */
      }
      const t = Buffer.from(String(req?.token ?? ''))
      if (t.length !== token.length || !timingSafeEqual(t, Buffer.from(token))) return c.destroy()
      c.setTimeout(0)
      Promise.resolve()
        .then(() => handle(String(req.op)))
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
 *  input, a command, the password or the link. */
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
const autostartCommand = () => `${[process.execPath, ...SELF_ARGV].map((a) => `"${a}"`).join(' ')} start --hidden`

/** The answer to `prompt` on this terminal: 'yes' for y or yes, else 'no', end of input too. */
async function askTerminal(prompt) {
  process.stderr.write(prompt)
  const rl = createInterface({ input: process.stdin, terminal: false })
  const line = await new Promise((resolve) => {
    rl.once('line', resolve)
    rl.once('close', () => resolve(''))
  })
  rl.close()
  return isYes(line) ? 'yes' : 'no'
}

/**
 * Resolves to null when this run may go on, else to its exit code. On an account that can
 * become root or administrator without a password, with allowRoot not set, it asks once where
 * someone can answer (rootAction): Yes calls `saveYes`, so later starts and Start with Windows
 * go on without asking, and No resolves to DECLINED with nothing printed. A Windows session
 * with no desktop to show the dialog on, and every case where nobody can answer, refuse with
 * the reason and --allow-root.
 */
async function rootGate(o, allowRoot, saveYes) {
  if (allowRoot) return null
  const why = rootRefusal()
  const tty = !!(process.stdin.isTTY && process.stderr.isTTY)
  const action = rootAction({ why, allowRoot, cmd: o.cmd, win: WIN, tray: o.tray, tty, noAsk: !!process.env[NO_ASK] })
  if (action === 'run') return null
  if (action === 'ask') {
    const answer = WIN ? await win.ask(rootQuestion(why)) : await askTerminal(rootQuestion(why, true))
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
  let saved = await loadConfig()
  const cfg = { ...saved, room: o.room || saved.room, name: o.name || saved.name, lan: o.lan || saved.lan, allowRoot: o.allowRoot || saved.allowRoot }
  const useTray = WIN && o.tray
  const refused = await rootGate(o, cfg.allowRoot, () => {
    saved = { ...saved, allowRoot: true }
    saveConfig(saved)
    cfg.allowRoot = true
  })
  if (refused !== null) return refused
  if (await control('status')) return fail('urletc is already running for this account.', 1)

  const keys = await agentKeys(cfg.key)
  const audit = auditLog()
  const OS = WIN ? 'windows' : 'linux'
  const [{ joinRoom }, { RTCPeerConnection }] = await Promise.all([import('trystero/nostr'), import('werift')])
  const PC = peerConnection(RTCPeerConnection, cfg.lan, true)
  /** @type {Map<string, any>} connections by Trystero peer id */
  const peers = new Map()
  /** @type {Map<string, any>} shells by device key */
  const shells = new Map()
  /** @type {Set<any>} commands running */
  const runs = new Set()
  const work = new Set() // kills and persistence reports in flight
  let current = null // the joined room
  let roomQ = Promise.resolve()
  let ending = false
  let tray = null
  let autostart = WIN && win.autostartOn()
  let stopControl = () => {}
  let checkTimer = null

  const track = (pr) => {
    const t = Promise.resolve(pr)
      .catch((e) => process.stderr.write(`${e?.stack ?? e}\n`))
      .finally(() => work.delete(t))
    work.add(t)
    return t
  }
  const link = () => core.shellLink(ORIGIN, cfg.room, cfg.name, cfg.password, keys.id)
  const devices = () => [
    ...[...peers.values()].filter((p) => p.mode).map((p) => ({ code: p.code, kind: p.mode, since: p.since, connected: true })),
    ...[...shells.values()].filter((s) => !s.peer).map((s) => ({ code: s.code, kind: 'shell', since: s.since, connected: false })),
  ]
  const info = () => ({ pid: process.pid, room: cfg.room, name: cfg.name, password: core.showPassword(cfg.password), link: link(), agent: keys.id, os: OS, devices: devices() })
  const showState = () =>
    tray?.send([
      'state',
      cfg.room,
      cfg.name,
      core.showPassword(cfg.password),
      link(),
      keys.id,
      autostart ? '1' : '0',
      devices()
        .filter((d) => d.connected)
        .map((d) => `${d.code} since ${hhmm(d.since)}`)
        .join('\x1f'),
    ])

  // ----- persistence: one baseline from the first shell or command until the last one ends -----
  let watch = null
  function watchStart(code) {
    watch ??= { n: 0, devices: new Set(), base: snapshot() }
    watch.n++
    watch.devices.add(code)
    return watch
  }
  function watchEnd(w) {
    if (--w.n > 0) return
    if (watch === w) watch = null
    track(report(w))
  }
  async function report(w) {
    const before = await w.base
    const after = await snapshot()
    if (!before || !after) return audit('changed', { error: 'the persistence points could not be read' })
    // The Start with Windows value is left out only when the tray changed it in this interval and
    // it still holds what that change left; a device that writes it, even with the agent's own
    // command, is reported.
    const own = after.get(win.OWN_RUN_LABEL)
    const items = persistenceDiff(before, after).filter((k) => !(k === win.OWN_RUN_LABEL && w.ownEntry !== undefined && own === w.ownEntry))
    if (WIN && tray && own && own !== 'unavailable') {
      autostart = own !== 'absent'
      showState()
    }
    if (!items.length) return
    const codes = [...w.devices]
    audit('changed', { items, devices: codes })
    const text = `Changed while ${codes.join(', ')} ${codes.length > 1 ? 'were' : 'was'} connected: ${items.join(', ')}`
    process.stdout.write(`${text}\n`)
    tray?.send(['notify', 'urletc: check these changes', text])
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

  function drop(p, why, bye = '') {
    if (p.gone) return
    if (bye) send(p, core.F.BYE, core.encodeJson({ reason: bye }), true)
    p.gone = true
    clearTimeout(p.timer)
    if (peers.get(p.peerId) === p) peers.delete(p.peerId)
    const pc = p.room.room.getPeers()[p.peerId]
    // What is queued for the device leaves first.
    void p.q.then(() => setTimeout(() => pc?.close(), p.channel ? 500 : 0))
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
    showState()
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

  async function openShell(p, size) {
    if (!size) return drop(p, 'bad request')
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
    showState()
    await s.watch.base
    if (s.ended) return
    s.spawning = (WIN ? windowsPty : linuxPty)({ cols: size.cols, rows: size.rows, marker: s.marker }).catch((e) => {
      endShell(s, 'could not start', `The shell could not start: ${e?.message ?? e}`)
      return null
    })
    const pty = await s.spawning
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
    if (s.peer) {
      flush(s)
      drop(s.peer, why, bye)
    }
    audit('end', { device: s.code, why })
    showState()
    s.killed = track(
      Promise.resolve(s.spawning)
        .then((pty) => pty?.kill())
        .finally(() => watchEnd(s.watch)),
    )
    return s.killed
  }

  // ----- commands -----
  async function startRun(p, payload) {
    let command = null
    try {
      command = core.decodeJson(payload)?.cmd
    } catch {
      /* refused below */
    }
    if (typeof command !== 'string' || !command.trim()) return drop(p, 'bad request')
    if (!roomFor(p)) return
    p.mode = 'run'
    p.since = Date.now()
    const run = { p, paused: false, done: false, child: null, spawning: null, watch: watchStart(p.code) }
    run.drained = () => {
      if (run.paused && p.backlog < RUN_PAUSE / 4) {
        run.paused = false
        run.child?.resume?.()
      }
    }
    p.run = run
    runs.add(run)
    audit('run', { device: p.code })
    showState()
    await run.watch.base
    if (run.done) return
    run.spawning = (WIN ? windowsRun : linuxRun)({ command, marker: randomBytes(12).toString('hex') }).catch((e) => {
      sendBytes(p, core.F.ERR, Buffer.from(`The command could not start: ${e?.message ?? e}\n`))
      send(p, core.F.EXIT, core.encodeJson({ code: 127 }))
      endRun(run, 'could not start')
      return null
    })
    const child = await run.spawning
    if (!child || run.done) return
    run.child = child
    child.onData((stream, b) => {
      sendBytes(p, stream === 'err' ? core.F.ERR : core.F.OUT, b)
      if (p.backlog > RUN_PAUSE && child.pause && !run.paused) {
        run.paused = true
        child.pause()
      }
    })
    child.onExit((code) => {
      if (run.done) return
      send(p, core.F.EXIT, core.encodeJson({ code }))
      audit('exit', { device: p.code, code })
      endRun(run, 'finished')
    })
  }

  /** Ends a command: whatever it left running is killed, and its device is let go once the
   *  frames queued for it are out. Resolves once the kill is done. */
  function endRun(run, why) {
    if (run.done) return run.killed
    run.done = true
    runs.delete(run)
    if (why !== 'finished') audit('end', { device: run.p.code, why })
    if (!run.p.gone) void run.p.q.then(() => drop(run.p, why))
    showState()
    run.killed = track(
      Promise.resolve(run.spawning)
        .then((child) => child?.kill())
        .finally(() => watchEnd(run.watch)),
    )
    return run.killed
  }

  /** Every shell and command ends; resolves once all they started is dead. */
  function endAll(bye) {
    const killed = [...shells.values()].map((s) => endShell(s, 'ended', bye))
    for (const run of [...runs]) {
      drop(run.p, 'ended', bye)
      killed.push(endRun(run, 'ended'))
    }
    for (const p of [...peers.values()]) drop(p, 'ended', bye)
    return Promise.all(killed)
  }

  // ----- room -----
  async function hello(r, peerId) {
    if (ending || current !== r || peers.has(peerId)) return
    const p = { peerId, room: r, q: Promise.resolve(), backlog: 0, gone: false, frames: 0, mode: null }
    peers.set(peerId, p)
    p.timer = setTimeout(() => drop(p, 'no handshake'), HANDSHAKE_MS)
    const fps = core.dtlsFingerprints(r.room.getPeers()[peerId])
    if (!fps) return drop(p, 'no certificates')
    p.fps = fps
    p.eph = await core.newEphemeral()
    p.ephRaw = await core.rawPublic(p.eph)
    p.hello = core.helloTranscript(core.TERM_KIND, r.roomId, p.ephRaw, fps[0], fps[1])
    const sig = await core.signWith(keys.privateKey, p.hello)
    if (p.gone) return
    await r.th
      .send({ t: 'hello', v: core.TERM_VERSION, kind: core.TERM_KIND, ak: core.toB64u(keys.pub), eph: core.toB64u(p.ephRaw), sig: core.toB64u(sig) }, { target: peerId })
      .catch(() => drop(p, 'send failed'))
  }

  async function onJoin(r, data, peerId) {
    const p = peers.get(peerId)
    if (!p || p.room !== r || p.joinTaken || !p.hello) return
    p.joinTaken = true
    const eph = b64(data?.eph, 32)
    const dev = b64(data?.dev, 32)
    const sig = b64(data?.sig, 64)
    if (data?.t !== 'join' || data?.v !== core.TERM_VERSION || !eph || !dev || !sig) return drop(p, 'bad handshake')
    const join = core.joinTranscript(core.TERM_KIND, r.roomId, eph, p.ephRaw, p.fps[1], p.fps[0])
    if (!(await core.verifyWith(dev, sig, join))) return drop(p, 'bad signature')
    const channel = await core.openTermChannel({ ephPair: p.eph, theirEph: eph, psk: r.psk, hello: p.hello, join, agent: true })
    p.dev = core.toHex(dev)
    p.code = await core.deviceCode(dev)
    if (p.gone) return
    p.channel = channel
    // Its first frame says shell or command; one that never comes is dropped like a handshake.
    clearTimeout(p.timer)
    p.timer = setTimeout(() => drop(p, 'no request'), HANDSHAKE_MS)
    send(p, core.F.STATE, core.encodeJson({ name: cfg.name, device: p.code, os: OS, agent: keys.id }))
  }

  async function onFrame(r, data, peerId) {
    const p = peers.get(peerId)
    if (!p?.channel || p.gone || p.room !== r) return
    // Before decrypting: only a shell's device has more to send than its request and a goodbye,
    // and a shell's is capped well above typing speed.
    p.frames++
    const now = Date.now()
    if (!p.rateStart || now - p.rateStart > 1000) {
      p.rateStart = now
      p.rateFrames = 0
    }
    if ((p.mode !== 'shell' && p.frames > 8) || ++p.rateFrames > 400) return drop(p, 'flooding')
    // Only bytes: new Uint8Array() of an array-like object walks it element by element.
    if (!(data instanceof Uint8Array || data instanceof ArrayBuffer)) return drop(p, 'bad frame')
    let f
    try {
      f = await p.channel.open(data instanceof Uint8Array ? data : new Uint8Array(data))
    } catch {
      return drop(p, 'bad frame')
    }
    if (p.gone) return
    if (f.type === core.F.BYE) {
      const s = shells.get(p.dev)
      if (s) endShell(s, 'left')
      return drop(p, 'left')
    }
    if (!p.mode) {
      clearTimeout(p.timer)
      if (f.type === core.F.RESIZE) return openShell(p, core.decodeSize(f.payload))
      if (f.type === core.F.EXEC) return startRun(p, f.payload)
      return drop(p, 'bad request')
    }
    const s = p.mode === 'shell' && p.shell
    if (!s) return
    if (f.type === core.F.IN) {
      if (f.payload.length > core.MAX_IN || s.ended) return
      if (s.pty) s.pty.write(f.payload)
      else if (s.earlyBytes + f.payload.length <= EARLY_INPUT) {
        s.early.push(f.payload)
        s.earlyBytes += f.payload.length
      }
    } else if (f.type === core.F.RESIZE) {
      const size = core.decodeSize(f.payload)
      if (size) {
        s.size = size
        s.pty?.resize(size.cols, size.rows)
      }
    }
  }

  async function join() {
    const d = await core.deriveShellRoom(cfg.room, cfg.name, cfg.password)
    if (ending || current) return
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
    r.room.onPeerJoin = (peerId) => guard(hello(r, peerId), peerId, 'bad handshake')
    r.room.onPeerLeave = (peerId) => {
      const p = peers.get(peerId)
      if (p?.room === r) drop(p, 'disconnected')
    }
    r.th.onMessage = (data, ctx) => guard(onJoin(r, data, ctx.peerId), ctx.peerId, 'bad handshake')
    r.tf.onMessage = (data, ctx) => guard(onFrame(r, data, ctx.peerId), ctx.peerId, 'bad request')
  }
  /** Leaves a room; shells of devices still in it wait for them to come back. */
  async function leaveRoom(r) {
    for (const p of [...peers.values()]) if (p.room.room === r.room) drop(p, 'room left')
    if (Object.keys(r.room.getPeers()).length) await sleep(600)
    await r.room.leave().catch(() => {})
  }
  /** Leaves a room and joins the one for the current values, one switch at a time. `current`
   *  is empty from here on, so no device connects to the old room meanwhile. */
  function rejoin(old = current) {
    current = null
    roomQ = roomQ
      .then(async () => {
        if (old) await leaveRoom(old)
        if (!ending && !current) await join()
      })
      .catch((e) => process.stderr.write(`${e?.stack ?? e}\n`))
    return roomQ
  }

  // Password changes and the timer's rejoins, one at a time: a second change must not write
  // its password while the first one's kills run, and a rejoin in that window would join the
  // old values' room again.
  let valuesQ = Promise.resolve()
  const inTurn = (fn) => {
    const next = valuesQ.then(fn)
    valuesQ = next.catch(() => {})
    return next
  }
  const newPassword = () => inTurn(changePassword)
  async function changePassword() {
    audit('new-password')
    const old = current
    current = null
    const next = core.newPassword()
    try {
      // A process the shells started runs as this account and can read agent.json or ask the
      // control channel, so the new password exists there only once they are all dead.
      await endAll("This computer's password was changed.")
      const onDisk = readJson(statePath('agent.json'))
      const fresh = { ...(onDisk?.v === 1 && onDisk.machine === saved.machine ? onDisk : saved), password: next }
      saveConfig(fresh)
      saved = fresh
      cfg.password = next
    } finally {
      // Back in a room either way: the new values', or the old ones' when they could not be saved.
      await rejoin(old)
      showState()
    }
    return info()
  }

  async function shutdown(why, code = 0) {
    if (ending) return
    ending = true
    audit('stop', { why })
    clearInterval(checkTimer)
    endAll('urletc stopped on that computer.')
    await sleep(600)
    await current?.room.leave().catch(() => {})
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
  const trayUp = new Promise((resolve) => (trayReady = resolve))
  try {
    stopControl = await serveControl(async (op) => {
      if (op === 'status') return info()
      if (op === 'show') {
        await trayUp
        if (tray) {
          autostart = win.autostartOn()
          showState()
        }
        tray?.send(['show'])
        return { ok: true }
      }
      if (op === 'new-password') return newPassword()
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
  if (useTray) {
    try {
      tray = await win.startTray({
        dir: stateDir(),
        icon: trayIcon(),
        onLine: (f) => {
          if (f[0] === 'newpass') newPassword().catch((e) => tray?.send(['notify', 'urletc', `No new password: ${e?.message ?? e}`]))
          else if (f[0] === 'quit') void shutdown('quit from the tray')
          else if (f[0] === 'autostart') {
            try {
              win.setAutostart(f[1] === '1', autostartCommand())
              autostart = f[1] === '1'
            } catch (e) {
              tray?.send(['notify', 'urletc', `Start with Windows could not be changed: ${e?.message ?? e}`])
              autostart = win.autostartOn()
            }
            // What this change left in the Run value, so the persistence report can tell it from
            // a device's write.
            const w = watch
            if (w) void win.ownRunEntry(sha).then((e) => (w.ownEntry = e))
            showState()
          }
        },
      })
    } catch (e) {
      stopControl()
      audit.close()
      return fail(String(e?.message ?? e), 1)
    } finally {
      trayReady()
    }
    void tray.exited.then(() => shutdown('the tray closed'))
  } else trayReady()
  audit('start', { pid: process.pid, agent: keys.id, name: cfg.name, lan: cfg.lan, allowRoot: cfg.allowRoot })
  process.stdout.write(`urletc is running as ${cfg.name} (agent ${keys.id}, pid ${process.pid}). \`${RUN} status\` shows how to reach it, \`${RUN} stop\` stops it.\n`)
  await join()
  showState()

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
  const live = () => [...peers.values()].some((p) => p.channel && !p.gone && p.room.room.getPeers()[p.peerId]?.connectionState === 'connected')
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
    if (why && !ending) {
      audit('rejoin', { why })
      void inTurn(() => rejoin())
    }
  }, CHECK_MS)
  return undefined
}

// ---------- start, status, new-password, stop ----------

function printInfo(i) {
  const list = (connected) =>
    i.devices
      .filter((d) => d.connected === connected)
      .map((d) => `${d.code} (${d.kind === 'run' ? 'a command' : 'a shell'} since ${hhmm(d.since)})`)
      .join(', ')
  const now = list(true)
  const waiting = list(false)
  process.stdout.write(
    [
      `Room      ${i.room}`,
      `Name      ${i.name}`,
      `Password  ${i.password}`,
      `Link      ${i.link}`,
      `Agent id  ${i.agent}`,
      now ? `Connected ${now}` : 'Nobody is connected.',
      ...(waiting ? [`Waiting   ${waiting}: kept 2 minutes for the device to come back`] : []),
      '',
      `Anyone with these can run commands here as ${os.userInfo().username}. \`${RUN} new-password\` cuts everyone off.`,
      '',
    ].join('\n'),
  )
}

async function holdWindow() {
  if (!WIN || !process.stdin.isTTY) return
  process.stderr.write('\nPress Enter to close this window.\n')
  process.stdin.resume()
  await new Promise((resolve) => process.stdin.once('data', resolve))
}

async function start(o) {
  const problem = platformProblem()
  if (problem) {
    process.stderr.write(`${problem}\n`)
    await holdWindow()
    return 1
  }
  let cfg = await loadConfig()
  const changed = !!(o.room || o.name || o.lan || o.allowRoot)
  if (changed) {
    cfg = { ...cfg, room: o.room || cfg.room, name: o.name || cfg.name, lan: o.lan || cfg.lan, allowRoot: o.allowRoot || cfg.allowRoot }
    saveConfig(cfg)
  }
  const running = await control('status')
  if (running) {
    if (changed) process.stderr.write(`Saved. The running agent keeps its values until it starts again: \`${RUN} stop\`, then \`${RUN} start\`.\n`)
    if (WIN) await control('show', TRAY_WAIT_MS)
    else printInfo(running)
    return 0
  }
  // Asked here, before the agent is spawned, so the wait below cannot run out during it.
  const refused = await rootGate(o, cfg.allowRoot, () => saveConfig({ ...cfg, allowRoot: true }))
  if (refused === DECLINED) return refused
  if (refused !== null) {
    await holdWindow()
    return refused
  }
  const log = statePath('agent.log')
  const fd = openSync(log, 'w', 0o600)
  chmodSync(log, 0o600)
  const child = spawn(process.execPath, [...SELF_ARGV, 'agent'], { detached: true, windowsHide: true, stdio: ['ignore', fd, fd], env: { ...process.env, [NO_ASK]: '1' } })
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
  if (!info) {
    if (!exited) child.kill()
    let tail = ''
    try {
      tail = readFileSync(log, 'utf8').trimEnd().split('\n').slice(-20).join('\n')
    } catch {
      /* nothing written */
    }
    process.stderr.write(`urletc did not start${exited ? '' : ` within ${START_WAIT_MS / 1000} s`}.\n${tail}\n`)
    await holdWindow()
    return 1
  }
  if (WIN && !o.hidden) await control('show', TRAY_WAIT_MS)
  else if (!WIN) printInfo(info)
  return 0
}

async function status() {
  const i = await control('status')
  if (!i) {
    process.stderr.write('urletc is not running.\n')
    return 3
  }
  printInfo(i)
  return 0
}

async function newPasswordCommand() {
  const i = await control('new-password', 60_000)
  if (i?.link) {
    printInfo(i)
    return 0
  }
  const cfg = await loadConfig()
  cfg.password = core.newPassword()
  saveConfig(cfg)
  process.stdout.write(`urletc is not running. Its new password, from the next start: ${core.showPassword(cfg.password)}\n`)
  return 0
}

async function stop() {
  const i = await control('status')
  if (!i) {
    process.stdout.write('urletc is not running.\n')
    return 0
  }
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
  if (alive()) return fail(`urletc (pid ${i.pid}) is still stopping.`, 1)
  process.stdout.write('Stopped.\n')
  return 0
}

// ---------- connect and run ----------

const knownFile = () => statePath('known.json')

/**
 * A device's way to the agent that `v` ({room, name, password, agent}) reaches. The agent
 * speaks first; every hello whose key the link names (or that matches the key pinned for these
 * values, or any key when none is) is answered, the first STATE that opens decides, and every
 * other peer is closed. Set onState, onFrame, onDrop and onRefuse, then wait. After a drop the
 * same key is answered again, so a shell comes back to the same device key.
 */
export async function reachAgent(v, { lan = false, key = null } = {}) {
  const [{ joinRoom }, { RTCPeerConnection }] = await Promise.all([import('trystero/nostr'), import('werift')])
  const derived = await core.deriveShellRoom(v.room, v.name, v.password)
  const dev = key ?? (await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']))
  const devPub = new Uint8Array(await crypto.subtle.exportKey('raw', dev.publicKey))
  const pin = await core.pinKey(derived)
  const pinned = v.agent ? '' : (readJson(knownFile())?.[pin] ?? '')
  const { room, th, tf } = joinShellRoom(joinRoom, peerConnection(RTCPeerConnection, lan, false), derived)
  const peers = new Map() // peer id → {channel, ak, opened}
  const s = {
    peer: '', // the agent's peer id while connected
    agentKey: '', // its key, once one STATE opened
    otherKey: false, // a hello came with a key these values do not admit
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
    if (data?.t !== 'hello' || data?.v !== core.TERM_VERSION || data?.kind !== core.TERM_KIND || !ak || !eph || !sig) return
    const akText = core.toB64u(ak)
    const want = s.agentKey || pinned
    if ((v.agent && (await core.agentId(ak)) !== v.agent) || (want && akText !== want)) {
      s.otherKey = true
      return
    }
    const fps = core.dtlsFingerprints(room.getPeers()[id])
    if (!fps) return
    const hello = core.helloTranscript(core.TERM_KIND, derived.roomId, eph, fps[1], fps[0])
    if (!(await core.verifyWith(ak, sig, hello))) return
    const mine = await core.newEphemeral()
    const mineRaw = await core.rawPublic(mine)
    const join = core.joinTranscript(core.TERM_KIND, derived.roomId, mineRaw, eph, fps[0], fps[1])
    const joinSig = await core.signWith(dev.privateKey, join)
    const channel = await core.openTermChannel({ ephPair: mine, theirEph: eph, psk: derived.psk, hello, join, agent: false })
    if (s.peer || peers.has(id)) return
    peers.set(id, { channel, ak: akText, opened: false })
    await th.send({ t: 'join', v: core.TERM_VERSION, eph: core.toB64u(mineRaw), dev: core.toB64u(devPub), sig: core.toB64u(joinSig) }, { target: id }).catch(() => {})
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
      return close(id)
    }
    if (pr.opened) return s.onFrame(f)
    pr.opened = true
    if (f.type !== core.F.STATE) return close(id)
    if (s.agentKey && pr.ak !== s.agentKey) return s.onRefuse('Two computers answer to these values, so neither is trusted. Ask for a new password on the right one.')
    if (s.peer) return close(id)
    s.peer = id
    s.agentKey = pr.ak
    if (!v.agent && !pinned) {
      const known = readJson(knownFile()) ?? {}
      known[pin] = pr.ak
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

async function clientValues(o) {
  let raw = o.link
  if (raw === '-') {
    if (process.stdin.isTTY) process.stderr.write('Link: ')
    raw = await readLine(process.stdin)
  }
  raw ||= process.env.URLETC_TERM_LINK || ''
  if (raw) return core.parseShellLink(raw.trim()) ?? { error: 'That is not a urletc terminal link (…/#/shell/<room>/<name>/<password>).' }
  const room = core.normRoom(process.env.URLETC_TERM_ROOM)
  const name = core.normName(process.env.URLETC_TERM_NAME)
  const password = core.normPassword(process.env.URLETC_TERM_PASSWORD)
  if (room && name && password) return { room, name, password, agent: '' }
  return { error: 'Give a link, or "-" to read one from standard input, or set URLETC_TERM_LINK (or URLETC_TERM_ROOM, URLETC_TERM_NAME and URLETC_TERM_PASSWORD).' }
}

const exitCode = (c) => (!Number.isInteger(c) ? 1 : c === 0 ? 0 : c & 0xff || 1)
const flushed = (stream) => new Promise((resolve) => (stream.writable ? stream.write('', () => resolve()) : resolve()))

/** connect and run: resolves never; ends the process with the code. */
async function client(o) {
  if (Number(process.versions.node.split('.')[0]) < 22) return fail(`urletc needs Node 22 or newer; this is ${process.version}.`, 255)
  const v = await clientValues(o)
  if (v.error) return fail(v.error, 255)
  const s = await reachAgent(v, { lan: o.lan })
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
    if (raw) process.stdin.setRawMode(false)
    raw = false
    if (text) say(text)
    await s.leave()
    await Promise.all([flushed(process.stdout), flushed(process.stderr)])
    process.exit(code)
  }
  const unreachable = () =>
    s.otherKey
      ? v.agent
        ? 'A computer answered, but not the one this link names.'
        : `This is not the computer these values reached before: its key changed. If it was set up again, remove its entry from ${knownFile()}.`
      : `No agent answered within ${o.timeout / 1000} s. urletc has to be running on that computer, and the room, name and password have to match.`
  // BYE carries {reason}: "busy" when every shell there is taken, else a sentence.
  const bye = (payload) => {
    let reason = ''
    try {
      reason = String(core.decodeJson(payload)?.reason ?? '').slice(0, 300)
    } catch {
      /* none */
    }
    if (reason === 'busy') return void finish(255, `${v.name} already has ${MAX_SHELLS} devices connected.`)
    void finish(o.cmd === 'run' ? 255 : 0, reason || 'The other side ended the session.')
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
    let asked = false
    s.onState = () => {
      if (asked) return void finish(255, 'The connection was lost before the command finished.')
      asked = true
      clearTimeout(timer)
      s.send(core.F.EXEC, core.encodeJson({ cmd: o.command.join(' ') }))
    }
    s.onFrame = (f) => {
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
    process.on('SIGINT', () => void s.bye('interrupted').then(() => finish(130)))
    return new Promise(() => {})
  }

  say(`Looking for ${v.name}…`)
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
      say(`Connected to ${st.name ?? v.name}. This device shows there as ${st.device ?? '?'}. Ctrl+] then q leaves.`)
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

// ---------- main ----------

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
  if (o.error) return fail(`${o.error}\n${USAGE}`)
  if (o.cmd === 'start') return start(o)
  if (o.cmd === 'agent') return agent(o)
  if (o.cmd === 'status') return status()
  if (o.cmd === 'new-password') return newPasswordCommand()
  if (o.cmd === 'stop') return stop()
  return client(o)
}

// Inside urletc.exe this file is the entry point, whatever path form started the exe.
if (SEA || import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then(
    async (code) => {
      if (code === undefined) return
      await Promise.all([flushed(process.stdout), flushed(process.stderr)])
      process.exit(code)
    },
    (e) => {
      process.stderr.write(`urletc: ${e?.message ?? e}\n`)
      process.exit(1)
    },
  )
}
