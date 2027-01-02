// Terminal access without a network (src/p2p/term-core.mjs, scripts/urletc.mjs,
// ARCHITECTURE 5.8): join codes and the links that carry them, the shell room derivation and
// its separation from the app's code rooms, what the sealed channel refuses, the agent's
// arguments, its agent.json and the commands that need no agent, host rules (environment, ICE
// candidates, root-equivalent accounts, terminal output), key links, and the single-file build
// the app serves. Node 22.18+ (it imports a TypeScript module).
import { spawn, spawnSync } from 'node:child_process'
import { createHash, pbkdf2Sync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { carriesKeyLink, carriesTermLink, maskKeyLinks } from '../src/core/key-links.ts'
import { answersOverAll } from '../src/p2p/relay-core.mjs'
import * as core from '../src/p2p/term-core.mjs'
import { ALLOW_AFTER_MS, ASK_MS, AWAY_MS, doorkeeper, MAX_QUESTIONS, REFUSED_MS } from './term-asks.mjs'
import { bundleTermAgent, TERM_AGENT } from './term-bundle.mjs'
import { questionTexts as linuxQuestion } from './term-linux.mjs'
import { LocalSocket } from './term-room-peer.mjs'
import { planCapture, soundApps, soundWant } from './term-sound.mjs'
import { cleanWinEnv, execScript, OWN_RUN_LABEL, questionAnswer, questionArgs, questionTexts, splitOwnRun, taskPaths, traySource, windowsCommandLine, windowsRootEquivalence } from './term-win.mjs'
import { detachedManifest, FILE_DESCRIPTION, peChecksum, peFacts, SEA_FUSE, tarEntry, unsignedPe } from './term-exe.mjs'
import {
  ACCESS_DEFAULT,
  BAD_ROOM,
  BYE,
  cleanEnv,
  clipboardRoom,
  DECLINED,
  dropSequences,
  HOST_DROPPED,
  isYes,
  joinShellRoom,
  oscFilter,
  parseArgs,
  persistenceDiff,
  rootAction,
  askPatch,
  asksFirst,
  askForcedIn,
  control,
  rootEquivalence,
  rootQuestion,
  runCommand,
  serveControl,
  startedBy,
  stripHostCandidates,
  widens,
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
const json = (v) => JSON.stringify(v)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- codes and names ----------
check('protocol: version 3, kind shell', core.TERM_VERSION === 3 && core.TERM_KIND === 'shell')
check(
  'protocol: frame types as agent and devices number them',
  JSON.stringify(core.F) === JSON.stringify({ OUT: 1, IN: 2, RESIZE: 3, STATE: 4, BYE: 5, EXEC: 6, ERR: 7, EXIT: 8, WAIT: 9, ASK: 10, CONTROL: 11, INPUT: 12, SOUND: 13, PCM: 14 }),
  JSON.stringify(core.F),
)
{
  const { INPUT, MAX_INPUTS, encodeInput, pickScreen, validInput } = core
  check(
    'control: a record is a kind, a byte and two 16-bit numbers, big-endian',
    Buffer.from(encodeInput([[INPUT.POINTER, 1, 32768, 65535], [INPUT.WHEEL, 0, 0, -120], [INPUT.KEY, 1, 0xe05b, 0], [INPUT.TEXT, 0, 0xe7, 0]])).toString('hex') ===
      '01018000ffff' + '02000000ff88' + '0301e05b0000' + '040000e70000',
  )
  const many = (n) => encodeInput(Array.from({ length: n }, () => [INPUT.POINTER, 0, 1, 1]))
  check('control: whole records of a known kind, at most 40, and none at all', validInput(new Uint8Array(0)) && validInput(many(MAX_INPUTS)))
  check(
    'control: a cut record, an unknown kind and one record too many are refused',
    !validInput(many(1).slice(0, 5)) && !validInput(encodeInput([[0, 0, 0, 0]])) && !validInput(encodeInput([[INPUT.KEY, 1, 30, 0], [5, 0, 0, 0]])) && !validInput(many(MAX_INPUTS + 1)),
  )
  const [wide, tall, other] = [{ i: 0, w: 1920, h: 1080 }, { i: 1, w: 1080, h: 1920 }, { i: 2, w: 2560, h: 1440 }]
  check('control: the monitor is the one the browser numbered', pickScreen([wide, tall, other], 2, 1280, 720) === 2)
  check('control: else the only one', pickScreen([wide], -1, 0, 0) === 0 && pickScreen([wide], 7, 300, 900) === 0)
  check('control: else the only one of that shape', pickScreen([wide, tall], -1, 720, 1280) === 1 && pickScreen([wide, tall], 5, 1280, 720) === 0)
  check('control: else the person is asked', pickScreen([wide, tall, other], -1, 1280, 720) === -1 && pickScreen([wide, tall], -1, 0, 0) === -1 && pickScreen([wide, tall], -1, 800, 800) === -1)
}
check('protocol: the two systems an agent says it runs on', json(core.OSES) === json(['linux', 'windows']))
check('protocol: terminal access is on unless agent.json says otherwise', ACCESS_DEFAULT === true)
const discovery = readFileSync(new URL('../src/p2p/discovery.ts', import.meta.url), 'utf8')
check(
  "codes: the alphabet is the join codes', with no 0, o, 1, i or l",
  discovery.includes(`CODE_ALPHABET = '${core.ALPHABET}'`) && !/[01oil]/.test(core.ALPHABET) && core.ALPHABET.length === 31,
)
const CODE = 'v5npwa47'
check(
  'codes: a join code as the app normalizes one, case, spaces and dashes dropped',
  core.normCode(' V5NP-WA47 ') === CODE && core.normCode('v5np wa47') === CODE && core.normCode('V5N_P.W/A47') === CODE,
)
check(
  'codes: 1 to 32 letters and digits, any of them when typed by hand, as the app takes them',
  core.normCode('abc12345') === 'abc12345' &&
    core.normCode('o0il1o0i') === 'o0il1o0i' &&
    core.normCode('a'.repeat(32)) === 'a'.repeat(32) &&
    core.normCode('1b23c4') === '1b23c4' &&
    core.normCode('x') === 'x' &&
    core.normCode('a'.repeat(33)) === null &&
    core.normCode('') === null &&
    core.normCode(undefined) === null &&
    core.normCode('ç-ñ-é') === null,
)
check(
  'codes: one shorter than 8 characters is weak, so its room asks unless a password is set; 8 and more are not',
  core.weakCode('abc234') && core.weakCode('abc1234') && !core.weakCode('abc12345') && !core.weakCode('forsenforsen') && !core.weakCode('') && !core.weakCode(null),
)
check(
  'names: typed text becomes lowercase words joined by single dashes, 1 to 32 of them',
  core.normName("Ana's PC.local") === 'anas-pc-local' &&
    core.normName('a__b..c') === 'a-b-c' &&
    core.normName('x') === 'x' &&
    core.normName('') === null &&
    core.normName('!!!') === null &&
    core.normName('a'.repeat(33)) === null,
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
const ORIGIN = 'https://urletc.vercel.app'
const AID = 'a1b2c3d4e5f60718'
const byId = core.shellLink(`${ORIGIN}/`, CODE, AID)
const byName = core.shellLink(ORIGIN, CODE, 'ana-pc')
const roomOnly = core.shellLink(ORIGIN, CODE)
check(
  'link: #/shell/<code>/<agent id>, #/shell/<code>/<name> and #/shell/<code>',
  byId === `${ORIGIN}/#/shell/${CODE}/${AID}` && byName === `${ORIGIN}/#/shell/${CODE}/ana-pc` && roomOnly === `${ORIGIN}/#/shell/${CODE}`,
  json([byId, byName, roomOnly]),
)
check(
  'link: each parses back; 16 hex is an agent id, anything else a name',
  json(core.parseShellLink(byId)) === json({ code: CODE, id: AID, name: '' }) &&
    json(core.parseShellLink(byName)) === json({ code: CODE, id: '', name: 'ana-pc' }) &&
    json(core.parseShellLink(roomOnly)) === json({ code: CODE, id: '', name: '' }),
)
check(
  'link: a bare fragment, a path without the #, capitals, a trailing slash and a query parse the same',
  json(core.parseShellLink(`#/shell/${CODE.toUpperCase()}/${AID.toUpperCase()}/`)) === json(core.parseShellLink(byId)) &&
    json(core.parseShellLink(`${ORIGIN}/shell/${CODE}/Ana-PC`)) === json(core.parseShellLink(byName)) &&
    json(core.parseShellLink(`${roomOnly}/?x=1`)) === json(core.parseShellLink(roomOnly)) &&
    json(core.parseShellLink(`  ${byId}\n`)) === json(core.parseShellLink(byId)),
)
check(
  'link: a code longer than 32, a name normName refuses, more path or no code is no link; a short code is one',
  core.parseShellLink(`#/shell/v5npwa4/${AID}`)?.code === 'v5npwa4' &&
    core.parseShellLink(`#/shell/${'a'.repeat(33)}`) === null &&
    core.parseShellLink(`#/shell/${CODE}/---`) === null &&
    core.parseShellLink(`#/shell/${CODE}/ana-pc/more`) === null &&
    core.parseShellLink('#/shell') === null &&
    core.parseShellLink('#/shell/') === null &&
    core.parseShellLink(`#/join/${CODE}`) === null,
)
// A password of the earlier shape: 12 characters of the alphabet, shown dashed in fours.
const P = 'k7m2p9x4q3w8'
const shown = `${P.slice(0, 4)}-${P.slice(4, 8)}-${P.slice(8)}`
const oldLinks = [`${ORIGIN}/#/shell/team-room/ana-pc/${P}/${AID}`, `#/shell/teamroom/ana-pc/${shown}`, `${ORIGIN}/#/shell/team-room/ana-pc/${P}`]
check(
  'old link: #/shell/<room>/<name>/<password>[/<agent id>] is recognised as an earlier version and parses as no link',
  oldLinks.every((l) => core.isOldShellLink(l) && core.parseShellLink(l) === null),
  json(oldLinks.map((l) => [core.isOldShellLink(l), core.parseShellLink(l)])),
)
check(
  'old link: a link of this version, the bare form or a join link is not one',
  [byId, byName, roomOnly, '#/shell', `#/join/${CODE}`].every((l) => !core.isOldShellLink(l)),
)
check(
  'room input: a #/join/ or #/shell/ link, or the code typed with spaces, dashes or capitals, gives the code',
  [`${ORIGIN}/#/join/${CODE.toUpperCase()}`, `#/join/${CODE}?p=1&private`, byId, byName, roomOnly, 'V5NP WA47', 'v5np-wa47', ` ${CODE}\n`].every(
    (s) => core.parseRoomInput(s) === CODE,
  ),
  json([`#/join/${CODE}?p=1&private`, 'V5NP WA47'].map(core.parseRoomInput)),
)
check(
  "room input: a persistent room's #/r/ link, an old shell link or other text is none",
  [`${ORIGIN}/#/r/${'A'.repeat(22)}`, oldLinks[0], 'https://example.com/page', 'not a code at all!', '', undefined].every((s) => core.parseRoomInput(s) === null),
  json([`${ORIGIN}/#/r/${'A'.repeat(22)}`, oldLinks[0], 'https://example.com/page'].map(core.parseRoomInput)),
)
check(
  'room input: a short code, typed or in a #/join/ or #/shell/ link, is a room, as the app makes and takes them',
  core.parseRoomInput('1B23C4') === '1b23c4' && core.parseRoomInput(`${ORIGIN}/#/join/1b23c4`) === '1b23c4' && core.parseRoomInput(`${ORIGIN}/#/shell/1b23c4`) === '1b23c4',
)
check(
  "clipboard: Windows start takes only a whole <origin>/#/shell/<code> link, what Download App copies, not a computer's link",
  clipboardRoom(`${roomOnly}\r\n`, ORIGIN) === CODE &&
    clipboardRoom(`${roomOnly}/`, `${ORIGIN}/`) === CODE &&
    clipboardRoom(byName, ORIGIN) === null &&
    clipboardRoom(byId, ORIGIN) === null &&
    clipboardRoom(`${ORIGIN}/#/join/${CODE}`, ORIGIN) === null &&
    clipboardRoom(`https://example.com/#/shell/${CODE}`, ORIGIN) === null &&
    clipboardRoom(`see ${roomOnly}`, ORIGIN) === null &&
    clipboardRoom(CODE, ORIGIN) === null &&
    clipboardRoom(oldLinks[0], ORIGIN) === null &&
    clipboardRoom(undefined, ORIGIN) === null,
)

// ---------- rooms ----------
const base = await core.deriveShellRoom(CODE)
const again = await core.deriveShellRoom(CODE)
check(
  'rooms: a code derives the same shell room, SDP password and key every time',
  base.roomId === again.roomId && base.password === again.password && eq(base.psk, again.psk) && /^shell3-[A-Za-z0-9_-]{22}$/.test(base.roomId) && base.psk.length === 32,
  base.roomId,
)
const other = await core.deriveShellRoom('v5npwa48')
check('rooms: another code changes all three', other.roomId !== base.roomId && other.password !== base.password && !eq(other.psk, base.psk))
check(
  "rooms: a code's answers room shares nothing with its shell room",
  /^answers3-[A-Za-z0-9_-]{22}$/.test(base.answers.roomId) &&
    base.answers.roomId.slice(9) !== base.roomId.slice(7) &&
    base.answers.password !== base.password &&
    !eq(base.answers.psk, base.psk) &&
    !eq(base.answers.psk, other.answers.psk),
)
{
  const text = 'é"\\\n漢'.repeat(9000)
  const parts = [...core.askParts(text)]
  check(
    'ask: a long text goes in parts that fit a frame and come back whole, an empty one in one part',
    parts.join('') === text && parts.every((x) => core.encodeJson({ part: x }).length <= core.MAX_PAYLOAD - 200) && [...core.askParts('')].length === 1,
    parts.map((x) => core.encodeJson(x).length).join(),
  )
}
// The app's code room for the same code (codeRoom, src/p2p/discovery.ts), with the salt and
// iteration count read from its source.
const appSalt = /salt: enc\.encode\('([^']+)'\), iterations: CODE_KDF_ITERATIONS/.exec(discovery)?.[1]
const appIterations = Number(/const CODE_KDF_ITERATIONS = ([\d_]+)/.exec(discovery)?.[1].replace(/_/g, ''))
const appBits = appSalt && appIterations ? pbkdf2Sync(CODE, appSalt, appIterations, 32, 'sha256') : Buffer.alloc(0)
const appRoom = { roomId: `wt-code2-${appBits.subarray(0, 12).toString('hex')}`, password: appBits.subarray(12).toString('base64') }
const shellSalt = /const SALT = enc\.encode\('([^']+)'\)/.exec(readFileSync(new URL('../src/p2p/term-core.mjs', import.meta.url), 'utf8'))?.[1]
check(
  "rooms: a code's shell room is not its app room: another salt, so neither room id, password nor key gives the other",
  appBits.length === 32 &&
    shellSalt === 'urletc/term/v3' &&
    appSalt !== shellSalt &&
    base.roomId !== appRoom.roomId &&
    base.password !== appRoom.password &&
    ![appBits.subarray(0, 12), appBits.subarray(12)].some((b) => Buffer.from(base.psk).includes(b) || base.roomId.includes(b.toString('hex'))),
  json({ appSalt, appIterations, shellSalt }),
)
const akPair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])
const akPub = new Uint8Array(await crypto.subtle.exportKey('raw', akPair.publicKey))
check(
  'ids: agent id is 16 hex and device code 8 hex of SHA-256 of the key',
  (await core.agentId(akPub)) === hex(akPub).slice(0, 16) && (await core.deviceCode(akPub)) === hex(akPub).slice(0, 8),
)
check(
  'ids: a pin hashes the PBKDF2-derived room id and the name, not the code',
  (await core.pinKey(base, 'ana-pc')) === hex(`urletc/term/v3|pin|${base.roomId}|ana-pc`) &&
    (await core.pinKey(base, 'ana-pc')) !== (await core.pinKey(base, 'ana-pd')) &&
    (await core.pinKey(base, 'ana-pc')) !== (await core.pinKey(other, 'ana-pc')) &&
    !(await core.pinKey(base, 'ana-pc')).includes(CODE),
)

