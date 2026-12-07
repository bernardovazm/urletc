// Terminal share without a network (src/p2p/term-core.mjs, scripts/urletc-term.mjs,
// ARCHITECTURE 5.8): links and their canonical form, room separation, what the sealed channel
// refuses, and the agent's rules for arguments, the shell's environment, ICE candidates,
// root-equivalent accounts and terminal output, and the single-file build the app serves.
// Node 22.18+ (it imports a TypeScript module).
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { carriesKeyLink, carriesTermLink, maskKeyLinks } from '../src/core/key-links.ts'
import * as core from '../src/p2p/term-core.mjs'
import { bundleTermAgent } from './term-bundle.mjs'
import { cleanEnv, oscFilter, parseArgs, parseDuration, rootEquivalence, stripHostCandidates } from './urletc-term.mjs'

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
check(
  'bundle: no path of the machine that built it is inside',
  ![process.cwd(), os.homedir(), path.resolve(import.meta.dirname, '..')].some((p) => b1.code.includes(p)),
)
const lone = mkdtempSync(path.join(os.tmpdir(), 'urletc-term-bundle-'))
writeFileSync(path.join(lone, 'urletc-term.mjs'), b1.code)
const ran = spawnSync(process.execPath, ['urletc-term.mjs', '--help'], { cwd: lone, encoding: 'utf8', env: { PATH: process.env.PATH } })
rmSync(lone, { recursive: true, force: true })
check(
  'bundle: it runs alone in an empty folder and names its commit',
  b1.code.startsWith('#!/usr/bin/env node\n') && ran.stderr.includes('usage: node urletc-term.mjs share') && ran.stderr.includes(`/commit/${C1}`),
  ran.stderr || ran.error,
)

console.log(`\n=== term: ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)
