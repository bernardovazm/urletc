// Dictation (ARCHITECTURE 4.3): #/dictate opens alone, like #/shell, with no console, feed or
// rooms, so a tab left dictating for an hour stays light. One editable text, where what is
// said goes in at the caret, spoken punctuation becomes marks (commands.ts), and the text is
// kept in the encrypted store as it changes, as one of several notes.

import { Copy, Download, FilePlus, Mic, Square, Trash2 } from 'lucide'
import { currentLang, locale, t } from '../core/i18n'
import { getItem, removeItem, setItem } from '../core/store'
import { holdUpdateWhile } from '../core/update-hold'
import { icon } from '../shell/icons'
import { button, el, setLabel, toast, waitingText } from '../shell/ui'
import { applyCommands, commandsFor, fit } from './commands'
import { nativeEngine, nativeSupport, recognitionClass, whisperEngine, type DictateError, type Engine } from './engines'

interface Note {
  id: string
  text: string
  updated: number
}
interface NoteRef {
  id: string
  title: string
  updated: number
}

const INDEX_KEY = 'dictation-index'
const CURRENT_KEY = 'dictation-current'
const noteKey = (id: string) => `dictation:${id}`
const MAX_NOTES = 100
const STOP_MS = 3_000

// The languages Speech to text offers, by their tag and Whisper's name.
const LANGUAGES: Array<[string, string]> = [
  ['pt-BR', 'portuguese'],
  ['en-US', 'english'],
  ['es-ES', 'spanish'],
  ['fr-FR', 'french'],
  ['de-DE', 'german'],
  ['it-IT', 'italian'],
  ['nl-NL', 'dutch'],
  ['pl-PL', 'polish'],
  ['ru-RU', 'russian'],
  ['tr-TR', 'turkish'],
  ['ja-JP', 'japanese'],
  ['zh-CN', 'chinese'],
  ['ko-KR', 'korean'],
  ['hi-IN', 'hindi'],
  ['ar-SA', 'arabic'],
]
const nameOf = (bcp: string) => {
  try {
    const n = new Intl.DisplayNames([locale()], { type: 'language' }).of(bcp.split('-')[0]) ?? bcp
    return n.charAt(0).toLocaleUpperCase(locale()) + n.slice(1)
  } catch {
    return bcp
  }
}

