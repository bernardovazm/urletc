// urletc.exe: the single-file agent (scripts/term-bundle.mjs) inside a copy of the
// official Node.js for Windows, as a Node single executable application, so a Windows computer
// runs it with nothing installed. CI builds it on Linux, tests it on a Windows runner and
// publishes it as a GitHub release asset (ARCHITECTURE 5.8); the app's card links there rather
// than serving 100 MB from its own origin.
//
//   node scripts/term-exe.mjs [--out dist-exe/urletc.exe] [--commit SHA] [--check]
//
// Node 26's --build-sea injects the agent into a node.exe of the same version, on any host:
// the builder and the target are pinned downloads from nodejs.org, checked against the SHA-256
// that SHASUMS256.txt lists for them, and cached under node_modules/.cache. With the code
// cache and snapshot off, the output depends only on the agent's bytes and the pinned Node,
// so a rebuild of the same commit anywhere gives the same file. --check builds it twice and
// compares, and also builds it with no commit written in: that file's digest names the
// agent's content, so CI publishes a release only when the content changed.
//
// node.exe carries the OpenJS Foundation's Authenticode signature, which an injected resource
// invalidates. --build-sea leaves the certificate table in place and its directory entry
// pointing at the new resource section, a corrupt signature rather than none, so the table is
// removed before the build and the header checksum recomputed after it. The file ships
// unsigned: a downloaded copy meets SmartScreen's unknown-publisher prompt.
//
// Its icon (urletc.ico, public/icon.svg drawn by Chromium at six sizes, PNG entries) and
// version strings are set before the build, so Explorer, Task Manager and Windows' own
// prompts (the firewall's names a program by its FileDescription) show urletc rather than
// "Node.js JavaScript Runtime". Its manifest gains consoleAllocationPolicy detached: opened from
// Explorer or the Run key on Windows 11 24H2 and later it gets no console window, and run in a
// terminal it still writes there and the shell still waits for it, which a GUI-subsystem exe
// would not. Earlier Windows ignore the element (urletc.mjs, detachedStart, covers them).

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import * as ResEdit from 'resedit'
import { buildCommit, bundleTermAgent } from './term-bundle.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const NODE_VERSION = 'v26.14.0'
// From https://nodejs.org/dist/v26.14.0/SHASUMS256.txt.
const TARGET = { file: 'win-x64/node.exe', sha256: '14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623' }
const BUILDERS = {
  'linux-x64': { file: `node-${NODE_VERSION}-linux-x64.tar.gz`, sha256: 'a7fa9204c3f21869de0e3e6658ad8fbd119ade99de373d5791c3b72a7f34341c' },
  'linux-arm64': { file: `node-${NODE_VERSION}-linux-arm64.tar.gz`, sha256: '206121672327663b8b41d73a3a72bd412f4e5d336aad55cbdb3abe4af06787c7' },
  'darwin-x64': { file: `node-${NODE_VERSION}-darwin-x64.tar.gz`, sha256: 'beb83702da2b17cef03a9b714ece776ccdc4cc424c21d6403e4f5d12d9a74ce8' },
  'darwin-arm64': { file: `node-${NODE_VERSION}-darwin-arm64.tar.gz`, sha256: '1c65aaa7d4f1a86e3448f09c536ea45f6e23e2ef472390eee080e9a8deb9a1fe' },
  'win32-x64': TARGET,
}
// The cache keeps its first name, so a checkout that has the pinned downloads keeps using them.
const CACHE = path.join(REPO, 'node_modules', '.cache', 'urletc-term-exe', NODE_VERSION)
export const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'
const ICON = path.join(REPO, 'scripts', 'urletc.ico')
export const FILE_DESCRIPTION = 'urletc'

const sha256 = (b) => createHash('sha256').update(b).digest('hex')

