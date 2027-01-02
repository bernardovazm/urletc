// The urletc program on a Linux desktop (ARCHITECTURE section 5.8): its icon, notices and windows,
// its entry in the applications menu and the one that starts it with the session. The counterpart
// of scripts/term-win.mjs and scripts/term-tray.cs, with the same lines between icon and agent,
// but inside the agent, over the session bus (scripts/term-dbus.mjs):
//   - The icon is a StatusNotifierItem with a com.canonical.dbusmenu menu, as Ubuntu's GNOME, KDE,
//     Xfce, Cinnamon and MATE show. Opening urletc again shows the same menu as a window, the way
//     to it where nothing shows icons (GNOME as Fedora and Debian ship it).
//   - Notices go to org.freedesktop.Notifications. A device waiting to be allowed is one that
//     stays, with Allow and Deny, and the menu has both too, since a notice can be swallowed (do
//     not disturb) or closed.
//   - Windows are zenity's or kdialog's, whichever the desktop came with. Every account can read a
//     command line, so a room code, a link or the password reaches them on standard input or in a
//     private file, never as an argument.
// Any program of this account can press the menu and send signals over the same bus. A press
// counts only from a program that no device's shell or command started (`fromDevice`, from the pid
// the bus daemon gives for the caller's connection), and an answer on a notice only from who owns
// the notification service, when no device's program does. A program that left its session and
// dropped its marker, or one clicking on an X11 display, is not told apart from the person.

import { execFile, spawn, spawnSync } from 'node:child_process'
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { inflateSync } from 'node:zlib'
import { sessionBus, sessionSockets, v } from './term-dbus.mjs'
import { ALLOW_AFTER_MS } from './term-asks.mjs'
import { TEXTS, fill, linuxLang, question } from './term-texts.mjs'

// ---------- the desktop session ----------

/** What names a desktop session: `start` hands these to an agent that runs already, which may
 *  have been started from another one, or over ssh from none. */
const SESSION = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_TYPE', 'LANGUAGE', 'LC_ALL', 'LC_MESSAGES', 'LANG']
export const sessionEnv = (env = process.env) => Object.fromEntries(SESSION.filter((k) => typeof env?.[k] === 'string' && env[k]).map((k) => [k, env[k]]))
/** This process's environment, in the desktop session `env` names. */
export const inSession = (env) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !SESSION.includes(k))), ...sessionEnv(env) })

/** Whether the person here is at a desktop: a session bus, and a display for windows, which a
 *  login over ssh can bring along from another computer. */
export const desktop = (env = process.env) => !!(env.DISPLAY || env.WAYLAND_DISPLAY) && !env.SSH_CONNECTION && sessionSockets(env).length > 0

const executable = (name, env) => {
  for (const dir of (env.PATH || '/usr/local/bin:/usr/bin:/bin').split(':')) {
    const file = path.join(dir || '.', name)
    try {
      accessSync(file, constants.X_OK)
      return file
    } catch {
      /* the next one */
    }
  }
  return ''
}

// ---------- notices ----------

const NOTICES = 'org.freedesktop.Notifications'
const notifier = (bus, member, signature, body) => bus.call({ destination: NOTICES, path: '/org/freedesktop/Notifications', interface: NOTICES, member, signature, body, timeout: 10_000 })
const notify = (bus, body) => notifier(bus, 'Notify', 'susssasa{sv}i', body)

// ---------- windows ----------

const shown = new Set() // the programs whose windows are open
/** A program's exit code and output, with `input` on its standard input; code -1 when it did not
 *  start or was ended. */
function run(file, args, env, input = '') {
  let child
  const done = new Promise((resolve) => {
    child = execFile(file, args, { env, encoding: 'utf8', maxBuffer: 1 << 20 }, (e, out, err) => {
      shown.delete(child)
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : -1) : 0, out, err })
    })
    shown.add(child)
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
  return { done, child }
}

/** `env` for the program of a window, which reads its arguments in the charset of the session's
 *  language. Where one of the languages it names is not installed, or that is C, zenity opens
 *  nothing for a text with an accent in it. */
function inUtf8(env) {
  const r = spawnSync('locale', ['charmap'], { env, encoding: 'utf8', timeout: 2000 })
  // What is not installed is an error on its second output, beside the charset of the rest.
  return r.status === 0 && (r.stderr || r.stdout.trim() !== 'UTF-8') ? { ...env, LC_ALL: 'C.UTF-8' } : env
}

/**
 * The windows of the program found on this desktop, or null when there is none:
 *   question(text, yes, no) -> {answer: Promise<'yes'|'no'|'unavailable'>, close()}
 *   entry(title, text, value, ok, cancel) -> Promise<string|null>
 *   text(title, text, close, copy) -> Promise<whether Copy was pressed, where there is one>, with
 *     text on standard input or in a private file
 *   list(title, text, rows, ok, cancel) -> Promise<the first field of the row picked, or null>
 */
