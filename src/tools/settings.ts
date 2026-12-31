import { X } from 'lucide'
import { LANGS, chosenLang, detectLang, setChosenLang, t, type Lang } from '../core/i18n'
import { askedNotTo, lastReport, sends, setSends, type Sends } from '../core/report'
import { OCR_MODE_EVENT, getOcrMode, getTranslateMode, setOcrMode, setTranslateMode, type OcrMode, type TranslateMode } from '../core/prefs'
import { disablePassphrase, enablePassphrase, getItem, getStoreMode, lockAll, removeItem, setItem, wipeAll } from '../core/store'
import { relayOnlyAtLoad } from '../p2p/policy'
import { checkRelay, deploymentRelay, describeRelay, parseIceServers, validateIceServers, type RelayCheck } from '../p2p/turn'
import { coffeeLink } from '../shell/coffee'
import { icon } from '../shell/icons'
import { micSettings } from '../shell/mic-settings'
import { block, blockedPeople, useLetters, usesLetters, type Blocked } from '../shell/direct/threads'
import { letThrough, readSites } from '../shell/open-link'
import type { ToolModule } from '../shell/registry'
import { currentTheme, toggleTheme } from '../shell/theme'
import { chooseWidth, currentWidth } from '../shell/width'
import { button, el, toast } from '../shell/ui'
import { getCloseGuard, releaseCloseGuard, setCloseGuard } from './close-guard'

// Manages the at-rest encryption mode (ARCHITECTURE section 9) plus the console's
// proactivity switches (auto-OCR on images, live mic captions) and this device's TURN
// relay. Built-in and trusted, so it talks to the store directly rather than through the
// capability facade.
//
// It is also the only entry point to the theme. The topbar button was removed because the
// topbar runs out of room on a phone and appearance is its least frequently touched
// control. The select below drives the same toggleTheme() the button did, so there is one
// owner of the current theme.

// Per-card cleanup keyed by container. launchTool shares one cached module across every
// open copy of the card, so a module-level handle would let one card's deactivate remove
// another card's window listener.
const cleanups = new WeakMap<HTMLElement, () => void>()

const SOURCE = 'https://github.com/bernardovazm/urletc'
const SPONSOR = 'https://github.com/sponsors/bernardovazm'

