// The urletc app's end of the extension's worker, added after extension/background.js in the copy
// the app loads into a browser of its own (term-ai.mjs). The app calls urletc() over the
// debugging pipe and hears urletcTell(); a made-up port per question stands in for the page's,
// and a device's id for its tab's.
const appPorts = new Map()

globalThis.urletc = (m) => {
  // Only a chat this device has: anyone in the room can ask for this.
  if (m.op === 'show') return void saved(chatKey(m.chat, m.site)).then(async (chat) => chat && (await exists(chat.tab)) && show({ id: m.chat }, m.site))
  if (m.op === 'open') return openAhead({ id: m.chat }, m.site)
  if (m.op === 'forget') return void forget(m.chat, true)
  const known = appPorts.get(m.key)
  if (m.op === 'stop') return void known?.hear({ op: 'stop' })
  if (m.op === 'left') {
    appPorts.delete(m.key)
    return void known?.left()
  }
  const port = {
    sender: { tab: { id: m.chat } },
    postMessage(ev) {
      if (ev.ev === 'done' || ev.ev === 'error') appPorts.delete(m.key)
      urletcTell(JSON.stringify({ ...ev, key: m.key }))
    },
    onMessage: { addListener: (fn) => (port.hear = fn) },
    onDisconnect: { addListener: (fn) => (port.left = fn) },
  }
  appPorts.set(m.key, port)
  serve(port)
  port.hear({ op: 'ask', site: m.site, prompt: m.prompt, images: m.images, fresh: m.fresh, own: false })
}
