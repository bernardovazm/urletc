// The urletc program (scripts/urletc.mjs) as one file with werift, Trystero and term-core
// inlined, plus the Windows helper and tray sources, the tray icon and the browser extension.
// vite.config.ts serves it at /urletc.mjs from the same deploy as the page that opens its links,
// so a computer needs Node 22+ and this file, not git and npm. scripts/term-exe.mjs puts the same bytes inside
// Node for Windows as urletc.exe. Left unminified so whoever runs it with their shell can read
// it; it compresses to about 0.5 MB on the wire.
//
//   node scripts/term-bundle.mjs <out.mjs>     writes it and prints its SHA-256
//
// The output depends only on the commit's tree and the commit id written into it: no
// machine path, time or environment. So the SHA-256 the card shows can be checked against
// the notice on the CI run for the same commit, or against a local `npm ci --ignore-scripts
// && npm run build` of it; scripts/term-check.mjs builds it twice and compares.

import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { rolldown } from 'rolldown'
import { appExtension } from './term-ai.mjs'
import { trysteroClock } from './trystero-clock.mjs'

export const TERM_AGENT = 'urletc.mjs'
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE = 'https://github.com/bernardovazm/urletc'

/** The commit being built: Vercel names it, CI and a checkout have it as HEAD. */
export function buildCommit() {
  const sha = process.env.VERCEL_GIT_COMMIT_SHA || spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).stdout?.trim() || ''
  return /^[0-9a-f]{40}$/.test(sha) ? sha : ''
}

/** {code, sha256, commit} for the single-file agent. */
export async function bundleTermAgent(commit = buildCommit()) {
  const bundle = await rolldown({
    input: path.join(REPO, 'scripts', 'urletc.mjs'),
    cwd: REPO,
    platform: 'node',
    logLevel: 'warn',
    plugins: [trysteroClock()],
    transform: {
      define: {
        __URLETC_BUILD__: JSON.stringify(commit || 'unknown'),
        // The Windows C# sources travel inside the file; CRLF from a Windows checkout is folded
        // so the bytes match a Linux build of the same commit.
        __URLETC_WIN_HELPER__: JSON.stringify(readFileSync(path.join(REPO, 'scripts', 'term-win.cs'), 'utf8').replace(/\r\n/g, '\n')),
        __URLETC_WIN_SOUND__: JSON.stringify(readFileSync(path.join(REPO, 'scripts', 'term-sound.cs'), 'utf8').replace(/\r\n/g, '\n')),
        __URLETC_WIN_TRAY__: JSON.stringify(readFileSync(path.join(REPO, 'scripts', 'term-tray.cs'), 'utf8').replace(/\r\n/g, '\n')),
        // The browser extension that answers the AI chat (term-ai.mjs).
        __URLETC_EXTENSION__: JSON.stringify(appExtension()),
        __URLETC_ICON__: JSON.stringify(readFileSync(path.join(REPO, 'scripts', 'urletc.ico')).toString('base64')),
      },
    },
  })
  try {
    const banner = [
      "// urletc: this computer's terminal, usable from any device in one room of the app.",
      "//   node urletc.mjs --room <code>    runs in the background in that room, under this computer's name",
      '//   node urletc.mjs status           its room, name and link, and who is connected',
      '//   node urletc.mjs access off|on    cuts everyone off, or lets the room in again',
      '//   node urletc.mjs stop',
      "//   node urletc.mjs connect | run    another computer's terminal, or one command there",
      `// Built from ${commit ? `${SOURCE}/blob/${commit}/scripts/urletc.mjs` : `scripts/urletc.mjs in ${SOURCE}`}, with its dependencies inlined.`,
    ].join('\n')
    const { output } = await bundle.generate({ format: 'esm', codeSplitting: false, banner })
    const code = output[0].code
    return { code, sha256: createHash('sha256').update(code).digest('hex'), commit }
  } finally {
    await bundle.close()
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const out = process.argv[2]
  if (!out) {
    process.stderr.write('usage: node scripts/term-bundle.mjs <out.mjs>\n')
    process.exit(2)
  }
  bundleTermAgent().then(({ code, sha256 }) => {
    writeFileSync(out, code)
    process.stdout.write(`${out} ${sha256}\n`)
  })
}
