// Weather: current conditions, the next 24 hours and 7 days for a saved place, from
// Open-Meteo. Data and the place rules live in core/weather-data.ts and the saved places,
// units and pin in core/weather-prefs.ts, both shared with the shell's top-bar ticker.
//
// Location is never automatic. A place comes from a typed search (the name and the
// interface language are sent) or from "Use my location", which asks the browser only on
// that click; either way the coordinates are rounded to about 1 km before they are stored
// or sent. The card polls every 15 minutes
// only while it is open, on screen and in a visible tab, and never in stage view.

import { House, Star } from 'lucide'
import { t } from '../core/i18n'
import { Poller, failureReason, formatTime, setCardPolling, type Failure, type PollOutcome } from '../core/poll'
import {
  WEATHER_MS,
  compass,
  condition,
  formatClock,
  formatHour,
  formatPrecip,
  formatTemp,
  formatWeekday,
  formatWind,
  isNight,
  knownForecast,
  loadForecast,
  makePlace,
  next24,
  onForecast,
  placeLabel,
  searchPlaces,
  tempUnit,
  type Forecast,
  type Place,
  type Units,
} from '../core/weather-data'
import {
  MAX_PLACES,
  WEATHER_PREFS_EVENT,
  addPlace,
  defaultPlace,
  loadWeatherPrefs,
  onShowDefaultPlace,
  removePlace,
  setDefaultPlace,
  setUnits,
  setWeatherPinned,
  takeWeatherPinHint,
  weatherPrefs,
} from '../core/weather-prefs'
import type { ToolModule } from '../shell/registry'
import { icon } from '../shell/icons'
import { button, el, toast } from '../shell/ui'

const reason = (why: Failure) => failureReason('Open-Meteo', why)

const isStageView = () => document.documentElement.classList.contains('stage-view')

// Per-card teardown keyed by the container: launchTool shares one module instance across
// every open card, so module-level timers would let a second card clobber the first.
const detachers = new WeakMap<HTMLElement, () => void>()

