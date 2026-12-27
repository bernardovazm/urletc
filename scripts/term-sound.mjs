// The sound of this Windows computer for a page here that shares its whole screen, with the
// programs its person leaves out (ARCHITECTURE 5.8). A browser can only capture all of it, a
// voice call in Discord included. scripts/term-sound.cs captures, and this decides what.

import { startHelper } from './term-win.mjs'

const T = { QUIT: 4, CAPTURE: 5, OFF: 6, NAME: 7, OWNER: 8, ERROR: 0x14, PCM: 0x21, PROCS: 0x22, SESSIONS: 0x23, NAMED: 0x24, OWNED: 0x25, UP: 0x26 }
const SYSTEM = 4 // the process no program is a child of
const MAX_OUT = 64
const MAX_APPS = 40
const RETRY_MS = 2000
const FAILS = 5 // of them within FAILS_MS end it: the page is told, and what it had is there to go back to
const FAILS_MS = 30_000
/** The first build with process loopback; its documentation names 20348, which has the header. */
export const SOUND_BUILD = 19041

/** The exe names of a request's `out`, or null when it is no list. What cannot be a file's name is
 *  passed over: the page keeps its list, and a refusal would come back with each request. */
export function exeNames(list) {
  if (!Array.isArray(list)) return null
  const names = list.slice(0, MAX_OUT).map((x) => (typeof x === 'string' ? x.toLowerCase() : ''))
  return new Set(names.filter((x) => /^[^\\/:*?"<>|\u0000-\u001f]{1,255}$/.test(x)))
}

/** What a page asks for in `m`: {out, voices}, or null when it is not that. `voices`: whether the
 *  page plays the room's voices, which its viewers would hear back. */
export function soundWant(m) {
  const out = exeNames(m.out)
  return out && { out, voices: m.voices === true }
}

/** Each process's own way up through its parents, as [{pid, parent, exe}], itself first. Process 0,
 *  which Windows lists, is the idle time, and here says that there is none. */
function ancestry(procs) {
  const by = new Map(procs.filter((p) => p.pid).map((p) => [p.pid, p]))
  return (pid) => {
    const up = []
    for (let p = by.get(pid); p && !up.includes(p); p = by.get(p.parent)) up.push(p)
    return up
  }
}
/** The topmost process of the same program: Discord plays voices in one process and its other
 *  sounds in another. */
const rootOf = (up) => up.filter((p) => p.exe === up[0].exe).at(-1)

/**
 * What to capture so that some programs are not heard. Windows captures one process with its
 * children, or everything but that; a child counts while the chain of living parents reaches it.
 * @param {{procs: {pid: number, parent: number, exe: string}[], sessions: {pid: number, system: boolean}[], out: Set<string>, browser?: number}} o
 *   `browser`: a process of the browser whose page plays the room's voices, or 0
 * @returns {{exclude: boolean, pids: number[], lost: string[]}} `lost`: programs that cannot be
 *   heard because they started one that is left out
 */
export function planCapture({ procs, sessions, out, browser = 0 }) {
  const chain = ancestry(procs)
  const drop = new Set(procs.filter((p) => out.has(p.exe)).map((p) => rootOf(chain(p.pid)).pid))
  if (chain(browser).length) drop.add(rootOf(chain(browser)).pid)
  const above = (pid) => chain(pid).slice(1)
  // One inside another goes with it.
  const tops = [...drop].filter((pid) => !above(pid).some((p) => drop.has(p.pid)))
  if (tops.length <= 1) return { exclude: true, pids: [tops[0] ?? SYSTEM], lost: [] }
  const hear = new Set(sessions.filter((s) => !s.system && chain(s.pid).length && !chain(s.pid).some((p) => drop.has(p.pid))).map((s) => s.pid))
  const holds = new Set(tops.flatMap((pid) => above(pid).map((p) => p.pid)))
  const lost = [...hear].filter((pid) => holds.has(pid))
  for (const pid of lost) hear.delete(pid)
  // One under another is in it already, and would be heard twice.
  const pids = [...hear].filter((pid) => !above(pid).some((p) => hear.has(p.pid))).sort((a, b) => a - b)
  return { exclude: false, pids, lost: [...new Set(lost.map((pid) => chain(pid)[0].exe))] }
}

/** The programs with sound, one entry each: those left out by name whether or not they play, and
 *  those the browser's voices or a left-out program silence. `names` has what each calls itself. */
export function soundApps({ procs, sessions, out, browser = 0, lost = [], names = new Map() }) {
  const chain = ancestry(procs)
  const voices = chain(browser).length ? rootOf(chain(browser)).exe : ''
  const apps = new Map()
  const add = (pid, loud) => {
    const up = chain(pid)
    if (!up.length || pid === SYSTEM) return
    const root = rootOf(up)
    const app = apps.get(root.exe) ?? { exe: root.exe, pid: root.pid, loud: false }
    app.loud ||= loud
    apps.set(root.exe, app)
  }
  for (const s of sessions) if (!s.system) add(s.pid, s.loud)
  for (const p of procs) if (out.has(p.exe)) add(p.pid, false)
  return [...apps.values()]
    .map(({ exe, pid, loud }) => ({ exe, pid, name: names.get(exe) || exe.replace(/\.exe$/, ''), loud, left: out.has(exe) ? 'you' : exe === voices ? 'voices' : lost.includes(exe) ? 'with' : '' }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_APPS)
}

/**
 * Captures until `kill`. Resolves once the helper found the browser at local UDP port `port`,
 * which has to run in this person's Windows session; rejects otherwise.
 * @param {{dir: string, port: number, onPcm: (b: Buffer) => void, onApps: (apps: object[]) => void}} o
 *   `onPcm`: 20 ms of 48 kHz stereo s16le, or nothing once as it falls silent
 * @returns `up` resolves with the first capture that runs; `exited` once the helper ended, by itself
 *   too when none does
 */
export async function winSound({ dir, port, onPcm, onApps }) {
  const h = await startHelper(dir, 'sound')
  let procs = []
  let sessions = []
  let want = null
  let browser = 0
  let plan = ''
  let told = ''
  const names = new Map()
  const asked = new Set()
  const update = () => {
    if (!want || !procs.length) return
    const now = { procs, sessions, out: want.out, browser: want.voices ? browser : 0 }
    const { exclude, pids, lost } = planCapture(now)
    const key = `${exclude} ${pids}`
    if (key !== plan) {
      plan = key
      const b = Buffer.alloc(1 + pids.length * 4)
      b[0] = Number(exclude)
      pids.forEach((pid, i) => b.writeInt32LE(pid, 1 + i * 4))
      h.send(T.CAPTURE, b)
    }
    const apps = soundApps({ ...now, lost, names })
    for (const { exe, pid } of apps) {
      if (asked.has(exe)) continue
      asked.add(exe)
      const b = Buffer.alloc(4)
      b.writeInt32LE(pid)
      h.send(T.NAME, b)
    }
    const list = apps.map(({ pid, ...app }) => app) // eslint-disable-line no-unused-vars
    const text = JSON.stringify(list)
    if (text !== told) onApps(list)
    told = text
  }
  const rows = (b) => b.toString('utf8').split('\n').filter(Boolean)
  h.on(T.PCM, onPcm)
  h.on(T.PROCS, (b) => {
    procs = rows(b).map((l) => {
      const [, pid, parent, exe] = /^(\d+) (\d+) (.*)$/.exec(l) ?? []
      return { pid: Number(pid), parent: Number(parent), exe }
    })
    update()
  })
  h.on(T.SESSIONS, (b) => {
    sessions = rows(b).map((l) => {
      const [pid, loud, system] = l.split(' ').map(Number)
      return { pid, loud: !!loud, system: !!system }
    })
    update()
  })
  h.on(T.NAMED, (b) => {
    const exe = procs.find((p) => p.pid === b.readInt32LE(0))?.exe
    // From the program's own file: one line, and no longer than a list shows.
    const name = b.toString('utf8', 4).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 60)
    if (exe && name) names.set(exe, name)
    update()
  })
  const owned = h.next(T.OWNED)
  const at = Buffer.alloc(2)
  at.writeUInt16LE(port)
  h.send(T.OWNER, at)
  browser = (await Promise.race([owned, h.exited.then(() => null)]))?.readInt32LE(2) ?? 0
  if (!browser) {
    h.quit()
    throw new Error(h.error() || 'no browser of this Windows session has that connection')
  }
  // A capture that could not start, or stopped: the next one starts from the plan as it is then.
  let retry = null
  let fails = []
  h.on(T.ERROR, (b) => {
    process.stderr.write(`sound: ${b.toString('utf8').slice(0, 200)}\n`)
    fails = [...fails.filter((at) => performance.now() - at < FAILS_MS), performance.now()]
    if (fails.length >= FAILS) return h.quit()
    retry ??= setTimeout(() => {
      retry = null
      plan = ''
      update()
    }, RETRY_MS)
  })
  return {
    up: h.next(T.UP),
    set(next) {
      want = next
      update()
    },
    exited: h.exited,
    kill() {
      clearTimeout(retry)
      h.quit()
      return Promise.race([h.exited, new Promise((r) => setTimeout(r, 4000))])
    },
  }
}

/** A tone at each ear, 440 Hz left and 660 Hz right, in place of a computer's sound, for the tests:
 *  each request goes to `write`, and two programs seem to play. */
export async function fakeSound({ onPcm, onApps }, write) {
  let n = 0
  const timer = setInterval(() => {
    for (const due = Math.floor((performance.now() - began) / 20); n < due; n++) {
      const b = Buffer.alloc(3840)
      for (let i = 0; i < 960; i++) {
        const at = ((n * 960 + i) * 2 * Math.PI) / 48000
        b.writeInt16LE(Math.round(6000 * Math.sin(440 * at)), i * 4)
        b.writeInt16LE(Math.round(6000 * Math.sin(660 * at)), i * 4 + 2)
      }
      onPcm(b)
    }
  }, 10)
  const began = performance.now()
  return {
    set({ out, voices }) {
      write(`sound ${JSON.stringify({ out: [...out], voices })}`)
      const app = (exe, name) => ({ exe, name, loud: true, left: out.has(exe) ? 'you' : '' })
      onApps([app('discord.exe', 'Discord'), app('osu!.exe', 'osu!')])
    },
    up: new Promise((r) => setTimeout(r, 1500)), // about what compiling the real one takes
    exited: new Promise(() => {}),
    async kill() {
      clearInterval(timer)
      write('sound end')
    },
  }
}
