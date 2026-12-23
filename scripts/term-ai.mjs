// `urletc ai`, and Open AI chat in the tray: the app's AI chat in a browser window of its own,
// with the browser extension (extension/, ARCHITECTURE 4.6) already in it.
//
// Chrome and Edge on Windows install an extension from outside only when their store lists it,
// so no program can add this one to the person's own browser. A browser started with a profile
// folder of its own takes it over the debugging pipe (Extensions.loadUnpacked), which only this
// process holds: no port is opened. That profile starts signed in nowhere, so what is asked
// reaches no account, and the person's own browser, tabs and history are left alone. The
// extension lasts as long as the browser runs, so it is loaded at each start, and the browser
// closes when this process ends.

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sys32 } from './term-win.mjs'

const WIN = process.platform === 'win32'
const LOAD_MS = 120_000 // a first start on a small computer takes most of a minute

/** The extension's files as {path: base64}, without its documentation: carried inside the
 *  single file, read from extension/ in a checkout. */
export function extensionFiles(dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension')) {
  const out = {}
  for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!f.isFile() || f.name.endsWith('.md')) continue
    const file = path.join(f.parentPath, f.name)
    const bytes = readFileSync(file)
    // CRLF from a Windows checkout is folded, so the single file is the same built anywhere.
    out[path.relative(dir, file).split(path.sep).join('/')] = (f.name.endsWith('.png') ? bytes : Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n'))).toString('base64')
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)))
}

/** A program's path in reg.exe's listing of its App Paths key, or null. */
export const appPath = (listing) => /REG_(?:EXPAND_)?SZ\s+"?([^"\r\n]+\.exe)"?\s*$/im.exec(String(listing ?? ''))?.[1] ?? null

/** Chrome, else Edge, else Chromium, as a path; URLETC_BROWSER names another. */
export function findBrowser(env = process.env) {
  if (env.URLETC_BROWSER) return env.URLETC_BROWSER
  if (WIN) {
    for (const exe of ['chrome.exe', 'msedge.exe'])
      for (const hive of ['HKLM', 'HKCU']) {
        const key = `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`
        const file = appPath(spawnSync(sys32('reg.exe'), ['query', key, '/ve'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).stdout)
        if (file && existsSync(file)) return file
      }
    return null
  }
  if (process.platform === 'darwin')
    return ['Google Chrome', 'Microsoft Edge', 'Chromium'].map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`).find((f) => existsSync(f)) ?? null
  const dirs = String(env.PATH ?? '').split(path.delimiter)
  for (const n of ['google-chrome', 'google-chrome-stable', 'microsoft-edge', 'chromium', 'chromium-browser'])
    for (const d of dirs) if (d && existsSync(path.join(d, n))) return path.join(d, n)
  return null
}

/** The browser's debugging commands over fds 3 and 4: JSON messages ended by a zero byte. */
function debugging(child) {
  const [out, input] = [child.stdio[3], child.stdio[4]]
  const waiting = new Map()
  let last = 0
  let rest = Buffer.alloc(0)
  input.on('data', (b) => {
    rest = Buffer.concat([rest, b])
    for (let end; (end = rest.indexOf(0)) >= 0; rest = rest.subarray(end + 1)) {
      const m = JSON.parse(rest.toString('utf8', 0, end))
      const w = waiting.get(m.id)
      waiting.delete(m.id)
      if (m.error) w?.reject(new Error(m.error.message))
      else w?.resolve(m.result)
    }
  })
  // The browser closing breaks both pipes; its exit says so.
  out.on('error', () => {})
  input.on('error', () => {})
  return (method, params = {}) =>
    new Promise((resolve, reject) => {
      waiting.set(++last, { resolve, reject })
      out.write(`${JSON.stringify({ id: last, method, params })}\0`)
    })
}

/**
 * Opens the chat and resolves once its window is closed, or throws with what to tell the
 * person. `link` is where it starts, a room's address included: it goes over the pipe, since a
 * command line can be read by other programs. With the window already open, the browser hands
 * `home` to it as a new tab and this resolves at once.
 */
export async function openAiChat({ dir, files, home, link, browser = findBrowser() }) {
  if (!browser) throw new Error('Chrome or Edge was not found on this computer.')
  // Named by its content: a window already open may be running the one of an earlier version.
  const extension = path.join(dir, `extension-${createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 12)}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(extension, ...name.split('/'))
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, Buffer.from(text, 'base64'))
  }
  const running = spawn(
    browser,
    [
      `--user-data-dir=${path.join(dir, 'profile')}`,
      '--remote-debugging-pipe',
      '--enable-unsafe-extension-debugging',
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-crash-restore-bubble',
      home,
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  )
  const ended = new Promise((resolve, reject) => {
    running.on('error', (e) => reject(new Error(`The browser did not start: ${e.message}`)))
    running.on('exit', () => resolve('ended'))
  })
  const cdp = debugging(running)
  const setUp = async () => {
    await cdp('Extensions.loadUnpacked', { path: extension })
    // An answer means this browser holds the profile, so no window runs an earlier version's.
    for (const name of readdirSync(dir)) {
      if (/^extension-[0-9a-f]{12}$/.test(name) && name !== path.basename(extension)) rmSync(path.join(dir, name), { recursive: true, force: true })
    }
    // The extension reaches only pages opened after it, so the first tab gives way to another.
    const first = (await cdp('Target.getTargets')).targetInfos.filter((t) => t.type === 'page')
    await cdp('Target.createTarget', { url: link })
    for (const { targetId } of first) await cdp('Target.closeTarget', { targetId })
  }
  let timer
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('The browser did not answer in time.')), LOAD_MS)))
  try {
    await Promise.race([setUp(), ended, late])
  } catch (e) {
    running.kill()
    throw new Error(/wasn't found|not allowed|not available/i.test(e.message) ? `This browser is too old for the AI chat window: update ${path.basename(browser)}.` : e.message)
  } finally {
    clearTimeout(timer)
  }
  await ended
}
