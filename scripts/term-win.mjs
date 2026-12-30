// Windows support for the terminal agent (ARCHITECTURE section 5.8): runs the C# helper in
// scripts/term-win.cs inside Windows PowerShell and speaks its framed protocol, runs the
// notification-area icon in scripts/term-tray.cs with the texts of scripts/term-texts.mjs,
// reads the room link a fresh install finds on the clipboard, and holds the Windows versions of
// the agent's host rules (environment, administrator accounts, persistence points, start with
// Windows).
//
// Both C# sources are compiled on this computer by Add-Type each time, from source carried
// inside this program (__URLETC_WIN_HELPER__ and __URLETC_WIN_TRAY__ in the single file,
// scripts/term-win.cs and scripts/term-tray.cs in a checkout). So there is no DLL to download,
// sign or trust: run with Node, node.exe and powershell.exe are the only binaries, both signed
// by their publishers, and urletc.exe is node.exe with this program inside
// (scripts/term-exe.mjs). A computer whose policy puts PowerShell in Constrained Language Mode
// refuses Add-Type, and then the agent says so instead of starting.

import { execFile, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { csTexts, question } from './term-texts.mjs'

const checkout = (name) => readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), name), 'utf8')
const soundSource = () => (typeof __URLETC_WIN_SOUND__ === 'string' ? __URLETC_WIN_SOUND__ : checkout('term-sound.cs'))
const helperSource = () => (typeof __URLETC_WIN_HELPER__ === 'string' ? __URLETC_WIN_HELPER__ : checkout('term-win.cs'))
export const traySource = () => (typeof __URLETC_WIN_TRAY__ === 'string' ? __URLETC_WIN_TRAY__ : checkout('term-tray.cs')).replace('//TEXTS', () => csTexts())

// System tools by full path: PATH search finds Git for Windows' coreutils first in a Git Bash
// window, and its whoami prints a user name and ignores /groups, which read as no
// administrator group at all.
export const sys32 = (exe) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', exe)
const powershell = () => sys32('WindowsPowerShell\\v1.0\\powershell.exe')

const T = { START: 1, IN: 2, RESIZE: 3, QUIT: 4, INPUTS: 5, SCREEN: 6, RELEASE: 7, READY: 0x10, OUT: 0x11, EXIT: 0x12, STDERR: 0x13, ERROR: 0x14, STATUS: 0x15, SCREENS: 0x16 }
const MAGIC = Buffer.from('URLETC1\n')
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const RUN_VALUE = 'urletc'
/** The persistence report's label for the Run value urletc, which Start with Windows writes. */
export const OWN_RUN_LABEL = `${RUN_KEY} value ${RUN_VALUE} (Start with Windows)`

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
  'COMPUTERNAME',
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
 * injection can answer. Auto-elevating Windows binaries at the default UAC level are a known
 * way around that prompt; counting them would ask nearly every home account, so ask and the
 * password are the controls there (ARCHITECTURE.md 5.8).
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

/** Whether this program itself runs as administrator, and every shell with it. */
export const runsElevated = async () => /"S-1-16-(12288|16384)"/.test((await toolOutput('whoami.exe', ['/groups', '/fo', 'csv', '/nh'], 10_000)) ?? '')

