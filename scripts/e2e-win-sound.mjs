// E2E: the sound of a Windows computer without some of its programs (scripts/term-sound.mjs and
// scripts/term-sound.cs, ARCHITECTURE 5.8), run by the windows job in CI. Two programs play a quiet
// tone each, and this one stands for the browser by the UDP port it holds; no room and no network.
//
// Asserted: the capture compiles, and starts only for a port of this Windows session; a program is
// left out by its file name and heard again; what a program left out has started goes with it; the
// list names both; a capture that cannot start ends the one before it; and nothing is sent while
// nothing plays. Where there is no sound device, as on CI's machines, the tones cannot play and only
// the first and the last are.
//
//   node scripts/e2e-win-sound.mjs

import { execFileSync, spawn } from 'node:child_process'
import dgram from 'node:dgram'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { winSound } from './term-sound.mjs'
import { startHelper } from './term-win.mjs'

const failed = []
let passed = 0
function check(name, ok, extra) {
  if (ok) passed++
  else failed.push(`${name}: ${JSON.stringify(extra)}`)
  console.log(ok ? 'PASS' : 'FAIL', name, ok ? '' : JSON.stringify(extra))
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'urletc-win-sound-'))
const HZ = { 'tone-a.exe': 1000, 'tone-b.exe': 1700 }
/** A second of a tone at -60 dB, 16 bit mono. */
function wav(hz) {
  const n = 48000
  const b = Buffer.alloc(44 + n * 2)
  b.write('RIFF')
  b.writeUInt32LE(36 + n * 2, 4)
  b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(48000, 24)
  b.writeUInt32LE(96000, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write('data', 36)
  b.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(33 * Math.sin((2 * Math.PI * hz * i) / n)), 44 + i * 2)
  return b
}
/** Decibels of a tone in what was heard, both ears together. */
function level(all, hz) {
  const n = all.length / 4
  let [c, s] = [0, 0]
  for (let i = 0; i < n; i++) {
    const v = (all.readInt16LE(i * 4) + all.readInt16LE(i * 4 + 2)) / 65536
    c += v * Math.cos((2 * Math.PI * hz * i) / 48000)
    s += v * Math.sin((2 * Math.PI * hz * i) / 48000)
  }
  return n ? Math.round(20 * Math.log10((2 * Math.hypot(c, s)) / n + 1e-9)) : -180
}

