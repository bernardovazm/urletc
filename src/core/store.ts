// Encrypted-at-rest store facade (ARCHITECTURE section 9, "Key lifecycle"). Two modes:
//
//  - device (default): a non-extractable AES-GCM CryptoKey generated once and kept
//    in IndexedDB. Protects against another origin and a casual IDB dump. The key record
//    sits in the same profile as the ciphertext, so a profile copy opened in a browser
//    decrypts the vault (only WebKit wraps stored keys under the OS keychain), and
//    same-origin XSS can use the key in place. Boots silently.
//
//  - passphrase (opt-in): the wrapping key is derived on unlock via PBKDF2 at 600k
//    iterations from a user passphrase plus stored salt, held only in memory and zeroised
//    on lock. This raises the bar against an offline attacker and against a later XSS,
//    since a locked vault has no key in memory, at the cost of re-unlocking.
//
// Either mode covers wt-data only. The device identity keypairs (identity.ts) sit
// unwrapped in wt-keys in both modes, so a profile copy, or an XSS while the vault is
// locked, can sign handshakes as this device.
//
// Primary XSS controls remain CSP and Trusted Types. Encrypted-at-rest is secondary and
// is not an XSS control in device mode.

import { clear, createStore, del, get, getMany, keys, set } from 'idb-keyval'
import { aesGcmDecrypt, aesGcmEncrypt, randomBytes, type AesGcmBlob } from './crypto'
import { t } from './i18n'
import type { ToolStorage } from '../shell/registry'

const keyStore = createStore('wt-keys', 'kv')
const dataStore = createStore('wt-data', 'kv')
// Feed bodies are cached outside the vault by src/tools/url-safety.ts. Its own handle to
// the same database stays there; this one exists so the reset below does not have to
// import a tool from core.
const feedStore = createStore('wt-feeds', 'kv')
const WRAP_KEY_ID = 'wrap-key:v1'
const MODE_ID = 'mode:v1'
const SALT_ID = 'pp-salt:v1'
const VERIFIER_ID = 'pp-verifier:v1'
const MIGRATION_ID = 'migration:v1' // present only while a mode switch is mid-flight (target mode)
const PBKDF2_ITERS = 600_000
// Plaintext sealed into the vault so a candidate passphrase can be tested. Changing this
// value invalidates every existing passphrase vault, so treat it as frozen from here on.
const VERIFIER_TOKEN = 'urletc-verifier'
const TOOL_QUOTA_BYTES = 1024 * 1024 // 1 MiB per tool namespace (ARCHITECTURE section 8.2)

export type StoreMode = 'device' | 'passphrase'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

let wrapKey: CryptoKey | null = null
let locked = false

// Every tab holds its own copy of the wrap key in memory, while wt-keys is shared. A mode
// switch or a reset in one tab replaces the key on disk under the others, and a write from
// a tab still holding the old key lands under a key nothing can load again. So
// enablePassphrase, disablePassphrase and wipeAll post here, and every other tab drops its
// key and reloads onto what is on disk now. A channel never receives its own messages.
const rekeyChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('wt-store') : null
rekeyChannel?.addEventListener('message', (e: MessageEvent) => {
  lock()
  if (e.data === 'wiped') {
    clearSession()
    window.dispatchEvent(new Event('wt:wiped'))
  }
  location.reload()
})

/** Run `fn` holding the cross-tab store lock. Key creation, mode switches and the reset
 *  read state inside it, so two tabs never generate competing keys and a tab booting
 *  mid-switch never sees the switch half done and rolls it back. */
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  return 'locks' in navigator ? navigator.locks.request('wt-store', fn) : fn()
}

// In-tab gate. finishSwitch walks a snapshot of the keys, so an item written while it runs
// would land under the outgoing key after the loop had passed it. Reads and writes wait for
// a switch to finish, and a switch waits for the ones already in flight.
let switching: Promise<void> | null = null
const inflight = new Set<Promise<unknown>>()

async function access<T>(fn: () => Promise<T>): Promise<T> {
  while (switching) await switching
  const run = fn()
  inflight.add(run)
  try {
    return await run
  } finally {
    inflight.delete(run)
  }
}

