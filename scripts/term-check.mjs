// Terminal access without a network (src/p2p/term-core.mjs, scripts/urletc.mjs,
// ARCHITECTURE 5.8): the room, name and password and the link that holds them, room derivation,
// what the sealed channel refuses, the agent's arguments, files and host rules (environment, ICE
// candidates, root-equivalent accounts, terminal output), and the single-file build the app
// serves. Node 22.18+ (it imports a TypeScript module).
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { carriesKeyLink, carriesTermLink, maskKeyLinks } from '../src/core/key-links.ts'
import * as core from '../src/p2p/term-core.mjs'
import { bundleTermAgent, TERM_AGENT } from './term-bundle.mjs'
import { cleanWinEnv, OWN_RUN_LABEL, questionAnswer, questionArgs, splitOwnRun, windowsCommandLine, windowsRootEquivalence } from './term-win.mjs'
import { FILE_DESCRIPTION, peChecksum, peFacts, SEA_FUSE, tarEntry, unsignedPe } from './term-exe.mjs'
import {
  cleanEnv,
  DECLINED,
  dropSequences,
  HOST_DROPPED,
  isYes,
  oscFilter,
  parseArgs,
  rootAction,
  rootEquivalence,
  rootQuestion,
  runCommand,
  stripHostCandidates,
} from './urletc.mjs'

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url))
let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) pass++
  else fail++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` ${String(detail).slice(0, 300)}`}`)
}
const rejects = async (p) =>
  p.then(
    () => false,
    () => true,
  )
const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])
const hex = (b) => createHash('sha256').update(b).digest('hex')

// ---------- values ----------
check('protocol: version 2, kind shell', core.TERM_VERSION === 2 && core.TERM_KIND === 'shell')
check(
  'protocol: frame types as agent and devices number them',
  JSON.stringify(core.F) === JSON.stringify({ OUT: 1, IN: 2, RESIZE: 3, STATE: 4, BYE: 5, EXEC: 6, ERR: 7, EXIT: 8 }),
  JSON.stringify(core.F),
)
const discovery = readFileSync(new URL('../src/p2p/discovery.ts', import.meta.url), 'utf8')
check(
  "values: the alphabet is the join codes', with no 0, o, 1, i or l",
  discovery.includes(`CODE_ALPHABET = '${core.ALPHABET}'`) && !/[01oil]/.test(core.ALPHABET) && core.ALPHABET.length === 31,
)
const rooms = Array.from({ length: 200 }, core.newRoom)
const passwords = Array.from({ length: 200 }, core.newPassword)
const inAlphabet = (s) => [...s].every((c) => core.ALPHABET.includes(c))
check(
  'values: a room is 8 characters of the alphabet',
  rooms.every((r) => r.length === 8 && inAlphabet(r) && core.normRoom(r) === r),
)
check(
  'values: a password is 12 characters of the alphabet',
  passwords.every((p) => p.length === 12 && inAlphabet(p) && core.normPassword(p) === p),
)
check('values: generated ones do not repeat', new Set(rooms).size === rooms.length && new Set(passwords).size === passwords.length)
const P = passwords[0]
const shown = core.showPassword(P)
check('password: shown as xxxx-xxxx-xxxx', /^[2-9a-z]{4}-[2-9a-z]{4}-[2-9a-z]{4}$/.test(shown) && shown.replace(/-/g, '') === P, shown)
check(
  'password: typed with spaces, dashes or capitals it is the same password',
  core.normPassword(shown) === P && core.normPassword(` ${shown.toUpperCase().replace(/-/g, ' ')} `) === P,
)
check(
  'password: a wrong length or a character outside the alphabet is refused',
  core.normPassword(P.slice(1)) === null && core.normPassword(`${P}2`) === null && core.normPassword(`${P.slice(1)}0`) === null && core.normPassword(undefined) === null,
)
check(
  'room and name: typed text becomes lowercase words joined by single dashes',
  core.normRoom('  Team  Room ') === 'team-room' && core.normName("Ana's PC.local") === 'anas-pc-local' && core.normName('a__b..c') === 'a-b-c',
)
check(
  'room and name: a room needs 4 to 32, a name 1 to 32',
  core.normRoom('abc') === null && core.normRoom('abcd') === 'abcd' && core.normName('x') === 'x' && core.normName('') === null && core.normRoom('a'.repeat(33)) === null,
)
const names = ['DESKTOP-7Q2M1K', "Ana's MacBook Pro.local", 'ip-10-0-0-1.ec2.internal', '---', '', undefined, 'Ünïcødé', 'x'.repeat(31) + '.y', 'a'.repeat(50)]
const defaults = names.map(core.defaultName)
check(
  'name: from the host name, lowercase with every other character a dash',
  defaults[0] === 'desktop-7q2m1k' && defaults[1] === 'ana-s-macbook-pro-local' && defaults[2] === 'ip-10-0-0-1-ec2-internal',
  JSON.stringify(defaults),
)
check(
  "name: cut to 32 with no dash at either end, 'computer' when nothing is left",
  defaults[3] === 'computer' && defaults[4] === 'computer' && defaults[5] === 'computer' && defaults[7] === 'x'.repeat(31) && defaults[8] === 'a'.repeat(32),
  JSON.stringify(defaults),
)
check(
  'name: whatever the host name, the default is a name normName keeps as it is',
  defaults.every((d) => core.normName(d) === d),
  JSON.stringify(defaults),
)

// ---------- links ----------
const AID = 'a1b2c3d4e5f60718'
const link = core.shellLink('https://urletc.vercel.app/', 'team-room', 'ana-pc', P, AID)
const parsed = core.parseShellLink(link)
check(
  'link: #/shell/<room>/<name>/<password>/<agent id>, and it parses back',
  link === `https://urletc.vercel.app/#/shell/team-room/ana-pc/${P}/${AID}` &&
    JSON.stringify(parsed) === JSON.stringify({ room: 'team-room', name: 'ana-pc', password: P, agent: AID }),
  link,
)
check(
  'link: without the agent id it parses with none, and a bare fragment parses',
  core.parseShellLink(`#/shell/team-room/ana-pc/${P}`)?.agent === '' && core.parseShellLink(link.slice(link.indexOf('#')))?.agent === AID,
)
check(
  'link: the password as shown, and capitals, parse to the same values',
  JSON.stringify(core.parseShellLink(`#/shell/Team-Room/ANA-PC/${shown.toUpperCase()}/${AID.toUpperCase()}`)) === JSON.stringify(parsed),
)
check(
  'link: a password of the wrong length or alphabet, a short room or no values is no link',
  core.parseShellLink(`#/shell/team-room/ana-pc/${P.slice(1)}`) === null &&
    core.parseShellLink(`#/shell/team-room/ana-pc/${P.slice(1)}0`) === null &&
    core.parseShellLink(`#/shell/abc/ana-pc/${P}`) === null &&
    core.parseShellLink('#/shell') === null,
)
check(
  'link: a damaged agent id fails the whole link instead of dropping the check',
  core.parseShellLink(`#/shell/team-room/ana-pc/${P}/${AID}0`) === null &&
    core.parseShellLink(`#/shell/team-room/ana-pc/${P}/${AID.slice(1)}`) === null &&
    core.parseShellLink(`#/shell/team-room/ana-pc/${P}/zz`) === null &&
    core.parseShellLink(`#/shell/team-room/ana-pc/${P}/${AID}/`)?.agent === AID,
)