const out = (...names) => ({ out: new Set(names), voices: false })
const stops = []
const socket = dgram.createSocket('udp4')
let sound
try {
  const csc = path.join(process.env.SystemRoot, 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe')
  fs.writeFileSync(path.join(dir, 'tone.cs'), 'class P { static void Main(string[] a) { new System.Media.SoundPlayer(a[0]).PlayLooping(); System.Threading.Thread.Sleep(300000); } }')
  for (const [exe, hz] of Object.entries(HZ)) {
    execFileSync(csc, ['/nologo', '/target:winexe', `/out:${exe}`, 'tone.cs'], { cwd: dir })
    fs.writeFileSync(path.join(dir, `${hz}.wav`), wav(hz))
  }
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve))
  const { port } = socket.address()

  let heard = []
  let ends = 0
  let apps = []
  const o = { dir, onPcm: (b) => (b.length ? heard.push(Buffer.from(b)) : ends++), onApps: (l) => (apps = l) }
  const free = dgram.createSocket('udp4')
  await new Promise((resolve) => free.bind(0, '127.0.0.1', resolve))
  const nobody = free.address().port
  await new Promise((resolve) => free.close(resolve))
  const refused = await winSound({ ...o, port: nobody }).then((x) => (x.kill(), ''), (e) => e.message)
  check('a port nobody here has starts nothing', /no browser of this Windows session/.test(refused), refused)
  const t0 = Date.now()
  sound = await winSound({ ...o, port })
  check('the capture compiles and starts', true)
  console.log(`  after ${Date.now() - t0} ms`)

  let up = false
  void sound.up.then(() => (up = true))
  sound.set(out())
  const loud = (exe) => apps.some((a) => a.exe === exe && a.loud)
  /** Starts a tone and waits until Windows says that it plays, over again where it does not. */
  const play = async (exe, start) => {
    for (let n = 0; n < 4; n++) {
      const stop = start(path.join(dir, exe), path.join(dir, `${HZ[exe]}.wav`))
      stops.push(stop)
      for (let w = 0; w < 60 && !loud(exe); w++) await sleep(100)
      if (loud(exe)) return stop
      stop()
    }
  }
  const kill = (pid) => () => {
    try {
      execFileSync('taskkill', ['/f', '/pid', pid], { stdio: 'ignore' })
    } catch {
      // it ended already
    }
  }
  // By Windows, so they are no children of the program that stands for the browser.
  const apart = (exe, tone) =>
    kill(execFileSync(path.join(process.env.SystemRoot, 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-Command', `(Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '"${exe}" "${tone}"' }).ProcessId`], { encoding: 'utf8' }).trim())
  const child = (exe, tone) => kill(spawn(exe, [tone], { stdio: 'ignore' }).pid)

  /** The tones heard in the 2 s after a change had 1 s to take. */
  const hears = async (want) => {
    if (want) sound.set(want)
    await sleep(1500)
    heard = []
    await sleep(2000)
    const all = Buffer.concat(heard)
    return { tones: Object.entries(HZ).flatMap(([exe, hz]) => (level(all, hz) > -80 ? [exe] : [])), seconds: all.length / 192000 }
  }
  const stopA = await play('tone-a.exe', apart)
  if (stopA) await play('tone-b.exe', apart)
  const all = await hears(out())
  const listed = () => apps.filter((a) => HZ[a.exe]).map((a) => [a.exe, a.left])
  if (!stopA) console.log(`no sound device here: the tones are not played, and the capture ${up ? 'runs' : 'does not run'}`)
  else {
    check('the capture says that it runs', up)
    check('everything is heard, as fast as it plays', all.tones.length === 2 && Math.abs(all.seconds - 2) < 0.15, all)
    check('the list has both programs', JSON.stringify(listed()) === JSON.stringify([['tone-a.exe', ''], ['tone-b.exe', '']]), listed())
    const a = await hears(out('tone-a.exe'))
    check('one is left out, and the other is not', a.tones.join() === 'tone-b.exe', a)
    check('and the list says so', listed()[0][1] === 'you', listed())
    const both = await hears(out('tone-a.exe', 'tone-b.exe'))
    check('both are left out', !both.tones.length, both)
    const again = await hears(out())
    check('and heard again', again.tones.length === 2, again)
    // Started by this program, a tone is part of what stands for the browser.
    stopA()
    for (let w = 0; w < 60 && loud('tone-a.exe'); w++) await sleep(100)
    await play('tone-a.exe', child)
    const mine = await hears(out())
    const voices = await hears({ out: new Set(), voices: true })
    check("the browser's own sound goes while it plays the voices of the room", mine.tones.length === 2 && voices.tones.join() === 'tone-b.exe', [mine, voices])
  }
  if (stopA) {
    // The one before it may have a program that is left out now.
    const h = await startHelper(dir, 'sound')
    const capture = (exclude, pid) => {
      const b = Buffer.alloc(5)
      b[0] = exclude
      b.writeInt32LE(pid, 1)
      h.send(5, b)
    }
    let frames = 0
    h.on(0x21, () => frames++)
    const [ups, error] = [h.next(0x26), h.next(0x14)]
    capture(1, 4)
    await Promise.race([ups, sleep(10000)])
    await sleep(1000)
    const before = frames
    capture(0, 0)
    const why = await Promise.race([error, sleep(10000)])
    frames = 0
    await sleep(1000)
    check('a capture that cannot start ends the one before it', before > 20 && why && !frames, [before, String(why), frames])
    h.quit()
    await h.exited
  }
  for (const stop of stops) stop()
  ends = 0
  await sleep(3000)
  const quiet = await hears()
  // Something else on this computer may play.
  if (apps.some((x) => x.loud)) console.log('something else plays here')
  else check('while nothing plays nothing is sent', quiet.seconds === 0, [quiet, ends])
  await sound.kill()
  check('it ends', (await Promise.race([sound.exited, sleep(5000, 'no')])) !== 'no')
} catch (e) {
  check('the run itself completes', false, String(e?.stack ?? e).slice(0, 800))
} finally {
  await sound?.kill()
  socket.close()
  for (const stop of stops) stop()
  await sleep(500)
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}

console.log(`\n=== windows sound: ${passed} passed, ${failed.length} failed ===`)
for (const f of failed) {
  console.log('  FAIL', f)
  // Job logs need an account to read, while annotations are public through the check-runs API.
  if (process.env.GITHUB_ACTIONS) console.log('::error title=e2e-win-sound check failed::' + f.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A'))
}
process.exit(failed.length ? 1 : 0)
