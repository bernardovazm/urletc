#!/usr/bin/env node
// Terminal and screen share (ARCHITECTURE section 5.8): runs a shell on this computer, or reads
// its screen, and shows it in a browser through a link, end-to-end encrypted over WebRTC, with
// no server in between. Linux and Windows, Node 22+. The app serves it as one file at
// /urletc-term.mjs (scripts/term-bundle.mjs inlines its dependencies); from a checkout it runs
// after `npm ci`.
//
//   node scripts/urletc-term.mjs share [--control] [options] [-- command args…]
//   node scripts/urletc-term.mjs screen [--control] [options]
//   node scripts/urletc-term.mjs stop
//   node scripts/urletc-term.mjs [options]      on a console: a menu of the four shares
//
// On Windows the same file also ships inside urletc-term.exe (scripts/term-exe.mjs), which a
// double-click opens on that menu, so a computer to share needs neither Node nor a terminal.
//
// share prints a watch link; anyone holding it sees this terminal, live and read-only.
// --control also prints a control link that lets one device type. screen does the same for
// the whole desktop, and its control link moves the mouse and types. The host keeps working
// in this window the whole time; closing it ends the session.
//
// Defaults, and why (each from a measured failure in the design review):
//   - Watching only. Typing needs --control, and then each device asks first: the host
//     answers on this console (Ctrl+] y / n), unless --no-approve.
//   - The control link works once: the first device that is let in is pinned by its key, a
//     reload of that tab reconnects, and the same link opened anywhere else is refused.
//   - A watch link admits the first --viewers devices (default 3) and no others.
//   - The session ends after --ttl (default 1 h, at most 24 h, on the wall clock, so a night
//     in suspend counts) or --idle (default 15 min) with nobody connected.
//   - No local network addresses reach the other side (host ICE candidates are dropped and
//     IPv6 is off) unless --lan, which is also what two devices on one network may need.
//   - --control refuses an account that can become root without a password (uid 0,
//     passwordless sudo right now, or the docker, lxd, incus, libvirt or disk group; on
//     Windows, an elevated window or an administrator that UAC elevates without asking)
//     unless --allow-root.
//   - The shell gets an allow-listed environment: no ssh-agent, display, D-Bus or tokens.
//   - Ending kills everything the shell started, including setsid and nohup jobs (on Windows,
//     everything in the shell's job object), and with --control lists the usual persistence
//     points (shell rc files, authorized_keys, crontab, user units, this program's own files;
//     on Windows the Run keys, the Startup folder, scheduled tasks and PowerShell profiles)
//     that changed during the session. A screen session cannot end what a controller started
//     from the desktop; the list is what it reports.
//
// Write access is everything this account can do, and a controller can hide its tracks from
// this process; the checks above catch the common cases, not a determined one.

import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as core from '../src/p2p/term-core.mjs'
import { HeldInput, TileScreen, x11Source } from './term-screen.mjs'
import { cleanWinEnv, sys32, windowsPersistence, windowsRootEquivalenceHere, winPty, winScreen } from './term-win.mjs'

const ORIGIN = process.env.URLETC_ORIGIN || 'https://urletc.vercel.app'
// A test build's namespace (VITE_RENDEZVOUS_NS in src/p2p/session.ts).
const APP_ID = process.env.URLETC_NS ? `urletc-${process.env.URLETC_NS}` : 'urletc'
// The commit the single-file build was made from; empty when running from a checkout.
const BUILD = typeof __URLETC_BUILD__ === 'string' ? __URLETC_BUILD__ : ''
const WIN = process.platform === 'win32'
/** How a person runs this program again, for the usage line and the hints: the exe by the name
 *  it was saved under (a second download is "urletc-term (1).exe"), else node and the file. */
export function runCommand({ sea, win, execPath, build }) {
  if (!sea) return build ? 'node urletc-term.mjs' : 'node scripts/urletc-term.mjs'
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
const RUN = runCommand({ sea: isSea(), win: WIN, execPath: process.execPath, build: BUILD })
const PREFIX = 0x1d // Ctrl+]
const HOUR = 3_600_000
const MIN = 60_000
const RING = 256 * 1024 // output replayed to a device that joins late
const FLUSH_MS = 8
const FLUSH_BYTES = 8192
const MAX_BACKLOG = 2 * 1024 * 1024 // a device this far behind is dropped
const MAX_INBOUND_RATE = 1024 * 1024 // bytes per second per connection, counted before Trystero
const HANDSHAKE_MS = 15_000
const APPROVE_MS = 60_000
const ROOT_GROUPS = ['docker', 'lxd', 'incus', 'libvirt', 'disk']
const SCREEN_MS = 80 // at most this often a capture, and only while a device can take an update
const SCREEN_BACKLOG = 64 * 1024 * 1024 // one update in flight per device bounds it; this is the floor
const USAGE = `usage: ${RUN} share [--control] [--no-approve] [--viewers N] [--ttl 1h] [--idle 15m]
       ${' '.repeat(RUN.length)}       [--join-window 10m] [--lan] [--allow-root] [--name LABEL] [-- command args…]
       ${RUN} screen [--control] [--no-approve] [--viewers N] [--ttl 1h] [--idle 15m]
       ${' '.repeat(RUN.length)}        [--join-window 10m] [--lan] [--allow-root] [--name LABEL]
       ${RUN} stop
       ${RUN} [options]   on a console, asks which of the four to start${BUILD ? `\nbuilt from https://github.com/bernardovazm/urletc/commit/${BUILD}` : ''}`

/** Milliseconds from "90s", "15m", "2h" or a number of seconds, or NaN. */
export function parseDuration(s) {
  const m = /^(\d+(?:\.\d+)?)(s|m|h)?$/.exec(String(s ?? '').trim())
  if (!m) return NaN
  return Math.round(Number(m[1]) * { s: 1000, m: MIN, h: HOUR }[m[2] ?? 's'])
}

export function parseArgs(argv) {
  const o = { cmd: argv[0], control: false, approve: true, viewers: 3, ttl: HOUR, idle: 15 * MIN, joinWindow: 10 * MIN, lan: false, allowRoot: false, name: '', command: [] }
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]
    const val = () => argv[++i]
    if (a === '--') {
      if (o.cmd === 'screen') return { error: 'a command after -- is for share; screen shows the whole desktop' }
      o.command = argv.slice(i + 1)
      break
    } else if (a === '--control') o.control = true
    else if (a === '--no-approve') o.approve = false
    else if (a === '--lan') o.lan = true
    else if (a === '--allow-root') o.allowRoot = true
    else if (a === '--viewers') o.viewers = Number(val())
    else if (a === '--ttl') o.ttl = parseDuration(val())
    else if (a === '--idle') o.idle = parseDuration(val())
    else if (a === '--join-window') o.joinWindow = parseDuration(val())
    else if (a === '--name') o.name = String(val() ?? '').slice(0, 64)
    else return { error: `unknown option ${a}` }
  }
  if (!Number.isInteger(o.viewers) || o.viewers < 0 || o.viewers > 8) return { error: '--viewers takes 0 to 8' }
  if (!(o.ttl >= MIN && o.ttl <= 24 * HOUR)) return { error: '--ttl takes 1m to 24h' }
  if (!(o.idle >= MIN && o.idle <= o.ttl)) return { error: '--idle takes 1m up to the --ttl' }
  if (!(o.joinWindow >= MIN && o.joinWindow <= o.ttl)) return { error: '--join-window takes 1m up to the --ttl' }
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

