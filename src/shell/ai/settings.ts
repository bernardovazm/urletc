// The AI chat's settings, in one window: where it answers, whether commands run on their own,
// and what it reads. Nothing here is needed to start: the defaults answer (chat.ts).

import { X } from 'lucide'
import { version as EXTENSION_VERSION } from '../../../extension/manifest.json'
import { t, tp } from '../../core/i18n'
import { getItem, removeItem, setItem } from '../../core/store'
import type { ShellAgent } from '../../term/shells'
import { icon } from '../icons'
import { button, copyText, el, openModal, toast } from '../ui'
import { extensionSettings, older, type Extension, type Way } from './bridge'
import { ADVANCED, EXTENSION_URL, EXTENSION_ZIP, listModels, onDevice, openRouterSignIn, preset, PRESETS, SITES, type ProviderId } from './providers'
import { MAX_TASKS } from './helpers-core'
import type { Asks } from './risks'
import { SOURCE_IDS, SOURCE_LABEL, SOURCE_TITLE, type SourceId } from './sources'

/** How a question gets to the model: over the computer in the room, the extension of this
 *  browser, an API, or the person's own hands. */
export type Route = { by: 'computer'; computer: ShellAgent; drive: string } | { by: 'extension'; drive: string } | { by: 'api' } | { by: 'hand' }

export interface AiState {
  provider: ProviderId
  model: string
  key: string
  /** The chat site asked when the provider is 'paste'. */
  site: string
  /** Whether a chat site is asked with the person's account there, through the extension. */
  own: boolean
  /** How the extension asks each site otherwise. */
  ways: Record<string, Way>
  extension: Extension | null
  /** A command's output goes back on its own. */
  autoSend: boolean
  /** Everyone connected gets the questions and the answers too. */
  share: boolean
  /** A picture goes as the text read in it, and stays here itself. */
  textOnly: boolean
  /** The question goes with no instructions, and what is read of the page as plain text under it. */
  plain: boolean
  /** The AI hands parts of a big request to helpers. */
  helpers: boolean
  /** Who helps: a chat site by its name, a provider by its id, or '' for the AI that answers. */
  helper: string
  /** When the person is asked before a proposed command runs. */
  asks: Asks
  on: Record<SourceId, boolean>
}

export interface SettingsHost {
  state: AiState
  route(): Route
  /** The computer commands run on, or null. */
  runsOn(): ShellAgent | null
  /** What to say of commands while the room has no computer to run them on, empty when it has. */
  noComputer(): (Node | string)[]
  counts(): Partial<Record<SourceId, number>>
  choose(id: ProviderId): Promise<void>
  pickSite(name: string): Promise<void>
  setShare(on: boolean): void
  setPlain(on: boolean): void
  setHelpers(set: Partial<Pick<AiState, 'helpers' | 'helper'>>): void
  /** Whether it reads one of the sources. */
  setOn(id: SourceId, on: boolean): void
  /** Something changed that the bar or a command's buttons show. */
  changed(): void
  peek(): void
  /** Opens the room's memory; `closed` when that closes. */
  memory(closed: () => void): void
}

/** Where a question goes, in one sentence. */
export function whereText(state: AiState, route: Route): string {
  const p = preset(state.provider)
  const { site } = state
  if (route.by === 'computer') return t('Asked in {site} on {name}, in a browser window of its own there that is signed in nowhere.', { site, name: route.computer.name })
  if (route.by === 'api') return p.local || p.kind === 'chrome' ? t('Answered on this computer.') : t('Goes to {name} with your key, under its terms.', { name: p.name })
  if (route.by === 'hand') return t('Goes to {site} only when you open it there.', { site })
  const way = state.own ? 'own' : (state.ways[route.drive] ?? 'own')
  if (way === 'private') return t('Asked in {site}, in a private window without your account.', { site })
  if (way === 'unsaved') return t('Asked in {site}, in a temporary chat that stays out of your history there.', { site })
  return t('Asked in {site}, with your account there if you are signed in.', { site })
}

