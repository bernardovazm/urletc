// This tab's device key (ARCHITECTURE 5.8), shared by the terminal (view.ts) and commands run
// from the page (run.ts), so an approval given at a computer for one covers the other. No xterm
// here.

import { createStore, del, entries, get, set } from 'idb-keyval'

// The key keeps its first name, so a tab's device key still counts.
const DEV_KEY = 'urletc-term-device'

/** This tab's device key, which the agent keeps a shell under: a reload is the same device,
 *  another tab is not. Non-extractable, in IndexedDB under a random id that only this tab's
 *  sessionStorage holds. A key is marked in use as it loads, as a STATE opens and every hour
 *  while its page is open; one unmarked for a day and claimed by no open page is deleted as
 *  a terminal tab opens. */
const keyStore = createStore('wt-term', 'keys')
const KEY_LIFE = 24 * 3_600_000
type Held = { pair: CryptoKeyPair; pub: Uint8Array<ArrayBuffer>; ts: number }
export type Device = { id: string; privateKey: CryptoKey; pub: Uint8Array<ArrayBuffer> }

// Duplicate tab copies sessionStorage, device id included, and the agent hands a device's
// shell to its newest connection, so two pages on one id would take it from each other every
// few seconds. Each page holds a Web Lock on its id for its whole life; a reloaded page waits
// a moment for the lock the old document releases as it unloads.
const DEV_LOCK = 'urletc-term-dev:'
const CLAIM_WAIT = 1_500
const lockManager = () => (navigator as { locks?: LockManager }).locks

/** Holds the lock on device id `id` until this page goes away; false if another open page
 *  holds it. Without Web Locks every claim succeeds, as before them. */
async function claim(id: string): Promise<boolean> {
  const locks = lockManager()
  if (!locks) return true
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), CLAIM_WAIT)
  try {
    await new Promise<void>((granted, refused) => {
      locks
        .request(DEV_LOCK + id, { signal: stop.signal }, () => {
          granted()
          return new Promise<never>(() => {})
        })
        .catch(refused)
    })
    return true
  } catch {
    return !stop.signal.aborted
  } finally {
    clearTimeout(timer)
  }
}

/** Device ids an open page holds or is waiting for. */
async function claimedIds(): Promise<Set<string>> {
  const snap = await lockManager()
    ?.query()
    .catch(() => undefined)
  return new Set([...(snap?.held ?? []), ...(snap?.pending ?? [])].flatMap((l) => (l.name?.startsWith(DEV_LOCK) ? [l.name.slice(DEV_LOCK.length)] : [])))
}

export async function touch(id: string): Promise<void> {
  const held = await get<Held>(id, keyStore)
  if (held) await set(id, { ...held, ts: Date.now() } satisfies Held, keyStore)
}

async function loadDevice(): Promise<Device> {
  let id = sessionStorage.getItem(DEV_KEY)
  if (id && !(await claim(id))) id = null
  const claimed = await claimedIds()
  for (const [k, v] of await entries<string, Held>(keyStore)) if (k !== id && !claimed.has(k) && !(Date.now() - (v?.ts ?? 0) < KEY_LIFE)) await del(k, keyStore)
  let held = id ? await get<Held>(id, keyStore) : undefined
  if (held && id) await set(id, (held = { ...held, ts: Date.now() }), keyStore)
  else {
    const pair = (await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])) as CryptoKeyPair
    held = { pair, pub: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)), ts: Date.now() }
    id = crypto.randomUUID()
    await claim(id)
    await set(id, held, keyStore)
    sessionStorage.setItem(DEV_KEY, id)
  }
  const mine = id
  setInterval(() => void touch(mine).catch(() => {}), 3_600_000)
  return { id, privateKey: held.pair.privateKey, pub: held.pub }
}

// Once per page: a second claim would wait on this page's own lock and take a new id.
let device: Promise<Device> | undefined
export const deviceKey = (): Promise<Device> =>
  (device ??= loadDevice().catch((e: unknown) => {
    device = undefined
    throw e
  }))
