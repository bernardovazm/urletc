// Terminal share without a network (src/p2p/term-core.mjs, scripts/urletc-term.mjs,
// ARCHITECTURE 5.8): links and their canonical form, room separation, what the sealed channel
// refuses, and the agent's rules for arguments, the shell's environment, ICE candidates,
// root-equivalent accounts and terminal output, and the single-file build the app serves.
// Node 22.18+ (it imports a TypeScript module).
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import os from 'node:os'
import path from 'node:path'
import { carriesKeyLink, carriesTermLink, maskKeyLinks } from '../src/core/key-links.ts'
import * as core from '../src/p2p/term-core.mjs'
import { bundleTermAgent } from './term-bundle.mjs'
import { crc32, HeldInput, pngTile, TileScreen } from './term-screen.mjs'
import { cleanWinEnv, windowsCommandLine, windowsRootEquivalence } from './term-win.mjs'
import { findCookie, parseDisplay } from './term-x11.mjs'
import { peChecksum, peFacts, SEA_FUSE, tarEntry, unsignedPe } from './term-exe.mjs'
import { cleanEnv, dropSequences, HOST_DROPPED, MENU, menuChoice, oscFilter, parseArgs, parseDuration, rootEquivalence, runCommand, stripHostCandidates } from './urletc-term.mjs'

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

// ---------- links ----------
const K = core.newTermSecret()
const A = core.newTermSecret()
const url = core.termLink('https://urletc.vercel.app/', 'control', K, A)
const parsed = core.parseTermLink(url)
check(
  'link: 43 characters after #/control/, and it parses back',
  /#\/control\/[A-Za-z0-9_-]{43}$/.test(url) && parsed?.kind === 'control' && eq(parsed.K, K) && eq(parsed.A, A),
  url,
)
check('link: a bare fragment parses', core.parseTermLink(url.slice(url.indexOf('#')))?.kind === 'control')
const frag = url.split('/').pop()
check('link: one character short, or one too many, is no link', core.parseTermLink(`#/watch/${frag.slice(1)}`) === null && core.parseTermLink(`#/watch/${frag}x`) === null)
// 43 characters carry 258 bits for 256, so a canonical link's last character has its low 2
// bits clear (alphabet index a multiple of 4). The next character up sets one of those
// bits, decodes to the same 32 bytes, and must not count as the same link.
const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const last = B64U.indexOf(frag[42])
const nonCanonical = frag.slice(0, 42) + B64U[last + 1]
check(
  'link: a non-canonical encoding of the same bytes is refused',
  last % 4 === 0 && eq(core.fromB64u(nonCanonical), core.fromB64u(frag)) && core.parseTermLink(`#/watch/${nonCanonical}`) === null,
  frag[42],
)
check('link: another route word is no terminal link', core.parseTermLink(url.replace('#/control/', '#/r/')) === null)
check('session code: four groups of four hex digits', /^[0-9a-f]{4}(-[0-9a-f]{4}){3}$/.test(core.sessionCode(A)))

// ---------- rooms ----------
const w = await core.deriveTermRoom('watch', K, A)
const c = await core.deriveTermRoom('control', K, A)
const A2 = A.slice()
A2[0] ^= 1
const c2 = await core.deriveTermRoom('control', K, A2)
check('rooms: watch and control links of one secret are separate rooms', w.roomId !== c.roomId && w.password !== c.password && !eq(w.psk, c.psk))
check('rooms: swapping the agent id in a link names another room', c.roomId !== c2.roomId && c.password !== c2.password && !eq(c.psk, c2.psk))
check('rooms: an unknown kind is refused', await rejects(core.deriveTermRoom('admin', K, A)))
check('rooms: the agent id is the first 16 bytes of SHA-256 of its key', (await core.agentId(new Uint8Array(32))).length === 16)

