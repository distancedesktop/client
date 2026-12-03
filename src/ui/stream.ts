import type { ConnectionConfig, DisplayInfo, ControlMessage } from '../types'
import { Transport, wtUrl, isValidFingerprint } from '../transport'
import { Decoder } from '../decoder'
import { InputController } from '../input'
import { el, debugLog, toast } from '../util'
import { StatsOverlay } from './stats'
import { appendFingerprint } from './sidebar'
import { icon, iconButton, type IconName } from './icons'

// Frame rate requested from the agent. Also used as the decoder's timestamp
// base, so the two must agree or presentation timestamps drift from real time.
const REQUESTED_FPS = 60

// Reconnect backoff: exponential with full jitter, capped.
const RECONNECT_BASE_MS = 500
const RECONNECT_CAP_MS = 15_000
const RECONNECT_MAX_ATTEMPTS = 8

const STATS_PREF = 'distance-stats'
const NO_FINGERPRINT = 'No fingerprint configured, and this connection is not marked as using a trusted certificate'
// Set once the user has captured the pointer; the capture hint is then redundant.
const INPUT_LEARNED = 'distance-input-learned'

// Bounds of the display arrangement map, in CSS pixels.
const MAP_W = 216
const MAP_H = 64

type ViewState = 'token' | 'connecting' | 'reconnecting' | 'ready' | 'streaming' | 'failed'
// Why the token gate is up: a fresh session, a first connect that failed, or
// reconnects that ran out.
type Gate = 'enter' | 'failed' | 'lost'

export interface StreamPanelCallbacks {
  onStatusChange: (status: string) => void
  onError: (message: string) => void
  onBack: () => void
  // Fired when the stored connection changed (e.g. a rotated fingerprint was
  // cached) so the sidebar can pick the new value up.
  onConfigChange: () => void
  onEdit?: () => void
  onShowLog?: () => void
}

export class StreamPanel {
  // Session controls. The sidebar mounts this inside the active connection row.
  readonly controls: HTMLElement
  private root: HTMLElement
  private config: ConnectionConfig
  private transport: Transport
  private decoder: Decoder
  private stats: StatsOverlay
  private input: InputController
  private canvas: HTMLCanvasElement

  private viewport: HTMLElement
  private notice: HTMLElement
  private hint: HTMLElement
  private stateLabel: HTMLElement
  private metaLabel: HTMLElement
  private body: HTMLElement
  private detail: HTMLElement | null = null
  private statsSwitch: HTMLInputElement | null = null
  private inputSwitch: HTMLInputElement | null = null
  private fullscreenSwitch: HTMLInputElement | null = null
  private tokenInput: HTMLInputElement | null = null

  private displays: DisplayInfo[] = []
  private selectedDisplayId = 0
  private streaming = false
  private inputEnabled = true
  private status = 'connecting'
  private lastError = ''
  private everConnected = false
  private live = false

  // The viewer token lives only in memory, never in storage or the log.
  // `tokenDraft` is the gate's field and survives failed attempts;
  // `sessionToken` is what connects use once the gate has been submitted.
  private tokenDraft = ''
  private sessionToken = ''
  private tokenShown = false
  private gate: Gate = 'enter'
  // Set once the session token has completed a connect. Only then may a drop
  // retry with it; before that a failure goes back to the gate.
  private authenticated = false

  private attempt = 0
  private reconnectTimer: number | undefined
  private connecting = false
  private destroyed = false

  private cbs: StreamPanelCallbacks
  private onFullscreen = () => this.syncFullscreen()
  private onPointerLock = () => {
    if (document.pointerLockElement === this.canvas) localStorage.setItem(INPUT_LEARNED, '1')
  }

