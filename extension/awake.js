// Runs in the chat site's own page, in the tab this extension opened (its address carries
// MARK and a number for the chat, background.js) and nowhere else. A hidden tab gets no animation frames and no resize notices, and
// its timers run once a second. Both sites wait on those to draw a reply: measured
// 2026-12-22, Gemini drew nothing without frames, ChatGPT nothing without resize notices.
// While the tab is hidden, all three run on the background worker's ticks (site.js) instead. So
// they do while it counts as shown and is not drawn: a browser whose graphics process hangs says
// nothing of it to the page.
;(() => {
  const MARK = '#urletc='
  const KEY = 'urletc-tab' // sessionStorage: this tab only, kept across its reloads
  const FRAME_MS = 1_000 // a frame that takes longer is not coming
  if (location.hash.startsWith(MARK)) {
    sessionStorage.setItem(KEY, location.hash.slice(MARK.length))
    history.replaceState(history.state, '', location.pathname + location.search)
  }
  if (!sessionStorage.getItem(KEY)) return
  // A new chat asked for at the address already open changes only the fragment.
  window.addEventListener('hashchange', () => location.hash.startsWith(MARK) && location.reload())

  const attempt = (fn, ...a) => {
    try {
      fn(...a)
    } catch (e) {
      reportError(e)
    }
  }

  const nativeFrame = window.requestAnimationFrame.bind(window)
  const frames = new Map()
  let lastFrame = 0
  let asked = false
  const runFrames = () => {
    const due = [...frames.values()]
    frames.clear()
    for (const fn of due) attempt(fn, performance.now())
  }
  window.requestAnimationFrame = (fn) => {
    frames.set(++lastFrame, fn)
    if (!asked) {
      asked = true
      nativeFrame(() => {
        asked = false
        runFrames()
      })
    }
    return lastFrame
  }
  window.cancelAnimationFrame = (id) => void frames.delete(id)

  // The browser's own timer still runs each one that no tick reached first.
  const nativeTimeout = window.setTimeout.bind(window)
  const nativeClear = window.clearTimeout.bind(window)
  const timers = new Map()
  window.setTimeout = (fn, ms = 0, ...a) => {
    if (typeof fn !== 'function' || !(ms < 1000)) return nativeTimeout(fn, ms, ...a)
    const id = nativeTimeout(() => {
      timers.delete(id)
      fn(...a)
    }, ms)
    timers.set(id, { at: performance.now() + Number(ms), fn: () => fn(...a) })
    return id
  }
  // Either clears what the other's setter made.
  window.clearTimeout = window.clearInterval = (id) => {
    timers.delete(id)
    nativeClear(id)
  }
  const runTimers = () => {
    const now = performance.now()
    for (const [id, x] of [...timers]) {
      if (x.at > now || !timers.delete(id)) continue
      nativeClear(id)
      attempt(x.fn)
    }
  }

  const NativeResize = window.ResizeObserver
  const resizes = new Set()
  const sizeOf = (r) => `${Math.round(r.width)}x${Math.round(r.height)}`
  window.ResizeObserver = class ResizeObserver extends NativeResize {
    #sizes = new Map()
    #fn
    constructor(fn) {
      super((entries) => {
        for (const e of entries) this.#sizes.set(e.target, sizeOf(e.contentRect))
        fn.call(this, entries, this)
      })
      this.#fn = fn
    }
    observe(target, options) {
      super.observe(target, options)
      resizes.add(this)
      this.#sizes.set(target, '')
    }
    unobserve(target) {
      super.unobserve(target)
      this.#sizes.delete(target)
    }
    disconnect() {
      super.disconnect()
      resizes.delete(this)
      this.#sizes.clear()
    }
    look() {
      const entries = []
      for (const [target, was] of this.#sizes) {
        const css = getComputedStyle(target)
        const pad = (a, b) => (parseFloat(css[a]) || 0) + (parseFloat(css[b]) || 0)
        const width = Math.max(0, target.clientWidth - pad('paddingLeft', 'paddingRight'))
        const height = Math.max(0, target.clientHeight - pad('paddingTop', 'paddingBottom'))
        if (sizeOf({ width, height }) === was) continue
        this.#sizes.set(target, sizeOf({ width, height }))
        const content = [{ inlineSize: width, blockSize: height }]
        const border = [{ inlineSize: target.offsetWidth ?? width, blockSize: target.offsetHeight ?? height }]
        entries.push({
          target,
          contentRect: new DOMRectReadOnly(parseFloat(css.paddingLeft) || 0, parseFloat(css.paddingTop) || 0, width, height),
          contentBoxSize: content,
          borderBoxSize: border,
          devicePixelContentBoxSize: content.map((s) => ({ inlineSize: s.inlineSize * devicePixelRatio, blockSize: s.blockSize * devicePixelRatio })),
        })
      }
      if (entries.length) attempt(() => this.#fn.call(this, entries, this))
    }
  }

  let due = 0 // when the frame asked for at an earlier tick is late, until it comes
  const drawn = () => {
    if (due) return performance.now() < due
    due = performance.now() + FRAME_MS
    nativeFrame(() => (due = 0))
    return true
  }
  document.addEventListener('urletc-tick', () => {
    if (!document.hidden && drawn()) return
    runTimers()
    runFrames()
    for (const o of [...resizes]) o.look()
  })
})()