/** A pinned nodejs.org file, from the cache or the network, refused unless its digest matches. */
async function pinned({ file, sha256: want }) {
  const local = path.join(CACHE, file.replace(/\//g, '-'))
  if (existsSync(local)) {
    const b = readFileSync(local)
    if (sha256(b) === want) return b
  }
  const res = await fetch(`https://nodejs.org/dist/${NODE_VERSION}/${file}`, { signal: AbortSignal.timeout(300_000) })
  if (!res.ok) throw new Error(`nodejs.org answered ${res.status} for ${file}`)
  const b = Buffer.from(await res.arrayBuffer())
  if (sha256(b) !== want) throw new Error(`${file} does not have the pinned SHA-256`)
  mkdirSync(CACHE, { recursive: true })
  writeFileSync(local, b)
  return b
}

/** One regular file out of a tar archive, by path. */
export function tarEntry(tar, wanted) {
  for (let at = 0; at + 512 <= tar.length;) {
    const head = tar.subarray(at, at + 512)
    if (head.every((x) => x === 0)) break
    const field = (o, n) => head.toString('latin1', o, o + n).replace(/\0.*$/s, '')
    const name = (field(345, 155) ? `${field(345, 155)}/` : '') + field(0, 100)
    const size = parseInt(field(124, 12).trim() || '0', 8)
    const type = field(156, 1)
    if (name === wanted && (type === '0' || type === '')) return tar.subarray(at + 512, at + 512 + size)
    at += 512 + Math.ceil(size / 512) * 512
  }
  throw new Error(`${wanted} is not in the archive`)
}

/** The node binary that runs --build-sea, written into `dir` unless this one is the pinned
 *  version: a pinned download for this host. */
let builderBytes = null
async function builder(dir) {
  if (process.version === NODE_VERSION) return process.execPath
  const key = `${process.platform}-${process.arch}`
  const pin = BUILDERS[key]
  if (!pin) throw new Error(`no pinned Node ${NODE_VERSION} build for ${key}`)
  if (!builderBytes) {
    const archive = await pinned(pin)
    builderBytes = key === 'win32-x64' ? archive : tarEntry(gunzipSync(archive), `${pin.file.replace(/\.tar\.gz$/, '')}/bin/node`)
  }
  const bin = path.join(dir, key === 'win32-x64' ? 'builder.exe' : 'builder')
  writeFileSync(bin, builderBytes)
  chmodSync(bin, 0o755)
  return bin
}

// ---------- PE ----------

function peHeaders(b) {
  if (b.length < 0x40 || b.toString('latin1', 0, 2) !== 'MZ') throw new Error('not a PE file')
  const pe = b.readUInt32LE(0x3c)
  if (b.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error('not a PE file')
  const opt = pe + 24
  const plus = b.readUInt16LE(opt) === 0x20b
  return { pe, opt, checksum: opt + 64, dirCount: b.readUInt32LE(opt + (plus ? 108 : 92)), dirs: opt + (plus ? 112 : 96) }
}

/** The PE file without its Authenticode signature: the certificate table, which sits past the
 *  last section at the end of the file, cut off and its directory entry cleared. */
export function unsignedPe(b) {
  const h = peHeaders(b)
  if (h.dirCount <= 4) return b
  const entry = h.dirs + 4 * 8
  const off = b.readUInt32LE(entry)
  const size = b.readUInt32LE(entry + 4)
  if (!off && !size) return b
  if (off + size !== b.length) throw new Error('the certificate table is not at the end of the file')
  const out = Buffer.from(b.subarray(0, off))
  out.writeUInt32LE(0, entry)
  out.writeUInt32LE(0, entry + 4)
  return out
}

/** The PE header checksum (what ImageHlp's CheckSumMappedFile computes): 16-bit one's
 *  complement sum of the file with the checksum field taken as zero, plus the file length. */
export function peChecksum(b) {
  const at = peHeaders(b).checksum
  let sum = 0
  for (let i = 0; i < b.length; i += 2) {
    if (i === at || i === at + 2) continue
    sum += i + 1 < b.length ? b[i] | (b[i + 1] << 8) : b[i]
    sum = (sum & 0xffff) + (sum >>> 16)
  }
  sum = (sum & 0xffff) + (sum >>> 16)
  return (sum + b.length) >>> 0
}

const CONSOLE_POLICY =
  '<application xmlns="urn:schemas-microsoft-com:asm.v3"><windowsSettings>' +
  '<consoleAllocationPolicy xmlns="http://schemas.microsoft.com/SMI/2024/WindowsSettings">detached</consoleAllocationPolicy>' +
  '</windowsSettings></application>'

/** node.exe's manifest with the console policy added before its end. A malformed manifest
 *  keeps Windows from starting the exe at all, so anything but the one closing tag is refused. */
export function detachedManifest(xml) {
  if (xml.includes('consoleAllocationPolicy') || /<(\w+:)?windowsSettings/.test(xml)) throw new Error('node.exe already has windowsSettings in its manifest')
  const end = xml.lastIndexOf('</assembly>')
  if (end < 0 || xml.slice(end + '</assembly>'.length).trim()) throw new Error('node.exe has no manifest to extend')
  return `${xml.slice(0, end)}  ${CONSOLE_POLICY}\n${xml.slice(end)}`
}

/** The unsigned node.exe with the app's icon in place of Node's, version strings that name it
 *  and the console policy. Only the string table changes in the version: the fixed version
 *  numbers stay Node's, which is what the file is. */
export function brandedPe(b, icon, { detached = true } = {}) {
  const exe = ResEdit.NtExecutable.from(b)
  const res = ResEdit.NtExecutableResource.from(exe)
  const [group] = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries)
  const [info] = ResEdit.Resource.VersionInfo.fromEntries(res.entries)
  if (!group || !info) throw new Error('node.exe has no icon group or version resource to replace')
  const icons = ResEdit.Data.IconFile.from(icon).icons.map((i) => i.data)
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, group.id, group.lang, icons)
  for (const lang of info.getAvailableLanguages())
    info.setStringValues(lang, {
      FileDescription: FILE_DESCRIPTION,
      ProductName: 'urletc',
      ProductVersion: `Node.js ${NODE_VERSION}`,
      CompanyName: 'urletc',
      InternalName: 'urletc',
      OriginalFilename: 'urletc.exe',
      LegalCopyright: 'urletc contributors and Node.js contributors. MIT license.',
    })
  info.outputToResourceEntries(res.entries)
  if (detached) {
    const manifest = res.entries.find((e) => e.type === 24 && e.id === 1)
    if (!manifest) throw new Error('node.exe has no manifest')
    manifest.bin = new TextEncoder().encode(detachedManifest(new TextDecoder().decode(manifest.bin))).buffer
  }
  res.outputResource(exe)
  return Buffer.from(exe.generate())
}

/** What a test needs to know of a built exe: signature directory, checksum, the fuse, and
 *  the name Windows shows for it. */
export function peFacts(b) {
  const h = peHeaders(b)
  const entry = h.dirs + 4 * 8
  return {
    signed: h.dirCount > 4 && (b.readUInt32LE(entry) !== 0 || b.readUInt32LE(entry + 4) !== 0),
    checksumOk: b.readUInt32LE(h.checksum) === peChecksum(b),
    injected: b.includes(`${SEA_FUSE}:1`) && !b.includes(`${SEA_FUSE}:0`),
    named: b.includes(Buffer.from(FILE_DESCRIPTION, 'utf16le')) && !b.includes(Buffer.from('Node.js JavaScript Runtime', 'utf16le')),
    detached: b.includes(Buffer.from('<consoleAllocationPolicy xmlns="http://schemas.microsoft.com/SMI/2024/WindowsSettings">detached<')),
  }
}

// ---------- build ----------

/** {exe, sha256, commit} for urletc.exe with the agent built from `commit`. */
export async function buildTermExe(commit = buildCommit()) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'urletc-exe-'))
  try {
    const [{ code }, node, target] = await Promise.all([bundleTermAgent(commit), builder(dir), pinned(TARGET)])
    writeFileSync(path.join(dir, 'urletc.mjs'), code)
    writeFileSync(path.join(dir, 'node.exe'), brandedPe(unsignedPe(target), readFileSync(ICON)))
    const config = {
      main: 'urletc.mjs',
      mainFormat: 'module',
      executable: 'node.exe',
      output: 'urletc.exe',
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
    }
    writeFileSync(path.join(dir, 'sea-config.json'), JSON.stringify(config))
    const r = spawnSync(node, ['--build-sea', 'sea-config.json'], { cwd: dir, encoding: 'utf8', timeout: 300_000 })
    if (r.status !== 0) throw new Error(`--build-sea failed: ${r.error?.message ?? ''}${r.stderr || r.stdout}`)
    const exe = readFileSync(path.join(dir, 'urletc.exe'))
    exe.writeUInt32LE(peChecksum(exe), peHeaders(exe).checksum)
    const facts = peFacts(exe)
    if (facts.signed || !facts.checksumOk || !facts.injected || !facts.named || !facts.detached) throw new Error(`the built exe is not as expected: ${JSON.stringify(facts)}`)
    return { exe, sha256: sha256(exe), commit }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function cli(argv) {
  let out = path.join(REPO, 'dist-exe', 'urletc.exe')
  let commit = buildCommit()
  let check = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out = path.resolve(argv[++i])
    else if (argv[i] === '--commit') commit = argv[++i]
    else if (argv[i] === '--check') check = true
    else throw new Error(`unknown option ${argv[i]}`)
  }
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('no commit to build from: run in a checkout or pass --commit')
  const built = await buildTermExe(commit)
  const info = { file: path.basename(out), sha256: built.sha256, size: built.exe.length, commit, node: NODE_VERSION }
  if (check) {
    const again = await buildTermExe(commit)
    if (again.sha256 !== built.sha256) throw new Error(`two builds of ${commit} differ: ${built.sha256} and ${again.sha256}`)
    info.contentId = (await buildTermExe('')).sha256.slice(0, 12)
  }
  mkdirSync(path.dirname(out), { recursive: true })
  writeFileSync(out, built.exe)
  writeFileSync(`${out}.json`, `${JSON.stringify(info, null, 2)}\n`)
  process.stdout.write(`${JSON.stringify(info)}\n`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  cli(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`term-exe: ${e?.message ?? e}\n`)
    process.exit(1)
  })
