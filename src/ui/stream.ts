import type { ConnectionConfig, DisplayInfo, ControlMessage, InputMessage } from '../types'
import { Transport, wtUrl, isValidFingerprint, normalizeFingerprint } from '../transport'
import { Decoder } from '../decoder'
import { InputController } from '../input'
import { el, debugLog, toast } from '../util'
import { appendFingerprint, DEFAULT_AUTH_PORT, DEFAULT_FINGERPRINT_PORT, thumbnails } from '../store'
import { loadIdentity, type IdentityKeyMaterial } from '../pairing/identity'
import { AgentAuthenticationError, AgentHttpError, FetchPairingEndpoints, authenticateAgent, defaultClientName, pairWithAgent } from '../pairing/protocol'
import { LocalStoragePairingStore, type PairedAgent } from '../pairing/store'
import { bitrateBps, loadSettings, type Settings, type StatsMode } from '../settings'
import { StatsOverlay } from './stats'
import { ConnectionHealth, poorMetric } from './health'
import { icon, iconButton } from './icons'
import { button, kbds, thumb } from './controls'
import { DisplayPicker, displayNumber, displaySize } from './displays'
import { SessionMenu } from './session-menu'
import { SHORTCUTS, chord } from './shortcuts'
import { pill, type Command } from './palette'

// Reconnect backoff: exponential with full jitter, capped.
const RECONNECT_BASE_MS = 500
const RECONNECT_CAP_MS = 15_000
const RECONNECT_MAX_ATTEMPTS = 8

const NO_FINGERPRINT = 'No certificate pin is stored for this computer yet. Pair it first.'
// Set once the user has captured the pointer; the capture hint is then redundant.
const INPUT_LEARNED = 'distance-input-learned'

// How long the toolbar stays after the pointer leaves it.
const TOOLBAR_IDLE_MS = 2500

type ViewState = 'pairing' | 'connecting' | 'reconnecting' | 'streaming' | 'halted' | 'failed'
// Why the pairing gate is up: first pairing, a failed pairing attempt, or a
// revoked/unknown device that must pair again.
type Gate = 'enter' | 'failed' | 'again'

export interface StreamPanelCallbacks {
  onStatusChange: (status: string) => void
  onError: (message: string) => void
  onBack: () => void
  // Fired when the stored connection changed (e.g. a rotated fingerprint was
  // cached) so the home view can pick the new value up.
  onConfigChange: () => void
  // Whether a connect worked, for the "last connected" line on home.
  onOutcome?: (ok: boolean) => void
  onEdit?: () => void
  onShowLog?: () => void
  onCommands?: () => void
}

export class StreamPanel {
  private root: HTMLElement
  private config: ConnectionConfig
  private transport: Transport
  private decoder: Decoder
  private stats: StatsOverlay
  private input: InputController
  private canvas: HTMLCanvasElement
  private health = new ConnectionHealth()
  private menu: SessionMenu
  private picker: DisplayPicker

  private stage: HTMLElement
  private ghost: HTMLImageElement
  private center: HTMLElement
  private toolbar: HTMLElement
  private nameEl: HTMLElement
  private displaysBtn: HTMLButtonElement
  private fsBtn: HTMLButtonElement
  private moreBtn: HTMLButtonElement
  private pullTab: HTMLButtonElement
  private warn: HTMLElement
  private hint: HTMLElement
  private announce: HTMLElement
  private pairingInput: HTMLInputElement | null = null
  private countdown: HTMLElement | null = null
  private panelTitle: HTMLElement | null = null
  private retryBtn: HTMLButtonElement | null = null
  private panelKey = ''

  // This session's copy of the client defaults; changing it never touches them.
  prefs: Settings
  displays: DisplayInfo[] = []
  selectedDisplayId = 0
  inputUnsupported = false
  private displaysKnown = false
  private streaming = false
  // A `start` has been sent and its `started` has not arrived.
  private starting = false
  // A display switch or settings change is restarting a stream that was live.
  private switching = false
  // `stop`s sent by a restart, whose `stopped` replies are expected.
  private pendingStops = 0
  // Connected but not streaming, and not about to: no displays, the agent
  // stopped the stream, or it refused to start one.
  private halt: { title: string, detail: string, resume: boolean } | null = null
  private inputOn = false
  private status = 'connecting'
  private lastError = ''
  private everConnected = false
  private live = false
  private everLive = false
  private liveSince = 0
  private mediaPtsBase = 0
  private mediaAtBase = 0
  private mediaLagMs = 0
  private keysLocked = false

  // Pairing metadata is public (agent key and certificate pin). The client's
  // private Ed25519 identity stays in non-extractable WebCrypto storage.
  private pairingStore = new LocalStoragePairingStore()
  private identity: IdentityKeyMaterial | null = null
  private paired: PairedAgent | undefined
  private pairingDraft = ''
  private pairingShown = false
  private pairingBusy = false
  private gate: Gate = 'enter'
  // Tickets are short-lived and single-use. They live only in memory and every
  // WebTransport attempt authenticates again for a fresh one.
  private sessionTicket = ''
  // Set once a ticket has completed a connect. Only then may a drop retry
  // automatically; before that a failure is shown as a first-connect failure.
  private authenticated = false

  private attempt = 0
  private reconnectTimer: number | undefined
  private reconnectAt = 0
  private connecting = false
  private destroyed = false
  private toolbarTimer: number | undefined
  private countdownTimer: number | undefined

  private cbs: StreamPanelCallbacks
  private onFullscreen = () => this.syncFullscreen()
  private onPointerLock = () => {
    if (document.pointerLockElement === this.canvas) {
      localStorage.setItem(INPUT_LEARNED, '1')
      this.hint.classList.remove('show')
      this.menu.close(false)
      this.picker.pop.close(false)
      this.hideToolbar(true)
    }
    // After InputController's own lock request, which would otherwise replace this one.
    window.setTimeout(() => this.applyKeyboardLock(), 0)
  }
  private onResize = () => this.applyScaling()
  private onMove = (e: PointerEvent) => this.onPointerMove(e)