export function windows(env = process.env, dir = os.tmpdir()) {
  const kde = /\bKDE\b/i.test(env.XDG_CURRENT_DESKTOP ?? '')
  const names = kde ? ['kdialog', 'zenity'] : ['zenity', 'kdialog']
  const name = names.find((n) => executable(n, env))
  if (!name) return null
  const file = executable(name, env)
  env = inUtf8(env)
  const line = (r) => (r.code === 0 ? r.out.replace(/\n$/, '') : null)
  // Both end with 1 for No and zenity also when it cannot open the display, which is no answer.
  const answer = (r) => (r.code === 0 ? 'yes' : r.code === 1 && !/display/i.test(r.err) ? 'no' : 'unavailable')
  const question = (args) => {
    const { done, child } = run(file, args, env)
    return { answer: done.then(answer), close: () => child.kill() }
  }
  if (name === 'zenity')
    return {
      question: (text, yes, no) => question(['--question', '--title=urletc', `--text=${text}`, '--no-markup', `--ok-label=${yes}`, `--cancel-label=${no}`, '--default-cancel', '--width=420']),
      entry: async (title, text, value, ok, cancel) =>
        line(await run(file, ['--entry', `--title=${title}`, `--text=${text}`, `--entry-text=${value}`, `--ok-label=${ok}`, `--cancel-label=${cancel}`, '--width=420'], env).done),
      // zenity has two buttons here whatever is asked of it.
      text: async (title, text, close, copy = '') =>
        (await run(file, ['--text-info', `--title=${title}`, `--ok-label=${copy || close}`, ...(copy ? [`--cancel-label=${close}`] : []), '--width=560', '--height=440'], env, text).done).code === 0 && !!copy,
      list: async (title, text, rows, ok, cancel) =>
        line(
          await run(
            file,
            ['--list', `--title=${title}`, `--text=${text}`, '--column=id', '--column=text', '--hide-column=1', '--print-column=1', '--hide-header', `--ok-label=${ok}`, `--cancel-label=${cancel}`, '--width=440', '--height=560', ...rows.flat()],
            env,
          ).done,
        ),
    }
  return {
    question: (text, yes, no) => question(['--title', 'urletc', '--warningyesno', text, '--yes-label', yes, '--no-label', no]),
    entry: async (title, text, value) => line(await run(file, ['--title', title, '--inputbox', text, value], env).done),
    text: async (title, text) => {
      const private_ = path.join(dir, `window-${randomBytes(6).toString('hex')}`)
      writeFileSync(private_, text, { mode: 0o600, flag: 'wx' })
      await run(file, ['--title', title, '--textbox', private_, '560', '440'], env).done
      unlinkSync(private_)
      return false
    },
    list: async (title, text, rows) => line(await run(file, ['--title', title, '--menu', text, ...rows.flat()], env).done),
  }
}

/** Puts `text` on the clipboard with whatever this desktop has for it; resolves to whether it did. */
async function toClipboard(text, env) {
  // --sensitive keeps it out of a clipboard's history; an earlier wl-copy ends at it.
  const tools = [...(env.WAYLAND_DISPLAY ? [['wl-copy', '--sensitive'], ['wl-copy']] : []), ...(env.DISPLAY ? [['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input']] : [])]
  for (const [name, ...args] of tools) {
    const file = executable(name, env)
    if (!file) continue
    const ok = await new Promise((resolve) => {
      // They stay behind to serve the clipboard, so no pipe of theirs is waited for.
      const child = spawn(file, args, { env, stdio: ['pipe', 'ignore', 'ignore'], detached: true })
      child.on('error', () => resolve(false))
      child.on('exit', (code) => resolve(code === 0))
      child.stdin.on('error', () => {})
      child.stdin.end(text)
      child.unref()
    })
    if (ok) return true
  }
  return false
}

// The reasons rootEquivalence gives (urletc.mjs), in Brazilian Portuguese and Spanish.
const WHY = [
  [/^this account is root$/, { pt: () => 'esta conta é o root', es: () => 'esta cuenta es root' }],
  [/^sudo works without a password right now$/, { pt: () => 'o sudo funciona sem senha agora', es: () => 'sudo funciona sin contraseña ahora mismo' }],
  [/^the account is in the (.+) group$/, { pt: (g) => `a conta está no grupo ${g}`, es: (g) => `la cuenta está en el grupo ${g}` }],
  [/^the account is in the (.+) groups$/, { pt: (g) => `a conta está nos grupos ${g}`, es: (g) => `la cuenta está en los grupos ${g}` }],
]
/** {en, pt, es} for ask(): `english` is rootQuestion's text for `why` and `act`. */
export function questionTexts(why, act, english) {
  const [re, words] = WHY.find(([re]) => re.test(why)) ?? []
  const named = re?.exec(why)[1]
  return question(english, words && { pt: words.pt(named), es: words.es(named) }, act)
}

/** Asks `texts` ({en, pt, es}) with Yes and No, No the default; resolves to 'yes', 'no', or
 *  'unavailable' when no window could be shown. */
export function ask(texts, env = process.env) {
  const lang = linuxLang(env)
  const w = desktop(env) ? windows(inSession(env)) : null
  if (!w) return Promise.resolve('unavailable')
  const t = texts[lang] ? TEXTS[lang] : TEXTS.en
  return w.question(texts[lang] ?? texts.en, t.Yes, t.No).answer
}

/** Shows `text`, what a start with no terminal to write to had to say: a window, or a notice where
 *  nothing shows windows. Resolves once it was closed, or sent. */
export async function tell(text, env = process.env) {
  const w = windows(env)
  if (w) return void (await w.text('urletc', text, TEXTS[linuxLang(env)].Close))
  const bus = await sessionBus(env)
  await notify(bus, ['urletc', 0, '', 'urletc', text, [], {}, -1]).finally(() => bus.close())
}

// ---------- entries in the applications menu and at session start ----------

const home = (name, ...rest) => path.join(process.env[name] || path.join(os.homedir(), ...rest))
const dataDir = () => path.join(home('XDG_DATA_HOME', '.local', 'share'), 'urletc')
export const autostartDir = () => path.join(home('XDG_CONFIG_HOME', '.config'), 'autostart')
export const autostartFile = () => path.join(autostartDir(), 'urletc.desktop')
const launcherFile = () => path.join(home('XDG_DATA_HOME', '.local', 'share'), 'applications', 'urletc.desktop')
/** The persistence report's label for the entry Start with the computer writes. */
export const OWN_RUN_LABEL = '~/.config/autostart/urletc.desktop (Start with the computer)'