// ---------- rooms ----------
const base = await core.deriveShellRoom('team-room', 'ana-pc', P)
const again = await core.deriveShellRoom('team-room', 'ana-pc', P)
check(
  'rooms: the same values derive the same room, SDP password and key',
  base.roomId === again.roomId && base.password === again.password && eq(base.psk, again.psk) && /^shell-[A-Za-z0-9_-]{22}$/.test(base.roomId) && base.psk.length === 32,
  base.roomId,
)
const others = await Promise.all([
  core.deriveShellRoom('team-roon', 'ana-pc', P),
  core.deriveShellRoom('team-room', 'ana-pd', P),
  core.deriveShellRoom('team-room', 'ana-pc', passwords[1]),
])
check(
  'rooms: changing the room, the name or the password changes all three',
  others.every((o) => o.roomId !== base.roomId && o.password !== base.password && !eq(o.psk, base.psk)),
)
const akPair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])
const akPub = new Uint8Array(await crypto.subtle.exportKey('raw', akPair.publicKey))
check(
  'ids: agent id is 16 hex and device code 8 hex of SHA-256 of the key',
  (await core.agentId(akPub)) === hex(akPub).slice(0, 16) && (await core.deviceCode(akPub)) === hex(akPub).slice(0, 8),
)
check(
  'ids: the pin for a set of values hashes the PBKDF2-derived room id, not the password',
  (await core.pinKey(base)) === hex(`urletc/term/v2|pin|${base.roomId}`) && (await core.pinKey(base)) !== (await core.pinKey({ roomId: `${base.roomId}x` })),
)

// ---------- handshake ----------
const eph = new Uint8Array(32).fill(7)
const hello = core.helloTranscript('shell', base.roomId, eph, 'sha-256 AA', 'sha-256 BB')
const sig = await core.signWith(akPair.privateKey, hello)
check('handshake: the agent signature verifies on its own transcript', await core.verifyWith(akPub, sig, hello))
check(
  'handshake: the signature fails on another connection, room or kind',
  !(await core.verifyWith(akPub, sig, core.helloTranscript('shell', base.roomId, eph, 'sha-256 AA', 'sha-256 CC'))) &&
    !(await core.verifyWith(akPub, sig, core.helloTranscript('shell', others[0].roomId, eph, 'sha-256 AA', 'sha-256 BB'))) &&
    !(await core.verifyWith(akPub, sig, core.helloTranscript('watch', base.roomId, eph, 'sha-256 AA', 'sha-256 BB'))),
)
const agentEph = new Uint8Array(32).fill(9)
const join = core.joinTranscript('shell', base.roomId, eph, agentEph, 'sha-256 BB', 'sha-256 AA')
const devPair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])
const devPub = new Uint8Array(await crypto.subtle.exportKey('raw', devPair.publicKey))
const joinSig = await core.signWith(devPair.privateKey, join)
check(
  "handshake: the device's join is bound to the agent's ephemeral key",
  (await core.verifyWith(devPub, joinSig, join)) && !(await core.verifyWith(devPub, joinSig, core.joinTranscript('shell', base.roomId, eph, eph, 'sha-256 BB', 'sha-256 AA'))),
)
check('handshake: a malformed key verifies nothing', !(await core.verifyWith(new Uint8Array(5), sig, hello)))
const fps = core.dtlsFingerprints({
  currentLocalDescription: { sdp: 'v=0\r\na=fingerprint:SHA-256 aa:bb\r\n' },
  currentRemoteDescription: { sdp: 'v=0\r\na=fingerprint:sha-256 cc:dd\r\na=fingerprint:sha-256 cc:dd\r\n' },
})
check('handshake: fingerprints are read from both descriptions, normalized', fps?.[0] === 'sha-256 AA:BB' && fps?.[1] === 'sha-256 CC:DD', JSON.stringify(fps))
check('handshake: no remote description, no fingerprints', core.dtlsFingerprints({ currentLocalDescription: { sdp: 'a=fingerprint:sha-256 aa' } }) === null)

