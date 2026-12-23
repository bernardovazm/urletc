import { Circle, CircleStop, Mic, Pin, RefreshCw, ScreenShare, Video } from 'lucide'
import { icon } from '../../shell/icons'
import { getStudio, type DeviceOption, type StageLayout } from '../../shell/studio'
import type { ToolContext, ToolModule } from '../../shell/registry'
import { screenShareNote, screenShareSupport } from '../../shell/screen-share'
import { button, copyText, el, toast } from '../../shell/ui'
import { t } from '../../core/i18n'

// Studio, a VDO.ninja-style control panel for the shared A/V stage: choose which camera,
// mic or screen to publish, arrange incoming sources as grid, spotlight or solo, record any
// source, and copy a chromeless #/stage/<code> link to drop into OBS as a browser source.
// It owns no streams. The console owns them, with studio.ts as the seam, and this panel
// only issues commands and reflects state.

const RES = () => [
  { v: 0, label: t('Default') },
  { v: 640, label: '360p' },
  { v: 1280, label: '720p' },
  { v: 1920, label: '1080p' },
]
// The labels match the stage head controls, so one layout is not named twice in one app.
// The 'spotlight' value stays as the stored/CSS name for the layout.
const LAYOUTS = (): Array<{ v: StageLayout; label: string; tip: string }> => [
  { v: 'grid', label: t('Grid'), tip: t('Arrange the stage: every source the same size') },
  { v: 'spotlight', label: t('Focus'), tip: t('Arrange the stage: one source large, the others as thumbnails') },
  { v: 'solo', label: t('Solo'), tip: t('Arrange the stage: only the spotlighted source') },
]

// Per-card teardown (onChange subscription and link timer), keyed by container. The cached
// module singleton is shared across open Studio cards, so a shared handle would freeze one
// card's updates when another is opened or closed.
const subs = new WeakMap<HTMLElement, () => void>()