// ---------- handshake ----------
const ak = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])
const akPub = new Uint8Array(await crypto.subtle.exportKey('raw', ak.publicKey))
const eph = new Uint8Array(32).fill(7)
const hello = core.helloTranscript('control', c.roomId, eph, 'sha-256 AA', 'sha-256 BB')
const sig = await core.signWith(ak.privateKey, hello)
check('handshake: the agent signature verifies on its own transcript', await core.verifyWith(akPub, sig, hello))
check(
  'handshake: the signature fails on another connection, room or kind',
  !(await core.verifyWith(akPub, sig, core.helloTranscript('control', c.roomId, eph, 'sha-256 AA', 'sha-256 CC'))) &&
    !(await core.verifyWith(akPub, sig, core.helloTranscript('control', w.roomId, eph, 'sha-256 AA', 'sha-256 BB'))) &&
    !(await core.verifyWith(akPub, sig, core.helloTranscript('watch', c.roomId, eph, 'sha-256 AA', 'sha-256 BB'))),
)
check('handshake: a malformed key verifies nothing', !(await core.verifyWith(new Uint8Array(5), sig, hello)))
const fps = core.dtlsFingerprints({
  currentLocalDescription: { sdp: 'v=0\r\na=fingerprint:SHA-256 aa:bb\r\n' },
  currentRemoteDescription: { sdp: 'v=0\r\na=fingerprint:sha-256 cc:dd\r\na=fingerprint:sha-256 cc:dd\r\n' },
})
check('handshake: fingerprints are read from both descriptions, normalized', fps?.[0] === 'sha-256 AA:BB' && fps?.[1] === 'sha-256 CC:DD', JSON.stringify(fps))
check('handshake: no remote description, no fingerprints', core.dtlsFingerprints({ currentLocalDescription: { sdp: 'a=fingerprint:sha-256 aa' } }) === null)

// ---------- channel ----------
async function pair(psk = c.psk) {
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
  const a = await agent.seal(core.F.OUT, new Uint8Array(3))
  const b = await agent.seal(core.F.OUT, new Uint8Array(3))
  const { agent: ag2, peer: pe2 } = await pair()
  const x1 = await ag2.seal(core.F.OUT, new Uint8Array(3))
  const x2 = await ag2.seal(core.F.OUT, new Uint8Array(3))
  check('channel: a reordered frame closes the channel', (await rejects(pe2.open(x2))) && pe2.broken && (await rejects(pe2.open(x1))))
  void a
  void b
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
  const { agent: ag6 } = await pair(c.psk)
  const { peer: pe6 } = await pair(w.psk)
  check('channel: another link key opens nothing', await rejects(pe6.open(await ag6.seal(core.F.OUT, new Uint8Array(1)))))
  const { agent: ag7, peer: pe7 } = await pair()
  const burst = await Promise.all(Array.from({ length: 20 }, (_, i) => ag7.seal(core.F.OUT, new Uint8Array(i * 300))))
  const opened = await Promise.all(burst.map((f) => pe7.open(f)))
  check(
    'channel: concurrent seals and opens keep their order',
    opened.every((o, i) => o.payload.length === i * 300),
  )
  check('channel: an oversized payload is refused', await rejects(ag7.seal(core.F.OUT, new Uint8Array(core.MAX_PAYLOAD + 1))))
  check('channel: a short or odd-sized frame is refused', (await rejects(pe7.open(new Uint8Array(30)))) && pe7.broken)
}
check(
  'size: window size round-trips and clamps to 1..500',
  JSON.stringify(core.decodeSize(core.encodeSize(0, 9000))) === '{"cols":1,"rows":500}' && core.decodeSize(new Uint8Array(3)) === null,
)