/** Why --control may not run on this account, or null. */
export function rootEquivalence({ uid, groups, sudoOk }) {
  if (uid === 0) return 'this account is root'
  if (sudoOk) return 'sudo works without a password right now'
  const g = groups.filter((x) => ROOT_GROUPS.includes(x))
  return g.length ? `the account is in the ${g.join(', ')} group${g.length > 1 ? 's' : ''}` : null
}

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
// That request is for the agent, which writes plain bytes to it; passed on to the host's own
// console it switches that console's input to one escape sequence per key event, after which
// Ctrl+] no longer arrives as a byte and the host cannot approve, pause or end. A program in
// the shared shell could print it too, so it is removed from everything the host's console gets.
export const HOST_DROPPED = ['\x1b[?9001h', '\x1b[?9001l']

/**
 * A streaming filter that drops the OSC sequences numbered in `dropped` from terminal output,
 * across chunk boundaries. systemd's shell integration (/etc/profile.d, systemd 257+) prints
 * OSC 3008 context on every prompt, carrying the machine id, boot id and hostname: invisible
 * on screen, so nothing a host expects to be sharing. An unterminated sequence is let go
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

// On Windows both live under %LOCALAPPDATA%, which only this account can read.
function stateDir() {
  const base = WIN ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local') : process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state')
  const d = path.join(base, 'urletc', 'term')
  mkdirSync(d, { recursive: true, mode: 0o700 })
  return d
}
function runDir() {
  if (WIN) {
    const d = path.join(stateDir(), 'run')
    mkdirSync(d, { recursive: true })
    return d
  }
  const base = process.env.XDG_RUNTIME_DIR && existsSync(process.env.XDG_RUNTIME_DIR) ? process.env.XDG_RUNTIME_DIR : os.tmpdir()
  const d = path.join(base, `urletc-term-${process.getuid()}`)
  mkdirSync(d, { recursive: true, mode: 0o700 })
  return d
}

// ---------- processes ----------

function procStat(pid) {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const f = s.slice(s.lastIndexOf(')') + 2).split(' ')
    return { ppid: Number(f[1]), pgrp: Number(f[2]), sid: Number(f[3]) }
  } catch {
    return null
  }
}

/** Every process this account can see that belongs to the shared session: in the shell's
 *  session, or carrying the session's environment marker (setsid and nohup jobs keep it). */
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

// ---------- persistence points ----------

function persistenceSnapshot(self) {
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
  if (WIN) windowsPersistence(snap, file, sha)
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
  // A controller who edits this program owns the next session too. The single file is all of
  // it; a checkout runs scripts/ plus the shared core and whatever npm installs.
  if (BUILD) file(self, 'this program')
  else {
    const root = path.resolve(path.dirname(self), '..')
    for (const f of ['scripts', 'src/p2p/term-core.mjs', 'package.json', 'package-lock.json']) file(path.join(root, f), `checkout/${f}`)
  }
  if (WIN) return snap
  const cmd = (label, bin, args) => {
    const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 5000 })
    snap.set(label, r.error ? 'unavailable' : sha(String(r.stdout)))
  }
  cmd('crontab', 'crontab', ['-l'])
  cmd('systemd user unit files', 'systemctl', ['--user', 'list-unit-files', '--no-legend', '--no-pager'])
  cmd('systemd user units', 'systemctl', ['--user', 'list-units', '--all', '--no-legend', '--no-pager', '--plain'])
  return snap
}

function persistenceDiff(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])].filter((k) => before.get(k) !== after.get(k))
}

// ---------- WebRTC ----------

/** werift's RTCPeerConnection with the agent's two transport rules: inbound bytes are
 *  counted per connection before Trystero buffers anything (its reassembly has no cap), and
 *  host candidates stay off the wire unless --lan. */
function agentPeerConnection(Base, lan) {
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
    Object.defineProperty(channel, 'onmessage', { configurable: true, get: () => (inner ? wrapped : null), set: (fn) => (inner = fn) })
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
            meter(ev.channel, this)
            fn(ev)
          }
        : fn
    }
    createDataChannel(label, opts) {
      const ch = super.createDataChannel(label, opts)
      meter(ch, this)
      return ch
    }
  }
}

// ---------- PTY ----------