const tool: ToolModule = {
  // Passphrase fields and relay credentials: nothing here goes to the AI chat.
  context: () => null,
  async activate(container: HTMLElement) {
    const render = async () => {
      container.replaceChildren()

      // First, as the most reached-for control on this card.
      const themeSel = el('select', { class: 'theme-select', title: t('Light or dark appearance for the whole app') }) as HTMLSelectElement
      themeSel.append(el('option', { value: 'dark', text: t('dark') }), el('option', { value: 'light', text: t('light') }))
      themeSel.value = currentTheme()
      themeSel.addEventListener('change', () => {
        if (themeSel.value !== currentTheme()) toggleTheme()
        themeSel.value = currentTheme() // re-read rather than trust the widget
      })
      // The page reloads on a change, so the catalog loads again under the new language.
      const detected = LANGS.find((l) => l.id === detectLang()) ?? LANGS[0]
      const langSel = el('select', { class: 'lang-select', title: t('Language of the interface; the page reloads to apply it') }) as HTMLSelectElement
      langSel.append(el('option', { value: 'auto', text: t('Automatic ({name})', { name: detected.name }) }))
      for (const l of LANGS) langSel.append(el('option', { value: l.id, text: l.name })) // i18n-ignore
      langSel.value = chosenLang()
      langSel.addEventListener('change', () => {
        setChosenLang(langSel.value as Lang | 'auto')
        location.reload()
      })
      const widthSel = el('select', { class: 'width-select' }) as HTMLSelectElement
      widthSel.append(
        el('option', { value: 'normal', text: t('normal') }),
        el('option', { value: 'wide', text: t('wide') }),
        el('option', { value: 'full', text: t('the whole page') }),
      )
      widthSel.value = currentWidth()
      widthSel.addEventListener('change', () => chooseWidth(widthSel.value))
      container.append(
        el('div', { class: 'group-label', text: t('Appearance') }),
        el('label', { class: 'row small' }, [el('span', { text: t('Theme:') }), themeSel]),
        el('label', { class: 'row small' }, [el('span', { text: t('Language:') }), langSel]),
        // A narrow page has one width.
        ...(matchMedia('(min-width: 900px)').matches ? [el('label', { class: 'row small' }, [el('span', { text: t('Width of the messages:') }), widthSel])] : []),
      )

      const mode = await getStoreMode()
      container.append(
        el('div', { class: 'group-label', text: t('Storage') }),
        el('p', {
          class: 'muted',
          text: t('At-rest encryption: {mode}', {
            mode: mode === 'passphrase' ? t('passphrase lock, key held in memory only') : t('device key, stored on this device'),
          }),
        }),
      )

      if (mode === 'device') {
        const pw1 = el('input', { type: 'password', class: 'full', placeholder: t('New vault passphrase'), 'aria-label': t('New vault passphrase') }) as HTMLInputElement
        const pw2 = el('input', { type: 'password', class: 'full', placeholder: t('Confirm passphrase'), 'aria-label': t('Confirm passphrase') }) as HTMLInputElement
        const enable = async () => {
          if (pw1.value.length < 8) {
            toast(t('Use at least 8 characters'))
            return
          }
          if (pw1.value !== pw2.value) {
            toast(t('Passphrases do not match'))
            return
          }
          try {
            await enablePassphrase(pw1.value)
            toast(t('Passphrase lock enabled'))
            await render()
          } catch (e) {
            toast(t('Failed: {why}', { why: (e as Error).message }))
          }
        }
        container.append(
          el('p', {
            class: 'muted',
            text: t(
              'Passphrase lock derives the key from a passphrase held only in memory. That is the real protection against an offline copy and a later XSS. If you forget it, your stored data is unrecoverable by design.',
            ),
          }),
          pw1,
          pw2,
          el('div', { class: 'row' }, [button(t('Enable passphrase lock'), () => void enable(), 'primary')]),
        )
      } else {
        const disable = async () => {
          if (!confirm(t('Disable passphrase lock? Data reverts to device-key encryption, which opens without a passphrase.'))) return
          try {
            await disablePassphrase()
            toast(t('Passphrase lock disabled'))
            await render()
          } catch (e) {
            toast(t('Failed: {why}', { why: (e as Error).message }))
          }
        }
        container.append(
          el('div', { class: 'row' }, [
            button(
              t('Lock now'),
              () => {
                lockAll()
                releaseCloseGuard()
                location.reload()
              },
              'primary',
            ),
            button(t('Disable passphrase lock'), () => void disable(), 'danger'),
          ]),
        )
      }

      // Console proactivity: how much the surface does unprompted. The text read in a picture
      // replaces what is on the clipboard only where that was chosen.
      const ocrSel = el('select', {
        class: 'ocr-select',
        title: t('Whether text in an image you paste is read by OCR, and whether that text is copied to your clipboard automatically'),
      }) as HTMLSelectElement
      ocrSel.append(
        el('option', { value: 'show', text: t('read it, but never copy to my clipboard') }),
        el('option', { value: 'copy', text: t('read it and copy it to my clipboard automatically') }),
        el('option', { value: 'off', text: t('do not read it; give me a Run OCR button') }),
      )
      ocrSel.value = await getOcrMode()
      ocrSel.addEventListener('change', () => void setOcrMode(ocrSel.value as OcrMode))
      // Translation runs on this device either way; the choice is only whether it starts
      // unasked when no download is needed first.
      const trSel = el('select', {
        class: 'translate-select',
        title: t('Whether text read from an image in a language your browser does not list is translated into your browser language'),
      }) as HTMLSelectElement
      trSel.append(
        el('option', { value: 'auto', text: t('translate it automatically when nothing needs downloading') }),
        el('option', { value: 'ask', text: t('only when I click Translate') }),
        el('option', { value: 'off', text: t('never offer a translation') }),
      )
      trSel.value = await getTranslateMode()
      trSel.addEventListener('change', () => void setTranslateMode(trSel.value as TranslateMode))
      const ccChk = el('input', { type: 'checkbox' }) as HTMLInputElement
      ccChk.checked = (await getItem<boolean>('live-captions')) ?? false
      ccChk.addEventListener('change', () => void setItem('live-captions', ccChk.checked))
      // Nearby is the one tier that announces you to strangers on the same public IP, so
      // it gets an off switch. Applies live, since the console listens for the event.
      const nbChk = el('input', { type: 'checkbox' }) as HTMLInputElement
      nbChk.checked = (await getItem<boolean>('nearby-on')) ?? true
      nbChk.addEventListener('change', () => {
        void setItem('nearby-on', nbChk.checked)
        window.dispatchEvent(new CustomEvent('wt:nearby', { detail: nbChk.checked }))
      })
      // Presence is off by default. Unlike nearby, which is one network, this announces
      // you to everyone running the app, so it is opt-in. It carries no messages, files
      // or media.
      const prChk = el('input', { type: 'checkbox', class: 'presence-chk' }) as HTMLInputElement
      prChk.checked = (await getItem<boolean>('presence-on')) ?? false
      prChk.addEventListener('change', () => {
        void setItem('presence-on', prChk.checked)
        window.dispatchEvent(new CustomEvent('wt:presence', { detail: prChk.checked }))
      })
      // Covering applies to video that arrives after the change; turning it off also shows
      // whatever is covered right now. A cover's Show can turn it off too.
      const cvChk = el('input', { type: 'checkbox', class: 'cover-chk' }) as HTMLInputElement
      cvChk.checked = (await getItem<boolean>('cover-video')) ?? true
      cvChk.addEventListener('change', () => {
        void setItem('cover-video', cvChk.checked)
        window.dispatchEvent(new CustomEvent('wt:cover-video', { detail: cvChk.checked }))
      })
      const cpChk = el('input', { type: 'checkbox', class: 'cover-pictures-chk' }) as HTMLInputElement
      cpChk.checked = (await getItem<boolean>('cover-pictures')) ?? true
      cpChk.addEventListener('change', () => {
        void setItem('cover-pictures', cpChk.checked)
        window.dispatchEvent(new CustomEvent('wt:cover-pictures', { detail: cpChk.checked }))
      })
      const lpChk = el('input', { type: 'checkbox', class: 'link-previews-chk' }) as HTMLInputElement
      lpChk.checked = (await getItem<boolean>('link-previews')) ?? true
      lpChk.addEventListener('change', () => {
        void setItem('link-previews', lpChk.checked)
        window.dispatchEvent(new CustomEvent('wt:link-previews', { detail: lpChk.checked }))
      })
      const woChk = el('input', { type: 'checkbox', class: 'watch-opens-chk' }) as HTMLInputElement
      woChk.checked = (await getItem<boolean>('watch-opens')) ?? true
      woChk.addEventListener('change', () => {
        void setItem('watch-opens', woChk.checked)
        window.dispatchEvent(new CustomEvent('wt:watch-opens', { detail: woChk.checked }))
      })
      const ceChk = el('input', { type: 'checkbox', class: 'chat-emotes-chk' }) as HTMLInputElement
      ceChk.checked = (await getItem<boolean>('chat-emotes')) ?? true
      ceChk.addEventListener('change', () => {
        void setItem('chat-emotes', ceChk.checked)
        window.dispatchEvent(new CustomEvent('wt:chat-emotes', { detail: ceChk.checked }))
      })
      // TURN relay. The parsed, normalized list is what gets stored; the raw paste is never
      // kept, and nothing here is sent to peers. The console applies a change live
      // (wt:turn), so rooms already joined use it for the connections they build next.
      const turnStatus = el('p', { class: 'small turn-status' })
      const turnMsg = el('p', { class: 'small turn-msg hidden', role: 'status' })
      const turnIn = el('textarea', {
        class: 'full turn-input',
        rows: '4',
        autocomplete: 'off',
        spellcheck: 'false',
        'aria-label': t('TURN servers'),
        placeholder: t('Paste the iceServers list from Metered, Cloudflare or your own coturn: JSON, or the JavaScript snippet as given'),
      }) as HTMLTextAreaElement
      const turnRemove = button(t('Remove'), () => void removeRelay(), 'danger', t('Remove the relay set on this device'))
      const turnCheck = button(t('Check relay'), () => void runCheck(), '', t('Ask the relay for an allocation from this network'))
      let turnOwn: RTCIceServer[] | null = null
      let checkSeq = 0 // a check that finishes after Save or Remove reports nothing
      const say = (text: string, error = false) => {
        turnMsg.textContent = text
        turnMsg.classList.toggle('hidden', !text)
        turnMsg.classList.toggle('settings-error', error)
      }
      const activeRelay = () => turnOwn ?? (deploymentRelay().length ? deploymentRelay() : null)
      // Relay only: every connection goes through the relay, so no peer learns this
      // device's addresses. It needs a relay to connect at all; without one it stays
      // switchable only towards off, and the console says why nothing connects.
      const roChk = el('input', { type: 'checkbox', class: 'relay-only-chk' }) as HTMLInputElement
      roChk.checked = (await getItem<boolean>('relay-only')) ?? false
      // Connections prepared before the change already carry this device's addresses, so
      // it applies from a reload rather than to the rooms open now. The button shows for as
      // long as the stored value and the one in force differ, a reopened Settings included.
      const roApply = button(t('Reload to apply'), () => location.reload(), 'small hidden', t('Relay only applies from the next load'))
      const roRunning = relayOnlyAtLoad() ?? roChk.checked
      const syncApply = () => roApply.classList.toggle('hidden', roChk.checked === roRunning)
      syncApply()
      roChk.addEventListener('change', () => {
        void setItem('relay-only', roChk.checked)
        roChk.disabled = !roChk.checked && !activeRelay()
        syncApply()
      })
      const showRelay = async () => {
        const stored = await getItem<unknown>('turn-servers')
        const v = stored === undefined ? null : validateIceServers(stored)
        turnOwn = v && 'servers' in v ? v.servers : null
        const dep = deploymentRelay()
        turnStatus.textContent = turnOwn
          ? t('Relay: {relay}, set on this device.', { relay: describeRelay(turnOwn) })
          : dep.length
            ? t('Relay: {relay}, from this deployment.', { relay: describeRelay(dep) })
            : t('No relay server. Devices behind symmetric or carrier-grade NAT cannot be reached.')
        turnRemove.classList.toggle('hidden', !turnOwn)
        turnCheck.toggleAttribute('disabled', !activeRelay())
        roChk.disabled = !roChk.checked && !activeRelay()
      }
      const CHECK_SAYS: Record<RelayCheck, () => string> = {
        ok: () => t('The relay answered. A device that cannot be reached directly connects through it.'),
        auth: () => t('The relay refused the username or password.'),
        error: () => t('The relay answered but declined to relay. Check the account and its plan.'),
        unreachable: () => t('The relay did not answer from this network.'),
      }
      const runCheck = async () => {
        const servers = activeRelay()
        if (!servers) return
        const seq = ++checkSeq
        turnCheck.setAttribute('disabled', '')
        say(t('Checking the relay...'))
        const r = await checkRelay(servers)
        if (seq !== checkSeq) return
        turnCheck.removeAttribute('disabled')
        say(CHECK_SAYS[r](), r !== 'ok')
      }
      const saveRelay = async () => {
        const r = parseIceServers(turnIn.value)
        if ('error' in r) {
          say(r.error, true)
          return
        }
        checkSeq++
        await setItem('turn-servers', r.servers)
        window.dispatchEvent(new CustomEvent('wt:turn', { detail: r.servers }))
        turnIn.value = ''
        await showRelay()
        await runCheck()
      }
      const removeRelay = async () => {
        checkSeq++
        await removeItem('turn-servers')
        window.dispatchEvent(new CustomEvent('wt:turn', { detail: null }))
        say('')
        await showRelay()
      }
      await showRelay()
      // Ask when closing tab. The guard belongs to the window and has to survive a
      // reload, so it lives here and is re-armed at boot rather than in a tool card that
      // would take it down when closed.
      const acChk = el('input', { type: 'checkbox' }) as HTMLInputElement
      acChk.checked = await getCloseGuard()
      acChk.addEventListener('change', () => void setCloseGuard(acChk.checked))
      const rpSel = el('select', { class: 'reports-sel' }, [
        el('option', { value: 'on', text: t('Reports, and that urletc was opened') }),
        el('option', { value: 'views', text: t('Only that urletc was opened') }),
        el('option', { value: 'off', text: t('Nothing') }),
      ]) as HTMLSelectElement
      rpSel.value = sends()
      // Sites let through in the question before a link opens; nothing shows while there is none.
      const lkBox = el('div', { class: 'stack' })
      const listSites = (sites: string[]) =>
        lkBox.replaceChildren(
          ...(sites.length
            ? [el('div', { class: 'group-label', text: t('Links') }), el('div', { class: 'muted small', text: t('Links to these sites open without asking.') })]
            : []),
          ...sites.map((site) =>
            el('div', { class: 'row small link-let' }, [
              el('span', { dir: 'ltr', text: site }),
              button(icon(X), () => void letThrough(site, false).then(readSites).then(listSites), 'icon sm', t('Ask again before opening links to {site}', { site })),
            ]),
          ),
        )
      listSites(await readSites())
      const ltChk = el('input', { type: 'checkbox', class: 'letters-chk' }) as HTMLInputElement
      ltChk.checked = await usesLetters()
      ltChk.addEventListener('change', () => void useLetters(ltChk.checked))
      const blBox = el('div', { class: 'stack' })
      const listBlocked = (people: Blocked[]) =>
        blBox.replaceChildren(
          ...(people.length
            ? [el('div', { class: 'group-label', text: t('Blocked people') }), el('div', { class: 'muted small', text: t('No private message or call of theirs gets here.') })]
            : []),
          ...people.map((who) =>
            el('div', { class: 'row small link-let' }, [
              el('span', { text: `${who.name} (${who.key.slice(0, 6)})` }),
              button(t('Unblock'), () => void block(who, false).then(blockedPeople).then(listBlocked), 'ghost small'),
            ]),
          ),
        )
      listBlocked(await blockedPeople())

      const rpNote = el('p', { class: 'muted small', text: t('No reports so far, because this browser asks sites not to track.') })
      const rpJson = el('pre', { class: 'small report-json' })
      const rpLast = el('details', { class: 'small report-last' }, [el('summary', { text: t('Last report sent') }), rpJson])
      const syncReports = () => {
        rpNote.classList.toggle('hidden', rpSel.value !== 'views' || !askedNotTo())
        const last = lastReport()
        rpJson.textContent = last ? JSON.stringify(last, null, 1) : t('No report sent yet.')
      }
      rpSel.addEventListener('change', () => {
        setSends(rpSel.value as Sends)
        syncReports()
      })
      rpLast.addEventListener('toggle', syncReports)
      syncReports()
      container.append(
        el('div', { class: 'group-label', text: t('Console proactivity') }),
        el('label', { class: 'row small' }, [el('span', { text: t('Text in images you paste or attach (OCR):') }), ocrSel]),
        el('label', { class: 'row small' }, [el('span', { text: t('Image text in another language:') }), trSel]),
        el('label', { class: 'row small' }, [ccChk, el('span', { text: t('Live-caption my microphone with on-device Whisper whenever I share it') })]),
        el('div', { class: 'group-label', text: t('Presence') }),
        el('label', { class: 'row small' }, [
          nbChk,
          el('span', {
            text: relayOnlyAtLoad()
              ? t('Nearby discovery: devices on this network find each other automatically. Turn it off to stay invisible outside your rooms. Off while relay only is on.')
              : t('Nearby discovery: devices on this network find each other automatically. Turn it off to stay invisible outside your rooms.'),
          }),
        ]),
        el('label', { class: 'row small' }, [
          prChk,
          el('span', {
            text: t('Public list. Be seen by anyone else who joined it, and see them. Presence only: no messages, files or media travel over it.'),
          }),
        ]),
        el('div', { class: 'group-label', text: t('Microphone') }),
        micSettings(),
        el('div', { class: 'group-label', text: t('What others share') }),
        el('label', { class: 'row small' }, [
          cvChk,
          el('span', {
            text: t(
              'Hide video from people outside my own devices until I press Show, so a stranger who joins from a room link seen on a stream stays off my stage. Add ?private to a room link to skip this in that room.',
            ),
          }),
        ]),
        el('label', { class: 'row small' }, [
          woChk,
          el('span', { text: t('Open what others start in Watch together by itself. Each browser loads it from YouTube, Twitch or Kick.') }),
        ]),
        el('label', { class: 'row small' }, [
          ceChk,
          el('span', {
            text: t(
              'Show emotes of Twitch, 7TV, BetterTTV and FrankerFaceZ in messages and in the chat of a Twitch channel. The pictures come from those sites, which then see which channel it is. Type : and two letters to find one.',
            ),
          }),
        ]),
        el('label', { class: 'row small' }, [cpChk, el('span', { text: t('Hide the first picture of anyone new until I press Show.') })]),
        el('label', { class: 'row small' }, [
          lpChk,
          el('span', {
            text: t('Show what links to YouTube, X, Spotify and Twitch lead to, and pictures from GIPHY, Tenor, Imgur and Discord. This browser loads them from there.'),
          }),
        ]),
        lkBox,
        el('div', { class: 'group-label', text: t('Private messages') }),
        el('label', { class: 'row small' }, [
          ltChk,
          el('span', {
            text: t(
              'Leave messages for people who are away, and let those I wrote to leave some for me. They wait encrypted on public relays for up to 30 days. Off, a message waits on the device that wrote it until both are in a room together.',
            ),
          }),
        ]),
        blBox,
        el('div', { class: 'group-label', text: t('Relay server (TURN)') }),
        turnStatus,
        turnIn,
        el('div', { class: 'row' }, [button(t('Save'), () => void saveRelay(), 'primary', t('Check and save this relay on this device')), turnCheck, turnRemove]),
        turnMsg,
        el('label', { class: 'row small' }, [
          roChk,
          el('span', {
            text: t(
              'Relay only: connect through the relay every time, never directly, so no peer sees this device’s IP addresses. It also keeps nearby off, since the nearby room is named after this network’s public IP. Takes effect on the next load. Needs a relay above, and every byte then counts toward its allowance.',
            ),
          }),
        ]),
        roApply,
        el('p', {
          class: 'muted small',
          text: t(
            "Used only when a direct connection fails. The relay carries traffic that is already encrypted, and sees both devices' addresses. Kept on this device and never sent to peers. A free plan's monthly allowance runs out quickly under video: Metered counts every relayed byte in and out, so its free 500 MB is roughly 15 to 30 minutes of screen sharing.",
          ),
        }),
        el('div', { class: 'group-label', text: t('Usage and quality reports') }),
        el('label', { class: 'row small' }, [el('span', { text: t('This browser sends:') }), rpSel]),
        el('p', {
          class: 'muted small',
          text: t(
            'A report helps fix urletc: its version, the browser, the features used, the kinds of error, and how connections and shared pictures perform. That urletc was opened is a count, with the kind of link and whether it is the first time that day, and nothing else about you or this browser. Never messages, names, files, links or room codes. Only the people who maintain urletc can open them.',
          ),
        }),
        rpNote,
        rpLast,
        el('div', { class: 'group-label', text: t('This tab') }),
        el('label', { class: 'row small' }, [
          acChk,
          el('span', {
            text: t(
              'Ask when closing tab, sharing asks anyway while it runs. The browser shows its own generic confirmation, only after you have interacted with the page, and the wording cannot be changed.',
            ),
          }),
        ]),
      )

      // Last on the card because it is the only control here that nothing survives: it
      // destroys the vault key and the device identity, so every other setting above it
      // is gone with it.
      const wipeBtn = button(
        t('Delete everything on this device'),
        () => {
          if (
            !confirm(t('Delete everything stored on this device? Stored messages, this device identity and its pairing, and saved preferences are erased. This cannot be undone.'))
          )
            return
          wipeBtn.setAttribute('disabled', '')
          void wipeAll()
            .then(() => {
              releaseCloseGuard()
              location.reload() // the identity and wrapping key are gone; there is nothing left to run on
            })
            .catch((e: unknown) => {
              wipeBtn.removeAttribute('disabled')
              toast(t('Failed: {why}', { why: (e as Error).message }))
            })
        },
        'danger',
        t('Erase stored messages, this device identity and pairing, and saved preferences'),
      )
      container.append(
        el('div', { class: 'group-label', text: t('This device') }),
        el('p', {
          class: 'muted',
          text: t(
            'Erases stored messages, cached blocklists, this device identity and its pairing, and every saved preference. Paired devices stop recognising this one until you pair again. The app reloads as if it had never been opened here.',
          ),
        }),
        el('div', { class: 'row' }, [wipeBtn]),
      )
      // Where the code lives and how to support it: one line at the end of a card people open on
      // purpose.
      container.append(
        el('p', { class: 'muted small settings-about' }, [
          `${t('urletc is open source.')} `,
          el('a', { href: SOURCE, target: '_blank', rel: 'noopener noreferrer', text: t('Source code') }),
          ' · ',
          el('a', { href: SPONSOR, target: '_blank', rel: 'noopener noreferrer', text: t('Sponsor') }),
          ' · ',
          coffeeLink(),
        ]),
      )
    }
    await render()
    // Controls another surface also changes follow its event while both are open: auto-OCR
    // (the Clipboard card's checkbox), the public list (Connect, an invitation's ?p=1) and
    // covering (Show on a covered tile). Each is looked up rather than captured, because
    // render() replaces it.
    const follow = <T extends Element>(event: string, sel: string, set: (node: T, v: unknown) => void) => {
      const f = (e: Event) => {
        const node = container.querySelector<T>(sel)
        if (node) set(node, (e as CustomEvent).detail)
      }
      window.addEventListener(event, f)
      return () => window.removeEventListener(event, f)
    }
    const unfollow = [
      follow<HTMLSelectElement>(OCR_MODE_EVENT, 'select.ocr-select', (n, v) => (n.value = v as OcrMode)),
      follow<HTMLInputElement>('wt:presence', 'input.presence-chk', (n, v) => (n.checked = !!v)),
      follow<HTMLInputElement>('wt:cover-video', 'input.cover-chk', (n, v) => (n.checked = !!v)),
    ]
    cleanups.set(container, () => unfollow.forEach((f) => f()))
  },

  deactivate(container: HTMLElement) {
    cleanups.get(container)?.()
    cleanups.delete(container)
  },
}

export default tool