export function windowsRootEquivalenceHere() {
  const groupsCsv = spawnSync(sys32('whoami.exe'), ['/groups', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).stdout
  const policy = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System'
  return windowsRootEquivalence({ groupsCsv, consentPrompt: regValue(policy, 'ConsentPromptBehaviorAdmin'), luaEnabled: regValue(policy, 'EnableLUA') !== 0 })
}

// The question start and the agent ask on such an account, as a Yes/No MessageBox titled urletc
// from a Windows PowerShell of its own: no console and no compile, so it shows from the exe and
// from Node alike, and before the tray, which Add-Type compiles for up to a minute, exists. The
// text comes in environment variables, UTF-16 on Windows and free of quoting: URLETC_QUESTION in
// English and URLETC_QUESTION_PT and _ES, of which the one for the display language
// (CurrentUICulture, as the tray reads it) is shown; start asks before any tray could say which
// that is. Windows words Yes and No itself. The process starts hidden, and Windows applies that
// to the first window a process shows, so a form nobody sees takes it. 0x50000 is MB_TOPMOST |
// MB_SETFOREGROUND, which WinForms passes on unchecked; [Enum]::ToObject, since a PowerShell cast
// refuses a value the enum does not name. Exit 6 is Yes and 7 No (IDYES, IDNO); 3 is a session
// with no desktop to show it on (a service, ssh).
const QUESTION = [
  "$ErrorActionPreference = 'Stop'",
  'if (-not [Environment]::UserInteractive) { exit 3 }',
  'Add-Type -AssemblyName System.Windows.Forms',
  '[Windows.Forms.Application]::EnableVisualStyles()',
  "$text = [Environment]::GetEnvironmentVariable('URLETC_QUESTION_' + [Globalization.CultureInfo]::CurrentUICulture.TwoLetterISOLanguageName.ToUpperInvariant())",
  'if (-not $text) { $text = $env:URLETC_QUESTION }',
  "$first = New-Object Windows.Forms.Form -Property @{ Opacity = 0; ShowInTaskbar = $false; FormBorderStyle = 'None' }",
  '$first.Show(); $first.Close()',
  '$options = [Enum]::ToObject([Windows.Forms.MessageBoxOptions], 0x50000)',
  "$answer = [Windows.Forms.MessageBox]::Show($text, 'urletc', 'YesNo', 'Warning', 'Button2', $options)",
  "if ($answer -eq 'Yes') { exit 6 }",
  'exit 7',
].join('; ')

// The reasons windowsRootEquivalence gives, in Brazilian Portuguese and Spanish. One not listed
// leaves the question in English.
const WHY = {
  'this window runs as administrator': { pt: 'esta janela está rodando como administrador', es: 'esta ventana se ejecuta como administrador' },
  'the account is an administrator that Windows elevates without asking': {
    pt: 'a conta é de um administrador que o Windows eleva sem perguntar',
    es: 'la cuenta es de un administrador que Windows eleva sin preguntar',
  },
  'whether this account is an administrator could not be read (whoami /groups gave no groups)': {
    pt: 'não foi possível saber se esta conta é de administrador (o whoami /groups não mostrou grupos)',
    es: 'no se pudo saber si esta cuenta es de administrador (whoami /groups no mostró grupos)',
  },
}
/** {en, pt, es} for ask(): `english` is rootQuestion's text for `why` and `act`. */
export const questionTexts = (why, act, english) => question(english, WHY[why], act)

/** Windows PowerShell's arguments for the question. */
export const questionArgs = () => ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', QUESTION]

/** 'yes', 'no', or 'unavailable' when the dialog could not be shown, from the question's exit code. */
export const questionAnswer = (code) => (code === 6 ? 'yes' : code === 7 ? 'no' : 'unavailable')

/** Asks `texts` ({en, pt, es}, or one English string) with Yes and No (the default); resolves
 *  to questionAnswer's answer. */
export function ask(texts) {
  const t = typeof texts === 'string' ? { en: texts } : texts
  const env = { ...process.env, URLETC_QUESTION: t.en }
  for (const lang of ['pt', 'es']) {
    delete env[`URLETC_QUESTION_${lang.toUpperCase()}`]
    if (t[lang]) env[`URLETC_QUESTION_${lang.toUpperCase()}`] = t[lang]
  }
  return new Promise((resolve) => {
    const child = spawn(powershell(), questionArgs(), { stdio: 'ignore', windowsHide: true, env })
    child.on('error', () => resolve('unavailable'))
    child.on('exit', (code) => resolve(questionAnswer(code)))
  })
}

// What a start with no console to write to has to say (urletc.mjs, noConsole), as an OK box
// shown the same way as the question above. The text is the program's own English output.
const TELL = [
  "$ErrorActionPreference = 'Stop'",
  'if (-not [Environment]::UserInteractive) { exit 3 }',
  'Add-Type -AssemblyName System.Windows.Forms',
  '[Windows.Forms.Application]::EnableVisualStyles()',
  "$first = New-Object Windows.Forms.Form -Property @{ Opacity = 0; ShowInTaskbar = $false; FormBorderStyle = 'None' }",
  '$first.Show(); $first.Close()',
  '$options = [Enum]::ToObject([Windows.Forms.MessageBoxOptions], 0x50000)',
  "[void][Windows.Forms.MessageBox]::Show($env:URLETC_MESSAGE, 'urletc', 'OK', 'Error', 'Button1', $options)",
].join('; ')

/** Shows `text` in a message box; resolves when it is closed or could not be shown. */
export function tell(text) {
  return new Promise((resolve) => {
    const child = spawn(powershell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', TELL], {
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, URLETC_MESSAGE: text },
    })
    child.on('error', () => resolve())
    child.on('exit', () => resolve())
  })
}

/** A System32 tool's standard output, or null when it could not run or timed out. A nonzero
 *  exit, as reg.exe gives for a key that does not exist, still yields its output. Decoded one
 *  character per byte: reg.exe and schtasks.exe write a legacy code page to a pipe, and as
 *  UTF-8 every non-ASCII byte would become the same U+FFFD, so a path changed only in such a
 *  character would digest the same. */
const toolOutput = (exe, args, timeout) =>
  new Promise((resolve) =>
    ahead(
      execFile(sys32(exe), args, { encoding: 'latin1', windowsHide: true, timeout, maxBuffer: 64 << 20 }, (e, stdout) =>
        resolve(e && typeof e.code !== 'number' ? null : String(stdout)),
      ).pid,
    ),
  )

/** Puts process `pid` (0: this one) ahead of what keeps the processor full, a browser coding a
 *  shared screen above all: beside one at the same priority the agent stood still for up to 14 s
 *  at a time on a Celeron N4120, and connections to it dropped. What the process itself starts
 *  runs at the normal priority. */
export function ahead(pid) {
  try {
    if (pid !== undefined) os.setPriority(pid, os.constants.priority.PRIORITY_ABOVE_NORMAL)
  } catch {
    /* it ended already, or stays as it was */
  }
}