/** A login shell, or `command`, on a pseudo-terminal of its own through util-linux script(1). */
async function linuxPty({ command, cols, rows, marker, cwd }) {
  const shell = process.env.SHELL && existsSync(process.env.SHELL) ? process.env.SHELL : '/bin/sh'
  const inner = command.length ? command.map(shq).join(' ') : `exec ${shq(shell)} -l`
  const child = spawn('script', ['-qfec', `stty rows ${rows} cols ${cols} 2>/dev/null; ${inner}`, '/dev/null'], {
    env: cleanEnv(process.env, shell, marker),
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd,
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
  return {
    write: (b) => child.stdin.write(b),
    onData: (fn) => child.stdout.on('data', fn),
    onExit: (fn) => child.on('exit', fn),
    resize(cols, rows) {
      clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => spawnSync('stty', ['-F', slave, 'rows', String(rows), 'cols', String(cols)], { stdio: 'ignore' }), 100)
    },
    /** Hangs up the session, then kills what is left of it, setsid and nohup jobs included. */
    async kill() {
      try {
        child.stdin.end()
      } catch {
        /* closed */
      }
      const members = () => sessionProcesses(shellSid, marker)
      signalAll(members(), 'SIGHUP')
      signalAll(members(), 'SIGCONT')
      for (let i = 0; i < 20 && members().length; i++) await sleep(100)
      signalAll(members(), 'SIGKILL')
      try {
        child.kill('SIGKILL')
      } catch {
        /* gone */
      }
    },
  }
}

/** Windows PowerShell, or `command`, on a pseudo console through the helper (term-win.mjs). */
function windowsPty({ command, cols, rows, marker, cwd }) {
  const ps = sys32('WindowsPowerShell\\v1.0\\powershell.exe')
  return winPty({ dir: stateDir(), argv: command.length ? command : [ps, '-NoLogo'], cwd, env: cleanWinEnv(process.env, marker), cols, rows })
}

// ---------- share ----------

/** Starts a share. Resolves to an exit code if it could not start, else to undefined while it
 *  runs; teardown() ends the process. From the menu, a terminal opens in the home folder rather
 *  than wherever the exe was double-clicked from, usually Downloads. */
async function share(o, fromMenu = false) {
  const screenMode = o.cmd === 'screen'
  if (process.platform !== 'linux' && !WIN) return fail(`${screenMode ? 'Screen' : 'Terminal'} share runs on Linux and Windows for now.`)
  if (Number(process.versions.node.split('.')[0]) < 22) return fail(`Terminal share needs Node 22 or newer; this is ${process.version}.`)
  if (!WIN && !screenMode) {
    const sv = spawnSync('script', ['--version'], { encoding: 'utf8' })
    if (sv.error || !/util-linux/.test(sv.stdout)) return fail('Terminal share needs util-linux script(1).')
  }
  if (o.control && !o.allowRoot) {
    let why = null
    if (WIN) why = windowsRootEquivalenceHere()
    else {
      const groups = String(spawnSync('id', ['-Gn'], { encoding: 'utf8' }).stdout ?? '')
        .trim()
        .split(/\s+/)
      const sudo = spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore', timeout: 3000 })
      why = rootEquivalence({ uid: process.getuid(), groups, sudoOk: !sudo.error && sudo.status === 0 })
    }
    if (why)
      return fail(
        `Not sharing control: ${why}, so whoever ${screenMode ? 'controls this screen' : 'types here'} could take over this whole computer, not just this account. ` +
          (fromMenu
            ? 'Choose a share without control so the other side only watches, or start this program from a terminal with --allow-root to share control anyway.'
            : 'Add --allow-root to share control anyway, or share without --control so the other side only watches.'),
      )
  }
  if (fromMenu) {
    // On Windows this is the console window's title; on Linux it would rename the process,
    // which `stop` finds by name.
    if (WIN) process.title = `urletc ${screenMode ? 'screen' : 'terminal'} share`
    process.stdout.write('Starting…\r\n')
  }
  let source = null
  if (screenMode) {
    try {
      source = WIN ? await winScreen(stateDir()) : await x11Source()
    } catch (e) {
      return fail(String(e?.message ?? e))
    }
  }

  const [{ joinRoom }, { RTCPeerConnection }] = await Promise.all([import('trystero/nostr'), import('werift')])
  const AgentPC = agentPeerConnection(RTCPeerConnection, o.lan)
  const self = fileURLToPath(import.meta.url)
  const marker = randomBytes(12).toString('hex')
  const label = o.name || `${os.userInfo().username}@${os.hostname()}`

  const agentKey = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])
  const akPub = new Uint8Array(await crypto.subtle.exportKey('raw', agentKey.publicKey))
  const A = await core.agentId(akPub)
  const code = core.sessionCode(A)
  const links = { watch: { K: core.newTermSecret() } }
  if (o.control) links.control = { K: core.newTermSecret() }
  for (const [kind, l] of Object.entries(links)) Object.assign(l, await core.deriveTermRoom(kind, l.K, A), { url: core.termLink(ORIGIN, kind, l.K, A) })

  const start = Date.now()
  const ttlEnd = start + o.ttl
  const controlDeadline = start + o.joinWindow
  const before = o.control ? persistenceSnapshot(self) : null

  // ----- audit -----
  const auditPath = path.join(stateDir(), 'audit.jsonl')
  let journal = null
  if (!WIN)
    try {
      journal = spawn('systemd-cat', ['-t', 'urletc-term'], { stdio: ['pipe', 'ignore', 'ignore'] })
      journal.on('error', () => (journal = null))
    } catch {
      journal = null
    }
  const audit = (ev, extra = {}) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), ev, session: code, ...extra })
    try {
      appendFileSync(auditPath, `${line}\n`, { mode: 0o600 })
      chmodSync(auditPath, 0o600)
    } catch {
      /* the audit file is a record, not a gate */
    }
    try {
      journal?.stdin.write(`${line}\n`)
    } catch {
      /* journald gone */
    }
  }

  // ----- host console -----
  const tty = process.stdin.isTTY && process.stdout.isTTY
  const say = (text) => process.stdout.write(`\r\n\x1b[1;7m urletc \x1b[0m ${text}\r\n`)
  // How a session key is pressed on this console (see host keys below).
  const keyName = (k) => (screenMode ? k.toUpperCase() : `Ctrl+] ${k}`)
  const hostSize = () => ({ cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 })

  // ----- what is shared: a shell on a PTY, or the screen -----
  let size = hostSize()
  let pty = null
  if (!screenMode) {
    try {
      pty = await (WIN ? windowsPty : linuxPty)({ command: o.command, cols: size.cols, rows: size.rows, marker, cwd: fromMenu ? os.homedir() : process.cwd() })
    } catch (e) {
      journal?.stdin.end()
      return fail(String(e?.message ?? e))
    }
  }
  const resizePty = (s) => {
    size = s
    pty?.resize(s.cols, s.rows)
  }
  const tiles = new TileScreen()
  const held = source ? new HeldInput(source) : null
  let screenPointer = { x: 0, y: 0 }
  let locked = false
  let updateSeq = 0

  // ----- peers -----
  /** @type {Map<string, any>} */
  const peers = new Map()
  const pinned = { controller: '', viewers: new Set() }
  let frozen = false
  let sharing = true
  let pendingApproval = null
  let idleSince = start
  const ring = []
  let ringBytes = 0
  let pending = []
  let pendingBytes = 0
  let flushTimer = null
  const rooms = {}

  const ready = () => [...peers.values()].filter((p) => p.role === 'viewer' || p.role === 'controller')
  const state = (p) => ({
    v: core.TERM_VERSION,
    mode: screenMode ? 'screen' : 'term',
    role: p.role,
    label,
    ...(screenMode ? { width: tiles.width, height: tiles.height, locked } : { cols: size.cols, rows: size.rows }),
    ttlEnd,
    viewers: ready().filter((x) => x.role === 'viewer').length,
    controlled: ready().some((x) => x.role === 'controller'),
    frozen,
  })
  const send = (p, type, payload) => {
    if (!p.channel || p.gone) return
    p.backlog += payload?.length ?? 0
    if (p.backlog > (screenMode ? SCREEN_BACKLOG : MAX_BACKLOG))
      return drop(p, 'too far behind', `Disconnected: this connection could not keep up with the ${screenMode ? 'screen' : 'terminal'}.`)
    p.q = p.q
      .then(async () => {
        if (p.gone) return
        const frame = await p.channel.seal(type, payload)
        await p.room.tf.send(frame, { target: p.peerId })
      })
      .catch(() => drop(p, 'send failed'))
      .finally(() => (p.backlog -= payload?.length ?? 0))
  }
  const sendState = (p) => send(p, core.F.STATE, core.encodeJson(state(p)))
  const broadcastState = () => ready().forEach(sendState)
  const sendOutput = (p, bytes) => {
    for (let i = 0; i < bytes.length; i += core.MAX_PAYLOAD) send(p, core.F.OUT, bytes.subarray(i, i + core.MAX_PAYLOAD))
  }
  function drop(p, why, bye) {
    if (p.gone) return
    p.gone = true
    clearTimeout(p.timer)
    if (bye && p.channel)
      void p.channel
        .seal(core.F.BYE, core.encodeJson({ reason: bye }))
        .then((f) => p.room.tf.send(f, { target: p.peerId }))
        .catch(() => {})
    peers.delete(p.peerId)
    setTimeout(() => p.room.room.getPeers()[p.peerId]?.close(), bye ? 500 : 0)
    if (p.role === 'viewer' || p.role === 'controller') {
      audit('leave', { kind: p.kind, device: p.dev.slice(0, 16), why })
      say(`${p.role === 'controller' ? 'Controller' : 'Viewer'} ${p.dev.slice(0, 8)} left (${why}).`)
      if (!ready().length) idleSince = Date.now()
      if (p.role === 'controller') {
        if (held) held.release()
        else resizePty(hostSize())
      }
      broadcastState()
    }
    if (pendingApproval?.p === p) {
      pendingApproval = null
      say('The device asking to type went away.')
    }
  }

  function admit(p, role) {
    p.role = role
    if (role === 'controller') pinned.controller = p.dev
    if (role === 'viewer') pinned.viewers.add(p.dev)
    audit('join', { kind: p.kind, role, device: p.dev.slice(0, 16) })
    say(
      `${role === 'controller' ? 'Controller' : 'Viewer'} ${p.dev.slice(0, 8)} joined.${role === 'controller' ? (screenMode ? ' It can use the mouse and keyboard of this computer.' : ' It can type into this shell.') : ''}`,
    )
    sendState(p)
    if (screenMode) {
      // Its first update carries every tile, after the size.
      p.inflight = 0
      p.dirty = null
      setImmediate(tick)
    } else {
      send(p, core.F.OUT, new TextEncoder().encode('\x1bc'))
      for (const chunk of ring) sendOutput(p, chunk)
      if (role === 'controller') {
        const s = p.size ?? hostSize()
        resizePty(s)
      }
    }
    broadcastState()
  }
  function refuse(p, why, text) {
    audit('refuse', { kind: p.kind, device: p.dev ? p.dev.slice(0, 16) : '', why })
    if (p.dev) say(`Refused device ${p.dev.slice(0, 8)}: ${why}.`)
    p.role = 'refused'
    if (p.channel) sendState(p)
    drop(p, why, text)
  }

  function attachRoom(kind) {
    const l = links[kind]
    const room = joinRoom(
      { appId: `${APP_ID}/${l.roomId}`, password: l.password, relayConfig: { urls: core.TERM_RELAYS }, rtcConfig: { iceServers: core.STUN_SERVERS }, rtcPolyfill: AgentPC },
      l.roomId,
    )
    const r = { room, kind, th: room.makeAction('th'), tf: room.makeAction('tf') }
    rooms[kind] = r

    room.onPeerJoin = async (peerId) => {
      if (!sharing || peers.has(peerId)) return
      const pc = room.getPeers()[peerId]
      const fps = core.dtlsFingerprints(pc)
      const p = { peerId, kind, room: r, role: 'handshake', dev: '', q: Promise.resolve(), backlog: 0, gone: false, frames: 0 }
      peers.set(peerId, p)
      p.timer = setTimeout(() => drop(p, 'no handshake'), HANDSHAKE_MS)
      if (!fps) return drop(p, 'no certificates')
      p.fps = fps
      p.eph = await core.newEphemeral()
      p.ephRaw = await core.rawPublic(p.eph)
      p.hello = core.helloTranscript(kind, l.roomId, p.ephRaw, fps[0], fps[1])
      const sig = await core.signWith(agentKey.privateKey, p.hello)
      await r.th
        .send({ t: 'hello', v: core.TERM_VERSION, kind, ak: core.toB64u(akPub), eph: core.toB64u(p.ephRaw), sig: core.toB64u(sig) }, { target: peerId })
        .catch(() => drop(p, 'send failed'))
    }
    room.onPeerLeave = (peerId) => {
      const p = peers.get(peerId)
      if (p) drop(p, 'disconnected')
    }

    r.th.onMessage = async (data, ctx) => {
      const p = peers.get(ctx.peerId)
      if (!p || p.joinTaken || !p.hello) return
      p.joinTaken = true
      const b = (s, n) => {
        try {
          const x = core.fromB64u(String(s ?? ''))
          return x.length === n ? x : null
        } catch {
          return null
        }
      }
      const eph = b(data?.eph, 32)
      const dev = b(data?.dev, 32)
      const sig = b(data?.sig, 64)
      if (data?.t !== 'join' || data?.v !== core.TERM_VERSION || !eph || !dev || !sig) return drop(p, 'bad handshake')
      const join = core.joinTranscript(kind, l.roomId, eph, p.ephRaw, p.fps[1], p.fps[0])
      if (!(await core.verifyWith(dev, sig, join))) return drop(p, 'bad signature')
      p.channel = await core.openTermChannel({ ephPair: p.eph, theirEph: eph, psk: l.psk, hello: p.hello, join, agent: true })
      p.dev = core.toHex(dev)
      clearTimeout(p.timer)
      if (p.gone) return
      if (kind === 'watch') {
        if (pinned.viewers.has(p.dev) || pinned.viewers.size < o.viewers) return admit(p, 'viewer')
        return refuse(p, 'viewer limit reached', 'This watch link already has as many viewers as the host allowed.')
      }
      if (pinned.controller === p.dev) return admit(p, 'controller')
      if (pinned.controller) return refuse(p, 'control link already used', 'This control link was already used by another device. Ask the host for a new one.')
      if (Date.now() > controlDeadline) return refuse(p, 'control link expired', 'This control link expired before anyone used it.')
      if (!o.approve) return admit(p, 'controller')
      if (pendingApproval) return refuse(p, 'another device is waiting', 'Another device is already asking to type. Try again in a minute.')
      if (!tty) return refuse(p, 'nobody at the console to approve', 'The host cannot approve from where this terminal runs.')
      p.role = 'pending'
      sendState(p)
      pendingApproval = { p, timer: setTimeout(() => answer(false, 'no answer'), APPROVE_MS) }
      audit('ask', { device: p.dev.slice(0, 16) })
      say(
        `\x07Device ${p.dev.slice(0, 8)} asks to ${screenMode ? 'USE THE MOUSE AND KEYBOARD of this computer' : 'TYPE into this shell'}. Its tab shows the same session code, ${code}. ` +
          `Did someone call or message you asking for this? Scammers do. Press ${keyName('y')} to allow, ${keyName('n')} to refuse (60 s).`,
      )
    }

    r.tf.onMessage = async (data, ctx) => {
      const p = peers.get(ctx.peerId)
      if (!p?.channel || p.gone) return
      // Before decrypting: a viewer has nothing to send but a goodbye (and, on a screen, an
      // acknowledgement per update), and a controller is capped well above typing speed.
      p.frames++
      const now = Date.now()
      if (!p.rateStart || now - p.rateStart > 1000) {
        p.rateStart = now
        p.rateFrames = 0
      }
      p.rateFrames++
      if ((p.role !== 'controller' && (screenMode ? p.rateFrames > 60 : p.frames > 8)) || p.rateFrames > 400) return drop(p, 'flooding')
      let f
      try {
        f = await p.channel.open(data instanceof Uint8Array ? data : new Uint8Array(data))
      } catch {
        return drop(p, 'bad frame')
      }
      if (f.type === core.F.BYE) return drop(p, 'left')
      if (screenMode && f.type === core.F.ACK) {
        if (p.inflight && core.decodeAck(f.payload) === p.seq) {
          p.inflight = 0
          setImmediate(tick)
        }
        return
      }
      if (p.role !== 'controller') return
      if (screenMode) return screenInput(f)
      if (f.type === core.F.IN) {
        if (!frozen && f.payload.length <= core.MAX_IN) pty.write(f.payload)
      } else if (f.type === core.F.RESIZE) {
        const s = core.decodeSize(f.payload)
        if (s) {
          p.size = s
          resizePty(s)
          broadcastState()
        }
      }
    }
  }

  function answer(yes, why = '') {
    const a = pendingApproval
    if (!a) return
    pendingApproval = null
    clearTimeout(a.timer)
    if (a.p.gone) return
    if (yes) admit(a.p, 'controller')
    else refuse(a.p, why || 'host refused', 'The host did not let this device type.')
  }

  // ----- screen -----
  // A controller's pointer and keys, within the desktop's bounds, unless paused.
  function screenInput(f) {
    if (frozen || !tiles.width) return
    const inX = (v) => Math.min(Math.max(v, 0), tiles.width - 1)
    const inY = (v) => Math.min(Math.max(v, 0), tiles.height - 1)
    if (f.type === core.F.POINTER) {
      const e = core.decodePointer(f.payload)
      if (!e) return
      if (e.kind === core.POINTER_KIND.WHEEL) return source.wheel(Math.max(-10, Math.min(10, e.dx)), Math.max(-10, Math.min(10, e.dy)))
      source.move(inX(e.x), inY(e.y))
      if (e.kind === core.POINTER_KIND.DOWN) held.button(e.button, true)
      else if (e.kind === core.POINTER_KIND.UP) held.button(e.button, false)
    } else if (f.type === core.F.KEY) {
      const k = core.decodeKey(f.payload)
      if (k) held.key(k.code, k.down)
    }
  }

  let capturing = false
  async function tick() {
    if (!screenMode || capturing || !sharing || ending) return
    const due = ready().filter((p) => !p.inflight)
    if (!due.length) return
    capturing = true
    try {
      const c = await source.capture()
      if (c.locked || !c.width) {
        if (!locked) {
          locked = true
          say('The screen is locked, or a secure desktop such as a UAC prompt is showing: devices keep the last picture until it is back.')
          broadcastState()
        }
        return
      }
      if (locked) {
        locked = false
        broadcastState()
      }
      const changed = tiles.update(c.img, c.width, c.height)
      screenPointer = c.pointer
      for (const p of ready()) {
        if (changed === 'resized' || !p.dirty) {
          p.dirty = new Uint8Array(tiles.count).fill(1)
          p.sizeDue = true
        } else for (const i of changed) p.dirty[i] = 1
      }
      for (const p of due) sendUpdate(p)
      if (changed === 'resized') broadcastState()
    } catch (e) {
      say(`Could not read the screen: ${e?.message ?? e}`)
      void teardown('the screen could not be read', 1)
    } finally {
      capturing = false
    }
  }
  // Every tile changed since this device's last update, then END, which it acknowledges.
  function sendUpdate(p) {
    const idx = []
    for (let i = 0; i < p.dirty.length; i++)
      if (p.dirty[i]) {
        idx.push(i)
        p.dirty[i] = 0
      }
    const at = `${screenPointer.x},${screenPointer.y}`
    if (!idx.length && !p.sizeDue && p.pointerAt === at) return
    if (p.sizeDue) {
      send(p, core.F.SCREEN, core.encodeScreen(core.SCREEN_OP.SIZE, { width: tiles.width, height: tiles.height }))
      p.sizeDue = false
    }
    for (const payload of tiles.payloads(idx)) send(p, core.F.SCREEN, payload)
    updateSeq = (updateSeq + 1) >>> 0
    p.seq = updateSeq
    p.inflight = 1
    p.pointerAt = at
    const x = Math.min(Math.max(screenPointer.x, 0), tiles.width - 1)
    const y = Math.min(Math.max(screenPointer.y, 0), tiles.height - 1)
    send(p, core.F.SCREEN, core.encodeScreen(core.SCREEN_OP.END, { seq: p.seq, x, y }))
  }

  // ----- output -----
  const flush = () => {
    flushTimer = null
    if (!pendingBytes) return
    const out = Buffer.concat(pending, pendingBytes)
    pending = []
    pendingBytes = 0
    const bytes = new Uint8Array(out.buffer, out.byteOffset, out.length)
    for (const p of ready()) sendOutput(p, bytes)
  }
  const forPeers = oscFilter()
  const forHost = dropSequences(HOST_DROPPED)
  pty?.onData((raw) => {
    if (tty) process.stdout.write(forHost(raw))
    const buf = forPeers(raw)
    if (!buf.length) return
    ring.push(buf)
    ringBytes += buf.length
    while (ringBytes > RING && ring.length > 1) ringBytes -= ring.shift().length
    pending.push(buf)
    pendingBytes += buf.length
    if (pendingBytes >= FLUSH_BYTES) flush()
    else flushTimer ??= setTimeout(flush, FLUSH_MS)
  })

  // ----- host keys -----
  // A terminal share passes keys to its shell, so session keys follow Ctrl+]. A screen share
  // has no shell on this console, so there they also work alone, which is what someone who
  // double-clicked the exe can be told to press.
  let prefix = false
  const help = () =>
    say(
      screenMode
        ? `Keys: y / n answer a request · v pause or resume control · ${links.control ? 'c copy the control link · ' : ''}w copy the watch link · q end the session`
        : `Ctrl+] then: q end the session · k stop sharing (the shell stays here) · v pause or resume remote typing · y/n answer a request · ${links.control ? 'c/w copy the control/watch link' : 'w copy the watch link'} · Ctrl+] send Ctrl+]`,
    )
  const copyLink = (kind) => {
    if (!links[kind]) return help()
    say(copyText(links[kind].url) ? `The ${kind} link is on the clipboard.` : `Nothing here takes text to the clipboard: select the ${kind} link above and copy it.`)
  }
  const command = (k) => {
    if (k === 'q') void teardown('ended by the host')
    else if (k === 'k') stopSharing('stopped by the host')
    else if (k === 'v') {
      frozen = !frozen
      if (frozen) held?.release()
      audit(frozen ? 'freeze' : 'unfreeze')
      say(frozen ? `Remote ${screenMode ? 'control' : 'typing'} paused. ${keyName('v')} resumes it.` : `Remote ${screenMode ? 'control' : 'typing'} resumed.`)
      broadcastState()
    } else if (k === 'y') answer(true)
    else if (k === 'n') answer(false)
    else if (k === 'c') copyLink('control')
    else if (k === 'w') copyLink('watch')
    else help()
  }
  const onHostKey = (buf) => {
    // With no shell, a key alone is a command, so only a read that is one key counts: a paste,
    // typed-ahead text or an arrow key's escape sequence arrives as several bytes at once, and
    // a link pasted here would otherwise copy, pause, approve and end by its letters.
    if (!pty && !(buf.length === 1 || (buf.length === 2 && buf[0] === PREFIX && !prefix))) return
    for (const byte of buf) {
      if (prefix) {
        prefix = false
        if (byte === PREFIX) pty?.write(Buffer.from([PREFIX]))
        else command(String.fromCharCode(byte).toLowerCase())
        continue
      }
      if (byte === PREFIX) prefix = true
      else if (pty) pty.write(Buffer.from([byte]))
      else if (byte === 0x03) void teardown('ended by the host')
      else if (byte > 0x20 && byte < 0x7f) command(String.fromCharCode(byte).toLowerCase())
    }
  }

  function stopSharing(why) {
    if (screenMode) return void teardown(why)
    if (!sharing) return
    sharing = false
    audit('stop', { why })
    for (const p of [...peers.values()]) drop(p, why, 'The host stopped sharing this terminal.')
    setTimeout(() => Object.values(rooms).forEach((r) => void r.room.leave()), 600)
    say('Sharing stopped. Nobody else sees or types into this shell now; it stays open here. Ctrl+] q ends it.')
  }

  // ----- teardown -----
  let ending = false
  const pidFile = path.join(runDir(), `${process.pid}.pid`)
  async function teardown(reason, code = 0, hold = true) {
    if (ending) return
    ending = true
    process.stdin.off('data', onHostKey)
    audit('end', { reason })
    for (const p of [...peers.values()]) drop(p, reason, `The session ended: ${reason}.`)
    await sleep(300)
    await Promise.allSettled(Object.values(rooms).map((r) => r.room.leave()))
    held?.release()
    source?.close()
    await pty?.kill()
    stopServer?.close()
    if (tty) process.stdin.setRawMode(false)
    process.stdout.write(`\r\n[urletc] Session ${code ? 'failed' : 'ended'}: ${reason}.\n`)
    if (before) {
      const changed = persistenceDiff(before, persistenceSnapshot(self))
      if (changed.length) {
        process.stdout.write(`[urletc] Changed while control was shared, check these:\n${changed.map((c) => `  ${c}`).join('\n')}\n`)
        audit('changed', { items: changed })
      } else
        process.stdout.write(
          WIN
            ? '[urletc] No change found in the Run keys, the Startup folder, scheduled tasks, PowerShell profiles, authorized_keys or this program.\n'
            : '[urletc] No change found in shell rc files, authorized_keys, crontab, user units or this program.\n',
        )
    }
    try {
      unlinkSync(pidFile)
    } catch {
      /* already gone */
    }
    journal?.stdin.end()
    await exit(code, hold)
  }

  // ----- go -----
  // `stop` finds this session through its pid file. Windows has no signal another process can
  // send for a clean end, so there the file names a pipe and a token instead.
  let stopServer = null
  if (WIN) {
    const token = randomBytes(16).toString('hex')
    const pipe = `\\\\.\\pipe\\urletc-term-${process.pid}-${randomBytes(6).toString('hex')}`
    stopServer = net.createServer((c) => {
      let got = ''
      c.on('error', () => {})
      c.on('data', (d) => {
        got += d.toString('utf8')
        if (got.length > 100) return c.destroy()
        if (got.trim() === token) {
          c.end('stopping\n')
          void teardown('stopped')
        }
      })
    })
    stopServer.on('error', () => {})
    stopServer.listen(pipe)
    writeFileSync(pidFile, JSON.stringify({ pid: process.pid, pipe, token }), { mode: 0o600 })
  } else writeFileSync(pidFile, String(process.pid), { mode: 0o600 })
  process.on('SIGHUP', () => void teardown('the terminal window closed', 0, false))
  process.on('SIGTERM', () => void teardown('stopped'))
  process.on('SIGINT', () => void teardown('interrupted'))
  process.on('uncaughtException', (e) => {
    process.stderr.write(`[urletc] ${e?.stack ?? e}\n`)
    void teardown('internal error', 1)
  })
  process.on('unhandledRejection', (e) => {
    process.stderr.write(`[urletc] ${e?.stack ?? e}\n`)
    void teardown('internal error', 1)
  })
  pty?.onExit(() => void teardown('the shell exited'))
  if (tty) {
    process.stdout.on('resize', () => {
      if (!ready().some((p) => p.role === 'controller')) resizePty(hostSize())
    })
  }

  const ttlText = `${Math.round(o.ttl / MIN)} min`
  process.stdout.write(
    [
      '',
      `urletc ${screenMode ? 'screen' : 'terminal'} share · session ${code} · ends in ${ttlText} or after ${Math.round(o.idle / MIN)} min with nobody connected`,
      ...(screenMode ? [`Sharing the whole ${source.kind} desktop, every monitor.`] : []),
      '',
      `Watch link (${screenMode ? 'sees this screen, ' : ''}read-only, first ${o.viewers} device${o.viewers === 1 ? '' : 's'}):`,
      `  ${links.watch.url}`,
      ...(links.control
        ? [
            '',
            `Control link (${screenMode ? 'USES THE MOUSE AND KEYBOARD OF THIS COMPUTER' : 'TYPES INTO THIS SHELL'}, one device, unused it expires in ${Math.round(o.joinWindow / MIN)} min):`,
            `  ${links.control.url}`,
            o.approve
              ? `  You approve the device here before it can ${screenMode ? 'control anything' : 'type'}.`
              : `  --no-approve: the first device to open it can ${screenMode ? 'control this computer' : 'type'} at once.`,
            `  Whoever ${screenMode ? 'controls this screen' : 'types here'} can do anything this account can, even after the session ends.`,
            '  Never send this link because someone called or messaged asking for it.',
          ]
        : []),
      '',
      `Links hold the key: send them only to the person who should see this ${screenMode ? 'screen' : 'terminal'}, and tell them to open`,
      'the link in a private window (browser history keeps the full address).',
      tty
        ? screenMode
          ? `Keep this window open: it runs the share, and closing it ends the session. ${links.control ? 'C copies the control link, W the watch link' : 'W copies the watch link'}, Q ends, ? lists the keys.`
          : 'Keep working here as usual. Ctrl+] ? lists the session keys; closing this window ends the session.'
        : `No console attached: end the session with \`${RUN} stop\`.`,
      '',
    ].join('\r\n') + '\r\n',
  )
  audit('start', {
    mode: screenMode ? 'screen' : 'term',
    control: !!links.control,
    approve: o.approve,
    viewers: o.viewers,
    ttl: o.ttl,
    lan: o.lan,
    command: screenMode ? source.kind : o.command.length ? o.command[0] : 'login shell',
  })
  if (tty) {
    process.stdin.setRawMode(true)
    process.stdin.on('data', onHostKey)
    process.stdin.resume()
  }
  attachRoom('watch')
  if (links.control) attachRoom('control')
  if (screenMode) setInterval(() => void tick(), SCREEN_MS)

  let warned = false
  setInterval(() => {
    if (ending) return
    const now = Date.now()
    if (now >= ttlEnd) return void teardown('time limit reached')
    if (sharing && !ready().length && now - idleSince >= o.idle) return void teardown('nobody connected for a while')
    if (links.control && rooms.control && !pinned.controller && now > controlDeadline) {
      void rooms.control.room.leave()
      delete rooms.control
      say('The control link expired unused.')
    }
    if (!warned && ttlEnd - now <= 5 * MIN) {
      warned = true
      say('This session ends in 5 minutes.')
      broadcastState()
    }
  }, 30_000)
}