// ---------- agent rules ----------
check(
  'args: durations in s, m and h',
  parseDuration('90s') === 90_000 && parseDuration('15m') === 900_000 && parseDuration('2h') === 7_200_000 && Number.isNaN(parseDuration('soon')),
)
const d = parseArgs(['share'])
check(
  'args: the defaults are watch-only, approval on, 3 viewers, 1 h, 15 min idle',
  !d.control && d.approve && d.viewers === 3 && d.ttl === 3_600_000 && d.idle === 900_000 && !d.lan && !d.allowRoot,
)
check(
  'args: out-of-range limits are refused',
  !!parseArgs(['share', '--ttl', '25h']).error &&
    !!parseArgs(['share', '--viewers', '9']).error &&
    !!parseArgs(['share', '--idle', '2h']).error &&
    !!parseArgs(['share', '--bogus']).error,
)
check('args: everything after -- is the command', JSON.stringify(parseArgs(['share', '--', 'htop', '-d', '5']).command) === '["htop","-d","5"]')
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
  'root: uid 0, passwordless sudo and root-equivalent groups refuse --control',
  rootEquivalence({ uid: 0, groups: [], sudoOk: false }) &&
    rootEquivalence({ uid: 1000, groups: ['users'], sudoOk: true }) &&
    /docker/.test(rootEquivalence({ uid: 1000, groups: ['users', 'docker'], sudoOk: false }) ?? '') &&
    rootEquivalence({ uid: 1000, groups: ['users', 'audio'], sudoOk: false }) === null,
)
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