// Every task's path through the Task Scheduler's COM interface, then `end`: 4 to 11 s beside a
// browser coding the screen on that Celeron, where schtasks, which also works out each task's next
// run, took 13 to 20 s. It is the fallback, for a policy that keeps PowerShell from the interface.
const TASKS =
  "$ErrorActionPreference='Stop'; $s=New-Object -ComObject Schedule.Service; $s.Connect(); $q=New-Object Collections.Queue; $q.Enqueue($s.GetFolder('\\'));" +
  " while($q.Count){ $f=$q.Dequeue(); foreach($t in $f.GetTasks(1)){ $t.Path }; foreach($g in $f.GetFolders(0)){ $q.Enqueue($g) } }; 'end'"
async function scheduledTasks() {
  const out = await toolOutput('WindowsPowerShell\\v1.0\\powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', TASKS], 60_000)
  if (out && /(^|\n)end\s*$/.test(out)) return taskPaths(out)
  const csv = await toolOutput('schtasks.exe', ['/query', '/fo', 'csv', '/nh'], 60_000)
  return csv === null ? null : taskPaths(csv)
}
/** The task paths of either listing, each once and in one order, so the two give one digest. */
export const taskPaths = (text) => [...new Set(text.split(/\r?\n/).map((l) => l.split('","')[0].replace(/^"/, '').trimEnd()))].filter((l) => l.startsWith('\\')).sort()

// reg.exe prints a value as "    <name>    <type>    <data>", a REG_MULTI_SZ on one line with
// \0 between its strings, and with /s each subkey under a header line of its own.
const OWN_LINE = new RegExp(`^ {4}${RUN_VALUE} {4}`, 'i')
const RUN_HEADER = RUN_KEY.replace(/^HKCU\\/, 'HKEY_CURRENT_USER\\').toLowerCase()

/** reg.exe's listing of the Run key as [the rest, the lines of its value urletc]: that name in
 *  any case, with any type and data. Only the key's own values count, since Windows runs none
 *  from a subkey; a urletc in one stays in the rest. The key's own header and blank lines are
 *  left out: whether reg.exe prints them depends on whether the key holds any value, so with
 *  them an empty key and one holding only urletc would differ. */
export function splitOwnRun(text) {
  const rest = []
  const own = []
  let top = true
  for (const l of String(text).split(/\r?\n/)) {
    if (!l.trim()) continue
    if (l.startsWith('HKEY_')) {
      top = l.trim().toLowerCase() === RUN_HEADER
      if (top) continue
    }
    if (top && OWN_LINE.test(l)) own.push(l)
    else rest.push(l)
  }
  return [rest.join('\n'), own.join('\n')]
}

/** The snapshot entries for the Run key and for OWN_RUN_LABEL from reg.exe's listing. */
const runEntries = (text, sha) => {
  if (text === null) return ['unavailable', 'unavailable']
  const [rest, own] = splitOwnRun(text)
  return [sha(rest), own ? sha(own) : 'absent']
}

/** The OWN_RUN_LABEL entry a snapshot taken now would hold, for the agent to record right after
 *  its own Start with Windows change and tell that change from a device's. */
export async function ownRunEntry(sha) {
  return runEntries(await toolOutput('reg.exe', ['query', RUN_KEY, '/s'], 5000), sha)[1]
}

/** The usual places a program makes itself start again on Windows, as label → digest. Async,
 *  since the snapshot is taken while devices are connected and schtasks can take seconds. The
 *  Run value urletc, which the agent writes and deletes whenever Start with Windows is
 *  switched, is an entry of its own (OWN_RUN_LABEL), apart from the rest of its key. */
export async function windowsPersistence(snap, file, sha) {
  const home = os.homedir()
  const appdata = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
  file(path.join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'), 'Startup folder')
  for (const docs of [path.join(home, 'Documents'), path.join(home, 'OneDrive', 'Documents')])
    for (const d of ['WindowsPowerShell', 'PowerShell']) {
      const dir = path.join(docs, d)
      const label = `PowerShell profiles (${path.relative(home, dir)})`
      let names
      try {
        names = readdirSync(dir).sort()
      } catch {
        file(dir, label)
        continue
      }
      // Modules (Install-Module -Scope CurrentUser) can be hundreds of MB, which every shell
      // and command would wait to read: names, sizes and times only.
      for (const n of names) file(path.join(dir, n), path.join(label, n), n.toLowerCase() === 'modules')
    }
  file(path.join(home, '.ssh', 'authorized_keys'), '~/.ssh/authorized_keys')
  file(path.join(home, '.ssh', 'config'), '~/.ssh/config')
  const keys = [RUN_KEY, 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce', 'HKCU\\Software\\Microsoft\\Command Processor', 'HKCU\\Environment']
  const [values, tasks] = await Promise.all([
    Promise.all(keys.map((key) => toolOutput('reg.exe', ['query', key, '/s'], 20_000))),
    scheduledTasks(),
  ])
  keys.forEach((key, i) => {
    if (key !== RUN_KEY) return snap.set(key, values[i] === null ? 'unavailable' : sha(values[i]))
    const [rest, own] = runEntries(values[i], sha)
    snap.set(key, rest).set(OWN_RUN_LABEL, own)
  })
  snap.set('scheduled tasks', tasks === null ? 'unavailable' : sha(tasks.join('\n')))
}

/** This computer's MachineGuid, or null when it cannot be read. */
export function machineGuid() {
  const r = spawnSync(sys32('reg.exe'), ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
  return /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(r.stdout ?? '')?.[1] ?? null
}

/** Whether the agent's Run value exists, so it starts with Windows. */
export function autostartOn() {
  return spawnSync(sys32('reg.exe'), ['query', RUN_KEY, '/v', RUN_VALUE], { windowsHide: true, timeout: 5000, stdio: 'ignore' }).status === 0
}

/** Writes or deletes the agent's Run value; command is the whole command line it runs. */
export function setAutostart(on, command) {
  const args = on ? ['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', command, '/f'] : ['delete', RUN_KEY, '/v', RUN_VALUE, '/f']
  const r = spawnSync(sys32('reg.exe'), args, { encoding: 'utf8', windowsHide: true, timeout: 5000 })
  if (autostartOn() !== on) throw new Error(`Could not ${on ? 'turn on' : 'turn off'} Start with Windows: ${(r.stderr || r.error?.message || '').trim() || 'reg.exe failed'}`)
}

// The data of the Run value urletc in reg.exe's listing of it.
const OWN_DATA = new RegExp(`^ {4}${RUN_VALUE} {4}REG_(?:EXPAND_)?SZ {4}(.*)$`, 'im')

/**
 * Whether reg.exe's listing of the Run value urletc holds `command`. reg.exe writes a legacy
 * code page, read here one character per byte, so a character of the command outside ASCII
 * matches one or two bytes of the listing, or the "?" an unmappable one prints as. Wrongly
 * unequal only rewrites the value with what it already holds.
 */
export function sameRunCommand(listing, command) {
  const data = OWN_DATA.exec(String(listing ?? ''))?.[1]
  if (data === undefined) return false
  const want = [...command].map((ch) => (ch.charCodeAt(0) < 0x80 ? ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '(?:[\\x80-\\xff]{1,2}|\\?)')).join('')
  return new RegExp(`^${want}$`).test(data.trimEnd())
}

/** Points the Run value urletc at `command` when it exists and holds something else: another
 *  copy of this program (an earlier download, another folder) would otherwise be the one
 *  sign-in starts. Returns whether it was rewritten. */
export function takeOverAutostart(command) {
  const r = spawnSync(sys32('reg.exe'), ['query', RUN_KEY, '/v', RUN_VALUE], { encoding: 'latin1', windowsHide: true, timeout: 5000 })
  if (r.error || r.status !== 0 || sameRunCommand(r.stdout, command)) return false
  setAutostart(true, command)
  return true
}

// The clipboard as text, from a Windows PowerShell of its own: WinForms' Clipboard needs a
// single-threaded apartment, hence -STA, and Get-Clipboard is the way left when it fails. Output
// is UTF-8 without a byte order mark, so a link reads back as it was copied.
const CLIPBOARD = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false',
  'try { Add-Type -AssemblyName System.Windows.Forms; $text = [Windows.Forms.Clipboard]::GetText() } catch { $text = Get-Clipboard -Raw }',
  'if ($text) { [Console]::Out.Write([string]$text) }',
].join('; ')

/** The clipboard's text, or '' when it holds none or cannot be read (no desktop, a policy). */
export function readClipboard() {
  return new Promise((resolve) =>
    execFile(
      powershell(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', CLIPBOARD],
      { encoding: 'utf8', windowsHide: true, timeout: 15_000, maxBuffer: 1 << 20 },
      (e, out) => resolve(e ? '' : String(out)),
    ),
  )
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

const digest = (s) => createHash('sha256').update(s).digest('hex').slice(0, 12)
const psQuote = (s) => `'${s.replace(/'/g, "''")}'`

/** Writes a C# source where the PowerShell that compiles it reads it; returns the path. Rewritten
 *  only when it differs: a spare helper may be compiling this file meanwhile, and a rewrite truncates
 *  it first. */
function sourceFile(dir, kind, source) {
  const file = path.join(dir, `${kind}-${digest(source)}.cs`)
  let held = ''
  try {
    held = readFileSync(file, 'utf8')
  } catch {
    // not written yet
  }
  if (held !== source) writeFileSync(file, source, { mode: 0o600 })
  return file
}

/** Why a PowerShell process that compiles one of the C# sources ended before it spoke. */
function compileFailure(what, output) {
  const why = output.trim()
  return new Error(
    /language mode|ConstrainedLanguage|Cannot add type/i.test(why)
      ? 'This computer runs PowerShell in Constrained Language Mode (an AppLocker or App Control policy), which does not allow the code this program compiles. Ask whoever manages it.'
      : `${what} did not start: ${why.slice(-600) || 'no output'}`,
  )
}

/** Starts a helper, for programs or for the sound (term-sound.mjs), and resolves once it compiled
 *  and speaks. */
export async function startHelper(dir, kind = 'helper') {
  const [source, main] = kind === 'sound' ? [soundSource(), 'UrletcSound'] : [helperSource(), 'UrletcHelper']
  const file = sourceFile(dir, kind, source)
  const command = `$ErrorActionPreference='Stop'; Add-Type -Path ${psQuote(file)}${kind === 'helper' ? HELPER_NEEDS : ''}; exit [${main}]::Run()`
  const child = spawn(powershell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  // It compiles beside a browser that may be coding the screen, which takes a small computer whole.
  if (child.pid) ahead(child.pid)
  let errText = ''
  child.stderr.on('data', (b) => (errText += b.toString('utf8')))
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code ?? 1)))
  const failed = new Promise((_, reject) => child.on('error', (e) => reject(new Error(`Could not start Windows PowerShell: ${e.message}`))))
  const h = speaker({ input: child.stdin, output: child.stdout, exited, kill: () => child.kill(), error: () => errText })
  await Promise.race([h.ready.catch((said) => Promise.reject(compileFailure('The Windows helper', `${said}\n${errText}`))), failed])
  return h
}
const HELPER_NEEDS = ' -ReferencedAssemblies System.Core' // named pipes

/** The frames of a helper over `input` and `output`. `ready` resolves once it speaks, and rejects with
 *  what it printed instead when it ended first. */
function speaker({ input, output, exited, kill, error = () => '' }) {
  // A write after the helper died fails here; its exit reports it.
  input.on('error', () => {})
  const handlers = new Map()
  const waiting = []
  let errText = ''
  let started = false
  let gone = false
  let pre = Buffer.alloc(0)
  const reader = new FrameReader((type, payload) => {
    if (type === T.ERROR) errText += payload.toString('utf8')
    const w = waiting.findIndex((x) => x.type === type)
    if (w >= 0) waiting.splice(w, 1)[0].resolve(payload)
    handlers.get(type)?.(payload)
  })
  const ready = new Promise((resolve, reject) => {
    output.on('data', (b) => {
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
    void exited.then(() => {
      gone = true
      if (!started) reject(pre.toString('utf8'))
    })
  })
  const send = (type, payload = Buffer.alloc(0)) => {
    if (!input.writable) return
    const h = Buffer.alloc(5)
    h[0] = type
    h.writeUInt32LE(payload.length, 1)
    input.write(Buffer.concat([h, payload]))
  }
  return {
    ready,
    send,
    on: (type, fn) => handlers.set(type, fn),
    next: (type) => new Promise((resolve) => waiting.push({ type, resolve })),
    exited,
    alive: () => !gone && input.writable,
    // Reading stops, the pipe fills, and the helper and the program behind it wait.
    pause: () => output.pause(),
    resume: () => output.resume(),
    error: () => errText + error(),
    quit() {
      if (!input.writable) return
      send(T.QUIT)
      input.end()
      setTimeout(kill, 3000).unref()
    },
  }
}

// ---------- a helper that runs as administrator ----------
// One process for every shell and command started while the icon's administrator item is on, so
// Windows asks once. It makes a connection to a pipe of this program for each. Windows runs it
// apart from this program, so nothing but that pipe is between the two.
const ELEVATED_WAIT_MS = 60_000 // PowerShell's start and the compile, after the person said yes

/** What the PowerShell that runs as administrator is told: it compiles the helper only while its
 *  source is the one this program wrote, in a folder others cannot change the result in, with
 *  Windows' own modules and none of the account's. */
export const elevatedCommand = (file, source, name, pid) =>
  [
    "$ErrorActionPreference='Stop'",
    "$env:TMP=$env:TEMP=[Environment]::GetFolderPath('Windows')+'\\Temp'",
    "$env:PSModulePath=[Environment]::GetFolderPath('System')+'\\WindowsPowerShell\\v1.0\\Modules'",
    `$b=[IO.File]::ReadAllBytes(${psQuote(file)})`,
    `if ([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($b)).Replace('-','') -ne '${createHash('sha256').update(source).digest('hex').toUpperCase()}') { exit 9 }`,
    `Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString($b))${HELPER_NEEDS}`,
    `exit [UrletcHelper]::Serve('${name}', ${pid})`,
  ].join('; ')

/**
 * Starts that process. `launch(exe, args)` has Windows start it as administrator, which asks the
 * person, and resolves to whether they agreed. Resolves to null when they did not, else to
 * {take, end, over}: `take` gives a helper for one program, `end` ends all of them, and `over`
 * resolves when the process is gone.
 */
export async function elevate({ dir, launch }) {
  const source = helperSource()
  const name = `urletc-${randomBytes(16).toString('hex')}`
  const free = [] // connections waiting for a program: one, but for a moment
  const wanted = []
  const all = new Set()
  let up = false
  let finish
  const over = new Promise((resolve) => (finish = resolve))
  const server = createServer((socket) => {
    if (free.length) return socket.destroy()
    all.add(socket)
    const exited = new Promise((resolve) => socket.on('close', () => resolve(1)))
    const h = speaker({ input: socket, output: socket, exited, kill: () => socket.destroy() })
    void exited.then(() => {
      all.delete(socket)
      const i = free.indexOf(h)
      if (i < 0) return
      free.splice(i, 1)
      end() // the process keeps one waiting for as long as it runs
    })
    h.ready.then(
      () => (wanted.length ? wanted.shift()(h) : free.push(h)),
      () => {},
    )
  })
  function end() {
    server.close()
    for (const h of free.splice(0)) h.quit()
    for (const socket of all) setTimeout(() => socket.destroy(), 3000).unref()
    for (const none of wanted.splice(0)) none(null)
    finish()
  }
  const take = (ms = 10_000) => {
    if (free.length) return Promise.resolve(free.shift())
    return new Promise((resolve, reject) => {
      const got = (h) => {
        clearTimeout(timer)
        if (h) resolve(h)
        else reject(new Error('The administrator helper ended.'))
      }
      const timer = setTimeout(() => {
        wanted.splice(wanted.indexOf(got), 1)
        reject(new Error('The administrator helper did not answer.'))
      }, ms)
      wanted.push(got)
    })
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(`\\\\.\\pipe\\${name}`, resolve)
  })
  try {
    const command = elevatedCommand(sourceFile(dir, 'helper', source), source, name, process.pid)
    if (!(await launch(powershell(), windowsCommandLine(['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command])))) return null
    free.unshift(await take(ELEVATED_WAIT_MS))
    up = true
    return { take, end, over }
  } finally {
    if (!up) end()
  }
}

// ---------- a helper compiled ahead ----------
// Each shell or command runs in a helper of its own, and starting one is Windows PowerShell's
// start plus the C# compile: 1.7 s and 1.8 s on a Celeron N4120, before the shell's own
// PowerShell starts. While devices are in the room one helper waits compiled, so the next shell
// or command takes it at once. It is the same program the request would start, started
// earlier: nothing is cached on disk. Taking it starts the next a few seconds later, and one
// unused for SPARE_MS ends, so an agent nobody uses holds no extra process.
const SPARE_MS = 10 * 60_000
const REWARM_MS = 4_000
let spare = null
let rewarm = null

/** Starts a spare helper unless one is up or starting; one that is up waits SPARE_MS more. */
export function warmHelper(dir) {
  if (spare) spare.timer.refresh()
  else keepSpare(startHelper(dir))
}
function keepSpare(ready) {
  const s = { ready, timer: setTimeout(coolHelper, SPARE_MS) }
  s.timer.unref()
  spare = s
  const forget = () => {
    if (spare === s) {
      clearTimeout(s.timer)
      spare = null
    }
  }
  s.ready.then((h) => h.exited.then(forget), forget)
}

/** Ends the spare helper, if any: access went off, the room changed or the agent stops. */
export function coolHelper() {
  clearTimeout(rewarm)
  const s = spare
  spare = null
  if (!s) return
  clearTimeout(s.timer)
  void s.ready.then(
    (h) => h.quit(),
    () => {},
  )
}

/** The spare helper if one is up or starting, else a new one; either way the next spare
 *  follows REWARM_MS later, since a request came, unless this one comes back (`returns`). */
async function takeHelper(dir, returns = false) {
  const s = spare
  spare = null
  clearTimeout(rewarm)
  if (!returns) {
    rewarm = setTimeout(() => warmHelper(dir), REWARM_MS)
    rewarm.unref()
  }
  if (s) {
    clearTimeout(s.timer)
    const h = await s.ready.catch(() => null)
    if (h?.alive()) return h
  }
  return startHelper(dir)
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

/** Sends START and resolves to the child's pid, or rejects with the helper's error. A helper
 *  whose START failed is told to quit, so nothing is left behind. */
async function begin(h, mode, cols, rows, commandLine, cwd, env) {
  const head = Buffer.alloc(5)
  head[0] = mode
  head.writeUInt16LE(cols, 1)
  head.writeUInt16LE(rows, 3)
  // CreateProcess wants the block sorted by name, case-insensitively.
  const block = Object.entries(env)
    .sort(([x], [y]) => (x.toUpperCase() < y.toUpperCase() ? -1 : x.toUpperCase() > y.toUpperCase() ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
  return JSON.parse(await started(h, Buffer.concat([head, strings(commandLine, cwd, ...block)]))).pid
}

/** Sends START with `payload` and resolves to what READY says, or rejects with the helper's error. */
async function started(h, payload) {
  const ready = h.next(T.READY)
  h.send(T.START, payload)
  const failed = h.next(T.ERROR).then((p) => Promise.reject(new Error(p.toString('utf8'))))
  const gone = h.exited.then(() => Promise.reject(new Error(`The Windows helper stopped: ${h.error().slice(-300) || 'no output'}`)))
  try {
    return (await Promise.race([ready, failed, gone])).toString('utf8')
  } catch (e) {
    h.quit()
    throw e
  }
}

/** The child's exit code once, from EXIT or else from the helper's own exit, to then() and to
 *  the listener; a listener added late still gets it. */
function exitOf(h, then = () => {}) {
  let code
  let fn = () => {}
  const finish = (c) => {
    if (code !== undefined) return
    code = c
    then()
    fn(c)
  }
  h.on(T.EXIT, (p) => finish(p.readInt32LE(0)))
  void h.exited.then(finish)
  return (f) => {
    fn = f
    if (code !== undefined) f(code)
  }
}

/** Ends the child and every process in its job object. */
async function stop(h) {
  h.quit()
  await Promise.race([h.exited, new Promise((r) => setTimeout(r, 4000))])
}

/** A shell on a Windows pseudo console: the same shape as the Linux PTY in urletc.mjs. With `admin`,
 *  what elevate gave, it runs as administrator. */
export async function winPty({ dir, admin, argv, cwd, env, cols, rows }) {
  const h = await (admin ? admin.take() : takeHelper(dir))
  const pid = await begin(h, 1, cols, rows, windowsCommandLine(argv), cwd, env)
  return {
    pid,
    pause: h.pause,
    resume: h.resume,
    onData: (fn) => h.on(T.OUT, fn),
    onExit: exitOf(h),
    write: (b) => h.send(T.IN, Buffer.from(b)),
    resize(c, r) {
      const b = Buffer.alloc(4)
      b.writeUInt16LE(c, 0)
      b.writeUInt16LE(r, 2)
      h.send(T.RESIZE, b)
    },
    kill: () => stop(h),
  }
}

// PowerShell formats all a script prints as one stream, laid out for its first object: a second
// statement's objects then come out as blank lines, with no error. So each statement of a command
// that has several gets an Out-Default of its own. Programs are left alone, since they write
// straight to the output, and so is anything that is not a plain pipeline.
const EACH_STATEMENT = String.raw`function Split-UrletcOutput([string]$c) {
  try {
    $t = $null; $e = $null
    $a = [Management.Automation.Language.Parser]::ParseInput($c, [ref]$t, [ref]$e)
    if ($e.Count -or -not $a.EndBlock -or $a.EndBlock.Statements.Count -lt 2) { return $c }
    for ($i = $a.EndBlock.Statements.Count - 1; $i -ge 0; $i--) {
      $s = $a.EndBlock.Statements[$i]
      if ($s -isnot [Management.Automation.Language.PipelineAst]) { continue }
      $l = $s.PipelineElements[$s.PipelineElements.Count - 1]
      if ($l -is [Management.Automation.Language.CommandAst]) {
        $n = $l.GetCommandName()
        if (-not $n) { continue }
        $k = Get-Command $n -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($k -and $k.CommandType -eq 'Application') { continue }
      } elseif ($l.Expression -is [Management.Automation.Language.UnaryExpressionAst]) { continue }
      $c = $c.Insert($s.Extent.EndOffset, ' | Out-Default')
    }
  } catch { }
  $c
}`

/** The script Windows PowerShell runs for a command: UTF-8 output, no progress, and the exit
 *  code of the last program, or 1 when the last statement failed. */
export function execScript(command) {
  // PowerShell takes the typographic single quotes for plain ones, so those are doubled too.
  const quoted = command.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')
  const after = '$ok=$?; if ($LASTEXITCODE) {exit $LASTEXITCODE}; if (-not $ok) {exit 1}'
  return `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=New-Object Text.UTF8Encoding $false; $global:LASTEXITCODE=0
${EACH_STATEMENT}
. ([scriptblock]::Create((Split-UrletcOutput '${quoted}') + [char]10 + '${after}'))`
}

/**
 * One PowerShell command with no console, standard output and error apart, then its exit
 * code; in a job object like the shell. The script goes as one -Command argument, quoted by
 * windowsCommandLine: with -EncodedCommand and standard error redirected, Windows PowerShell 5.1
 * writes errors and progress as CLIXML whatever -OutputFormat says. Progress is off, since
 * nobody sees it and drawing it slows downloads several times over.
 */
export async function winExec({ dir, admin, command, cwd, env }) {
  const line = windowsCommandLine([powershell(), '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', execScript(command)])
  // CreateProcess takes at most 32767 characters.
  if (line.length >= 32767) throw new Error(`The command is too long for Windows PowerShell: ${command.length} characters, at most about 32000.`)
  const h = await (admin ? admin.take() : takeHelper(dir))
  const early = []
  let dataFn = (stream, b) => early.push([stream, b])
  h.on(T.OUT, (b) => dataFn('out', b))
  h.on(T.STDERR, (b) => dataFn('err', b))
  // Nothing comes after EXIT, and the next command gets a helper of its own.
  const onExit = exitOf(h, () => h.quit())
  const pid = await begin(h, 2, 0, 0, line, cwd, env)
  return {
    pid,
    pause: h.pause,
    resume: h.resume,
    onData(fn) {
      dataFn = fn
      for (const [stream, b] of early.splice(0)) fn(stream, b)
    },
    onExit,
    kill: () => stop(h),
  }
}

/**
 * The notification-area icon (scripts/term-tray.cs) in a Windows PowerShell of its own;
 * resolves once it is up. Lines both ways are UTF-8 fields joined by TAB, so send() strips TAB,
 * CR and LF from each. Closing its input ends the tray. The agent sends message keys and values,
 * and the tray words them in the display language (English, Portuguese or Spanish).
 *   agent -> tray  state <code> <name> <access 0|1> <link> <autostart 0|1> <devices, comma list>
 *                        <ask 0|1> <password as shown, or empty> <idle minutes, 0 never>
 *                        <ask is the short code's doing 0|1> <answers the AI chat 0|1, or empty>
 *                        <the room's page> <DEVICE that controls the screen, or empty>
 *                        <screen control 0|1, or empty> <terminal as administrator 0|1|wait|always, or empty>
 *                  notify opened <DEVICE> | changed <devices> <items> | idle <minutes> | wrongpw | refused
 *                         | error <access|control|admin|autostart|setting|ai> <detail>
 *                  join [bad | failed <detail>] (the Join window)  |  rename [bad] (the Rename window)
 *                  show (a balloon with the state)  |  unask <DEVICE>
 *                  ask <DEVICE> <account> <ai|terminal|control, or empty for both of these>
 *                  elevate <program> <its arguments>
 *   tray -> agent  ready  |  access <0|1>  |  control <0|1>  |  admin <0|1>  |  room <code>  |  autostart <0|1>  |  ai  |  quit
 *                  ask <0|1>  |  password <on|off|new>  |  idle <minutes>  |  name <name>
 *                  allow <DEVICE> <0|1>  |  elevated <yes|no|failed> <why>
 * The tray hides the Join window as it sends `room`; `join bad` or `join failed` answers a room
 * refused or not saved, and reopens the window with the entry kept and the reason under it;
 * `rename bad` does the same for `name`. The tray shows `show` only once a `state` has come, and
 * opens the window on `join` at once. `ask` shows the approval dialog for a device; its answer
 * is `allow`, and `unask` closes it when the device left or nobody answered in time.
 */
export async function startTray({ dir, icon, onLine }) {
  const source = traySource()
  const file = path.join(dir, `tray-${digest(source)}.cs`)
  const iconFile = path.join(dir, 'urletc.ico')
  writeFileSync(file, source, { mode: 0o600 })
  writeFileSync(iconFile, icon, { mode: 0o600 })
  const command = `$ErrorActionPreference='Stop'; Add-Type -Path ${psQuote(file)} -ReferencedAssemblies System.Windows.Forms,System.Drawing; exit [UrletcTray]::Run(${psQuote(iconFile)})`
  const child = spawn(powershell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', command], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.stdin.on('error', () => {})
  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code ?? 1)))
  let ready = false
  let before = ''
  let partial = ''
  await new Promise((resolve, reject) => {
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (s) => {
      const lines = (partial + s).split('\n')
      partial = lines.pop()
      for (const l of lines) {
        const line = l.replace(/\r$/, '')
        if (!line) continue
        if (ready) onLine(line.split('\t'))
        else if (line === 'ready') {
          ready = true
          resolve()
        } else before += `${line}\n`
      }
    })
    // After it is up, what the tray writes to standard error is a crash report for the log.
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (s) => (ready ? process.stderr.write(s) : (before += s)))
    child.on('error', (e) => reject(new Error(`Could not start Windows PowerShell: ${e.message}`)))
    void exited.then(() => ready || reject(compileFailure('The notification area icon', before + partial)))
  })
  return {
    pid: child.pid,
    send(fields) {
      if (child.stdin.writable) child.stdin.write(`${fields.map((f) => String(f).replace(/[\t\r\n]/g, '')).join('\t')}\n`)
    },
    exited,
    close() {
      child.stdin.end()
      setTimeout(() => child.kill(), 3000).unref()
    },
  }
}

/**
 * Mouse and keyboard input on this session's desktop. `pids` are the processes whose windows take
 * no press or key from it. `screens` is [{i, x, y, w, h, main}], the monitors in physical pixels
 * under the numbers browsers give them; `input` takes INPUT payloads of term-core as they came.
 */
export async function winControl({ dir, pids }) {
  const h = await takeHelper(dir, true)
  const c = { screens: [], status: '', onStatus: () => {}, onScreens: () => {} }
  h.on(T.STATUS, (b) => c.onStatus((c.status = b.toString('utf8'))))
  h.on(T.SCREENS, (b) => c.onScreens((c.screens = JSON.parse(b.toString('utf8')))))
  c.screens = JSON.parse(await started(h, Buffer.concat([Buffer.from([3, 0, 0, 0, 0]), strings(...pids.map(String))])))
  return Object.assign(c, {
    input: (b) => h.send(T.INPUTS, Buffer.from(b)),
    screen(i) {
      const b = Buffer.alloc(4)
      b.writeInt32LE(i)
      h.send(T.SCREEN, b)
    },
    exited: h.exited,
    /** Resolves once what was held is let go. The helper waits for the next request: it started
     *  nothing, and a new one takes 20 s to compile beside a browser coding the screen. */
    async kill() {
      const free = h.next(T.EXIT).then(() => true)
      h.send(T.RELEASE)
      const released = await Promise.race([free, h.exited.then(() => false), new Promise((r) => setTimeout(r, 4000, false))])
      if (released && h.alive() && !spare) keepSpare(Promise.resolve(h))
      else await stop(h)
    },
  })
}
