// Multiplayer Pong, a P2P proof-of-concept (ARCHITECTURE sections 5 and 6). Built-in and
// host-realm rather than a sandboxed Workshop script, because the sandbox has no P2P
// capability by design, and it plays over the room `game` channel (session.ts). Every
// authenticated peer across all tiers (personal/nearby/code) is enumerated into a lobby;
// you invite one and they accept, and mutual invites fast-start. The peer with the smaller
// id is the physics host, authoritative for ball and score, while the other sends its
// paddle and carries the ball on between the host's states. Coordinates are normalized 0..1
// in a canonical space where the host is the left paddle, so both sides agree at any canvas
// size. Game state is transport-encrypted by the room password, like media, and carries no
// secrets.

import { t } from '../core/i18n'
import { getAllSessions, type RoomSession } from '../p2p/session'
import type { ToolModule } from '../shell/registry'
import { button, el } from '../shell/ui'
import { addGameHandler } from './room-handlers'

const PADDLE_X = 0.04 // paddle distance from its wall
const PADDLE_HALF = 0.11 // paddle half-height
const BALL_R = 0.02
const SERVE_SPEED = 0.62 // board widths a second
const HIT_GAIN = 1.15 // from the serve to the top speed in nine hits
const MAX_SPEED = 2
const WIN = 2 // best of 3

type Msg =
  | { t: 'invite' | 'accept' | 'decline' | 'cancel' | 'bye' | 'rematch' }
  | { t: 'paddle'; y: number }
  | { t: 'state'; x: number; y: number; vx: number; vy: number; sh: number; sg: number }
  | { t: 'chat'; text: string }

const quickChat = () => ['👋', t('gg'), t('nice!'), '😂', '😅', '🔥', t('rematch?')]
const CHAT_MAX = 80

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v)

/** A canvas paints raw colours and cannot inherit a CSS variable, so the board resolves
 *  the live theme tokens instead of hardcoding one theme's palette, re-reading them on the
 *  `wt:theme` event. Pure, and safe to share across cards. */
const readPalette = () => {
  const cs = getComputedStyle(document.documentElement)
  const v = (n: string, fb: string) => cs.getPropertyValue(n).trim() || fb
  return {
    bg: v('--bg', '#060707'),
    fg: v('--fg', '#ffffff'),
    line: v('--border-strong', '#2a2d2f'),
    dim: v('--fg-dim', '#c4c4c4'),
  }
}

// Per-card teardown, keyed by container. launchTool shares one cached module across all
// open cards, so RAF and interval handles and the teardown closure must be per-activation.
// A module-level handle would let a second card clobber the first's and leak its loop.
const detachers = new WeakMap<HTMLElement, () => void>()