const read = (file) => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}
/** Writes a whole file or none of it: the old one is what starts until the new one is there. */
function put(file, content, mode = 0o644) {
  mkdirSync(path.dirname(file), { recursive: true })
  const next = `${file}.${process.pid}`
  writeFileSync(next, content, { mode })
  renameSync(next, file)
}

/** An argument of a desktop entry's Exec line. One with anything beyond plain path characters goes
 *  in double quotes, with ", `, $ and \ escaped inside, every backslash doubled again as in any
 *  string of such a file, and % doubled. */
export const execArg = (a) => (/^[\w./+:@,-]+$/.test(a) ? a : `"${String(a).replace(/["`$\\]/g, '\\$&').replace(/\\/g, '\\\\').replace(/%/g, '%%')}"`)
const COMMENT = {
  en: "This computer's terminal and AI chat, for your other devices",
  pt: 'O terminal e o chat com IA deste computador, para os seus outros dispositivos',
  es: 'La terminal y el chat con IA de este equipo, para tus otros dispositivos',
}
/** A desktop entry that runs `argv`. */
export const desktopEntry = (argv, icon = '') =>
  [
    '[Desktop Entry]',
    'Type=Application',
    'Name=urletc',
    `Comment=${COMMENT.en}`,
    `Comment[pt_BR]=${COMMENT.pt}`,
    `Comment[es]=${COMMENT.es}`,
    `Exec=${argv.map(execArg).join(' ')}`,
    ...(icon ? [`Icon=${icon.replace(/\\/g, '\\\\')}`] : []),
    'Terminal=false',
    'StartupNotify=false',
    'Categories=Network;RemoteAccess;',
    '',
  ].join('\n')
const execLine = (text) => /^Exec=.*$/m.exec(text)?.[0] ?? ''

/** Whether this program starts with the session. */
export const autostartOn = () => {
  const text = read(autostartFile())
  return !!text && !/^Hidden\s*=\s*true\s*$/m.test(text) && !/^X-GNOME-Autostart-enabled\s*=\s*false\s*$/m.test(text)
}
/** Writes or deletes the entry that runs `argv` as the session starts. */
export function setAutostart(on, argv) {
  if (on) put(autostartFile(), desktopEntry(argv, iconFile()))
  else
    try {
      unlinkSync(autostartFile())
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
}
/** Points the entry at `argv` when it is on and runs something else: another copy of this program,
 *  or the Node of before an upgrade. Returns whether it was rewritten. */
export function takeOverAutostart(argv) {
  if (!autostartOn() || execLine(read(autostartFile())) === execLine(desktopEntry(argv))) return false
  setAutostart(true, argv)
  return true
}
/** What the persistence snapshot holds for the entry. */
export const ownRunEntry = async (sha) => {
  const text = read(autostartFile())
  return text ? sha(text) : 'absent'
}

const iconFile = () => (existsSync(path.join(dataDir(), 'urletc.png')) ? path.join(dataDir(), 'urletc.png') : '')
/** The copy of this program the applications menu runs, or ''. */
export const installed = () => (existsSync(path.join(dataDir(), 'urletc.mjs')) ? path.join(dataDir(), 'urletc.mjs') : '')
/**
 * Puts the single file `self` in the applications menu: a copy of it that stays when the download
 * is moved or deleted, its icon, and the entry, which is left alone when it runs that copy already.
 * Returns the copy's path, which is the one to run from then on.
 */
export function install(self, node, ico) {
  const copy = path.join(dataDir(), 'urletc.mjs')
  if (path.resolve(self) !== copy) {
    mkdirSync(dataDir(), { recursive: true })
    const next = `${copy}.${process.pid}`
    copyFileSync(self, next)
    renameSync(next, copy)
  }
  const frames = icoFrames(ico)
  const big = frames.reduce((a, b) => (b.width > a.width ? b : a))
  if (!iconFile()) put(path.join(dataDir(), 'urletc.png'), big.png)
  const entry = desktopEntry([node, copy, 'start', '--window'], iconFile())
  if (execLine(read(launcherFile())) !== execLine(entry)) put(launcherFile(), entry)
  return copy
}

// ---------- the picture ----------

/** An .ico's PNG frames, by their widths. */
function icoFrames(ico) {
  return Array.from({ length: ico.readUInt16LE(4) }, (_, i) => {
    const at = 6 + 16 * i
    const start = ico.readUInt32LE(at + 12)
    return { width: ico[at] || 256, png: ico.subarray(start, start + ico.readUInt32LE(at + 8)) }
  })
}

/** An 8-bit RGB or RGBA PNG, not interlaced, as RGBA: what the frames of scripts/urletc.ico are. */
export function pngPixels(png) {
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  const channels = { 2: 3, 6: 4 }[png[25]]
  if (png[24] !== 8 || !channels || png[28]) throw new Error('a picture of another kind')
  const parts = []
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at)
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(png.subarray(at + 8, at + 8 + length))
    at += length + 12
  }
  const raw = inflateSync(Buffer.concat(parts))
  const row = width * channels
  const out = Buffer.alloc(width * height * 4, 255)
  let above = Buffer.alloc(row)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (row + 1)]
    const line = Buffer.from(raw.subarray(y * (row + 1) + 1, (y + 1) * (row + 1)))
    for (let x = 0; x < row; x++) {
      const a = x < channels ? 0 : line[x - channels]
      const b = above[x]
      const c = x < channels ? 0 : above[x - channels]
      const p = a + b - c
      const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)]
      line[x] += [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter]
    }
    for (let x = 0; x < width; x++) line.copy(out, (y * width + x) * 4, x * channels, (x + 1) * channels)
    above = line
  }
  return { width, height, rgba: out }
}