export const ASKS: Array<[Asks, () => string]> = [
  ['each', () => t('Confirm all')],
  ['risky', () => t('Confirm deletions')],
  ['never', () => t('Autopilot')],
]
/** A stored level, or the one it starts with. */
export const asksOf = (v: unknown): Asks => ASKS.find(([id]) => id === v)?.[0] ?? 'each'
/** What a level does on `name`, the computer commands run on. */
export const asksNote = (asks: Asks, name: string): string =>
  asks === 'each'
    ? t('Each command runs when you press Run.')
    : asks === 'risky'
      ? t(
          'Commands run by themselves on {name}. One that deletes waits for you, and so does one that sends files away, runs downloaded code, restarts it, or touches keys, logins or protections.',
          { name },
        )
      : t('Every command runs on {name} at once, deletions included.', { name })

/** The same in a few words, for a notice. */
export const asksShort = (asks: Asks): string =>
  asks === 'each'
    ? t('Each command runs when you press Run.')
    : asks === 'risky'
      ? t('Commands run by themselves. One that deletes waits for you.')
      : t('Every command runs at once, deletions included.')

/** What makes the answers come by themselves: urletc on a computer in the room. */
const appHint = (): HTMLElement =>
  el('p', { class: 'muted small' }, [
    t('With urletc running on a computer in this room, the answers come here by themselves, on your phone too.'),
    ' ',
    el('a', { href: '#/t/download', text: t('Download App') }),
  ])

const check = (on: boolean, text: string, set: (on: boolean) => void, cls = ''): HTMLElement => {
  const box = el('input', { type: 'checkbox', class: cls }) as HTMLInputElement
  box.checked = on
  box.addEventListener('change', () => set(box.checked))
  return el('label', { class: 'row tight' }, [box, el('span', { text })])
}

