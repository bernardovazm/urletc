// Windows support for terminal and screen share (ARCHITECTURE section 5.8): runs the C# helper
// in scripts/term-win.cs inside Windows PowerShell and speaks its framed protocol, and holds
// the Windows versions of the agent's host rules (environment, administrator accounts,
// persistence points).
//
// The helper is compiled on this computer by Add-Type each time, from source carried inside
// this program (__URLETC_WIN_HELPER__ in the single file, scripts/term-win.cs in a checkout).
// So there is no DLL to download, sign or trust: run with Node, node.exe and powershell.exe
// are the only binaries, both signed by their publishers, and urletc-term.exe is node.exe
// with this program inside (scripts/term-exe.mjs). A computer whose policy puts PowerShell in
// Constrained Language Mode refuses Add-Type, and then the share says so instead of starting.

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as core from '../src/p2p/term-core.mjs'

const SOURCE = typeof __URLETC_WIN_HELPER__ === 'string' ? __URLETC_WIN_HELPER__ : readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'term-win.cs'), 'utf8')

// System tools by full path: PATH search finds Git for Windows' coreutils first in a Git Bash
// window, and its whoami prints a user name and ignores /groups, which read as no
// administrator group at all.
export const sys32 = (exe) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', exe)

const T = { START: 1, IN: 2, RESIZE: 3, CAPTURE: 4, MOVE: 5, BUTTON: 6, WHEEL: 7, KEY: 8, QUIT: 9, READY: 0x10, OUT: 0x11, EXIT: 0x12, FRAME: 0x13, ERROR: 0x14 }
const MAGIC = Buffer.from('URLETC1\n')

/** A Windows command line for argv, quoted the way CommandLineToArgvW and the C runtime split
 *  it again: an argument with a space, tab or quote is quoted, a quote inside is escaped, and
 *  backslashes are doubled only where they precede a quote. */
