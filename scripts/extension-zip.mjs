// The browser extension (extension/) as a zip. The build serves the 'page' one at
// /urletc-extension.zip (vite.config.ts), which a person drops on chrome://extensions.
//
//   node scripts/extension-zip.mjs     writes the two for the stores
//
// The same files always give the same bytes: entries are sorted and carry a fixed date.

import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { crc32, deflateRawSync } from 'node:zlib'
import { extensionFiles } from './term-ai.mjs'

// Chrome names a dropped extension after the folder it unpacks it into, new at each drop. With
// a key the name comes from the key, so dropping a newer zip updates the one there and keeps
// its Allow in Incognito switch. Only the public half exists: nothing is signed with it.
const KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEApookzm4pRV3SOFy+t7ezPX06VeosLToIBo/9G/6jSskTD/njhcz0/l2gnhB6In+aCfWLPcFrV1DlhQtxNXS/HTXc278Q6GJjnbVFyCy1FxvXE+Y9tftBHt1wEdyjjqCdYsuVdWNpPPGD0PnEIaRX7t2KAWdioePRHTmFw3pmyBdC4x8Mw2YK2rptaH6HKEuXZ1irvaM3Sl8b59wKd24+T2R7QC3+rmS6wBra2+5OWjI76IWMnFQ0qsFsZcxShJ3WiwxqP3cMHOaPS6sXpukGKWX/D9SqNupIWzLkUDK9Sj59M5FRHxRrB6HBqojZr/fff418NgEPbQWcE+YnP/fDMQIDAQAB'

// Firefox runs the background as a page of scripts, and takes only an add-on with an id. What
// is asked goes to the chat site, which its install window has to say.
const FIREFOX = {
  background: { scripts: ['background.js'] },
  browser_specific_settings: {
    gecko: { id: '{5c0f3b0e-6c0b-4c53-9d5e-2f1f4a1f7a56}', strict_min_version: '140.0', data_collection_permissions: { required: ['websiteContent'] } },
  },
}

/** @param {'page' | 'store' | 'firefox'} kind */
export function extensionZip(kind) {
  const files = Object.fromEntries(Object.entries(extensionFiles()).map(([name, b64]) => [name, Buffer.from(b64, 'base64')]))
  const extra = kind === 'page' ? { key: KEY } : kind === 'firefox' ? FIREFOX : null
  if (extra) {
    const manifest = { ...JSON.parse(files['manifest.json'].toString('utf8')), ...extra }
    if (kind === 'firefox') delete manifest.minimum_chrome_version
    files['manifest.json'] = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)
  }
  return zip(files)
}

/** A zip of {name: bytes}. */
export function zip(files) {
  const local = []
  const central = []
  let at = 0
  for (const [name, bytes] of Object.entries(files)) {
    const packed = deflateRawSync(bytes, { level: 9 })
    const path = Buffer.from(name)
    // Shared by both headers: version 2.0, UTF-8 names, deflate, 1980-01-01, sizes.
    const same = Buffer.alloc(26)
    same.writeUInt16LE(20, 0)
    same.writeUInt16LE(0x0800, 2)
    same.writeUInt16LE(8, 4)
    same.writeUInt16LE(0x21, 8)
    same.writeUInt32LE(crc32(bytes), 10)
    same.writeUInt32LE(packed.length, 14)
    same.writeUInt32LE(bytes.length, 18)
    same.writeUInt16LE(path.length, 22)
    const entry = Buffer.alloc(14)
    entry.writeUInt32LE(at, 10)
    local.push(Buffer.from('PK\x03\x04', 'latin1'), same, path, packed)
    central.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), same, entry, path)
    at += 30 + path.length + packed.length
  }
  const list = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.write('PK\x05\x06', 0, 'latin1')
  const count = Object.keys(files).length
  end.writeUInt16LE(count, 8)
  end.writeUInt16LE(count, 10)
  end.writeUInt32LE(list.length, 12)
  end.writeUInt32LE(at, 16)
  return Buffer.concat([...local, list, end])
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  for (const [kind, name] of [
    ['store', 'urletc-extension.zip'],
    ['firefox', 'urletc-extension-firefox.zip'],
  ]) {
    writeFileSync(name, extensionZip(kind))
    console.log(name)
  }