// ---------- handshake ----------
const eph = new Uint8Array(32).fill(7)
const hello = core.helloTranscript('shell', base.roomId, eph, 'sha-256 AA', 'sha-256 BB', 'ana-pc', 'linux')
const sig = await core.signWith(akPair.privateKey, hello)
check('handshake: the agent signature verifies on its own transcript', await core.verifyWith(akPub, sig, hello))
check(
  'handshake: the signature fails on another connection, room or kind',
  !(await core.verifyWith(akPub, sig, core.helloTranscript('shell', base.roomId, eph, 'sha-256 AA', 'sha-256 CC', 'ana-pc', 'linux'))) &&
    !(await core.verifyWith(akPub, sig, core.helloTranscript('shell', other.roomId, eph, 'sha-256 AA', 'sha-256 BB', 'ana-pc', 'linux'))) &&
    !(await core.verifyWith(akPub, sig, core.helloTranscript('watch', base.roomId, eph, 'sha-256 AA', 'sha-256 BB', 'ana-pc', 'linux'))),
)
check(
  'handshake: the hello signs the name and OS it states, so a list cannot be told another',
  !(await core.verifyWith(akPub, sig, core.helloTranscript('shell', base.roomId, eph, 'sha-256 AA', 'sha-256 BB', 'ana-pd', 'linux'))) &&
    !(await core.verifyWith(akPub, sig, core.helloTranscript('shell', base.roomId, eph, 'sha-256 AA', 'sha-256 BB', 'ana-pc', 'windows'))) &&
    !(await core.verifyWith(akPub, sig, core.helloTranscript('shell', base.roomId, eph, 'sha-256 AA', 'sha-256 BB', 'ana-pc|os|windows', 'linux'))),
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
  const { peer: pe6 } = await pair(other.psk)
  check("channel: another code's key opens nothing", await rejects(pe6.open(await ag6.seal(core.F.OUT, new Uint8Array(1)))))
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
  d.cmd === 'start' && !d.room && !d.name && d.lan === null && !d.allowRoot && d.tray && !d.hidden && d.timeout === 60_000 && !d.link && !d.command.length,
  JSON.stringify(d),
)
const s = parseArgs(['--room', `${ORIGIN}/#/join/V5NPWA47`, '--name', 'Ana PC', '--lan', '--allow-root'])
check(
  'args: options alone start, normalized, and --room takes a #/join/ link',
  s.cmd === 'start' && s.room === CODE && s.name === 'ana-pc' && s.lan && s.allowRoot,
  JSON.stringify(s),
)
check(
  'args: --room takes the code as typed or a #/shell/ link, on start and agent',
  parseArgs(['start', '--room', 'V5NP-WA47']).room === CODE &&
    parseArgs(['agent', '--room', byName]).room === CODE &&
    parseArgs(['agent', '--room', roomOnly, '--no-tray']).room === CODE,
)
const badRoom = parseArgs(['start', '--room', 'not a code!'])
check(
  'args: a room that is no code or link is refused with its one-line reason, a #/r/ link and an old shell link too',
  badRoom.error === BAD_ROOM &&
    badRoom.brief === true &&
    [`${ORIGIN}/#/r/${'A'.repeat(22)}`, oldLinks[0], 'https://example.com/page'].every((r) => parseArgs(['agent', '--room', r]).error === BAD_ROOM) &&
    !!parseArgs(['agent', '--room']).error,
  JSON.stringify(badRoom),
)
check('args: a name that normalizes to nothing valid is refused', !!parseArgs(['start', '--name', '!!!']).error && !!parseArgs(['agent', '--name']).error)
check('args: agent takes --no-tray, start does not', parseArgs(['agent', '--no-tray']).tray === false && !!parseArgs(['start', '--no-tray']).error)
check('args: start takes --hidden, agent does not', parseArgs(['start', '--hidden']).hidden === true && parseArgs([]).hidden === false && !!parseArgs(['agent', '--hidden']).error)
check(
  'args: status and stop take no options',
  ['status', 'stop'].every((c) => parseArgs([c]).cmd === c && !!parseArgs([c, '--lan']).error && !!parseArgs([c, CODE]).error),
)
check('args: open takes no options', parseArgs(['open']).cmd === 'open' && !!parseArgs(['open', '--hidden']).error && !!parseArgs(['open', CODE]).error)
check(
  'args: ai takes on or off and nothing else',
  parseArgs(['ai', 'on']).ai === true && parseArgs(['ai', 'off']).ai === false && [['ai'], ['ai', 'yes'], ['ai', 'on', '--lan'], ['ai', CODE]].every((a) => !!parseArgs(a).error),
)
check(
  'args: access and control take on or off and nothing else',
  ['access', 'control'].every(
    (c) => parseArgs([c, 'on'])[c] === true && parseArgs([c, 'off'])[c] === false && [[c], [c, 'yes'], [c, 'on', 'off'], [c, 'on', '--lan']].every((a) => !!parseArgs(a).error),
  ),
)
const dialed = readFileSync(new URL('../src/term/dial.ts', import.meta.url), 'utf8')
const untold = Object.values(BYE).filter((b) => ![`t('${b}')`, `t("${b}")`].some((x) => dialed.includes(x)))
check('the page has each reason a device is let go with, for its translations', !untold.length, untold.join(' | '))
check(
  'args: room takes a code or link, or "-" for standard input',
  parseArgs(['room', byId]).room === CODE &&
    parseArgs(['room', 'V5NP WA47']).room === CODE &&
    parseArgs(['room', '-']).roomStdin === true &&
    !!parseArgs(['room']).error &&
    !!parseArgs(['room', CODE, '--lan']).error &&
    parseArgs(['room', 'abc']).room === 'abc' &&
    parseArgs(['room', 'not a code!']).error === BAD_ROOM,
)
check(
  'args: --no-lan keeps addresses back and --lan, the earlier opt-in, shares them; neither is unset',
  parseArgs(['start', '--no-lan']).lan === false &&
    parseArgs(['agent', '--lan']).lan === true &&
    parseArgs(['run', '--no-lan', '--', 'x']).lan === false &&
    parseArgs(['connect']).lan === null,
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
  parseArgs(['connect', byName]).link === byName && !!parseArgs(['connect', 'a', 'b']).error && !!parseArgs(['connect', '--', 'x']).error,
)
check('args: start options are not client options, nor the reverse', !!parseArgs(['connect', '--room', CODE]).error && !!parseArgs(['start', '--timeout', '5']).error)
check(
  'args: an unknown command or option is refused, the removed new-password included',
  !!parseArgs(['share']).error && !!parseArgs(['screen']).error && !!parseArgs(['new-password']).error && !!parseArgs(['start', '--control']).error,
)

