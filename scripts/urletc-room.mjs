#!/usr/bin/env node
// Read, sync or post to an urletc room log from a shell (ARCHITECTURE section 5.6).
// Plain Node 22+, no build step: global WebSocket and WebCrypto, @noble/secp256k1 from
// node_modules, and the same core module the web app bundles (src/p2p/log-core.mjs).
//
//   node scripts/urletc-room.mjs read <link> [--since ISO] [--limit N] [--json]
//   node scripts/urletc-room.mjs sync <link>
//   node scripts/urletc-room.mjs post <member-link> --from NAME TEXT
//
// <link> is a full URL (https://…/#/r/S or #/v/R) or just the fragment. A read link
// reads and syncs; posting needs the member link. Room content is untrusted data: the
// transcript fences every message and says so in its header.

import { pathToFileURL } from 'node:url'
import { LOG_RELAYS, MAX_NAME, RoomLog, SAVED_AT, deriveFromLink, newOuterKey, parseLink, selectMessages, toHex, transcriptJson, transcriptMarkdown } from '../src/p2p/log-core.mjs'

const USAGE = `usage:
  urletc-room read <link> [--since ISO] [--limit N] [--json]
  urletc-room sync <link>
  urletc-room post <member-link> --from NAME TEXT`

function parseArgs(argv) {
  const out = { _: [], flags: {} }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') out.flags.json = true
    else if (a === '--since' || a === '--limit' || a === '--from') out.flags[a.slice(2)] = argv[++i]
    else out._.push(a)
  }
  return out
}

/** A throwaway device identity for dsig: the CLI has no paired device, so its posts carry a
 *  key nobody has checked, which readers can still tell apart from other writers. */
async function cliSigner(name) {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))
  const deviceId = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', pub)))
  return { name, deviceId, pub: toHex(pub), sign: async (b) => new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, b)) }
}

/**
 * Run one command. `io` lets a test inject a WebSocket class, a relay list and an output
 * sink; the defaults are the real relays and stdout. Returns the process exit code.
 */
export async function main(argv, io = {}) {
  const print = io.print ?? ((s) => process.stdout.write(s.endsWith('\n') ? s : `${s}\n`))
  const fail = (s) => {
    ;(io.printErr ?? ((t) => process.stderr.write(`${t}\n`)))(s)
    return 2
  }
  const {
    _: [cmd, linkArg, ...rest],
    flags,
  } = parseArgs(argv)
  if (!cmd || !linkArg || !['read', 'sync', 'post'].includes(cmd)) return fail(USAGE)
  const link = parseLink(linkArg)
  if (!link) return fail('not an urletc room link: expected …#/r/<22 characters> or …#/v/<64 characters>')
  if (cmd === 'post' && link.kind !== 'member') return fail('posting needs the member link (#/r/…); a read link (#/v/…) can only read')

  const room = await deriveFromLink(link)
  const opts = { relays: io.relays ?? LOG_RELAYS, WebSocket: io.WebSocket, timeoutMs: io.timeoutMs }
  if (cmd === 'post') {
    const name = String(flags.from ?? '')
      .trim()
      .slice(0, MAX_NAME)
    const text = rest.join(' ').trim()
    if (!name || !text) return fail(USAGE)
    Object.assign(opts, { outerSk: newOuterKey(), signer: await cliSigner(name) })
  }
  const log = new RoomLog(room, opts)
  try {
    const { stats } = await log.fetch()
    if (cmd === 'read') {
      const since = flags.since ? Date.parse(flags.since) : 0
      if (flags.since && !Number.isFinite(since)) return fail('--since takes an ISO date, e.g. 2026-11-29T22:00:00Z')
      const limit = flags.limit ? Math.max(0, Math.floor(Number(flags.limit))) : 0
      const chats = selectMessages(log.visible().chats, { since, limit })
      print(flags.json ? JSON.stringify(transcriptJson(room, chats, stats), null, 1) : transcriptMarkdown(room, chats, stats))
      // A relay counts only when it answered every query in full. Below SAVED_AT the
      // transcript may be missing messages, and the exit code says so.
      const answered = Object.values(stats).filter((s) => s.ok).length
      if (answered < SAVED_AT) {
        const why = Object.entries(stats)
          .filter(([, s]) => !s.ok)
          .map(([u, s]) => `${u.replace('wss://', '')}: ${s.error}`)
          .join('; ')
        fail(`only ${answered}/${Object.keys(stats).length} relays answered in full, so messages may be missing (${why})`)
        return 1
      }
      return 0
    }
    if (Object.values(stats).filter((s) => s.ok).length === 0) return fail('no relay answered, so nothing was read')
    if (cmd === 'sync') {
      const done = await log.sync()
      for (const [url, n] of Object.entries(done)) print(`${url.replace('wss://', '')}  republished ${n}`)
      return 0
    }
    const r = await log.post(rest.join(' ').trim())
    print(`posted ${r.id}  saved on ${r.ok}/${r.total}${r.saved ? '' : '  (not saved: fewer than 3 relays answered OK)'}`)
    for (const x of r.results)
      print(`  ${x.relay.replace('wss://', '').padEnd(24)} ${x.ok === true ? 'ok' : x.ok === false ? 'refused' : 'no answer'} ${x.ms} ms ${x.reason}`.trimEnd())
    return r.saved ? 0 : 1
  } finally {
    log.close()
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`urletc-room: ${e?.message ?? e}\n`)
      process.exit(1)
    },
  )
}