  constructor(root: HTMLElement, config: ConnectionConfig, cbs: StreamPanelCallbacks) {
    this.root = root
    this.config = config
    this.cbs = cbs
    this.prefs = loadSettings()

    this.transport = new Transport()
    this.canvas = el('canvas') as HTMLCanvasElement
    this.decoder = new Decoder(this.canvas)
    this.stats = new StatsOverlay()
    this.stats.setMode(this.prefs.stats)
    this.input = new InputController((msg) => this.forwardInput(msg))

    this.transport.onMessage((msg: ControlMessage) => this.handleMessage(msg))
    this.transport.setVideoHandler((frame) => {
      this.observeMedia(frame.timestampMs)
      this.decoder.feedFrame(frame)
    })
    this.transport.onStats((s) => {
      this.stats.update({ bitrate: s.bitrate, rtt: s.rtt, rxBytes: s.rxBytes })
      this.checkHealth()
    })
    this.decoder.onFps = (fps) => this.updateFps(fps)
    this.decoder.onFirstFrame = () => this.onFirstFrame()

    this.menu = new SessionMenu(this)
    this.picker = new DisplayPicker(this)

    const thumbSrc = thumbnails.get(config.id)
    this.ghost = el('img', { class: 'ghost', alt: '' })
    if (thumbSrc) this.ghost.src = thumbSrc
    else this.ghost.hidden = true
    this.stage = el('div', { class: 'stage' }, [this.ghost, this.canvas])

    this.nameEl = el('span', { class: 'tb-name', text: config.name })
    this.displaysBtn = iconButton('monitor', 'Displays', 'tb-stream')
    this.displaysBtn.setAttribute('aria-haspopup', 'dialog')
    this.displaysBtn.setAttribute('aria-expanded', 'false')
    this.displaysBtn.addEventListener('click', () => {
      if (this.picker.isOpen) this.picker.pop.close()
      else {
        this.menu.close(false)
        this.picker.open(this.displaysBtn)
      }
    })
    this.fsBtn = iconButton('expand', 'Fullscreen', 'tb-stream')
    this.fsBtn.setAttribute('aria-pressed', 'false')
    this.fsBtn.addEventListener('click', () => this.toggleFullscreen())
    this.moreBtn = iconButton('more', 'Session menu', 'tb-stream')
    this.moreBtn.setAttribute('aria-haspopup', 'dialog')
    this.moreBtn.setAttribute('aria-expanded', 'false')
    this.moreBtn.addEventListener('click', () => {
      if (this.menu.isOpen) this.menu.close()
      else this.openMenu()
    })
    const close = iconButton('close', 'Disconnect')
    close.addEventListener('click', () => this.cbs.onBack())
    const items = [this.nameEl, this.displaysBtn, divider(), this.fsBtn, divider(), this.moreBtn, close]
    items.forEach((n, i) => n.style.setProperty('--i', String(items.length - 1 - i)))
    this.toolbar = el('div', { class: 'tb', role: 'toolbar', 'aria-label': `${config.name} session` }, items)
    this.toolbar.addEventListener('focusout', () => this.armToolbarHide())
    this.toolbar.addEventListener('pointerleave', () => this.armToolbarHide())

    // The hidden toolbar's handle. Hovering it brings the toolbar back;
    // activating it also moves focus there.
    this.pullTab = el('button', { type: 'button', class: 'pull-tab', 'aria-label': 'Show toolbar', title: 'Show toolbar' }, [el('i')])
    this.pullTab.inert = true
    this.pullTab.addEventListener('pointerenter', () => this.showToolbar())
    this.pullTab.addEventListener('click', () => {
      this.showToolbar()
      this.displaysBtn.focus()
    })

    this.warn = el('div', { class: 'warn', role: 'status' })
    this.hint = el('div', { class: 'input-hint', 'aria-hidden': 'true' }, ['Click to control', ...kbds('Esc'), 'to release'])
    this.center = el('div', { class: 'center' })
    this.announce = el('div', { class: 'sr-only', 'aria-live': 'polite' })

    this.root.className = 'session'
    this.root.replaceChildren(
      this.stage,
      el('div', { class: 'progress top', 'aria-hidden': 'true' }),
      this.stats.el,
      this.warn,
      this.hint,
      this.center,
      this.pullTab,
      this.toolbar,
      this.menu.pop.el,
      this.picker.pop.el,
      this.announce
    )
    this.root.addEventListener('pointermove', this.onMove, { passive: true })
    document.addEventListener('fullscreenchange', this.onFullscreen)
    document.addEventListener('pointerlockchange', this.onPointerLock)
    window.addEventListener('resize', this.onResize)

    this.applyScaling()
    this.render()
    void this.connect()
  }

  // Called synchronously from the click or form submit that opened a
  // session. Already-paired computers no longer pass through a submit handler,
  // so their Start in fullscreen preference is applied here while the browser
  // still treats the call as user activation.
  startFullscreenForPairedSession(): void {
    if (!this.prefs.startFullscreen || this.everConnected || document.fullscreenElement) return
    if (!this.pairingStore.get(this.config.id)) return
    this.setFullscreen(true, true)
  }

  get name(): string {
    return this.config.name
  }

  get statsMode(): StatsMode {
    return this.stats.current
  }

  get isFullscreen(): boolean {
    return document.fullscreenElement !== null
  }

  get canSendKeys(): boolean {
    return this.streaming && !this.inputUnsupported && this.prefs.keyboard
  }

  rename(name: string): void {
    this.config.name = name
    this.nameEl.textContent = name
    this.panelKey = ''
    this.render()
  }

  // Caret at the end of the draft, ready for a correction. False when no
  // gate is on screen.
  focusGate(): boolean {
    const input = this.pairingInput
    if (!input?.isConnected) return false
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
    return true
  }

  private setStatus(status: string): void {
    this.status = status
    this.cbs.onStatusChange(status)
    this.render()
  }

  private viewState(): ViewState {
    if (this.status === 'pairing') return 'pairing'
    if (this.status === 'disconnected') return 'failed'
    if (this.status === 'reconnecting') return 'reconnecting'
    if (this.status === 'connecting') return 'connecting'
    if (this.live || (this.switching && this.everLive)) return 'streaming'
    return this.halt ? 'halted' : 'connecting'
  }