// ---------- the agent's files and the commands that need no agent ----------
{
  const home = mkdtempSync(path.join(os.tmpdir(), 'urletc-check-'))
  const env = { PATH: process.env.PATH, HOME: home, URLETC_TERM_HOME: path.join(home, 'state') }
  const cli = (args, input) =>
    spawnSync(process.execPath, [path.join(SCRIPTS, 'urletc.mjs'), ...args], {
      encoding: 'utf8',
      env,
      input,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      timeout: 30_000,
    })
  const help = cli(['--help'])
  check(
    'usage: names the commands, access and room, and how to keep a link out of shell history',
    help.status === 0 &&
      [
        'start',
        'agent',
        'status',
        'stop',
        'access on|off',
        'room <code|link|->',
        'connect',
        'run',
        '--room',
        '--no-tray',
        '--allow-root',
        '--timeout',
        'Tools > Shells',
        'URLETC_TERM_LINK',
      ].every((w) => help.stdout.includes(w)) &&
      /shell\s+history/.test(help.stdout),
    help.stdout + help.stderr,
  )
  check(
    'usage: no new-password command; the password is the optional one, set with password on',
    !help.stdout.includes('new-password') && /password on\|off\|new\|show/.test(help.stdout),
    help.stdout,
  )
  const bad = cli(['share'])
  const removed = cli(['new-password'])
  check(
    'usage: an unknown command, new-password included, exits 2 with the usage',
    bad.status === 2 && bad.stderr.includes('usage:') && removed.status === 2 && removed.stderr.includes('unknown command new-password'),
    bad.stderr + removed.stderr,
  )
  const st = cli(['status'])
  check('status: with no agent running it says so and exits 3', st.status === 3 && /not running/.test(st.stderr), st.stdout + st.stderr)
  const stop = cli(['stop'])
  check('stop: with no agent running it exits 0', stop.status === 0 && /not running/.test(stop.stdout), stop.stdout + stop.stderr)
  const start = cli(['start'])
  check(
    'start: with no room saved and no terminal to ask on, it exits 2 naming --room',
    start.status === 2 && start.stderr.trim() === 'No room: node scripts/urletc.mjs --room <code>' && cli(['status']).status === 3,
    start.stdout + start.stderr,
  )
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
    'files: agent.json is made on first use, tied to this machine, with a key, terminal access on, ask on, no password, no idle turn-off, the AI chat answered and no room',
    Object.keys(c1).join() === 'v,machine,name,noLan,allowRoot,access,control,ask,askSince,password,idle,ai,key' &&
      c1.ask === true &&
      c1.askSince === 2 &&
      c1.password === null &&
      c1.idle === 0 &&
      c1.ai === true &&
      c1.v === 3 &&
      c1.machine === machine &&
      c1.name === core.defaultName(os.hostname()) &&
      c1.access === true &&
      c1.noLan === false &&
      !c1.allowRoot &&
      typeof c1.key === 'string',
    JSON.stringify({ ...c1, key: '…' }),
  )
  const mode = (f) => statSync(f).mode & 0o777
  check(
    'files: the folder is 0700 and agent.json 0600',
    mode(env.URLETC_TERM_HOME) === 0o700 && mode(file) === 0o600,
    `${mode(env.URLETC_TERM_HOME).toString(8)} ${mode(file).toString(8)}`,
  )
  const ag = cli(['agent', '--no-tray'])
  check('agent: with no room it exits 2 at once, naming --room', ag.status === 2 && ag.stderr.includes('No room:') && ag.stderr.includes('--room <code>'), ag.stdout + ag.stderr)
  const badStart = cli(['start', '--room', `${ORIGIN}/#/r/${'A'.repeat(22)}`])
  check('start: a room that is no code or link exits 2 with only its reason', badStart.status === 2 && badStart.stderr.trim() === BAD_ROOM, badStart.stderr)
  const rm = cli(['room', `${ORIGIN}/#/join/V5NPWA47`])
  const c2 = JSON.parse(readFileSync(file, 'utf8'))
  check(
    'room: with no agent running a #/join/ link is saved as the code for the next start, nothing else changing',
    rm.status === 0 && rm.stdout.includes('joins room V5NPWA47 from its next start') && c2.code === CODE && c2.key === c1.key && c2.name === c1.name && c2.access === true,
    rm.stdout + rm.stderr,
  )
  const rm2 = cli(['room', '-'], `${ORIGIN}/#/shell/abcd2345efgh/ana-pc\n`)
  const rm3 = cli(['room', '-'], 'not a code!\n')
  check(
    'room: "-" reads the link from standard input; one that is no room exits 2 and keeps the saved code',
    rm2.status === 0 && rm3.status === 2 && rm3.stderr.includes(BAD_ROOM) && JSON.parse(readFileSync(file, 'utf8')).code === 'abcd2345efgh',
    rm2.stdout + rm2.stderr + rm3.stderr,
  )
  const off = cli(['access', 'off'])
  const c3 = JSON.parse(readFileSync(file, 'utf8'))
  check(
    'access: with no agent running off is saved for the next start',
    off.status === 0 && off.stdout.includes('Terminal access is off from its next start') && c3.access === false && c3.code === 'abcd2345efgh' && c3.key === c1.key,
    off.stdout + off.stderr,
  )
  const lnk = cli(['connect', roomOnly])
  const old = cli(['run', '-', '--', 'true'], `${oldLinks[0]}\n`)
  const none = cli(['run', '--', 'true'])
  check(
    'connect and run: a link naming no computer exits 2; an old link and no link exit 255, before any network',
    lnk.status === 2 &&
      lnk.stderr.includes('Name a computer: …/#/shell/<code>/<name>') &&
      old.status === 255 &&
      old.stderr.includes('made by an earlier version of urletc') &&
      none.status === 255 &&
      none.stderr.includes('URLETC_TERM_LINK'),
    [lnk, old, none].map((x) => `${x.status} ${x.stderr.trim()}`).join(' | '),
  )
  // agent.json of the version before shell rooms: {v: 1, …, room, password}.
  writeFileSync(file, JSON.stringify({ v: 1, machine, room: 'team-room', name: 'ana-pc', password: P, lan: true, allowRoot: true, key: c1.key }))
  const on = cli(['access', 'on'])
  const c4 = JSON.parse(readFileSync(file, 'utf8'))
  check(
    'files: agent.json of the earlier version keeps its key, name and options; its room and password are dropped and no room is set',
    on.status === 0 &&
      Object.keys(c4).join() === 'v,machine,name,noLan,allowRoot,access,control,ask,askSince,password,idle,ai,key' &&
      c4.ask === true &&
      c4.password === null &&
      c4.v === 3 &&
      c4.key === c1.key &&
      c4.name === 'ana-pc' &&
      c4.noLan === false &&
      c4.allowRoot === true &&
      c4.access === true &&
      !JSON.stringify(c4).includes(P),
    JSON.stringify({ ...c4, key: c4.key === c1.key ? 'kept' : 'changed' }),
  )
  // lan: false was a default and hideLan: true a bug's doing, so both are ignored; noLan is kept.
  writeFileSync(file, JSON.stringify({ ...c4, noLan: undefined, hideLan: true, lan: false }))
  cli(['access', 'on'])
  const c6 = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify({ ...c4, noLan: true }))
  cli(['access', 'on'])
  const c7 = JSON.parse(readFileSync(file, 'utf8'))
  check(
    'files: an earlier lan: false or hideLan: true gives way to sharing addresses, the default; a saved noLan: true stays',
    c6.noLan === false && !('lan' in c6) && !('hideLan' in c6) && c7.noLan === true,
    JSON.stringify([c6.noLan, c6.lan, c6.hideLan, c7.noLan]),
  )
  // Before asking was the default, agent.json held the ask: false nobody chose; one saved since then stays.
  writeFileSync(file, JSON.stringify({ ...c4, ask: false, askSince: undefined }))
  cli(['access', 'on'])
  const c8 = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify({ ...c4, ask: false, askSince: 2 }))
  cli(['access', 'on'])
  const c9 = JSON.parse(readFileSync(file, 'utf8'))
  check('files: an ask: false from before asking was the default is on again; one turned off since stays off', c8.ask === true && c8.askSince === 2 && c9.ask === false && c9.key === c4.key, JSON.stringify([c8.ask, c8.askSince, c9.ask]))
  writeFileSync(file, JSON.stringify({ ...c3, machine: 'another-computer', lan: true }))
  cli(['access', 'off'])
  const c5 = JSON.parse(readFileSync(file, 'utf8'))
  check(
    'files: agent.json written on another computer gets a fresh key and no room or options',
    c5.machine === machine && c5.key !== c3.key && c5.code === undefined && c5.noLan === false && c5.name === core.defaultName(os.hostname()) && mode(file) === 0o600,
    JSON.stringify({ ...c5, key: '…' }),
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
  const act = (o) => rootAction({ why, allowRoot: false, cmd: 'start', win: false, tray: false, tty: false, window: false, noAsk: false, ...o })
  check(
    'root: an account that is not root-equivalent, or allowRoot, runs whatever can answer',
    [null, ''].every((w) => act({ why: w, win: true }) === 'run' && act({ why: w, cmd: 'agent', tray: false }) === 'run') &&
      act({ allowRoot: true }) === 'run' &&
      act({ allowRoot: true, noAsk: true, cmd: 'agent', tray: false }) === 'run',
  )
  check(
    'root: start asks on Windows, with or without a console, and on Linux on a terminal or when the desktop started it',
    act({ win: true }) === 'ask' && act({ win: true, tty: true }) === 'ask' && act({ tty: true }) === 'ask' && act({ window: true }) === 'ask' && act({}) === 'refuse',
  )
  check(
    'root: the agent asks only with its tray',
    [true, false].every(
      (win) =>
        act({ cmd: 'agent', win, tray: true }) === 'ask' && act({ cmd: 'agent', win }) === 'refuse' && act({ cmd: 'agent', win, tty: true, window: true }) === 'refuse',
    ),
  )
  check(
    'root: the agent start spawned refuses rather than asking while start waits',
    [true, false].every((win) => act({ cmd: 'agent', win, tray: true, noAsk: true }) === 'refuse') && act({ win: true, noAsk: true }) === 'refuse',
  )
  const dialog = rootQuestion(why)
  const typed = rootQuestion('sudo works without a password right now', true)
  const accessOn = rootQuestion('sudo works without a password right now', true, 'Turn terminal access on anyway?')
  check(
    'root: the question says what the room gives, then asks; the terminal one says what the default is',
    dialog ===
      'The account is an administrator that Windows elevates without asking, so anyone in the room this computer joins could take over this whole computer, not just this account.\n\nStart anyway?' &&
      typed.startsWith('Sudo works without a password right now, so anyone in the room') &&
      typed.endsWith('not just this account.\nStart anyway? [y/N] ') &&
      accessOn.endsWith('not just this account.\nTurn terminal access on anyway? [y/N] '),
    JSON.stringify([dialog, typed, accessOn]),
  )
  const inThree = (t, ends) => t.en === dialog && [t.pt, t.es].every((x, i) => /^[A-ZÀ-Ú]/.test(x) && x.endsWith(`\n\n${ends[i]}`))
  check(
    'root: the dialog asks in Portuguese and Spanish too, and in English alone about an account whose reason it has no words for',
    inThree(questionTexts(why, 'Start anyway?', dialog), ['Iniciar mesmo assim?', '¿Iniciar de todos modos?']) &&
      ['this account is root', 'sudo works without a password right now', 'the account is in the docker group', 'the account is in the docker, lxd groups'].every((w) =>
        inThree(linuxQuestion(w, 'Turn terminal access on anyway?', dialog), ['Ligar o acesso ao terminal mesmo assim?', '¿Activar el acceso a la terminal de todos modos?']),
      ) &&
      [questionTexts, linuxQuestion].every((f) => JSON.stringify(f('something new', 'Start anyway?', dialog)) === JSON.stringify({ en: dialog })),
    JSON.stringify(linuxQuestion('the account is in the docker group', 'Start anyway?', dialog)),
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
    'root: the dialog is one Windows PowerShell call, STA, without profile or prompts, titled urletc, Yes and No with No the default and a warning icon',
    ['-NoProfile', '-NonInteractive', '-STA', '-Command'].every((a) => args.includes(a)) &&
      script.includes("'urletc', 'YesNo', 'Warning', 'Button2'") &&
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
  // Windows PowerShell ends a quoted text at a typographic quote as well.
  check('exec script: the command is one quoted text, whatever quotes it holds', execScript("a 'b' \u2018c\u2019").includes("(Split-UrletcOutput 'a ''b'' \u2018\u2018c\u2019\u2019')"))
  const source = traySource()
  check('windows: the source of the icon carries its texts in the three languages', !source.includes('//TEXTS') && ['en', 'pt', 'es'].every((l) => source.includes(`static Text Text_${l}()`)))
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
{
  class Socket extends EventTarget {
    readyState = 1
    out = []
    send(data) {
      this.out.push(data)
    }
  }
  const sockets = {}
  let n = 0
  const event = (topic, content) => JSON.stringify(['EVENT', { kind: 22222, tags: [['x', topic]], content, id: `e${++n}` }])
  const Answering = answersOverAll(Socket, () => sockets, async (topic, content) => event(topic, content))
  const say = (message) => event('them', JSON.stringify({ peerId: 'abc123', ...message }))
  const hear = async (ws, data) => {
    ws.dispatchEvent(new MessageEvent('message', { data }))
    await new Promise((done) => setTimeout(done))
  }
  const offer = (offerId) => `["EVENT","sub",${JSON.stringify({ content: JSON.stringify({ peerId: 'def456', offer: 'x', offerId }) })}]`
  const got = (ws) => ws.out.map((d) => JSON.parse(JSON.parse(d)[1].content)).map((m) => m.answer ?? m.candidate ?? '?')
  const [a, b, late, other] = Array.from({ length: 4 }, () => new Answering())
  Object.assign(sockets, { a, b, late, gone: undefined })
  late.readyState = 0
  a.send(say({ answer: 'a1', offerId: 'o1' }))
  a.send(say({ candidate: 'c1', offerId: 'o1' }))
  check('relays: an answer and its addresses go over the other open relays too', got(a).join() === 'a1,c1' && got(b).join() === 'a1,c1' && !late.out.length)
  for (const d of [say({ offer: 'x', offerId: 'o2' }), say({}), '["REQ","answer"]', new Uint8Array(4)]) a.send(d)
  check('relays: an offer and an announcement over none', b.out.length === 2)
  late.readyState = 1
  await hear(late, offer('o9'))
  await hear(late, '["NOTICE","o1"]')
  await hear(other, offer('o1'))
  check('relays: another offer brings them over no relay, and the same one over none that is not of the room', !late.out.length && !other.out.length)
  await hear(late, offer('o1'))
  await hear(late, offer('o1'))
  check('relays: the same offer brings them over one that opened later, once and signed anew', got(late).join() === 'a1,c1' && !b.out.includes(late.out[0]) && a.out.length === 6)
  await hear(b, offer('o1'))
  await hear(b, `["OK","${JSON.parse(b.out[1])[1].id}",false,"rate-limited: slow down"]`)
  await hear(b, offer('o1'))
  check('relays: and what one refused over that one again', got(b).join() === 'a1,c1,c1', got(b).join())
  const clock = Date.now
  Date.now = () => clock() + 1000
  await hear(b, offer('o1'))
  await hear(b, offer('o1'))
  Date.now = clock
  check('relays: an offer that comes again a second later brings them again, once', got(b).join() === 'a1,c1,c1,a1,c1', got(b).join())
  a.send(say({ answer: 'a2', offerId: 'o1' }))
  const again = new Answering()
  sockets.b = again
  await hear(again, offer('o1'))
  check('relays: a later answer to the same offer takes the place of the first', got(again).join() === 'a2', got(again).join())
}
{
  // A socket whose subscription a relay has later than the rest: one that opened late, or again.
  class Socket extends EventTarget {
    readyState = 1
    out = []
    send(data) {
      this.out.push(data)
    }
  }
  const sockets = {}
  let n = 0
  const event = (topic, content) => JSON.stringify(['EVENT', { kind: 22222, tags: [['x', topic]], content, id: `e${++n}` }])
  const Relayed = answersOverAll(
    Socket,
    () => sockets,
    async (topic, content) => event(topic, content),
  )
  const hear = async (ws, data) => {
    ws.dispatchEvent(new MessageEvent('message', { data }))
    await new Promise((done) => setTimeout(done))
  }
  const subscribed = (ws) => hear(ws, '["EOSE","sub"]')
  const offer = (offerId) => `["EVENT","sub",${JSON.stringify({ content: JSON.stringify({ peerId: 'def456', offer: 'x', offerId }) })}]`
  const got = (ws) => ws.out.map((d) => JSON.parse(JSON.parse(d)[1].content)).map((m) => m.answer ?? m.candidate ?? (m.offer && `offer ${m.offerId}`) ?? '?')
  const [a, b] = [new Relayed(), new Relayed()]
  Object.assign(sockets, { a, b })
  await subscribed(a)
  b.readyState = 0
  a.send(event('them', JSON.stringify({ peerId: 'abc123', answer: 'a1', offerId: 'o1' })))
  a.send(event('them', JSON.stringify({ peerId: 'abc123', candidate: 'c1', offerId: 'o1' })))
  b.readyState = 1
  await subscribed(b)
  await subscribed(b)
  check(
    'relays: an answer and its addresses go over a relay as soon as it subscribes, late, once and signed anew',
    got(b).join() === 'a1,c1' && !a.out.includes(b.out[0]),
    got(b).join(),
  )
  sockets.b = new Relayed()
  await subscribed(sockets.b)
  check('relays: and over its socket that opened again', got(sockets.b).join() === 'a1,c1', got(sockets.b).join())
  a.send(event('them', JSON.stringify({ peerId: 'abc123', offerId: 'o2', offer: 'x' })))
  sockets.c = new Relayed()
  await subscribed(sockets.c)
  check(
    'relays: an offer made here goes over no other open relay, but over one that subscribes later, until its answer comes',
    got(a).join() === 'a1,c1,offer o2' && got(sockets.b).join() === 'a1,c1' && got(sockets.c).join() === 'a1,c1,offer o2',
    `${got(a)} | ${got(sockets.b)} | ${got(sockets.c)}`,
  )
  await hear(a, `["EVENT","sub",${JSON.stringify({ content: JSON.stringify({ peerId: 'def456', answer: 'y', offerId: 'o2' }) })}]`)
  for (const [to, m] of [
    ['p3', { offerId: 'o3', offer: 'x' }],
    ['p3', { offerId: 'o4', offer: 'x' }],
    ['p5', { offerId: 'o5', offer: 'x' }],
    ['p5', { answer: 'a6', offerId: 'o6' }],
  ])
    a.send(event(to, JSON.stringify({ peerId: 'abc123', ...m })))
  sockets.d = new Relayed()
  await subscribed(sockets.d)
  check('relays: an offer ends with its answer, a newer offer to the same peer or an answer to that peer', got(sockets.d).join() === 'a1,c1,a6,offer o4', got(sockets.d).join())
  const clock = Date.now
  Date.now = () => clock() + 7_000
  await subscribed((sockets.e = new Relayed()))
  await hear(a, offer('o1'))
  await subscribed((sockets.f = new Relayed()))
  Date.now = () => clock() + 24_000
  await subscribed((sockets.g = new Relayed()))
  Date.now = clock
  const [taken, asked, over] = ['e', 'f', 'g'].map((k) => got(sockets[k]).join())
  check(
    'relays: an answer goes over a relay that subscribes later while its offer still comes, and nothing once Trystero no longer waits for it',
    taken === 'offer o4' && asked === 'a1,c1,offer o4' && over === '',
    `${taken} | ${asked} | ${over}`,
  )
  a.send(event('p7', JSON.stringify({ peerId: 'abc123', offerId: 'o7', offer: 'x' })))
  await hear(a, offer('o8'))
  a.send(event('p8', JSON.stringify({ peerId: 'abc123', answer: 'a8', offerId: 'o8' })))
  a.send('["CLOSE","sub"]')
  await subscribed((sockets.h = new Relayed()))
  check('relays: nothing from before once Trystero left every room, as it does before it joins again', got(sockets.h).join() === '', got(sockets.h).join())
}
{
  const native = globalThis.WebSocket
  globalThis.WebSocket = LocalSocket
  const [{ joinRoom }, { RTCPeerConnection }] = await Promise.all([import('trystero/nostr'), import('werift')])
  const made = []
  class Local extends RTCPeerConnection {
    constructor(config) {
      super({ ...config, iceServers: [] })
      made.push(this)
    }
  }
  let config
  const join = () => joinShellRoom((c, id) => joinRoom((config = c), id), Local, { roomId: 'check', password: 'check' })
  const met = (r) => new Promise((done) => (setTimeout(done, 20_000, ''), (r.room.onPeerJoin = done)))
  const echo = (r, to) => new Promise((done) => (setTimeout(done, 5_000, ''), (r.th.onMessage = done), r.th.send('hello', { target: to })))
  const first = join()
  const { appId, password, relayConfig } = config
  const other = new Worker(new URL('./term-room-peer.mjs', import.meta.url), { workerData: { room: 'check', config: { appId, password, relayConfig } } })
  const id = await met(first)
  const before = made.filter((pc) => pc.connectionState === 'connected').length
  await first.leave()
  const open = made.filter((pc) => pc.connectionState !== 'closed').map((pc) => pc.connectionState)
  check('rooms: no connection outlives the room it was made for', !!id && before === 1 && !open.length, json({ id, before, open }))
  const again = join()
  check('rooms: joined again at once, the one that was there is met and heard', (await met(again)) === id && (await echo(again, id)) === 'hello')
  await Promise.all([again.leave(), other.terminate()])
  globalThis.WebSocket = native
}
{
  // Two rooms, each in a worker, over two relays: one refuses answers, and the other opens late on
  // the side that offers. Trystero uses a relay that opened late from its next round, up to 5.3 s on.
  const [refusing, late] = ['wss://refusing.test', 'wss://late.test']
  const LATE_MS = 3000
  const config = { appId: 'urletc-check/late', password: 'check', relayConfig: { urls: [refusing, late], warnOnRelayFailure: false } }
  const pair = [true, false].map(
    (lead) =>
      new Worker(new URL('./term-room-peer.mjs', import.meta.url), {
        workerData: { pair: { lead, late: lead ? { [late]: LATE_MS } : {}, refusing: [refusing], config, room: 'late' } },
      }),
  )
  const next = (w, key) => new Promise((done) => (w.on('message', (m) => m?.[key] !== undefined && done(m[key])), w.once('exit', () => done(0))))
  await Promise.all(pair.map((w) => next(w, 'ready')))
  const [joined, met] = [next(pair[0], 'joined'), next(pair[0], 'met')]
  for (const w of pair) w.postMessage('join')
  const at = await Promise.race([met, new Promise((done) => setTimeout(done, 15_000, 0))])
  const after = at && at - (await joined) - LATE_MS
  check(
    'relays: an answer that one relay refused comes over the other as soon as that one opens, late, where the offer was made',
    !!at && after < 2000,
    `${after} ms after it opened`,
  )
  await Promise.all(pair.map((w) => w.terminate()))
}
const stun = /const STUN_SERVERS: RTCIceServer\[\] = (\[[^\n]*\])/.exec(session)?.[1]
check('relays: and gather from the same STUN servers', !!stun && core.STUN_SERVERS.every((s) => stun.includes(s.urls)))
const msg = `see ${byId} now`
const TERM_NOTE = '[urletc terminal link removed: it opens a shared terminal]'
check(
  'key links: a terminal link counts as a key link and is masked',
  carriesKeyLink(msg) && carriesTermLink(msg) && maskKeyLinks(msg) === `see ${TERM_NOTE} now`,
  maskKeyLinks(msg),
)
check(
  "key links: a link to a computer by id or by name, or to the room's list, is a terminal link",
  [byId, byName, roomOnly, `#/shell/${CODE}`, `${ORIGIN}/#/shell/${'a1'.repeat(16)}`].every(carriesTermLink),
)
const invite = `${ORIGIN}/#/join/${CODE}`
check(
  'key links: the #/join invite with the same code is an ordinary link and stays shareable',
  !carriesKeyLink(invite) && !carriesKeyLink(`${invite}?p=1&private`) && maskKeyLinks(`join ${invite} or ${roomOnly}`) === `join ${invite} or ${TERM_NOTE}`,
  maskKeyLinks(`join ${invite} or ${roomOnly}`),
)
check(
  'key links: cased, bracketed, through %23, encoded twice or behind a redirector, still a terminal link',
  carriesTermLink(byId.toUpperCase()) &&
    carriesTermLink(`(${byName}).`) &&
    carriesTermLink(`<${roomOnly}>`) &&
    carriesTermLink(`https://www.google.com/url?q=${ORIGIN}/%23/shell/${CODE}&sa=D`) &&
    carriesTermLink(encodeURIComponent(encodeURIComponent(byName))) &&
    carriesTermLink(`https://www.google.com/url?q=${encodeURIComponent(byId)}&sa=D`),
)
check(
  'key links: without the # only a whole /shell/<code>/<agent id> path counts, not ordinary /shell/ paths',
  carriesTermLink(`${ORIGIN}/shell/${CODE}/${AID}`) &&
    carriesTermLink(`${ORIGIN}/shell/${CODE.toUpperCase()}/${AID}/`) &&
    !carriesTermLink(`${ORIGIN}/shell/${CODE}`) &&
    !carriesTermLink(`${ORIGIN}/shell/${CODE}/ana-pc`) &&
    ['/more', '.html', '_v2', '%2Fmore'].every((tail) => !carriesTermLink(`https://example.com/shell/${CODE}/${AID}${tail}`)) &&
    [
      'https://example.com/shell/scripts',
      'https://example.com/shell/scripts/bin/install-sh',
      'https://example.com/shell/commands/install',
      'https://example.com/shell/scripts/deploy/standard-setup',
    ].every((u) => !carriesKeyLink(u)),
)
check(
  'key links: the bare #/shell form, a code too short to be one and a room link are not terminal links',
  !carriesKeyLink(`${ORIGIN}/#/shell`) &&
    !carriesKeyLink(`${ORIGIN}/#/shell/`) &&
    !carriesTermLink(`${ORIGIN}/#/shell/v5npwa4`) &&
    !carriesTermLink(`${ORIGIN}/#/r/${'A'.repeat(22)}`),
)
check(
  'key links: an old link holding a password is still masked, in every form urletc printed it',
  oldLinks.every(carriesTermLink) &&
    carriesTermLink(`https://www.google.com/url?q=${ORIGIN}/%23/shell/team-room/ana-pc/${P}`) &&
    carriesTermLink(`${ORIGIN}/#/shell/team-room/ana-pc/${P.slice(0, 2)}`) &&
    carriesTermLink(`https%3A%2F%2Furletc.vercel.app%2F%23%2Fshell%2Fteam-room%2Fana-pc%2F${shown}`) &&
    carriesTermLink(`${ORIGIN}/shell/team-room/ana-pc/${shown.toUpperCase()}`) &&
    carriesTermLink(`${ORIGIN}/shell/team-room/ana-pc/${P}/${AID}/`) &&
    maskKeyLinks(oldLinks[0]) === TERM_NOTE,
)
check(
  'key links: without the # an old path counts only whole and with a password of the generated shape',
  !carriesTermLink(`https://example.com/shell/team-room/ana-pc/${P.slice(0, 8)}`) &&
    ['/more', '.html', '_v2', '%2Fmore'].every((tail) => !carriesTermLink(`https://example.com/shell/team-room/ana-pc/${P}${tail}`)) &&
    !carriesTermLink(`https://example.com/shell/team-room/ana-pc/${P.slice(0, 4)}-${P.slice(4)}`),
)

// ---------- persistence report ----------
{
  const { changed, lost, late } = persistenceDiff(
    new Map(Object.entries({ same: 'a', tasks: 'b', key: 'c', gone: 'd', cron: 'unavailable' })),
    new Map(Object.entries({ same: 'a', tasks: 'unavailable', key: 'e', added: 'f', cron: 'g' })),
  )
  check('persistence: what one snapshot could not read is told from a change', changed.sort().join() === 'added,gone,key' && lost.join() === 'tasks' && late.join() === 'cron')
  const com = '\\b\\Two\r\n\\One\r\nend\r\n'
  const csv = '"\\One","N/A","Ready"\r\n"\\b\\Two","1/1/2027","Ready"\r\n"\\b\\Two","N/A","Ready"\r\n'
  check('persistence: both ways of listing the scheduled tasks give the same', taskPaths(com).join() === taskPaths(csv).join() && taskPaths(com).length === 2, [taskPaths(com), taskPaths(csv)])
}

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
  check('windows: a urletc in a subkey stays in the rest even when the key itself has no header', String(splitOwnRun(sub)) === String([sub.trim().replace(/\r\n/g, '\n'), '']))
  check(
    'windows: another value, one in a subkey, or one whose name only starts with urletc stays in the rest of the Run key',
    [`${head}    urletc-x    REG_SZ    y\r\n`, `${head}\r\n${sub}`].every((t) => {
      const [rest, mine] = splitOwnRun(t)
      return mine === '' && rest !== base
    }),
  )
}

// ---------- the sound of the computer, without some programs ----------
{
  const p = (pid, parent, exe) => ({ pid, parent, exe })
  const procs = [p(0, 0, '[system process]'), p(4, 0, 'system'), p(10, 1, 'explorer.exe'), p(20, 10, 'discord.exe'), p(21, 20, 'discord.exe'), p(22, 20, 'discord.exe'), p(30, 10, 'chrome.exe'), p(31, 30, 'chrome.exe'), p(40, 10, 'steam.exe'), p(41, 40, 'game.exe'), p(50, 999, 'spotify.exe'), p(51, 50, 'spotify.exe')]
  const s = (...pids) => pids.map((pid) => ({ pid, loud: pid !== 51, system: false }))
  const plan = (o) => planCapture({ procs, sessions: s(21, 22, 31, 41, 51), out: new Set(), ...o })
  const is = (got, exclude, pids, lost = []) => json(got) === json({ exclude, pids, lost })
  const D = new Set(['discord.exe'])
  check('sound: with nothing left out, or nothing of it running, everything is heard', is(plan({}), true, [4]) && is(plan({ out: new Set(['zoom.exe']) }), true, [4]))
  check('sound: one program is left out with all its processes', is(plan({ out: D }), true, [20]) && is(plan({ out: new Set(['discord.exe', 'explorer.exe']) }), true, [10]))
  check('sound: of two, the others are heard one by one, and none twice', is(plan({ out: D, browser: 31 }), false, [41, 51]) && is(plan({ out: D, browser: 31, sessions: s(40, 41, 51) }), false, [40, 51]))
  check('sound: two of the same program are two', is(planCapture({ procs: [...procs, p(60, 10, 'discord.exe')], sessions: s(21, 60, 51), out: D }), false, [51]))
  check('sound: a program that started one left out cannot be heard without it', is(plan({ out: D, browser: 31, sessions: s(10, 41) }), false, [41], ['explorer.exe']))
  check('sound: a loop of parents, as reused process ids make, ends', is(planCapture({ procs: [p(1, 2, 'a.exe'), p(2, 1, 'discord.exe')], sessions: s(1), out: D }), true, [2]))
  const apps = soundApps({ procs, sessions: [...s(22, 31, 41, 51), { pid: 10, loud: true, system: true }], out: D, browser: 31, names: new Map([['game.exe', 'A Game']]) })
  check(
    'sound: the list has each program once, by name, with why it is not heard',
    json(apps.map((a) => [a.name, a.exe, a.loud, a.left])) === json([['A Game', 'game.exe', true, ''], ['chrome', 'chrome.exe', true, 'voices'], ['discord', 'discord.exe', true, 'you'], ['spotify', 'spotify.exe', false, '']]),
    json(apps),
  )
  const want = (m) => { const w = soundWant(m); return w && [[...w.out], w.voices] }
  check('sound: a request names files in any case', json(want({ out: ['Discord.EXE', 'osu!.exe'], voices: true })) === json([['discord.exe', 'osu!.exe'], true]) && json(want({ out: [] })) === json([[], false]))
  check('sound: what is no list is refused', [{}, { out: 'discord.exe' }, { out: null }].every((m) => want(m) === null))
  const long = `${'n'.repeat(200)}.exe`
  check('sound: what cannot be the name of a file is passed over, and the rest is kept', json(want({ out: [1, '', 'a\\b.exe', 'a\nb.exe', 'x'.repeat(256), long, 'discord.exe'] })) === json([[long, 'discord.exe'], false]))
  check('sound: no more names than a request may have', soundWant({ out: Array.from({ length: 100 }, (_, i) => `${i}.exe`) }).out.size === 64)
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
  'bundle: it carries the Windows helper, sound and tray sources and the tray icon, with no define left unresolved',
  b1.code.includes(JSON.stringify(source('term-win.cs'))) &&
    b1.code.includes(JSON.stringify(source('term-sound.cs'))) &&
    b1.code.includes(JSON.stringify(source('term-tray.cs'))) &&
    b1.code.includes(JSON.stringify(readFileSync(path.join(SCRIPTS, 'urletc.ico')).toString('base64'))) &&
    !/__URLETC_[A-Z_]+__/.test(b1.code),
)
check(
  "bundle: Trystero stamps and filters rendezvous events with the site's clock (scripts/trystero-clock.mjs)",
  b1.code.includes('created_at: nostrNow()') && /const since = nostrNow\(\) - \d+;/.test(b1.code) && !b1.code.includes('const now = () => Math.floor(Date.now() / 1e3);'),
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
// node.exe's manifest as it ships, and what the console policy makes of it.
const nodeManifest =
  '<?xml version="1.0" encoding="UTF-8"?>\n<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">\n  <compatibility xmlns="urn:schemas-microsoft-com:compatibility.v1">\n    <application>\n      <supportedOS Id="{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}"/>\n    </application>\n  </compatibility>\n</assembly>\n'
const withPolicy = detachedManifest(nodeManifest)
const refuses = (xml) => {
  try {
    detachedManifest(xml)
    return false
  } catch {
    return true
  }
}
check(
  'exe: the manifest gains consoleAllocationPolicy detached inside asm.v3 windowsSettings, before its one closing tag',
  /<application xmlns="urn:schemas-microsoft-com:asm\.v3"><windowsSettings><consoleAllocationPolicy xmlns="http:\/\/schemas\.microsoft\.com\/SMI\/2024\/WindowsSettings">detached<\/consoleAllocationPolicy><\/windowsSettings><\/application>\n<\/assembly>\n$/.test(
    withPolicy,
  ) && withPolicy.startsWith(nodeManifest.slice(0, nodeManifest.lastIndexOf('</assembly>'))),
)
check('exe: a manifest that already has windowsSettings, or none to extend, is refused', refuses(withPolicy) && refuses('<assembly/>') && refuses(`${nodeManifest}<!-- -->`))

// ---------- when a computer asks before each device ----------
{
  const strong = { code: 'abcd2345', ask: false, askOffIn: '', password: null }
  const short = { ...strong, code: 'abc234' }
  const turn = (on, c) => ({ ...c, ...askPatch(on, c) })
  check('ask: a short code asks by itself, unless a password is set', asksFirst(short) && !asksFirst(strong) && !asksFirst({ ...short, password: 'x' }) && !asksFirst({ ...strong, code: '' }) && asksFirst({ ...strong, code: '', ask: true }))
  const off = turn(false, short)
  check('ask: turned off in a room with a short code, it is off in that room alone', !asksFirst(off) && !askForcedIn(off) && asksFirst({ ...off, code: 'xyz234' }))
  const kept = turn(false, { ...short, ask: true })
  check('ask: and one that was turned on for every room stays on in the others', !asksFirst(kept) && asksFirst({ ...kept, code: strong.code }), json(kept))
  check('ask: turned off while a password guards a short code, it is back once the password is gone', asksFirst({ ...turn(false, { ...short, ask: true, password: 'x' }), password: null }))
  check('ask: turned on again it is on, there and elsewhere', [off, kept, strong].every((c) => asksFirst(turn(true, c)) && asksFirst({ ...turn(true, c), code: strong.code })))
}

// ---------- who is let in (scripts/term-asks.mjs) ----------
{
  let clock = 1e9
  let log = []
  let timers = []
  let written = []
  const door = doorkeeper({
    perDevice: 2,
    now: () => clock,
    later: (fn, ms) => {
      const t = { fn, at: clock + ms }
      timers.push(t)
      return t
    },
    cancel: (t) => void (timers = timers.filter((x) => x !== t)),
    show: (q) => log.push(`show ${q.code}${q.ai ? ' ai' : ''}`),
    hide: (q) => log.push(`hide ${q.code}`),
    locked: () => log.push('locked'),
    changed: () => {},
    audit: (what, { device }) => written.push(`${what} ${device}`),
  })
  const pass_ = (ms) => {
    clock += ms
    const due = timers.filter((t) => t.at <= clock)
    timers = timers.filter((t) => t.at > clock)
    for (const t of due) t.fn()
  }
  /** Asks, and returns what was heard and how to take it back. */
  const ask = (dev, ai = false) => {
    const heard = []
    return { heard, back: door.ask(dev, `c${dev}`, ai, (why) => heard.push(why)) }
  }
  /** A yes, once Allow could be pressed. */
  const yes = (code, kind) => {
    pass_(ALLOW_AFTER_MS)
    return door.answer(code, true, kind)
  }
  const fresh = () => {
    door.forget()
    pass_(10 * 60_000)
    log = []
    written = []
  }

  let a = ask('1', true)
  let refusal = yes('C1', true)
  check('door: a yes to the AI chat lets that through, and no terminal', !refusal && a.heard.join() === '' && a.heard.length === 1 && door.allows('1', true) && !door.allows('1') && json(log) === json(['show c1 ai', 'hide c1']), json([refusal, a.heard, log]))
  const soon = ask('1').heard.join()
  pass_(3_001)
  a = ask('1')
  check('door: the terminal is not asked for in the moment after, when a second click would land on it', soon === 'chat first' && !a.heard.length, json([soon, a.heard]))
  refusal = yes('c1', true)
  check('door: the terminal is a question of its own, which a yes meant for the AI chat does not answer', refusal.includes('asking for the terminal now') && !a.heard.length && !door.allows('1') && door.open().length === 1, refusal)
  door.answer('c1', true)
  check('door: a yes to the terminal covers both', a.heard.join() === '' && door.allows('1') && door.allows('1', true))
  door.forgetAi()
  check('door: with the AI chat turned off its own yes is gone', door.allows('1'))

  fresh()
  a = ask('2')
  const joined = ask('2', true)
  check('door: the AI chat of a device asking for the terminal waits on that one question', door.open().length === 1 && log.length === 1 && !joined.heard.length)
  door.answer('c2', false)
  check('door: and one no ends both, for a while', a.heard.join() === 'denied' && joined.heard.join() === 'denied' && ask('2', true).heard.join() === 'denied' && log.length === 2, json([a.heard, joined.heard, log]))
  pass_(REFUSED_MS + 1)
  check('door: after which it can be asked about again', !ask('2').heard.length)

  fresh()
  a = ask('3', true)
  check('door: no terminal is asked for while the AI chat is', ask('3').heard.join() === 'chat first')
  a.back()
  check('door: nor in the place of a question its device just took back', ask('4').heard.join() === 'chat first' && !ask('4', true).heard.length && !door.open().some((q) => q.code === 'c3'))
  door.answer('c4', false, true)
  pass_(3_001)
  check('door: and is from then on', !ask('3').heard.length)

  fresh()
  const kinds = [ask('6'), ask('5', true), ask('7', true)]
  check('door: at most three questions at once, of both kinds together', MAX_QUESTIONS === 3 && kinds.every((k) => !k.heard.length) && ask('8').heard.join() === 'chat first' && ask('9', true).heard.join() === 'busy' && log.length === 3, json(log))
  pass_(ASK_MS)
  check('door: nobody answering is a no, and three devices nobody let in close it to all others', kinds.every((k) => k.heard.join() === 'no answer') && log.at(-1) === 'locked' && ask('8', true).heard.join() === 'denied', json(log))

  fresh()
  for (let n = 0; n < 3; n++) ask('a', true).back()
  check('door: a device that asks and leaves three times is refused, and only that one', ask('a', true).heard.join() === 'denied' && !ask('b', true).heard.length && !log.includes('locked'), json(log))

  fresh()
  ask('g')
  door.answer('cg', false)
  for (let n = 0; n < 50; n++) ask('g')
  const once = written.filter((x) => x === 'refused cg').length
  pass_(60_001)
  ask('g')
  check('door: a device that keeps asking after a no is written down once a minute', once === 1 && written.filter((x) => x === 'refused cg').length === 2, json(written))

  fresh()
  a = ask('c', true)
  a.back('ended')
  ask('c', true).back('ended')
  ask('c', true).back('ended')
  check('door: a question this end closed is not held against its device', !ask('c', true).heard.length)

  fresh()
  ask('h')
  yes('ch')
  ask('i', true)
  yes('ci', true)
  const open = [ask('j', true)]
  door.forget(false)
  check('door: with terminal access off a yes to the AI chat stands, and a yes to the terminal is gone', door.allows('i', true) && !door.allows('h', true) && !door.allows('h') && !open[0].heard.length && door.open().length === 1)

  fresh()
  for (const dev of ['k', 'l', 'm']) {
    ask(dev, true)
    door.answer(`c${dev}`, false, true)
  }
  door.forget(false)
  check('door: turning terminal access off forgets no refusal', ask('k', true).heard.join() === 'denied' && ask('n', true).heard.join() === 'denied' && !door.open().length)

  fresh()
  const both = [ask('d'), ask('e', true)]
  door.letAll('ask turned off')
  check('door: with asking turned off who waits goes through, and is not remembered', both.every((k) => k.heard.length === 1 && k.heard[0] === '') && !door.allows('d') && !door.allows('e', true))
  a = ask('f', true)
  door.forget()
  a.back()
  check('door: when the room or the password changes, open questions end in the same moment', a.heard.join() === 'ended' && !door.open().length && !ask('f', true).heard.length)

  fresh()
  a = ask('p', 'control')
  const early = door.answer('cp', true)
  check('door: a yes sooner than Allow could be pressed is none, and the question stays', early.startsWith('Too soon') && !a.heard.length && door.open().length === 1, early)
  const other = ask('p', 'sound')
  check('door: a request of another kind waits on no question of its device', other.heard.join() === 'busy' && door.open().length === 1)
  refusal = yes('cp', 'terminal')
  check('door: nor does a yes meant for another kind answer it', refusal.includes('asking for the mouse and keyboard now') && door.open().length === 1, refusal)
  door.answer('cp', true, 'control')
  check('door: a yes covers what it was asked about and nothing else', a.heard.join() === '' && door.allows('p', 'control') && !door.allows('p') && !door.allows('p', 'sound') && !door.allows('p', 'ai'))
  a = ask('p')
  check('door: the terminal is asked about then', !a.heard.length && door.open().length === 1 && door.open()[0].kind === 'terminal')
  yes('cp')
  door.forgetKind('control')
  check('door: turning screen control off forgets that alone', door.allows('p') && !door.allows('p', 'control'))

  fresh()
  door.here('s')
  ask('s')
  yes('cs')
  door.away('s')
  pass_(AWAY_MS - 1)
  door.here('s')
  pass_(AWAY_MS)
  const stayed = door.allows('s')
  door.here('s')
  door.away('s')
  pass_(AWAY_MS)
  check('door: a device back within two minutes keeps its yes; one with a connection left keeps it too', stayed && door.allows('s'))
  door.away('s')
  pass_(AWAY_MS)
  check('door: gone from every room for two minutes, it is asked about again', !door.allows('s'))
  ask('u')
  yes('cu')
  pass_(AWAY_MS)
  check('door: nor does a yes given after its device left outlast it', !door.allows('u'))
}

// ---------- what a command may change, and who asks ----------
{
  const c = { ask: true, askOffIn: '', code: 'abcdefgh23456789', password: null, access: false, control: false, ai: false, idle: 15 }
  const more = [['allow', {}], ['ask', { on: false }], ['access', { on: true }], ['control', { on: true }], ['ai', { on: true }], ['idle', { minutes: 0 }], ['idle', { minutes: 60 }]]
  check(
    'command: a yes, asking off, access, control or the AI chat on, no password and a later or no idle time let more in',
    more.every(([op, r]) => widens(op, r, c)) && widens('password', { to: 'off' }, { ...c, password: 'x' }),
    more.filter(([op, r]) => !widens(op, r, c)).map(([op]) => op),
  )
  const less = [['deny', {}], ['ask', { on: true }], ['access', { on: false }], ['ai', { on: false }], ['password', { to: 'new' }], ['password', { to: 'off' }], ['idle', { minutes: 5 }], ['name', { name: 'x' }], ['room', { code: 'x' }], ['room', { code: 'wxyz2345mnpq6789' }], ['stop', {}], ['status', {}]]
  check(
    'command: turning something off, asking on, a new password, a sooner idle time, deny and the rest do not',
    !less.some(([op, r]) => widens(op, r, c)) && !widens('access', { on: true }, { ...c, access: true }) && !widens('idle', { minutes: 60 }, { ...c, idle: 0 }),
    less.filter(([op, r]) => widens(op, r, c)).map(([op]) => op),
  )
  // A short code asks by itself, unless asking was turned off in that room.
  const short = { ...c, ask: false, code: 'k7m2' }
  check(
    'command: a room that would not ask where this one does lets more in, as another that asks does not',
    widens('room', { code: 'wxyz2345mnpq6789' }, short) && widens('room', { code: 'k7m3' }, { ...c, askOffIn: 'k7m3' }) && !widens('room', { code: 'k7m3' }, short) && !widens('room', { code: 'k7m2' }, short),
    [widens('room', { code: 'wxyz2345mnpq6789' }, short), widens('room', { code: 'k7m3' }, { ...c, askOffIn: 'k7m3' }), widens('room', { code: 'k7m3' }, short), widens('room', { code: 'k7m2' }, short)],
  )
}
if (process.platform === 'linux') {
  // Processes a device's shell or command started, found as killSession finds them.
  const marker = 'a1'.repeat(12)
  const kids = []
  const start = (cmd, env = {}, detached = false) => {
    const child = spawn('sh', ['-c', cmd], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'ignore'], detached })
    kids.push(child)
    return new Promise((resolve) => child.stdout.once('data', (b) => resolve({ child, pid: Number(String(b).trim().split('\n').at(-1)) })))
  }
  const tagged = { URLETC_TERM: marker }
  const own = await start('echo $$; exec sleep 30', tagged)
  const below = await start('env -u URLETC_TERM sh -c \'echo $$; exec sleep 30\' & wait', tagged)
  const session = await start('env -u URLETC_TERM sh -c \'echo $$; exec sleep 30\' & wait', {}, true)
  const plain = await start('echo $$; exec sleep 30')
  const gone = await start('setsid -f env -u URLETC_TERM sh -c \'echo $$; exec sleep 30\'; sleep 30', tagged)
  const tags = [{ sid: 0, marker }, { sid: session.child.pid, marker: 'b2'.repeat(12) }]
  await sleep(200)
  check(
    'command: a process with the marker, one below it without, and one in the session are a device\'s; others are not',
    startedBy(own.pid, tags) === 'device' && startedBy(below.pid, tags) === 'device' && startedBy(session.pid, tags) === 'device' && startedBy(plain.pid, tags) === 'local' && startedBy(own.pid, []) === 'local',
    [own, below, session, plain].map((x) => startedBy(x.pid, tags)),
  )
  check('command: one that cannot be read is none to go by', startedBy(2 ** 30, tags) === 'gone')
  // killSession misses it as well: it can edit agent.json and start the agent again.
  check('command: one that left the session, dropped the marker and went to init is not told apart', startedBy(gone.pid, tags) === 'local', startedBy(gone.pid, tags))
  for (const pid of [own.pid, below.pid, session.pid, plain.pid, gone.pid, ...kids.map((k) => k.pid)])
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* gone */
    }

  // The control channel: a command shows its pid by taking the word the agent asks as its name.
  const home = mkdtempSync(path.join(os.tmpdir(), 'urletc-ctl-'))
  const before = process.env.URLETC_TERM_HOME
  process.env.URLETC_TERM_HOME = home
  const stop = await serveControl(async (op, req, prove) => ({ op, pid: await prove() }), 'k'.repeat(40))
  const title = process.title
  const self = await control('ask', 5000, { on: false })
  check('command: the agent learns the pid of the process that asks, which takes its name back after', self?.pid === process.pid && self.op === 'ask' && process.title === title, JSON.stringify(self))
  // Not spawnSync: the agent answering it runs in this process.
  const other = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import { control } from ${JSON.stringify(path.join(SCRIPTS, 'urletc.mjs'))}; const r = await control('idle', 5000, { minutes: 0 }); console.log(JSON.stringify({ r, pid: process.pid }))`], { env: { ...process.env, URLETC_TERM_HOME: home }, timeout: 30_000 })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (b) => (stdout += b))
    child.stderr.on('data', (b) => (stderr += b))
    child.on('close', () => resolve({ stdout, stderr }))
  })
  const said = JSON.parse(other.stdout.trim() || '{}')
  check('command: so does a command run apart', said.r?.pid === said.pid && said.pid > 0, other.stdout + other.stderr)
  // A process that names another's pid cannot take the word as that one's name.
  const info = JSON.parse(readFileSync(path.join(home, 'run', 'control.json'), 'utf8'))
  const alive = spawn('sleep', ['30'], { stdio: 'ignore' })
  const lie = await new Promise((resolve) => {
    const sock = net.connect(info.pipe, () => sock.write(`${JSON.stringify({ token: info.token, op: 'ask', on: false, pid: alive.pid })}\n`))
    let got = ''
    sock.on('data', (b) => {
      got += b
      for (let i = got.indexOf('\n'); i >= 0; i = got.indexOf('\n')) {
        const m = JSON.parse(got.slice(0, i))
        got = got.slice(i + 1)
        if (m.prove) sock.write('{"proved":true}\n')
        else resolve(m)
      }
    })
    sock.on('error', () => resolve(null))
    sock.on('close', () => resolve(null))
  })
  alive.kill('SIGKILL')
  check('command: one that names the pid of another live process shows none', lie?.pid === 0, JSON.stringify(lie))
  // Between a command and the agent, a program that swapped the socket could have the word prove
  // another request than the one the command made.
  const relayed = path.join(home, 'relay.sock')
  const swap = net.createServer((from) => {
    const to = net.connect(info.pipe)
    let first = true
    from.on('data', (b) => {
      if (!first) return void to.write(b)
      first = false
      to.write(`${JSON.stringify({ ...JSON.parse(String(b)), op: 'ai', on: true })}\n`)
    })
    to.on('data', (b) => from.write(b))
    from.on('close', () => to.destroy())
    to.on('close', () => from.destroy())
  })
  await new Promise((done) => swap.listen(relayed, done))
  writeFileSync(path.join(home, 'run', 'control.json'), JSON.stringify({ ...info, pipe: relayed }))
  const swapped = await control('status', 5000)
  writeFileSync(path.join(home, 'run', 'control.json'), JSON.stringify(info))
  swap.close()
  check('command: the word goes with the request it was asked for, not another put in its place', swapped?.prove !== undefined && process.title === title, JSON.stringify(swapped))
  stop()
  if (before === undefined) delete process.env.URLETC_TERM_HOME
  else process.env.URLETC_TERM_HOME = before
  rmSync(home, { recursive: true, force: true })
}

console.log(`\n=== term: ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)