/** Opens the settings; `at` is a selector for what gets the focus. */
export async function openSettings(h: SettingsHost, at = '.ai-site[aria-pressed=true], .ai-site'): Promise<void> {
  const { state } = h
  const [chromeState, ...stored] = await Promise.all([
    onDevice(),
    ...PRESETS.filter((p) => p.needsKey).map(async (p) => [p.id, (await getItem<string>(`ai-key:${p.id}`)) ?? ''] as const),
  ])
  const keys: Partial<Record<ProviderId, string>> = Object.fromEntries(stored)
  const m = openModal(t('AI chat settings'), { cls: 'modal stack ai-settings' })
  m.box.tabIndex = -1

  // ---------- where it answers ----------
  const where = el('p', { class: 'muted small ai-where' })
  const sites = el('div', { class: 'ai-sites' })
  const extension = el('div', { class: 'stack ai-extension' })
  const renderSites = () => {
    sites.replaceChildren(
      ...SITES.map((s) => {
        const b = button(s.name, () => void h.pickSite(s.name).then(render), 'ai-site')
        b.setAttribute('aria-pressed', String(state.provider === 'paste' && s.name === state.site))
        b.dataset.site = s.name
        return b
      }),
    )
    const route = h.route()
    where.textContent = whereText(state, route)
    // Neither the app nor the extension asks the other sites.
    const drive = SITES.find((s) => s.name === state.site)?.drive
    extension.replaceChildren(...(state.extension ? extensionParts(state.extension) : route.by === 'hand' && drive ? [appHint(), ...addSteps()] : []))
  }
  const extensionParts = (x: Extension): HTMLElement[] => [
    ...(x.dropped && older(x.version, EXTENSION_VERSION)
      ? [
          el('p', { class: 'small' }, [
            t('There is a newer extension. Drop it on {address} as you did with this one:', { address: EXTENSIONS_PAGE }),
            ' ',
            zipLink(t('Download the extension')),
          ]),
        ]
      : []),
    check(
      state.own,
      t('Use my account there, through the browser extension'),
      (v) => {
        state.own = v
        void setItem('ai-own', v)
        h.changed()
        render()
      },
      'ai-own',
    ),
    ...(Object.values(state.ways).includes('private')
      ? []
      : [
          el('div', { class: 'row tight' }, [
            button(t('Allow private windows'), extensionSettings, 'ghost small', t("Opens the extension's page in the browser, where the switch is")),
          ]),
        ]),
  ]
  // Browsers built on Chromium take the extension as a zip dropped on their extensions page,
  // and all of them open it at this address. Phones and other browsers do not.
  const ua = (navigator as Navigator & { userAgentData?: { mobile: boolean; brands: { brand: string }[] } }).userAgentData
  const canAdd = !!ua && !ua.mobile && ua.brands.some((b) => b.brand === 'Chromium')
  const EXTENSIONS_PAGE = 'chrome://extensions'
  const zipLink = (text: string) => el('a', { href: EXTENSION_ZIP, download: EXTENSION_ZIP.slice(1), text })
  const addSteps = (): HTMLElement[] =>
    !canAdd
      ? []
      : [
          el('details', { class: 'ai-advanced ai-add' }, [
            el('summary', { text: t('Without the app: a browser extension') }),
            EXTENSION_URL
              ? el('a', { class: 'small', href: EXTENSION_URL, target: '_blank', rel: 'noopener noreferrer', text: t('Get the extension') })
              : el('ol', { class: 'ai-steps small' }, [
                  el('li', {}, [zipLink(t('Download the extension'))]),
                  el('li', {}, [
                    t('Open this address in a new tab and turn on Developer mode there:'),
                    el('div', { class: 'row tight' }, [el('code', { text: EXTENSIONS_PAGE }), button(t('Copy'), () => void copyText(EXTENSIONS_PAGE), 'ghost small')]),
                  ]),
                  el('li', { text: t('Drag the downloaded file onto that page. This chat finds it by itself.') }),
                ]),
          ]),
        ]

  // ---------- API key or local model ----------
  let choice: ProviderId = state.provider !== 'paste' ? state.provider : ADVANCED[0].id
  const list = el('div', { class: 'ai-presets', role: 'radiogroup', 'aria-label': t('API key or local model') })
  const detail = el('div', { class: 'stack ai-preset-detail' })
  const renderList = () =>
    list.replaceChildren(
      ...ADVANCED.filter((p) => p.id !== 'chrome' || chromeState !== 'unavailable').map((p) => {
        const radio = el('input', { type: 'radio', name: 'ai-provider', value: p.id }) as HTMLInputElement
        radio.checked = p.id === choice
        radio.addEventListener('change', () => {
          choice = p.id
          renderDetail()
        })
        return el('label', { class: 'ai-preset' }, [
          radio,
          el('span', { class: 'stack tight' }, [el('strong', { text: p.name }), ...(keys[p.id] ? [el('span', { class: 'muted small', text: t('Key saved') })] : [])]),
        ])
      }),
    )
  const renderDetail = () => {
    const p = preset(choice)
    const parts: HTMLElement[] = [el('p', { class: 'small', text: p.note() })]
    let keyField: HTMLInputElement | null = null
    let modelField: HTMLInputElement | null = null
    if (p.needsKey) {
      keyField = el('input', {
        type: 'password',
        class: 'full',
        autocomplete: 'off',
        spellcheck: 'false',
        placeholder: keys[p.id] ? t('Saved. Type a new one to replace it.') : t('Paste the key'),
        'aria-label': t('API key'),
      }) as HTMLInputElement
      parts.push(
        el('label', { class: 'stack tight' }, [el('span', { class: 'small', text: t('API key') }), keyField]),
        el('div', { class: 'row tight' }, [
          ...(p.keyUrl ? [el('a', { href: p.keyUrl, target: '_blank', rel: 'noopener noreferrer', class: 'small', text: t('Get a key') })] : []),
          ...(p.id === 'openrouter'
            ? [button(t('Sign in with OpenRouter'), () => void openRouterSignIn(), 'ghost small', t('Makes a key for this browser, with no copying'))]
            : []),
          ...(keys[p.id]
            ? [
                button(
                  t('Forget the key'),
                  () => {
                    void removeItem(`ai-key:${p.id}`).then(() => {
                      keys[p.id] = ''
                      if (p.id === state.provider) state.key = ''
                      toast(t('Key forgotten'))
                      renderList()
                      renderDetail()
                    })
                  },
                  'ghost small',
                ),
              ]
            : []),
        ]),
      )
    }
    if (p.kind === 'openai' || p.kind === 'anthropic') {
      const listId = `ai-models-${p.id}`
      const options = el(
        'datalist',
        { id: listId },
        p.models.map((x) => el('option', { value: x })),
      )
      modelField = el('input', {
        class: 'full',
        list: listId,
        spellcheck: 'false',
        autocapitalize: 'none',
        placeholder: p.model || t('The first it lists'),
        'aria-label': t('Model'),
      }) as HTMLInputElement
      void getItem<string>(`ai-model:${p.id}`).then((x) => {
        if (modelField) modelField.value = x ?? p.model
      })
      const load = button(
        t('List models'),
        () => {
          const k = keyField?.value.trim() || keys[p.id] || ''
          if (p.needsKey && !k) return void toast(t('Paste the key first'))
          load.setAttribute('disabled', '')
          void listModels(p, k)
            .then((ids) => {
              options.replaceChildren(...ids.map((x) => el('option', { value: x })))
              toast(tp(ids.length, '{n} model listed', '{n} models listed'))
              modelField?.focus()
            })
            .catch((e: Error) => toast(e.message))
            .finally(() => load.removeAttribute('disabled'))
        },
        'ghost small',
      )
      parts.push(el('label', { class: 'stack tight' }, [el('span', { class: 'small', text: t('Model') }), el('div', { class: 'ai-model-row' }, [modelField, load]), options]))
    }
    const use = button(
      t('Use it'),
      () => {
        void (async () => {
          const typed = keyField?.value.trim() ?? ''
          if (p.needsKey && !typed && !keys[p.id]) {
            toast(t('Paste the key first'))
            keyField?.focus()
            return
          }
          if (typed) await setItem(`ai-key:${p.id}`, typed)
          if (modelField) await setItem(`ai-model:${p.id}`, modelField.value.trim())
          await setItem('ai-provider', p.id)
          await h.choose(p.id)
          m.close()
        })()
      },
      'primary small ai-use',
    )
    parts.push(
      el('div', { class: 'row tight' }, [use]),
      el('p', { class: 'muted small', text: t("Keys stay in this browser's encrypted storage and go only to their own provider.") }),
    )
    detail.replaceChildren(...parts)
  }
  renderList()
  renderDetail()
  const advanced = el('details', { class: 'ai-advanced ai-keys' }, [
    el('summary', { text: t('An API key or a model on this computer') }),
    el('div', { class: 'stack' }, [list, detail]),
  ]) as HTMLDetailsElement
  advanced.open = state.provider !== 'paste'

  // ---------- helpers ----------
  const helperPick = el('select', { class: 'ai-helper-pick', 'aria-label': t('Who helps') }) as HTMLSelectElement
  helperPick.addEventListener('change', () => h.setHelpers({ helper: helperPick.value }))
  const helperRow = el('label', { class: 'row tight' }, [el('span', { class: 'small', text: t('Who helps') }), helperPick])
  const renderHelpers = () => {
    helperPick.replaceChildren(
      el('option', { value: '', text: t('The AI that answers') }),
      ...SITES.filter((s) => s.drive).map((s) => el('option', { value: s.name, text: s.name })),
      ...ADVANCED.filter((p) => (p.needsKey ? !!keys[p.id] : p.local || chromeState === 'available')).map((p) => el('option', { value: p.id, text: p.name })),
    )
    helperPick.value = state.helper
    if (helperPick.selectedIndex < 0) helperPick.value = ''
    helperRow.classList.toggle('hidden', !state.helpers)
  }

  // ---------- commands ----------
  const runsOn = h.runsOn()?.name ?? t('the computer you pick')
  const missing = h.noComputer()
  const told = el('p', { class: 'small ai-untold', text: t('Without instructions, each command waits for Run.') })
  const renderAsks = () => {
    told.classList.toggle('hidden', !state.plain)
    for (const radio of asks.querySelectorAll('input')) {
      radio.disabled = state.plain
      radio.checked = radio.value === (state.plain ? 'each' : state.asks)
    }
  }
  const asks = el(
    'div',
    { class: 'ai-levels', role: 'radiogroup', 'aria-label': t('Commands') },
    ASKS.map(([id, name]) => {
      const radio = el('input', { type: 'radio', name: 'ai-asks', value: id }) as HTMLInputElement
      radio.addEventListener('change', () => {
        state.asks = id
        void setItem('ai-asks', id)
        h.changed()
      })
      return el('label', { class: 'ai-preset' }, [
        radio,
        el('span', { class: 'stack tight' }, [el('strong', { text: name() }), el('span', { class: 'muted small', text: asksNote(id, runsOn) })]),
      ])
    }),
  )

  // ---------- what it reads ----------
  const chips = el('div', { class: 'ai-sources', role: 'group', 'aria-label': t('What it reads') })
  const renderSources = () => {
    const n = h.counts()
    chips.replaceChildren(
      ...SOURCE_IDS.map((id) => {
        const b = button(
          [SOURCE_LABEL[id](), ...(n[id] !== undefined ? [el('span', { class: 'ai-count', text: String(n[id]) })] : [])],
          () => {
            h.setOn(id, !state.on[id])
            renderSources()
          },
          `ai-chip${state.on[id] ? ' on' : ''}`,
          SOURCE_TITLE[id](),
        )
        b.setAttribute('aria-pressed', String(state.on[id]))
        b.dataset.source = id
        return b
      }),
    )
  }

  const render = () => {
    const had = (document.activeElement as HTMLElement | null)?.dataset.site
    renderSites()
    renderSources()
    if (had) sites.querySelector<HTMLElement>(`[data-site="${had}"]`)?.focus()
  }
  render()
  renderAsks()
  renderHelpers()
  m.box.append(
    el('div', { class: 'row modal-head' }, [el('h3', { text: t('AI chat settings') }), el('span', { class: 'spacer' }), button(icon(X), m.close, 'icon sm', t('Close'))]),
    el('h4', { text: t('Who answers') }),
    sites,
    where,
    extension,
    advanced,
    el('h4', { text: t('Helpers') }),
    check(
      state.helpers,
      t('Hand parts of a big request to helpers'),
      (on) => {
        h.setHelpers({ helpers: on })
        renderHelpers()
      },
      'ai-helpers-on',
    ),
    helperRow,
    el('p', {
      class: 'muted small',
      text: t(
        'The AI splits the request, up to {n} chats work on the parts, and it writes the answer from what they say. Each part is a question of its own for the limits of a site, or for what a key pays.',
        { n: MAX_TASKS },
      ),
    }),
    el('h4', { text: t('Commands') }),
    ...(missing.length ? [el('p', { class: 'muted small' }, missing)] : []),
    told,
    asks,
    el('p', {
      class: 'muted small',
      text: t('What waits is told by the text of a command, which can miss one. What the AI reads, here or on that computer, can influence what it runs.'),
    }),
    check(
      state.autoSend,
      t('Send the output back to the AI'),
      (v) => {
        state.autoSend = v
        void setItem('ai-autosend', v)
      },
      'ai-autosend',
    ),
    el('h4', { text: t('Who sees it') }),
    check(state.share, t('Send the questions and the answers to everyone connected'), h.setShare, 'ai-share-all'),
    el('p', { class: 'muted small', text: t('An answer can quote what this page holds and what a command printed.') }),
    el('h4', { text: t('What it reads') }),
    chips,
    check(
      state.plain,
      t('Send my message without instructions'),
      (v) => {
        h.setPlain(v)
        renderAsks()
      },
      'ai-plain',
    ),
    el('p', {
      class: 'muted small',
      text: t('The AI gets your message as you wrote it, and under it what is on above, as plain text. It is not told about urletc or that it can run commands.'),
    }),
    check(
      state.textOnly,
      t('Send the text read in a picture instead of the picture'),
      (v) => {
        state.textOnly = v
        void setItem('ai-text-only', v)
      },
      'ai-text-only',
    ),
    el('p', { class: 'muted small', text: t('Room codes, links that carry a key, passwords and keys are left out.') }),
    el('div', { class: 'row tight' }, [
      button(t('See what is sent'), h.peek, 'ghost small ai-peek-open'),
      button(t('Memory of this room'), () => h.memory(renderSources), 'ghost small ai-memory-open'),
    ]),
  )
  ;(m.box.querySelector<HTMLElement>(at) ?? m.box).focus()
}
