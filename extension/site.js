// Runs in a chat site's tab and does nothing until the background worker connects, which it
// does only to a tab the extension opened. Puts the question in the site's own box, presses
// its send button and reports the reply as it is written.
// Selectors hold in every language of the sites, so none reads a label. ChatGPT serves two
// pages, one signed out and one signed in, with different markup: each selector lists both.
const DRIVERS = {
  'gemini.google.com': {
    editor: '.ql-editor[contenteditable="true"]',
    send: 'input-area-v2 button:has(mat-icon[fonticon="arrow_upward"]), input-area-v2 button:has(mat-icon[fonticon="send"])',
    stop: 'input-area-v2 button:has(mat-icon[fonticon="stop"])',
    asked: 'user-query',
    answers: 'model-response',
    body: 'message-content',
    picture: 'input-area-v2 img[src^="blob:"]',
  },
  'chatgpt.com': {
    editor: 'textarea#mobile-composer-prompt, #prompt-textarea[contenteditable="true"]',
    visitor: 'textarea', // the box of the page shown signed out
    unsaved: 'temporary-chat=true',
    send: 'button[data-composer-submit]:not([data-stop-generating]), button[data-testid="send-button"]',
    stop: 'button[data-stop-generating], button[data-testid="stop-button"]',
    asked: '[data-message-role="user"], [data-message-author-role="user"]',
    answers: '[data-message-role="assistant"], [data-message-author-role="assistant"]',
    body: '[data-assistant-markdown-root], .markdown',
    picture: '[data-composer-image-attachment-preview], form img[src^="blob:"]',
    uploading: '[data-composer-image-upload-status]',
    // The X of the box that asks a visitor to sign in; the chat goes on behind it.
    close: 'dialog[open]:has([data-mobile-auth-dialog]) button[data-bottom-sheet-close]',
  },
}
const EDITOR_MS = 40_000 // a site that shows no box by then wants a sign-in or a check
const STEP_MS = 400 // between looks at the page; ticks come faster, for the frames
const PICTURE_MS = 8_000 // a site that shows no pasted picture by then takes none
const UPLOAD_MS = 45_000
const START_MS = 60_000
const SETTLE_MS = 1_200
const REFILL_MS = 12_000
const CLOSING_MS = 1_500
const CLOSINGS = 2 // a question; a box that comes back after that is meant
const LONGEST_MS = 10 * 60_000

// A box over the page: signing in to go on, terms to accept, a check.
const DIALOG = '[role="dialog"][aria-modal="true"], mat-dialog-container, dialog[open]'

const site = DRIVERS[location.hostname]
const one = (sel) => document.querySelector(sel)
const boxes = () => [...document.querySelectorAll(DIALOG)].filter((d) => d.checkVisibility())
const asking = () => boxes().length > 0
const asked = () => document.querySelectorAll(site.asked).length
const answers = () => document.querySelectorAll(site.answers)
const squash = (s) => s.replace(/\s+/g, '')

const CORNER = 64 // px
const NO_X = '[role="switch"], [role="checkbox"], [role="radio"], [role="tab"], [aria-checked], [aria-pressed], [aria-expanded], [aria-haspopup], [type="submit"]'
/** The X of a box over the page: a small button with no words in a top corner of it. One with words may
 *  agree to something, and is never taken, nor is one that switches or sends something; where two could
 *  be the X, neither is, unless the page itself marks one as closing the box. */
function xOf(box) {
  const xs = [...box.querySelectorAll('button, [role="button"]')].filter((b) => {
    const r = b.getBoundingClientRect()
    if (b.disabled || b.matches(NO_X) || !b.checkVisibility() || !r.width || r.width > CORNER || r.height > CORNER) return false
    // "close" is how an icon font spells the sign.
    const says = squash(b.textContent)
    if (!/^(?:[x×✕✖⨯]|close)?$/i.test(says)) return false
    let part = b.parentElement
    while (part !== box && squash(part.textContent).length < says.length + 10) part = part.parentElement
    const p = part.getBoundingClientRect()
    const [x, y] = [r.x + r.width / 2, r.y + r.height / 2]
    return Math.abs(y - p.top) <= CORNER && Math.min(Math.abs(x - p.left), Math.abs(p.right - x)) <= CORNER
  })
  const marked = xs.filter((b) => b.getAttributeNames().some((n) => /close|dismiss/i.test(n) || (n === 'data-testid' && /close|dismiss/i.test(b.getAttribute(n)))))
  return xs.length === 1 ? xs[0] : marked.length === 1 ? marked[0] : null
}

