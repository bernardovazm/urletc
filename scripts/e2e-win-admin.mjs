// E2E: the terminal as administrator on Windows (scripts/term-win.mjs elevate, scripts/term-win.cs
// Serve and scripts/term-tray.cs Elevate, ARCHITECTURE 5.8), run by the windows job in CI. No room and
// no network. It needs an account Windows elevates without asking, as CI's is: nobody is here to
// answer.
//
// Asserted: the icon has Windows start the helper; commands and a shell, several at once, run as
// administrator while those without it are as before; turning it off ends them with what they started
// and the helper; a helper whose pipe is not this program's, or whose source was changed, runs
// nothing; a no leaves nothing behind.
//
//   node scripts/e2e-win-admin.mjs

import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { cleanWinEnv, elevate, elevatedCommand, startTray, sys32, winExec, winPty } from './term-win.mjs'

const failed = []
let passed = 0
function check(name, ok, extra) {
  if (ok) passed++
  else failed.push(`${name}: ${JSON.stringify(extra)}`)
  console.log(ok ? 'PASS' : 'FAIL', name, ok ? '' : JSON.stringify(extra))
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'urletc-win-admin-'))
const here = path.dirname(fileURLToPath(import.meta.url))
const env = cleanWinEnv(process.env, 'test')
const within = (p, ms, what) => Promise.race([p, sleep(ms).then(() => Promise.reject(new Error(`${what}: nothing in ${ms} ms`)))])
const alive = (pid) => new RegExp(`"${pid}"`).test(execFileSync(sys32('tasklist.exe'), ['/fi', `PID eq ${pid}`, '/fo', 'csv', '/nh'], { encoding: 'latin1' }))
const gone = async (pid) => {
  for (let i = 0; i < 40 && alive(pid); i++) await sleep(250)
  return !alive(pid)
}

/** What a command printed, and its exit code. */
async function run(command, admin) {
  const c = await winExec({ dir, admin, command, cwd: os.homedir(), env })
  let out = ''
  c.onData((_, b) => (out += b.toString('utf8')))
  const code = await within(new Promise((resolve) => c.onExit(resolve)), 60_000, command)
  return { out: out.trim(), code, pid: c.pid }
}
// 12288 is the integrity level of an administrator's processes, 8192 of the others.
const LEVEL = "if ((whoami /groups /fo csv /nh) -match 'S-1-16-(12288|16384)') { 'admin' } else { 'plain' }"

const lines = []
const tray = await startTray({ dir, icon: fs.readFileSync(path.join(here, 'urletc.ico')), onLine: (f) => lines.push(f) })
const launch = async (exe, args) => {
  lines.length = 0
  tray.send(['elevate', exe, args])
  for (let i = 0; i < 240 && !lines.some((f) => f[0] === 'elevated'); i++) await sleep(250)
  const said = lines.find((f) => f[0] === 'elevated')
  if (said?.[1] !== 'yes') throw new Error(`the icon said ${JSON.stringify(said)}`)
  return true
}

let admin = null
try {
  const plain = await run(LEVEL)
  const began = Date.now()
  admin = await elevate({ dir, launch })
  check('the icon has Windows start it', !!admin, Date.now() - began)
  let over = false
  void admin.over.then(() => (over = true))

  const [a, b, c] = await Promise.all([run(LEVEL, admin), run("[Console]::Error.WriteLine('bad'); 'good \u00e7'; exit 7", admin), run('$PID', admin)])
  check('a command runs as administrator', a.out === 'admin' && a.code === 0, a)
  check('its output, errors and exit code come as they do without', /good \u00e7/.test(b.out) && /bad/.test(b.out) && b.code === 7, b)
  check('several at once', Number(c.out) === c.pid, c)
  const after = await run(LEVEL)
  check('one without it is as before', after.out === plain.out, [plain, after])

  const shell = await winPty({ dir, admin, argv: [sys32('WindowsPowerShell\\v1.0\\powershell.exe'), '-NoLogo', '-NoProfile'], cwd: os.homedir(), env, cols: 100, rows: 30 })
  let seen = ''
  shell.onData((x) => (seen += x.toString('utf8')))
  const reads = async (what) => {
    // Without what moves the cursor and colours, which ends in a letter.
    const words = () => seen.replace(/\x1b\[[?\d;]*[a-zA-Z]/g, ' ')
    for (let i = 0; i < 120 && !what.test(words()); i++) await sleep(250)
    return what.exec(words())
  }
  shell.write(`${LEVEL.replace("'admin'", "'ad'+'min'")}\r`)
  check('a shell does too', !!(await reads(/\badmin\b/)), seen.slice(-400))
  shell.write("$p = Start-Process ping '-n 300 127.0.0.1' -WindowStyle Hidden -PassThru; 'pid=' + $p.Id\r")
  const child = Number((await reads(/pid=(\d+)/))?.[1])
  check('and starts programs', child > 0 && alive(child), child)
  shell.resize(120, 40)
  shell.write("'w=' + [Console]::WindowWidth\r")
  check('its size follows', !!(await reads(/w=120/)), seen.slice(-200))

  // The process the connections come from: the parent of every shell it started.
  const parent = Number(execFileSync(sys32('WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${shell.pid}').ParentProcessId`], { encoding: 'utf8' }))
  admin.end()
  check('turned off, the shell and what it started end', (await gone(shell.pid)) && (await gone(child)), [shell.pid, child])
  check('and so does what ran them', parent > 0 && (await gone(parent)) && over, [parent, over])
  const late = await run(LEVEL, admin).catch((e) => e.message)
  check('nothing more starts through it', typeof late === 'string', late)

  // A name another process took: this one stands for it, with the program's number not its own.
  const file = path.join(dir, fs.readdirSync(dir).find((f) => /^helper-.*\.cs$/.test(f)))
  const source = fs.readFileSync(file, 'utf8')
  const name = 'urletc-e2e-taken'
  let said = 0
  const server = createServer((s) => s.on('error', () => {}).on('data', (x) => (said += x.length)))
  await new Promise((resolve) => server.listen(`\\\\.\\pipe\\${name}`, resolve))
  const serve = (text, pid) => spawnSync(sys32('WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', elevatedCommand(file, text, name, pid)], { timeout: 60_000 })
  // spawnSync holds this process up, and with it the pipe, which needs no answer to be opened.
  const foreign = serve(source, process.pid + 1)
  await sleep(300)
  check('a pipe that is not this program\u2019s gets nothing', foreign.status === 1 && said === 0, [foreign.status, said, String(foreign.stderr).slice(0, 300)])
  const changed = serve(`${source}//`, process.pid)
  check('a changed source is not run', changed.status === 9, [changed.status, String(changed.stderr).slice(0, 300)])
  server.close()

  check('a no leaves it off', (await elevate({ dir, launch: async () => false })) === null)
  const why = await elevate({ dir, launch: async () => Promise.reject(new Error('refused')) }).catch((e) => e.message)
  check('and so does a failure, with its reason', why === 'refused', why)
} catch (e) {
  check('no failure on the way', false, String(e?.stack ?? e).slice(0, 600))
} finally {
  admin?.end()
  tray.close()
  await sleep(500)
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // still held by a process on its way out
  }
}
console.log(`\n=== win-admin: ${passed} passed, ${failed.length} failed ===`)
for (const f of failed) console.log('  FAIL', f)
process.exit(failed.length ? 1 : 0)