  // Syncs the stage, toolbar and centred panel to the session state. Frame
  // and stats ticks never come through here, so nothing is rebuilt under the
  // pointer while a stream runs.
  private render(): void {
    const state = this.viewState()
    const prev = this.root.dataset.state
    this.root.dataset.state = state
    this.root.dataset.gate = state === 'pairing' ? this.gate : ''
    this.root.dataset.everLive = String(this.everLive)
    this.root.toggleAttribute('data-switching', this.switching && state === 'streaming')
    if (state !== 'streaming') {
      this.menu.close(false)
      this.picker.pop.close(false)
      this.warn.dataset.show = 'false'
      this.showToolbar(false)
    } else if (prev !== 'streaming') {
      this.showToolbar()
    }
    this.picker.refresh()
    this.menu.refresh()
    this.renderPanel()
    // Updated in place, so a reconnect attempt or the step from connecting to
    // starting does not replay the panel's entrance.
    if (state === 'connecting' && this.panelTitle) this.panelTitle.textContent = this.connectingTitle()
    if (this.retryBtn) this.retryBtn.disabled = this.connecting
    window.clearInterval(this.countdownTimer)
    if (state === 'reconnecting') this.countdownTimer = window.setInterval(() => this.tickCountdown(), 250)
  }

  // The centred panel for every state but streaming. Rebuilt only when what
  // it shows changes, so a pairing code being typed is never replaced underfoot.
  private renderPanel(): void {
    const state = this.viewState()
    const key = [state, this.gate, this.pairingBusy, this.lastError, this.halt?.title, this.displays.length].join('|')
    if (key === this.panelKey) return
    this.panelKey = key
    const hadFocus = this.center.contains(document.activeElement)
    const idle = !document.activeElement || document.activeElement === document.body
    this.pairingInput = null
    this.countdown = null
    this.panelTitle = null
    this.retryBtn = null
    let panel: HTMLElement | null = null
    let title = ''
    switch (state) {
      case 'pairing':
        panel = this.gatePanel()
        title = this.gateTitle()
        break
      case 'connecting':
        title = this.connectingTitle()
        panel = this.panel(title, `${this.config.name} \u00b7 ${this.config.host}`, [progress()], [
          el('span', { class: 'sp' }),
          button('Cancel', () => this.cbs.onBack(), 'btn ghost')
        ], 'compact')
        break
      case 'reconnecting': {
        title = 'Connection lost'
        const retry = button('Retry now', () => this.retry(), 'btn primary', 'retry')
        retry.disabled = this.connecting
        this.retryBtn = retry
        panel = this.panel(title, '', [progress(), ...this.errorBox()], [
          retry,
          ...this.editButton(),
          ...this.logButton(),
          el('span', { class: 'sp' }),
          button('Cancel', () => this.cbs.onBack(), 'btn ghost')
        ], '', true)
        this.countdown = panel.querySelector('.sub')
        this.tickCountdown()
        break
      }
      case 'failed': {
        title = this.everConnected ? 'Connection lost' : 'Couldn\u2019t connect'
        const fix = this.lastError === NO_FINGERPRINT && this.cbs.onEdit
          ? [button('Add fingerprint', () => this.cbs.onEdit?.(), 'btn primary')]
          : [button('Reconnect', () => this.retry(), 'btn primary', 'retry'), ...this.editButton()]
        panel = this.panel(title, `${this.config.name} \u00b7 ${this.config.host}:${this.config.port}`, this.errorBox(), [
          ...fix,
          ...this.logButton(),
          el('span', { class: 'sp' }),
          button('Close', () => this.cbs.onBack(), 'btn ghost')
        ], '', true)
        break
      }
      case 'halted': {
        const halt = this.halt!
        title = halt.title
        const acts: HTMLElement[] = []
        if (halt.resume && this.displays.length) acts.push(button('Resume', () => this.resume(), 'btn primary', 'play'))
        acts.push(el('span', { class: 'sp' }), button('Disconnect', () => this.cbs.onBack(), 'btn ghost'))
        panel = this.panel(title, this.config.name, [el('p', { class: 'hint', text: halt.detail })], acts)
        break
      }
    }
    this.center.replaceChildren(...(panel ? [panel] : []))
    if (title) this.announce.textContent = title
    // The control that was used is usually gone; land on the next action. The
    // pairing field also takes focus when nothing else holds it.
    if (this.pairingInput && (hadFocus || idle)) this.focusGate()
    else if (panel && hadFocus) panel.querySelector<HTMLElement>('.btn.primary:not(:disabled), .btn:not(:disabled)')?.focus()
  }

  private panel(title: string, sub: string, body: HTMLElement[], actions: HTMLElement[], cls = '', withThumb = false): HTMLElement {
    const id = `panel-${this.config.id}`
    this.panelTitle = el('h2', { id, text: title })
    const heading = el('div', {}, [this.panelTitle, el('p', { class: 'sub mono', text: sub })])
    const head = withThumb
      ? el('div', { class: 'who' }, [thumb(thumbnails.get(this.config.id), true), heading])
      : heading
    return el('section', { class: `panel ${cls}`.trim(), 'aria-labelledby': id }, [head, ...body, el('div', { class: 'acts' }, actions)])
  }

  private errorBox(): HTMLElement[] {
    return this.lastError ? [el('p', { class: 'err mono', text: this.lastError })] : []
  }

  private logButton(): HTMLElement[] {
    return this.cbs.onShowLog ? [button('Log', () => this.cbs.onShowLog?.(), 'btn ghost', 'log')] : []
  }

  private editButton(): HTMLElement[] {
    return this.cbs.onEdit ? [button('Edit', () => this.cbs.onEdit?.())] : []
  }

  private tickCountdown(): void {
    if (!this.countdown) return
    const left = Math.max(0, Math.ceil((this.reconnectAt - Date.now()) / 1000))
    const attempt = `attempt ${this.attempt} of ${RECONNECT_MAX_ATTEMPTS}`
    this.countdown.textContent = this.connecting || !left ? `Reconnecting \u00b7 ${attempt}` : `Reconnecting in ${left} s \u00b7 ${attempt}`
  }

