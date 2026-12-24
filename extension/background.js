// Joins a question from urletc's page to a chat tab this extension opened itself. Tabs the
// person opened are never read or typed into: only a tab id kept here is ever connected to.
// The id and the conversation's address are kept in session storage, because the worker is
// stopped when idle.
const SITES = { gemini: 'https://gemini.google.com/app', chatgpt: 'https://chatgpt.com/' }
// Sites with a chat they leave out of the account's history (site.js opens it).
const UNSAVED = ['chatgpt']
const APP = 'https://urletc.vercel.app'
const HOME = `${APP}/#/t/ask-ai`
const LOAD_MS = 60_000 // a small computer takes 40 s to open a chat site
const TICK_MS = 100
const AFTER_MS = 3_000
const AHEAD_MS = 3 * 60_000 // a site may cover a page left alone for longer with a box of its own
// Marks the tab as this extension's own (awake.js).
const MARK = '#urletc='

const chatKey = (pageTab, site) => `chat:${pageTab}:${site}`
const saved = async (key) => (await chrome.storage.session.get(key))[key]
const exists = (id) =>
  chrome.tabs.get(id).then(
    () => true,
    () => false,
  )
const windowExists = (id) =>
  chrome.windows.get(id).then(
    () => true,
    () => false,
  )
const pause = (ms) => new Promise((r) => setTimeout(r, ms))

/** How a site is opened when the person's account is not to be used: in a private window, once
 *  the browser's own switch lets this extension into those; else as a chat the site does not
 *  save; else, for a site with no such chat, as it is. */
const wayOf = async (site) => ((await chrome.extension.isAllowedIncognitoAccess()) ? 'private' : UNSAVED.includes(site) ? 'unsaved' : 'own')

/** A tab for a chat, behind the page that asks. Private ones share one window, kept minimized,
 *  and so do those of the urletc app's own browser (scripts/term-ai-worker.js), which shows no
 *  page to sit behind. */
async function openTab(way, url, from) {
  if (from.windowId !== undefined && (way !== 'private' || from.incognito)) return chrome.tabs.create({ url, active: false, windowId: from.windowId, index: from.index + 1 })
  const mine = await saved('window')
  if (mine !== undefined && (await windowExists(mine))) return chrome.tabs.create({ url, active: false, windowId: mine })
  const w = await chrome.windows.create({ url, incognito: way === 'private', state: 'minimized' })
  await chrome.storage.session.set({ window: w.id })
  return w.tabs?.[0] ?? (await chrome.tabs.query({ windowId: w.id }))[0]
}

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

// Chats being opened ahead of a question, by key.
const ahead = new Map()
/** Opens a site for the chat of `from` before anything is asked there: on a small computer that
 *  takes most of the time of a first answer. */
function openAhead(from, site) {
  const key = chatKey(from.id, site)
  if (!Object.hasOwn(SITES, site) || ahead.has(key)) return
  const open = async () => {
    if (await saved(key)) return
    const [way, mark] = [await wayOf(site), Date.now().toString(36)]
    const tab = await openTab(way, SITES[site] + MARK + mark, from)
    await chrome.storage.session.set({ [key]: { tab: tab.id, mark, path: '', way, ahead: Date.now() } })
  }
  const opened = open()
    .catch(() => {}) // the question opens it then
    .finally(() => ahead.delete(key))
  ahead.set(key, opened)
}