function rekey<T>(fn: () => Promise<T>): Promise<T> {
  const run = (async () => {
    await Promise.allSettled([...inflight])
    return exclusive(fn)
  })()
  const gate = run.then(
    () => undefined,
    () => undefined,
  )
  switching = gate
  void gate.then(() => {
    if (switching === gate) switching = null
  })
  return run
}

/**
 * Boot the store. Returns whether it is locked (passphrase mode, awaiting unlock).
 *
 * A mode switch (enable/disablePassphrase) is not a single atomic write, so a crash
 * mid-switch can leave items under a key the plain `MODE` would not select. The
 * MIGRATION marker makes that state detectable and recoverable instead of silent loss.
 * `MODE` is flipped only after every item is re-wrapped, so `MODE` alone is always
 * trustworthy, and the marker says to finish or roll back a leftover switch.
 */
export function initStore(): Promise<{ locked: boolean }> {
  return exclusive(bootStore)
}

async function bootStore(): Promise<{ locked: boolean }> {
  const migrating = (await get<string>(MIGRATION_ID, keyStore)) as StoreMode | undefined
  const mode = ((await get<string>(MODE_ID, keyStore)) ?? 'device') as StoreMode

  if (migrating === 'passphrase' && mode !== 'passphrase') {
    // Interrupted switch to passphrase, not yet committed. If no item was re-wrapped
    // (the salt is written just before the rewrite loop) roll back to device, otherwise
    // stay locked and let unlock() finish it under the passphrase key.
    if (await get(SALT_ID, keyStore)) {
      wrapKey = null
      locked = true
      return { locked: true }
    }
    await del(MIGRATION_ID, keyStore)
    await del(VERIFIER_ID, keyStore)
    await del(SALT_ID, keyStore)
  } else if (migrating === 'device' && mode === 'passphrase') {
    // Interrupted switch to device, not yet committed, so it needs the passphrase.
    wrapKey = null
    locked = true
    return { locked: true }
  }

  if (mode === 'passphrase') {
    // committed passphrase mode (marker, if any, is a post-commit remnant unlock() clears)
    wrapKey = null
    locked = true
    return { locked: true }
  }

  // Device mode, including a disable that already committed (MODE=device) but had not
  // finished cleaning up. Items are already under the device key, so tidy the leftovers.
  let key = await get<CryptoKey>(WRAP_KEY_ID, keyStore)
  if (!key) {
    key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    await set(WRAP_KEY_ID, key, keyStore)
  }
  wrapKey = key
  locked = false
  if (migrating === 'device') {
    await del(SALT_ID, keyStore)
    await del(VERIFIER_ID, keyStore)
    await del(MIGRATION_ID, keyStore)
  }
  return { locked: false }
}

/**
 * Re-wrap every item from `fromKey` to `toKey`, then commit the target mode and clear the
 * marker. Idempotent and restartable, since an item already under `toKey` is left
 * untouched, so a switch interrupted mid-rewrite can be finished by re-running this.
 * `fromKey` may be null only when every remaining item is already under `toKey`.
 */
async function finishSwitch(target: StoreMode, toKey: CryptoKey, fromKey: CryptoKey | null): Promise<void> {
  // Twice, as a backstop for a browser without Web Locks, where sharedWrite cannot hold a
  // write back: the second pass re-wraps one that landed during the first. Idempotent.
  for (let pass = 0; pass < 2; pass++) {
    for (const k of await allKeys()) {
      const blob = await get<AesGcmBlob>(k, dataStore)
      if (!blob) continue
      let pt: Uint8Array<ArrayBuffer>
      try {
        await aesGcmDecrypt(toKey, blob)
        continue // already re-wrapped under the target key
      } catch {
        if (!fromKey) throw new Error(t('store migration is unrecoverable (missing source key)'))
      }
      try {
        pt = await aesGcmDecrypt(fromKey, blob)
      } catch {
        continue // sealed under neither key; left in place, and getItem answers undefined for it
      }
      await set(k, await aesGcmEncrypt(toKey, pt), dataStore)
    }
  }
  await set(MODE_ID, target, keyStore) // durable commit; `MODE` now matches every item
  if (target === 'passphrase') {
    await del(WRAP_KEY_ID, keyStore)
  } else {
    await del(SALT_ID, keyStore)
    await del(VERIFIER_ID, keyStore)
  }
  await del(MIGRATION_ID, keyStore)
}

