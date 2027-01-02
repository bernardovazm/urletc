// The urletc program on a Linux desktop (scripts/term-linux.mjs, scripts/term-dbus.mjs,
// ARCHITECTURE 5.8), on a session bus of its own with stand-ins for the panel, the notification
// service, zenity, the browser and the clipboard, so nothing shows on the computer it runs on and
// no network is used: the icon and its menu, the notices, the windows and what their command lines
// carry, the entries in the applications menu and at login, and the program started from each.
// Linux with dbus-daemon, Node 22+.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundleTermAgent } from './term-bundle.mjs'
import { decode, encode, marshal, sessionBus, sessionSockets, unmarshal, v } from './term-dbus.mjs'
import { ask, desktop, desktopEntry, drawIcon, execArg, OWN_RUN_LABEL, pngPixels, questionTexts, startTray, windows } from './term-linux.mjs'
import { ALLOW_AFTER_MS } from './term-asks.mjs'
import { csTexts, linuxLang, TEXTS } from './term-texts.mjs'

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url))
let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) pass++
  else fail++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` ${String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 400)}`}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** What `fn` gives once it is truthy, or its last value after `s` seconds. */
async function until(fn, s = 10) {
  for (const end = Date.now() + s * 1000; ;) {
    const x = await fn()
    if (x || Date.now() > end) return x
    await sleep(25)
  }
}

const WORK = mkdtempSync(path.join(os.tmpdir(), 'urletc-linux-'))
const dir = (...f) => {
  const d = path.join(WORK, ...f)
  mkdirSync(d, { recursive: true })
  return d
}
const CALLS = dir('calls')
const BIN = dir('bin')
// A program on the session bus apart from this one: `press <bus> <menu path> <label>` presses that
// entry of an icon's menu; `notices` takes the notification service's name and answers Allow on
// every question it is asked to show.
const DEVICE = path.join(WORK, 'device.mjs')
writeFileSync(
  DEVICE,
  `import { sessionBus, v } from ${JSON.stringify(path.join(SCRIPTS, 'term-dbus.mjs'))}
const bus = await sessionBus()
const [what, to, at, label] = process.argv.slice(2)
if (what === 'press') {
  const [, top] = await bus.call({ destination: to, path: at, interface: 'com.canonical.dbusmenu', member: 'GetLayout', signature: 'iias', body: [0, -1, []] })
  const all = ([id, props, kids]) => [{ id, label: props.label }, ...kids.flatMap(all)]
  const x = all(top).find((y) => y.label === label)
  if (x) await bus.call({ destination: to, path: at, interface: 'com.canonical.dbusmenu', member: 'Event', signature: 'isvu', body: [x.id, 'clicked', v('i', 0), 0] })
  console.log(x ? 'pressed' : 'no ' + label)
  process.exit(0)
}
let n = 0
bus.export('/org/freedesktop/Notifications', 'org.freedesktop.Notifications', {
  methods: {
    GetCapabilities: ['', 'as', () => ['actions', 'body']],
    Notify: ['susssasa{sv}i', 'u', (app, replaces, icon, title, body, actions) => {
      const id = replaces || ++n
      if (actions.includes('allow')) setTimeout(() => (bus.signal('/org/freedesktop/Notifications', 'org.freedesktop.Notifications', 'ActionInvoked', 'us', [id, 'allow']), console.log('said allow')), 50)
      return id
    }],
    CloseNotification: ['u', '', () => {}],
  },
})
if (await bus.request('org.freedesktop.Notifications')) console.log('owned')
`,
)

// ---------- a bus, a panel and a notification service ----------

const BUS = path.join(WORK, 'bus')
writeFileSync(
  path.join(WORK, 'bus.conf'),
  `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>unix:path=${BUS}</listen>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`,
)
const daemons = []
async function startBus() {
  rmSync(BUS, { force: true })
  const d = spawn('dbus-daemon', ['--nofork', '--nopidfile', `--config-file=${path.join(WORK, 'bus.conf')}`], { stdio: ['ignore', 'ignore', 'inherit'] })
  daemons.push(d)
  d.on('error', (e) => console.log(`dbus-daemon did not start: ${e.message}`))
  await until(() => existsSync(BUS))
  return d
}
const BUS_ENV = { DBUS_SESSION_BUS_ADDRESS: `unix:path=${BUS}` }
const ENV = { PATH: `${BIN}:${process.env.PATH}`, HOME: dir('home'), LANG: 'en_US.UTF-8', DISPLAY: ':93', ...BUS_ENV }

const WATCHER = 'org.kde.StatusNotifierWatcher'
const ITEM = 'org.kde.StatusNotifierItem'
const MENU = 'com.canonical.dbusmenu'
const NOTICES = 'org.freedesktop.Notifications'

/** A panel: `items` holds what registered, as {bus, path}. `host` is whether it shows icons. */
async function panel(host = true) {
  const bus = await sessionBus(BUS_ENV)
  const items = []
  bus.export('/StatusNotifierWatcher', WATCHER, {
    methods: { RegisterStatusNotifierItem: ['s', '', (at, m) => void items.push({ bus: m.sender, path: at })], RegisterStatusNotifierHost: ['s', '', () => {}] },
    props: { IsStatusNotifierHostRegistered: ['b', () => host] },
  })
  await bus.request(WATCHER)
  return { items, close: () => (bus.close(), bus.closed) }
}
/** A notification service: `shown` holds what it was asked to show, `closed` what it closed. */
async function notices(caps = ['actions', 'body', 'body-markup']) {
  const bus = await sessionBus(BUS_ENV)
  const shown = []
  const closed = []
  const replaced = []
  const at = '/org/freedesktop/Notifications'
  bus.export(at, NOTICES, {
    methods: {
      GetCapabilities: ['', 'as', () => caps],
      Notify: ['susssasa{sv}i', 'u', (app, replaces, icon, title, body, actions, hints, timeout) => {
        const x = { title, body, actions, hints, timeout }
        if (!shown[replaces - 1]) return shown.push(x)
        shown[replaces - 1] = x
        replaced.push(replaces)
        return replaces
      }],
      CloseNotification: ['u', '', (id) => void closed.push(id)],
    },
  })
  await bus.request(NOTICES)
  return {
    shown,
    closed,
    replaced,
    press: (id, action) => bus.signal(at, NOTICES, 'ActionInvoked', 'us', [id, action]),
    dismiss: (id) => bus.signal(at, NOTICES, 'NotificationClosed', 'uu', [id, 2]),
    close: () => (bus.close(), bus.closed),
  }
}

