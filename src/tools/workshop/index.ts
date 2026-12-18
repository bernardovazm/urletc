import { z } from '../../core/zod'
import { CryptoUnsupportedError, loadOrCreateIdentity, type DeviceIdentity } from '../../core/identity'
import { runAutomation, StepSchema } from '../../workshop/automation'
import { ManifestSchema, signManifest, trustTier, verifyManifest, type Manifest, type Permission } from '../../workshop/manifest'
import { hostFetch, runHtmlApp, runInSandbox, type SandboxPermissions } from '../../workshop/sandbox'
import { getActiveSession } from '../../p2p/session'
import type { ToolContext, ToolModule } from '../../shell/registry'
import { badge, button, consent, el, toast } from '../../shell/ui'
import { addGameHandler, addToolHandler } from '../room-handlers'
import { t } from '../../core/i18n'

// Per-card teardown keyed by container. The cached module is shared across open Workshop
// cards, so the running-app handle and the session tool-handler unsubscribe must be
// per-activation. A module-level handle would let one card's close tear down another's.
const teardowns = new WeakMap<HTMLElement, () => void>()

const EXAMPLE = JSON.stringify([{ op: 'json.parse' }, { op: 'json.sortKeys', recursive: true }, { op: 'json.stringify', indent: 2 }], null, 2)

const EXAMPLE_HTML = `<style>body{background:#111;color:#eee;font-family:monospace;margin:1rem}</style>
<h3>sandboxed app</h3>
<button id="b">ping room</button>
<script>
host.room.onMessage((d, from) => host.log('from ' + from.slice(0, 8) + ': ' + JSON.stringify(d)))
document.getElementById('b').onclick = () => host.room.send({ hello: Date.now() })
</script>`

function permLabel(p: Permission): string {
  return typeof p === 'string' ? p : t('net: {hosts}', { hosts: p.net.join(', ') })
}

/** Order two version strings part by part, numerically where both parts are numbers. */
function cmpVersion(a: string, b: string): number {
  const pa = a.split(/[.+-]/)
  const pb = b.split(/[.+-]/)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '0'
    const y = pb[i] ?? '0'
    const c = /^\d+$/.test(x) && /^\d+$/.test(y) ? Number(x) - Number(y) : x.localeCompare(y)
    if (c) return Math.sign(c)
  }
  return 0
}

