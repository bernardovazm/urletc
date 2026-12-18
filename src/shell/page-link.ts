// Page links for a persistent room (ARCHITECTURE section 5.7): make a plain web page of the
// room's messages at /s/<token>, list the ones this device made, and stop them. Loaded on
// demand from the room's controls.

import { X } from 'lucide'
import { t, tp } from '../core/i18n'
import { getItem, setItem } from '../core/store'
import { MAX_TTL_S, TTL_CHOICES, mintPageFor, publishEvents, stopEvents, utcMinute, type PageMessage } from '../p2p/page-core.mjs'
import { icon } from './icons'
import { button, copyText, el, openModal, toast } from './ui'

const STORE_KEY = 'page-links'
/** Pages this device keeps working at once. A page's key is never dropped while it works, so
 *  past this a new page waits for one to be stopped or to expire. */
const MAX_LIVE = 40

/** What this device keeps to list a page and stop it: the page key never leaves the store. */
interface PageLink {
  token: string
  sk: string
  ids: string[]
  exp: number
  made: number
  count: number
  room: string
}

const pageUrl = (token: string) => `${location.origin}/s/${token}`

/** Pages that still work. Expired ones are dropped here and with the next save. */
async function loadLinks(): Promise<PageLink[]> {
  const now = Date.now() / 1000
  const all = (await getItem<(PageLink & { stopped?: boolean })[]>(STORE_KEY).catch(() => undefined)) ?? []
  return Array.isArray(all) ? all.filter((l) => l && typeof l.token === 'string' && typeof l.sk === 'string' && !l.stopped && l.exp > now && l.exp < now + MAX_TTL_S + 600) : []
}
/** Throws when the store cannot be written, so a page is never published without its key kept. */
const saveLinks = (list: PageLink[]) => setItem(STORE_KEY, list)
const forget = async (token: string) => saveLinks((await loadLinks()).filter((x) => x.token !== token)).catch(() => {})

/**
 * Open the page link dialog for one room. `messages` is read when Create is pressed, so the
 * page holds what the room shows at that moment. Closing the dialog does not cancel a save in
 * progress; its outcome then comes as a toast.
 */
