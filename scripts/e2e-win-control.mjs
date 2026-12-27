// E2E: the mouse and keyboard of a Windows desktop as the program's helper drives them (Control in
// scripts/term-win.cs, ARCHITECTURE 5.8), run by the windows job in CI. A small form writes what
// reaches it to a file, so the results are read outside the helper; no room and no network.
//
// Asserted: the monitors have the sizes Windows gives; a press lands on the pixel asked for; the
// wheel, keys with Shift and text outside the layout arrive; input waits while somebody moves the
// mouse there; what is held is let go when the device falls silent and when control ends; and the
// program's own windows take no press. The second control runs in the helper of the first.
//
//   node scripts/e2e-win-control.mjs

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { encodeInput, INPUT } from '../src/p2p/term-core.mjs'
import { coolHelper, winControl } from './term-win.mjs'

const failed = []
let passed = 0
function check(name, ok, extra) {
  if (ok) passed++
  else failed.push(`${name}: ${JSON.stringify(extra)}`)
  console.log(ok ? 'PASS' : 'FAIL', name, ok ? '' : JSON.stringify(extra))
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'urletc-win-control-'))
const log = path.join(dir, 'form.log')
fs.writeFileSync(log, '')
// F9 moves the pointer from inside the form, as a hand on the mouse would.
const FORM = `
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace U -Name P -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);'
try { [void][U.P]::SetThreadDpiAwarenessContext([IntPtr](-4)) } catch { }
$f = New-Object Windows.Forms.Form -Property @{ TopMost = $true; StartPosition = 'Manual'; Left = 200; Top = 150; Width = 500; Height = 400; KeyPreview = $true; Text = 'urletc control test'; ShowInTaskbar = $false }
$say = { param($s) [IO.File]::AppendAllText($env:E2E_LOG, "$s\`n") }
$f.Add_MouseDown({ $p = [Windows.Forms.Cursor]::Position; & $say "down $($_.Button) $($p.X) $($p.Y)" })
$f.Add_MouseUp({ & $say "up $($_.Button)" })
$f.Add_MouseWheel({ & $say "wheel $($_.Delta)" })
$f.Add_KeyDown({ & $say "key $($_.KeyCode)"; if ($_.KeyCode -eq 'F9') { $p = [Windows.Forms.Cursor]::Position; [Windows.Forms.Cursor]::Position = New-Object Drawing.Point ($p.X + 90), ($p.Y + 60) } })
$f.Add_KeyUp({ & $say "keyup $($_.KeyCode)" })
$f.Add_KeyPress({ & $say "char $([int]$_.KeyChar)" })
$f.Add_Shown({ $f.Activate(); $c = $f.PointToScreen((New-Object Drawing.Point 0, 0)); $b = [Windows.Forms.Screen]::PrimaryScreen.Bounds; & $say "ready $($c.X) $($c.Y) $($f.ClientSize.Width) $($f.ClientSize.Height) $($b.Width) $($b.Height)" })
$t = New-Object Windows.Forms.Timer -Property @{ Interval = 120000 }; $t.Add_Tick({ $f.Close() }); $t.Start()
[void]$f.ShowDialog()`

const lines = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)
async function until(fn, ms) {
  for (const end = Date.now() + ms; ; await sleep(50)) {
    const v = fn()
    if (v || Date.now() > end) return v
  }
}

