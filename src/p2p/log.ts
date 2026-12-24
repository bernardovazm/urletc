// Room log, browser side (ARCHITECTURE section 5.6). The record format, derivation and
// relay client live in log-core.mjs, shared with the agent CLI; this file adds what only
// the app has: the live room a member secret opens, the per-device outer key kept in the
// encrypted store, and the device identity that signs dsig.
//
// Loaded on demand, only for #/r/ and #/v/ links, so a #/join/<code> session never even
// has the code that could open a socket to a log relay.

import { loadOrCreateIdentity } from '../core/identity'
import { getItem, setItem } from '../core/store'
import { clockSynced } from './clock'
import { CODE_ALPHABET } from './discovery'
import { LOG_RELAYS, RoomLog, deriveFromLink, deriveMember, hkdf, memberSecret, newOuterKey, type Link, type Room, type Signer } from './log-core.mjs'

export { LOG_RELAYS, MAX_TEXT, SAVED_AT, newMemberSecret, parseLink, memberSecret, readCapability, transcriptMarkdown } from './log-core.mjs'
export type { Link, LogRecord, PublishResult, RelayStats, Room, RoomLog } from './log-core.mjs'
export { plainTranscript } from './page-core.mjs'
export type { PageMessage } from './page-core.mjs'

/** Characters of the live code a member secret derives. 28 from the 31-letter code
 *  alphabet is 138 bits, so the live room inherits the secret's full 128. */
export const LIVE_CODE_LENGTH = 28

/** The code of the live P2P room for a member secret. Derived from S, not from the read
 *  key, so a read-link holder can read the log but cannot join the room. */
export async function liveCodeFor(secret: string): Promise<string> {
  const S = memberSecret(secret)
  if (!S) throw new Error('not a member secret')
  let code = ''
  for (let round = 0; code.length < LIVE_CODE_LENGTH; round++) {
    // Rejection sampling, as generateJoinCode does: 256 is not a multiple of 31.
    for (const b of await hkdf(S, `live|${round}`, 48)) if (b < 248 && code.length < LIVE_CODE_LENGTH) code += CODE_ALPHABET[b % CODE_ALPHABET.length]
  }
  return code
}

/** The name a member secret's room has on the relays, which opens nothing. */
export const tagFor = async (secret: string): Promise<string> => (await deriveMember(secret)).tag

export const memberLink = (secret: string) => `${location.origin}${location.pathname}#/r/${secret}`
export const readLink = (room: Room) => `${location.origin}${location.pathname}#/v/${room.read}`

/** This device's outer Nostr key for one room, made on first write and kept encrypted. A
 *  key per device and room means one member's kind-5 deletes can never reach another's. */
async function outerKey(room: Room): Promise<string> {
  const k = `log-outer:${room.tag}`
  const have = await getItem<string>(k).catch(() => undefined)
  if (typeof have === 'string' && /^[0-9a-f]{64}$/.test(have)) return have
  const sk = newOuterKey()
  await setItem(k, sk)
  return sk
}

/** The device identity as a dsig signer; `name` is read at signing time so a rename applies. */
async function deviceSigner(name: () => string): Promise<Signer> {
  const id = await loadOrCreateIdentity()
  return {
    get name() {
      return name()
    },
    deviceId: id.deviceId,
    pub: id.publicKeyHex,
    sign: async (bytes) => new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, id.sign.privateKey, bytes as BufferSource)),
  }
}

/** Open a room's log. A member link gets the outer key and the device signer and can post;
 *  a read link reads and syncs only. */
export async function openRoomLog(link: Link, name: () => string): Promise<RoomLog> {
  // A device whose clock runs ahead asked for messages newer than its own "now" and saw none.
  const [room] = await Promise.all([deriveFromLink(link), clockSynced()])
  if (link.kind === 'read') return new RoomLog(room, { relays: LOG_RELAYS })
  return new RoomLog(room, { relays: LOG_RELAYS, outerSk: await outerKey(room), signer: await deviceSigner(name) })
}