  constructor(root: HTMLElement, config: ConnectionConfig, cbs: StreamPanelCallbacks, tokenDraft = '') {
    this.root = root
    this.config = config
    this.cbs = cbs
    this.tokenDraft = tokenDraft

    this.transport = new Transport()
    this.canvas = el('canvas') as HTMLCanvasElement
    this.decoder = new Decoder(this.canvas)
    this.stats = new StatsOverlay()
    this.input = new InputController((msg) => {
      if (this.inputEnabled) this.transport.send(msg)
    })

    this.transport.onMessage((msg: ControlMessage) => this.handleMessage(msg))
    this.transport.setVideoHandler((frame) => this.decoder.feedFrame(frame))
    this.transport.onStats((s) => {
      this.stats.update({ bitrate: s.bitrate, rtt: s.rtt, online: this.transport.connected })
    })
    this.decoder.onFps = (fps) => this.updateFps(fps)
    this.decoder.onFirstFrame = () => this.onFirstFrame()

    this.stateLabel = el('span', { class: 'session-state', 'aria-live': 'polite' })
    this.metaLabel = el('span', { class: 'session-meta' })
    this.body = el('div', { class: 'session-body' })
    this.controls = el('div', { class: 'session' }, [
      el('div', { class: 'session-line' }, [this.stateLabel, this.metaLabel]),
      this.body
    ])

    this.notice = el('div', { class: 'notice' })
    this.hint = el('div', { class: 'input-hint', 'aria-hidden': 'true', text: 'Click to control \u00b7 Esc to release' })
    this.viewport = el('div', { class: 'viewport' }, [
      this.canvas,
      this.stats.el,
      el('div', { class: 'progress', 'aria-hidden': 'true' }),
      this.notice,
      this.hint
    ])
    this.root.replaceChildren(this.viewport)
    document.addEventListener('fullscreenchange', this.onFullscreen)
    document.addEventListener('pointerlockchange', this.onPointerLock)

    this.updateToolbar()
    void this.connect()
  }

  rename(name: string): void {
    this.config.name = name
    this.syncStage()
  }

  // The gate's draft, for carrying into a session that replaces this one
  // before it ever connected (an address fix after a failed attempt).
  get gateDraft(): string {
    // A token that has already worked belongs to the old endpoint and must not
    // be prefilled (and potentially submitted) against a different one.
    return this.status === 'token' && !this.everConnected ? this.tokenDraft : ''
  }

  // Caret at the end of the draft, ready for a correction. False when no
  // gate is on screen.
  focusGate(): boolean {
    const input = this.tokenInput
    if (!input?.isConnected) return false
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
    return true
  }

  private setStatus(status: string): void {
    this.status = status
    this.cbs.onStatusChange(status)
    this.updateToolbar()
  }

  private viewState(): ViewState {
    if (this.streaming) return 'streaming'
    if (this.status === 'token') return 'token'
    if (this.status === 'connected') return 'ready'
    if (this.status === 'disconnected') return 'failed'
    return this.status === 'reconnecting' ? 'reconnecting' : 'connecting'
  }

  // Rebuilds the session controls and the stage notice for the current state.
  // FPS ticks only touch the meta label, so controls never get replaced under
  // the user's pointer while a stream runs.
  private updateToolbar(): void {
    this.renderControls()
    this.syncStage()
  }

