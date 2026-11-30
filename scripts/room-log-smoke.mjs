#!/usr/bin/env node
// Live smoke test of the room log against the real LOG_RELAYS. Not part of CI: it writes to
// public relays. Throwaway room and keys; every event it writes is deleted (kind 5) at the
// end, and a last read checks what is left.
//
//   node scripts/room-log-smoke.mjs
//
// Prints per-relay write results and timings, the cold read-back (a fresh reader holding
// only the read link), sync, the deletes, and the read after cleanup.

import { LOG_RELAYS, RoomLog, deriveMember, deriveRead, newMemberSecret, newOuterKey, toHex } from '../src/p2p/log-core.mjs'

const ms = (t0) => `${Math.round(performance.now() - t0)} ms`
const host = (u) => u.replace('wss://', '').padEnd(24)

async function device(name) {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))
  const deviceId = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', pub)))
  return { name, deviceId, pub: toHex(pub), sign: async (b) => new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, b)) }
}

const secret = newMemberSecret()
const room = await deriveMember(secret)
console.log(`room ${room.tag.slice(0, 8)} (throwaway), relays: ${LOG_RELAYS.length}`)

const writer = new RoomLog(room, { outerSk: newOuterKey(), signer: await device('smoke'), timeoutMs: 10_000 })
let t0 = performance.now()
await writer.fetch()
console.log(`writer open (empty fetch): ${ms(t0)}`)
const ids = []
for (const text of ['smoke one', 'smoke two', 'smoke three']) {
  t0 = performance.now()
  const r = await writer.post(text)
  ids.push(r.id)
  console.log(`write "${text}": saved ${r.ok}/${r.total} in ${ms(t0)}`)
  for (const x of r.results) console.log(`   ${host(x.relay)} ${x.ok === true ? 'ok' : x.ok === false ? 'refused' : 'no answer'} ${x.ms} ms ${x.reason}`.trimEnd())
}

t0 = performance.now()
const reader = new RoomLog(await deriveRead(room.read), { timeoutMs: 10_000 })
const { stats } = await reader.fetch()
const got = reader.visible().chats.map((r) => r.text)
console.log(`cold read from the read link: ${got.length} messages in ${ms(t0)}: ${JSON.stringify(got)}`)
for (const [u, s] of Object.entries(stats)) console.log(`   ${host(u)} ${s.ok ? `${s.events} events` : `failed: ${s.error}`}`)
t0 = performance.now()
const synced = await reader.sync()
console.log(`sync: ${ms(t0)} ${JSON.stringify(Object.fromEntries(Object.entries(synced).map(([u, n]) => [u.replace('wss://', ''), n])))}`)
reader.close()

for (const id of ids) {
  t0 = performance.now()
  const r = await writer.remove(id)
  console.log(`delete ${id.slice(0, 8)}: del record saved ${r.ok}/${r.total} in ${ms(t0)}`)
}
// The del records themselves are this key's events too: delete them as well, so nothing of
// the run stays readable on a relay that honours NIP-09.
const left = [...writer.events.values()].filter((x) => x.rec.t === 'del').map((x) => x.ev.id)
if (left.length) {
  const { signEvent, DELETE_KIND, LOG_KIND } = await import('../src/p2p/log-core.mjs')
  const kind5 = await signEvent(writer.outerSk, { kind: DELETE_KIND, tags: [...left.map((id) => ['e', id]), ['k', String(LOG_KIND)]], content: '' })
  const r = await writer.publishAll(kind5)
  console.log(`delete the ${left.length} del records: ${r.ok}/${r.total} OK`)
}
writer.close()

await new Promise((res) => setTimeout(res, 2000))
t0 = performance.now()
const after = new RoomLog(await deriveRead(room.read), { timeoutMs: 10_000 })
const end = await after.fetch()
console.log(`read after cleanup: ${after.records().length} records in ${ms(t0)}`)
for (const [u, s] of Object.entries(end.stats)) console.log(`   ${host(u)} ${s.ok ? `${s.events} events` : `failed: ${s.error}`}`)
after.close()
process.exit(0)