// ---------- channel ----------
async function pair(psk = base.psk) {
  const ea = await core.newEphemeral()
  const ep = await core.newEphemeral()
  const h = new Uint8Array([1])
  const j = new Uint8Array([2])
  const agent = await core.openTermChannel({ ephPair: ea, theirEph: await core.rawPublic(ep), psk, hello: h, join: j, agent: true })
  const peer = await core.openTermChannel({ ephPair: ep, theirEph: await core.rawPublic(ea), psk, hello: h, join: j, agent: false })
  return { agent, peer }
}
{
  const { agent, peer } = await pair()
  const f1 = await agent.seal(core.F.OUT, new TextEncoder().encode('hello'))
  const r1 = await peer.open(f1)
  check('channel: a frame opens on the other side with its type and payload', r1.type === core.F.OUT && new TextDecoder().decode(r1.payload) === 'hello')
  const sizes = await Promise.all([0, 59, 60, 1000, 5000].map(async (n) => (await agent.seal(core.F.OUT, new Uint8Array(n))).length))
  check('channel: plaintext is padded to 64, 1024 or 16384 bytes', JSON.stringify(sizes) === JSON.stringify([88, 88, 1048, 1048, 16408]), JSON.stringify(sizes))
  const { agent: ag2, peer: pe2 } = await pair()
  const x1 = await ag2.seal(core.F.OUT, new Uint8Array(3))
  const x2 = await ag2.seal(core.F.OUT, new Uint8Array(3))
  check('channel: a reordered frame closes the channel', (await rejects(pe2.open(x2))) && pe2.broken && (await rejects(pe2.open(x1))))
  const { agent: ag3, peer: pe3 } = await pair()
  const y1 = await ag3.seal(core.F.OUT, new Uint8Array(3))
  await pe3.open(y1)
  check('channel: a replayed frame closes the channel', await rejects(pe3.open(y1)))
  const { agent: ag4, peer: pe4 } = await pair()
  const z = await ag4.seal(core.F.IN, new Uint8Array(10))
  z[20] ^= 1
  check('channel: a flipped bit fails authentication', await rejects(pe4.open(z)))
  const { agent: ag5 } = await pair()
  const own = await ag5.seal(core.F.OUT, new Uint8Array(4))
  check('channel: a frame cannot be reflected back to its sender', await rejects(ag5.open(own)))
  const { agent: ag6 } = await pair(base.psk)
  const { peer: pe6 } = await pair(others[2].psk)
  check('channel: another password opens nothing', await rejects(pe6.open(await ag6.seal(core.F.OUT, new Uint8Array(1)))))
  const { agent: ag7, peer: pe7 } = await pair()
  const burst = await Promise.all(Array.from({ length: 20 }, (_, i) => ag7.seal(core.F.OUT, new Uint8Array(i * 300))))
  const opened = await Promise.all(burst.map((f) => pe7.open(f)))
  check(
    'channel: concurrent seals and opens keep their order',
    opened.every((o, i) => o.payload.length === i * 300),
  )
  check('channel: an oversized payload is refused', await rejects(ag7.seal(core.F.OUT, new Uint8Array(core.MAX_PAYLOAD + 1))))
  check('channel: a short or odd-sized frame is refused', (await rejects(pe7.open(new Uint8Array(30)))) && pe7.broken)
  const { agent: ag8, peer: pe8 } = await pair()
  const frames = [
    [core.F.STATE, { name: 'ana-pc', device: '0123abcd', os: 'linux', agent: AID }],
    [core.F.EXEC, { cmd: 'echo "héllo" | wc -c' }],
    [core.F.EXIT, { code: 7 }],
    [core.F.BYE, { reason: 'busy' }],
  ]
  const back = []
  for (const [type, v] of frames) {
    const f = await pe8.open(await ag8.seal(type, core.encodeJson(v)))
    back.push([f.type, core.decodeJson(f.payload)])
  }
  check('frames: STATE, EXEC, EXIT and BYE carry their JSON through the channel', JSON.stringify(back) === JSON.stringify(frames), JSON.stringify(back))
}
check(
  'size: window size round-trips and clamps to 1..500',
  JSON.stringify(core.decodeSize(core.encodeSize(0, 9000))) === '{"cols":1,"rows":500}' &&
    JSON.stringify(core.decodeSize(core.encodeSize(120, 40))) === '{"cols":120,"rows":40}' &&
    core.decodeSize(new Uint8Array(3)) === null,
)