export function windowsCommandLine(argv) {
  return argv
    .map((a) => {
      const s = String(a)
      if (s && !/[\s"]/.test(s)) return s
      let out = '"'
      let slashes = 0
      for (const ch of s) {
        if (ch === '\\') slashes++
        else if (ch === '"') {
          out += '\\'.repeat(slashes * 2 + 1) + '"'
          slashes = 0
        } else {
          out += '\\'.repeat(slashes) + ch
          slashes = 0
        }
      }
      return `${out + '\\'.repeat(slashes * 2)}"`
    })
    .join(' ')
}

const WIN_ENV = [
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'PATH',
  'PATHEXT',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'USERNAME',
  'USERDOMAIN',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'CommonProgramFiles',
  'CommonProgramFiles(x86)',
  'CommonProgramW6432',
  'PUBLIC',
  'ALLUSERSPROFILE',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
  'LANG',
  'TZ',
].map((k) => k.toLowerCase())

/** The Windows shell's environment: what programs need to find the system and the profile,
 *  and nothing that reaches other programs or holds a token. PSModulePath stays out, since one
 *  set by PowerShell 7 breaks module loading in Windows PowerShell. */
export function cleanWinEnv(env, marker) {
  const out = {}
  for (const [k, v] of Object.entries(env)) if (WIN_ENV.includes(k.toLowerCase()) && v) out[k] = v
  out.TERM = 'xterm-256color'
  out.COLORTERM = 'truecolor'
  out.URLETC_TERM = marker
  return out
}

/**
 * Why --control may not run on this Windows account, or null: `whoami /groups` shows the
 * window running elevated, or an administrator account whose UAC settings elevate without
 * asking. An administrator who gets a consent prompt is let through, as sudo with a password
 * is on Linux: the prompt shows on the host's secure desktop, which neither a shell nor input
 * injection can answer.
 */
export function windowsRootEquivalence({ groupsCsv, consentPrompt, luaEnabled }) {
  const lines = String(groupsCsv ?? '').split(/\r?\n/)
  if (!lines.some((l) => /"S-1-\d/.test(l))) return 'whether this account is an administrator could not be read (whoami /groups gave no groups)'
  if (lines.some((l) => /"S-1-16-(12288|16384)"/.test(l))) return 'this window runs as administrator'
  const admin = lines.some((l) => /"S-1-5-32-544"/.test(l))
  if (admin && (luaEnabled === false || consentPrompt === 0)) return 'the account is an administrator that Windows elevates without asking'
  return null
}

const regValue = (key, name) => {
  const r = spawnSync(sys32('reg.exe'), ['query', key, '/v', name], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
  const m = new RegExp(`${name}\\s+REG_DWORD\\s+0x([0-9a-f]+)`, 'i').exec(r.stdout ?? '')
  return m ? parseInt(m[1], 16) : null
}

export function windowsRootEquivalenceHere() {
  const groupsCsv = spawnSync(sys32('whoami.exe'), ['/groups', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).stdout
  const policy = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System'
  return windowsRootEquivalence({ groupsCsv, consentPrompt: regValue(policy, 'ConsentPromptBehaviorAdmin'), luaEnabled: regValue(policy, 'EnableLUA') !== 0 })
}

/** The usual places a program makes itself start again on Windows, as label → digest. */
export function windowsPersistence(snap, file, sha) {
  const home = os.homedir()
  const appdata = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
  file(path.join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'), 'Startup folder')
  for (const docs of [path.join(home, 'Documents'), path.join(home, 'OneDrive', 'Documents')])
    for (const d of ['WindowsPowerShell', 'PowerShell']) file(path.join(docs, d), `PowerShell profiles (${path.relative(home, path.join(docs, d))})`)
  file(path.join(home, '.ssh', 'authorized_keys'), '~/.ssh/authorized_keys')
  file(path.join(home, '.ssh', 'config'), '~/.ssh/config')
  for (const key of [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce',
    'HKCU\\Software\\Microsoft\\Command Processor',
    'HKCU\\Environment',
  ]) {
    const r = spawnSync(sys32('reg.exe'), ['query', key, '/s'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
    snap.set(key, r.error ? 'unavailable' : sha(String(r.stdout)))
  }
  const tasks = spawnSync(sys32('schtasks.exe'), ['/query', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
  const names = [
    ...new Set(
      String(tasks.stdout ?? '')
        .split(/\r?\n/)
        .map((l) => l.split('","')[0]),
    ),
  ]
    .sort()
    .join('\n')
  snap.set('scheduled tasks', tasks.error ? 'unavailable' : sha(names))
}

/** Bytes read from the helper, split into frames without copying a large one more than once. */
class FrameReader {
  constructor(onFrame) {
    this.chunks = []
    this.size = 0
    this.onFrame = onFrame
  }
  push(b) {
    this.chunks.push(b)
    this.size += b.length
    while (this.size >= 5) {
      if (this.chunks[0].length < 5) this.#merge(5)
      const head = this.chunks[0]
      const len = head.readUInt32LE(1)
      if (this.size < 5 + len) return
      this.#merge(5 + len)
      const all = this.chunks[0]
      const frame = all.subarray(5, 5 + len)
      const type = all[0]
      this.chunks[0] = all.subarray(5 + len)
      if (!this.chunks[0].length) this.chunks.shift()
      this.size -= 5 + len
      this.onFrame(type, frame)
    }
  }
  #merge(n) {
    let got = 0
    let i = 0
    while (got < n) got += this.chunks[i++].length
    if (i > 1) this.chunks.splice(0, i, Buffer.concat(this.chunks.slice(0, i)))
  }
}

/** Starts the helper and resolves once it compiled and speaks. */
export async function startHelper(dir) {
  const file = path.join(dir, `helper-${createHash('sha256').update(SOURCE).digest('hex').slice(0, 12)}.cs`)
  writeFileSync(file, SOURCE, { mode: 0o600 })
  const ps = sys32('WindowsPowerShell\\v1.0\\powershell.exe')
  const command = `$ErrorActionPreference='Stop'; Add-Type -Path '${file.replace(/'/g, "''")}'; exit [UrletcHelper]::Run()`
  const child = spawn(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const handlers = new Map()
  const waiting = []
  let errText = ''
  let started = false
  let pre = Buffer.alloc(0)
  const reader = new FrameReader((type, payload) => {
    if (type === T.ERROR) errText += payload.toString('utf8')
    const w = waiting.findIndex((x) => x.type === type)
    if (w >= 0) waiting.splice(w, 1)[0].resolve(payload)
    handlers.get(type)?.(payload)
  })
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code ?? 1)))
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', (b) => {
      if (started) return reader.push(b)
      pre = Buffer.concat([pre, b])
      const i = pre.indexOf(MAGIC)
      if (i < 0) return
      started = true
      resolve()
      const rest = pre.subarray(i + MAGIC.length)
      pre = Buffer.alloc(0)
      if (rest.length) reader.push(rest)
    })
    child.stderr.on('data', (b) => (errText += b.toString('utf8')))
    child.on('error', (e) => reject(new Error(`Could not start Windows PowerShell: ${e.message}`)))
    void exited.then(() => {
      if (started) return
      const why = `${pre.toString('utf8')}\n${errText}`.trim()
      reject(
        new Error(
          /language mode|ConstrainedLanguage|Cannot add type/i.test(why)
            ? 'This computer runs PowerShell in Constrained Language Mode (an AppLocker or App Control policy), which does not allow the helper this program compiles. Ask whoever manages it, or share from another computer.'
            : `The Windows helper did not start: ${why.slice(-600) || 'no output'}`,
        ),
      )
    })
  })
  await ready
  const send = (type, payload = Buffer.alloc(0)) => {
    const h = Buffer.alloc(5)
    h[0] = type
    h.writeUInt32LE(payload.length, 1)
    try {
      child.stdin.write(Buffer.concat([h, payload]))
    } catch {
      /* the helper is gone; its exit reports it */
    }
  }
  return {
    send,
    on: (type, fn) => handlers.set(type, fn),
    next: (type) => new Promise((resolve) => waiting.push({ type, resolve })),
    exited,
    error: () => errText,
    quit() {
      send(T.QUIT)
      try {
        child.stdin.end()
      } catch {
        /* closed */
      }
      setTimeout(() => child.kill(), 3000).unref()
    },
  }
}

const strings = (...list) =>
  Buffer.concat(
    list.flatMap((s) => {
      const b = Buffer.from(s, 'utf8')
      const n = Buffer.alloc(4)
      n.writeUInt32LE(b.length)
      return [n, b]
    }),
  )

/** READY's payload, or the helper's error. A helper whose START failed is told to quit, so a
 *  share that could not start leaves no PowerShell behind (the menu offers another choice). */
async function started(h, ready) {
  const failed = h.next(T.ERROR).then((p) => Promise.reject(new Error(p.toString('utf8'))))
  const gone = h.exited.then(() => Promise.reject(new Error(`The Windows helper stopped: ${h.error().slice(-300) || 'no output'}`)))
  try {
    return await Promise.race([ready, failed, gone])
  } catch (e) {
    h.quit()
    throw e
  }
}

/** A shell on a Windows pseudo console: the same shape as the Linux PTY in urletc-term.mjs. */
export async function winPty({ dir, argv, cwd, env, cols, rows }) {
  const h = await startHelper(dir)
  const head = Buffer.alloc(5)
  head[0] = 1
  head.writeUInt16LE(cols, 1)
  head.writeUInt16LE(rows, 3)
  const ready = h.next(T.READY)
  // CreateProcess wants the block sorted by name, case-insensitively.
  const block = Object.entries(env)
    .sort(([x], [y]) => (x.toUpperCase() < y.toUpperCase() ? -1 : x.toUpperCase() > y.toUpperCase() ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
  h.send(T.START, Buffer.concat([head, strings(windowsCommandLine(argv), cwd, ...block)]))
  const info = await started(h, ready).then((p) => JSON.parse(p.toString('utf8')))
  let exitFn = () => {}
  let done = false
  const finish = (code) => {
    if (done) return
    done = true
    exitFn(code)
  }
  h.on(T.EXIT, (p) => finish(p.readInt32LE(0)))
  void h.exited.then((code) => finish(code))
  return {
    pid: info.pid,
    onData: (fn) => h.on(T.OUT, fn),
    onExit: (fn) => (exitFn = fn),
    write: (b) => h.send(T.IN, Buffer.from(b)),
    resize(c, r) {
      const b = Buffer.alloc(4)
      b.writeUInt16LE(c, 0)
      b.writeUInt16LE(r, 2)
      h.send(T.RESIZE, b)
    },
    /** Ends the shell and every process in its job object. */
    async kill() {
      h.quit()
      await Promise.race([h.exited, new Promise((r) => setTimeout(r, 4000))])
    },
  }
}

/** The Windows desktop as a screen source, the same shape as x11Source in term-screen.mjs. */
export async function winScreen(dir) {
  const h = await startHelper(dir)
  const ready = h.next(T.READY)
  h.send(T.START, Buffer.from([2, 0, 0, 0, 0]))
  await started(h, ready)
  let queue = Promise.resolve()
  const i32 = (...v) => {
    const b = Buffer.alloc(v.length * 4)
    v.forEach((x, i) => b.writeInt32LE(x, i * 4))
    return b
  }
  return {
    kind: 'Windows',
    capture() {
      const r = queue.then(async () => {
        const next = h.next(T.FRAME)
        h.send(T.CAPTURE)
        const f = await Promise.race([next, h.exited.then(() => Promise.reject(new Error(`the Windows helper stopped: ${h.error().slice(-300)}`)))])
        const width = f.readInt32LE(0)
        const height = f.readInt32LE(4)
        return { img: f.subarray(16), width, height, pointer: { x: f.readInt32LE(8), y: f.readInt32LE(12) }, locked: width === 0 }
      })
      queue = r.catch(() => {})
      return r
    },
    move: (x, y) => h.send(T.MOVE, i32(x, y)),
    button: (b, down) => h.send(T.BUTTON, Buffer.from([b, down ? 1 : 0])),
    wheel: (dx, dy) => h.send(T.WHEEL, i32(dx, dy)),
    key(code, down) {
      const b = Buffer.alloc(3)
      b.writeUInt16LE(core.KEY_CODES[code][1], 0)
      b[2] = down ? 1 : 0
      h.send(T.KEY, b)
    },
    close: () => h.quit(),
  }
}