const tool: ToolModule = {
  activate(container: HTMLElement, ctx: ToolContext) {
    const studio = getStudio()
    if (!studio) {
      container.append(el('p', { class: 'muted', text: t('Studio needs the P2P console, which this browser does not support.') }))
      return
    }

    // A chromeless stage view is a pure viewer, so it gets no publish controls.
    if (studio.isStageView()) {
      container.append(el('p', { class: 'muted', text: t('Stage view: this window only displays the sources in the room, for OBS or scenes. Open the app normally to publish.') }))
      return
    }

    // ---- publish controls ----
    const camSel = el('select', { title: t('Camera to publish') }) as HTMLSelectElement
    const micSel = el('select', { title: t('Microphone to publish') }) as HTMLSelectElement
    const resSel = el('select', { title: t('Camera resolution') }) as HTMLSelectElement
    resSel.append(...RES().map((r) => el('option', { value: String(r.v), text: r.label })))
    const fillSel = (sel: HTMLSelectElement, opts: DeviceOption[], none: string) => {
      const cur = sel.value
      sel.replaceChildren(...(opts.length ? opts.map((o) => el('option', { value: o.deviceId, text: o.label })) : [el('option', { value: '', text: none })]))
      if (cur) sel.value = cur
    }
    const refreshDevices = async () => {
      const { cameras, mics } = await studio.listDevices()
      fillSel(camSel, cameras, t('Default camera'))
      fillSel(micSel, mics, t('Default microphone'))
    }

    const publish = async (kind: 'cam' | 'screen' | 'mic') => {
      try {
        await studio.publish({
          kind,
          cameraId: camSel.value || undefined,
          micId: micSel.value || undefined,
          width: Number(resSel.value) || undefined,
        })
        void refreshDevices() // device labels appear once a permission is granted
      } catch {
        toast(t('Camera/mic/screen denied or unavailable'))
      }
    }

    // ---- layout switch ----
    const layoutRow = el('div', { class: 'row' })
    const renderLayout = () => {
      layoutRow.replaceChildren(
        el('span', { class: 'muted small', text: t('Layout') }),
        ...LAYOUTS().map((l) => {
          const b = button(l.label, () => studio.setLayout(l.v), studio.layout() === l.v ? 'primary' : 'ghost', l.tip)
          return b
        }),
      )
    }

    // ---- source list ----
    const list = el('div', { class: 'stack' })
    const renderSources = () => {
      const sources = studio.sources()
      if (!sources.length) {
        list.replaceChildren(el('div', { class: 'muted small', text: t('No sources yet. Publish a camera/screen/mic above, or wait for a peer to send one.') }))
        return
      }
      list.replaceChildren(
        ...sources.map((s) => {
          const ctlRow = el('div', { class: 'row' }, [
            el('span', { class: 'badge', text: s.kind === 'cam' ? t('Camera') : s.kind === 'screen' ? t('Screen') : t('Mic') }),
            el('span', { class: 'src-name', text: s.local ? t('{name} (you)', { name: s.label }) : s.label }),
            el('span', { class: 'spacer' }),
          ])
          if (s.hasVideo) {
            ctlRow.append(
              button(
                icon(Pin),
                () => studio.spotlight(s.id),
                s.spotlighted ? 'icon sm primary' : 'icon sm',
                s.spotlighted ? t('Remove the spotlight') : t('Spotlight this source'),
              ),
            )
          }
          const rec = button(
            s.recording ? [icon(CircleStop), t('Rec')] : [icon(Circle, 'rec'), t('Rec')],
            () => studio.toggleRecord(s.id),
            'ghost small',
            s.covered
              ? t('Covered: show it on the stage before recording it')
              : s.recording
                ? t('Stop recording and save the file')
                : t('Record this source to a downloadable file'),
          )
          if (s.covered) rec.setAttribute('disabled', '')
          ctlRow.append(rec)
          return ctlRow
        }),
      )
    }

    // ---- OBS / scene link ----
    const linkRow = el('div', { class: 'row' })
    let shownLink: string | null | undefined
    const renderLink = () => {
      const link = studio.stageLink()
      if (link === shownLink) return
      shownLink = link
      linkRow.replaceChildren(
        link
          ? button(
              t('Copy stage link'),
              () => void copyText(link, ctx.clipboard.write),
              'ghost',
              t(
                "A chromeless view of this room. Add it as a Browser source in OBS, or open it on another screen. Video from outside your devices arrives covered there too, and in a separate browser profile such as OBS's that includes your own; show it from the source's Interact window",
              ),
            )
          : el('span', { class: 'muted small', text: t('Open Connect and start or join a code room to get a shareable stage link.') }),
      )
    }

    const render = () => {
      renderLayout()
      renderSources()
      renderLink()
    }
    subs.get(container)?.()
    const unsubscribe = studio.onChange(render)
    // Joining or leaving a code room changes the link without a stage change, and the
    // console signals neither, so the link is re-read each second while the card is open.
    const linkTimer = setInterval(() => {
      if (!document.hidden) renderLink()
    }, 1000)
    subs.set(container, () => {
      unsubscribe()
      clearInterval(linkTimer)
    })

    container.append(
      el('div', { class: 'row' }, [
        el('label', { class: 'row small' }, [el('span', { text: t('Camera') }), camSel]),
        el('label', { class: 'row small' }, [el('span', { text: t('Mic') }), micSel]),
        el('label', { class: 'row small' }, [el('span', { text: t('Res') }), resSel]),
        button(icon(RefreshCw), () => void refreshDevices(), 'icon sm', t('Refresh the device list')),
      ]),
      el('div', { class: 'row' }, [
        button([icon(Video), t('Publish camera')], () => void publish('cam'), 'primary', t('Send the selected camera to paired/code peers')),
        ...(screenShareSupport().capture ? [button([icon(ScreenShare), t('Publish screen')], () => void publish('screen'), 'ghost', t('Share a screen/window/tab'))] : []),
        button([icon(Mic), t('Publish mic')], () => void publish('mic'), 'ghost', t('Send the selected microphone')),
        button([icon(CircleStop), t('Stop all')], () => studio.unpublishAll(), 'ghost', t('Stop all of your own sources')),
      ]),
      // Sits under the publish row because that is where the screen button is, and the
      // panel is a vertical stack with room for a block; the composer's icon bar is not.
      screenShareNote(),
      layoutRow,
      el('div', { class: 'muted small', text: t('Sources on the stage') }),
      list,
      linkRow,
      el('div', { class: 'muted small', text: t('Your media goes only to paired and code peers, never to nearby devices.') }),
    )
    render()
    void refreshDevices()
  },

  deactivate(container: HTMLElement) {
    subs.get(container)?.() // stop reacting to stage changes; the console still owns the streams
    subs.delete(container)
  },
}

export default tool