// 5 by 7 dots, a row a number, for the badge.
const DOTS = {
  '!': [4, 4, 4, 4, 4, 0, 4],
  '+': [0, 4, 4, 31, 4, 4, 0],
  1: [4, 12, 4, 4, 4, 4, 14],
  2: [14, 17, 1, 2, 4, 8, 31],
  3: [31, 2, 4, 2, 1, 17, 14],
  4: [2, 6, 10, 18, 31, 2, 2],
  5: [31, 16, 30, 1, 1, 17, 14],
  6: [6, 8, 16, 30, 17, 17, 14],
  7: [31, 1, 2, 4, 8, 8, 8],
  8: [14, 17, 17, 14, 17, 17, 14],
  9: [14, 17, 17, 15, 1, 2, 12],
}
const INK = [0x10, 0x10, 0x10]
/** The picture as it stands now: grey while terminal access is off, and with a badge at its lower
 *  right, `mark` on a disc of colour `disc`. RGBA. */
export function drawIcon({ width, height, rgba }, grey, mark, disc) {
  const out = Buffer.from(rgba)
  if (grey)
    for (let i = 0; i < out.length; i += 4) {
      out.fill(Math.round(0.299 * out[i] + 0.587 * out[i + 1] + 0.114 * out[i + 2]), i, i + 3)
      out[i + 3] = Math.round(out[i + 3] * 0.6)
    }
  if (!mark) return out
  const size = Math.max(9, Math.floor((5 * width + 4) / 8))
  const [left, top, r] = [width - size, height - size, size / 2]
  const cols = 6 * mark.length - 1
  const dot = Math.min((size * 0.66) / 7, (size * 0.8) / cols)
  const [x0, y0] = [r - (cols * dot) / 2, r - (7 * dot) / 2]
  const inked = (x, y) => {
    const [cx, cy] = [Math.floor((x - x0) / dot), Math.floor((y - y0) / dot)]
    if (cx < 0 || cx >= cols || cy < 0 || cy >= 7 || cx % 6 === 5) return false
    return !!((DOTS[mark[Math.floor(cx / 6)]][cy] >> (4 - (cx % 6))) & 1)
  }
  const N = 4 // samples a side of each pixel
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const at = ((top + y) * width + left + x) * 4
      const sum = [0, 0, 0, 0]
      for (let s = 0; s < N * N; s++) {
        const [px, py] = [x + ((s % N) + 0.5) / N, y + (Math.floor(s / N) + 0.5) / N]
        const far = Math.hypot(px - r, py - r)
        const [c, a] = far > r ? [[...out.subarray(at, at + 3)], out[at + 3]] : [far > r - Math.max(1, size / 14) || inked(px, py) ? INK : disc, 255]
        for (let i = 0; i < 3; i++) sum[i] += c[i] * a
        sum[3] += a
      }
      for (let i = 0; i < 3; i++) out[at + i] = sum[3] ? Math.round(sum[i] / sum[3]) : 0
      out[at + 3] = Math.round(sum[3] / (N * N))
    }
  return out
}
/** RGBA as the ARGB of an IconPixmap, in network byte order. */
const argb = (rgba) => {
  const out = Buffer.alloc(rgba.length)
  for (let i = 0; i < rgba.length; i += 4) out.set([rgba[i + 3], rgba[i], rgba[i + 1], rgba[i + 2]], i)
  return out
}

// ---------- the icon ----------

const WATCHER = 'org.kde.StatusNotifierWatcher'
// Cinnamon opens the menu on a left click only for an item under this path; the others take any.
const ITEM_AT = '/org/ayatana/NotificationItem/urletc'
const MENU_AT = `${ITEM_AT}/Menu`
const AMBER = [0xf5, 0x9e, 0x0b]
const GREEN = [0x22, 0xc5, 0x5e]
const IDLE = [15, 60, 240, 0]

/**
 * The icon, on the session bus `env` names; resolves once it is there, and rejects when there is no
 * such bus. The lines are those of startTray in term-win.mjs, as arrays, with nothing sent before
 * `ready`: `send(fields)` for the agent's, `onLine(fields)` for the icon's. `open(url)` shows a
 * page in the person's browser, and `command` is how this program is run in a terminal. `exited`
 * resolves when the bus closes, as it does with the session: the agent goes on without an icon.
 * One line more than on Windows: `again`, the program was opened a second time.
 */
/**
 * @param {object} o
 * @param {(pid: number) => boolean} [o.fromDevice] whether a device's shell or command started that process
 */