/** The person at the panel: reads an icon's menu and presses in it. */
async function hand() {
  const bus = await sessionBus(BUS_ENV)
  const get = (to, iface) => bus.call({ destination: to.bus, path: to.path, interface: 'org.freedesktop.DBus.Properties', member: 'GetAll', signature: 's', body: [iface] }).then(([x]) => x)
  const menuOf = (to) => ({ destination: to.bus, path: `${to.path}/Menu`, interface: MENU })
  const read = ([id, props, kids], out = []) => {
    const kinds = kids.map((k) => read(k))
    return { id, ...props, items: kinds, out }
  }
  const layout = async (to, depth = -1, names = []) => {
    const [revision, top] = await bus.call({ ...menuOf(to), member: 'GetLayout', signature: 'iias', body: [0, depth, names] })
    return { revision, items: read(top).items }
  }
  const all = (items) => items.flatMap((x) => [x, ...all(x.items)])
  const find = async (to, label) => all((await layout(to)).items).find((x) => x.label === label)
  return {
    bus,
    get,
    layout,
    find,
    labels: async (to) => (await layout(to)).items.filter((x) => x.visible !== false).map((x) => (x.type === 'separator' ? '-' : x.label)),
    /** Presses the entry `label`; what was found is the answer. */
    async press(to, label) {
      const x = await find(to, label)
      if (x) await bus.call({ ...menuOf(to), member: 'Event', signature: 'isvu', body: [x.id, 'clicked', v('i', 0), 0] })
      return x
    },
    call: (to, member, signature, body) => bus.call({ ...menuOf(to), member, signature, body }),
    introspect: (to) => bus.call({ destination: to.bus, path: to.path, interface: 'org.freedesktop.DBus.Introspectable', member: 'Introspect' }).then(([x]) => x),
    close: () => bus.close(),
  }
}

// ---------- programs that write down what they were given ----------

// Each call is <n>.json with its name, arguments and input; it ends with the exit code and output
// of <n>.answer once that is there.
writeFileSync(
  path.join(BIN, 'stand-in'),
  `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
const name = path.basename(process.argv[1]), args = process.argv.slice(2)
const n = \`\${Date.now()}-\${process.pid}\`, at = (x) => path.join(${JSON.stringify(CALLS)}, n + x)
const input = name === 'xdg-open' ? '' : fs.readFileSync(0, 'utf8')
fs.writeFileSync(at('.part'), JSON.stringify({ name, args, input, display: process.env.DISPLAY, lcAll: process.env.LC_ALL ?? '' }))
fs.renameSync(at('.part'), at('.json'))
if (['zenity', 'kdialog'].includes(name)) setInterval(() => {
  if (!fs.existsSync(at('.answer'))) return
  const [code, out] = JSON.parse(fs.readFileSync(at('.answer'), 'utf8'))
  fs.writeSync(1, out)
  process.exit(code)
}, 20)
`,
)
chmodSync(path.join(BIN, 'stand-in'), 0o755)
// The browser is only looked for: the AI chat stays off here.
for (const name of ['zenity', 'xclip', 'notify-send', 'xdg-open', 'google-chrome']) copyFileSync(path.join(BIN, 'stand-in'), path.join(BIN, name))
// The account: in no group that gives root, and sudo asks for a password unless the file is there.
const SUDO = path.join(WORK, 'sudo-works')
writeFileSync(path.join(BIN, 'sudo'), `#!/bin/sh\n[ -e '${SUDO}' ]\n`, { mode: 0o755 })
writeFileSync(path.join(BIN, 'id'), '#!/bin/sh\necho users\n', { mode: 0o755 })

const seen = new Set()
const everCalled = []
/** The next call of a stand-in, with answer(code, out); null when none came within `s` seconds. */
async function called(s = 8) {
  const file = await until(() => readdirSync(CALLS).sort().find((f) => f.endsWith('.json') && !seen.has(f)), s)
  if (!file) return null
  seen.add(file)
  const c = JSON.parse(readFileSync(path.join(CALLS, file), 'utf8'))
  everCalled.push(c)
  return { ...c, text: c.args.join('\n'), answer: (code, out = '') => writeFileSync(path.join(CALLS, file.replace('.json', '.answer')), JSON.stringify([code, out])) }
}