export function openPageLinkDialog(o: { room: string; messages: () => PageMessage[] }): void {
  const { back, box: content, close } = openModal(t('Page link'), { cls: 'modal stack page-link' })
  let busy = false
  /** The page shown under Create, left out of the list below it. */
  let shown = ''

  const ttl = el('select') as HTMLSelectElement
  const ttlLabel = (c: { label: string; s: number }) => (c.s === 3600 ? t('1 hour') : c.s === 86400 ? t('1 day') : c.s === 7 * 86400 ? t('1 week') : c.label)
  for (const c of TTL_CHOICES) ttl.append(el('option', { value: String(c.s), text: ttlLabel(c) }))
  ttl.value = '86400'
  const status = el('div', { class: 'muted small page-link-status', role: 'status' })
  // Progress is shown, not announced: the status line says when the save starts and ends.
  const bar = el('progress', { class: 'page-link-progress', max: '100', value: '0', 'aria-label': t('Saving the page') }) as HTMLProgressElement
  bar.hidden = true
  const result = el('div', { class: 'stack page-link-result' })
  const list = el('div', { class: 'stack page-link-list' })
  /** The final word on a step: in the dialog, or as a toast once the dialog is closed. */
  const say = (text: string) => {
    status.textContent = text
    if (!back.isConnected) toast(text, 6000)
  }

  const linkRow = (l: PageLink) => {
    const url = pageUrl(l.token)
    const when = `${utcMinute(l.made)} UTC`
    const field = el('input', {
      type: 'text',
      class: 'log-link-input full',
      readonly: 'readonly',
      value: url,
      'aria-label': t('Page link made {when}', { when }),
      spellcheck: 'false',
    })
    const copy = button(t('Copy'), () => void copyText(url), 'ghost', t('Copy the page link'))
    copy.setAttribute('aria-label', t('Copy the page link made {when}', { when }))
    const stop = button(t('Stop'), () => void stopLink(l), 'ghost', t('Stop this page. Within 5 minutes the link shows nothing'))
    stop.setAttribute('aria-label', t('Stop the page made {when}', { when }))
    return el('div', { class: 'log-link stack page-link-item' }, [
      el('div', {
        class: 'small',
        text: tp(l.count, '{n} message, made {when}, works until {until} UTC', '{n} messages, made {when}, works until {until} UTC', { when, until: utcMinute(l.exp * 1000) }),
      }),
      el('div', { class: 'row' }, [field, copy, stop]),
    ])
  }

  const renderList = async () => {
    const mine = (await loadLinks()).filter((l) => l.room === o.room && l.token !== shown)
    list.replaceChildren(...(mine.length ? [el('div', { class: 'group-label', text: t('Pages you made from this room') }), ...mine.map(linkRow)] : []))
  }

  const setBusy = (on: boolean) => {
    busy = on
    if (on) create.setAttribute('aria-disabled', 'true')
    else create.removeAttribute('aria-disabled')
  }

  async function stopLink(l: PageLink): Promise<void> {
    if (busy) {
      status.textContent = t('Wait for the current step to finish.')
      return
    }
    setBusy(true)
    status.textContent = t('Stopping the page...')
    try {
      const r = await publishEvents(await stopEvents({ sk: l.sk, ids: l.ids, exp: l.exp }))
      if (!r.saved) return say(t('Only {ok} of {total} relays took the stop, so the page may still open. Try again.', { ok: r.ok, total: r.total }))
      await forget(l.token)
      // The Stop button goes with its row: keep focus in the dialog.
      if (content.contains(document.activeElement) && document.activeElement !== create) create.focus()
      if (l.token === shown) {
        shown = ''
        result.replaceChildren()
      }
      await renderList()
      say(t('Stopped. Within 5 minutes the link shows nothing. Anyone who already opened it keeps what they saw.'))
    } catch (e) {
      say(t('Could not stop the page: {error}', { error: (e as Error).message }))
    } finally {
      setBusy(false)
    }
  }

  async function makePage(): Promise<void> {
    const messages = o.messages()
    if (!messages.length) return say(t('There are no messages to put on a page yet.'))
    const live = await loadLinks()
    if (live.length >= MAX_LIVE) return say(t('This device has {max} pages that still work, the most it keeps. Stop one, here or in its room, to make another.', { max: MAX_LIVE }))
    status.textContent = t('Sealing the messages...')
    const m = await mintPageFor(messages, { ttlS: Number(ttl.value) })
    const link: PageLink = { token: m.token, sk: m.sk, ids: m.events.map((e) => e.id), exp: m.exp, made: m.payload.made, count: m.payload.messages.length, room: o.room }
    // The key is kept before anything is published, so whatever reaches a relay can be stopped.
    await saveLinks([...(await loadLinks()), link])
    status.textContent = t('Saving the page on the relays...')
    bar.value = 0
    bar.hidden = false
    const r = await publishEvents(m.events, { onProgress: (done, total) => (bar.value = Math.round((done / total) * 100)) }).finally(() => (bar.hidden = true))
    if (!r.saved) {
      // Some parts may be on one or two relays: withdraw them rather than leave a page that
      // opens only some of the time.
      const s = await publishEvents(await stopEvents({ sk: m.sk, ids: link.ids, exp: m.exp })).catch(() => null)
      if (s?.saved) {
        await forget(link.token)
        return say(t('Only {ok} of {total} relays took every part of the page, and 3 are needed, so it was withdrawn. Try again later.', { ok: r.ok, total: r.total }))
      }
      await renderList()
      return say(
        t('Only {ok} of {total} relays took every part of the page, and 3 are needed. Parts of it may still open: stop it below once the relays answer again.', {
          ok: r.ok,
          total: r.total,
        }),
      )
    }
    shown = link.token
    const left = m.payload.omitted
    result.replaceChildren(linkRow(link))
    await renderList()
    say(
      left
        ? tp(link.count, 'Page ready: {n} message, the {left} oldest left out to fit.', 'Page ready: {n} messages, the {left} oldest left out to fit.', { left })
        : tp(link.count, 'Page ready: {n} message.', 'Page ready: {n} messages.'),
    )
    if (back.isConnected) result.querySelector('input')?.focus()
  }

  // Not disabled while busy: the button keeps focus, and a press then says to wait.
  const create = button(
    t('Create page link'),
    () => {
      if (busy) {
        status.textContent = t('Wait for the current step to finish.')
        return
      }
      setBusy(true)
      result.replaceChildren()
      makePage()
        .catch((e) => say(t('Could not make the page: {error}', { error: (e as Error).message })))
        .finally(() => setBusy(false))
    },
    'primary',
    t('Seal the messages shown now into a page and save it on the relays'),
  )

  content.append(
    el('div', { class: 'row modal-head' }, [el('h4', { text: t('Page link') }), el('span', { class: 'spacer' }), button(icon(X), close, 'icon sm', t('Close'))]),
    el('p', {
      class: 'small',
      text: t(
        'A plain web page with the messages shown now, for anyone you send the link to. It opens in any browser or app that reads web pages, with no urletc and no JavaScript. Messages sent later are not added.',
      ),
    }),
    el('ul', { class: 'log-warnings small' }, [
      el('li', { text: t('Anyone with the link can read the page until it expires or you stop it.') }),
      el('li', { text: t('urletc’s page server reads the messages to show them. The copy is stored encrypted on the same 5 relays as the room.') }),
      el('li', { text: t('Links to this room inside messages are left out of the page.') }),
    ]),
    el('div', { class: 'row' }, [el('label', { class: 'row small' }, [el('span', { text: t('Keep it for') }), ttl]), el('span', { class: 'spacer' }), create]),
    status,
    bar,
    result,
    list,
  )
  void renderList()
  create.focus()
}