function sandboxPerms(perms: Permission[]): SandboxPermissions {
  return {
    clipboardRead: perms.some((p) => p === 'clipboard-read'),
    clipboardWrite: perms.some((p) => p === 'clipboard-write'),
    storage: perms.some((p) => p === 'storage'),
    net: perms.flatMap((p) => (typeof p === 'object' ? p.net : [])),
    p2pRoom: perms.some((p) => p === 'p2p-room'),
  }
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  const a = el('a', { href: url, download: name }) as HTMLAnchorElement
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const tool: ToolModule = {
  async activate(container: HTMLElement, ctx: ToolContext) {
    container.replaceChildren()
    let id: DeviceIdentity
    try {
      id = await loadOrCreateIdentity()
    } catch (e) {
      container.append(el('p', { class: 'muted', text: e instanceof CryptoUnsupportedError ? e.message : t('Workshop needs a newer browser to sign tools.') }))
      return
    }
    const selfHex = id.publicKeyHex

    const installed = (await ctx.storage.get<Manifest[]>('installed')) ?? []
    const trusted = new Set<string>((await ctx.storage.get<string[]>('trusted')) ?? [])
    const displayName = (await ctx.storage.get<string>('name')) ?? 'me'

    // Verify signatures of stored manifests on load so the displayed trust badge holds
    // even against a tampered IDB (ARCHITECTURE section 7, verify before any display).
    const verifiedMap = new Map<string, boolean>()
    for (const m of installed) verifiedMap.set(m.id, (await verifyManifest(m)).ok)

    const sess = getActiveSession()
    const listBox = el('div', { class: 'stack' })
    const incomingBox = el('div', { class: 'stack' })
    const appBox = el('div', { class: 'stack' })
    let closeApp: (() => void) | null = null // this card's one running html app (exclusive)
    let openAppId: string | null = null
    let clearToolHandler: (() => void) | null = null
    const incoming: Manifest[] = []
    const out = el('pre', { class: 'muted', text: t('run output') })

    // Every install and removal rewrites the whole list under one key, and the namespace
    // quota can refuse that write. The in-memory list then goes back to what is stored, so
    // a later successful write cannot persist a change the person was told had failed.
    const persist = async (undo: () => void, what: string): Promise<boolean> => {
      try {
        await ctx.storage.set('installed', installed)
        return true
      } catch (e) {
        undo()
        toast(t('{what} failed: {message}', { what, message: (e as Error).message }))
        return false
      }
    }

    // A sandboxed tool's own data lives in this namespace under its id and counts against the
    // same quota as the installed list, so it goes when the tool does. Left behind, a tool
    // that filled the quota kept every later install failing after it was removed.
    const dataKeys = async (id: string) => (await ctx.storage.keys()).filter((k) => k.startsWith(`script:${id}:`) || k.startsWith(`app:${id}:`))
    // A tool still running when it is removed (a script inside its deadline) must not write
    // its data back after it is deleted, where nothing would ever remove it again.
    const toolSet = (id: string, k: string, val: unknown) => (installed.some((x) => x.id === id) ? ctx.storage.set(k, val) : Promise.reject(new Error('tool removed')))

    const install = async (m: Manifest, tier: ReturnType<typeof trustTier>) => {
      const ok = await consent({
        title: t('Install: {name}', { name: m.name }),
        version: m.version,
        author: m.author.displayName,
        hash: m.contentHash,
        tier,
        permissions: m.permissions.map(permLabel),
        source: m.body.kind === 'rules' ? JSON.stringify(m.body.steps, null, 2) : m.body.source,
        runLabel: t('Install'),
      })
      if (!ok) return
      const before = installed.slice()
      let i = installed.findIndex((x) => x.id === m.id)
      // The id is a content hash, so a new version is a new id and the check below never saw
      // it. A tool is known across versions by its name and type: another key under the same
      // name is a different author, and the same key is an update, refused when it goes back.
      const named = (x: Manifest) => x.name === m.name && x.type === m.type
      const same = i < 0 ? installed.findIndex((x) => named(x) && x.author.pubkey === m.author.pubkey) : -1
      const other = i < 0 && same < 0 ? installed.find(named) : undefined
      let migrateFrom: string | null = null
      if (
        other &&
        !confirm(
          t('"{name}" is already installed, signed by another key.\nfrom {from}...\nto   {to}...\nInstall this one beside it?', {
            name: m.name,
            from: other.author.pubkey.slice(0, 28),
            to: m.author.pubkey.slice(0, 28),
          }),
        )
      )
        return
      if (same >= 0) {
        const c = cmpVersion(m.version, installed[same].version)
        if (
          c < 0 &&
          !confirm(
            t('"{name}" {version} is older than the installed {installed}. Install the older version anyway?', {
              name: m.name,
              version: m.version,
              installed: installed[same].version,
            }),
          )
        )
          return
        // Same author, another version: it replaces the installed one and takes its data.
        if (c !== 0) {
          migrateFrom = installed[same].id
          i = same
        }
      }
      if (migrateFrom) {
        installed[i] = m
      } else if (i >= 0) {
        // Enforce same-key updates (section 7). A different author key for the same id
        // requires an explicit override, so it can never overwrite silently.
        if (
          installed[i].author.pubkey !== m.author.pubkey &&
          !confirm(
            t('Author key changed for "{name}".\nfrom {from}...\nto   {to}...\nReplace anyway?', {
              name: m.name,
              from: installed[i].author.pubkey.slice(0, 28),
              to: m.author.pubkey.slice(0, 28),
            }),
          )
        ) {
          return
        }
        installed[i] = m
      } else {
        installed.push(m)
      }
      if (!(await persist(() => installed.splice(0, installed.length, ...before), t('Install')))) return
      if (migrateFrom) {
        // Data is keyed by the tool's id, which every version changes. Old copy out first, so
        // the move never holds both in a namespace near its quota.
        for (const k of await dataKeys(migrateFrom)) {
          const v = await ctx.storage.get(k)
          await ctx.storage.remove(k).catch(() => {})
          await ctx.storage.set(k.replace(`:${migrateFrom}:`, `:${m.id}:`), v).catch(() => {})
        }
      }
      verifiedMap.set(m.id, true) // install() inputs are verified: signed self, verified import or gossip
      renderList()
      toast(t('Installed'))
    }

    const run = async (m: Manifest) => {
      // Re-verify on every run, both before display and before running.
      const v = await verifyManifest(m)
      if (!v.ok) {
        toast(t('Verification failed: {reason}', { reason: String(v.reason) }))
        return
      }
      const tier = trustTier(m, selfHex, trusted, true)
      const ok = await consent({
        title: t('Run: {name}', { name: m.name }),
        version: m.version,
        author: m.author.displayName,
        hash: m.contentHash,
        tier,
        permissions: m.permissions.map(permLabel),
        source: m.body.kind === 'rules' ? JSON.stringify(m.body.steps, null, 2) : m.body.source,
        runLabel: t('Run once'),
      })
      if (!ok) return
      out.classList.remove('muted')

      if (m.body.kind === 'html') {
        openApp(m)
        return
      }

      if (m.body.kind === 'rules') {
        let input = ''
        try {
          input = await ctx.clipboard.readText()
        } catch {
          /* no clipboard input */
        }
        try {
          out.textContent = await runAutomation(m.body.steps, input)
        } catch (e) {
          out.textContent = t('Run failed: {message}', { message: (e as Error).message })
        }
        return
      }

      // type:'script' runs in the null-origin sandbox behind the capability API. Never
      // autorun; the consent above is the gesture that authorises this run.
      out.textContent = t('Running in sandbox...')
      const logs: string[] = []
      const res = await runInSandbox(m.body.source, sandboxPerms(m.permissions), {
        clipboardRead: () => ctx.clipboard.readText(),
        clipboardWrite: (t) => ctx.clipboard.write(t),
        storageGet: (k) => ctx.storage.get(`script:${m.id}:${k}`),
        storageSet: (k, val) => toolSet(m.id, `script:${m.id}:${k}`, val),
        netFetch: (u, init, signal) => hostFetch(u, init, signal),
        log: (msg) => {
          if (logs.length < 200) logs.push(msg)
        },
      })
      const result = res.ok ? t('Result: {value}', { value: JSON.stringify(res.value, null, 2) }) : t('Error: {error}', { error: String(res.error) })
      out.textContent = result + (logs.length ? t('\n\n--- logs ---\n{logs}', { logs: logs.join('\n') }) : '')
    }

    // type:'html' opens a visible, persistent sandbox panel. One app at a time, with the
    // name and trust badge outside the frame, since the frame can imitate any UI inside.
    const openApp = (m: Manifest) => {
      if (m.body.kind !== 'html') return
      closeApp?.()
      const tier = trustTier(m, selfHex, trusted, verifiedMap.get(m.id) ?? false)
      const mountRow = el('div', { class: 'stack ws-app-mount' })
      const head = el('div', { class: 'row' }, [
        badge(tier),
        el('strong', { text: m.name }),
        el('span', {
          class: 'muted small',
          text: getActiveSession() ? t('sandboxed app, room relay on') : t('sandboxed app, no room joined'),
        }),
        el('span', { class: 'spacer' }),
        button(t('Close app'), () => closeApp?.(), 'ghost'),
      ])
      appBox.replaceChildren(head, mountRow)
      const appLog = (msg: string) => {
        out.classList.remove('muted')
        out.textContent = `${(out.textContent ?? '').split('\n').slice(-60).join('\n')}\n${msg}`.trim()
      }
      const handle = runHtmlApp(
        m.body.source,
        sandboxPerms(m.permissions),
        {
          clipboardRead: () => ctx.clipboard.readText(),
          clipboardWrite: (t) => ctx.clipboard.write(t),
          storageGet: (k) => ctx.storage.get(`app:${m.id}:${k}`),
          storageSet: (k, val) => toolSet(m.id, `app:${m.id}:${k}`, val),
          netFetch: (u, init, signal) => hostFetch(u, init, signal),
          log: appLog,
          // Tagged with the content hash, so peers only hear it inside the app with the
          // exact body they consented to, the same trust rule as install itself.
          roomSend: (data) => getActiveSession()?.sendGame({ ws: 1, id: m.contentHash, d: data }),
          roomPeers: () => Promise.resolve((getActiveSession()?.roster() ?? []).filter((p) => p.ready).map((p) => ({ peerId: p.peerId, name: p.name || t('peer') }))),
        },
        mountRow,
      )
      const relaySess = getActiveSession()
      const offRelay = relaySess
        ? addGameHandler(relaySess, (payload, from) => {
            const p = payload as { ws?: number; id?: string; d?: unknown }
            if (p && p.ws === 1 && p.id === m.contentHash) handle.postRoom(from, p.d)
          })
        : null
      openAppId = m.id
      closeApp = () => {
        handle.close()
        offRelay?.()
        appBox.replaceChildren()
        closeApp = null
        openAppId = null
      }
    }

    const renderList = () => {
      listBox.replaceChildren(
        el('h3', { text: t('Installed') }),
        ...(installed.length ? [] : [el('div', { class: 'muted', text: t('Nothing installed yet.') })]),
        ...installed.map((m) => {
          const tier = trustTier(m, selfHex, trusted, verifiedMap.get(m.id) ?? false)
          const pub = m.author.pubkey.replace(/^ed25519:/, '')
          const row = el('div', { class: 'card stack' }, [
            el('div', { class: 'row' }, [badge(tier), el('strong', { text: m.name }), el('span', { class: 'muted', text: `v${m.version}, ${m.type}` })]),
            el('div', { class: 'muted', text: t('by {author}, {key}...', { author: m.author.displayName, key: pub.slice(0, 12) }) }),
          ])
          const actions = el('div', { class: 'row' }, [
            button(t('Run'), () => void run(m), 'primary'),
            button(t('Export'), () => download(`${m.name}.wtool.json`, JSON.stringify(m, null, 2))),
            button(
              t('Remove'),
              () => {
                void (async () => {
                  const i = installed.findIndex((x) => x.id === m.id)
                  if (i < 0) return
                  // Reinstalling the same manifest used to bring its data back, so deleting
                  // it is said out loud.
                  const keys = await dataKeys(m.id)
                  if (keys.length && !confirm(t('Remove "{name}" and the data it saved on this device?', { name: m.name }))) return
                  if (openAppId === m.id) closeApp?.()
                  const [gone] = installed.splice(i, 1)
                  // Data first: in a namespace at its quota, the shorter list is what fits after it.
                  for (const k of keys) await ctx.storage.remove(k).catch(() => {})
                  if (await persist(() => installed.splice(i, 0, gone), t('Remove'))) renderList()
                })()
              },
              'danger',
            ),
          ])
          if (tier === 'unverified') {
            actions.append(
              button(t('Trust author'), () => {
                trusted.add(pub)
                void ctx.storage.set('trusted', [...trusted]).then(renderList)
              }),
            )
          }
          if (sess) {
            actions.append(
              button(t('Share to room'), () => {
                void sess.publishTool(m)
                toast(t('Shared to room'))
              }),
            )
          }
          row.append(actions)
          return row
        }),
      )
    }
    renderList()

    const renderIncoming = () => {
      incomingBox.replaceChildren(
        ...(incoming.length ? [el('h3', { text: t('Shared by peers') })] : []),
        ...incoming.map((m) => {
          const tier = trustTier(m, selfHex, trusted, true)
          return el('div', { class: 'card row' }, [
            badge(tier),
            el('strong', { text: m.name }),
            el('span', { class: 'muted', text: `v${m.version}, ${m.type}` }),
            button(t('Install'), () => void install(m, tier), 'primary'),
          ])
        }),
      )
    }
    if (sess) {
      clearToolHandler = addToolHandler(sess, (m) => {
        if (incoming.length >= 50) return // bound the inbox against a flooding peer
        if (!incoming.some((x) => x.id === m.id)) {
          incoming.push(m)
          renderIncoming()
        }
      })
    }

    // --- Create ---
    const nameI = el('input', { type: 'text', class: 'full', placeholder: t('Tool name'), value: 'JSON Sorter' }) as HTMLInputElement
    const verI = el('input', { type: 'text', class: 'full', placeholder: t('Version'), value: '0.1.0' }) as HTMLInputElement
    const typeSel = el('select', { 'aria-label': t('Tool type') }) as HTMLSelectElement
    typeSel.append(
      el('option', { value: 'automation', text: t('automation: bounded interpreter') }),
      el('option', { value: 'script', text: t('script: sandboxed JS') }),
      el('option', { value: 'html', text: t('html app: sandboxed and persistent') }),
    )
    const bodyI = el('textarea', { placeholder: t('Steps JSON') }) as HTMLTextAreaElement
    bodyI.value = EXAMPLE
    typeSel.addEventListener('change', () => {
      if (typeSel.value === 'script') {
        bodyI.placeholder = t('JS source')
        bodyI.value = 'const t = await host.clipboard.read();\nreturn t.toUpperCase();'
      } else if (typeSel.value === 'html') {
        bodyI.placeholder = t('Self-contained HTML')
        bodyI.value = EXAMPLE_HTML
      } else {
        bodyI.placeholder = t('Steps JSON')
        bodyI.value = EXAMPLE
      }
    })

    const createAndInstall = async () => {
      const type = typeSel.value === 'script' ? 'script' : typeSel.value === 'html' ? 'html' : 'automation'
      let body: { kind: 'rules'; steps: ReturnType<typeof StepSchema.parse>[] } | { kind: 'script'; source: string } | { kind: 'html'; source: string }
      if (type === 'automation') {
        try {
          body = { kind: 'rules', steps: z.array(StepSchema).max(64).parse(JSON.parse(bodyI.value)) }
        } catch (e) {
          toast(t('Invalid steps: {message}', { message: (e as Error).message }))
          return
        }
      } else if (type === 'html') {
        body = { kind: 'html', source: bodyI.value }
      } else {
        body = { kind: 'script', source: bodyI.value }
      }
      // Apps default to storage plus room, which is what a shared game needs, while
      // automations and scripts keep the clipboard pair. Consent shows the exact list
      // before install or run.
      const permissions: Permission[] = type === 'html' ? ['storage', 'p2p-room'] : ['clipboard-read', 'clipboard-write']
      const m = await signManifest(id, displayName, { name: nameI.value.trim() || 'Tool', version: verI.value.trim() || '0.1.0', type, permissions, body }, Date.now())
      await install(m, 'self')
    }

    // --- Import ---
    const fileI = el('input', { type: 'file', accept: '.json,application/json' }) as HTMLInputElement
    fileI.addEventListener('change', () => {
      const f = fileI.files?.[0]
      fileI.value = ''
      if (!f) return
      void (async () => {
        try {
          const m = ManifestSchema.parse(JSON.parse(await f.text()))
          const v = await verifyManifest(m)
          if (!v.ok) {
            toast(t('Rejected: {reason}', { reason: String(v.reason) }))
            return
          }
          await install(m, trustTier(m, selfHex, trusted, true))
        } catch (e) {
          toast(t('Invalid tool file: {message}', { message: (e as Error).message }))
        }
      })()
    })

    container.append(
      el('p', {
        class: 'muted',
        text: t(
          'Shareable, signed tools. Declarative automations run in a bounded, op-whitelisted interpreter; scripts and HTML apps run in a null-origin sandbox. Apps stay visible and persistent, with an opt-in room channel for shared state such as game maps and scores. You always see the source and approve every run, and nothing ever autoruns. Keep your browser updated: the sandbox is defence-in-depth, not a guarantee.',
        ),
      }),
      el('p', {
        class: 'muted',
        text: sess ? t('Connected to a room. Share to room gossips a tool to peers.') : t('Join a room in Messenger to share tools with peers over P2P.'),
      }),
      listBox,
      incomingBox,
      appBox,
      out,
      el('hr'),
      el('h3', { text: t('Create a tool') }),
      el('div', { class: 'row' }, [nameI, verI, typeSel]),
      bodyI,
      el('div', { class: 'row' }, [button(t('Sign & install'), () => void createAndInstall(), 'primary')]),
      el('h3', { text: t('Import a signed tool') }),
      fileI,
    )
    teardowns.set(container, () => {
      closeApp?.()
      clearToolHandler?.()
    })
  },
  deactivate(container: HTMLElement) {
    teardowns.get(container)?.()
    teardowns.delete(container)
  },
}

export default tool