// The last answer given to urletc: while it is still on the page, so is its conversation.
let lastNode = null
// How many answers the page had when a question was stopped before its own began. The site may
// still write that one, which must not be taken for the answer to the next question.
let owed = -1
const OWED_MS = 3_000

const boxText = (editor) => editor?.value ?? editor?.innerText ?? ''

/** Puts text in the site's editor and says whether all of it arrived. */
function fill(editor, text) {
  const whole = () => squash(boxText(editor)).length >= squash(text).length * 0.98
  editor.focus()
  document.execCommand('selectAll')
  document.execCommand('insertText', false, text)
  if (whole()) return true
  document.execCommand('selectAll')
  document.execCommand('delete')
  const data = new DataTransfer()
  data.setData('text/plain', text)
  editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  return whole()
}

/** Pastes pictures, given as data URLs, into the site's box, as a person would. */
function attach(editor, images) {
  const data = new DataTransfer()
  images.forEach((url, i) => {
    const [head, body] = url.split(',')
    const type = /^data:(image\/(?:png|jpeg|webp));base64$/.exec(head)?.[1]
    if (type) data.items.add(new File([Uint8Array.from(atob(body), (c) => c.charCodeAt(0))], `image-${i + 1}.${type.slice(6)}`, { type }))
  })
  if (data.items.length) editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'ask' || !site) return
  let step = null // what each tick runs
  let pressed = -1 // the answers there were when the question was sent, until its own begins
  let last = ''
  let changed = 0
  let looked = 0
  const say = (m) => port.postMessage(m)
  const fail = (code) => {
    step = null
    say({ ev: 'error', code })
  }

  const begin = (m) => {
    const t0 = Date.now()
    const late = () => Date.now() - t0 > EDITOR_MS + 25_000
    let before = 0
    let askedBefore = 0
    let sent = 0
    let closings = 0
    let closedAt = 0
    /** Presses the X the site itself gives its box, and says whether the box is on its way out. */
    const closing = () => {
      if (Date.now() - closedAt < CLOSING_MS) return true
      const x = (site.close && one(site.close)) ?? boxes().map(xOf).find(Boolean)
      if (!x || closings >= CLOSINGS) return false
      closings++
      closedAt = Date.now()
      x.click()
      return true
    }
    const waitEditor = () => {
      const editor = one(site.editor)
      // A conversation already begun, whose messages are not on the page yet or not any more:
      // the person may have opened another of theirs in this tab, which is not typed into.
      const missing = m.path && !lastNode?.isConnected && (location.pathname !== m.path || !answers().length)
      // The sites ask a visitor to sign in after a few answers, in a box over a chat that takes
      // nothing more until it is closed.
      if (editor && asking() && closing()) return
      // Pictures a stopped question left in the box would go with this one.
      if (editor && m.path && (asking() || one(site.picture))) return fail('lost')
      if (editor && !missing) {
        // Someone signed in is moved to a chat the site does not save before anything is typed;
        // the worker then asks again there. A visitor has no history, and that address would
        // send them to sign in.
        if (m.way === 'unsaved' && !m.path && !editor.matches(site.visitor) && !location.search.includes(site.unsaved)) {
          step = null
          return location.replace(`/?${site.unsaved}`)
        }
        if (one(site.stop)) return Date.now() - t0 > EDITOR_MS ? fail('busy') : undefined
        if (m.path && owed >= 0 && answers().length <= owed && Date.now() - t0 < OWED_MS) return
        owed = -1
        before = answers().length
        askedBefore = asked()
        if (!fill(editor, m.prompt)) return fail('fill')
        step = m.images?.length ? attachAll(editor) : waitSend
      } else if (editor && Date.now() - t0 > 8_000) fail('lost')
      else if (Date.now() - t0 > EDITOR_MS) fail('signin')
    }
    // A paste into a page still starting is lost, so it is repeated until the pictures show;
    // then their upload ends before the question goes. ChatGPT gives a visitor a few pictures
    // and then a box asking to sign in.
    const attachAll = (editor) => {
      const from = Date.now()
      let pasted = 0
      let whole = 0 // since when they all show with no upload going, which starts a moment later
      return () => {
        const now = Date.now()
        const shown = document.querySelectorAll(site.picture).length
        // Closed for the next question; the pictures are not taken either way.
        if (asking()) closing()
        if (asking() || closedAt > from || (!shown && now - from > PICTURE_MS) || now - from > UPLOAD_MS) return fail('pictures')
        if (shown) {
          if (shown < m.images.length || (site.uploading && one(site.uploading))) whole = 0
          else if (!whole) whole = now
          else if (now - whole > SETTLE_MS) step = waitSend
        } else if (now - pasted > 1_000) {
          pasted = now
          attach(editor, m.images)
        }
      }
    }
    // Sent means the question shows in the conversation.
    const taken = () => {
      if (asked() <= askedBefore && answers().length <= before) return false
      say({ ev: 'sent' })
      step = follow
      return true
    }
    const waitSend = () => {
      if (sent && taken()) return // an earlier press, on a page slow to show it
      const b = one(site.send)
      if (b && !b.disabled && b.getAttribute('aria-disabled') !== 'true') {
        b.click()
        sent = Date.now()
        pressed = before
        step = waitTaken
      } else if (late()) fail('send')
    }
    // A press before the page is ready does nothing and is repeated; a box emptied without a
    // question, by a page that finished loading, is filled again, late enough that a slow page
    // is not asked twice.
    const waitTaken = () => {
      const quiet = Date.now() - sent
      if (taken()) return
      if (late()) fail('send')
      else if (quiet > 2_000 && asking()) {
        // What the box held back is still to be sent, and is pressed again below.
        if (!closing()) fail('signin')
      } else if (one(site.stop)) return
      else if (squash(boxText(one(site.editor)))) {
        if (quiet > 3_000) step = waitSend
      } else if (quiet > REFILL_MS) step = waitEditor
    }
    const follow = () => {
      const now = Date.now()
      const all = answers()
      const node = all.length > before ? all[all.length - 1] : null
      if (node) pressed = -1
      const parts = node ? [...node.querySelectorAll(site.body)] : []
      const text = parts.map(replyText).filter(Boolean).join('\n\n')
      if (text !== last) {
        last = text
        changed = now
        say({ ev: 'text', text })
      }
      const writing = !!one(site.stop)
      if (text && !writing && now - changed > SETTLE_MS) {
        step = null
        lastNode = node
        say({ ev: 'done', text, path: location.pathname })
      } else if (!text && !writing && now - sent > START_MS) fail(asking() ? 'signin' : 'silent')
      else if (now - sent > LONGEST_MS) fail('long')
    }
    step = waitEditor
    step()
  }

  port.onMessage.addListener((m) => {
    if (m.op === 'ask') begin(m)
    else if (m.op === 'tick') {
      document.dispatchEvent(new Event('urletc-tick'))
      if (Date.now() - looked < STEP_MS) return
      looked = Date.now()
      step?.()
    } else if (m.op === 'stop') {
      one(site.stop)?.click()
      // Pressed too soon for the site to have a stop button: it is pressed once it shows, in
      // the moment the ticks still go on. Once only: a second press of that place may be Send.
      const late = () => {
        const b = one(site.stop)
        if (!b) return
        b.click()
        step = null
      }
      step = pressed >= 0 ? late : null
      owed = pressed
      lastNode = [...answers()].pop() ?? null
      say({ ev: 'done', text: last, path: location.pathname, stopped: true })
    }
  })
  port.onDisconnect.addListener(() => (step = null))
  say({ ev: 'ready', mark: sessionStorage.getItem('urletc-tab') })
})