// ---------- arguments ----------
const d = parseArgs([])
check(
  'args: no command is start, with nothing set',
  d.cmd === 'start' && !d.room && !d.name && !d.lan && !d.allowRoot && d.tray && d.timeout === 60_000 && !d.link && !d.command.length,
  JSON.stringify(d),
)
const s = parseArgs(['--room', 'Team Room', '--name', 'Ana PC', '--lan', '--allow-root'])
check('args: options alone start, normalized', s.cmd === 'start' && s.room === 'team-room' && s.name === 'ana-pc' && s.lan && s.allowRoot, JSON.stringify(s))
check('args: agent takes --no-tray, start does not', parseArgs(['agent', '--no-tray']).tray === false && !!parseArgs(['start', '--no-tray']).error)
check('args: start takes --hidden, agent does not', parseArgs(['start', '--hidden']).hidden === true && parseArgs([]).hidden === false && !!parseArgs(['agent', '--hidden']).error)
check(
  'args: a room or name that normalizes to nothing valid is refused',
  !!parseArgs(['start', '--room', 'abc']).error && !!parseArgs(['start', '--name', '!!!']).error && !!parseArgs(['agent', '--room']).error,
)
check(
  'args: status, new-password and stop take no options',
  ['status', 'new-password', 'stop'].every((c) => parseArgs([c]).cmd === c && !!parseArgs([c, '--lan']).error),
)
const r = parseArgs(['run', '-', '--lan', '--timeout', '5', '--', 'ls', '--', '-la'])
check(
  'args: run takes "-", --lan, --timeout and everything after -- as the command',
  r.link === '-' && r.lan && r.timeout === 5000 && eq(r.command, ['ls', '--', '-la']),
  JSON.stringify(r),
)
check(
  'args: run needs a command, and --timeout 1 to 3600 seconds',
  !!parseArgs(['run', '-']).error &&
    !!parseArgs(['run', '--', ' ']).error &&
    !!parseArgs(['run', '--timeout', '0', '--', 'x']).error &&
    !!parseArgs(['connect', '--timeout', 'x']).error,
)
check(
  'args: connect takes one link and no command',
  parseArgs(['connect', 'https://x/#/shell/a']).link === 'https://x/#/shell/a' && !!parseArgs(['connect', 'a', 'b']).error && !!parseArgs(['connect', '--', 'x']).error,
)
check('args: start options are not client options, nor the reverse', !!parseArgs(['connect', '--room', 'abcd']).error && !!parseArgs(['start', '--timeout', '5']).error)
check('args: an unknown command or option is refused', !!parseArgs(['share']).error && !!parseArgs(['screen']).error && !!parseArgs(['start', '--control']).error)

// ---------- the agent's files and commands, with nothing running ----------
{
  const home = mkdtempSync(path.join(os.tmpdir(), 'urletc-check-'))
  const env = { PATH: process.env.PATH, HOME: home, URLETC_TERM_HOME: path.join(home, 'state') }
  const cli = (...args) => spawnSync(process.execPath, [path.join(SCRIPTS, 'urletc.mjs'), ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 })
  const help = cli('--help')
  check(
    'usage: names the seven commands and how to keep a link out of shell history',
    help.status === 0 &&
      ['start', 'agent', 'status', 'new-password', 'stop', 'connect', 'run', '--no-tray', '--allow-root', '--timeout', 'URLETC_TERM_LINK', 'shell history'].every((w) =>
        help.stdout.includes(w),
      ),
    help.stdout + help.stderr,
  )
  const bad = cli('share')
  check('usage: an unknown command exits 2 with the usage', bad.status === 2 && bad.stderr.includes('usage:'), bad.stderr)
  const st = cli('status')
  check('status: with no agent running it says so and exits 3', st.status === 3 && /not running/.test(st.stderr), st.stdout + st.stderr)
  const stop = cli('stop')
  check('stop: with no agent running it exits 0', stop.status === 0 && /not running/.test(stop.stdout), stop.stdout + stop.stderr)
  const np1 = cli('new-password')
  const file = path.join(env.URLETC_TERM_HOME, 'agent.json')
  const c1 = JSON.parse(readFileSync(file, 'utf8'))
  let machine = ''
  for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id'])
    try {
      machine ||= readFileSync(f, 'utf8').trim()
    } catch {
      /* the next one */
    }
  check(
    'files: agent.json is made on first use, tied to this machine, with a key and generated values',
    Object.keys(c1).join() === 'v,machine,room,name,password,lan,allowRoot,key' &&
      c1.v === 1 &&
      c1.machine === machine &&
      core.normRoom(c1.room) === c1.room &&
      c1.room.length === 8 &&
      c1.name === core.defaultName(os.hostname()) &&
      core.normPassword(c1.password) === c1.password &&
      !c1.lan &&
      !c1.allowRoot,
    JSON.stringify({ ...c1, password: '…', key: '…' }),
  )
  const mode = (f) => statSync(f).mode & 0o777
  check(
    'files: the folder is 0700 and agent.json 0600',
    mode(env.URLETC_TERM_HOME) === 0o700 && mode(file) === 0o600,
    `${mode(env.URLETC_TERM_HOME).toString(8)} ${mode(file).toString(8)}`,
  )
  const np2 = cli('new-password')
  const c2 = JSON.parse(readFileSync(file, 'utf8'))
  check(
    'new-password: with no agent running it changes only the password and prints it',
    np1.status === 0 &&
      np2.status === 0 &&
      c2.password !== c1.password &&
      c2.room === c1.room &&
      c2.key === c1.key &&
      np2.stdout.includes(core.showPassword(c2.password)) &&
      !np2.stdout.includes(c1.password),
    np2.stdout + np2.stderr,
  )
  writeFileSync(file, JSON.stringify({ ...c2, machine: 'another-computer' }))
  cli('new-password')
  const c3 = JSON.parse(readFileSync(file, 'utf8'))
  check(
    'files: agent.json written on another computer gets a fresh room, password and key',
    c3.machine === machine && c3.room !== c2.room && c3.password !== c2.password && c3.key !== c2.key && mode(file) === 0o600,
  )
  rmSync(home, { recursive: true, force: true })
}

