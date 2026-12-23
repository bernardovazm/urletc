// Joins a question from urletc's page to a chat tab this extension opened itself. Tabs the
// person opened are never read or typed into: only a tab id kept here is ever connected to.
// The id and the conversation's address are kept in session storage, because the worker is
// stopped when idle.
const SITES = { gemini: 'https://gemini.google.com/app', chatgpt: 'https://chatgpt.com/' }
const APP = 'https://urletc.vercel.app'
const HOME = `${APP}/#/t/ask-ai`
const LOAD_MS = 30_000
const TICK_MS = 100
const AFTER_MS = 3_000
// Marks the tab as this extension's own (awake.js).
const MARK = '#urletc='

const chatKey = (pageTab, site) => `chat:${pageTab}:${site}`
const saved = async (key) => (await chrome.storage.session.get(key))[key]
const exists = (id) =>
  chrome.tabs.get(id).then(
    () => true,
    () => false,
  )
const pause = (ms) => new Promise((r) => setTimeout(r, ms))

/** A port to the chat tab's content script, once the tab has loaded it. The page left behind
 *  by a new chat still answers until the new one replaces it, with the mark of the old chat. */
async function reach(tabId, mark, gone) {
  const until = Date.now() + LOAD_MS
  while (Date.now() < until && !gone()) {
    const port = chrome.tabs.connect(tabId, { name: 'ask' })
    const up = await new Promise((resolve) => {
      port.onMessage.addListener((m) => resolve(m.mark === mark))
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError // no receiver yet
        resolve(false)
      })
    })
    if (up) return port
    port.disconnect()
    if (!(await exists(tabId))) return null
    await pause(300)
  }
  return null
}

async function ask(page, m, gone, onSite) {
  const home = SITES[m.site]
  if (!home) return page.postMessage({ ev: 'error', code: 'site' })
  const key = chatKey(page.sender.tab.id, m.site)
  let chat = await saved(key)
  if (chat && !(await exists(chat.tab))) chat = undefined
  if (!chat && !m.fresh) return page.postMessage({ ev: 'error', code: 'lost' })
  const mark = m.fresh ? Date.now().toString(36) : chat.mark
  if (!chat) {
    const tab = await chrome.tabs.create({ url: home + MARK + mark, active: false, windowId: page.sender.tab.windowId, index: page.sender.tab.index + 1 })
    chat = { tab: tab.id, mark, path: '' }
  } else if (m.fresh) {
    chat = { ...chat, mark, path: '' }
    await chrome.tabs.update(chat.tab, { url: home + MARK + mark })
  }
  await chrome.storage.session.set({ [key]: chat })
  page.postMessage({ ev: 'opened' })
  for (let tries = 0; ; tries++) {
    const port = await reach(chat.tab, mark, gone)
    if (gone()) return
    if (!port) return page.postMessage({ ev: 'error', code: 'load' })
    onSite(port)
    const end = await converse(port, { op: 'ask', prompt: m.prompt, path: chat.path }, (ev) => gone() || page.postMessage(ev))
    onSite(null)
    if (end.ev === 'done') await chrome.storage.session.set({ [key]: { ...chat, path: end.path } })
    // A site can reload itself while it opens: asked again, as long as nothing was sent.
    if (end.ev === 'closed' && !end.pressed && tries < 3 && !gone() && (await exists(chat.tab))) continue
    if (end.ev === 'closed' && !gone()) page.postMessage({ ev: 'error', code: 'closed' })
    return
  }
}

/** One question over a port, up to its done, its error or the end of the page there. */
function converse(port, question, tell) {
  return new Promise((resolve) => {
    let pressed = false
    // The chat tab is in the background, where its own timers are slowed to one a second and
    // later one a minute. Messages are not, so its checks run on these ticks, which also keep
    // this worker alive while the answer is being written.
    const tick = setInterval(() => port.postMessage({ op: 'tick' }), TICK_MS)
    port.onMessage.addListener((ev) => {
      if (ev.ev === 'pressed') pressed = true
      tell(ev)
      if (ev.ev !== 'done' && ev.ev !== 'error') return
      resolve(ev)
      // Ticks go on for a moment, for the site to finish drawing what it does after a reply.
      setTimeout(() => {
        clearInterval(tick)
        port.disconnect()
      }, AFTER_MS)
    })
    port.onDisconnect.addListener(() => {
      clearInterval(tick)
      resolve({ ev: 'closed', pressed })
    })
    port.postMessage(question)
  })
}

chrome.runtime.onConnect.addListener((page) => {
  if (page.name !== 'page' || !page.sender?.tab || page.sender.origin !== APP) return
  let left = false
  let site = null
  page.onDisconnect.addListener(() => {
    left = true
    site?.postMessage({ op: 'stop' })
  })
  page.onMessage.addListener((m) => {
    if (m.op === 'stop') {
      if (site) return site.postMessage({ op: 'stop' })
      left = true // before the chat tab was ready: nothing was asked there
      page.postMessage({ ev: 'done', text: '' })
    } else if (m.op === 'ask')
      ask(
        page,
        m,
        () => left,
        (port) => (site = port),
      ).catch((e) => {
        if (!left) page.postMessage({ ev: 'error', code: 'failed', detail: String(e?.message ?? e) })
      })
  })
})

chrome.runtime.onMessage.addListener((m, sender) => {
  if (m.op !== 'show' || !sender.tab || sender.origin !== APP || !SITES[m.site]) return
  void (async () => {
    const chat = await saved(chatKey(sender.tab.id, m.site))
    if (chat && (await exists(chat.tab))) {
      const tab = await chrome.tabs.update(chat.tab, { active: true })
      await chrome.windows.update(tab.windowId, { focused: true })
    } else await chrome.tabs.create({ url: SITES[m.site] })
  })()
})

chrome.action.onClicked.addListener(() => void chrome.tabs.create({ url: HOME }))