const form = spawn(
  path.join(process.env.SystemRoot, 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
  ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', FORM],
  { env: { ...process.env, E2E_LOG: log }, stdio: ['ignore', 'inherit', 'inherit'] },
)
let control
try {
  const ready = await until(() => lines().find((l) => l.startsWith('ready')), 60_000)
  if (!ready) throw new Error('the form did not open')
  const [left, top, width, height, deskW, deskH] = ready.split(' ').slice(1).map(Number)

  control = await winControl({ dir, pids: [] })
  const main = control.screens.find((s) => s.main)
  check('the main monitor has the size Windows gives it', main?.w === deskW && main?.h === deskH && main.x === 0 && main.y === 0, [control.screens, deskW, deskH])
  let status = []
  control.onStatus = (s) => status.push(s)
  control.screen(main.i)

  const send = (...records) => control.input(encodeInput(records))
  // The middle of pixel (dx, dy) of the form, in 1/65536 of the monitor.
  const at = (dx, dy, buttons = 0) => [INPUT.POINTER, buttons, Math.floor(((left + dx + 0.5) * 65536) / main.w), Math.floor(((top + dy + 0.5) * 65536) / main.h)]
  const key = (scan, down) => [INPUT.KEY, down ? 1 : 0, scan, 0]
  const [cx, cy] = [Math.round(width / 2), Math.round(height / 2)]
  /** What the form writes once `records` went, up to a line that is `last`. */
  async function writes(last, ...records) {
    const n = lines().length
    send(...records)
    await until(() => lines().slice(n).includes(last), 5000)
    return lines().slice(n)
  }

  let got = await writes('up Left', at(cx, cy), at(cx, cy, 1), at(cx, cy, 0))
  check('a press lands on its pixel', got[0] === `down Left ${left + cx} ${top + cy}` && got[1] === 'up Left', [got, status])
  if (!got.length) throw new Error('something covers the form, and would get the rest of the input')
  got = await writes('up Right', at(31, 47), at(31, 47, 2), at(31, 47, 0))
  check('and a secondary one on another', got[0] === `down Right ${left + 31} ${top + 47}`, got)
  got = await writes('wheel -120', [INPUT.WHEEL, 0, 0, 120])
  check('the wheel turns down by a notch', got.join() === 'wheel -120', got)
  got = await writes('keyup ShiftKey', key(0x2a, true), key(0x1e, true), key(0x1e, false), key(0x2a, false))
  check('Shift and a key arrive as pressed', got.join() === 'key ShiftKey,key A,char 65,keyup A,keyup ShiftKey', got)
  got = await writes('keyup Left', key(0xe04b, true), key(0xe04b, false))
  check('and an arrow, by its extended code', got.join() === 'key Left,keyup Left', got)
  got = await writes('char 12354', [INPUT.TEXT, 0, 0x3042, 0])
  check('text no key of the layout writes arrives too', got.includes('char 12354'), got)

  got = await writes('keyup B', key(0x30, true))
  check('a key held by a device that fell silent is let go', got.at(-1) === 'keyup B', got)

  status = []
  await writes('key F9', key(0x43, true), key(0x43, false))
  await until(() => status.includes('person'), 3000)
  got = await writes('up Left', at(cx, cy, 1), at(cx, cy, 0))
  check('while somebody moves the mouse there, input waits', status.includes('person') && !got.some((l) => l.startsWith('down')), [status, got])
  got = await writes('up Left', at(cx, cy, 1), at(cx, cy, 0))
  check('and goes on once it is still', got.some((l) => l.startsWith('down Left')) && status.at(-1) === '', [status, got])

  const n = lines().length
  send(at(cx, cy, 1), key(0x2e, true))
  await until(() => lines().slice(n).includes('key C'), 5000)
  await control.kill()
  await until(() => lines().slice(n).includes('up Left') && lines().slice(n).includes('keyup C'), 5000)
  got = lines().slice(n)
  check('what is held when control ends is let go', got.includes('up Left') && got.includes('keyup C'), got)

  const t0 = Date.now()
  control = await winControl({ dir, pids: [form.pid] })
  check('the next control starts in the same helper', Date.now() - t0 < 700, `${Date.now() - t0} ms`)
  status = []
  control.onStatus = (s) => status.push(s)
  control.screen(main.i)
  got = await writes('up Left', at(cx, cy, 1), at(cx, cy, 0), key(0x1e, true), key(0x1e, false))
  check("the program's own windows take no press and no key", got.length === 0 && status.includes('own'), [status, got])
} catch (e) {
  check('the run itself completes', false, String(e?.stack ?? e).slice(0, 1200))
} finally {
  await control?.kill()
  coolHelper()
  form.kill()
}

console.log(`\n=== control on Windows: ${passed} passed, ${failed.length} failed ===`)
if (process.env.GITHUB_ACTIONS)
  // Job logs need an account to read, while annotations are public through the check-runs API.
  for (const f of failed) console.log(`::error title=e2e-win-control check failed::${f.replace(/%/g, '%25').replace(/\r?\n/g, '%0A')}`)
process.exitCode = failed.length ? 1 : 0
await sleep(500)
process.exit()