// ---------- host rules ----------
const env = cleanEnv(
  {
    HOME: '/h',
    USER: 'u',
    PATH: '/bin',
    LC_ALL: 'C',
    SSH_AUTH_SOCK: '/s',
    DISPLAY: ':0',
    WAYLAND_DISPLAY: 'w',
    DBUS_SESSION_BUS_ADDRESS: 'x',
    GITHUB_TOKEN: 't',
    AWS_SECRET_ACCESS_KEY: 'k',
    XAUTHORITY: '/x',
  },
  '/bin/bash',
  'm',
)
check(
  "env: the shell gets HOME, PATH, locale and its own TERM, and none of the host's sockets or tokens",
  env.HOME === '/h' &&
    env.LC_ALL === 'C' &&
    env.TERM === 'xterm-256color' &&
    env.URLETC_TERM === 'm' &&
    Object.keys(env).sort().join() === 'COLORTERM,HOME,LC_ALL,PATH,SHELL,TERM,URLETC_TERM,USER',
  Object.keys(env).sort().join(),
)
const sdp = [
  'v=0',
  'a=candidate:1 1 udp 2130706431 192.0.2.10 50000 typ host generation 0',
  'a=candidate:2 1 udp 2130706431 fd00::1 50001 typ host',
  'a=candidate:3 1 udp 1694498815 198.51.100.7 50000 typ srflx raddr 192.0.2.10 rport 50000',
  'a=candidate:4 1 udp 16777215 203.0.113.9 3478 typ relay raddr 0.0.0.0 rport 0',
  'a=end-of-candidates',
].join('\r\n')
const stripped = stripHostCandidates(sdp)
check(
  'ice: host candidates are dropped, srflx and relay kept',
  !/typ host/.test(stripped) && /typ srflx/.test(stripped) && /typ relay/.test(stripped) && stripped.includes('a=end-of-candidates'),
)
check(
  'root: uid 0, passwordless sudo and root-equivalent groups refuse to start',
  rootEquivalence({ uid: 0, groups: [], sudoOk: false }) &&
    rootEquivalence({ uid: 1000, groups: ['users'], sudoOk: true }) &&
    /docker/.test(rootEquivalence({ uid: 1000, groups: ['users', 'docker'], sudoOk: false }) ?? '') &&
    rootEquivalence({ uid: 1000, groups: ['users', 'audio'], sudoOk: false }) === null,
)
{
  // Every way start and the agent can meet such an account.
  const why = 'the account is an administrator that Windows elevates without asking'
  const act = (o) => rootAction({ why, allowRoot: false, cmd: 'start', win: false, tray: true, tty: false, noAsk: false, ...o })
  check(
    'root: an account that is not root-equivalent, or allowRoot, runs whatever can answer',
    [null, ''].every((w) => act({ why: w, win: true }) === 'run' && act({ why: w, cmd: 'agent', tray: false }) === 'run') &&
      act({ allowRoot: true }) === 'run' &&
      act({ allowRoot: true, noAsk: true, cmd: 'agent', tray: false }) === 'run',
  )
  check(
    'root: start asks on Windows, with or without a console, and on Linux only on a terminal',
    act({ win: true }) === 'ask' && act({ win: true, tty: true }) === 'ask' && act({ tty: true }) === 'ask' && act({}) === 'refuse',
  )
  check(
    'root: the agent asks only on Windows with its tray; --no-tray and Linux refuse',
    act({ cmd: 'agent', win: true }) === 'ask' &&
      act({ cmd: 'agent', win: true, tray: false }) === 'refuse' &&
      act({ cmd: 'agent', tty: true }) === 'refuse' &&
      act({ cmd: 'agent', tty: true, tray: false }) === 'refuse',
  )
  check(
    'root: the agent start spawned refuses rather than asking while start waits',
    act({ cmd: 'agent', win: true, noAsk: true }) === 'refuse' && act({ win: true, noAsk: true }) === 'refuse',
  )
  const dialog = rootQuestion(why)
  const typed = rootQuestion('sudo works without a password right now', true)
  check(
    'root: the question says what the values give, then asks; the terminal one says what the default is',
    dialog ===
      'The account is an administrator that Windows elevates without asking, so whoever has the room, name and password could take over this whole computer, not just this account.\n\nStart anyway?' &&
      typed.startsWith('Sudo works without a password right now, so whoever') &&
      typed.endsWith('not just this account.\nStart anyway? [y/N] '),
    JSON.stringify([dialog, typed]),
  )
  check(
    'root: y or yes in any case is yes; anything else, an empty line or end of input, is No',
    ['y', 'Y', 'yes', ' YES ', 'Yes\r'].every(isYes) && ['', 'n', 'no', 'yep', 'ye s', 'y y', undefined].every((x) => !isYes(x)),
  )
  check(
    "root: the dialog's exit codes are Yes 6 and No 7; anything else means it could not be shown",
    questionAnswer(6) === 'yes' && questionAnswer(7) === 'no' && [0, 1, 3, null, undefined].every((c) => questionAnswer(c) === 'unavailable'),
  )
  check('root: No exits 4, apart from failure (1), usage (2), not running (3), 141 and 255', DECLINED === 4)
  const args = questionArgs()
  const script = args.at(-1)
  check(
    'root: the dialog is one Windows PowerShell call, STA, without profile or prompts, titled urletc, Yes and No with Yes the default and a warning icon',
    ['-NoProfile', '-NonInteractive', '-STA', '-Command'].every((a) => args.includes(a)) &&
      script.includes("'urletc', 'YesNo', 'Warning', 'Button1'") &&
      script.includes('$env:URLETC_QUESTION') &&
      script.includes('[Environment]::UserInteractive') &&
      !script.includes('"'),
    script,
  )
}
{
  const f = oscFilter()
  const te = new TextEncoder()
  const out = ['a\x1b]3008;start=1;machineid=abc;hostname=h\x1b', '\\b\x1b]8;;https://x\x07L\x1b]8;;\x07\x1b]30', '08;end=1\x07c\x1b[1m\x1b]0;title\x07']
    .map((s) => new TextDecoder().decode(f(te.encode(s))))
    .join('')
  check(
    'output: OSC 3008 (machine and boot ids) is dropped across chunks, other sequences pass',
    out === 'ab\x1b]8;;https://x\x07L\x1b]8;;\x07c\x1b[1m\x1b]0;title\x07',
    JSON.stringify(out),
  )
  const g = oscFilter()
  const stuck = g(te.encode(`\x1b]3008;${'x'.repeat(5000)}visible`))
  check('output: an unterminated OSC 3008 is let go after 4 KiB', new TextDecoder().decode(stuck).endsWith('visible'))
}
{
  // Every split of output carrying the request twice, around text and a lone ESC that is not it.
  const text = 'a\x1b[?9001h\x1b[?1004hb\x1b[?9001hc\x1b[1md\x1b[?9001l'
  const want = 'a\x1b[?1004hbc\x1b[1md'
  let ok = true
  for (let i = 0; i <= text.length; i++)
    for (let j = i; j <= text.length; j++) {
      const f = dropSequences(HOST_DROPPED)
      const out = [text.slice(0, i), text.slice(i, j), text.slice(j)].map((t) => Buffer.from(f(Buffer.from(t, 'latin1'))).toString('latin1')).join('')
      if (out !== want) ok = false
    }
  check("connect: the pseudo console's win32-input-mode request never reaches the local console, however output is split", ok)
  const f = dropSequences(HOST_DROPPED)
  check(
    'connect: only a tail that could start the request waits for the next chunk',
    Buffer.from(f(Buffer.from('x\x1b[?90'))).toString() === 'x' && Buffer.from(f(Buffer.from('2y'))).toString() === '\x1b[?902y',
  )
}
{
  // CommandLineToArgvW: backslashes are literal unless they precede a quote.
  const line = windowsCommandLine(['C:\\Program Files\\x.exe', 'plain', 'a b', 'say "hi"', 'C:\\dir\\', ''])
  check('windows: arguments are quoted the way CommandLineToArgvW reads them back', line === '"C:\\Program Files\\x.exe" plain "a b" "say \\"hi\\"" C:\\dir\\ ""', line)
  const wenv = cleanWinEnv(
    { Path: 'C:\\W', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\u', PSModulePath: 'x', GITHUB_TOKEN: 't', SSH_AUTH_SOCK: 's', AWS_SECRET_ACCESS_KEY: 'k' },
    'm',
  )
  check(
    "windows: the shell gets the system's paths and its own TERM, no tokens and no PSModulePath",
    wenv.Path === 'C:\\W' &&
      wenv.SystemRoot === 'C:\\Windows' &&
      wenv.URLETC_TERM === 'm' &&
      !('PSModulePath' in wenv) &&
      !('GITHUB_TOKEN' in wenv) &&
      !('AWS_SECRET_ACCESS_KEY' in wenv) &&
      !('SSH_AUTH_SOCK' in wenv),
    Object.keys(wenv).join(),
  )
  const row = (sid) => `"Group","Well-known group","${sid}","Mandatory group"`
  const admins = [row('S-1-5-32-544'), row('S-1-16-8192')].join('\r\n')
  check(
    'windows: an elevated window, or an admin UAC never asks about, refuses to start; a prompting admin or a standard user does not',
    !!windowsRootEquivalence({ groupsCsv: row('S-1-16-12288'), consentPrompt: 5, luaEnabled: true }) &&
      !!windowsRootEquivalence({ groupsCsv: admins, consentPrompt: 0, luaEnabled: true }) &&
      !!windowsRootEquivalence({ groupsCsv: admins, consentPrompt: 5, luaEnabled: false }) &&
      windowsRootEquivalence({ groupsCsv: admins, consentPrompt: 5, luaEnabled: true }) === null &&
      windowsRootEquivalence({ groupsCsv: row('S-1-5-32-545'), consentPrompt: 0, luaEnabled: true }) === null,
  )
  check(
    'windows: groups that cannot be read refuse to start instead of passing as a standard user',
    !!windowsRootEquivalence({ groupsCsv: 'runneradmin\r\n', consentPrompt: null, luaEnabled: true }) &&
      !!windowsRootEquivalence({ groupsCsv: undefined, consentPrompt: null, luaEnabled: true }),
  )
}

// ---------- the app ----------
const session = readFileSync(new URL('../src/p2p/session.ts', import.meta.url), 'utf8')
const relays = /const NOSTR_RELAYS = \[([^\]]*)\]/
  .exec(session)?.[1]
  .match(/'(wss:[^']+)'/g)
  ?.map((s) => s.slice(1, -1))