// ---------- screen share ----------
{
  const p = core.decodePointer(core.encodePointer(core.POINTER_KIND.WHEEL, 1919, 1079, 0, -3, 7))
  check(
    'screen: pointer frames round-trip, and a bad kind, button or length is refused',
    p?.kind === core.POINTER_KIND.WHEEL &&
      p.x === 1919 &&
      p.y === 1079 &&
      p.dx === -3 &&
      p.dy === 7 &&
      core.decodePointer(core.encodePointer(5, 0, 0)) === null &&
      core.decodePointer(core.encodePointer(core.POINTER_KIND.DOWN, 0, 0, core.BUTTONS)) === null &&
      core.decodePointer(new Uint8Array(9)) === null,
    JSON.stringify(p),
  )
  const k = core.decodeKey(core.encodeKey('ShiftLeft', true))
  check(
    'screen: key frames carry a known KeyboardEvent.code only',
    k?.code === 'ShiftLeft' &&
      k.down &&
      core.decodeKey(core.encodeKey('KeyA', false))?.down === false &&
      core.decodeKey(core.encodeKey('Fn', true)) === null &&
      core.decodeKey(Uint8Array.of(2, 65)) === null,
  )
  const codes = Object.entries(core.KEY_CODES)
  const evdev = codes.map(([, v]) => v[0])
  const scan = codes.map(([, v]) => v[1])
  check(
    'screen: every key maps to one Linux input code and one set-1 scan code, none shared',
    codes.length > 100 &&
      new Set(evdev).size === codes.length &&
      new Set(scan).size === codes.length &&
      evdev.every((n) => n > 0 && n < 248) &&
      scan.every((n) => (n & 0xff) > 0 && (n >> 8 === 0 || n >> 8 === 0xe0)),
    codes.length,
  )
  check('screen: ACK carries a 32-bit sequence', core.decodeAck(core.encodeAck(0xfffffffe)) === 0xfffffffe && core.decodeAck(new Uint8Array(3)) === null)
  const png = Uint8Array.of(1, 2, 3)
  const tilesMsg = core.encodeScreen(core.SCREEN_OP.TILES, { tiles: [{ x: 64, y: 128, w: 64, h: 7, png }] })
  const dt = core.decodeScreen(tilesMsg)
  check(
    'screen: SIZE, TILES and END round-trip',
    JSON.stringify(core.decodeScreen(core.encodeScreen(core.SCREEN_OP.SIZE, { width: 2560, height: 1440 }))) === '{"op":1,"width":2560,"height":1440}' &&
      JSON.stringify(core.decodeScreen(core.encodeScreen(core.SCREEN_OP.END, { seq: 9, x: 3, y: 4 }))) === '{"op":3,"seq":9,"x":3,"y":4}' &&
      dt?.tiles.length === 1 &&
      dt.tiles[0].x === 64 &&
      dt.tiles[0].h === 7 &&
      eq(dt.tiles[0].png, png),
  )
  const bigTile = core.encodeScreen(core.SCREEN_OP.TILES, { tiles: [{ x: 0, y: 0, w: 65, h: 1, png }] })
  check(
    'screen: a truncated, padded or oversized tile is refused',
    core.decodeScreen(tilesMsg.subarray(0, tilesMsg.length - 1)) === null &&
      core.decodeScreen(Uint8Array.of(...tilesMsg, 0)) === null &&
      core.decodeScreen(bigTile) === null &&
      core.decodeScreen(Uint8Array.of(9)) === null,
  )

  // A minimal PNG reader for what pngTile writes: 8-bit RGB, filters None, Sub and Up.
  const readPng = (b) => {
    const buf = Buffer.from(b)
    let o = 8
    let w = 0
    let h = 0
    const idat = []
    let crcOk = true
    while (o < buf.length) {
      const n = buf.readUInt32BE(o)
      const type = buf.toString('latin1', o + 4, o + 8)
      crcOk &&= crc32(buf.subarray(o + 4, o + 8 + n)) === buf.readUInt32BE(o + 8 + n)
      if (type === 'IHDR') [w, h] = [buf.readUInt32BE(o + 8), buf.readUInt32BE(o + 12)]
      if (type === 'IDAT') idat.push(buf.subarray(o + 8, o + 8 + n))
      o += 12 + n
    }
    const raw = inflateSync(Buffer.concat(idat))
    const row = w * 3
    const out = Buffer.alloc(row * h)
    for (let r = 0; r < h; r++) {
      const f = raw[r * (row + 1)]
      for (let i = 0; i < row; i++) {
        const x = raw[r * (row + 1) + 1 + i]
        const left = i >= 3 ? out[r * row + i - 3] : 0
        const up = r ? out[(r - 1) * row + i] : 0
        out[r * row + i] = (x + (f === 1 ? left : f === 2 ? up : 0)) & 0xff
      }
    }
    return { w, h, rgb: out, crcOk }
  }
  const W = 150
  const H = 70
  const img = Buffer.alloc(W * H * 4)
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4
      img[o] = (x * 7) & 0xff // B
      img[o + 1] = y < 30 ? 200 : (x * y) & 0xff // G
      img[o + 2] = x > 100 ? 17 : (y * 3) & 0xff // R
    }
  const tile = readPng(pngTile(img, W * 4, 128, 64, 22, 6))
  let same = tile.w === 22 && tile.h === 6 && tile.crcOk
  for (let y = 0; y < 6 && same; y++)
    for (let x = 0; x < 22; x++) {
      const s = ((64 + y) * W + 128 + x) * 4
      const d = (y * 22 + x) * 3
      if (tile.rgb[d] !== img[s + 2] || tile.rgb[d + 1] !== img[s + 1] || tile.rgb[d + 2] !== img[s]) same = false
    }
  check('screen: a tile PNG decodes to the same pixels, edge tile included', same, `${tile.w}x${tile.h} crc ${tile.crcOk}`)

  const ts = new TileScreen()
  const first = ts.update(img, W, H)
  const next = Buffer.from(img)
  next[(65 * W + 140) * 4] ^= 1 // one pixel in the bottom-right tile (col 2, row 1)
  const changed = ts.update(next, W, H)
  check(
    'screen: the first capture is a resize, then only the tile that changed is reported',
    first === 'resized' && ts.cols === 3 && ts.rows === 2 && JSON.stringify(changed) === '[5]' && JSON.stringify(ts.update(next, W, H)) === '[]',
    JSON.stringify(changed),
  )
  const noisy = Buffer.alloc(1024 * 1024 * 4)
  for (let i = 0; i < noisy.length; i++) noisy[i] = (i * 2654435761) >>> 24
  const ns = new TileScreen()
  ns.update(noisy, 1024, 1024)
  const all = Array.from({ length: ns.count }, (_, i) => i)
  const frames = ns.payloads(all)
  const back = frames.map((f) => core.decodeScreen(f))
  check(
    'screen: tile updates split into frames within the payload limit, every tile once',
    frames.length > 1 &&
      frames.every((f) => f.length <= core.MAX_PAYLOAD) &&
      back.every((m) => m?.op === core.SCREEN_OP.TILES) &&
      back.reduce((n, m) => n + m.tiles.length, 0) === all.length,
    frames.map((f) => f.length).join(),
  )
  const calls = []
  const held = new HeldInput({ key: (c, d) => calls.push(`k${c}${d ? 1 : 0}`), button: (b, d) => calls.push(`b${b}${d ? 1 : 0}`) })
  held.key('ControlLeft', true)
  held.key('KeyA', true)
  held.key('KeyA', false)
  held.key('KeyB', false)
  held.button(0, true)
  held.release()
  held.release()
  check(
    'screen: what a controller holds is let go when it leaves, and an unknown release is dropped',
    calls.join() === 'kControlLeft1,kKeyA1,kKeyA0,b01,kControlLeft0,b00',
    calls.join(),
  )
  check('screen: args refuse a command after --', !!parseArgs(['screen', '--', 'htop']).error && parseArgs(['screen', '--control']).control)
}
{
  check(
    'x11: DISPLAY :N and :N.S name the local socket, a remote display is refused',
    parseDisplay(':0')?.socket === '/tmp/.X11-unix/X0' && parseDisplay(':12.0')?.number === '12' && parseDisplay('host:0') === null && parseDisplay(undefined) === null,
  )
  const entry = (family, address, number, name, data) => {
    const s = (v) => {
      const b = Buffer.from(v, 'latin1')
      const l = Buffer.alloc(2)
      l.writeUInt16BE(b.length)
      return Buffer.concat([l, b])
    }
    const f = Buffer.alloc(2)
    f.writeUInt16BE(family)
    return Buffer.concat([f, s(address), s(number), s(name), s(data)])
  }
  const file = Buffer.concat([
    entry(256, 'other', '0', 'MIT-MAGIC-COOKIE-1', 'wronghost'),
    entry(256, 'box', '1', 'MIT-MAGIC-COOKIE-1', 'otherdisplay'),
    entry(256, 'box', '0', 'XDM-AUTHORIZATION-1', 'otherscheme'),
    entry(65535, '', '0', 'MIT-MAGIC-COOKIE-1', 'wild'),
    entry(256, 'box', '0', 'MIT-MAGIC-COOKIE-1', 'mine'),
  ])
  check(
    'x11: the cookie for this host and display wins over a wildcard; a truncated file still yields what was read',
    findCookie(file, '0', 'box')?.toString() === 'mine' &&
      findCookie(file, '0', 'nobox')?.toString() === 'wild' &&
      findCookie(file, '7', 'box') === null &&
      findCookie(file.subarray(0, file.length - 3), '0', 'box')?.toString() === 'wild',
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
    'windows: an elevated window, or an admin UAC never asks about, refuses --control; a prompting admin or a standard user does not',
    !!windowsRootEquivalence({ groupsCsv: row('S-1-16-12288'), consentPrompt: 5, luaEnabled: true }) &&
      !!windowsRootEquivalence({ groupsCsv: admins, consentPrompt: 0, luaEnabled: true }) &&
      !!windowsRootEquivalence({ groupsCsv: admins, consentPrompt: 5, luaEnabled: false }) &&
      windowsRootEquivalence({ groupsCsv: admins, consentPrompt: 5, luaEnabled: true }) === null &&
      windowsRootEquivalence({ groupsCsv: row('S-1-5-32-545'), consentPrompt: 0, luaEnabled: true }) === null,
  )
  check(
    'windows: groups that cannot be read refuse --control instead of passing as a standard user',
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
const msg = `see ${core.termLink('https://urletc.vercel.app', 'watch', K, A)} now`
check(
  'key links: a terminal link counts as a key link and is masked',
  carriesKeyLink(msg) && carriesTermLink(msg) && maskKeyLinks(msg) === 'see [urletc terminal link removed: it opens a shared terminal] now',
  maskKeyLinks(msg),
)
check(
  'key links: through %23 and a redirector too, and a room link is not a terminal link',
  carriesTermLink(`https://www.google.com/url?q=https://urletc.vercel.app/%23/control/${frag}`) && !carriesTermLink('https://urletc.vercel.app/#/r/AAAAAAAAAAAAAAAAAAAAAA'),
)

// ---------- the single file the app serves ----------
// Its digest is published so a download can be checked against another build of the same
// commit; that only works while the output depends on nothing but the tree and the commit.
const C1 = '1'.repeat(40)
const [b1, b2, b3] = [await bundleTermAgent(C1), await bundleTermAgent(C1), await bundleTermAgent('2'.repeat(40))]
check('bundle: two builds of one tree and commit are byte-identical', b1.code === b2.code && b1.sha256 === b2.sha256)
check('bundle: the commit is part of the file, so another commit has another digest', b1.code.includes(C1) && b1.sha256 !== b3.sha256)
check('bundle: no path of the machine that built it is inside', ![process.cwd(), os.homedir(), path.resolve(import.meta.dirname, '..')].some((p) => b1.code.includes(p)))
const lone = mkdtempSync(path.join(os.tmpdir(), 'urletc-term-bundle-'))
writeFileSync(path.join(lone, 'urletc-term.mjs'), b1.code)
const ran = spawnSync(process.execPath, ['urletc-term.mjs', '--help'], { cwd: lone, encoding: 'utf8', env: { PATH: process.env.PATH } })
const bare = spawnSync(process.execPath, ['urletc-term.mjs'], { cwd: lone, encoding: 'utf8', env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] })
rmSync(lone, { recursive: true, force: true })
check(
  'bundle: it runs alone in an empty folder and names its commit',
  b1.code.startsWith('#!/usr/bin/env node\n') && ran.status === 0 && ran.stdout.includes('usage: node urletc-term.mjs share') && ran.stdout.includes(`/commit/${C1}`),
  ran.stdout + ran.stderr || ran.error,
)
check(
  'bundle: with no command and no console it prints the usage instead of a menu',
  bare.status === 2 && bare.stderr.includes('usage:') && !bare.stdout.includes('Press 1'),
  bare.stdout + bare.stderr,
)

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
  check("host console: the pseudo console's win32-input-mode request never reaches it, however output is split", ok)
  const f = dropSequences(HOST_DROPPED)
  check(
    'host console: only a tail that could start the request waits for the next chunk',
    Buffer.from(f(Buffer.from('x\x1b[?90'))).toString() === 'x' && Buffer.from(f(Buffer.from('2y'))).toString() === '\x1b[?902y',
  )
}