export async function mountDictate(app: HTMLElement): Promise<void> {
  document.title = `${t('Dictation')} · urletc` // i18n-ignore product name
  const SR = recognitionClass()

  // ---------- notes ----------
  let index: NoteRef[] = ((await getItem<NoteRef[]>(INDEX_KEY)) ?? []).filter((n) => n && typeof n.id === 'string')
  const blank = (): Note => ({ id: crypto.randomUUID(), text: '', updated: Date.now() })
  let note = blank()
  const deleted = new Set<string>()
  // The note the dictation going on is for.
  let target: { id: string } | null = null
  const currentId = await getItem<string>(CURRENT_KEY)
  const stored = currentId ? await getItem<Note>(noteKey(currentId)) : undefined
  if (stored && typeof stored.text === 'string') note = stored

  const titleOf = (text: string) => text.trim().split('\n')[0].slice(0, 60) || t('Empty note')
  // One write at a time, so a note is never written from an older copy of itself.
  let writes: Promise<unknown> = Promise.resolve()
  const queued = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = writes.then(fn)
    writes = run.catch(() => {})
    return run
  }
  const put = async (n: Note) => {
    await setItem(noteKey(n.id), n)
    index = [{ id: n.id, title: titleOf(n.text), updated: n.updated }, ...index.filter((x) => x.id !== n.id)].slice(0, MAX_NOTES)
    await setItem(INDEX_KEY, index)
    tabs.postMessage(n.id)
  }
  let saveTimer = 0
  // Only a text that changed is written: a tab left open on an old copy of the note would
  // otherwise put that copy back when it closes.
  const saveNow = async () => {
    clearTimeout(saveTimer)
    if (editor.value === note.text) return
    const before = note
    note = { ...note, text: editor.value, updated: Date.now() }
    const mine = note
    try {
      await queued(async () => {
        await put(mine)
        await setItem(CURRENT_KEY, mine.id)
      })
    } catch (e) {
      if (note === mine) note = before // not saved, so the next save still sees it as changed
      throw e
    }
    renderNotes()
  }
  const save = () => {
    clearTimeout(saveTimer)
    saveTimer = window.setTimeout(() => void saveNow().catch(() => {}), 500)
  }
  // Another tab saved a note. The one open here is taken from it, unless this tab has words of
  // its own not saved yet, which then become a note apart.
  const tabs = new BroadcastChannel('urletc-dictation')
  tabs.onmessage = (e: MessageEvent<string>) =>
    void queued(async () => {
      index = ((await getItem<NoteRef[]>(INDEX_KEY)) ?? []).filter((n) => n && typeof n.id === 'string')
      if (e.data === note.id) {
        const theirs = await getItem<Note>(noteKey(note.id))
        if (editor.value !== note.text) {
          note = blank()
          if (target) target.id = note.id
          save()
        } else {
          note = theirs ?? blank() // or deleted there
          editor.value = note.text
          editor.setSelectionRange(editor.value.length, editor.value.length)
        }
      }
      renderNotes()
    }).catch(() => {})

  // ---------- page ----------
  const editor = el('textarea', {
    class: 'dict-text',
    spellcheck: 'true',
    'aria-label': t('Dictated text'),
    placeholder: t('Press Dictate and speak, or type here. Words go in where the cursor is.'),
  }) as HTMLTextAreaElement
  editor.value = note.text
  editor.lang = currentLang()
  const interim = el('p', { class: 'dict-interim', 'aria-hidden': 'true' })
  const statusText = el('span', { class: 'dict-status-text', role: 'status' })
  const fixes = el('span', { class: 'row tight dict-fixes' })

  const langSel = el(
    'select',
    { class: 'dict-lang', 'aria-label': t('Language') },
    LANGUAGES.map(([bcp]) => el('option', { value: bcp, text: nameOf(bcp) })),
  ) as HTMLSelectElement
  const appLang = ({ pt: 'pt-BR', es: 'es-ES', en: 'en-US' } as Record<string, string>)[currentLang()] ?? 'en-US'
  langSel.value = (await getItem<string>('dictate-lang')) ?? appLang
  if (!langSel.value) langSel.value = appLang
  const engineSel = el('select', { class: 'dict-engine', 'aria-label': t('Recognition') }) as HTMLSelectElement
  const commandsBox = el('input', { type: 'checkbox' }) as HTMLInputElement
  commandsBox.checked = (await getItem<boolean>('dictate-commands')) ?? true

  const noteSel = el('select', { class: 'dict-notes', 'aria-label': t('Notes') }) as HTMLSelectElement
  const renderNotes = () => {
    const refs = index.some((n) => n.id === note.id) ? index : [{ id: note.id, title: titleOf(editor.value), updated: note.updated }, ...index]
    noteSel.replaceChildren(...refs.map((n) => el('option', { value: n.id, text: `${n.title} · ${new Date(n.updated).toLocaleDateString(locale())}` })))
    noteSel.value = note.id
  }

  const mic = button([icon(Mic), t('Dictate')], () => toggle(), 'primary dict-mic', t('Start or stop dictating (Ctrl+Space)'))
  mic.setAttribute('aria-keyshortcuts', 'Control+Space')

  const help = el('details', { class: 'dict-help' }, [el('summary', { class: 'small', text: t('What to say for punctuation') }), el('ul', { class: 'small' })])
  const renderHelp = () =>
    help
      .querySelector('ul')
      ?.replaceChildren(...commandsFor(langSel.value).map(([said, mark]) => el('li', {}, [el('span', { text: said }), ' → ', el('code', { text: mark.replace(/\n/g, '↵') })])))

  app.replaceChildren(
    el('div', { class: 'dict' }, [
      el('header', { class: 'dict-bar' }, [
        el('a', { class: 'brand', href: '/', text: 'urletc' }), // i18n-ignore product name
        el('h1', { class: 'dict-title', text: t('Dictation') }),
        el('span', { class: 'spacer' }),
        noteSel,
        button(icon(FilePlus), () => void newNote(), 'icon', t('New note')),
        button(icon(Trash2), () => void deleteNote(), 'icon', t('Delete this note')),
        button(icon(Copy), () => void copy(), 'icon', t('Copy the text')),
        button(icon(Download), () => download(), 'icon', t('Download as a text file')),
      ]),
      el('main', { class: 'dict-main' }, [editor, interim]),
      el('footer', { class: 'dict-foot' }, [
        el('div', { class: 'row dict-controls' }, [
          mic,
          el('label', { class: 'row tight small' }, [el('span', { text: t('Language') }), langSel]),
          el('label', { class: 'row tight small' }, [el('span', { text: t('Recognition') }), engineSel]),
          el('label', { class: 'row tight small', title: t('Says "comma", "period" or "new line" as the mark') }, [commandsBox, el('span', { text: t('Spoken punctuation') })]),
        ]),
        el('div', { class: 'row dict-status' }, [statusText, fixes]),
        help,
      ]),
    ]),
  )
  renderNotes()
  renderHelp()
  editor.setSelectionRange(editor.value.length, editor.value.length)
  editor.focus()

  // ---------- engines ----------
  type Choice = 'device' | 'cloud' | 'whisper'
  // Safari's service is Apple's; every other browser with one online uses Google's.
  const service = /Safari/.test(navigator.userAgent) && !/Chrome|Chromium/.test(navigator.userAgent) ? 'Apple' : 'Google' // i18n-ignore company names
  const choiceLabel = (c: Choice) => (c === 'whisper' ? t('Whisper, on this device') : c === 'device' ? t('The browser, on this device') : t('{service}, online', { service }))
  let support = { local: 'unavailable', cloud: 'unavailable' } as Awaited<ReturnType<typeof nativeSupport>>
  const renderEngines = async () => {
    support = SR ? await nativeSupport(SR, langSel.value) : support
    const choices: Choice[] = []
    if (SR && support.local !== 'unavailable') choices.push('device')
    if (SR && support.cloud === 'available') choices.push('cloud')
    choices.push('whisper')
    const saved = (await getItem<Choice>('dictate-engine')) ?? ''
    const pick: Choice = choices.includes(saved as Choice) ? (saved as Choice) : support.local === 'available' ? 'device' : choices.includes('cloud') ? 'cloud' : choices[0]
    engineSel.replaceChildren(...choices.map((c) => el('option', { value: c, text: choiceLabel(c) })))
    engineSel.value = pick
  }
  await renderEngines()

  let engine: Engine | null = null
  let listening = false
  holdUpdateWhile(() => listening || (engine?.pending() ?? 0) > 0)

  const say = (text: string, actions: HTMLElement[] = []) => {
    statusText.replaceChildren(...waitingText(text))
    fixes.replaceChildren(...actions)
  }
  const setMic = (on: boolean) => {
    listening = on
    setLabel(mic, on ? [icon(Square), t('Stop')] : [icon(Mic), t('Dictate')])
    mic.classList.toggle('on', on)
    mic.setAttribute('aria-pressed', String(on))
  }

  /** The last words of a dictation can come after another note was opened: they go to the end
   *  of the note they were said for. */
  const insertLate = (id: string, text: string, lang: string) =>
    queued(async () => {
      if (deleted.has(id)) return
      const n = (await getItem<Note>(noteKey(id))) ?? { ...blank(), id }
      await put({ ...n, text: n.text + fit(n.text, text, lang), updated: Date.now() })
      renderNotes()
    }).catch(() => {})

  /** Text goes in at the caret, spaced and capitalised against what comes before it. */
  const insert = (raw: string, id: string, lang: string) => {
    const text = commandsBox.checked ? applyCommands(raw, lang) : raw
    if (id !== note.id) return void insertLate(id, text, lang)
    const s = editor.selectionStart
    const e = editor.selectionEnd
    const piece = fit(editor.value.slice(0, s), text, lang)
    if (!piece) return
    editor.setRangeText(piece, s, e, 'end')
    save()
    if (document.activeElement !== editor) editor.scrollTop = editor.scrollHeight
  }

  const fixButtons = (err: DictateError): HTMLElement[] =>
    err.fixes.map((f) =>
      f === 'retry'
        ? button(t('Try again'), () => start(), 'ghost small')
        : f === 'whisper'
          ? button(t('Use Whisper on this device'), () => void choose('whisper'), 'ghost small')
          : button(t('Install'), () => void install(), 'ghost small'),
    )

  // Called once the engine in use has said its last.
  let whenIdle: Array<() => void> = []
  const idle = () => {
    engine = null
    const all = whenIdle
    whenIdle = []
    all.forEach((fn) => fn())
  }
  const eventsFor = (to: { id: string }, lang: string) => ({
    onFinal: (raw: string) => insert(raw, to.id, lang),
    onInterim: (s: string) => (interim.textContent = s),
    onState: (s: 'listening' | 'paused' | 'stopped') => {
      if (s === 'listening') {
        setMic(true)
        say(t('Listening…'))
      } else if (s === 'paused') {
        setMic(false)
        say(t('Paused: nothing was heard for two minutes.'), [button(t('Resume'), () => start(), 'ghost small')])
        idle()
      } else {
        setMic(false)
        say(editor.value ? t('Saved on this device.') : '')
        idle()
      }
    },
    onError: (err: DictateError) => {
      setMic(false)
      interim.textContent = ''
      say(err.message, fixButtons(err))
      idle()
    },
  })

  const choose = async (c: Choice) => {
    engineSel.value = c
    await setItem('dictate-engine', c)
    start()
  }

  const install = async () => {
    if (!SR?.install) return
    say(t('Installing the speech pack…'))
    try {
      const ok = await SR.install({ langs: [langSel.value], processLocally: true })
      if (!ok) return say(t('The speech pack was not installed.'), [button(t('Use Whisper on this device'), () => void choose('whisper'), 'ghost small')])
      await renderEngines()
      await choose('device')
    } catch (e) {
      say(t('The speech pack was not installed: {error}', { error: (e as Error).message }), [button(t('Use Whisper on this device'), () => void choose('whisper'), 'ghost small')])
    }
  }

  // An online engine hears everything said while it listens, so it is agreed to once.
  const cloudOk = async (): Promise<boolean> => {
    if (await getItem<boolean>('stt-cloud-ok')) return true
    say(t('{service} turns what you say into text on its servers, as it does for its own dictation.', { service }), [
      button(
        t('Continue'),
        () => {
          void setItem('stt-cloud-ok', true).then(() => start())
        },
        'primary small',
      ),
      button(t('Use Whisper on this device'), () => void choose('whisper'), 'ghost small'),
    ])
    return false
  }

  function start() {
    if (engine) return
    const c = engineSel.value as Choice
    const lang = langSel.value
    void (async () => {
      if (c === 'cloud' && !(await cloudOk())) return
      if (engine) return
      target = { id: note.id }
      const events = eventsFor(target, lang)
      if (c === 'whisper') engine = whisperEngine({ language: LANGUAGES.find(([b]) => b === lang)?.[1] ?? '' }, events, (s) => say(s))
      else if (SR) engine = nativeEngine(SR, { lang, langName: nameOf(lang), local: c === 'device' }, events)
      else return
      say(t('Starting…'))
      engine.start()
    })()
  }
  /** Resolves when the last words are in, or after `STOP_MS` with an engine still at them. */
  function stop(): Promise<void> {
    if (!engine) return Promise.resolve()
    const done = new Promise<void>((resolve) => {
      whenIdle.push(resolve)
      setTimeout(resolve, STOP_MS)
    })
    engine.stop()
    return done
  }
  const toggle = () => void (listening ? stop() : start())
  /** Listens again, once the engine in use is done with what was said: a long transcription
   *  outlives the wait in stop(). */
  const restart = () => {
    if (engine) whenIdle.push(start)
    else start()
  }

  langSel.addEventListener('change', () => {
    void setItem('dictate-lang', langSel.value)
    renderHelp()
    const was = listening
    void stop()
      .then(renderEngines)
      .then(() => was && restart())
  })
  engineSel.addEventListener('change', () => {
    void setItem('dictate-engine', engineSel.value)
    const was = listening
    void stop().then(() => was && restart())
  })
  commandsBox.addEventListener('change', () => void setItem('dictate-commands', commandsBox.checked))
  editor.addEventListener('input', save)
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.code === 'Space') {
      e.preventDefault()
      toggle()
    } else if (e.key === 'Escape' && listening) void stop()
  })
  window.addEventListener('pagehide', () => void saveNow().catch(() => {}))

  // ---------- notes and export ----------
  const newNote = async () => {
    void stop()
    const left = saveNow() // its text is taken before the first wait
    note = blank()
    editor.value = ''
    renderNotes()
    editor.focus()
    await left
  }
  const deleteNote = async () => {
    if (editor.value.trim() && !confirm(t('Delete this note?'))) return
    void stop()
    clearTimeout(saveTimer)
    const gone = note.id
    deleted.add(gone)
    note = blank()
    editor.value = ''
    await queued(async () => {
      await removeItem(noteKey(gone))
      index = index.filter((n) => n.id !== gone)
      await setItem(INDEX_KEY, index)
      tabs.postMessage(gone)
      const next = index[0] ? await getItem<Note>(noteKey(index[0].id)) : undefined
      if (next && !editor.value) {
        note = next
        editor.value = note.text
      }
      await setItem(CURRENT_KEY, note.id)
    })
    renderNotes()
    toast(t('Note deleted'))
  }
  noteSel.addEventListener('change', () => {
    // Saving renders the list again, with the note being left as the chosen one.
    const id = noteSel.value
    void (async () => {
      void stop()
      await saveNow()
      const next = await getItem<Note>(noteKey(id))
      if (!next) return renderNotes()
      await saveNow() // what was said meanwhile
      note = next
      editor.value = note.text
      editor.setSelectionRange(editor.value.length, editor.value.length)
      renderNotes()
      await setItem(CURRENT_KEY, note.id)
    })()
  })
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(editor.value)
      toast(t('Copied'))
    } catch {
      toast(t('Copy blocked'))
    }
  }
  const download = () => {
    const a = el('a', {
      href: URL.createObjectURL(new Blob([editor.value], { type: 'text/plain;charset=utf-8' })),
      download: `${
        titleOf(editor.value)
          .replace(/[\\/:*?"<>|]+/g, ' ')
          .trim() || 'dictation'
      }.txt`,
    }) as HTMLAnchorElement
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000)
  }

  say(SR ? t('Press Dictate or Ctrl+Space and speak.') : t('This browser has no speech recognition of its own: Whisper transcribes on this device, a moment after each pause.'))
}
