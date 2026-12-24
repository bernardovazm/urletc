// The browser that answers the AI chat for this computer's room (term-answers.mjs): the
// extension (extension/, ARCHITECTURE 4.6) in a Chrome or Edge the agent starts itself.
//
// Chrome and Edge on Windows install an extension from outside only when their store lists it,
// so no program can add this one to the person's own browser. A browser started with a profile
// folder of its own takes it over the debugging pipe (Extensions.loadUnpacked), which only this
// process holds: no port is opened. That profile starts signed in nowhere, so what is asked
// reaches no account, and the person's own browser, tabs and history are left alone. Its window
// stays minimized unless a site needs the person (show), and the browser runs only while it is
// used: it takes a few hundred megabytes.

import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sys32 } from './term-win.mjs'

const WIN = process.platform === 'win32'
const LOAD_MS = 120_000 // a first start on a small computer takes most of a minute
const IDLE_MS = 10 * 60_000
const MAX_CHATS = 6 // tabs kept, one per device and site
const HERE = path.dirname(fileURLToPath(import.meta.url))

/** The extension's files as {path: base64}, without its documentation: carried inside the
 *  single file, read from extension/ in a checkout. */
export function extensionFiles(dir = path.join(HERE, '..', 'extension')) {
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

/** The extension as the app loads it: its worker also takes questions from this process. */
export function appExtension() {
  const files = extensionFiles()
  const worker = readFileSync(path.join(HERE, 'term-ai-worker.js'), 'utf8').replace(/\r\n/g, '\n')
  return { ...files, 'background.js': Buffer.concat([Buffer.from(files['background.js'], 'base64'), Buffer.from(`\n${worker}`)]).toString('base64') }
}

/** A program's path in reg.exe's listing of its App Paths key, or null. */
export const appPath = (listing) => /REG_(?:EXPAND_)?SZ\s+"?([^"\r\n]+\.exe)"?\s*$/im.exec(String(listing ?? ''))?.[1] ?? null

const registered = (key) => new Promise((resolve) => execFile(sys32('reg.exe'), ['query', key, '/ve'], { windowsHide: true, timeout: 5000 }, (_, out) => resolve(appPath(out))))

/** Whether a program is a snap or Ubuntu's script that starts one: a snap can use no folder whose
 *  name starts with a dot, where the profile and the extension are. */
function isSnap(file) {
  try {
    return path.basename(realpathSync(file)) === 'snap' || (statSync(file).size < 65_536 && readFileSync(file, 'utf8').includes('/snap/bin/'))
  } catch {
    return true
  }
}

/** Chrome, else Edge, else Chromium, as a path, or null where there is none to use or it could
 *  show no window; URLETC_BROWSER names another. */
export async function findBrowser(env = process.env) {
  if (env.URLETC_BROWSER) return env.URLETC_BROWSER
  if (WIN) {
    for (const exe of ['chrome.exe', 'msedge.exe'])
      for (const hive of ['HKLM', 'HKCU']) {
        const file = await registered(`${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`)
        if (file && existsSync(file)) return file
      }
    return null
  }
  // As root these browsers start only without their sandbox.
  if (!(env.DISPLAY || env.WAYLAND_DISPLAY) || process.getuid() === 0) return null
  const dirs = String(env.PATH ?? '').split(path.delimiter)
  for (const n of ['google-chrome', 'google-chrome-stable', 'microsoft-edge', 'chromium', 'chromium-browser'])
    for (const d of dirs) if (d && existsSync(path.join(d, n)) && !isSnap(path.join(d, n))) return path.join(d, n)
  return null
}

/** The browser's name as people know it. */
export const browserName = (file) =>
  /edge/i.test(path.basename(file)) ? 'Edge' : /chromium/i.test(path.basename(file)) ? 'Chromium' : /chrome/i.test(path.basename(file)) ? 'Chrome' : path.basename(file)

/** The browser's debugging commands over fds 3 and 4: JSON messages ended by a zero byte.
 *  `hear` gets its events. */