  private connectingTitle(): string {
    return this.status === 'connecting' ? 'Connecting' : 'Starting stream'
  }

  private gateTitle(): string {
    return this.gate === 'enter' ? this.config.name : this.gate === 'again' ? 'Pair again' : 'Pairing failed'
  }

  private gateHelp(): string {
    if (this.gate === 'again') return 'This device is no longer paired with the agent. Enter a new code from distance-agent pair.'
    return 'Check the six-digit code and that the agent pairing window is still open.'
  }

  // Connect-time pairing gate. The code is used only for the PAKE exchange;
  // neither it nor the resulting ticket is ever saved with the host.
  private gatePanel(): HTMLElement {
    const { name, host, port } = this.config
    const id = `pairing-${this.config.id}`
    const input = el('input', {
      type: this.pairingShown ? 'text' : 'password',
      id,
      class: 'in mono',
      'aria-describedby': `${id}-err ${id}-hint`,
      autocomplete: 'one-time-code',
      autocapitalize: 'off',
      spellcheck: 'false',
      inputmode: 'numeric',
      pattern: '[0-9]{6}',
      maxlength: '6'
    })
    input.value = this.pairingDraft
    input.disabled = this.pairingBusy
    const error = el('p', { class: 'field-error', id: `${id}-err`, role: 'alert' })
    input.addEventListener('input', () => {
      input.value = input.value.replace(/\D/g, '').slice(0, 6)
      this.pairingDraft = input.value
      error.textContent = ''
      input.removeAttribute('aria-invalid')
    })

    const reveal = iconButton(this.pairingShown ? 'eyeOff' : 'eye', this.pairingShown ? 'Hide pairing code' : 'Show pairing code', 'reveal')
    reveal.disabled = this.pairingBusy
    reveal.addEventListener('click', () => {
      this.pairingShown = !this.pairingShown
      input.type = this.pairingShown ? 'text' : 'password'
      reveal.replaceChildren(icon(this.pairingShown ? 'eyeOff' : 'eye'))
      reveal.setAttribute('aria-label', this.pairingShown ? 'Hide pairing code' : 'Show pairing code')
      reveal.title = reveal.getAttribute('aria-label') ?? ''
    })

    const titleId = `${id}-title`
    const nodes: HTMLElement[] = [el('div', { class: 'who' }, [
      thumb(thumbnails.get(this.config.id), this.gate !== 'enter'),
      el('div', {}, [
        el('h2', { id: titleId, text: this.gateTitle() }),
        el('p', { class: 'sub mono', text: this.gate === 'enter' ? `${host}:${port}` : `${name} \u00b7 ${host}:${port}` })
      ])
    ])]
    if (this.gate !== 'enter') {
      nodes.push(...this.errorBox(), el('p', { class: 'hint', text: this.gateHelp() }))
    }
    nodes.push(
      el('div', { class: 'f' }, [el('label', { for: id, text: '6-digit pairing code' }), el('div', { class: 'with-action' }, [input, reveal]), error]),
      el('p', { class: 'hint', id: `${id}-hint` }, ['Shown by ', el('code', { text: 'distance-agent pair' }), ' on that computer. The code is never saved.'])
    )
    const acts = el('div', { class: 'acts' })
    if (this.gate === 'failed') acts.append(...this.logButton(), ...this.editButton())
    const submit = el('button', { type: 'submit', class: 'btn primary' }, [this.pairingBusy ? 'Pairing\u2026' : this.gate === 'again' ? 'Pair again' : 'Pair and connect', ...kbds('\u21b5')])
    submit.disabled = this.pairingBusy
    acts.append(
      el('span', { class: 'sp' }),
      button(this.gate === 'enter' ? 'Cancel' : 'Close', () => this.cbs.onBack(), 'btn ghost'),
      submit
    )
    nodes.push(acts)

    const form = el('form', { class: 'panel', novalidate: '', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId }, nodes)
    form.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      this.cbs.onBack()
    })
    form.addEventListener('submit', (e) => {
      e.preventDefault()
      if (!/^\d{6}$/.test(input.value)) {
        error.textContent = 'Enter the six digits shown on the agent'
        input.setAttribute('aria-invalid', 'true')
        input.focus()
        return
      }
      // Still inside the submit gesture, which fullscreen requires.
      if (this.prefs.startFullscreen && !this.everConnected && !document.fullscreenElement) this.setFullscreen(true, true)
      this.submitPairing(input.value)
    })
    this.pairingInput = input
    return form
  }

  private submitPairing(code: string): void {
    if (this.destroyed || this.connecting || this.pairingBusy) return
    this.pairingDraft = code
    this.pairingBusy = true
    this.lastError = ''
    this.render()
    void this.finishPairing(code)
  }

  private async finishPairing(code: string): Promise<void> {
    try {
      this.identity ??= await loadIdentity()
      const result = await pairWithAgent(this.agentEndpoints(), this.identity, code, defaultClientName())
      if (this.destroyed) return
      this.paired = result.pairing
      this.pairingStore.set(this.config.id, result.pairing)
      this.pinCertificate(result.pairing.certificateSha256)
      this.pairingDraft = ''
      this.pairingBusy = false
      this.gate = 'enter'
      this.attempt = 0
      this.authenticated = false
      this.cbs.onConfigChange()
      void this.connect()
    } catch (e) {
      this.pairingBusy = false
      if (this.destroyed) return
      const message = e instanceof AgentHttpError && e.status === 0
        ? 'The pairing endpoint is unreachable. Browser HTTPS cannot bypass the agent\u2019s self-signed certificate during first pairing.'
        : (e as Error).message || 'Pairing failed'
      this.lastError = message
      this.gate = 'failed'
      this.cbs.onError(`Pairing failed: ${message}`)
      this.cbs.onOutcome?.(false)
      this.setStatus('pairing')
    }
  }

  // Back to the gate with the draft intact, so a typo is fixed, not retyped.
  private askPairing(gate: Gate): void {
    this.gate = gate
    this.authenticated = false
    this.sessionTicket = ''
    this.setStatus('pairing')
  }

  private agentEndpoints(): FetchPairingEndpoints {
    return new FetchPairingEndpoints(this.config.host, this.config.authPort ?? DEFAULT_AUTH_PORT)
  }

  private pinCertificate(certificateSha256: string): void {
    const result = appendFingerprint(this.config.id, certificateSha256)
    if (result.changed) this.config.fingerprints = result.fingerprints
    else if (!this.config.fingerprints.includes(certificateSha256)) this.config.fingerprints = [certificateSha256, ...this.config.fingerprints]
  }

  private onFirstFrame(): void {
    this.live = true
    this.everLive = true
    this.switching = false
    this.liveSince = performance.now()
    this.health.reset()
    this.render()
    if (this.inputOn) this.showHint()
  }

  private showHint(): void {
    if (localStorage.getItem(INPUT_LEARNED)) return
    this.hint.classList.remove('show')
    void this.hint.offsetWidth
    this.hint.classList.add('show')
  }

  private updateFps(fps: number): void {
    this.stats.update({ fps })
  }

  // Runs on the transport's one-second stats tick.
  private checkHealth(): void {
    const now = performance.now()
    const settled = this.live && !this.switching && !document.hidden && now - this.liveSince > 3000
    if (!settled) {
      this.health.reset()
      this.warn.dataset.show = 'false'
      return
    }
    const sample = { lagMs: this.mediaLagMs }
    const poor = this.health.sample(sample)
    const [value, unit] = poorMetric(sample)
    // Rewritten only on a change, so the status region is not re-announced every second.
    if (poor && this.warn.textContent !== `Poor connection${value} ${unit}`) {
      this.warn.replaceChildren(
        el('span', { class: 'bars', 'aria-hidden': 'true' }, [el('i'), el('i'), el('i')]),
        el('span', { class: 'lbl', text: 'Poor connection' }),
        el('span', { class: 'mono' }, [value, el('u', { text: ` ${unit}` })])
      )
    }
    this.warn.dataset.show = String(poor)
  }

  // Agent record timestamps count milliseconds since the stream started and
  // are written as frames are published. Their progress should match local
  // arrival time even when the source only sends frames on screen changes;
  // positive drift is extra transport/queuing lag after the first frame.
  private observeMedia(timestampMs: number): void {
    const now = performance.now()
    if (!this.mediaAtBase) {
      this.mediaPtsBase = timestampMs
      this.mediaAtBase = now
      this.mediaLagMs = 0
      return
    }
    const drift = (now - this.mediaAtBase) - (timestampMs - this.mediaPtsBase)
    this.mediaLagMs = Math.max(0, drift)
  }

  private forwardInput(msg: InputMessage): void {
    if (msg.kind === 'key' ? this.prefs.keyboard : this.prefs.mouse) this.transport.send(msg)
  }

  // Input is captured while a stream runs and either kind is on; the two
  // toggles then decide which events go out.
  private syncInput(): void {
    const want = this.streaming && !this.inputUnsupported && (this.prefs.keyboard || this.prefs.mouse)
    if (want && !this.inputOn) this.input.attach(this.canvas)
    else if (!want && this.inputOn) this.input.detach()
    this.inputOn = want
  }

  setInput(kind: 'keyboard' | 'mouse', on: boolean): void {
    // Detach first: its releases go out while this kind is still enabled, so
    // nothing stays held down on the host.
    if (!on && this.inputOn) {
      this.input.detach()
      this.inputOn = false
    }
    this.prefs = { ...this.prefs, [kind]: on }
    this.syncInput()
    if (on && this.live) this.showHint()
    this.menu.refresh()
  }

  setStats(mode: StatsMode): void {
    this.stats.setMode(mode)
    this.menu.refresh()
  }

  cycleStats(): void {
    const order: StatsMode[] = ['off', 'basic', 'detailed']
    this.setStats(order[(order.indexOf(this.stats.current) + 1) % order.length])
  }

  setPref<K extends keyof Settings>(key: K, value: Settings[K]): void {
    this.applyPrefs({ ...this.prefs, [key]: value })
  }

  // Back to the client defaults for what the settings panel shows.
  resetPrefs(): void {
    const d = loadSettings()
    this.applyPrefs({ ...this.prefs, bitrate: d.bitrate, fps: d.fps, scaling: d.scaling, browserKeys: d.browserKeys })
  }

  // Frame rate and bitrate are only sent with `start`, so a running stream
  // is restarted to take a new value.
  private applyPrefs(next: Settings): void {
    const restart = next.fps !== this.prefs.fps || next.bitrate !== this.prefs.bitrate
    this.prefs = next
    this.applyScaling()
    this.applyKeyboardLock()
    if (restart && (this.streaming || this.starting)) this.restartStream()
  }

  private applyScaling(): void {
    this.stage.dataset.scaling = this.prefs.scaling
    // Canvas pixels onto device pixels.
    this.canvas.style.setProperty('zoom', this.prefs.scaling === '1:1' ? String(1 / window.devicePixelRatio) : '')
  }

  // "Send to host" asks for every key while fullscreen and captured, so
  // browser shortcuts reach the remote desktop.
  private applyKeyboardLock(): void {
    const want = this.prefs?.browserKeys === 'host' && !!document.fullscreenElement && document.pointerLockElement === this.canvas
    const kb = keyboardApi()
    if (want && kb?.lock) {
      this.keysLocked = true
      kb.lock().catch(() => { this.keysLocked = false })
    } else if (!want && this.keysLocked) {
      this.keysLocked = false
      kb?.unlock?.()
    }
  }

  sendChord(codes: string[]): boolean {
    if (!this.canSendKeys) return false
    try {
      for (const msg of chord(codes)) this.transport.send(msg)
      return true
    } catch {
      return false
    }
  }

  switchDisplay(id: number): void {
    this.picker.pop.close()
    if (id === this.selectedDisplayId && (this.streaming || this.starting)) return
    this.selectedDisplayId = id
    this.restartStream()
  }

  // `stop` and the new `start` go out back to back: the control stream is
  // ordered, so the agent sees them in sequence.
  private restartStream(): void {
    if (!this.transport.connected) return
    this.switching = this.everLive
    if (this.streaming || this.starting) {
      this.pendingStops++
      this.transport.stop()
      this.streaming = false
      this.syncInput()
    }
    this.startStream()
    this.render()
  }

  private resume(): void {
    this.halt = null
    this.maybeStart()
    this.render()
  }

  openMenu(view: 'main' | 'settings' = 'main'): void {
    this.picker.pop.close(false)
    this.showToolbar(false)
    this.menu.open(this.moreBtn, view, () => this.armToolbarHide())
  }

  openCommands(): void {
    this.cbs.onCommands?.()
  }

  edit(): void {
    this.cbs.onEdit?.()
  }

  showLog(): void {
    this.cbs.onShowLog?.()
  }

  disconnect(): void {
    this.cbs.onBack()
  }

  toggleFullscreen(): void {
    this.setFullscreen(!document.fullscreenElement)
  }

  private setFullscreen(on: boolean, quiet = false): void {
    if (!on) {
      if (document.fullscreenElement) void document.exitFullscreen()
      return
    }
    const fail = () => {
      if (!quiet) toast('Fullscreen is not available here', 'err')
      this.syncFullscreen()
    }
    if (!document.documentElement.requestFullscreen) {
      fail()
      return
    }
    document.documentElement.requestFullscreen().catch(fail)
  }

  private syncFullscreen(): void {
    const on = document.fullscreenElement !== null
    this.fsBtn.setAttribute('aria-pressed', String(on))
    this.fsBtn.setAttribute('aria-label', on ? 'Exit fullscreen' : 'Fullscreen')
    this.fsBtn.title = on ? 'Exit fullscreen' : 'Fullscreen'
    this.fsBtn.replaceChildren(icon(on ? 'contract' : 'expand'))
    this.menu.refresh()
    this.applyKeyboardLock()
  }

  private showToolbar(autoHide = true): void {
    this.root.dataset.toolbar = 'shown'
    this.toolbar.inert = false
    this.pullTab.inert = true
    window.clearTimeout(this.toolbarTimer)
    if (autoHide) this.armToolbarHide()
  }

  private armToolbarHide(): void {
    window.clearTimeout(this.toolbarTimer)
    this.toolbarTimer = window.setTimeout(() => this.hideToolbar(), TOOLBAR_IDLE_MS)
  }

  private hideToolbar(force = false): void {
    if (this.viewState() !== 'streaming') return
    const busy = this.menu.isOpen || this.picker.isOpen || this.toolbar.matches(':hover') || this.toolbar.contains(document.activeElement)
    if (busy && !force) {
      this.armToolbarHide()
      return
    }
    window.clearTimeout(this.toolbarTimer)
    if (this.toolbar.contains(document.activeElement)) (document.activeElement as HTMLElement).blur()
    this.root.dataset.toolbar = 'hidden'
    this.toolbar.inert = true
    this.pullTab.inert = false
  }

  // The toolbar comes back when the pointer heads for its corner.
  private onPointerMove(e: PointerEvent): void {
    if (document.pointerLockElement || this.root.dataset.toolbar === 'shown' || this.viewState() !== 'streaming') return
    if (e.clientY < 64 && e.clientX > window.innerWidth - this.toolbar.offsetWidth - 48) this.showToolbar()
  }

  // Commands for the palette while this session is open.
  commands(): Command[] {
    const group = `${this.config.name} \u00b7 ${this.streaming ? 'streaming' : this.viewState()}`
    const out: Command[] = []
    if (this.streaming) {
      const onOff = (on: boolean) => [pill(on ? 'on' : 'off', on)]
      if (!this.inputUnsupported) {
        out.push(
          { group, label: 'Keyboard input', icon: 'keyboard', keep: true, right: onOff(this.prefs.keyboard), run: () => this.setInput('keyboard', !this.prefs.keyboard) },
          { group, label: 'Mouse input', icon: 'mouse', keep: true, right: onOff(this.prefs.mouse), run: () => this.setInput('mouse', !this.prefs.mouse) }
        )
      }
      const fs = this.isFullscreen
      out.push(
        { group, label: 'Stats overlay', icon: 'stats', keep: true, right: [pill(this.statsMode, this.statsMode !== 'off', this.statsMode !== 'off')], run: () => this.cycleStats() },
        { group, label: fs ? 'Exit fullscreen' : 'Fullscreen', icon: fs ? 'contract' : 'expand', run: () => this.toggleFullscreen() }
      )
      for (const d of this.displays) {
        if (d.id === this.selectedDisplayId) continue
        out.push({ group, label: `Switch to display ${displayNumber(this.displays, d.id)}`, detail: displaySize(d), icon: 'monitor', run: () => this.switchDisplay(d.id) })
      }
      out.push({ group, label: 'Session settings', keywords: 'bitrate frame rate fps scaling', icon: 'sliders', run: () => this.openMenu('settings') })
      if (this.canSendKeys) {
        for (const s of Object.values(SHORTCUTS).flat(2)) {
          out.push({ group: 'Send shortcut', label: s.label, detail: s.keys.join(' '), keywords: 'send shortcut keys', icon: 'keyboard', searchOnly: true, keep: true, run: () => this.sendChord(s.codes) })
        }
      }
    }
    out.push({ group, label: 'Disconnect', icon: 'close', run: () => this.cbs.onBack() })
    return out
  }

  private async connect(): Promise<void> {
    if (this.destroyed || this.connecting || this.reconnectTimer !== undefined) return
    this.paired = this.pairingStore.get(this.config.id)
    if (!this.paired) {
      this.askPairing(this.gate === 'failed' ? 'failed' : 'enter')
      return
    }

    this.connecting = true
    this.setStatus(this.attempt > 0 ? 'reconnecting' : 'connecting')
    try {
      this.identity ??= await loadIdentity()
      const auth = await authenticateAgent(this.agentEndpoints(), this.identity, this.paired)
      const certificateChanged = auth.certificateSha256 !== this.paired.certificateSha256
      if (auth.spkiSha256 !== this.paired.spkiSha256 || certificateChanged) {
        this.paired = { ...this.paired, spkiSha256: auth.spkiSha256, certificateSha256: auth.certificateSha256 }
      }
      this.pinCertificate(auth.certificateSha256)
      if (certificateChanged) this.cbs.onConfigChange()
      this.paired.lastSeen = Date.now()
      this.pairingStore.set(this.config.id, this.paired)
      this.sessionTicket = auth.ticket

      const fingerprints = this.activeFingerprints()
      if (fingerprints.length === 0 && !this.config.trustedCert) {
        throw new Error(NO_FINGERPRINT)
      }
      const url = wtUrl(this.config.host, this.config.port, this.sessionTicket)
      debugLog('Connecting to', wtUrl(this.config.host, this.config.port), fingerprints.length ? `(${fingerprints.length} pinned certificate hash(es))` : '(trusted certificate)')
      await this.connectTransport(url, fingerprints)
      this.sessionTicket = ''
      this.connecting = false
      if (this.destroyed) {
        this.transport.close()
        return
      }
      this.attempt = 0
      this.lastError = ''
      this.everConnected = true
      this.authenticated = true
      this.pairingShown = false
      this.cbs.onOutcome?.(true)
      this.setStatus('connected')
      // The agent pushes `displays` unprompted right after connecting; this
      // request is a fallback for agents that do not (or when the push failed).
      this.transport.listDisplays()
      this.maybeStart()
    } catch (e) {
      this.connecting = false
      this.sessionTicket = ''
      if (this.destroyed) return
      if (e instanceof AgentHttpError && e.status === 401) {
        this.transport.close()
        this.lastError = 'This device is unknown or was unpaired on the agent.'
        this.cbs.onError('Pair again: this device is unknown or was unpaired on the agent')
        this.cbs.onOutcome?.(false)
        this.askPairing('again')
        return
      }
      if (e instanceof AgentAuthenticationError) {
        this.transport.close()
        this.lastError = 'This agent does not match the saved pairing.'
        this.cbs.onError('Pair again: this agent does not match the saved pairing')
        this.cbs.onOutcome?.(false)
        this.askPairing('again')
        return
      }
      const msg = `Connection failed: ${redactTicket((e as Error).message)}`
      debugLog(msg)
      if (this.authenticated) {
        this.scheduleReconnect(msg)
        return
      }
      this.transport.close()
      this.cbs.onError(msg)
      this.cbs.onOutcome?.(false)
      this.fail(msg.replace(/^Connection failed: /, ''))
    }
  }

  // Browser WebTransport failures do not reliably say whether the pinned
  // certificate hash was the cause. For a pinned paired agent, ask the
  // plaintext endpoint once: a different valid hash is enough evidence to retry
  // with it, while an unchanged/unavailable answer leaves the original error.
  private async connectTransport(url: string, fingerprints: string[]): Promise<void> {
    try {
      await this.transport.connect({ url, fingerprints })
    } catch (err) {
      if (!await this.refreshFingerprintAfterCertFailure(fingerprints)) throw err
      this.transport.close()
      await this.transport.connect({ url, fingerprints: this.activeFingerprints() })
    }
  }

  private async refreshFingerprintAfterCertFailure(current: string[]): Promise<boolean> {
    if (this.destroyed || this.config.trustedCert || !this.paired || current.length === 0) return false
    let fetched: string
    try {
      fetched = await this.fetchCurrentFingerprint()
    } catch (err) {
      debugLog('Fingerprint recovery endpoint unavailable:', redactTicket((err as Error).message))
      return false
    }
    if (this.destroyed) return false
    if (!/^[0-9a-f]{64}$/i.test(fetched)) {
      debugLog('Ignoring malformed fingerprint recovery response:', fetched)
      return false
    }
    const fingerprint = fetched.toLowerCase()
    if (current.some(fp => normalizeFingerprint(fp) === fingerprint)) {
      debugLog('Fingerprint recovery returned the hash already pinned; not retrying')
      return false
    }

    this.paired = { ...this.paired, certificateSha256: fingerprint, lastSeen: Date.now() }
    this.pairingStore.set(this.config.id, this.paired)
    this.pinCertificate(fingerprint)
    this.cbs.onConfigChange()
    debugLog('Retrying with the agent\u2019s current certificate fingerprint')
    return true
  }

  private async fetchCurrentFingerprint(): Promise<string> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      const res = await fetch(fingerprintEndpointUrl(this.config.host), {
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal
      })
      if (!res.ok) throw new Error(`fingerprint endpoint returned HTTP ${res.status}`)
      return (await res.text()).trim()
    } finally {
      clearTimeout(timer)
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
    this.cbs.onOutcome?.(false)
    this.setStatus('disconnected')
  }

  // Pinned hashes for this connection. Empty means "let the browser validate
  // the certificate normally" — the agent run with --cert/--key, or behind a
  // reverse proxy, has no cert manager and no fingerprint to pin.
  private activeFingerprints(): string[] {
    if (this.config.trustedCert) return []
    const configured = this.config.fingerprints.filter(isValidFingerprint)
    if (configured.length) return configured
    return this.paired && isValidFingerprint(this.paired.certificateSha256) ? [this.paired.certificateSha256] : []
  }

  // Idempotent: `wt.closed` rejecting and the failed `connect()` await both
  // report the same drop, so only the first one gets to arm a timer.
  private scheduleReconnect(reason: string): void {
    if (this.destroyed || this.connecting || this.reconnectTimer !== undefined) return
    if (this.live) this.snapshot()
    this.transport.close()
    this.decoder.reset()
    this.live = false
    this.starting = false
    this.switching = false
    this.pendingStops = 0
    this.halt = null
    if (this.streaming) {
      this.streaming = false
      this.syncInput()
    }
    this.displays = []
    this.displaysKnown = false
    this.lastError = reason.replace(/^Connection failed: /, '')

    if (this.attempt >= RECONNECT_MAX_ATTEMPTS) {
      debugLog('Giving up after', this.attempt, 'reconnect attempts')
      this.cbs.onError(`${reason}; gave up after ${this.attempt} reconnect attempts`)
      this.fail(`${reason.replace(/^Connection failed: /, '')}; gave up after ${this.attempt} reconnect attempts`)
      return
    }

    // Exponential backoff with full jitter.
    const ceiling = Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * 2 ** this.attempt)
    const delay = Math.round(Math.random() * ceiling)
    this.attempt++
    this.reconnectAt = Date.now() + delay
    debugLog(`Reconnecting in ${delay}ms (attempt ${this.attempt}/${RECONNECT_MAX_ATTEMPTS})`)
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = undefined
      void this.connect()
    }, delay)
    this.setStatus('reconnecting')
  }

  // Once connected, the first display streams without being asked for.
  private maybeStart(): void {
    if (this.status !== 'connected' || this.streaming || this.starting || this.halt || !this.displaysKnown) return
    if (!this.displays.length) {
      this.halt = { title: 'No displays to stream', detail: 'The agent reported no displays on this computer.', resume: false }
      this.render()
      return
    }
    this.startStream()
  }

  private handleMessage(msg: ControlMessage): void {
    debugLog('Control message:', msg.type)
    switch (msg.type) {
      case 'displays': {
        const changed = JSON.stringify(msg.displays) !== JSON.stringify(this.displays)
        this.displays = msg.displays
        this.displaysKnown = true
        if (msg.displays.length > 0 && !this.displays.some(d => d.id === this.selectedDisplayId)) {
          this.selectedDisplayId = msg.displays[0].id
        }
        this.maybeStart()
        if (changed) this.render()
        break
      }
      case 'started':
        this.streaming = true
        this.starting = false
        this.stats.update({
          width: msg.width,
          height: msg.height,
          codec: msg.codec,
          targetFps: this.prefs.fps,
          targetBitrate: bitrateBps(this.prefs.bitrate) ?? 0
        })
        this.setStatus('streaming')
        this.syncInput()
        break
      case 'stopped':
        // The reply to a restart's `stop`; its `start` is already on the way.
        if (this.pendingStops > 0) {
          this.pendingStops--
          break
        }
        this.streaming = false
        this.starting = false
        this.switching = false
        this.live = false
        this.decoder.reset()
        this.syncInput()
        this.halt = { title: 'Stream stopped', detail: 'The agent ended the stream.', resume: true }
        this.setStatus('connected')
        // Ask for displays again so Resume starts one that still exists.
        this.transport.listDisplays()
        break
      case 'stream-ended':
        // The agent ended the stream itself; unlike a transport drop, this
        // session is still connected. Never auto-restart it: when another
        // viewer owns the stream, doing so would fight their stop.
        this.streaming = false
        this.starting = false
        this.switching = false
        this.pendingStops = 0
        this.live = false
        this.decoder.reset()
        this.syncInput()
        this.halt = { title: 'Stream ended', detail: 'The agent ended this stream.', resume: true }
        this.setStatus('connected')
        this.transport.listDisplays()
        break
      case 'transport-closed':
        this.scheduleReconnect('Connection closed')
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
      if (this.starting) {
        // With nothing streaming yet, the refusal belongs on the panel.
        this.starting = false
        this.switching = false
        this.halt = { title: 'Couldn\u2019t start the stream', detail: message, resume: true }
        // A rejected restart leaves the session connected rather than streaming;
        // otherwise Resume is suppressed by maybeStart's connected-status check.
        this.setStatus('connected')
      } else {
        toast(`Agent: ${message}`, 'err')
      }
      return
    }
    debugLog('Agent does not support this message:', message)
    if (message === 'unknown type: input' && !this.inputUnsupported) {
      // Every forwarded event would bounce back as an error; stop sending.
      this.inputUnsupported = true
      this.syncInput()
      this.menu.refresh()
      toast('The agent has no input handler, so remote input is off', 'info')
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
    this.starting = true
    this.halt = null
    this.mediaPtsBase = 0
    this.mediaAtBase = 0
    this.mediaLagMs = 0
    // The frame rate is also the decoder's timestamp base, so the two must agree.
    this.decoder.configure('h264', undefined, undefined, this.prefs.fps)
    const bitrate = bitrateBps(this.prefs.bitrate)
    this.transport.start(this.selectedDisplayId, bitrate ? { fps: this.prefs.fps, bitrate } : { fps: this.prefs.fps })
  }

  // A small still of the last frame for the home card and the reconnect
  // panel. Kept in memory only.
  private snapshot(): void {
    const { width, height } = this.canvas
    if (!width || !height) return
    try {
      const c = document.createElement('canvas')
      c.width = 480
      c.height = Math.round(480 * height / width)
      c.getContext('2d')?.drawImage(this.canvas, 0, 0, c.width, c.height)
      thumbnails.set(this.config.id, c.toDataURL('image/jpeg', 0.75))
    } catch {
      /* best effort */
    }
  }

  destroy(): void {
    if (this.everLive) this.snapshot()
    this.destroyed = true
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    window.clearInterval(this.countdownTimer)
    window.clearTimeout(this.toolbarTimer)
    document.removeEventListener('fullscreenchange', this.onFullscreen)
    document.removeEventListener('pointerlockchange', this.onPointerLock)
    window.removeEventListener('resize', this.onResize)
    this.root.removeEventListener('pointermove', this.onMove)
    this.menu.close(false)
    this.picker.pop.close(false)
    if (this.keysLocked) keyboardApi()?.unlock?.()
    this.pairingDraft = ''
    this.sessionTicket = ''
    this.input.detach()
    this.transport.close()
    this.decoder.close()
    this.root.replaceChildren()
    delete this.root.dataset.state
  }
}

function fingerprintEndpointUrl(host: string): string {
  const clean = host.replace(/^https?:\/\//, '').replace(/\/$/, '')
  return `http://${clean}:${DEFAULT_FINGERPRINT_PORT}/fingerprint`
}

// Browsers can echo the connect URL in an error (an invalid one, say); its
// ticket query must reach neither the log nor the screen.
function redactTicket(text: string): string {
  return text.replace(/([?&]ticket=)[^&#\s'"]*/gi, '$1[redacted]')
}

function progress(): HTMLElement {
  return el('div', { class: 'progress', role: 'progressbar', 'aria-label': 'Working' })
}

function divider(): HTMLElement {
  return el('span', { class: 'vr', 'aria-hidden': 'true' })
}

function keyboardApi(): { lock?: (codes?: string[]) => Promise<void>, unlock?: () => void } | undefined {
  return (navigator as Navigator & { keyboard?: { lock?: (codes?: string[]) => Promise<void>, unlock?: () => void } }).keyboard
}