async function stop() {
  const dir = runDir()
  let n = 0
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.pid')) continue
    const file = path.join(dir, f)
    if (WIN) {
      let info = null
      try {
        info = JSON.parse(readFileSync(file, 'utf8'))
      } catch {
        /* not one of ours */
      }
      const ok =
        !!info?.pipe &&
        (await new Promise((resolve) => {
          const c = net.connect(info.pipe, () => c.write(`${info.token}\n`))
          c.setTimeout(3000, () => {
            c.destroy()
            resolve(false)
          })
          c.on('data', () => {
            c.end()
            resolve(true)
          })
          c.on('error', () => resolve(false))
        }))
      if (ok) n++
      else
        try {
          unlinkSync(file)
        } catch {
          /* raced */
        }
      continue
    }
    const pid = Number(f.replace(/\.pid$/, ''))
    if (!pid) continue
    let ours = false
    try {
      ours = readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('urletc-term')
    } catch {
      /* gone */
    }
    if (ours) {
      process.kill(pid, 'SIGTERM')
      n++
    } else
      try {
        unlinkSync(file)
      } catch {
        /* raced */
      }
  }
  process.stdout.write(n ? `Stopped ${n} share${n > 1 ? 's' : ''}.\n` : 'No share is running.\n')
  return 0
}