  private renderControls(): void {
    const state = this.viewState()
    const nodes: Node[] = []
    this.detail = null
    this.statsSwitch = null
    this.inputSwitch = null
    this.fullscreenSwitch = null
    this.tokenInput = null
    let label = ''
    let meta = ''

    switch (state) {
      case 'token':
        label = this.gate === 'enter' ? 'Viewer token required' : this.gate === 'lost' ? 'Connection lost' : 'Couldn\u2019t connect'
        if (this.gate !== 'enter') {
          if (this.lastError) nodes.push(message(this.lastError))
          nodes.push(message(this.gateHelp(), 'session-help'))
        }
        nodes.push(this.tokenForm(false))
        break
      case 'connecting':
        label = 'Connecting\u2026'
        // A session's first connect runs from the gate. The field stays put
        // (read-only) so a failure lands back on it without a layout jump.
        nodes.push(this.authenticated ? actions(this.button('Cancel', () => this.cbs.onBack())) : this.tokenForm(true))
        break
      case 'reconnecting': {
        label = 'Reconnecting\u2026'
        meta = `${this.attempt}/${RECONNECT_MAX_ATTEMPTS}`
        if (this.lastError) nodes.push(message(this.lastError))
        const now = this.button('Retry now', () => this.retry())
        now.disabled = this.connecting
        nodes.push(actions(now, this.button('Cancel', () => this.cbs.onBack(), 'btn btn-ghost')))
        break
      }
      case 'ready':
        label = 'Connected'
        if (this.displays.length === 0) {
          nodes.push(message('Waiting for displays\u2026'))
          nodes.push(actions(this.button('Disconnect', () => this.cbs.onBack(), 'btn btn-ghost')))
          break
        }
        if (this.displays.length > 1) nodes.push(this.displayMap())
        this.detail = message(this.describeDisplay(this.selectedDisplayId))
        nodes.push(this.detail)
        nodes.push(actions(
          this.button('Start stream', () => this.startStream(), 'btn btn-primary', 'play'),
          this.button('Disconnect', () => this.cbs.onBack(), 'btn btn-ghost')
        ))
        break
      case 'streaming': {
        label = this.live ? 'Streaming' : 'Starting\u2026'
        meta = this.live ? `${this.decoder.currentFps} fps` : ''
        nodes.push(message(this.describeDisplay(this.selectedDisplayId)))
        nodes.push(this.inputToggle())
        const [statsRow, statsBox] = switchRow('Stats overlay', this.stats.isVisible, on => this.setStatsVisible(on))
        statsRow.title = 'Frame rate, latency and bitrate over the stream (`)'
        this.statsSwitch = statsBox
        const [fsRow, fsBox] = switchRow('Fullscreen', document.fullscreenElement !== null, on => this.setFullscreen(on))
        this.fullscreenSwitch = fsBox
        nodes.push(statsRow, fsRow)
        nodes.push(actions(
          this.button('Stop', () => this.stopStream(), 'btn', 'stop'),
          this.button('Disconnect', () => this.cbs.onBack(), 'btn btn-ghost')
        ))
        break
      }
      case 'failed': {
        label = this.everConnected ? 'Connection lost' : 'Couldn\u2019t connect'
        if (this.lastError) nodes.push(message(this.lastError))
        const fix = this.lastError === NO_FINGERPRINT && this.cbs.onEdit
          ? this.button('Add fingerprint', () => this.cbs.onEdit?.(), 'btn btn-primary')
          : this.button('Reconnect', () => this.retry(), 'btn btn-primary')
        const row = actions(fix)
        if (this.cbs.onShowLog) row.append(this.button('Log', () => this.cbs.onShowLog?.(), 'btn btn-ghost'))
        row.append(this.button('Close', () => this.cbs.onBack(), 'btn btn-ghost'))
        nodes.push(row)
        break
      }
    }

    const hadFocus = this.body.contains(document.activeElement)
    const idle = !document.activeElement || document.activeElement === document.body
    this.stateLabel.textContent = label
    this.metaLabel.textContent = meta
    this.controls.dataset.state = state
    this.controls.dataset.gate = state === 'token' ? this.gate : ''
    this.body.replaceChildren(...nodes)
    // The control that was used is usually gone; land on the next action. The
    // token field also takes focus when nothing else holds it.
    if (this.tokenInput && (hadFocus || idle)) this.focusGate()
    else if (hadFocus) this.body.querySelector<HTMLElement>('.session-actions .btn-primary, .session-actions .btn')?.focus()
  }

  private gateHelp(): string {
    if (this.gate === 'lost') return `Gave up after ${this.attempt} attempts. Check the viewer token and the agent.`
    // Browsers report a refused token exactly like any other failed handshake.
    return `Check the viewer token, host, port and ${this.config.trustedCert ? 'certificate' : 'certificate fingerprint'}.`
  }

  // Connect-time token gate. Submitting only stores the token in memory for
  // this session; it is never saved with the host.
  private tokenForm(busy: boolean): HTMLElement {
    const id = `token-${this.config.id}`
    const input = el('input', {
      type: this.tokenShown ? 'text' : 'password',
      id,
      class: 'mono',
      placeholder: 'Viewer token',
      'aria-label': 'Viewer token',
      'aria-describedby': `${id}-err ${id}-hint`,
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false'
    })
    input.value = this.tokenDraft
    input.readOnly = busy
    const error = el('p', { class: 'field-error', id: `${id}-err`, role: 'alert' })
    input.addEventListener('input', () => {
      this.tokenDraft = input.value
      error.textContent = ''
      input.removeAttribute('aria-invalid')
    })

    const reveal = iconButton(this.tokenShown ? 'eyeOff' : 'eye', this.tokenShown ? 'Hide token' : 'Show token', 'reveal')
    reveal.addEventListener('click', () => {
      this.tokenShown = !this.tokenShown
      input.type = this.tokenShown ? 'text' : 'password'
      reveal.replaceChildren(icon(this.tokenShown ? 'eyeOff' : 'eye'))
      reveal.setAttribute('aria-label', this.tokenShown ? 'Hide token' : 'Show token')
      reveal.title = reveal.getAttribute('aria-label') ?? ''
    })

    const submit = el('button', { type: 'submit', class: 'btn btn-primary', text: this.gate === 'lost' ? 'Reconnect' : 'Connect' })
    submit.disabled = busy
    const row = actions(submit)
    if (!busy && this.gate !== 'enter' && this.cbs.onShowLog) row.append(this.button('Log', () => this.cbs.onShowLog?.(), 'btn btn-ghost'))
    row.append(this.button(busy || this.gate === 'enter' ? 'Cancel' : 'Close', () => this.cbs.onBack(), 'btn btn-ghost'))

    const form = el('form', { class: 'token-form', novalidate: '' }, [
      el('div', { class: 'with-action' }, [input, reveal]),
      error,
      el('p', { class: 'session-help', id: `${id}-hint` }, [el('code', { text: 'distance-agent --print-token' })]),
      row
    ])
    form.addEventListener('submit', (e) => {
      e.preventDefault()
      if (busy) return
      if (!input.value.trim()) {
        error.textContent = 'Enter the viewer token'
        input.setAttribute('aria-invalid', 'true')
        input.focus()
        return
      }
      this.submitToken(input.value)
    })
    this.tokenInput = input
    return form
  }