const tool: ToolModule = {
  async activate(container: HTMLElement) {
    container.replaceChildren()
    container.classList.add('wx')
    await loadWeatherPrefs()
    // Announced before the first fetch, like Markets, so a ticker starting in the same page
    // load can see the card coming. The place it shows is fetched through the same cache.
    setCardPolling('weather', container, !!defaultPlace() && !document.hidden && navigator.onLine && !isStageView())

    let dead = false
    let onScreen = true
    let offline = !navigator.onLine
    // The place on screen. Starts on the default; an unsaved search pick can sit here too.
    let viewed: Place | null = defaultPlace()
    let lastFailure: Failure | null = null
    let geoBusy = false
    let geoNote = ''

    const units = (): Units => weatherPrefs().units
    const isSaved = (p: Place | null) => !!p && weatherPrefs().places.some((x) => x.id === p.id)

    // ---------- place picker ----------
    const placesEl = el('div', { class: 'wx-places', role: 'group', 'aria-label': t('Saved places') })
    const search = el('input', {
      type: 'search',
      class: 'wx-search',
      placeholder: t('Search a place'),
      'aria-label': t('Search a place by name'),
      spellcheck: 'false',
      autocomplete: 'off',
    }) as HTMLInputElement
    const results = el('div', { class: 'wx-results hidden', role: 'group', 'aria-label': t('Places found') })
    const geoBtn = button(t('Use my location'), () => void locate(), 'ghost wx-geo', t('Ask the browser for your position once; it is rounded to about 1 km before it is used'))
    const note = el('p', {
      class: 'wx-note muted small',
      text: t('Only the place name you type and your interface language, or your coordinates rounded to about 1 km, are sent to Open-Meteo.'),
    })
    const statusEl = el('div', { class: 'wx-status small hidden', role: 'status' })
    const nowEl = el('div', { class: 'wx-now-wrap' })
    const hoursEl = el('div', { class: 'wx-sec' })
    const daysEl = el('div', { class: 'wx-sec' })
    const updatedEl = el('span', { class: 'wx-updated' })
    const refreshBtn = button(t('Refresh'), () => void poller.poke(true), 'ghost', t('Fetch the forecast now'))
    // Split at its link, so a translation can place it.
    const [before, after = ''] = t('Weather data by {link}, free for non-commercial use. Times are local to the place.').split('{link}')
    const attribution = el('p', { class: 'wx-sources' }, [
      before,
      el('a', { href: 'https://open-meteo.com/', target: '_blank', rel: 'noopener noreferrer', text: 'Open-Meteo.com' }), // i18n-ignore
      after,
    ])

    container.append(
      placesEl,
      el('div', { class: 'wx-find' }, [search, ...('geolocation' in navigator ? [geoBtn] : [])]),
      results,
      note,
      statusEl,
      nowEl,
      hoursEl,
      daysEl,
      el('div', { class: 'wx-foot muted small' }, [attribution, el('div', { class: 'wx-foot-row' }, [updatedEl, el('span', { class: 'spacer' }), refreshBtn])]),
    )

    const view = (p: Place | null) => {
      viewed = p
      lastFailure = null
      render()
      poller.invalidate()
      gate()
    }

    /** Show a place and keep it when there is room. The first place saved becomes the default. */
    const choose = async (p: Place) => {
      clearSearch()
      const r = await addPlace(p)
      if (r === 'full') toast(t('{max} places are saved already. Remove one to keep {place}.', { max: MAX_PLACES, place: p.name }), 5000)
      view(p)
    }

    // ---------- search ----------
    let searchTimer = 0
    let searchSeq = 0
    const clearSearch = () => {
      window.clearTimeout(searchTimer)
      searchSeq++
      search.value = ''
      results.replaceChildren()
      results.classList.add('hidden')
    }
    const showResults = (nodes: HTMLElement[]) => {
      results.replaceChildren(...nodes)
      results.classList.toggle('hidden', !nodes.length)
    }
    const runSearch = async () => {
      const q = search.value.trim()
      const seq = ++searchSeq
      if (q.length < 2) {
        showResults([])
        return
      }
      showResults([el('div', { class: 'muted small wx-res-note', text: t('Searching...') })])
      const r = await searchPlaces(q)
      if (dead || seq !== searchSeq) return
      if (!r.ok) {
        showResults([el('div', { class: 'muted small wx-res-note', text: t('{why}. Try again in a moment.', { why: reason(r.why) }) })])
        return
      }
      if (!r.places.length) {
        showResults([el('div', { class: 'muted small wx-res-note', text: t('No place matches "{query}".', { query: q.slice(0, 40) }) })])
        return
      }
      showResults(
        r.places.map((p) => {
          const b = el('button', { class: 'wx-result', type: 'button' }, [
            el('span', { class: 'wx-res-name', text: p.name }),
            el('span', { class: 'wx-res-where', text: [p.admin !== p.name ? p.admin : '', p.country].filter(Boolean).join(', ') }),
          ])
          b.addEventListener('click', () => void choose(p))
          b.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
              clearSearch()
              search.focus()
            }
          })
          return b
        }),
      )
    }
    search.addEventListener('input', () => {
      window.clearTimeout(searchTimer)
      searchTimer = window.setTimeout(() => void runSearch(), 350)
    })
    search.addEventListener('keydown', (e) => {
      const first = results.querySelector<HTMLButtonElement>('button.wx-result')
      if (e.key === 'Enter' && first) {
        e.preventDefault()
        first.click()
      } else if (e.key === 'ArrowDown' && first) {
        e.preventDefault()
        first.focus()
      } else if (e.key === 'Escape') {
        clearSearch()
      }
    })

    // ---------- geolocation ----------
    // Called only from the button. The position is rounded by makePlace before it is shown,
    // saved or sent; the browser's own prompt still applies the first time.
    const locate = async () => {
      if (geoBusy) return
      geoBusy = true
      geoNote = t('Asking the browser for your location...')
      render()
      const pos = await new Promise<GeolocationPosition | GeolocationPositionError>((resolve) =>
        navigator.geolocation.getCurrentPosition(resolve, resolve, { enableHighAccuracy: false, timeout: 15_000, maximumAge: 10 * 60_000 }),
      )
      geoBusy = false
      if (dead) return
      if (!('coords' in pos)) {
        geoNote =
          pos.code === 1
            ? t('Location access is blocked for this site. Search for a place instead.')
            : pos.code === 3
              ? t('Your location could not be found in time. Try again, or search for a place.')
              : t('Your location is unavailable right now. Search for a place instead.')
        render()
        return
      }
      const lat = Math.round(pos.coords.latitude * 100) / 100
      const lon = Math.round(pos.coords.longitude * 100) / 100
      const p = makePlace(t('Near {lat}, {lon}', { lat: lat.toFixed(2), lon: lon.toFixed(2) }), '', '', lat, lon, true)
      geoNote = ''
      if (p) await choose(p)
      else render()
    }

    // ---------- rendering ----------
    const keep = (b: HTMLElement, key: string) => {
      b.dataset.k = key
      return b
    }

    const renderPlaces = () => {
      const { places, defaultId } = weatherPrefs()
      const chips = places.map((p) => {
        const isDefault = p.id === defaultId
        const b = el(
          'button',
          {
            class: 'wx-place',
            type: 'button',
            'aria-pressed': String(p.id === viewed?.id),
            title: isDefault ? t('{place}. Default place: opens first and is the one pinned to the top bar.', { place: placeLabel(p) }) : placeLabel(p),
          },
          [...(isDefault ? [icon(House, 'wx-home')] : []), el('span', { class: 'wx-place-name', text: p.name })],
        )
        if (isDefault) b.setAttribute('aria-label', t('{place}, default place', { place: p.name }))
        b.addEventListener('click', () => view(p))
        return keep(b, `place:${p.id}`)
      })
      if (viewed && !isSaved(viewed)) {
        chips.push(el('span', { class: 'wx-place unsaved', text: viewed.name, title: t('Not saved') }))
      }
      // Empty collapses the row: the status line already says how to choose a place.
      placesEl.replaceChildren(...chips)
    }

    const statusLines = (f: Forecast | undefined): string[] => {
      const out: string[] = []
      if (geoNote) out.push(geoNote)
      if (!viewed) {
        if (!geoNote) out.push(t('Search for a place by name, or use your location, to see its weather.'))
        return out
      }
      const at = f ? formatTime(f.fetchedAt) : ''
      if (offline)
        out.push(
          f ? t('Offline. This forecast is from {time} and refreshes when the connection returns.', { time: at }) : t('Offline. The forecast loads when the connection returns.'),
        )
      else if (lastFailure && f) out.push(t('{why}. Showing the forecast from {time}; retrying later.', { why: reason(lastFailure), time: at }))
      else if (lastFailure) out.push(t('The forecast could not be loaded: {why}. Retrying later, or use Refresh.', { why: reason(lastFailure) }))
      else if (!f || !f.hours.length) out.push(t('Loading the forecast for {place}...', { place: viewed.name }))
      return out
    }

    const renderNow = (f: Forecast | undefined) => {
      if (!viewed || !f) {
        nowEl.replaceChildren()
        return
      }
      const u = units()
      const c = f.current
      const cond = condition(c.code, c.isDay)
      const today = f.days[0]
      const facts: Array<[string, string]> = []
      if (c.feels !== null) facts.push([t('Feels like'), formatTemp(c.feels, u)])
      if (c.humidity !== null) facts.push([t('Humidity'), `${c.humidity}%`])
      if (c.wind !== null) facts.push([t('Wind'), `${formatWind(c.wind, u)}${c.windDir !== null && c.wind >= 1 ? ` ${compass(c.windDir)}` : ''}`])
      if (c.precip !== null) facts.push([t('Precipitation'), formatPrecip(c.precip, u)])
      if (today?.sunrise) facts.push([t('Sunrise'), formatClock(today.sunrise)])
      if (today?.sunset) facts.push([t('Sunset'), formatClock(today.sunset)])

      const unitSeg = el(
        'div',
        { class: 'wx-units', role: 'group', 'aria-label': t('Units') },
        (
          [
            ['metric', '°C, km/h'],
            ['imperial', '°F, mph'],
          ] as const
        ).map(([value, label]) => {
          const b = button(label, () => void setUnits(value))
          b.setAttribute('aria-pressed', String(u === value))
          b.dataset.units = value
          return keep(b, `units:${value}`)
        }),
      )

      // The pin control speaks about the place on screen. The bar shows the default place, so
      // on any other place it says which one the bar shows, and offers to switch it.
      const { pinned } = weatherPrefs()
      const def = defaultPlace()
      const saved = isSaved(viewed)
      const here = viewed
      const actions: HTMLElement[] = []
      if (def && here.id === def.id) {
        const pin = button(
          pinned ? [icon(Star, 'filled'), t('On the top bar')] : [icon(Star), t('Pin to the top bar')],
          () => void togglePin(),
          'ghost wx-pin',
          pinned ? t('Take {name} off the top bar', { name: here.name }) : t('Show the weather for {place} on the top bar', { place: here.name }),
        )
        pin.setAttribute('aria-pressed', String(pinned))
        actions.push(keep(pin, 'pin'))
      } else if (pinned && def) {
        actions.push(el('span', { class: 'wx-bar-note', text: t('Top bar shows {place}', { place: def.name }) }))
        if (saved)
          actions.push(
            keep(
              button(
                t('Show {place} on the top bar', { place: here.name }),
                () => void setDefaultPlace(here.id),
                'ghost wx-show',
                t('Make {place} the default place: it opens first and the top bar shows it', { place: here.name }),
              ),
              'show',
            ),
          )
      } else if (saved) {
        const pin = button(
          [icon(Star), t('Pin {place} to the top bar', { place: here.name })],
          () => void pinPlace(here.id),
          'ghost wx-pin',
          t('Make {place} the default place and show its weather on the top bar', { place: here.name }),
        )
        pin.setAttribute('aria-pressed', 'false')
        actions.push(keep(pin, 'pin'))
        actions.push(
          keep(
            button(t('Make default'), () => void setDefaultPlace(here.id), 'ghost', t('Open on this place first')),
            'default',
          ),
        )
      }
      if (saved)
        actions.push(
          keep(
            button(
              here.located ? t('Forget this location') : t('Forget {place}', { place: here.name }),
              () => void removePlace(here.id),
              'ghost wx-forget',
              t('Remove {place} from saved places', { place: here.name }),
            ),
            'remove',
          ),
        )
      else
        actions.push(
          keep(
            button(t('Save place'), () => void choose(here), 'ghost', t('Keep {place} in saved places', { place: here.name })),
            'save',
          ),
        )

      nowEl.replaceChildren(
        el('div', { class: 'wx-now' }, [
          icon(cond.icon, 'xl wx-icon'),
          el('span', { class: 'wx-temp', text: formatTemp(c.temp, u), 'aria-label': `${formatTemp(c.temp, u).replace('°', ` ${tempUnit(u)}`)}` }),
          el('div', { class: 'wx-cond' }, [el('div', { class: 'wx-word', text: cond.word }), el('div', { class: 'wx-where muted small', text: placeLabel(viewed) })]),
          el('span', { class: 'spacer' }),
          unitSeg,
        ]),
        el(
          'dl',
          { class: 'wx-facts' },
          facts.map(([k, v]) => el('div', {}, [el('dt', { text: k }), el('dd', { text: v })])),
        ),
        el('div', { class: 'wx-actions' }, actions),
      )
    }

    const renderHours = (f: Forecast | undefined) => {
      const hours = f ? next24(f) : []
      if (!hours.length) {
        hoursEl.replaceChildren()
        return
      }
      const u = units()
      hoursEl.replaceChildren(
        el('div', { class: 'group-label', text: t('Next 24 hours · % chance of rain') }),
        el(
          'div',
          { class: 'wx-hours', role: 'list' },
          hours.map((h, i) => {
            // "Now" is the current reading, the same figure as the headline above it; the
            // forecast for the hour that already started differed from it by a degree or two.
            const now = i === 0 && f ? f.current : null
            const cond = now ? condition(now.code, now.isDay) : condition(h.code, !isNight(f as Forecast, h.time))
            return el('div', { class: 'wx-hour', role: 'listitem' }, [
              el('span', { class: 'wx-h-time', text: now ? t('Now') : formatHour(h.time) }),
              icon(cond.icon, 'wx-h-icon'),
              el('span', { class: 'sr-only', text: cond.word }),
              el('span', { class: 'wx-h-temp', text: formatTemp(now ? now.temp : h.temp, u) }),
              el('span', { class: `wx-h-pop${(h.pop ?? 0) >= 30 ? ' wet' : ''}`, text: h.pop === null ? '' : `${h.pop}%`, title: t('Chance of rain') }),
            ])
          }),
        ),
      )
    }

    const renderDays = (f: Forecast | undefined) => {
      const days = f?.days ?? []
      if (!days.length) {
        daysEl.replaceChildren()
        return
      }
      const u = units()
      const lo = Math.min(...days.map((d) => d.min))
      const span = Math.max(...days.map((d) => d.max)) - lo || 1
      daysEl.replaceChildren(
        el('div', { class: 'group-label', text: t('7 days') }),
        el('div', { class: 'wx-days' }, [
          // Column heads on the same grid: the percentage alone read as humidity.
          el('div', { class: 'wx-dhead', 'aria-hidden': 'true' }, [
            el('span', { class: 'wx-dh-pop', text: t('Rain') }),
            el('span', { class: 'wx-dh-min', text: t('Low') }),
            el('span', { class: 'wx-dh-max', text: t('High') }),
          ]),
          ...days.map((d, i) => {
            const cond = condition(d.code)
            // Per-property CSSOM, which style-src 'self' allows; a style attribute it would not.
            const fill = el('span', { class: 'wx-fill' })
            fill.style.left = `${(((d.min - lo) / span) * 100).toFixed(1)}%`
            fill.style.width = `${Math.max(4, ((d.max - d.min) / span) * 100).toFixed(1)}%`
            return el('div', { class: 'wx-day' }, [
              el('span', { class: 'wx-d-name', text: i === 0 ? t('Today') : formatWeekday(d.date), title: formatWeekday(d.date, true) }),
              icon(cond.icon, 'wx-d-icon'),
              el('span', { class: 'wx-d-word', text: cond.word }),
              el('span', {
                class: `wx-d-pop${(d.pop ?? 0) >= 30 ? ' wet' : ''}`,
                text: d.pop === null ? '' : `${d.pop}%`,
                title: t('Chance of rain'),
                'aria-label': d.pop === null ? '' : t('{pct}% chance of rain', { pct: d.pop }),
              }),
              el('span', { class: 'wx-d-min', text: formatTemp(d.min, u), 'aria-label': t('low {temp}', { temp: formatTemp(d.min, u) }) }),
              el('span', { class: 'wx-range', 'aria-hidden': 'true' }, [fill]),
              el('span', { class: 'wx-d-max', text: formatTemp(d.max, u), 'aria-label': t('high {temp}', { temp: formatTemp(d.max, u) }) }),
            ])
          }),
        ]),
      )
    }

    const render = () => {
      if (dead) return
      const active = document.activeElement as HTMLElement | null
      const focusKey = active && container.contains(active) ? active.dataset.k : undefined
      const f = viewed ? knownForecast(viewed.id) : undefined
      renderPlaces()
      const lines = statusLines(f)
      statusEl.replaceChildren(...lines.map((line) => el('div', { text: line })))
      statusEl.classList.toggle('hidden', !lines.length)
      geoBtn.textContent = geoBusy ? t('Locating...') : t('Use my location')
      ;(geoBtn as HTMLButtonElement).disabled = geoBusy
      renderNow(f)
      renderHours(f)
      renderDays(f)
      updatedEl.textContent = f ? t('Updated {time}', { time: formatTime(f.fetchedAt) }) : ''
      refreshBtn.classList.toggle('hidden', !viewed)
      if (focusKey) container.querySelector<HTMLElement>(`[data-k="${CSS.escape(focusKey)}"]`)?.focus({ preventScroll: true })
    }

    const pinHint = async () => {
      if (await takeWeatherPinHint()) toast(t('Pinned weather refreshes from Open-Meteo every 15 minutes, only while this tab is visible.'), 7000)
    }
    const togglePin = async () => {
      const on = !weatherPrefs().pinned
      await setWeatherPinned(on)
      if (on) await pinHint()
    }
    /** Pin a saved place that is not the default: the bar shows the default, so it becomes one. */
    const pinPlace = async (id: string) => {
      await setDefaultPlace(id)
      await setWeatherPinned(true)
      await pinHint()
    }

    // ---------- polling ----------
    const canRun = () => !dead && !!viewed && !document.hidden && onScreen && !offline && !isStageView()
    const run = async (_k: 'forecast', force: boolean): Promise<PollOutcome> => {
      const p = viewed
      if (!p) return 'idle'
      const f = knownForecast(p.id)
      // A forecast loaded by the ticker or a previous visit is used while it is fresh.
      if (!force && f?.hours.length && Date.now() - f.fetchedAt < WEATHER_MS - 5000) return { dueAt: f.fetchedAt + WEATHER_MS }
      const r = await loadForecast(p, force)
      if (dead) return 'idle'
      // A place switched mid-request invalidated this pass, so its outcome is discarded by
      // the poller and the new place runs next; only the place on screen sets the status.
      if (viewed?.id === p.id) lastFailure = r.ok ? null : r.why
      return r.ok ? 'ok' : 'fail'
    }
    const poller = new Poller<'forecast'>({ forecast: WEATHER_MS }, run, canRun, undefined, render)
    const gate = () => {
      setCardPolling('weather', container, canRun())
      if (canRun()) void poller.poke()
      else poller.stop()
    }

    const offForecast = onForecast((id) => {
      if (id === viewed?.id) render()
    })
    const offShow = onShowDefaultPlace(() => {
      const def = defaultPlace()
      if (def && def.id !== viewed?.id) view(def)
    })
    // Saved places as of the last prefs event, to tell a removal of the place on screen
    // from an unsaved search pick that was never in the list.
    let wasSaved = new Set(weatherPrefs().places.map((x) => x.id))
    const onPrefs = () => {
      const places = weatherPrefs().places
      const removed = !!viewed && wasSaved.has(viewed.id) && !places.some((x) => x.id === viewed?.id)
      wasSaved = new Set(places.map((x) => x.id))
      if (removed || !viewed) {
        const def = defaultPlace()
        if (removed || def) return view(def)
      }
      render()
    }
    window.addEventListener(WEATHER_PREFS_EVENT, onPrefs)
    const onVis = () => gate()
    document.addEventListener('visibilitychange', onVis)
    const onOnline = () => {
      offline = !navigator.onLine
      if (!offline) poller.invalidate()
      render()
      gate()
    }
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOnline)
    const io = new IntersectionObserver(
      (entries) => {
        const vis = entries.some((e) => e.isIntersecting)
        if (vis === onScreen) return
        onScreen = vis
        gate()
      },
      { threshold: 0 },
    )
    io.observe(container)

    render()
    gate()

    detachers.set(container, () => {
      dead = true
      poller.stop()
      window.clearTimeout(searchTimer)
      setCardPolling('weather', container, false)
      offForecast()
      offShow()
      window.removeEventListener(WEATHER_PREFS_EVENT, onPrefs)
      document.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOnline)
      io.disconnect()
    })
  },

  deactivate(container: HTMLElement) {
    detachers.get(container)?.()
    detachers.delete(container)
  },
}

export default tool