export async function getStoreMode(): Promise<StoreMode> {
  return ((await get<string>(MODE_ID, keyStore)) ?? 'device') as StoreMode
}

function requireKey(): CryptoKey {
  if (locked || !wrapKey) throw new Error(t('store is locked'))
  return wrapKey
}

async function deriveKey(passphrase: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: PBKDF2_ITERS, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

/** Unlock a passphrase-mode store. Returns false on wrong passphrase. */
export function unlock(passphrase: string): Promise<boolean> {
  return rekey(() => unlockStore(passphrase))
}

/** Whether a key opens the stored passphrase verifier. */
async function verifies(ppKey: CryptoKey): Promise<boolean> {
  const verifier = await get<AesGcmBlob>(VERIFIER_ID, keyStore)
  if (!verifier) return false
  try {
    return decoder.decode(await aesGcmDecrypt(ppKey, verifier)) === VERIFIER_TOKEN
  } catch {
    return false
  }
}

async function unlockStore(passphrase: string): Promise<boolean> {
  const salt = await get<Uint8Array<ArrayBuffer>>(SALT_ID, keyStore)
  if (!salt || !(await get(VERIFIER_ID, keyStore))) throw new Error(t('no passphrase configured'))
  const ppKey = await deriveKey(passphrase, salt)
  if (!(await verifies(ppKey))) return false

  // Finish a switch that was interrupted before commit (both keys are in hand here).
  const migrating = (await get<string>(MIGRATION_ID, keyStore)) as StoreMode | undefined
  if (migrating === 'device') {
    let deviceKey = await get<CryptoKey>(WRAP_KEY_ID, keyStore)
    if (!deviceKey) {
      deviceKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      await set(WRAP_KEY_ID, deviceKey, keyStore)
    }
    await finishSwitch('device', deviceKey, ppKey)
    wrapKey = deviceKey
    locked = false
    return true
  }
  if (migrating === 'passphrase') {
    const deviceKey = (await get<CryptoKey>(WRAP_KEY_ID, keyStore)) ?? null
    await finishSwitch('passphrase', ppKey, deviceKey)
  }

  wrapKey = ppKey
  locked = false
  return true
}

/**
 * Forget the in-memory key; subsequent access requires unlock(). Only meaningful in
 * passphrase mode (in device mode the key is reloaded from IDB on the next initStore),
 * so the UI exposes "Lock" only when the store is in passphrase mode.
 */
export function lock(): void {
  wrapKey = null
  locked = true
}

/** Lock every tab of the app, not only this one. The others drop their key and reload onto
 *  the unlock screen; each held the passphrase key, and the plaintext it had rendered. */
export function lockAll(): void {
  lock()
  rekeyChannel?.postMessage('locked')
}

/**
 * Switch to passphrase mode, re-wrapping every stored item under a passphrase-derived
 * key. Guarded by the MIGRATION marker so an interruption is finished or rolled back on
 * the next boot or unlock rather than stranding items under the unselected key. `MODE`
 * flips only after the whole rewrite, and the old device key is dropped after the commit.
 */
export function enablePassphrase(passphrase: string): Promise<void> {
  return rekey(async () => {
    // Before the rewrite, not after it: a write another tab makes meanwhile, under the key
    // about to be deleted, was lost. The other tabs lock and reload, and their boot waits
    // on the store lock this switch holds.
    rekeyChannel?.postMessage('rekeying')
    await switchToPassphrase(passphrase)
  })
}

async function switchToPassphrase(passphrase: string): Promise<void> {
  const deviceKey = requireKey()
  // A switch that failed part-way (a full disk) left items under its passphrase key. A
  // retry resumes it under the same salt; a fresh salt made a key that could open none of
  // them, and the commit then stranded them for good. So a retry must use that passphrase.
  const pendingSalt = (await get<string>(MIGRATION_ID, keyStore)) === 'passphrase' ? await get<Uint8Array<ArrayBuffer>>(SALT_ID, keyStore) : undefined
  const salt = pendingSalt ?? randomBytes(16)
  const ppKey = await deriveKey(passphrase, salt)

  if (pendingSalt) {
    if (!(await verifies(ppKey))) throw new Error(t('an interrupted switch is pending; enter the passphrase used for it'))
  } else {
    await set(MIGRATION_ID, 'passphrase', keyStore) // mark in-flight (device key still selectable)
    await set(VERIFIER_ID, await aesGcmEncrypt(ppKey, encoder.encode(VERIFIER_TOKEN)), keyStore)
    await set(SALT_ID, salt, keyStore) // a stored salt means "committed to going forward" (see initStore)
  }
  await finishSwitch('passphrase', ppKey, deviceKey)
  wrapKey = ppKey
  locked = false
}

/**
 * Switch back to device mode, which requires being unlocked, re-wrapping items under a
 * fresh device key. The new device key is persisted before the rewrite so an interrupted
 * switch can be finished without the passphrase once `MODE` has committed.
 */
export function disablePassphrase(): Promise<void> {
  return rekey(async () => {
    rekeyChannel?.postMessage('rekeying') // see enablePassphrase
    await switchToDevice()
  })
}

async function switchToDevice(): Promise<void> {
  const ppKey = requireKey()
  // Same as switchToPassphrase: a retry reuses the key an interrupted switch persisted.
  const pending = (await get<string>(MIGRATION_ID, keyStore)) === 'device' ? await get<CryptoKey>(WRAP_KEY_ID, keyStore) : undefined
  const deviceKey = pending ?? (await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']))

  if (!pending) {
    await set(MIGRATION_ID, 'device', keyStore)
    await set(WRAP_KEY_ID, deviceKey, keyStore) // persist target key before any item is re-wrapped
  }
  await finishSwitch('device', deviceKey, ppKey)
  wrapKey = deviceKey
  locked = false
}

/** Run a write holding the cross-tab store lock shared: writes in every tab run side by
 *  side, while a key switch in any tab, which takes it exclusively, waits for the writes
 *  already sealed under the old key to land, and every later one waits for the switch. */
function sharedWrite(fn: () => Promise<void>): Promise<void> {
  return 'locks' in navigator ? navigator.locks.request('wt-store', { mode: 'shared' }, fn) : fn()
}

export function setItem(key: string, value: unknown): Promise<void> {
  return access(() =>
    sharedWrite(async () => {
      const blob = await aesGcmEncrypt(requireKey(), encoder.encode(JSON.stringify(value)))
      await set(key, blob, dataStore)
    }),
  )
}

/**
 * Read one item, or undefined when it is absent or sealed under a key this tab does not
 * hold. The second case is an item another tab wrote around a re-key: every caller has a
 * default, and one unreadable item must not take boot down with it. It is left on disk,
 * since the tab that wrote it may still be able to read it.
 */
export function getItem<T = unknown>(key: string): Promise<T | undefined> {
  return access(async () => {
    const blob = await get<AesGcmBlob>(key, dataStore)
    if (!blob) return undefined
    const k = requireKey()
    let pt: Uint8Array<ArrayBuffer>
    try {
      pt = await aesGcmDecrypt(k, blob)
    } catch {
      return undefined
    }
    return JSON.parse(decoder.decode(pt)) as T
  })
}

export async function removeItem(key: string): Promise<void> {
  await del(key, dataStore)
}

export async function allKeys(): Promise<string[]> {
  return (await keys(dataStore)).map(String)
}

/**
 * Factory reset: erase everything this origin persists.
 *
 * Ciphertext is dropped before the keys that unwrap it, so an interruption leaves
 * unreadable items rather than readable ones under a wrapping key that initStore is about
 * to regenerate. Clearing wt-keys destroys the wrapping key, the passphrase salt and
 * verifier, and the device identity keypairs, so the in-memory key is dropped and the
 * store is marked locked: any write still in flight then throws instead of re-seeding the
 * vault under a key that no longer exists on disk. The caller must reload; nothing can
 * continue in memory once the identity is gone.
 */
export function wipeAll(): Promise<void> {
  return rekey(async () => {
    await wipeStore()
    rekeyChannel?.postMessage('wiped')
  })
}

/** What this tab alone holds: the terminal it opened, with its room code and a typed password,
 *  and the id of its device key (src/term/). */
function clearSession(): void {
  try {
    sessionStorage.clear()
  } catch {
    // storage blocked by policy, so there is nothing of ours in it
  }
}

async function wipeStore(): Promise<void> {
  await clear(dataStore) // vault items, including every tool:<id>: namespace
  await clear(keyStore) // wrap key, mode, salt, verifier, migration marker, identity keypairs
  wrapKey = null
  locked = true

  try {
    const reports = localStorage.getItem('wt-reports')
    localStorage.clear() // wt-theme, plus anything else this origin parked there
    // Unset means on (report.ts), and nobody who chose less asks for that here.
    if (reports === 'off' || reports === 'views') localStorage.setItem('wt-reports', reports)
  } catch {
    // storage blocked by policy, so there is nothing of ours in it
  }

  clearSession()
  window.dispatchEvent(new Event('wt:wiped')) // what report.ts would keep as the page goes

  // Independent of the vault and of each other, so one unavailable API does not strand the
  // rest. Every cache name is dropped, not just the current precache, since a superseded
  // one is still app data. Losing the precache costs offline start until the next online
  // load.
  await Promise.allSettled([
    clear(feedStore),
    clear(createStore('wt-term', 'keys')), // device keys computers already allowed (src/term/device.ts)
    (async () => {
      if (!('caches' in globalThis)) return
      for (const name of await caches.keys()) await caches.delete(name)
    })(),
  ])
}

/** Bytes one stored entry takes: its key within the namespace as well as its ciphertext, or
 *  a tool could park unbounded data in key names next to empty values. */
const entryBytes = (key: string, blob: AesGcmBlob) => encoder.encode(key).length + blob.ct.length + blob.iv.length

/** Sum the bytes already stored under a namespace (no decryption). One transaction for
 *  the namespace rather than one per key, since a growing tool write recounts it. */
async function namespaceBytes(ns: string): Promise<number> {
  const ks = (await allKeys()).filter((k) => k.startsWith(ns))
  const blobs = await getMany<AesGcmBlob>(ks, dataStore)
  let total = 0
  ks.forEach((k, i) => {
    const blob = blobs[i]
    if (blob) total += entryBytes(k.slice(ns.length), blob)
  })
  return total
}

// The quota check reads the stored total and the write lands after it, so sets in flight
// together each passed against the same stale total: a sandboxed guest firing them without
// awaiting wrote hundreds of MiB past the cap. Writes and removes run one at a time per
// namespace, so a remove also lands after the sets queued before it.
const namespaceQueue = new Map<string, Promise<unknown>>()
function enqueue<T>(ns: string, f: () => Promise<T>): Promise<T> {
  const done = (namespaceQueue.get(ns) ?? Promise.resolve()).then(f, f)
  namespaceQueue.set(
    ns,
    done.catch(() => {}),
  )
  return done
}

/** Per-tool, key-prefix-isolated storage handed to a tool via its ToolContext. */
export function toolStorage(toolId: string): ToolStorage {
  const ns = `tool:${toolId}:`
  return {
    get: <T = unknown>(k: string) => getItem<T>(ns + k),
    set: (k: string, v: unknown) => {
      // Bound a tool's footprint so a `storage`-granted tool can't exhaust origin IDB. The
      // value being overwritten is released by this write, so it is not counted twice.
      const write = async () => {
        const incoming = encoder.encode(k).length + encoder.encode(JSON.stringify(v)).length + 28 // ~AES-GCM overhead
        const prev = await get<AesGcmBlob>(ns + k, dataStore)
        const released = prev ? entryBytes(k, prev) : 0
        // A write that does not grow the namespace always passes, so data stored before key
        // bytes were counted can still be overwritten even when the recount is over.
        if (incoming > released && (await namespaceBytes(ns)) - released + incoming > TOOL_QUOTA_BYTES) {
          throw new Error(t('tool storage quota exceeded (1 MiB)'))
        }
        await setItem(ns + k, v)
      }
      return enqueue(ns, write)
    },
    remove: (k: string) => enqueue(ns, () => removeItem(ns + k)),
    keys: async () => (await allKeys()).filter((x) => x.startsWith(ns)).map((x) => x.slice(ns.length)),
  }
}