  private submitToken(draft: string): void {
    if (this.destroyed || this.connecting) return
    this.tokenDraft = draft
    this.sessionToken = draft.trim()
    this.lastError = ''
    this.attempt = 0
    void this.connect()
  }

  // Back to the gate with the draft intact, so a typo is fixed, not retyped.
  private askToken(gate: Gate): void {
    this.gate = gate
    this.authenticated = false
    this.sessionToken = ''
    this.setStatus('token')
  }

  private syncStage(): void {
    const state = this.viewState()
    const { name, host, port } = this.config
    let title = ''
    let detail = ''
    let help = ''
    switch (state) {
      case 'token':
        title = this.gate === 'enter' ? `Enter the viewer token for ${name}`
          : this.gate === 'lost' ? `Lost connection to ${name}` : `Couldn\u2019t connect to ${name}`
        detail = this.gate === 'enter' ? 'It is kept in memory for this session and never saved.' : this.lastError
        if (this.gate !== 'enter') help = this.gateHelp()
        break
      case 'connecting':
        title = `Connecting to ${name}`
        detail = `${host}:${port}`
        break
      case 'reconnecting':
        title = `Reconnecting to ${name}`
        detail = [`Attempt ${this.attempt} of ${RECONNECT_MAX_ATTEMPTS}`, this.lastError].filter(Boolean).join(' \u00b7 ')
        break
      case 'ready':
        title = `Connected to ${name}`
        detail = this.displays.length ? 'Not streaming' : 'Waiting for displays\u2026'
        break
      case 'streaming':
        if (!this.live) title = 'Starting stream\u2026'
        break
      case 'failed':
        title = this.everConnected ? `Lost connection to ${name}` : `Couldn\u2019t connect to ${name}`
        detail = this.lastError
        break
    }
    const plate = el('div', { class: 'notice-plate' }, [el('p', { class: 'notice-title', text: title })])
    for (const line of [detail, help]) if (line) plate.append(el('p', { class: 'notice-detail', text: line }))
    this.notice.replaceChildren(plate)
    this.notice.hidden = !title
    this.viewport.dataset.state = state
    this.viewport.classList.toggle('live', this.streaming && this.live)
    this.viewport.classList.toggle('busy', state === 'connecting' || state === 'reconnecting' || (state === 'streaming' && !this.live))
  }

  private onFirstFrame(): void {
    this.live = true
    if (localStorage.getItem(STATS_PREF) !== '0') this.stats.show()
    if (this.statsSwitch) this.statsSwitch.checked = this.stats.isVisible
    this.stateLabel.textContent = 'Streaming'
    this.syncStage()
    if (this.inputEnabled) this.showHint()
  }

  private showHint(): void {
    if (localStorage.getItem(INPUT_LEARNED)) return
    this.hint.classList.remove('show')
    void this.hint.offsetWidth
    this.hint.classList.add('show')
  }

  private updateFps(fps: number): void {
    this.stats.update({ fps })
    if (!this.streaming) return
    this.metaLabel.textContent = `${fps} fps`
  }