function fail(msg) {
  process.stderr.write(`${msg}\n`)
  return 2
}

/** Puts text on this computer's clipboard; false when no clipboard program takes it. */
function copyText(text) {
  const tools = WIN ? [[sys32('clip.exe')]] : [['wl-copy'], ['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input']]
  return tools.some(([bin, ...args]) => {
    const r = spawnSync(bin, args, { input: text, stdio: ['pipe', 'ignore', 'ignore'], timeout: 3000, windowsHide: true })
    return !r.error && r.status === 0
  })
}

// ---------- menu ----------

// What a console with no command is offered, which is what double-clicking the exe opens.
export const MENU = [
  ['Show this screen. Whoever has the link can watch.', ['screen']],
  ['Show this screen and let one person use its mouse and keyboard, once you allow it.', ['screen', '--control']],
  ['Show a terminal. Whoever has the link can watch.', ['share']],
  ['Show a terminal and let one person type in it, once you allow it.', ['share', '--control']],
]

/** The command line behind a menu key, with the options given on the real one, or null. */
export function menuChoice(key, preset = []) {
  return /^[1-9]$/.test(key) && MENU[Number(key) - 1] ? [...MENU[Number(key) - 1][1], ...preset] : null
}

function readKey() {
  return new Promise((resolve) => {
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.once('data', (b) => {
      process.stdin.setRawMode(false)
      process.stdin.pause()
      resolve(b.toString('utf8'))
    })
  })
}