function debugging(child, hear) {
  const [out, input] = [child.stdio[3], child.stdio[4]]
  const waiting = new Map()
  let last = 0
  let parts = []
  input.on('data', (b) => {
    for (let end; (end = b.indexOf(0)) >= 0; b = b.subarray(end + 1)) {
      const m = JSON.parse(Buffer.concat([...parts, b.subarray(0, end)]).toString('utf8'))
      parts = []
      if (!m.id) {
        hear(m)
        continue
      }
      const w = waiting.get(m.id)
      waiting.delete(m.id)
      if (m.error) w?.reject(new Error(m.error.message))
      else w?.resolve(m.result)
    }
    if (b.length) parts.push(b)
  })
  // The browser closing breaks both pipes; its exit says so.
  out.on('error', () => {})
  input.on('error', () => {})
  return (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      waiting.set(++last, { resolve, reject })
      out.write(`${JSON.stringify({ id: last, method, params, ...(sessionId ? { sessionId } : {}) })}\0`)
    })
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms))

/** Writes the extension where the browser loads it from, named by its content; the copies of
 *  earlier versions go. */
function unpack(dir, files) {
  const extension = path.join(dir, `extension-${createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 12)}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const name of readdirSync(dir))
    if (/^extension-[0-9a-f]{12}$/.test(name) && name !== path.basename(extension)) rmSync(path.join(dir, name), { recursive: true, force: true })
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(extension, ...name.split('/'))
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, Buffer.from(text, 'base64'))
  }
  return extension
}

/**
 * A browser that asks chat sites, started when it is first needed and closed after `idle` ms
 * without a question. `ask` puts a question to `site` in the chat of `chat` (a device), and
 * `hear` gets what extension/background.js tells a page: opened, sent, text, then done or error.
 * `over` asks in a browser started anew, with nothing left of what sites kept in the last one.
 * `key` names the question for stop, and for left, when nobody waits for it any more. `env` gives
 * the environment it starts with.
 */
export function chatBrowser({ dir, files, browser, idle = IDLE_MS, env = () => process.env }) {
  // The browser in use: {ready, a promise of how to reach its worker; hearing, who waits for its
  // answers; gone, once its process has ended}. One that is closing is no longer it.
  let now = null

  const rest = (me) => {
    clearTimeout(me.timer)
    me.timer = setTimeout(() => (me.hearing.size ? rest(me) : void shut(me)), idle)
    me.timer.unref()
  }

  /** Ends a browser, one still starting at once. */
  function shut(me) {
    if (now === me) now = null
    if (!me.closing) {
      me.closing = true
      clearTimeout(me.timer)
      const { child } = me
      if (!child) me.end('The browser was not needed any more.')
      else {
        if (me.say) void me.say('Browser.close').catch(() => {})
        else child.kill()
        void Promise.race([me.gone, pause(me.say ? 5000 : 2000)]).then(() => child.kill('SIGKILL'))
      }
    }
    return me.gone
  }

  async function open(me) {
    if (me.closing) throw new Error('The browser was not needed any more.')
    const extension = unpack(dir, files)
    const child = spawn(
      browser,
      [
        `--user-data-dir=${path.join(dir, 'profile')}`,
        '--remote-debugging-pipe',
        '--enable-unsafe-extension-debugging',
        '--no-startup-window',
        '--no-first-run',
        '--no-default-browser-check',
        '--hide-crash-restore-bubble',
      ],
      { env: env(), stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
    )
    me.child = child
    child.on('error', (e) => me.end(`The browser did not start: ${e.message}`))
    child.on('exit', () => me.end('The browser closed.'))
    let session = ''
    const cdp = debugging(child, (m) => {
      if (m.sessionId !== session) return
      if (m.method === 'Runtime.bindingCalled') {
        const ev = JSON.parse(m.params.payload)
        const hear = me.hearing.get(ev.key)
        if (ev.ev === 'done' || ev.ev === 'error') me.hearing.delete(ev.key)
        rest(me)
        hear?.(ev)
      } else if (m.method === 'Inspector.targetCrashed' || m.method === 'Inspector.detached') void shut(me)
    })
    const setUp = async () => {
      const { id } = await cdp('Extensions.loadUnpacked', { path: extension })
      for (;;) {
        const { targetInfos } = await cdp('Target.getTargets')
        const worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${id}/`))
        if (worker) {
          session = (await cdp('Target.attachToTarget', { targetId: worker.targetId, flatten: true })).sessionId
          break
        }
        await pause(100)
      }
      await cdp('Runtime.enable', {}, session)
      await cdp('Runtime.addBinding', { name: 'urletcTell' }, session)
      while ((await cdp('Runtime.evaluate', { expression: 'typeof urletc' }, session)).result.value !== 'function') await pause(100)
    }
    let late
    try {
      await Promise.race([setUp(), me.ended, new Promise((_, reject) => (late = setTimeout(() => reject(new Error('The browser did not answer in time.')), LOAD_MS)))])
    } finally {
      clearTimeout(late)
    }
    me.say = cdp
    rest(me)
    return (m) => cdp('Runtime.evaluate', { expression: `urletc(${JSON.stringify(m)})` }, session)
  }

  /** The browser in use, started if there is none. Two on one profile folder hand over to each
   *  other, so one that is closing is waited for. */
  let last = Promise.resolve()
  function start(over = false) {
    if (now) return now
    const me = { hearing: new Map(), chats: [], child: null, say: null, closing: false, timer: null, ready: null, gone: null, ended: null, end: null }
    now = me
    let done
    me.gone = new Promise((r) => (done = r))
    me.ended = new Promise((_, reject) => {
      me.end = (why) => {
        if (now === me) now = null
        me.closing = true
        clearTimeout(me.timer)
        done()
        reject(new Error(why))
        const waiting = [...me.hearing.values()]
        me.hearing.clear()
        for (const hear of waiting) hear({ ev: 'error', code: me.say ? 'closed' : 'browser' })
      }
    })
    me.ended.catch(() => {})
    // Windows lets go of a closed browser's files a moment after it ended.
    const before = over ? last.then(() => rm(path.join(dir, 'profile'), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })) : last
    last = Promise.allSettled([before, me.gone])
    me.ready = before.then(() => open(me))
    me.ready.catch((e) => {
      if (!me.closing) process.stderr.write(`AI chat: ${e.message}\n`)
      void shut(me)
    })
    return me
  }
  const tell = (me, m) => me.ready.then((say) => say(m))
  const quietly = (m) => void (now && tell(now, m).catch(() => {}))
  /** Counts a chat as the one used last. Past MAX_CHATS the one unused for longest is closed. */
  const use = (me, say, chat) => {
    me.chats = [...me.chats.filter((c) => c !== chat), chat]
    if (me.chats.length > MAX_CHATS) void say({ op: 'forget', chat: me.chats.shift() }).catch(() => {})
  }

  return {
    /** Starts the browser ahead of a question, with `site`, if given, open for `chat`. */
    warm(chat, site) {
      const me = start()
      if (site)
        void me.ready
          .then((say) => {
            rest(me)
            use(me, say, chat)
            return say({ op: 'open', chat, site })
          })
          .catch(() => {})
    },
    ask({ key, chat, site, fresh, over, prompt, images }, hear) {
      if (over && now) {
        // Not under another device's question.
        if (now.hearing.size) return hear({ ev: 'error', code: 'full' })
        void shut(now)
      }
      const me = start(over)
      me.hearing.set(key, hear)
      me.ready
        .then((say) => {
          if (!me.hearing.has(key)) return
          use(me, say, chat)
          return say({ op: 'ask', key, chat, site, fresh, prompt, images })
        })
        .catch(() => me.hearing.delete(key) && hear({ ev: 'error', code: me.say ? 'closed' : 'browser' }))
    },
    stop(key) {
      const hear = !now?.say && now?.hearing.get(key)
      if (!hear) return quietly({ op: 'stop', key })
      // Its browser is still starting: nothing was asked yet.
      now.hearing.delete(key)
      hear({ ev: 'done', text: '' })
    },
    left(key) {
      now?.hearing.delete(key)
      quietly({ op: 'left', key })
    },
    /** Brings a chat's window to the front, when the browser runs and has that chat. */
    show: (chat, site) => quietly({ op: 'show', chat, site }),
    async close() {
      if (now) void shut(now)
      await last
    },
  }
}