try {
  // ---------- without a bus ----------
  const icon = readFileSync(path.join(SCRIPTS, 'urletc.ico'))
  {
    const values = ['é', { a: v('ai', [1, -2]), b: v('(sb)', ['x', true]) }, [[1, 'one']], 5n]
    const sig = 'sa{sv}a(us)x'
    const [s, d, a, x] = unmarshal(sig, marshal(sig, values))
    check('dbus: values survive the wire', s === 'é' && d.a.join() === '1,-2' && d.b.join() === 'x,true' && a[0].join() === '1,one' && x === 5n, [s, d, a, String(x)])
    const m = encode({ type: 4, serial: 7, path: '/a', interface: 'b.c', member: 'D', signature: 's', body: ['hi'] })
    const got = decode(Buffer.concat([m, m.subarray(0, 5)]))
    check('dbus: a message is read once all of it is there', decode(m.subarray(0, m.length - 1)) === null && got[1] === m.length && got[0].member === 'D' && got[0].body[0] === 'hi', got)
  }
  check(
    'desktop: it takes a display and a session bus, and a login over ssh is none',
    desktop({ DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x' }) &&
      desktop({ WAYLAND_DISPLAY: 'wayland-0', DBUS_SESSION_BUS_ADDRESS: 'unix:abstract=/x' }) &&
      !desktop({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x' }) &&
      !desktop({ DISPLAY: ':0' }) &&
      !desktop({ DISPLAY: 'localhost:10.0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x', SSH_CONNECTION: '1 2 3 4' }) &&
      sessionSockets({ DBUS_SESSION_BUS_ADDRESS: 'unix:abstract=/x%2cy,guid=1;unix:path=/z' }).join() === '\0/x,y,/z',
  )
  check(
    'texts: every language has the same ones, but for reasons English takes from the agent, and the C# carries them all in ASCII',
    ['pt', 'es'].every((l) => Object.keys(TEXTS[l]).filter((k) => !TEXTS.en[k]).join() === 'StaysOff,OffNotSaved' && Object.keys(TEXTS.en).every((k) => TEXTS[l][k])) &&
      ['en', 'pt', 'es'].every((l) => csTexts().includes(`static Text Text_${l}()`)) &&
      !/[^\x00-\x7f]/.test(csTexts()),
  )
  check(
    'texts: the language is the one gettext would read',
    linuxLang({ LANG: 'pt_BR.UTF-8' }) === 'pt' &&
      linuxLang({ LANG: 'en_US.UTF-8', LANGUAGE: 'es:en' }) === 'es' &&
      linuxLang({ LANG: 'C.UTF-8', LANGUAGE: 'es' }) === 'en' &&
      linuxLang({ LANG: 'es_ES.UTF-8', LC_ALL: 'pt_PT.UTF-8' }) === 'pt' &&
      linuxLang({}) === 'en',
  )
  {
    const say = 'in {why}. Start anyway?'
    const q = questionTexts('the account is in the docker, lxd groups', 'Start anyway?', say)
    const unknown = questionTexts('something else', 'Start anyway?', say)
    check(
      'question: Portuguese and Spanish name the reason and what Yes does, and a reason they lack stays English',
      q.en === say && /nos grupos docker, lxd.*\n\nIniciar mesmo assim\?$/s.test(q.pt) && /en los grupos docker, lxd.*\n\n¿Iniciar de todos modos\?$/s.test(q.es) && Object.keys(unknown).join() === 'en',
      q,
    )
  }
  check(
    'entries: an argument with spaces, quotes, $ or % is quoted the way a desktop entry takes it',
    execArg('/usr/bin/node') === '/usr/bin/node' &&
      execArg('/home/a b/x') === '"/home/a b/x"' &&
      execArg('/h/$x') === '"/h/\\\\$x"' &&
      execArg('/h/"q"') === '"/h/\\\\"q\\\\""' &&
      execArg('/h/a\\b') === '"/h/a\\\\\\\\b"' &&
      execArg('/h/50% off') === '"/h/50%% off"',
    [execArg('/h/$x'), execArg('/h/"q"'), execArg('/h/a\\b')],
  )
  {
    const png = icon.subarray(icon.readUInt32LE(18), icon.readUInt32LE(18) + icon.readUInt32LE(14))
    const p = pngPixels(png)
    const plain = drawIcon(p, false, '', null)
    const grey = drawIcon(p, true, '', null)
    const waits = drawIcon(p, false, '!', [0xf5, 0x9e, 0x0b])
    const count = drawIcon(p, false, '3', [0x22, 0xc5, 0x5e])
    const top = p.width * 4 // the badge leaves the first row alone
    const same = (a, b, n) => a.subarray(0, n).equals(b.subarray(0, n))
    check(
      'icon: grey while access is off, and a badge at its lower right for a device waiting and for those connected',
      p.rgba.length === p.width * p.height * 4 &&
        plain.equals(p.rgba) &&
        !grey.equals(plain) &&
        [0, 1, 2, 3].every((i) => grey[i * 4] === grey[i * 4 + 1] && grey[i * 4] === grey[i * 4 + 2]) &&
        same(waits, plain, top) &&
        !waits.equals(plain) &&
        !waits.equals(count),
    )
  }

  // ---------- the icon ----------
  await startBus()
  const lines = []
  const pages = []
  const code = 'secret-room-7'
  const link = `https://example.org/#/shell/${code}/agentid`
  const room = `https://example.org/#/join/${code}`
  const password = 'abcd-efgh-jkmn'
  const up = (env = {}, more = {}) =>
    startTray({
      dir: dir('tray'),
      icon,
      onLine: (f) => lines.push(f.join(' ')),
      open: async (url) => void pages.push(url),
      command: 'node urletc.mjs',
      env: { ...ENV, ...env },
      ...more,
    })
  const state = (o = {}) => {
    const s = { code, name: 'my_pc', access: '1', link, autostart: '0', devices: '', ask: '0', password: '', idle: '0', askForced: '0', ai: '1', roomLink: room, ...o }
    return ['state', s.code, s.name, s.access, s.link, s.autostart, s.devices, s.ask, s.password, s.idle, s.askForced, s.ai, s.roomLink]
  }
  const said = async (line, s = 5) => !!(await until(() => lines.includes(line), s)) || `${line} not in ${lines.join(' | ')}`
  // As in `node`, the tray takes PATH from this process.
  process.env.PATH = ENV.PATH

  let bar = await panel()
  let service = await notices()
  const me = await hand()
  let tray = await up()
  tray.send(state())
  const it = await until(() => bar.items[0])
  const p = await me.get(it, ITEM)
  check(
    'icon: it registers with the panel, as an item whose click opens its menu',
    bar.items.length === 1 && p.Id === 'urletc' && p.Status === 'Active' && p.ItemIsMenu === true && p.Menu === `${it.path}/Menu`,
    [bar.items, p],
  )
  check('icon: its picture comes in several sizes, each whole', p.IconPixmap.length >= 3 && p.IconPixmap.every(([w, h, b]) => w === h && b.length === w * h * 4), p.IconPixmap.map(([w, h, b]) => [w, h, b.length]))
  check('icon: the tooltip names the computer, the room and who is connected', p.ToolTip[2] === `urletc · my_pc · room ${code.toUpperCase()} · 0 connected`, p.ToolTip[2])
  const named = await me.introspect(it)
  check('icon: it does not claim a click of its own, which Ubuntu would wait for', named.includes('ItemIsMenu') && !named.includes('"Activate"'), named.slice(0, 200))

  check(
    'menu: everything the Windows icon has, in its order',
    (await me.labels(it)).join('|') ===
      `Room ${code.toUpperCase()} · my__pc|Open room in browser|Details…|-|Terminal access|Ask before each connection|Password|Turn off when idle|Answer the AI chat|Rename…|Copy link|Change room…|Start with the computer|-|Quit`,
    await me.labels(it),
  )
  const marks = async () => Object.fromEntries((await me.layout(it)).items.filter((x) => x['toggle-type']).map((x) => [x.label, x['toggle-state']]))
  check('menu: the check marks are the state', JSON.stringify(await marks()) === JSON.stringify({ 'Terminal access': 1, 'Ask before each connection': 0, 'Answer the AI chat': 1, 'Start with the computer': 0 }), await marks())
  let updates = []
  await me.bus.on({ interface: MENU, member: 'LayoutUpdated' }, ([revision]) => updates.push(revision))
  const before = (await me.layout(it)).revision
  tray.send(state({ ask: '1', askForced: '1', password, idle: '60', ai: '', devices: 'ab12cd34' }))
  await until(() => updates.length)
  const forced = await me.find(it, 'Ask before each connection (short room code)')
  check('menu: a change is told with a higher revision', updates.length === 1 && updates[0] > before && (await me.layout(it)).revision === updates[0], [before, updates])
  check('menu: asking that a short code turned on is checked, says so and can be turned off', forced?.enabled !== false && forced?.['toggle-state'] === 1, forced)
  check('menu: with no browser to answer the AI chat in, that entry is gone', !(await me.labels(it)).includes('Answer the AI chat'))
  check('menu: the idle time in use is marked', (await me.find(it, 'After 1 hour'))['toggle-state'] === 1 && (await me.find(it, 'Never'))['toggle-state'] === 0)
  check('icon: a device connected changes the picture and the tooltip', !(await me.get(it, ITEM)).IconPixmap[0][2].equals(p.IconPixmap[0][2]) && (await me.get(it, ITEM)).ToolTip[2].endsWith('1 connected'))
  check('menu: one level at a time, as some panels read it', (await me.layout(it, 1, ['label'])).items.every((x) => !x.items.length && x.type === undefined))
  {
    const [[, one]] = (await me.call(it, 'GetGroupProperties', 'aias', [[15], []]))[0]
    const [label] = await me.call(it, 'GetProperty', 'is', [15, 'label'])
    check('menu: single entries can be asked for too', one.label === 'Quit' && label === 'Quit', [one, label])
  }

  tray.send(state())
  for (const [label, line] of [
    ['Terminal access', 'access 0'],
    ['Ask before each connection', 'ask 1'],
    ['Answer the AI chat', 'ai 0'],
    ['Start with the computer', 'autostart 1'],
    ['After 4 hours', 'idle 240'],
    ['Require a password', 'password on'],
    ['Details…', 'details 1'],
    ['Quit', 'quit'],
  ]) {
    await me.press(it, label)
    const ok = await said(line)
    check(`menu: ${label} is told to the agent`, ok === true, ok)
  }
  await me.press(it, 'Open room in browser')
  check("menu: the room opens in the browser as the app's", !!(await until(() => pages.includes(`${room}?app`))), pages)

  // ---------- windows ----------
  await me.press(it, 'Change room…')
  let w = await called()
  check('windows: a room is asked for', w?.name === 'zenity' && w.args[0] === '--entry' && w.text.includes("Paste the room's link or type its code."), w)
  w?.answer(0, 'not a room\n')
  check('windows: what was typed goes to the agent', (await said('room not a room')) === true)
  tray.send(['join', 'bad'])
  w = await called()
  check('windows: a refused one is asked again, saying why and without what was typed', !!w?.text.includes('That is not a room link or code.') && !w.text.includes('not a room\n'), w)
  w?.answer(1)
  await me.press(it, 'Rename…')
  w = await called()
  check('windows: renaming starts from the name in use', !!w?.args.includes('--entry-text=my_pc'), w)
  w?.answer(1)
  tray.send(state({ password }))
  await me.press(it, 'Show password…')
  w = await called()
  check('windows: the password is shown', w?.args[0] === '--text-info' && w.input === `${password}\n`, w)
  w?.answer(0)
  w = await called()
  check('windows: and Copy puts it on the clipboard', w?.name === 'xclip' && w.input === password, w)
  await me.press(it, 'New password…')
  w = await called()
  check('windows: a new password is asked about first, No the default', w?.args[0] === '--question' && w.args.includes('--default-cancel') && w.text.includes('A new password ends every terminal'), w)
  const asked = lines.length
  w?.answer(1)
  await sleep(200)
  check('windows: No changes nothing', lines.length === asked, lines.slice(asked))
  await me.press(it, 'Require a password')
  w = await called()
  w?.answer(0)
  check('windows: turning the password off takes a Yes', !!w?.text.includes('Turn the password off?') && (await said('password off')) === true, w)
  tray.send(state({ ask: '1' }))
  await me.press(it, 'Ask before each connection')
  w = await called()
  const unchanged = lines.length
  w?.answer(1)
  await sleep(200)
  check('windows: turning asking off asks first, saying what it opens, No the default and it changes nothing', w?.args[0] === '--question' && w.args.includes('--default-cancel') && w.text.includes('Stop asking?') && w.text.includes('mouse and keyboard') && lines.length === unchanged, [w, lines.slice(unchanged)])
  await me.press(it, 'Ask before each connection')
  w = await called()
  w?.answer(0)
  check('windows: and its Yes turns it off', (await said('ask 0')) === true)
  tray.send(['details', '1', 'agentid', '2', '3', '192.0.2.7', '1', '1', '4', '3', '1', '10:30', 'AB12CD34', '1234567'])
  w = await called()
  check(
    'windows: Details lists what Windows does',
    w?.args[0] === '--text-info' &&
      [`Room: ${code.toUpperCase()}`, 'Agent id: agentid', 'Relays: 2 of 3 connected', 'Local address: 192.0.2.7, shared with devices', 'Tried 4 · connected 3 · failed 1 (last failure at 10:30)', 'Waiting for an answer: AB12CD34', 'Version: 1234567'].every((x) => w.input.includes(x)),
    w?.input,
  )
  await me.press(it, 'Details…')
  tray.send(['details', '1', 'agentid', '2', '3', '', '0', '0', '0', '0', '0', '', '', ''])
  check('windows: one of a kind at a time', (await called(0.6)) === null)
  w?.answer(1)
  {
    // In a language that is not installed, a text with an accent would open no window.
    const given = []
    for (const [LANG, LC_CTYPE] of [['xx_XX.UTF-8', 'C.UTF-8'], ['C', ''], ['C.UTF-8', '']]) {
      const { answer } = windows({ ...ENV, LANG, LC_CTYPE, LC_ALL: '' }, WORK).question('Não?', 'Sim', 'Não')
      w = await called()
      w?.answer(0)
      given.push(w?.lcAll, await answer)
    }
    check('windows: their program reads UTF-8 also where the language of the session is not installed', given.join() === 'C.UTF-8,yes,C.UTF-8,yes,,yes', given)
  }
  {
    // KDE's own, where the desktop is KDE.
    copyFileSync(path.join(BIN, 'stand-in'), path.join(BIN, 'kdialog'))
    const kde = windows({ ...ENV, XDG_CURRENT_DESKTOP: 'KDE' }, WORK)
    const question = kde.question('Sure?', 'Do it', 'Leave it')
    w = await called()
    w?.answer(1)
    check('kdialog: a question, and its No', w?.name === 'kdialog' && ['--warningyesno', 'Sure?', 'Do it', 'Leave it'].every((x) => w.args.includes(x)) && (await question.answer) === 'no', w)
    const typed = kde.entry('Join a room', 'Paste it', 'as it was')
    w = await called()
    w?.answer(0, 'typed\n')
    check('kdialog: what was typed', w?.args.slice(-3).join() === '--inputbox,Paste it,as it was' && (await typed) === 'typed', w)
    const shown = kde.text('Password', 'the password')
    w = await called()
    const file = w?.args[3] ?? ''
    const held = existsSync(file) && [readFileSync(file, 'utf8'), statSync(file).mode & 0o777]
    w?.answer(0)
    await shown
    check('kdialog: a text reaches it in a file that this account alone reads, gone with the window', held[0] === 'the password' && held[1] === 0o600 && !existsSync(file) && !w.text.includes('the password'), [w, held])
    const chosen = kde.list('urletc', 'Room', [['1', 'Copy link'], ['2', 'Quit']])
    w = await called()
    w?.answer(0, '2\n')
    check('kdialog: a list, and what was picked in it', w?.args.slice(2).join() === '--menu,Room,1,Copy link,2,Quit' && (await chosen) === '2', w)
    rmSync(path.join(BIN, 'kdialog'))
  }
  await me.press(it, 'Copy link')
  w = await called()
  check('clipboard: the link goes there', w?.name === 'xclip' && w.input === link, w)
  chmodSync(path.join(BIN, 'xclip'), 0o644)
  // Whatever this computer has for the clipboard is out of the way too.
  const usual = process.env.PATH
  process.env.PATH = BIN
  tray.close()
  await tray.exited
  tray = await up({ PATH: BIN })
  tray.send(state())
  const it1 = await until(() => bar.items[1])
  await me.press(it1, 'Copy link')
  w = await called()
  check('clipboard: with nothing to reach it, a window shows the link to copy by hand', w?.args[0] === '--text-info' && w.input.startsWith(`${link}\n`) && w.input.includes('Select it and press Ctrl+C.'), w)
  w?.answer(0)
  chmodSync(path.join(BIN, 'xclip'), 0o755)
  process.env.PATH = usual
  tray.close()
  await tray.exited
  bar.items.length = 0
  tray = await up()
  tray.send(state())
  Object.assign(it, await until(() => bar.items[0]))

  // ---------- a device waiting ----------
  tray.send(['ask', 'AB12CD34', 'zoe'])
  const n = await until(() => service.shown.at(-1)?.actions.length && service.shown.at(-1))
  const id = service.shown.length
  const answers = () => lines.filter((x) => x.startsWith('allow'))
  const enabled = async (label) => (await me.find(it, label))?.enabled !== false
  check(
    'ask: a notice that stays, at first with Deny alone and when Allow comes, and Allow greyed in the menu',
    n?.body.includes('Device AB12CD34 wants to use') && n.body.includes('It could do anything that account can.') && n.body.endsWith('Allow comes in 3 seconds.') && n.actions.join() === 'deny,Deny' && n.hints.urgency === 2 && n.timeout === 0 && (await me.labels(it)).slice(0, 3).join() === 'Allow AB12CD34,Deny AB12CD34,-' && !(await enabled('Allow AB12CD34')),
    [n?.body, n?.actions, await me.labels(it)],
  )
  await me.press(it, 'Allow AB12CD34')
  service.press(id, 'allow')
  await sleep(300)
  check('ask: Allow before it is offered, from the menu or the notice, allows nobody', !answers().length, answers())
  await until(() => service.shown[id - 1].actions.length === 4, 5)
  check(
    'ask: once the question has been there 3 seconds, the same notice offers Allow and the menu takes it',
    service.shown[id - 1].actions.join() === 'allow,Allow,deny,Deny' && !service.shown[id - 1].body.includes('Allow comes') && service.replaced.includes(id) && (await enabled('Allow AB12CD34')),
    [service.shown[id - 1], service.replaced],
  )
  me.bus.signal('/org/freedesktop/Notifications', NOTICES, 'ActionInvoked', 'us', [id, 'allow'])
  service.press(id, 'default')
  service.dismiss(id)
  service.press(id + 1, 'allow')
  await sleep(300)
  check('ask: another program, a click on the notice, closing it or another notice allow nobody', !answers().length, answers())
  service.press(id, 'allow')
  check('ask: Allow on the notice allows the device, for the terminal', (await said('allow AB12CD34 1 terminal')) === true, answers())
  check('ask: answered, the question leaves the notice and the menu', !!(await until(() => service.closed.includes(id))) && !(await me.labels(it)).includes('Allow AB12CD34'))
  tray.send(['ask', 'EF56AB78', 'zoe'])
  await until(() => service.shown.length > id)
  await me.press(it, 'Deny EF56AB78')
  check('ask: Deny in the menu refuses it at once', (await said('allow EF56AB78 0 terminal')) === true, answers())
  tray.send(['ask', '00AA11BB', 'zoe'])
  await until(async () => (await me.labels(it)).includes('Allow 00AA11BB'))
  tray.send(['unask', '00AA11BB'])
  check('ask: one answered elsewhere is taken away', !!(await until(async () => !(await me.labels(it)).includes('Allow 00AA11BB'))) && answers().length === 2)
  tray.send(['ask', 'CC11DD22', 'zoe', 'ai'])
  const chat = await until(() => service.shown.at(-1)?.body.includes('CC11DD22') && service.shown.at(-1))
  check('ask: one about the AI chat says so, and that it opens no terminal', chat?.body.includes('wants to ask the AI chat') && chat.body.includes('does not open the terminal') && !chat.body.includes('zoe'), chat?.body)
  await until(() => enabled('Allow CC11DD22 to ask the AI chat'), 5)
  await me.press(it, 'Allow CC11DD22 to ask the AI chat')
  check('ask: and its answer carries what was asked', (await said('allow CC11DD22 1 ai')) === true, answers())
  for (const [device, what, words] of [
    ['DD33EE44', 'control', 'mouse and keyboard'],
    ['EE44FF55', 'sound', 'sound'],
  ]) {
    tray.send(['ask', device, 'zoe', what])
    const x = await until(() => service.shown.at(-1)?.body.includes(device) && service.shown.at(-1))
    service.press(service.shown.indexOf(x) + 1, 'deny')
    check(`ask: one about ${what} names it, and its answer too`, x?.body.includes(words) && !x.body.includes('terminal') && (await said(`allow ${device} 0 ${what}`)) === true, [x?.body, answers()])
  }

  // ---------- a program a device's shell started, on the same bus ----------
  // The bus daemon names the process behind each connection; the agent says which are a device's.
  tray.close()
  await tray.exited
  bar.items.length = 0
  const theirs = new Set()
  tray = await up({}, { fromDevice: (pid) => theirs.has(pid) })
  tray.send(state())
  Object.assign(it, await until(() => bar.items[0]))
  const device = (...args) => {
    const child = spawn(process.execPath, [DEVICE, ...args], { env: { ...process.env, ...BUS_ENV }, stdio: ['ignore', 'pipe', 'inherit'] })
    theirs.add(child.pid)
    let out = ''
    child.stdout.on('data', (b) => (out += b))
    return { child, out: () => out, done: new Promise((r) => child.on('close', () => r(out))) }
  }
  tray.send(['ask', '12AB34CD', 'zoe'])
  await until(() => enabled('Allow 12AB34CD'), 5)
  const pressed = await device('press', it.bus, `${it.path}/Menu`, 'Allow 12AB34CD').done
  await sleep(300)
  check(
    "device: Allow in the menu, pressed by a device's program, allows nobody and is written down",
    pressed.trim() === 'pressed' && !answers().some((x) => x.includes('12AB34CD')) && lines.includes('not-by-hand menu'),
    [pressed, answers(), lines.slice(-3)],
  )
  await me.press(it, 'Allow 12AB34CD')
  check('device: from the panel the same press allows it', (await said('allow 12AB34CD 1 terminal')) === true, answers())
  // The name of the notification service is free until a service takes it.
  await service.close()
  const stand = device('notices')
  await until(() => stand.out().includes('owned'))
  tray.send(['ask', '56EF78AB', 'zoe'])
  await until(() => stand.out().includes('said allow'), 8)
  await sleep(300)
  check(
    "device: Allow on a notice shown by a device's program, as the notification service, allows nobody",
    stand.out().includes('said allow') && !answers().some((x) => x.includes('56EF78AB')) && lines.includes('not-by-hand notice'),
    [stand.out(), answers(), lines.slice(-3)],
  )
  await me.press(it, 'Deny 56EF78AB')
  await said('allow 56EF78AB 0 terminal')
  stand.child.kill()
  await stand.done
  service = await notices()

  tray.send(['notify', 'changed', 'ab12cd34', ['~/.bashrc', OWN_RUN_LABEL, 'crontab\u001e'].join('\u001f')])
  await until(() => service.shown.at(-1)?.body.startsWith('Changed'))
  check('notices: what changed is named, with & and < safe for a service that reads markup', service.shown.at(-1).body === 'Changed while AB12CD34 was connected: ~/.bashrc, Start with the computer, crontab (could not be read)', service.shown.at(-1).body)
  tray.send(['notify', 'error', 'access', 'a <b> & c'])
  await until(() => service.shown.at(-1)?.body.includes('failed'))
  check('notices: a failure says what and why', service.shown.at(-1).body === 'Terminal access failed: a &lt;b&gt; &amp; c', service.shown.at(-1).body)

  // ---------- the desktop comes and goes ----------
  await bar.close()
  bar = await panel()
  check('icon: it registers again with a panel that started again', !!(await until(() => bar.items.length === 1)), bar.items)
  await bar.close()
  bar = await panel(false)
  await until(() => bar.items.length)
  tray.send(['show'])
  w = await called()
  check(
    'menu: where nothing shows icons, it comes as a window, naming no code',
    w?.args[0] === '--list' && w.text.includes('Terminal access: On') && w.args.includes('Turn off when idle: After 1 hour') && w.args.includes('Turn off when idle: Never ✓') && w.args.includes('Quit') && !w.text.toLowerCase().includes(code),
    w?.args,
  )
  lines.length = 0
  w?.answer(0, `${w.args[w.args.indexOf('Terminal access: On') - 1]}\n`)
  check('menu: a choice there is told to the agent', (await said('access 0')) === true)
  tray.send(state({ access: '0' }))
  w = await called()
  check('menu: and it opens again as it then stands', !!w?.text.includes('Terminal access: Off'), w?.args)
  w?.answer(1)
  await sleep(200)
  tray.send(state({ access: '0' }))
  check('menu: closed, it stays closed', (await called(0.6)) === null)
  await bar.close()
  tray.send(['again'])
  w = await called()
  check('menu: opening the program again shows it, with no panel at all too', w?.args[0] === '--list', w)
  w?.answer(1)

  await service.close()
  service = await notices(['body'])
  tray.close()
  await tray.exited
  bar = await panel()
  tray = await up({ LANG: 'pt_BR.UTF-8' })
  tray.send(state())
  const it2 = await until(() => bar.items[0])
  check('icon: in the language of the desktop', !!(await me.find(it2, 'Acesso ao terminal')) && !!(await me.find(it2, 'Iniciar com o computador')), await me.labels(it2))
  lines.length = 0
  tray.send(['ask', 'AB12CD34', 'zoe'])
  w = await called()
  check('ask: where notices have no buttons, a window asks', w?.args[0] === '--question' && w.text.includes('O dispositivo AB12CD34 quer usar') && w.args.includes('--default-cancel') && w.args.includes('--ok-label=Permitir'), w)
  w?.answer(5)
  await sleep(200)
  check('ask: a window that failed answers nothing', !answers().length, answers())
  tray.send(['unask', 'AB12CD34'])
  tray.send(['ask', 'EF56AB78', 'zoe'])
  w = await called()
  w?.answer(1)
  check('ask: No there refuses the device', (await said('allow EF56AB78 0 terminal')) === true, answers())
  tray.send(['ask', '11223344', 'zoe'])
  w = await called()
  const askedAt = Date.now()
  w?.answer(0)
  w = await called()
  check('ask: a Yes there sooner than 3 seconds allows nothing, and the window comes back once they are up', w?.args[0] === '--question' && Date.now() - askedAt >= ALLOW_AFTER_MS - 50 && !answers().some((x) => x.includes('11223344')), [w?.args, answers()])
  w?.answer(0)
  check('ask: a Yes then allows', (await said('allow 11223344 1 terminal')) === true, answers())
  tray.send(['notify', 'error', 'access', `Terminal access stays off: sudo works`])
  await until(() => service.shown.at(-1)?.body.includes('falhou'))
  check('notices: a reason the agent words in English comes in the language of the desktop', service.shown.at(-1)?.body === `Acesso ao terminal falhou: ${TEXTS.pt.StaysOff}`, service.shown.at(-1))
  {
    const yes = ask({ en: 'Start?', pt: 'Iniciar?' }, { ...ENV, LANG: 'pt_BR.UTF-8' })
    w = await called()
    w?.answer(0)
    check('question: asked in the language of the desktop', w?.args.includes('--text=Iniciar?') && w.args.includes('--ok-label=Sim') && (await yes) === 'yes', w)
    const none = ask({ en: 'Start?' }, ENV)
    w = await called()
    w?.answer(255)
    check('question: a window that could not be shown is no answer, and neither is no desktop', (await none) === 'unavailable' && (await ask({ en: 'Start?' }, {})) === 'unavailable')
  }
  tray.close()
  await tray.exited
  await service.close()
  await bar.close()
  const told = everCalled.map((c) => c.args.join(' ').toLowerCase()).join('\n')
  check('windows: no code, link or password was ever on a command line, which every account can read', ![code, 'example.org', password].some((x) => told.includes(x)))

  // ---------- the program ----------
  const C1 = '1'.repeat(40)
  const downloads = dir('home', 'My downloads')
  const file = path.join(downloads, 'urletc.mjs')
  writeFileSync(file, (await bundleTermAgent(C1)).code)
  // Nothing answers there, so neither the clock nor the released version is asked for.
  const PROGRAM = { ...ENV, URLETC_TERM_HOME: dir('state'), URLETC_ORIGIN: 'http://127.0.0.1:9' }
  const cli = (args, env = PROGRAM, program = file) => spawnSync(process.execPath, [program, ...args], { cwd: downloads, env, encoding: 'utf8', timeout: 60_000 })
  /** The program run without waiting for its end: exit code, output. */
  const begin = (args, env = PROGRAM, program = file) => {
    const child = spawn(process.execPath, [program, ...args], { cwd: downloads, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    for (const s of [child.stdout, child.stderr]) s.on('data', (b) => (out += b))
    return { child, done: new Promise((r) => child.on('close', (exit) => r({ exit, out }))) }
  }
  const config = () => JSON.parse(readFileSync(path.join(PROGRAM.URLETC_TERM_HOME, 'agent.json'), 'utf8'))
  const status = () => cli(['status']).stdout
  const running = () => status().includes('Room ')
  const pid = () => Number(JSON.parse(readFileSync(path.join(PROGRAM.URLETC_TERM_HOME, 'audit.jsonl'), 'utf8').trim().split('\n').filter((l) => l.includes('"start"')).at(-1)).pid)
  const share = path.join(ENV.HOME, '.local', 'share')
  const copy = path.join(share, 'urletc', 'urletc.mjs')
  const launcher = path.join(share, 'applications', 'urletc.desktop')
  const login = path.join(ENV.HOME, '.config', 'autostart', 'urletc.desktop')
  const exec = (f) => /^Exec=(.*)$/m.exec(readFileSync(f, 'utf8'))?.[1]

  bar = await panel()
  service = await notices()
  // With access and the AI chat off it joins no room, so it stays off the network.
  check('program: set up without running', cli(['access', 'off']).status === 0 && cli(['ai', 'off']).status === 0)
  let s = begin(['start', '--window'])
  w = await called(25)
  check('start: from the desktop with no room yet, a window asks for one', w?.args[0] === '--entry' && w.text.includes('Join a room'), w)
  check('start: it says nothing on its output and ends', (({ exit, out }) => exit === 0 && !out)(await s.done))
  w?.answer(0, 'room one?\n')
  w = await called()
  check('start: a room that is none is asked again', !!w?.text.includes('That is not a room link or code.'), w)
  w?.answer(0, 'My-Room-42\n')
  check('start: the room given is saved, and a notice says where it is now', !!(await until(() => service.shown.some((x) => /In room MYROOM42 as .*Terminal access is off/.test(x.body)))) && config().code === 'myroom42', [service.shown.map((x) => x.body), existsSync(path.join(PROGRAM.URLETC_TERM_HOME, 'agent.json')) && config().code])
  check(
    'start: it is in the applications menu, with a copy that outlives the download and its icon',
    exec(launcher) === `${process.execPath} ${copy} start --window` &&
      readFileSync(copy).equals(readFileSync(file)) &&
      readFileSync(launcher, 'utf8').includes(`Icon=${path.join(share, 'urletc', 'urletc.png')}`) &&
      readFileSync(path.join(share, 'urletc', 'urletc.png')).subarray(1, 4).toString() === 'PNG',
    readFileSync(launcher, 'utf8'),
  )
  check('start: the agent runs from the copy', readFileSync(`/proc/${pid()}/cmdline`, 'utf8').split('\0')[1] === copy)
  if (spawnSync('desktop-file-validate', ['--version']).error === undefined) {
    const said = spawnSync('desktop-file-validate', [launcher], { encoding: 'utf8' })
    check('entries: the desktop entry is a valid one', said.status === 0, said.stdout + said.stderr)
  }
  const it3 = bar.items[0]
  await me.press(it3, 'Start with the computer')
  check('login: the entry starts the copy without a word', !!(await until(() => existsSync(login))) && exec(login) === `${process.execPath} ${copy} start --hidden`, existsSync(login) && exec(login))
  check('login: and the menu shows it', !!(await until(async () => (await me.find(it3, 'Start with the computer'))['toggle-state'] === 1)))
  {
    const snap = JSON.parse(cli(['__snapshot']).stdout)
    check('persistence: that entry has a label of its own', /^[0-9a-f]{64}$/.test(snap[OWN_RUN_LABEL]) && !('~/.config/autostart/urletc.desktop' in snap), Object.keys(snap))
  }
  s = await begin(['start', '--hidden']).done
  check('login: a start by the desktop finds it running and says nothing', s.exit === 0 && !s.out && (await called(0.5)) === null && bar.items.length === 1, s)
  s = begin(['start', '--window'])
  w = await called(15)
  check('start: opened again, it shows its menu', w?.args[0] === '--list' && (await s.done).exit === 0, w)
  w?.answer(1)
  const typed = cli([])
  check('start: on a terminal it answers there, and says where it went', typed.status === 0 && typed.stdout.includes('Room             MYROOM42') && typed.stdout.includes('urletc is in the applications menu') && (await called(0.5)) === null, typed.stdout + typed.stderr)
  await me.press(it3, 'Start with the computer')
  check('login: unchecked, the entry is gone', !!(await until(() => !existsSync(login))))
  await me.press(it3, 'Open room in browser')
  w = await called()
  const lead = w?.name === 'xdg-open' ? await fetch(w.args[0], { redirect: 'manual' }) : null
  check('open: the browser is given an address without the code, which leads to the room once', !!w && !w.text.toLowerCase().includes('myroom42') && lead?.headers.get('location') === 'http://127.0.0.1:9/#/join/myroom42?app', [w?.args, lead?.headers.get('location')])

  // A later version takes over; the older file, opened again, would too were it not for the site.
  const newer = path.join(downloads, 'urletc(1).mjs')
  writeFileSync(newer, (await bundleTermAgent('2'.repeat(40))).code)
  const old = pid()
  const update = cli([], PROGRAM, newer)
  check(
    'update: a newer file started by hand replaces the running one and the copy',
    update.status === 0 && /^Version +2222222$/m.test(update.stdout) && readFileSync(copy).equals(readFileSync(newer)) && !!(await until(() => pid() !== old)),
    update.stdout + update.stderr,
  )
  const it4 = await until(() => bar.items[1])
  await me.press(it4, 'Quit')
  check('menu: Quit ends the program', !!(await until(() => !running(), 15)))

  // Started where there is no desktop, as over ssh.
  const bare = { ...PROGRAM, DISPLAY: undefined, DBUS_SESSION_BUS_ADDRESS: undefined }
  const plain = cli([], bare, newer)
  check('ssh: without a desktop it runs with no icon, from the file itself', plain.status === 0 && !plain.stdout.includes('applications menu') && bar.items.length === 2 && readFileSync(`/proc/${pid()}/cmdline`, 'utf8').split('\0')[1] === newer, plain.stdout + plain.stderr)
  const noBrowser = status().includes('not answered: it takes Chrome or Edge on a desktop')
  s = begin(['start', '--window'], PROGRAM, copy)
  w = await called(15)
  check('ssh: opened from the desktop later, it puts its icon there', w?.args[0] === '--list' && bar.items.length === 3 && (await s.done).exit === 0, [w?.args, bar.items.length])
  w?.answer(1)
  check('ssh: and has a browser to answer the AI chat with from then on', noBrowser && !!(await me.find(bar.items[2], 'Answer the AI chat')) && /^AI chat +not answered \(`/m.test(status()), status())
  daemons[0].kill()
  await until(() => daemons[0].exitCode !== null || daemons[0].signalCode)
  await sleep(300)
  check('session: when the desktop session ends, the program goes on without its icon', running())
  await startBus()
  bar = await panel()
  service = await notices()
  s = await begin(['start', '--hidden'], { ...PROGRAM, DISPLAY: ':94' }, copy).done
  check('session: the next login puts the icon back', s.exit === 0 && !!(await until(() => bar.items.length === 1)), [s, bar.items])
  const again = await hand()
  await again.press(bar.items[0], 'Rename…')
  w = await called()
  check('session: with its windows on the display of that login', w?.display === ':94', w)
  w?.answer(1)
  check('stop', cli(['stop']).status === 0 && !running())

  // An account that can become root without a password.
  writeFileSync(SUDO, '')
  cli(['access', 'on'])
  s = begin(['start', '--window'], PROGRAM, copy)
  w = await called(15)
  check('root: started by the desktop, a window says what the room would get, No the default', w?.args[0] === '--question' && w.args.includes('--default-cancel') && w.text.includes('could take over this whole computer') && w.text.includes('Start anyway?'), w)
  w?.answer(1)
  check('root: No starts nothing and says no more', (({ exit, out }) => exit === 4 && !out)(await s.done) && !running() && (await called(0.5)) === null)
  cli(['access', 'off'])
  const shown = bar.items.length
  s = await begin(['start', '--hidden'], PROGRAM, copy).done
  await me.close()
  // The program answers before its icon is there.
  await until(() => bar.items.length > shown)
  await again.press(bar.items.at(-1), 'Terminal access')
  w = await called()
  check('root: with access off it starts, and turning access on asks', s.exit === 0 && w?.args[0] === '--question' && w.text.includes('Turn terminal access on anyway?'), [s, w])
  w?.answer(1)
  await sleep(300)
  check('root: No leaves it off', config().access === false && status().includes('Terminal access  off'))
  cli(['stop'])
  rmSync(SUDO)

  // What a failed start says when nobody reads its output.
  writeFileSync(path.join(BIN, 'script'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  s = begin(['start', '--window'], PROGRAM, copy)
  w = await called(15)
  check('start: a failure from the desktop is shown in a window', w?.args[0] === '--text-info' && w.input.includes('urletc needs util-linux script(1).'), w)
  w?.answer(0)
  check('start: and is still a failure', (await s.done).exit === 1)
  check('notices: with an icon there, notify-send was never needed', !everCalled.some((c) => c.name === 'notify-send'))
  again.close()
} catch (e) {
  check('the run itself completes', false, e?.stack ?? e)
} finally {
  const agents = spawnSync('pgrep', ['-f', `${WORK}/.*urletc`], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean)
  for (const x of agents) if (Number(x) !== process.pid) spawnSync('kill', [x])
  for (const d of daemons) d.kill()
  rmSync(WORK, { recursive: true, force: true })
}
console.log(`=== linux: ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)