const tool: ToolModule = {
  activate(container: HTMLElement) {
    container.replaceChildren()
    let raf = 0
    let poll = 0

    const status = el('div', { class: 'muted small' })
    const lobbyEl = el('div', { class: 'pong-lobby stack' })
    const scoreEl = el('div', { class: 'pong-score' })
    const canvas = el('canvas', { class: 'pong', width: '640', height: '400' }) as HTMLCanvasElement
    const leaveBtn = button(t('Leave game'), () => leaveGame(), 'ghost', t('Return to the opponent list'))
    const rematchBtn = button(t('Rematch'), () => rematch(), 'primary', t('Reset the score and serve again'))
    const chatLog = el('div', { class: 'pong-chat-log' })
    const chatInput = el('input', { type: 'text', class: 'full', placeholder: t('Quick message'), maxlength: String(CHAT_MAX) }) as HTMLInputElement
    const quickRow = el(
      'div',
      { class: 'row pong-quick' },
      quickChat().map((q) => button(q, () => sendChat(q), 'ghost', t('Send "{text}"', { text: q }))),
    )
    const gameEl = el('div', { class: 'stack hidden' }, [
      scoreEl,
      canvas,
      el('div', { class: 'row' }, [leaveBtn, rematchBtn]),
      el('div', {
        class: 'muted small',
        text: t('Move with the mouse or a touch on the board, or the arrow keys and W/S once it is focused. Best of 3: two points win. Every hit makes the ball faster.'),
      }),
      el('div', { class: 'group-label', text: t('Quick chat') }),
      chatLog,
      quickRow,
      chatInput,
    ])
    chatInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return
      e.preventDefault()
      sendChat(chatInput.value)
      chatInput.value = ''
    })
    container.append(status, lobbyEl, gameEl)

    const g = canvas.getContext('2d')
    if (!g) return

    // --- match state, canonical, with the host as the left paddle ---
    let opp: string | null = null // opponent peerId while inviting-accepted / playing / over
    let oppName = ''
    let host = false
    let playing = false
    let over = false
    let pendingOut: string | null = null // an invite we sent, awaiting accept
    const incoming = new Map<string, string>() // peerId to name, for invites we received
    let myY = 0.5
    let oppY = 0.5
    const ball = { x: 0.5, y: 0.5, vx: 0, vy: 0 }
    let sh = 0 // host score
    let sg = 0 // guest score

    // --- peer discovery across all tiers ---
    const mySelf = () => getAllSessions()[0]?.selfId ?? ''
    const allPeers = (): Array<{ peerId: string; name: string }> => {
      const seen = new Set<string>()
      const out: Array<{ peerId: string; name: string }> = []
      for (const s of getAllSessions()) {
        for (const p of s.roster()) {
          if (!p.ready || p.peerId === mySelf() || seen.has(p.peerId)) continue
          seen.add(p.peerId)
          out.push({ peerId: p.peerId, name: p.name || t('peer') })
        }
      }
      return out
    }
    const nameOf = (peerId: string) => allPeers().find((p) => p.peerId === peerId)?.name ?? incoming.get(peerId) ?? t('peer')
    const sessionFor = (peerId: string) => getAllSessions().find((s) => s.roster().some((p) => p.peerId === peerId && p.ready)) ?? null
    const sendTo = (peerId: string, m: Msg) => sessionFor(peerId)?.sendGame(m, peerId)
    const setStatus = (text: string) => {
      status.textContent = text
    }

    // In-match quick chat over the same `game` channel (opponent-scoped, ephemeral).
    // Peer text is rendered with textContent only (never innerHTML) and length-capped.
    const addChat = (who: string, text: string) => {
      chatLog.append(el('div', { class: 'pong-chat-line' }, [el('span', { class: 'muted', text: `${who}: ` }), el('span', { text })]))
      while (chatLog.childElementCount > 6) chatLog.firstElementChild?.remove()
      chatLog.scrollTop = chatLog.scrollHeight
    }
    const sendChat = (raw: string) => {
      const text = raw.trim().slice(0, CHAT_MAX)
      if (!text || !opp) return
      sendTo(opp, { t: 'chat', text })
      addChat(t('You'), text)
    }

    // --- views ---
    const showView = () => {
      const inGame = !!opp
      gameEl.classList.toggle('hidden', !inGame)
      lobbyEl.classList.toggle('hidden', inGame)
      rematchBtn.classList.toggle('hidden', !inGame)
      if (!inGame) renderLobby()
    }
    const renderLobby = () => {
      const peers = allPeers()
      const rows: HTMLElement[] = [el('div', { class: 'group-label', text: t('Choose an opponent') })]
      if (!peers.length) {
        rows.push(el('div', { class: 'muted small', text: t('No one connected yet. Open Connect to share a code or pair a device, then invite them here.') }))
      }
      for (const p of peers) {
        rows.push(
          el('div', { class: 'row' }, [
            el('span', { class: 'dot on' }),
            el('span', { text: p.name }),
            el('span', { class: 'spacer' }),
            pendingOut === p.peerId
              ? button(t('Cancel'), () => cancelOutgoing(), 'ghost', t('Cancel the invite'))
              : button(t('Invite'), () => invite(p.peerId), 'primary', t('Challenge this peer to Pong')),
          ]),
        )
      }
      if (incoming.size) {
        rows.push(el('div', { class: 'group-label', text: t('Invites') }))
        for (const [id, name] of incoming) {
          rows.push(
            el('div', { class: 'row' }, [
              el('span', { text: t('{name} invited you', { name }) }),
              el('span', { class: 'spacer' }),
              button(t('Accept'), () => acceptIncoming(id), 'primary'),
              button(t('Decline'), () => declineIncoming(id), 'ghost'),
            ]),
          )
        }
      }
      lobbyEl.replaceChildren(...rows)
    }

    // --- lobby actions ---
    const invite = (peerId: string) => {
      if (opp) return
      pendingOut = peerId
      sendTo(peerId, { t: 'invite' })
      setStatus(t('Waiting for {name} to accept...', { name: nameOf(peerId) }))
      renderLobby()
    }
    const cancelOutgoing = () => {
      if (!pendingOut) return
      sendTo(pendingOut, { t: 'cancel' })
      pendingOut = null
      setStatus('')
      renderLobby()
    }
    const acceptIncoming = (peerId: string) => {
      if (pendingOut) {
        sendTo(pendingOut, { t: 'cancel' })
        pendingOut = null
      }
      for (const id of incoming.keys()) if (id !== peerId) sendTo(id, { t: 'decline' })
      sendTo(peerId, { t: 'accept' })
      startGame(peerId, mySelf() < peerId)
    }
    const declineIncoming = (peerId: string) => {
      sendTo(peerId, { t: 'decline' })
      incoming.delete(peerId)
      renderLobby()
    }

    // --- match lifecycle ---
    const serve = (towardHost: boolean) => {
      ball.x = 0.5
      ball.y = 0.5
      const a = (Math.random() - 0.5) * 0.7
      ball.vx = (towardHost ? -1 : 1) * SERVE_SPEED * Math.cos(a)
      ball.vy = SERVE_SPEED * Math.sin(a)
    }
    const setScore = () => {
      const me = host ? sh : sg
      const them = host ? sg : sh
      const v = { me, name: oppName, them }
      scoreEl.textContent = !opp
        ? ''
        : !over
          ? t('You {me}, {name} {them}', v)
          : me > them
            ? t('You {me}, {name} {them}, you win 🏓', v)
            : t('You {me}, {name} {them}, you lose', v)
    }
    const startGame = (peerId: string, asHost: boolean) => {
      opp = peerId
      oppName = nameOf(peerId)
      host = asHost
      pendingOut = null
      incoming.clear()
      chatLog.replaceChildren()
      sh = 0
      sg = 0
      over = false
      playing = true
      myY = 0.5
      oppY = 0.5
      if (host) serve(Math.random() < 0.5)
      setStatus(host ? t('Playing vs {name}. You are the left (host) paddle.', { name: oppName }) : t('Playing vs {name}. You are the right paddle.', { name: oppName }))
      setScore()
      showView()
    }
    const resetMatch = () => {
      sh = 0
      sg = 0
      over = false
      playing = true
      chatLog.replaceChildren()
      if (host) serve(Math.random() < 0.5)
      setScore()
      showView()
    }
    const rematch = () => {
      if (!opp) return
      sendTo(opp, { t: 'rematch' })
      resetMatch()
    }
    const leaveGame = () => {
      if (opp) sendTo(opp, { t: 'bye' })
      endGame('')
    }
    const endGame = (msg: string) => {
      opp = null
      oppName = ''
      playing = false
      over = false
      setStatus(msg)
      showView()
    }

    // --- physics, on both sides; only the host counts points ---
    const wallBounce = () => {
      if (ball.y < BALL_R) {
        ball.y = BALL_R
        ball.vy = Math.abs(ball.vy)
      } else if (ball.y > 1 - BALL_R) {
        ball.y = 1 - BALL_R
        ball.vy = -Math.abs(ball.vy)
      }
    }
    const bounce = (center: number, dir: 1 | -1) => {
      const off = clamp((ball.y - center) / PADDLE_HALF, -1, 1)
      const speed = Math.min(MAX_SPEED, Math.hypot(ball.vx, ball.vy) * HIT_GAIN)
      const angle = off * 1.1
      ball.vx = dir * Math.abs(speed * Math.cos(angle))
      ball.vy = speed * Math.sin(angle)
    }
    const afterScore = (towardHost: boolean) => {
      if (sh >= WIN || sg >= WIN) {
        over = true
        playing = false
        showView()
      } else {
        serve(towardHost)
      }
      setScore()
    }
    // The guest's ball turns at the paddles too, between two states of the host: at the top speed it
    // would be a tenth of the board past its paddle before the next one said that it was hit.
    const step = (dt: number) => {
      const [left, right] = host ? [myY, oppY] : [oppY, myY]
      ball.x += ball.vx * dt
      ball.y += ball.vy * dt
      wallBounce()
      if (ball.vx < 0 && ball.x < PADDLE_X + BALL_R) {
        if (Math.abs(ball.y - left) < PADDLE_HALF + BALL_R) {
          ball.x = PADDLE_X + BALL_R
          bounce(left, 1)
        } else if (host && ball.x < -0.06) {
          sg += 1
          afterScore(true)
        }
      } else if (ball.vx > 0 && ball.x > 1 - PADDLE_X - BALL_R) {
        if (Math.abs(ball.y - right) < PADDLE_HALF + BALL_R) {
          ball.x = 1 - PADDLE_X - BALL_R
          bounce(right, -1)
        } else if (host && ball.x > 1.06) {
          sh += 1
          afterScore(false)
        }
      }
    }

    let palette = readPalette()
    const draw = () => {
      const W = canvas.width
      const H = canvas.height
      g.fillStyle = palette.bg
      g.fillRect(0, 0, W, H)
      g.strokeStyle = palette.line
      g.setLineDash([6, 10])
      g.beginPath()
      g.moveTo(W / 2, 0)
      g.lineTo(W / 2, H)
      g.stroke()
      g.setLineDash([])
      g.fillStyle = palette.fg
      const leftY = host ? myY : oppY
      const rightY = host ? oppY : myY
      const pw = 10
      const ph = PADDLE_HALF * 2 * H
      g.fillRect(PADDLE_X * W - pw / 2, leftY * H - ph / 2, pw, ph)
      g.fillRect((1 - PADDLE_X) * W - pw / 2, rightY * H - ph / 2, pw, ph)
      g.beginPath()
      g.arc(ball.x * W, ball.y * H, BALL_R * H, 0, Math.PI * 2)
      g.fill()
      if (over) {
        g.fillStyle = palette.dim
        g.font = '600 20px system-ui, sans-serif'
        g.textAlign = 'center'
        g.textBaseline = 'middle'
        g.fillText((host ? sh : sg) > (host ? sg : sh) ? t('You win 🏓') : t('You lose'), W / 2, H / 2)
        g.textAlign = 'start'
        g.textBaseline = 'alphabetic'
      }
    }

    // --- incoming game messages (all sessions route here) ---
    const onGame = (payload: unknown, from: string) => {
      const m = payload as Msg
      if (!m || typeof m !== 'object' || typeof (m as { t?: unknown }).t !== 'string') return
      switch (m.t) {
        case 'invite':
          if (pendingOut === from) {
            // mutual invite, so start immediately
            sendTo(from, { t: 'accept' })
            startGame(from, mySelf() < from)
          } else if (opp) {
            sendTo(from, { t: 'decline' }) // busy in a match
          } else {
            incoming.set(from, nameOf(from))
            renderLobby()
          }
          return
        case 'cancel':
          incoming.delete(from)
          if (!opp) renderLobby()
          return
        case 'accept':
          if (pendingOut === from) startGame(from, mySelf() < from)
          return
        case 'decline':
          if (pendingOut === from) {
            pendingOut = null
            setStatus(t('{name} declined.', { name: nameOf(from) }))
            renderLobby()
          }
          return
        case 'paddle':
          if (opp === from && playing) oppY = clamp(m.y, PADDLE_HALF, 1 - PADDLE_HALF)
          return
        case 'state':
          if (opp === from && !host) {
            if (!playing || over) {
              over = false
              playing = true
              showView()
            }
            ball.x = m.x
            ball.y = m.y
            ball.vx = m.vx
            ball.vy = m.vy
            sh = m.sh
            sg = m.sg
            if (sh >= WIN || sg >= WIN) {
              over = true
              playing = false
              showView()
            }
            setScore()
          }
          return
        case 'rematch':
          if (opp === from) resetMatch()
          return
        case 'chat':
          if (opp === from && typeof m.text === 'string') addChat(oppName, m.text.slice(0, CHAT_MAX))
          return
        case 'bye':
          if (opp === from) endGame(t('{name} left the game.', { name: oppName }))
          return
      }
    }
    // Subscribe on every current session; the poll picks up sessions that join later and
    // drops the ones that left.
    const gameSubs = new Map<RoomSession, () => void>()
    const syncHandlers = () => {
      const live = getAllSessions()
      for (const [s, off] of gameSubs) {
        if (live.includes(s)) continue
        off()
        gameSubs.delete(s)
      }
      for (const s of live) if (!gameSubs.has(s)) gameSubs.set(s, addGameHandler(s, onGame))
    }

    // --- controls, either pointer on the board or arrow keys and W/S when focused ---
    const pointerY = (clientY: number) => {
      const r = canvas.getBoundingClientRect()
      return clamp((clientY - r.top) / r.height, PADDLE_HALF, 1 - PADDLE_HALF)
    }
    const onPointer = (e: PointerEvent) => {
      myY = pointerY(e.clientY)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowUp' || e.key === 'w') myY = clamp(myY - 0.07, PADDLE_HALF, 1 - PADDLE_HALF)
      else if (e.key === 'ArrowDown' || e.key === 's') myY = clamp(myY + 0.07, PADDLE_HALF, 1 - PADDLE_HALF)
      else return
      e.preventDefault()
    }
    canvas.tabIndex = 0
    canvas.addEventListener('pointermove', onPointer)
    canvas.addEventListener('keydown', onKey)
    const onTheme = () => {
      palette = readPalette()
    }
    window.addEventListener('wt:theme', onTheme)

    // --- loop ---
    let last = performance.now()
    let netAcc = 0
    let sentY = -1
    const loop = (now: number) => {
      const dt = Math.min(0.045, (now - last) / 1000)
      last = now
      if (opp) {
        if (playing && !over) step(dt)
        draw()
        netAcc += dt
        // The host keeps sending the final state after the match ends. The guest learns the
        // match is over only from a state carrying the winning point, and the game channel
        // is best-effort and unordered, so one packet sent as play stops could be lost.
        if ((playing || (over && host)) && netAcc >= 0.045) {
          netAcc = 0
          if (myY !== sentY) {
            sendTo(opp, { t: 'paddle', y: myY })
            sentY = myY
          }
          if (host) sendTo(opp, { t: 'state', x: ball.x, y: ball.y, vx: ball.vx, vy: ball.vy, sh, sg })
        }
      }
      raf = requestAnimationFrame(loop)
    }

    // --- periodic re-sync of sessions and lobby, plus disconnect detection ---
    const tick = () => {
      syncHandlers()
      const peers = allPeers()
      if (opp && !peers.some((p) => p.peerId === opp)) {
        endGame(t('{name} disconnected.', { name: oppName }))
        return
      }
      if (pendingOut && !peers.some((p) => p.peerId === pendingOut)) {
        pendingOut = null
        setStatus('')
      }
      for (const id of [...incoming.keys()]) if (!peers.some((p) => p.peerId === id)) incoming.delete(id)
      if (!opp) renderLobby()
    }

    syncHandlers()
    renderLobby()
    showView()
    raf = requestAnimationFrame(loop)
    poll = window.setInterval(tick, 1000)

    detachers.set(container, () => {
      cancelAnimationFrame(raf)
      window.clearInterval(poll)
      canvas.removeEventListener('pointermove', onPointer)
      canvas.removeEventListener('keydown', onKey)
      window.removeEventListener('wt:theme', onTheme)
      if (opp) sendTo(opp, { t: 'bye' })
      else if (pendingOut) sendTo(pendingOut, { t: 'cancel' })
      for (const off of gameSubs.values()) off()
      gameSubs.clear()
    })
  },

  deactivate(container: HTMLElement) {
    detachers.get(container)?.()
    detachers.delete(container)
  },
}

export default tool