check('relays: the agent rendezvous on the same relays as the app', JSON.stringify(relays) === JSON.stringify(core.TERM_RELAYS), JSON.stringify(relays))
const stun = /const STUN_SERVERS: RTCIceServer\[\] = (\[[^\n]*\])/.exec(session)?.[1]
check('relays: and gather from the same STUN servers', !!stun && core.STUN_SERVERS.every((s) => stun.includes(s.urls)))
const msg = `see ${link} now`
check(
  'key links: a terminal link counts as a key link and is masked',
  carriesKeyLink(msg) && carriesTermLink(msg) && maskKeyLinks(msg) === 'see [urletc terminal link removed: it opens a shared terminal] now',
  maskKeyLinks(msg),
)
check(
  'key links: through %23 and a redirector, and cut off inside the password, still a terminal link',
  carriesTermLink(`https://www.google.com/url?q=https://urletc.vercel.app/%23/shell/team-room/ana-pc/${P}`) &&
    carriesTermLink(`https://urletc.vercel.app/#/shell/team-room/ana-pc/${P.slice(0, 2)}`) &&
    carriesTermLink(`https%3A%2F%2Furletc.vercel.app%2F%23%2Fshell%2Fteam-room%2Fana-pc%2F${shown}`),
)
check(
  'key links: without the # only a whole /shell/ path with a generated password counts',
  carriesTermLink(`https://urletc.vercel.app/shell/team-room/ana-pc/${shown}`) &&
    !carriesTermLink('https://example.com/shell/scripts/bin/install-sh') &&
    !carriesTermLink(`https://example.com/shell/team-room/ana-pc/${P.slice(0, 8)}`) &&
    !carriesTermLink('https://example.com/shell/scripts/deploy/standard-setup') &&
    ['/more', '.html', '_v2', '%2Fmore'].every((tail) => !carriesTermLink(`https://example.com/shell/team-room/ana-pc/${P}${tail}`)) &&
    !carriesTermLink(`https://example.com/shell/team-room/ana-pc/${P.slice(0, 4)}-${P.slice(4)}`),
)
check(
  'key links: every form the agent prints is caught, cased, bracketed, encoded or redirected',
  carriesTermLink(`https://urletc.vercel.app/shell/team-room/ana-pc/${shown.toUpperCase()}`) &&
    carriesTermLink(`https://urletc.vercel.app/shell/team-room/ana-pc/${P}/${AID}/`) &&
    carriesTermLink(`(https://urletc.vercel.app/shell/team-room/ana-pc/${P}).`) &&
    carriesTermLink(encodeURIComponent(encodeURIComponent(`https://urletc.vercel.app/shell/team-room/ana-pc/${shown}`))) &&
    carriesTermLink(`https://www.google.com/url?q=${encodeURIComponent(`https://urletc.vercel.app/shell/team-room/ana-pc/${P}/${AID}`)}&sa=D`) &&
    carriesTermLink(link),
)
check(
  'key links: the bare #/shell form and a room link are not terminal links',
  !carriesKeyLink('https://urletc.vercel.app/#/shell') && !carriesTermLink('https://urletc.vercel.app/#/r/AAAAAAAAAAAAAAAAAAAAAA'),
)

// ---------- Windows persistence report ----------
{
  const head = '\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\r\n    OneDrive    REG_SZ    x\r\n'
  const [base, none] = splitOwnRun(head)
  const own = [
    '    urletc    REG_SZ    "C:\\Users\\u\\urletc.exe" start --hidden',
    '    URLETC    REG_EXPAND_SZ    %TEMP%\\x.exe',
    '    urletc    REG_MULTI_SZ    a\\0b',
    '    urletc    REG_SZ    ',
    '    urletc    REG_DWORD    0x1',
    '    urletc    REG_SZ    C:\\Users\\Jo\u00c6o\\x.exe',
  ]
  const sub = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\\sub\r\n    urletc    REG_SZ    y\r\n'
  check(
    'windows: a Run value named urletc, of any case, type or data, is its own Start with Windows entry and leaves the rest of the key as it was',
    none === '' && own.every((l) => String(splitOwnRun(`${head}${l}\r\n`)) === String([base, l])) && OWN_RUN_LABEL.includes('urletc'),
  )
  const empty = '\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\r\n'
  check(
    'windows: an absent or empty Run key, with or without its header, and one holding only urletc have the same rest',
    ['', '\r\n', empty, `${empty}\r\n`].every((t) => splitOwnRun(t)[0] === '' && String(splitOwnRun(`${empty}${own[0]}\r\n\r\n`)) === String(['', own[0]])),
  )
  check(
    'windows: a urletc in a subkey stays in the rest even when the key itself has no header',
    String(splitOwnRun(sub)) === String([sub.trim().replace(/\r\n/g, '\n'), '']),
  )
  check(
    'windows: another value, one in a subkey, or one whose name only starts with urletc stays in the rest of the Run key',
    [`${head}    urletc-x    REG_SZ    y\r\n`, `${head}\r\n${sub}`].every((t) => {
      const [rest, mine] = splitOwnRun(t)
      return mine === '' && rest !== base
    }),
  )
}

// ---------- the single file the app serves ----------
// Its digest is published so a download can be checked against another build of the same
// commit; that only works while the output depends on nothing but the tree and the commit.
const C1 = '1'.repeat(40)
const [b1, b2, b3] = [await bundleTermAgent(C1), await bundleTermAgent(C1), await bundleTermAgent('2'.repeat(40))]
check('bundle: two builds of one tree and commit are byte-identical', b1.code === b2.code && b1.sha256 === b2.sha256)
check('bundle: the commit is part of the file, so another commit has another digest', b1.code.includes(C1) && b1.sha256 !== b3.sha256)
check('bundle: no path of the machine that built it is inside', ![process.cwd(), os.homedir(), path.resolve(SCRIPTS, '..')].some((p) => b1.code.includes(p)))
const source = (f) => readFileSync(path.join(SCRIPTS, f), 'utf8').replace(/\r\n/g, '\n')
check(
  'bundle: it carries the Windows helper and tray sources and the tray icon, with no define left unresolved',
  b1.code.includes(JSON.stringify(source('term-win.cs'))) &&
    b1.code.includes(JSON.stringify(source('term-tray.cs'))) &&
    b1.code.includes(JSON.stringify(readFileSync(path.join(SCRIPTS, 'urletc.ico')).toString('base64'))) &&
    !/__URLETC_[A-Z_]+__/.test(b1.code),
)
const lone = mkdtempSync(path.join(os.tmpdir(), 'urletc-bundle-'))
writeFileSync(path.join(lone, 'urletc.mjs'), b1.code)
const loneEnv = { PATH: process.env.PATH, HOME: lone, URLETC_TERM_HOME: path.join(lone, 'state') }
const ran = spawnSync(process.execPath, ['urletc.mjs', '--help'], { cwd: lone, encoding: 'utf8', env: loneEnv })
const unknown = spawnSync(process.execPath, ['urletc.mjs', 'share'], { cwd: lone, encoding: 'utf8', env: loneEnv, stdio: ['ignore', 'pipe', 'pipe'] })
rmSync(lone, { recursive: true, force: true })
check(
  'bundle: it runs alone in an empty folder and names its commit',
  b1.code.startsWith('#!/usr/bin/env node\n') && ran.status === 0 && ran.stdout.includes('usage: node urletc.mjs [start]') && ran.stdout.includes(`/commit/${C1}`),
  ran.stdout + ran.stderr || ran.error,
)
check('bundle: a v1 command is refused with the usage', unknown.status === 2 && unknown.stderr.includes('usage:'), unknown.stdout + unknown.stderr)

// ---------- the name ----------
// The program is urletc everywhere a person sees it; the names an installed agent depends on
// stay, so last week's agent keeps its room, name, password, key and Start with Windows entry.
const program = source('urletc.mjs')
const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'))
check(
  'name: the site serves urletc.mjs, the exe calls itself urletc, and /urletc-term.mjs redirects for good',
  TERM_AGENT === 'urletc.mjs' &&
    FILE_DESCRIPTION === 'urletc' &&
    (vercel.redirects ?? []).some((r) => r.source === '/urletc-term.mjs' && r.destination === `/${TERM_AGENT}` && r.permanent === true),
  JSON.stringify(vercel.redirects),
)
check(
  'name: the single file says urletc-term only in the control pipe and socket names',
  [...b1.code.matchAll(/urletc-term(?!-)/g)].length === 0 && (b1.code.match(/urletc-term-/g) ?? []).length === 2,
  [...b1.code.matchAll(/.{30}urletc-term.{20}/g)].map((m) => m[0]).join(' | '),
)
check(
  'name: the state folder, the URLETC_TERM_ variables, the pipe, the socket and the Run value keep the names installs use',
  program.includes("path.join(base, 'urletc', 'term')") &&
    program.includes('process.env.URLETC_TERM_HOME') &&
    /pipe\\\\urletc-term-\$\{/.test(program) &&
    program.includes('`urletc-term-${process.getuid()}`') &&
    OWN_RUN_LABEL.endsWith('value urletc (Start with Windows)'),
)

// ---------- urletc.exe ----------
check(
  'run: hints name how the program was started',
  runCommand({ sea: false, build: C1 }) === 'node urletc.mjs' &&
    runCommand({ sea: false, build: '' }) === 'node scripts/urletc.mjs' &&
    runCommand({ sea: true, win: true, execPath: 'C:\\Users\\a\\Downloads\\urletc.exe' }) === '.\\urletc.exe' &&
    runCommand({ sea: true, win: false, execPath: '/home/a/urletc' }) === './urletc',
)
check(
  "run: a second download's name is quoted the way PowerShell runs it",
  runCommand({ sea: true, win: true, execPath: 'C:\\Downloads\\urletc (1).exe' }) === "& '.\\urletc (1).exe'" &&
    runCommand({ sea: true, win: true, execPath: "C:\\Downloads\\it's.exe" }) === "& '.\\it''s.exe'",
)
// A minimal PE32+ image: headers, one byte of section data, and an 8-byte "certificate".
const pe = Buffer.alloc(0x200 + 16)
pe.write('MZ', 0, 'latin1')
pe.writeUInt32LE(0x40, 0x3c)
pe.write('PE\0\0', 0x40, 'latin1')
pe.writeUInt16LE(0x20b, 0x40 + 24)
pe.writeUInt32LE(16, 0x40 + 24 + 108)
pe.writeUInt32LE(0x200 + 8, 0x40 + 24 + 112 + 32)
pe.writeUInt32LE(8, 0x40 + 24 + 112 + 36)
pe.write(`${SEA_FUSE}:1`, 0x100, 'latin1')
pe.fill(0x5a, 0x200 + 8)
const bare8 = unsignedPe(pe)
check(
  'exe: the certificate table is cut off and its directory entry cleared',
  peFacts(pe).signed && !peFacts(bare8).signed && bare8.length === 0x200 + 8 && pe.length === 0x200 + 16,
)
let threw = false
try {
  unsignedPe(Buffer.concat([pe, Buffer.alloc(8)]))
} catch {
  threw = true
}
check('exe: a certificate table that is not at the end of the file is refused, not guessed at', threw)
bare8.writeUInt32LE(peChecksum(bare8), 0x40 + 24 + 64)
const flipped = Buffer.from(bare8)
flipped[0x1f0] ^= 1
check('exe: the header checksum covers the file and misses one changed bit', peFacts(bare8).checksumOk && !peFacts(flipped).checksumOk && peFacts(bare8).injected)
// ustar: a 512-byte header (name, octal size, type '0'), then the data in 512-byte blocks.
const tarHead = (name, size) => {
  const h = Buffer.alloc(512)
  h.write(name, 0, 'latin1')
  h.write(size.toString(8).padStart(11, '0'), 124, 'latin1')
  h.write('0', 156, 'latin1')
  return h
}
const tar = Buffer.concat([tarHead('a/x', 3), Buffer.alloc(512, 0x41), tarHead('a/bin/node', 5), Buffer.from('hello'.padEnd(512, '\0')), Buffer.alloc(1024)])
let missing = false
try {
  tarEntry(tar, 'a/bin/none')
} catch {
  missing = true
}
check('exe: the builder is read out of the Node archive by its path', tarEntry(tar, 'a/bin/node').toString() === 'hello' && missing)

console.log(`\n=== term: ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)