async function ask(page, m, gone, onSite) {
  const home = Object.hasOwn(SITES, m.site) && SITES[m.site]
  if (!home) return page.postMessage({ ev: 'error', code: 'site' })
  const way = m.own ? 'own' : await wayOf(m.site)
  const key = chatKey(page.sender.tab.id, m.site)
  await ahead.get(key)
  let chat = await saved(key)
  if (chat && (chat.way !== way || !(await exists(chat.tab)))) {
    // Its private window is minimized, so nobody would close it.
    if (chat.way === 'private') await chrome.tabs.remove(chat.tab).catch(() => {})
    chat = undefined
  }
  if ((!chat || chat.ahead) && !m.fresh) return page.postMessage({ ev: 'error', code: 'lost' })
  // Opened ahead, with nothing asked in it: as good as a new one.
  const unused = Date.now() - (chat?.ahead ?? 0) < AHEAD_MS
  const mark = m.fresh && !unused ? Date.now().toString(36) : chat.mark
  if (!chat) {
    const tab = await openTab(way, home + MARK + mark, page.sender.tab)
    chat = { tab: tab.id, mark, path: '', way }
  } else if (unused) chat = { ...chat, ahead: 0 }
  else if (m.fresh) {
    chat = { ...chat, mark, path: '', ahead: 0 }
    await chrome.tabs.update(chat.tab, { url: home + MARK + mark })
  }
  await chrome.storage.session.set({ [key]: chat })
  page.postMessage({ ev: 'opened', way })
  for (let tries = 0; ; tries++) {
    const port = await reach(chat.tab, mark, gone)
    if (gone()) return
    if (!port) return page.postMessage({ ev: 'error', code: 'load' })
    onSite(port)
    const end = await converse(port, { op: 'ask', prompt: m.prompt, images: m.images, path: chat.path, way }, (ev) => gone() || page.postMessage(ev))
    onSite(null)
    if (end.ev === 'done') await chrome.storage.session.set({ [key]: { ...chat, path: end.path } })
    // A site can reload itself while it opens, on a slow computer even after the press: asked
    // again, as long as the question never showed there.
    if (end.ev === 'closed' && !end.sent && tries < 3 && !gone() && (await exists(chat.tab))) continue
    if (end.ev === 'closed' && !gone()) page.postMessage({ ev: 'error', code: 'closed' })
    return
  }
}

/** One question over a port, up to its done, its error or the end of the page there. */
function converse(port, question, tell) {
  return new Promise((resolve) => {
    let sent = false
    // The chat tab is in the background, where its own timers are slowed to one a second and
    // later one a minute. Messages are not, so its checks run on these ticks, which also keep
    // this worker alive while the answer is being written.
    const tick = setInterval(() => port.postMessage({ op: 'tick' }), TICK_MS)
    port.onMessage.addListener((ev) => {
      if (ev.ev === 'sent') sent = true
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
      resolve({ ev: 'closed', sent })
    })
    port.postMessage(question)
  })
}

/** Answers one port: a page's, or the one the urletc app makes up. */
function serve(page) {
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
}
chrome.runtime.onConnect.addListener((page) => {
  if (page.name === 'page' && page.sender?.tab && page.sender.origin === APP) serve(page)
})

async function show(from, site) {
  const chat = await saved(chatKey(from.id, site))
  if (!chat || !(await exists(chat.tab))) return void (await chrome.tabs.create({ url: SITES[site] }))
  const tab = await chrome.tabs.update(chat.tab, { active: true })
  const { state } = await chrome.windows.get(tab.windowId)
  await chrome.windows.update(tab.windowId, state === 'minimized' ? { state: 'normal', focused: true } : { focused: true })
}

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (!sender.tab || sender.origin !== APP) return
  if (m.op === 'show' && Object.hasOwn(SITES, m.site)) void show(sender.tab, m.site)
  // The switch for private windows is on the extension's own page of the browser.
  else if (m.op === 'settings') void chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` })
  else if (m.op === 'ways') {
    void Promise.all(Object.keys(SITES).map(async (id) => [id, await wayOf(id)])).then((all) => reply(Object.fromEntries(all)))
    return true
  }
})

/** Drops the chats of the urletc tab `id`. A private one is closed with it: its window is
 *  minimized, and nothing else would close it. */
async function forget(id, close = false) {
  const all = await chrome.storage.session.get(null)
  for (const [key, chat] of Object.entries(all)) {
    if (!key.startsWith(chatKey(id, ''))) continue
    await chrome.storage.session.remove(key)
    if (close || chat.way === 'private') await chrome.tabs.remove(chat.tab).catch(() => {})
  }
}
chrome.tabs.onRemoved.addListener((id) => void forget(id))

// The pages of urletc already open get the page's side of the extension now, not at their next
// load, and the one just used comes forward after an install, which happens in another tab.
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason !== 'install' && reason !== 'update') return
  void (async () => {
    const pages = await chrome.tabs.query({ url: `${APP}/*` })
    for (const { id } of pages) await chrome.scripting.executeScript({ target: { tabId: id }, files: ['page.js'] }).catch(() => {})
    const last = pages.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0]
    if (reason !== 'install' || !last) return
    await chrome.tabs.update(last.id, { active: true })
    await chrome.windows.update(last.windowId, { focused: true })
  })()
})

chrome.action.onClicked.addListener(() => void chrome.tabs.create({ url: HOME }))