// Set when the menu started this run on Windows: a double-clicked console window closes the
// moment its program exits, and with it why the share ended and what changed while it ran.
let holdOpen = false

async function exit(code, hold = true) {
  if (hold && holdOpen && process.stdin.isTTY) {
    process.stdout.write('\r\nPress Enter to close this window.\r\n')
    process.stdin.setRawMode(false)
    process.stdin.resume()
    await new Promise((resolve) => process.stdin.once('data', resolve))
  }
  process.exit(code)
}

/** Asks which share to start, then starts it; a choice that cannot start says why and asks
 *  again. Options given on the command line (--lan, --ttl…) apply to every choice. */
async function menu(preset) {
  holdOpen = WIN
  const checked = parseArgs(['share', ...preset])
  if (checked.error) return fail(`${checked.error}\n${USAGE}`)
  for (;;) {
    process.stdout.write(
      [
        '',
        'urletc · share this computer through a link',
        ...(preset.length ? [`Options: ${preset.join(' ')}`] : []),
        '',
        ...MENU.map(([label], i) => `  ${i + 1}  ${label}`),
        '',
        `Press 1 to ${MENU.length}, or Q to close.`,
        '',
      ].join('\r\n'),
    )
    let argv = null
    let key = ''
    while (!argv) {
      // A key, or a line when something pastes or types ahead.
      key = (await readKey()).toLowerCase().replace(/^(.)[\r\n]+$/s, '$1')
      // Explicitly: a share that could not start may have left a child holding the loop open.
      if (key === 'q' || key === '\x03' || key === '\x1b') return exit(0, false)
      argv = menuChoice(key, preset)
    }
    process.stdout.write(`\r\n${key}  ${MENU[Number(key) - 1][0]}\r\n`)
    const o = parseArgs(argv)
    const code = o.error ? fail(o.error) : await share(o, true)
    if (code === undefined) return undefined
  }
}

export async function main(argv) {
  if (['-h', '--help', 'help'].includes(argv[0])) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if ((!argv.length || argv[0].startsWith('-')) && process.stdin.isTTY && process.stdout.isTTY) return menu(argv)
  const o = parseArgs(argv)
  if (o.error) return fail(`${o.error}\n${USAGE}`)
  if (o.cmd === 'stop') return stop()
  if (o.cmd === 'share' || o.cmd === 'screen') return share(o)
  return fail(USAGE)
}

// Inside urletc-term.exe this file is the entry point, whatever path form started the exe.
if (isSea() || import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then(
    (code) => {
      if (code) void exit(code)
    },
    (e) => {
      process.stderr.write(`urletc-term: ${e?.message ?? e}\n`)
      void exit(1)
    },
  )
}