export async function startTray({ dir, icon, onLine, open, command, env = process.env, fromDevice = () => false }) {
  const bus = await sessionBus(env)
  /** Whether the connection `sender` belongs to a device's program, or cannot be told. */
  const byDevice = (sender) =>
    bus.call({ destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', interface: 'org.freedesktop.DBus', member: 'GetConnectionUnixProcessID', signature: 's', body: [sender] }).then(
      ([pid]) => fromDevice(pid),
      () => true,
    )
  const t = TEXTS[linuxLang(env)]
  const childEnv = inSession(env)
  const failed = (e) => void process.stderr.write(`icon: ${e?.message ?? e}\n`)
  const frames = icoFrames(icon)
    .filter((f) => f.width <= 64)
    .map((f) => pngPixels(f.png))
  let s = null // the last state
  let told = null // the last details
  let ended = false
  /** Devices waiting to be allowed, by code. */
  const asks = new Map()

  // ----- windows, one of a kind at a time -----
  const kinds = new Set()
  /** Shows a window and gives what came of it to `then`, once the next of its kind may open.
   *  `instead` is the command that does the same where nothing shows windows. */
  const show = (kind, instead, make, then = () => {}) => {
    if (kinds.has(kind)) return
    const w = windows(childEnv, dir)
    if (!w) return void notice(fill(t.NoDialogs, `${command} ${instead}`))
    kinds.add(kind)
    make(w)
      .finally(() => kinds.delete(kind))
      .then(then)
      .catch(failed)
  }
  const join = (why = '') =>
    show(
      'join',
      'room <code>',
      (w) => w.entry(t.JoinTitle, [why, t.JoinHelp].filter(Boolean).join('\n\n'), '', t.JoinButton, t.Cancel),
      (text) => text?.trim() && onLine(['room', text.trim()]),
    )
  const rename = (why = '') =>
    show(
      'rename',
      'name <name>',
      (w) => w.entry(t.RenameTitle, [why, t.RenameHelp].filter(Boolean).join('\n\n'), s?.name ?? '', t.RenameButton, t.Cancel),
      (text) => text?.trim() && onLine(['name', text.trim()]),
    )
  const confirm = (text, instead, yes) =>
    show(
      'confirm',
      instead,
      (w) => w.question(text, t.Yes, t.No).answer,
      (a) => a === 'yes' && yes(),
    )
  /** Puts `text` on the clipboard, or where nothing here does, in a window to copy it from. */
  const copy = async (title, text) => {
    if (!(await toClipboard(text, childEnv))) show('copy', 'status', (w) => w.text(title, `${text}\n\n${t.CopyByHand}\n`, t.Close))
  }
  const showText = (kind, instead, title, text) =>
    show(
      kind,
      instead,
      (w) => w.text(title, `${text}\n`, t.Close, t.Copy),
      (yes) => yes && copy(title, text),
    )
  const details = () => showText('details', 'status', t.DetailsTitle, detailsText())
  const showPassword = () => showText('password', 'password show', fill(t.PasswordFor, s.name), s.password)
  const copyLink = () => copy(t.CopyLink, s.link)

  const idlePhrase = (minutes) => {
    const hours = minutes >= 60 && minutes % 60 === 0
    const n = hours ? minutes / 60 : minutes
    return `${n} ${hours ? (n === 1 ? t.Hour : t.Hours) : n === 1 ? t.Minute : t.Minutes}`
  }
  const idleText = (minutes) => (minutes ? fill(t.After, idlePhrase(minutes)) : t.Never)
  function detailsText() {
    const d = told
    const list = (codes) => codes.join(', ').toUpperCase() || t.None
    // The relays come last: with no room, or nothing that waits in one, none is connected.
    const hint = !s.code || (!s.access && s.ai !== '1') ? (s.code ? t.HintAccessOff : '') : d.relaysOpen === '0' ? t.HintNoRelays : !s.access ? t.HintAccessOff : d.failed !== '0' && d.connected === '0' ? t.HintFailed : ''
    return `${[
      [t.LabelRoom, s.code.toUpperCase() || t.NoRoom],
      [t.LabelName, s.name],
      [t.LabelAgent, d.id],
      [t.TerminalAccess, s.access ? t.On : t.Off],
      [t.AskBefore, s.askForced ? t.AskForced : s.ask ? t.On : t.Off],
      [t.Password, s.password ? t.PasswordOn : t.PasswordOff],
      [t.TurnOffIdle, idleText(s.idle)],
      [t.LabelDevices, list(s.devices)],
      [t.LabelWaiting, list(d.waiting)],
      [t.LabelRelays, fill(t.RelaysValue, d.relaysOpen, d.relays)],
      [t.LabelLocal, d.local ? fill(d.shared ? t.LocalShared : t.LocalKept, d.local) : t.NoAddress],
      [t.LabelPublic, d.public ? t.PublicFound : t.PublicMissing],
      [t.LabelConnections, `${fill(t.ConnectionsValue, d.tried, d.connected, d.failed)}${d.lastFailed ? fill(t.LastFailure, d.lastFailed) : ''}`],
      [t.LabelVersion, d.version || t.None],
    ]
      .map(([label, value]) => `${label}: ${value}`)
      .join('\n')}${hint ? `\n\n${hint}` : ''}`
  }

  // ----- the menu -----
  /** What the menu has now: {id, label, press, check, off, hidden, line, items}, `asks` where the
   *  press may change nothing after all, and `one` in a list of which one is chosen. */
  function menu() {
    const access = s?.access ?? false
    const has = !!s?.password
    const toggle = (name, on) => () => onLine([name, on ? '0' : '1'])
    return [
      ...[...asks].flatMap(([device, a]) => [
        // Not before the question has been there ALLOW_AFTER_MS: it opens over what is being clicked.
        { id: a.id, label: fill(a.ai ? t.AllowDeviceAi : t.AllowDevice, device), off: !a.ready, press: () => answer(device, true) },
        { id: a.id + 1, label: fill(t.DenyDevice, device), press: () => answer(device, false) },
      ]),
      ...(asks.size ? [{ id: 90, line: true }] : []),
      { id: 1, label: s?.code ? fill(t.RoomHeader, s.code.toUpperCase(), s.name) : t.NoRoom, off: true },
      { id: 2, label: t.OpenRoom, off: !s?.roomLink, press: () => Promise.resolve(open(`${s.roomLink}?app`)).catch((e) => problem(t.OpenRoom, e?.message ?? String(e))) },
      { id: 3, label: t.Details, press: () => onLine(['details', '1']) },
      { id: 4, line: true },
      { id: 5, label: t.TerminalAccess, check: access, press: toggle('access', access) },
      {
        id: 6,
        label: s?.askForced ? t.AskForcedItem : t.AskBefore,
        check: s?.ask ?? false,
        asks: !!s?.ask,
        press: () => (s?.ask ? confirm(t.AskOffConfirm, 'ask off', () => onLine(['ask', '0'])) : onLine(['ask', '1'])),
      },
      {
        id: 7,
        label: t.Password,
        items: [
          { id: 71, label: t.RequirePassword, check: has, asks: has, press: () => (has ? confirm(t.PasswordOffConfirm, 'password off', () => onLine(['password', 'off'])) : onLine(['password', 'on'])) },
          { id: 72, label: t.ShowPassword, off: !has, press: showPassword },
          { id: 73, label: t.NewPassword, off: !has, press: () => confirm(t.NewPasswordConfirm, 'password new', () => onLine(['password', 'new'])) },
        ],
      },
      { id: 8, label: t.TurnOffIdle, items: IDLE.map((m, i) => ({ id: 81 + i, label: idleText(m), check: s?.idle === m, one: true, press: () => onLine(['idle', String(m)]) })) },
      { id: 9, label: t.AnswerAi, check: s?.ai === '1', hidden: !s?.ai, press: toggle('ai', s?.ai === '1') },
      { id: 10, label: t.Rename, press: () => rename() },
      { id: 11, label: t.CopyLink, off: !s?.link, press: copyLink },
      { id: 12, label: t.ChangeRoom, press: () => join() },
      { id: 13, label: t.StartWithComputer, check: s?.autostart ?? false, press: toggle('autostart', s?.autostart) },
      { id: 14, line: true },
      { id: 15, label: t.Quit, press: () => onLine(['quit']) },
    ]
  }
  const flat = (items) => items.flatMap((x) => [x, ...flat(x.items ?? [])])
  const find = (id) => flat(menu()).find((x) => x.id === id)
  /** A click on entry `id` from the connection `sender`, which the panel makes for the person. */
  const pressFrom = (sender, id) => void byDevice(sender).then((device) => (device ? onLine(['not-by-hand', 'menu']) : press(id)))
  const press = (id) => {
    const x = find(id)
    if (!x?.press || x.off || x.hidden) return
    // The panel waits for the call this came with to return.
    setImmediate(() => {
      try {
        Promise.resolve(x.press()).catch(failed)
      } catch (e) {
        failed(e)
      }
    })
  }
  const props = (x) =>
    x.line
      ? { type: v('s', 'separator') }
      : {
          label: v('s', x.label.replaceAll('_', '__')),
          ...(x.off ? { enabled: v('b', false) } : {}),
          ...(x.hidden ? { visible: v('b', false) } : {}),
          ...(x.check !== undefined ? { 'toggle-type': v('s', 'checkmark'), 'toggle-state': v('i', x.check ? 1 : 0) } : {}),
          ...(x.items ? { 'children-display': v('s', 'submenu') } : {}),
        }
  const root = () => ({ id: 0, items: menu() })
  const rootProps = { 'children-display': v('s', 'submenu') }
  const some = (all, names) => (names.length ? Object.fromEntries(Object.entries(all).filter(([k]) => names.includes(k))) : all)
  const propsOf = (x, names) => some(x.id ? props(x) : rootProps, names)
  const layout = (x, depth, names) => [x.id, propsOf(x, names), depth === 0 ? [] : (x.items ?? []).map((y) => v('(ia{sv}av)', layout(y, depth - 1, names)))]
  let revision = 1
  const nowhere = () => {
    throw new Error('no such item')
  }
  bus.export(MENU_AT, 'com.canonical.dbusmenu', {
    methods: {
      GetLayout: ['iias', 'u(ia{sv}av)', (id, depth, names) => [revision, layout(id ? (find(id) ?? nowhere()) : root(), depth, names)]],
      GetGroupProperties: ['aias', 'a(ia{sv})', (ids, names) => [root(), ...flat(menu())].filter((x) => !ids.length || ids.includes(x.id)).map((x) => [x.id, propsOf(x, names)])],
      GetProperty: ['is', 'v', (id, name) => propsOf(id ? (find(id) ?? nowhere()) : root(), [name])[name] ?? nowhere()],
      Event: ['isvu', '', (id, type, data, time, m) => void (type === 'clicked' && pressFrom(m.sender, id))],
      EventGroup: ['a(isvu)', 'ai', (events, m) => (events.forEach(([id, type]) => type === 'clicked' && pressFrom(m.sender, id)), [])],
      AboutToShow: ['i', 'b', () => false],
      AboutToShowGroup: ['ai', 'aiai', () => [[], []]],
    },
    props: { Version: ['u', 3], TextDirection: ['s', 'ltr'], Status: ['s', 'normal'], IconThemePath: ['as', []] },
    signals: { LayoutUpdated: 'ui', ItemsPropertiesUpdated: 'a(ia{sv})a(ias)', ItemActivationRequested: 'iu' },
  })
  /** The menu as a window. A check mark pressed there opens it again, as it then stands. */
  let reopen = false
  const menuWindow = () => {
    const mark = (x) => (x.check === undefined ? '' : x.one ? (x.check ? ' ✓' : '') : `: ${x.check ? t.On : t.Off}`)
    const rows = menu()
      .flatMap((x) => (x.items ?? [x]).map((y) => ({ ...y, label: `${x.items ? `${x.label}: ` : ''}${y.label}${mark(y)}` })))
      .filter((x) => x.press && !x.off && !x.hidden)
    show(
      'menu',
      'status',
      // Without the room's code: these are arguments.
      (w) => w.list('urletc', s?.code ? `urletc · ${s.name}` : t.NoRoom, rows.map((x) => [String(x.id), x.label]), t.Choose, t.Close),
      (id) => {
        const x = id && find(Number(id))
        if (!x) return
        reopen = x.check !== undefined && !x.asks
        press(x.id)
      },
    )
  }

  // ----- the icon -----
  const badge = () => {
    if (asks.size) return ['!', AMBER]
    const n = s?.access ? s.devices.length : 0
    return n ? [n > 9 ? '9+' : String(n), GREEN] : ['', null]
  }
  let drawn = { key: '', pixmaps: [] }
  const pixmaps = () => {
    const grey = !!s && !s.access
    const [mark, disc] = badge()
    const key = `${grey} ${mark}`
    if (key !== drawn.key) drawn = { key, pixmaps: frames.map((f) => [f.width, f.height, argb(drawIcon(f, grey, mark, disc))]) }
    return drawn.pixmaps
  }
  const tip = () => {
    if (!s) return 'urletc'
    const room = !s.code ? t.NoRoomTip : `${t.WordRoom} ${s.code.toUpperCase()}`
    const last = !s.code ? [] : [s.access ? fill(t.TipConnected, s.devices.length) : t.TipAccessOff]
    return ['urletc', s.name, room, ...last].join(' · ')
  }
  const item = 'org.kde.StatusNotifierItem'
  const HIDDEN = true // answered, and left out of what the item says it has
  bus.export(ITEM_AT, item, {
    // With Activate named there Ubuntu waits for a second click before it opens the menu. MATE
    // calls it on every left click, and cannot be told to open the menu.
    methods: {
      Activate: ['ii', '', () => void setImmediate(menuWindow), HIDDEN],
      SecondaryActivate: ['ii', '', () => {}, HIDDEN],
      ContextMenu: ['ii', '', () => {}, HIDDEN],
      Scroll: ['is', '', () => {}, HIDDEN],
      ProvideXdgActivationToken: ['s', '', () => {}, HIDDEN],
    },
    props: {
      Category: ['s', 'ApplicationStatus'],
      Id: ['s', 'urletc'],
      Title: ['s', 'urletc'],
      Status: ['s', 'Active'],
      WindowId: ['i', 0],
      IconName: ['s', ''],
      IconPixmap: ['a(iiay)', pixmaps],
      OverlayIconName: ['s', ''],
      OverlayIconPixmap: ['a(iiay)', []],
      AttentionIconName: ['s', ''],
      AttentionIconPixmap: ['a(iiay)', []],
      AttentionMovieName: ['s', ''],
      ToolTip: ['(sa(iiay)ss)', () => ['', [], tip(), '']],
      ItemIsMenu: ['b', true],
      Menu: ['o', MENU_AT],
    },
    signals: { NewTitle: '', NewIcon: '', NewAttentionIcon: '', NewOverlayIcon: '', NewToolTip: '', NewStatus: 's' },
  })
  const watcher = (iface, member, signature, body) => bus.call({ destination: WATCHER, path: '/StatusNotifierWatcher', interface: iface, member, signature, body, timeout: 5000 })
  const register = () => watcher(WATCHER, 'RegisterStatusNotifierItem', 's', [ITEM_AT]).catch(failed)
  /** Whether something on this desktop shows icons. */
  const inPanel = () =>
    watcher('org.freedesktop.DBus.Properties', 'Get', 'ss', [WATCHER, 'IsStatusNotifierHostRegistered']).then(
      ([on]) => on === true,
      () => false,
    )
  // Its owner changes when the panel starts after this program, or again.
  await bus.on({ sender: 'org.freedesktop.DBus', interface: 'org.freedesktop.DBus', member: 'NameOwnerChanged', arg0: WATCHER }, ([, , owner]) => void (owner && register()))
  if (await bus.owner(WATCHER)) await register()

  const refresh = () => {
    revision++
    bus.signal(MENU_AT, 'com.canonical.dbusmenu', 'LayoutUpdated', 'ui', [revision, 0])
    for (const name of ['NewIcon', 'NewToolTip']) bus.signal(ITEM_AT, item, name)
  }

  // ----- notices -----
  const can = notifier(bus, 'GetCapabilities').then(
    ([all]) => all,
    () => null,
  )
  const picture = frames.reduce((a, b) => (b.width > a.width ? b : a))
  /** Shows `text`; resolves to the notice's id, or 0 where nothing shows notices. */
  async function notice(text, actions = [], urgent = false, replaces = 0) {
    const caps = await can
    if (!caps || ended) return 0
    const body = caps.includes('body-markup') ? text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]) : text
    const { width, height, rgba } = picture
    const hints = { urgency: v('y', urgent ? 2 : 1), 'desktop-entry': v('s', 'urletc'), 'image-data': v('(iiibiiay)', [width, height, width * 4, true, 8, 4, rgba]) }
    return notify(bus, ['urletc', replaces, '', 'urletc', body, actions, hints, urgent ? 0 : -1]).then(
      ([id]) => id,
      (e) => (failed(e), 0),
    )
  }
  const problem = (what, why) => void notice(fill(t.NotifyError, what, why))
  const stateNotice = async () => {
    if (!(await inPanel())) return menuWindow()
    void notice(!s.code ? t.NoRoomState : fill(s.access ? t.RoomStateOn : t.RoomStateOff, s.code.toUpperCase(), s.name))
  }
  // Any program on the bus can send a signal, so an answer counts only from who shows the notices;
  // a yes not when a device's program took that name, which is free until a service owns it.
  const fromNotifier = async (m) => m.sender === (await bus.owner(NOTICES))
  await bus.on({ interface: NOTICES, member: 'ActionInvoked' }, async ([id, action], m) => {
    const hit = [...asks].find(([, a]) => a.notice === id)
    if (!hit || (action !== 'allow' && action !== 'deny') || !(await fromNotifier(m))) return
    if (action === 'allow' && (await byDevice(m.sender))) return onLine(['not-by-hand', 'notice'])
    answer(hit[0], action === 'allow')
  })

  // ----- a device waiting to be allowed -----
  let nextAsk = 100
  /** The person's answer: from the notice, the menu or a window. A yes before Allow was offered is
   *  none; the agent would refuse it too. */
  function answer(device, yes) {
    const a = asks.get(device)
    if (!a || (yes && !a.ready)) return
    forget(device)
    onLine(['allow', device, yes ? '1' : '0', a.kind])
  }
  const unnotice = (id) => void notifier(bus, 'CloseNotification', 'u', [id]).catch(() => {})
  function forget(device) {
    const a = asks.get(device)
    if (!a) return
    asks.delete(device)
    a.over = true
    a.window?.close()
    if (a.notice) unnotice(a.notice)
    refresh()
  }
  /** `kind`: what a yes would let it use, terminal, control, sound or ai. Allow is offered once the
   *  question has been there ALLOW_AFTER_MS: the notice gets it then, and a window answered yes
   *  sooner comes back once that time is up, as the yes was likely a click meant for something else. */
  async function askAbout(device, account, kind) {
    if (asks.has(device)) return
    const ai = kind === 'ai'
    const a = { id: (nextAsk += 2), ai, kind, ready: false, at: Date.now(), notice: 0, window: null, over: false }
    asks.set(device, a)
    refresh()
    const text = fill({ ai: t.AskAiPrompt, control: t.AskHandsPrompt, sound: t.AskSoundPrompt }[kind] ?? t.AskPrompt, device, account)
    const buttons = (await can)?.includes('actions')
    if (buttons) a.notice = await notice(`${text}\n${fill(t.AllowSoon, ALLOW_AFTER_MS / 1000)}`, ['deny', t.Deny], true)
    setTimeout(async () => {
      a.ready = true
      refresh()
      if (a.notice && !a.over) a.notice = (await notice(text, ['allow', t.Allow, 'deny', t.Deny], true, a.notice)) || a.notice
      if (a.notice && a.over) unnotice(a.notice)
    }, ALLOW_AFTER_MS)
    if (a.notice && a.over) unnotice(a.notice)
    if (a.notice || a.over) return
    for (;;) {
      a.window = windows(childEnv, dir)?.question(text, t.Allow, t.Deny) ?? null
      const said = await a.window?.answer
      if (a.over || (said !== 'yes' && said !== 'no')) return
      if (said === 'no' || a.ready) return answer(device, said === 'yes')
      await new Promise((r) => setTimeout(r, a.at + ALLOW_AFTER_MS - Date.now()))
      if (a.over) return
    }
  }

  // ----- what the agent says -----
  // One that ends in U+001E could be read before and no longer.
  const point = (x) => (x.endsWith('\u001e') ? fill(t.PointLost, point(x.slice(0, -1))) : (POINTS[x] ?? x))
  const POINTS = { crontab: 'crontab', 'this program': t.PointProgram, [OWN_RUN_LABEL]: t.StartWithComputer }
  const reason = (text) => (t.StaysOff && text.startsWith('Terminal access stays off') ? t.StaysOff : t.OffNotSaved && text.startsWith('Terminal access is off, but') ? t.OffNotSaved : text)
  const lines = {
    state([code, name, access, link, autostart, devices, ask_, password, idle, askForced, ai, roomLink]) {
      const first = !s
      s = { code, name, access: access === '1', link, autostart: autostart === '1', devices: devices.split(',').filter(Boolean), ask: ask_ === '1', password, idle: Number(idle), askForced: askForced === '1', ai, roomLink }
      refresh()
      if (first && waits) lines[waits]()
      if (reopen) menuWindow()
      reopen = false
    },
    async details([openIt, id, relaysOpen, relays, local, public_, shared, tried, connected, failed_, lastFailed, waiting, version]) {
      told = { id, relaysOpen, relays, local, public: public_ === '1', shared: shared === '1', tried, connected, failed: failed_, lastFailed, waiting: waiting.split(',').filter(Boolean), version }
      if (openIt === '1' && s) details()
    },
    notify([what, a, b]) {
      if (what === 'opened') return notice(fill(t.NotifyOpened, a))
      if (what === 'changed') return notice(fill(t.NotifyChanged, a.toUpperCase(), b.split('\u001f').map(point).join(', ')))
      if (what === 'idle') return notice(fill(t.NotifyIdle, idlePhrase(Number(a))))
      if (what === 'wrongpw') return notice(t.NotifyWrongPw)
      if (what === 'refused') return notice(t.NotifyRefused)
      return problem(a === 'access' ? t.TerminalAccess : a === 'autostart' ? t.StartWithComputer : t.ErrorSetting, reason(b))
    },
    ask: ([device, account, what]) => askAbout(device, account, ['control', 'sound', 'ai'].includes(what) ? what : 'terminal'),
    unask: ([device]) => forget(device),
    join: ([why, text]) => join(why === 'bad' ? t.NotARoom : why === 'failed' ? reason(text) : ''),
    rename: ([why]) => why === 'bad' && rename(t.BadName),
    show: () => (s ? stateNotice() : void (waits = 'show')),
    again: () => (s ? menuWindow() : void (waits = 'again')),
  }
  let waits = '' // what came before the first state

  void bus.closed.then(() => (ended = true))
  return {
    send([name, ...rest]) {
      if (ended) return
      try {
        Promise.resolve(lines[name]?.(rest.map((x) => String(x).replace(/[\t\r\n]/g, '')))).catch(failed)
      } catch (e) {
        failed(e)
      }
    },
    exited: bus.closed,
    close() {
      for (const child of shown) child.kill()
      for (const a of asks.values()) if (a.notice) unnotice(a.notice)
      bus.close()
    },
  }
}
