// Runs in urletc's own page. Carries the AI panel's requests (src/shell/ai/bridge.ts) to the
// background worker and the events back, over window.postMessage. Top frame and own origin
// only, so an embedded frame cannot use it.
//
// It is also put into pages already open when the extension is added or updated (background.js),
// so the page finds it without a reload. The newest copy answers alone: an update leaves the
// old one behind, cut off from the extension, and two installs would ask each question twice.
const HERE = 'urletc-extension'
document.dispatchEvent(new Event(HERE))
let on = true
document.addEventListener(HERE, () => (on = false))

const ports = new Map()
const toPage = (m) => window.postMessage({ ...m, urletc: 'from-extension' }, location.origin)

window.addEventListener('message', (e) => {
  if (e.source !== window || e.origin !== location.origin) return
  const m = e.data
  if (!m || m.urletc !== 'to-extension' || typeof m.id !== 'string' || !(on || ports.has(m.id))) return
  if (m.op === 'hello' && chrome.runtime?.id) {
    const { version, key } = chrome.runtime.getManifest()
    // Only the zip urletc offers has a key (scripts/extension-zip.mjs), and nothing updates it.
    return toPage({ id: m.id, ev: 'hello', version, dropped: !!key, sites: ['gemini', 'chatgpt'] })
  }
  if (m.op === 'stop') return void ports.get(m.id)?.postMessage({ op: 'stop' })
  // An update of the extension cuts off the copy of this script in pages already open.
  if (!chrome.runtime?.id) return toPage({ id: m.id, ev: 'error', code: 'reload' })
  if (m.op === 'show' || m.op === 'settings') return void chrome.runtime.sendMessage({ op: m.op, site: String(m.site) })
  if (m.op === 'ways') return void chrome.runtime.sendMessage({ op: 'ways' }).then((ways) => toPage({ id: m.id, ev: 'ways', ways }))
  if (m.op !== 'ask' || typeof m.prompt !== 'string' || ports.has(m.id)) return
  const port = chrome.runtime.connect({ name: 'page' })
  ports.set(m.id, port)
  let ended = false
  port.onMessage.addListener((ev) => {
    ended = ev.ev === 'done' || ev.ev === 'error'
    toPage({ ...ev, id: m.id })
    if (ended) {
      ports.delete(m.id)
      port.disconnect()
    }
  })
  port.onDisconnect.addListener(() => {
    ports.delete(m.id)
    if (!ended) toPage({ id: m.id, ev: 'error', code: 'closed' })
  })
  const images = Array.isArray(m.images) ? m.images.filter((x) => typeof x === 'string') : []
  port.postMessage({ op: 'ask', site: String(m.site), prompt: m.prompt, images, fresh: m.fresh === true, own: m.own === true })
})
toPage({ id: '', ev: 'here' })