// ---------- urletc-term.exe ----------
check(
  'run: hints name how the program was started',
  runCommand({ sea: false, build: C1 }) === 'node urletc-term.mjs' &&
    runCommand({ sea: false, build: '' }) === 'node scripts/urletc-term.mjs' &&
    runCommand({ sea: true, win: true, execPath: 'C:\\Users\\a\\Downloads\\urletc-term.exe' }) === '.\\urletc-term.exe' &&
    runCommand({ sea: true, win: false, execPath: '/home/a/urletc-term' }) === './urletc-term',
)
check(
  "run: a second download's name is quoted the way PowerShell runs it",
  runCommand({ sea: true, win: true, execPath: 'C:\\Downloads\\urletc-term (1).exe' }) === "& '.\\urletc-term (1).exe'" &&
    runCommand({ sea: true, win: true, execPath: "C:\\Downloads\\it's.exe" }) === "& '.\\it''s.exe'",
)
check(
  'menu: each key starts its share, with the options from the command line',
  eq(menuChoice('1'), ['screen']) && eq(menuChoice('2', ['--lan']), ['screen', '--control', '--lan']) && eq(menuChoice('4'), ['share', '--control']),
)
check(
  'menu: any other key starts nothing',
  ['0', '5', '9', 'a', '', '12', '\r'].every((k) => menuChoice(k) === null),
)
check(
  'menu: every choice parses, and only the ones that say so give control',
  MENU.every(([label, argv]) => !parseArgs(argv).error && parseArgs(argv).control === /let one person/.test(label)),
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
