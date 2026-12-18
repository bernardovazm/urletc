// Device identity (ARCHITECTURE sections 5.3 and 9): one Ed25519 (signing) + X25519
// (ECDH) non-extractable keypair per device, persisted in IndexedDB.
// deviceId = hex( SHA-256( raw Ed25519 public key ) ).
//
// Private keys are non-extractable; public keys stay exportable, so the fingerprint is
// derivable without weakening the private material. Without the native curves this throws
// CryptoUnsupportedError and the caller falls back to tools-only mode, where the local
// tools still work.

import { createStore, get, set } from 'idb-keyval'
import { probeCrypto, sha256, toHex } from './crypto'
import { t } from './i18n'

const keyStore = createStore('wt-keys', 'kv')
const SIGN_ID = 'identity:sign:v1'
const ECDH_ID = 'identity:ecdh:v1'

export interface DeviceIdentity {
  sign: CryptoKeyPair // Ed25519
  ecdh: CryptoKeyPair // X25519
  deviceId: string // hex sha256 of the Ed25519 public key
  publicKeyHex: string // raw Ed25519 public key, hex
}

export class CryptoUnsupportedError extends Error {
  constructor() {
    super(t('This browser lacks native Ed25519/X25519 WebCrypto. P2P & Workshop features are disabled; please update your browser. Local tools still work.'))
    this.name = 'CryptoUnsupportedError'
  }
}

// The in-flight promise is shared. The personal and code tiers boot in parallel and reach
// this in the same tick on a fresh install; two separate creations would each find
// IndexedDB empty and store their own keypair, so peers on the two tiers would see
// different device identities and the last write would win after reload.
let pending: Promise<DeviceIdentity> | null = null

export function loadOrCreateIdentity(): Promise<DeviceIdentity> {
  pending ??= createIdentity().catch((e: unknown) => {
    pending = null // a failure is not cached, so a later call can retry
    throw e
  })
  return pending
}

async function createIdentity(): Promise<DeviceIdentity> {
  const caps = await probeCrypto()
  if (!caps.ed25519 || !caps.x25519) throw new CryptoUnsupportedError()

  // Read-or-create under a lock shared by every tab: two tabs of a fresh install would each
  // find nothing, each store a keypair, and run under different identities until reload.
  const loadOrMake = async (): Promise<[CryptoKeyPair, CryptoKeyPair]> => {
    let sign = await get<CryptoKeyPair>(SIGN_ID, keyStore)
    if (!sign) {
      sign = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair
      await set(SIGN_ID, sign, keyStore)
    }
    let ecdh = await get<CryptoKeyPair>(ECDH_ID, keyStore)
    if (!ecdh) {
      ecdh = (await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair
      await set(ECDH_ID, ecdh, keyStore)
    }
    return [sign, ecdh]
  }
  const [sign, ecdh] = await ('locks' in navigator ? navigator.locks.request('wt-identity', loadOrMake) : loadOrMake())

  const pubRaw = await crypto.subtle.exportKey('raw', sign.publicKey)
  return {
    sign,
    ecdh,
    publicKeyHex: toHex(pubRaw),
    deviceId: toHex(await sha256(pubRaw)),
  }
}