  // Agent display ids are opaque (CGDirectDisplayIDs on macOS), so displays
  // are numbered by position: left to right, then top to bottom.
  private displayNumber(id: number): number {
    const order = this.displaysOverlap() ? this.displays : [...this.displays].sort((a, b) => a.x - b.x || a.y - b.y)
    return order.findIndex(d => d.id === id) + 1
  }

  // Mirrored or unpositioned displays cannot be drawn at their arrangement.
  private displaysOverlap(): boolean {
    return this.displays.some((a, i) => this.displays.some((b, j) =>
      i < j && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height))
  }

  private describeDisplay(id: number): string {
    const d = this.displays.find(x => x.id === id)
    if (!d) return ''
    const size = `${d.width} \u00d7 ${d.height}`
    const hz = d.refresh_rate ? ` \u00b7 ${Math.round(d.refresh_rate)} Hz` : ''
    return this.displays.length > 1 ? `Display ${this.displayNumber(id)} \u00b7 ${size}${hz}` : `${size}${hz}`
  }

  // Displays drawn at their reported arrangement, so "the left monitor" is
  // picked by position rather than by resolution. Falls back to a row when the
  // agent reports overlapping (mirrored or unpositioned) displays.
  private displayMap(): HTMLElement {
    const overlaps = this.displaysOverlap()
    let offset = 0
    const rects = this.displays.map(d => {
      if (!overlaps) return { d, x: d.x, y: d.y }
      const r = { d, x: offset, y: 0 }
      offset += d.width
      return r
    })
    const minX = Math.min(...rects.map(r => r.x))
    const minY = Math.min(...rects.map(r => r.y))
    const spanX = Math.max(...rects.map(r => r.x + r.d.width)) - minX
    const spanY = Math.max(...rects.map(r => r.y + r.d.height)) - minY
    const coarse = window.matchMedia('(pointer: coarse)').matches
    const scale = Math.min(MAP_W / spanX, (coarse ? MAP_H * 1.5 : MAP_H) / spanY)

    const map = el('div', { class: 'display-map', role: 'radiogroup', 'aria-label': 'Display' })
    map.style.width = `${Math.round(spanX * scale)}px`
    map.style.height = `${Math.round(spanY * scale)}px`
    const group = `display-${this.config.id}`
    rects.forEach(({ d, x, y }) => {
      const n = this.displayNumber(d.id)
      const radio = el('input', {
        type: 'radio',
        name: group,
        value: String(d.id),
        'aria-label': `Display ${n}, ${d.width} by ${d.height}`
      })
      radio.checked = d.id === this.selectedDisplayId
      radio.addEventListener('change', () => {
        this.selectedDisplayId = d.id
        if (this.detail) this.detail.textContent = this.describeDisplay(d.id)
      })
      const tile = el('label', { class: 'display-tile' }, [radio, el('span', { text: String(n) })])
      Object.assign(tile.style, {
        left: `${(x - minX) * scale}px`,
        top: `${(y - minY) * scale}px`,
        width: `${d.width * scale}px`,
        height: `${d.height * scale}px`
      })
      tile.addEventListener('dblclick', () => this.startStream())
      map.append(tile)
    })
    map.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return
      e.preventDefault()
      this.startStream()
    })
    return map
  }

  private button(label: string, onClick: () => void, cls = 'btn', iconName?: IconName): HTMLButtonElement {
    const btn = el('button', { type: 'button', class: cls })
    if (iconName) btn.append(icon(iconName))
    btn.append(label)
    btn.addEventListener('click', onClick)
    return btn
  }

  private inputToggle(): HTMLElement {
    const [row, box] = switchRow('Control input', this.inputEnabled, on => this.setInputEnabled(on))
    row.title = 'Send mouse and keyboard to the remote desktop (stream owner only)'
    this.inputSwitch = box
    return row
  }

  private setInputEnabled(on: boolean): void {
    this.inputEnabled = on
    if (on) {
      this.input.attach(this.canvas)
      if (this.live) this.showHint()
    } else {
      this.input.detach()
    }
    // Synced in place: rebuilding would pull keyboard focus off the switch.
    if (this.inputSwitch) this.inputSwitch.checked = on
  }

  private setStatsVisible(on: boolean): void {
    this.stats.setVisible(on)
    localStorage.setItem(STATS_PREF, on ? '1' : '0')
    if (this.statsSwitch) this.statsSwitch.checked = on
  }

  toggleStats(): void {
    this.setStatsVisible(!this.stats.isVisible)
  }

  private setFullscreen(on: boolean): void {
    if (!on) {
      if (document.fullscreenElement) void document.exitFullscreen()
      return
    }
    if (!document.documentElement.requestFullscreen) {
      toast('Fullscreen is not available here', 'err')
      this.syncFullscreen()
      return
    }
    document.documentElement.requestFullscreen().catch(() => {
      toast('Fullscreen is not available here', 'err')
      this.syncFullscreen()
    })
  }

  private syncFullscreen(): void {
    if (this.fullscreenSwitch) this.fullscreenSwitch.checked = document.fullscreenElement !== null
  }

  private async connect(): Promise<void> {
    if (this.destroyed || this.connecting || this.reconnectTimer !== undefined) return
    const fingerprints = this.activeFingerprints()
    if (fingerprints.length === 0 && !this.config.trustedCert) {
      this.fail(NO_FINGERPRINT)
      return
    }
    // Nothing touches the network until the gate has supplied a token.
    if (!this.sessionToken) {
      this.askToken(this.gate)
      return
    }

    this.connecting = true
    this.setStatus(this.attempt > 0 ? 'reconnecting' : 'connecting')
    const url = wtUrl(this.config.host, this.config.port, this.sessionToken)
    debugLog('Connecting to', wtUrl(this.config.host, this.config.port), fingerprints.length ? `(${fingerprints.length} pinned fingerprint(s))` : '(trusted certificate)')
    try {
      await this.transport.connect({ url, fingerprints })
      this.connecting = false
      if (this.destroyed) {
        this.transport.close()
        return
      }
      this.attempt = 0
      this.lastError = ''
      this.everConnected = true
      this.authenticated = true
      // Revealing helps fix a typo; it must not outlast the token working, or
      // a later gate (possibly auto-revealed, unattended) shows it in clear.
      this.tokenShown = false
      this.setStatus('connected')
      // The agent pushes `displays` unprompted right after connecting; this
      // request is a fallback for agents that do not (or when the push failed).
      this.transport.listDisplays()
    } catch (e) {
      this.connecting = false
      if (this.destroyed) return
      const msg = `Connection failed: ${redactToken((e as Error).message)}`
      debugLog(msg)
      if (this.authenticated) {
        this.scheduleReconnect(msg)
        return
      }
      // A token that has never worked is not worth retrying on a timer: a
      // refusal looks like any other failed handshake, so the user decides.
      this.transport.close()
      this.lastError = msg.replace(/^Connection failed: /, '')
      this.cbs.onError(msg)
      this.askToken('failed')
    }
  }

  // Skips the remaining backoff (or starts over after giving up) through the
  // same connect path the timer uses.
  retry(): void {
    if (this.destroyed || this.connecting) return
    if (this.reconnectTimer !== undefined) window.clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    this.attempt = 0
    this.lastError = ''
    void this.connect()
  }

  private fail(message: string): void {
    this.lastError = message
    this.cbs.onError(message)
    this.setStatus('disconnected')
  }

  // Pinned hashes for this connection. Empty means "let the browser validate
  // the certificate normally" — the agent run with --cert/--key, or behind a
  // reverse proxy, has no cert manager and no fingerprint to pin.
  private activeFingerprints(): string[] {
    if (this.config.trustedCert) return []
    return this.config.fingerprints.filter(isValidFingerprint)
  }

  // Idempotent: `wt.closed` rejecting and the failed `connect()` await both
  // report the same drop, so only the first one gets to arm a timer.
  private scheduleReconnect(reason: string): void {
    if (this.destroyed || this.connecting || this.reconnectTimer !== undefined) return
    this.transport.close()
    this.decoder.reset()
    this.live = false
    if (this.streaming) {
      this.streaming = false
      this.input.detach()
    }
    this.displays = []
    this.lastError = reason.replace(/^Connection failed: /, '')

    if (this.attempt >= RECONNECT_MAX_ATTEMPTS) {
      debugLog('Giving up after', this.attempt, 'reconnect attempts')
      this.cbs.onError(`${reason}; gave up after ${this.attempt} reconnect attempts`)
      this.askToken('lost')
      return
    }

    // Exponential backoff with full jitter.
    const ceiling = Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * 2 ** this.attempt)
    const delay = Math.round(Math.random() * ceiling)
    this.attempt++
    debugLog(`Reconnecting in ${delay}ms (attempt ${this.attempt}/${RECONNECT_MAX_ATTEMPTS})`)
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = undefined
      void this.connect()
    }, delay)
    this.setStatus('reconnecting')
  }

  private handleMessage(msg: ControlMessage): void {
    debugLog('Control message:', msg.type)
    switch (msg.type) {
      case 'displays':
        this.displays = msg.displays
        if (msg.displays.length > 0 && !this.displays.some(d => d.id === this.selectedDisplayId)) {
          this.selectedDisplayId = msg.displays[0].id
        }
        this.updateToolbar()
        break
      case 'started':
        this.streaming = true
        this.stats.update({ width: msg.width, height: msg.height })
        this.setStatus('streaming')
        this.setInputEnabled(this.inputEnabled)
        break
      case 'stopped':
        this.streaming = false
        this.live = false
        this.displays = []
        this.decoder.reset()
        this.input.detach()
        this.setStatus('connected')
        // Ask for displays again so the panel returns to a usable state.
        this.transport.listDisplays()
        break
      case 'stream-ended':
        this.scheduleReconnect('Session ended')
        break
      case 'error':
        this.handleError(msg.message)
        break
      case 'fingerprint-refresh':
        this.cacheFingerprint(msg.fingerprint)
        break
      case 'pong':
        // Server-side `ping` is unimplemented; kept for protocol completeness.
        debugLog('pong', msg.t)
        break
    }
  }

  // The agent answers any message it does not know with
  // `{"type":"error","message":"unknown type: <t>"}`. That is a protocol
  // capability gap, not a session failure, so it must never tear the panel down.
  private handleError(message: string): void {
    const unknown = /^unknown type: /.test(message)
    if (!unknown) {
      this.cbs.onError(message)
      toast(`Agent: ${message}`, 'err')
      return
    }
    debugLog('Agent does not support this message:', message)
    if (message === 'unknown type: input' && this.inputEnabled) {
      // Every forwarded event would bounce back as an error; stop sending.
      this.setInputEnabled(false)
      toast('The agent has no input handler, so Control input is off', 'info')
    }
  }

  // Cache a rotated fingerprint so the next connect still validates. The agent
  // pushes this unconditionally at connect time, and broadcasts it on rotation
  // to sessions attached to a live stream.
  private cacheFingerprint(fingerprint: string): void {
    if (!isValidFingerprint(fingerprint)) {
      debugLog('Ignoring malformed fingerprint push:', fingerprint)
      return
    }
    const result = appendFingerprint(this.config.id, fingerprint)
    if (!result.changed) return
    this.config.fingerprints = result.fingerprints
    this.cbs.onConfigChange()
    debugLog('Cached agent fingerprint:', fingerprint)
    toast('Agent certificate fingerprint cached', 'ok')
  }

  private startStream(): void {
    this.live = false
    this.decoder.configure('h264', undefined, undefined, REQUESTED_FPS)
    this.transport.start(this.selectedDisplayId, { fps: REQUESTED_FPS })
  }

  private stopStream(): void {
    this.transport.stop()
    this.streaming = false
    this.live = false
    this.decoder.reset()
    this.input.detach()
    this.updateToolbar()
  }

  destroy(): void {
    this.destroyed = true
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    document.removeEventListener('fullscreenchange', this.onFullscreen)
    document.removeEventListener('pointerlockchange', this.onPointerLock)
    this.tokenDraft = ''
    this.sessionToken = ''
    this.input.detach()
    this.transport.close()
    this.decoder.close()
    this.root.innerHTML = ''
    this.controls.replaceChildren()
  }
}

// Browsers can echo the connect URL in an error (an invalid one, say); its
// token query must reach neither the log nor the screen.
function redactToken(text: string): string {
  return text.replace(/([?&]token=)[^&#\s'"]*/gi, '$1[redacted]')
}

function message(text: string, cls = 'session-msg'): HTMLElement {
  return el('p', { class: cls, text })
}

function actions(...buttons: HTMLElement[]): HTMLElement {
  return el('div', { class: 'session-actions' }, buttons)
}

function switchRow(label: string, checked: boolean, onChange: (on: boolean) => void): [HTMLElement, HTMLInputElement] {
  const box = el('input', { type: 'checkbox', role: 'switch', class: 'switch' })
  box.checked = checked
  box.addEventListener('change', () => onChange(box.checked))
  const row = el('label', { class: 'switch-row' }, [el('span', { class: 'switch-label', text: label }), box])
  return [row, box]
}
