import type { ClientMessage, ControlMessage } from './types'
import { VideoRecordParser, type VideoFrameRecord } from './video'
import { VideoFragmentReassembler } from './video-fragment'
import {
  E2EAuthenticationError,
  E2EError,
  E2EReplayError,
  KIND_CONTROL,
  KIND_END,
  LANE_CONTROL,
  LANE_VIDEO,
  StreamFrameParser,
  createClientHello,
  decodeJsonControl,
  encodeJsonControl,
  establishClientE2E,
  frameStreamRecord,
  type AgentIdentity,
  type E2ESession
} from './e2e'
import type { IdentityKeyMaterial } from './pairing/identity'
import {
  RelaySignaling,
  SignalingError,
  candidateBudget,
  candidateSuppressed,
  clearCandidateFailure,
  parseCandidatePlan,
  randomId,
  recordCandidateFailure,
  signalError,
  type Candidate,
  type CandidatePlan
} from './relay'

export interface DirectConnectConfig {
  wsUrl: string
  wtUrl?: string
  wtCertHashes?: string[]
}

export interface RelayConnectConfig {
  signaling: RelaySignaling
  hostId: string
}

export interface ConnectOptions {
  deviceId: string
  identity: IdentityKeyMaterial
  sessionKey: Uint8Array
  agent: AgentIdentity
  direct?: DirectConnectConfig
  relay?: RelayConnectConfig
}

export interface TransportStats {
  bitrate: number
  rtt: number
  rttAt: number
  rxBytes: number
}

type MessageHandler = (msg: ControlMessage) => void
type VideoHandler = (frame: VideoFrameRecord) => void
type StatsHandler = (stats: TransportStats) => void
type ActiveTransport = 'ws' | 'wss' | 'wt' | 'wrtc' | null
type FailureClass = 'transport' | 'e2e-auth' | 'forbidden'

export class SelectionAmbiguousError extends Error {
  constructor() {
    super('selection acknowledgement timed out; connect intent is ambiguous')
  }
}

export class CandidateCancelledError extends Error {
  constructor() {
    super('candidate cancelled after a sibling won')
  }
}

export class AttemptSelectionCoordinator {
  private chain: Promise<void> = Promise.resolve()
  private settled = false

  async select(conn: V1Connection, clientSessionId: string, timeoutMs: () => number, cancelled: () => boolean): Promise<void> {
    const run = this.chain.then(async () => {
      if (this.settled || cancelled()) throw new CandidateCancelledError()
      const remaining = timeoutMs()
      if (remaining <= 0) throw new Error('candidate budget expired')
      try {
        await conn.select(clientSessionId, remaining)
        this.settled = true
      } catch (err) {
        // A transmitted but unacknowledged selection makes the whole connect
        // intent ambiguous. Queued siblings must not be selected under it.
        if (err instanceof SelectionAmbiguousError) this.settled = true
        throw err
      }
    })
    this.chain = run.catch(() => { /* later queued attempts inspect the shared state */ })
    return run
  }
}

function randomAttemptId(): string {
  return randomId('attempt')
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: number | undefined
  return Promise.race([
    promise.finally(() => globalThis.clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = globalThis.setTimeout(() => reject(new Error(message)), ms)
    })
  ])
}

function bytesCopy(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.length))
  out.set(bytes)
  return out
}

function hexToBytes(hex: string): Uint8Array {
  const clean = normalizeFingerprint(hex)
  if (clean.length % 2 !== 0) throw new Error('invalid hex length')
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substring(i * 2, i * 2 + 2), 16)
  return out
}

export function parseFingerprint(hex: string): Uint8Array {
  const bytes = hexToBytes(hex)
  if (bytes.length !== 32) throw new Error('fingerprint must be a 32-byte SHA-256 hex string')
  return bytes
}

export function isValidFingerprint(hex: string): boolean {
  try {
    parseFingerprint(hex)
    return true
  } catch {
    return false
  }
}

export function normalizeFingerprint(hex: string): string {
  return hex.replace(/[^0-9a-fA-F]/g, '').toLowerCase()
}

function buildOptions(fingerprints: string[]): WebTransportOptions {
  const opts: Record<string, unknown> = {}
  if (fingerprints.length > 0) {
    opts.serverCertificateHashes = fingerprints.map(fp => ({ algorithm: 'sha-256', value: parseFingerprint(fp) }))
  }
  return opts as WebTransportOptions
}

export function wsUrl(host: string, port: number, secure: boolean): string {
  const h = host.replace(/^https?:\/\//, '').replace(/\/$/, '')
  return `${secure ? 'wss' : 'ws'}://${h}:${port}/ws`
}

export function wtUrl(host: string, port: number): string {
  const h = host.replace(/^https?:\/\//, '').replace(/\/$/, '')
  return `https://${h}:${port}/wt`
}

export function classifyFailure(err: unknown): FailureClass {
  if (err instanceof SignalingError && err.code === 'forbidden') return 'forbidden'
  if (err instanceof E2EAuthenticationError) return 'e2e-auth'
  const text = err instanceof Error ? err.message : String(err)
  if (/forbidden|denied|unpaired|revoked/i.test(text)) return 'forbidden'
  if (err instanceof E2EError) return 'e2e-auth'
  return 'transport'
}

function candidateSuppressionScope(candidate: Candidate, plan: CandidatePlan | null, opts: ConnectOptions): string {
  if (plan && opts.relay) return `relay:${opts.relay.signaling.baseUrl}|host:${opts.relay.hostId}`
  if (!plan && candidate.url) {
    try {
      return `direct:${new URL(candidate.url).host}`
    } catch { /* fall through to the direct-only scope */ }
  }
  return 'direct'
}

interface AttemptParams {
  hostId: string
  clientSessionId: string
  attemptId: string
  deviceId: string
  identity: IdentityKeyMaterial
  sessionKey: Uint8Array
  agent: AgentIdentity
}

interface V1Connection {
  readonly transport: string
  readonly path: string
  readonly attemptId: string
  readonly rxBytes: number
  connect(params: AttemptParams): Promise<void>
  select(clientSessionId: string, timeoutMs: number): Promise<void>
  sendControlJson(msg: unknown): void
  close(): void
  setControlHandler(handler: MessageHandler): void
  setVideoHandler(handler: VideoHandler): void
}

type WSQueueItem =
  | { type: 'text'; data: string }
  | { type: 'binary'; data: Uint8Array }
  | { type: 'close'; reason: string }
  | { type: 'error'; reason: string }

class WSMessageQueue {
  private items: WSQueueItem[] = []
  private waiter: { resolve: (item: WSQueueItem) => void } | null = null

  constructor(ws: WebSocket) {
    ws.binaryType = 'arraybuffer'
    ws.addEventListener('message', (event) => {
      if (typeof event.data === 'string') this.push({ type: 'text', data: event.data })
      else if (event.data instanceof ArrayBuffer) this.push({ type: 'binary', data: new Uint8Array(event.data) })
      else if (event.data instanceof Blob) void event.data.arrayBuffer().then(buf => this.push({ type: 'binary', data: new Uint8Array(buf) }))
    })
    ws.addEventListener('close', (event) => this.push({ type: 'close', reason: event.reason || 'websocket closed' }))
    ws.addEventListener('error', () => this.push({ type: 'error', reason: 'websocket error' }))
  }

  read(): Promise<WSQueueItem> {
    const queued = this.items.shift()
    if (queued) return Promise.resolve(queued)
    if (this.waiter) return Promise.reject(new Error('concurrent websocket reads'))
    return new Promise(resolve => { this.waiter = { resolve } })
  }

  private push(item: WSQueueItem): void {
    const waiter = this.waiter
    this.waiter = null
    if (waiter) waiter.resolve(item)
    else this.items.push(item)
  }
}

function openWebSocket(url: string, timeoutMs: number): Promise<{ ws: WebSocket, queue: WSMessageQueue }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const queue = new WSMessageQueue(ws)
    const timer = globalThis.setTimeout(() => {
      try { ws.close() } catch { /* ignore */ }
      reject(new Error('timed out opening websocket'))
    }, timeoutMs)
    ws.addEventListener('open', () => {
      globalThis.clearTimeout(timer)
      resolve({ ws, queue })
    }, { once: true })
    ws.addEventListener('error', () => {
      globalThis.clearTimeout(timer)
      reject(new Error('websocket connection failed'))
    }, { once: true })
  })
}

function ensureText(item: WSQueueItem, what: string): string {
  if (item.type === 'close' || item.type === 'error') throw new Error(item.reason)
  if (item.type !== 'text') throw new Error(`expected ${what}`)
  return item.data
}

function ensureBinary(item: WSQueueItem, what: string): Uint8Array {
  if (item.type === 'close' || item.type === 'error') throw new Error(item.reason)
  if (item.type !== 'binary') throw new Error(`expected ${what}`)
  return item.data
}

abstract class BaseConnection implements V1Connection {
  abstract readonly transport: string
  abstract readonly path: string
  readonly attemptId: string
  rxBytes = 0
  protected e2e: E2ESession | null = null
  protected controlHandler: MessageHandler | null = null
  protected videoHandler: VideoHandler | null = null
  protected selected = false
  protected closed = false
  private selectionWaiter: { resolve: () => void, reject: (err: Error) => void, clientSessionId: string } | null = null
  private sendChain: Promise<void> = Promise.resolve()

  constructor(attemptId: string) {
    this.attemptId = attemptId
  }

  abstract connect(params: AttemptParams): Promise<void>
  protected abstract writeControlEnvelope(envelope: Uint8Array): void | Promise<void>
  abstract close(): void

  setControlHandler(handler: MessageHandler): void {
    this.controlHandler = handler
  }

  setVideoHandler(handler: VideoHandler): void {
    this.videoHandler = handler
  }

  protected async establish(params: AttemptParams, sendHello: (bytes: Uint8Array) => void, readServerHello: () => Promise<Uint8Array>, sendEnvelope: (bytes: Uint8Array) => void, readEnvelope: () => Promise<Uint8Array>): Promise<void> {
    const fields = {
      deviceId: params.deviceId,
      hostId: params.hostId,
      clientSessionId: params.clientSessionId,
      attemptId: params.attemptId
    }
    const hello = createClientHello(fields)
    sendHello(hello.payload)
    const serverHello = await readServerHello()
    const established = await establishClientE2E(hello, fields, serverHello, params.sessionKey, params.agent)
    this.e2e = established.session
    const authPayload = await established.session.buildClientAuth(params.identity)
    sendEnvelope(await established.session.encryptControl(authPayload))
    const auth = await established.session.decryptControl(await readEnvelope())
    if (auth.kind !== KIND_CONTROL) throw new E2EAuthenticationError('agent sent end-of-lane before authentication')
    established.session.verifyServerAuthPayload(auth.payload)
  }

  async select(clientSessionId: string, timeoutMs: number): Promise<void> {
    if (!this.e2e) throw new Error('end-to-end channel is not established')
    const selection = new Promise<void>((resolve, reject) => {
      this.selectionWaiter = { resolve, reject, clientSessionId }
    })
    const selectionMessage = { type: 'select-attempt', client_session_id: clientSessionId, attempt_id: this.attemptId }
    this.sendControlJson(selectionMessage)
    // The specified selection is idempotent. One retransmission on the same
    // channel tolerates a lost ciphertext without creating a sibling under an
    // ambiguous client_session_id.
    const retransmit = globalThis.setTimeout(() => {
      if (this.selectionWaiter?.clientSessionId === clientSessionId && !this.closed) this.sendControlJson(selectionMessage)
    }, Math.max(1, Math.floor(timeoutMs / 2)))
    try {
      await withTimeout(selection, timeoutMs, 'selection acknowledgement timed out')
      this.selected = true
    } catch (err) {
      this.selectionWaiter = null
      if (err instanceof Error && err.message === 'selection acknowledgement timed out') throw new SelectionAmbiguousError()
      throw err
    } finally {
      globalThis.clearTimeout(retransmit)
    }
  }

  sendControlJson(msg: unknown): void {
    const e2e = this.e2e
    if (!e2e) throw new Error('end-to-end channel is not established')
    this.sendChain = this.sendChain.catch(() => { /* keep ordered control writes alive after a close */ }).then(async () => {
      if (this.closed) return
      const envelope = await e2e.encryptControl(encodeJsonControl(msg))
      if (!this.closed) await this.writeControlEnvelope(envelope)
    })
  }

  protected handleControlPayload(payload: Uint8Array): void {
    let value: unknown
    try { value = decodeJsonControl(payload) } catch { return }
    const msg = value as { type?: string, client_session_id?: unknown, attempt_id?: unknown, message?: unknown }
    const waiter = this.selectionWaiter
    if (!this.selected) {
      if (msg.type === 'selected' && waiter && msg.client_session_id === waiter.clientSessionId && msg.attempt_id === this.attemptId) {
        this.selectionWaiter = null
        waiter.resolve()
      } else if (msg.type === 'error' && waiter) {
        this.selectionWaiter = null
        waiter.reject(new Error(typeof msg.message === 'string' ? msg.message : 'attempt selection rejected'))
      } else if (waiter) {
        this.selectionWaiter = null
        waiter.reject(new E2EAuthenticationError('application data arrived before attempt selection'))
      }
      return
    }
    this.controlHandler?.(msg as ControlMessage)
  }

  protected handleEndOfControl(): void {
    this.controlHandler?.({ type: 'transport-closed' })
  }

  protected noteBytes(n: number): void {
    this.rxBytes += n
  }

  protected sendControlEnd(): Promise<void> {
    const e2e = this.e2e
    if (!e2e || this.closed) return Promise.resolve()
    const sent = this.sendChain.catch(() => { /* closing anyway */ }).then(async () => {
      const envelope = await e2e.encryptControlEnd()
      await this.writeControlEnvelope(envelope)
    }).catch(() => { /* close is best effort */ })
    this.sendChain = sent
    return sent
  }

  protected closeWithEnd(closeUnderlying: () => void): void {
    const end = this.sendControlEnd()
    this.closed = true
    const timeout = new Promise<void>(resolve => globalThis.setTimeout(resolve, 100))
    void Promise.race([end, timeout]).then(closeUnderlying, closeUnderlying)
  }
}

export class WebSocketV1Connection extends BaseConnection {
  readonly path: string
  readonly transport: 'ws' | 'wss'
  private ws: WebSocket | null = null
  private queue: WSMessageQueue | null = null
  private parser = new VideoRecordParser()
  private reading = false

  private url: string
  private relayAuth: Record<string, unknown> | null
  constructor(url: string, relayAuth: Record<string, unknown> | null, attemptId: string) {
    super(attemptId)
    this.url = url
    this.relayAuth = relayAuth
    this.transport = url.startsWith('wss:') ? 'wss' : 'ws'
    this.path = relayAuth ? 'wss-relay' : `${this.transport}-direct`
  }

  async connect(params: AttemptParams): Promise<void> {
    if (this.transport === 'ws' && location.protocol === 'https:') throw new Error('refusing mixed-content ws:// candidate')
    if (this.relayAuth && this.transport !== 'wss') throw new Error('refusing cleartext relayed WebSocket candidate')
    const opened = await openWebSocket(this.url, 5000)
    if (this.closed) {
      try { opened.ws.close() } catch { /* ignore */ }
      throw new CandidateCancelledError()
    }
    this.ws = opened.ws
    this.queue = opened.queue
    if (this.relayAuth) this.ws.send(JSON.stringify({ type: 'relay-auth', ...this.relayAuth }))
    await this.establish(
      params,
      bytes => this.ws?.send(new TextDecoder().decode(bytes)),
      async () => new TextEncoder().encode(ensureText(await this.queue!.read(), 'server-hello')),
      bytes => this.ws?.send(bytesCopy(bytes)),
      async () => ensureBinary(await this.queue!.read(), 'encrypted server-auth')
    )
    this.reading = true
    void this.readLoop()
  }

  protected writeControlEnvelope(envelope: Uint8Array): void {
    this.ws?.send(bytesCopy(envelope))
  }

  private async readLoop(): Promise<void> {
    try {
      while (!this.closed && this.reading) {
        const item = await this.queue!.read()
        if (item.type === 'close' || item.type === 'error') throw new Error(item.reason)
        if (item.type !== 'binary') continue
        const lane = item.data.length >= 12 ? new DataView(item.data.buffer, item.data.byteOffset, 12).getUint32(0, false) : -1
        if (lane === LANE_CONTROL) {
          const rec = await this.e2e!.decryptControl(item.data)
          if (rec.kind === KIND_END) this.handleEndOfControl()
          else this.handleControlPayload(rec.payload)
        } else if (lane === LANE_VIDEO) {
          const rec = await this.e2e!.decryptVideo(item.data, false)
          if (rec.kind !== KIND_END) {
            this.noteBytes(rec.payload.length)
            for (const frame of this.parser.push(rec.payload)) this.videoHandler?.(frame)
          }
        }
      }
    } catch (err) {
      if (!this.closed) {
        console.warn('[transport] websocket closed', err)
        this.controlHandler?.({ type: 'transport-closed' })
      }
    }
  }

  close(): void {
    this.closeWithEnd(() => {
      try { this.ws?.close() } catch { /* ignore */ }
    })
  }
}

// FrameReader needs to preserve frames already parsed out of a TCP/QUIC chunk.
// This subclass-shaped helper is intentionally tiny: protocol reads are
// strictly sequential on every v1 stream.
class BufferedFrameReader {
  private parser = new StreamFrameParser()
  private queue: Uint8Array[] = []
  private reader: ReadableStreamDefaultReader<Uint8Array>
  constructor(reader: ReadableStreamDefaultReader<Uint8Array>) {
    this.reader = reader
  }

  async read(): Promise<Uint8Array | null> {
    const queued = this.queue.shift()
    if (queued) return queued
    while (true) {
      const { value, done } = await this.reader.read()
      if (done) return null
      if (!value || value.length === 0) continue
      const frames = this.parser.push(value)
      if (frames.length) {
        this.queue.push(...frames.slice(1))
        return frames[0]
      }
    }
  }
}

class WebTransportV1Connection extends BaseConnection {
  readonly transport = 'wt'
  readonly path: string
  private wt: WebTransport | null = null
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null
  private frames: BufferedFrameReader | null = null

  private url: string
  private certHashes: string[]
  private relayAuth: Record<string, unknown> | null
  constructor(url: string, certHashes: string[], relayAuth: Record<string, unknown> | null, attemptId: string) {
    super(attemptId)
    this.url = url
    this.certHashes = certHashes
    this.relayAuth = relayAuth
    this.path = relayAuth ? 'wt-relay' : 'wt-direct'
  }

  async connect(params: AttemptParams): Promise<void> {
    if (typeof WebTransport === 'undefined') throw new Error('WebTransport is unavailable')
    const wt = new WebTransport(this.url, buildOptions(this.certHashes))
    this.wt = wt
    wt.closed.then(() => {
      if (!this.closed && this.wt === wt) this.controlHandler?.({ type: 'transport-closed' })
    }, () => {
      if (!this.closed && this.wt === wt) this.controlHandler?.({ type: 'transport-closed' })
    }).catch(() => { /* close notification is best effort */ })
    await wt.ready
    const bidi = await wt.createBidirectionalStream()
    this.writer = bidi.writable.getWriter()
    this.frames = new BufferedFrameReader(bidi.readable.getReader())
    if (this.relayAuth) await this.writer.write(frameStreamRecord(encodeJsonControl({ type: 'relay-auth', ...this.relayAuth })))
    await this.establish(
      params,
      bytes => void this.writer!.write(frameStreamRecord(bytes)),
      async () => {
        const frame = await this.frames!.read()
        if (!frame) throw new Error('WebTransport control stream closed during handshake')
        return frame
      },
      bytes => void this.writer!.write(frameStreamRecord(bytes)),
      async () => {
        const frame = await this.frames!.read()
        if (!frame) throw new Error('WebTransport control stream closed during authentication')
        return frame
      }
    )
    void this.readControlLoop()
    void this.readVideoStreams()
  }

  protected writeControlEnvelope(envelope: Uint8Array): Promise<void> {
    const writer = this.writer
    if (!writer) return Promise.resolve()
    return writer.write(frameStreamRecord(envelope)).catch(() => {
      if (!this.closed) this.controlHandler?.({ type: 'transport-closed' })
    })
  }

  private async readControlLoop(): Promise<void> {
    try {
      while (!this.closed) {
        const frame = await this.frames!.read()
        if (!frame) throw new Error('control stream closed')
        const rec = await this.e2e!.decryptControl(frame)
        if (rec.kind === KIND_END) this.handleEndOfControl()
        else this.handleControlPayload(rec.payload)
      }
    } catch (err) {
      if (!this.closed) {
        console.warn('[transport] webtransport control closed', err)
        this.controlHandler?.({ type: 'transport-closed' })
      }
    }
  }

  private async readVideoStreams(): Promise<void> {
    const wt = this.wt
    if (!wt) return
    try {
      const incoming = wt.incomingUnidirectionalStreams.getReader()
      while (!this.closed) {
        const { value, done } = await incoming.read()
        if (done) break
        if (value) void this.pumpVideo(value as unknown as ReadableStream<Uint8Array>)
      }
    } catch { /* session closed */ }
  }

  private async pumpVideo(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = new BufferedFrameReader(stream.getReader())
    const parser = new VideoRecordParser()
    try {
      while (!this.closed) {
        const envelope = await reader.read()
        if (!envelope) break
        const rec = await this.e2e!.decryptVideo(envelope, false)
        if (rec.kind === KIND_END) break
        this.noteBytes(rec.payload.length)
        for (const frame of parser.push(rec.payload)) this.videoHandler?.(frame)
      }
    } catch (err) {
      if (!this.closed) console.warn('[transport] webtransport video closed', err)
    }
  }

  close(): void {
    this.closeWithEnd(() => {
      try { void this.writer?.close() } catch { /* ignore */ }
      try { this.wt?.close() } catch { /* ignore */ }
    })
  }
}

interface RTCMessage {
  text?: string
  binary?: Uint8Array
  open?: boolean
  closed?: boolean
}

class RTCChannelQueue {
  private items: RTCMessage[] = []
  private waiter: ((item: RTCMessage) => void) | null = null
  readonly channel: RTCDataChannel
  constructor(channel: RTCDataChannel) {
    this.channel = channel
    channel.binaryType = 'arraybuffer'
    channel.addEventListener('message', event => {
      if (typeof event.data === 'string') this.push({ text: event.data })
      else if (event.data instanceof ArrayBuffer) this.push({ binary: new Uint8Array(event.data) })
    })
    channel.addEventListener('open', () => this.push({ open: true }))
    channel.addEventListener('close', () => this.push({ closed: true }))
  }
  read(): Promise<RTCMessage> {
    const item = this.items.shift()
    if (item) return Promise.resolve(item)
    return new Promise(resolve => { this.waiter = resolve })
  }
  private push(item: RTCMessage): void {
    if (this.waiter) {
      const wake = this.waiter
      this.waiter = null
      wake(item)
    } else this.items.push(item)
  }
}

export class WebRTCV1Connection extends BaseConnection {
  readonly transport = 'wrtc'
  readonly path = 'wrtc'
  private pc: RTCPeerConnection | null = null
  private control: RTCDataChannel | null = null
  private video: RTCDataChannel | null = null
  private controlQueue: RTCChannelQueue | null = null
  private videoQueue: RTCChannelQueue | null = null
  private reassembler = new VideoFragmentReassembler()
  private unsubscribeSignal: (() => void) | null = null
  private reading = false
  private remoteAnswerSet = false
  private pendingRemoteIce: Array<RTCIceCandidateInit | null> = []

  private candidate: Candidate
  private signaling: RelaySignaling
  private relaySessionId: string
  constructor(candidate: Candidate, signaling: RelaySignaling, relaySessionId: string, attemptId: string) {
    super(attemptId)
    this.candidate = candidate
    this.signaling = signaling
    this.relaySessionId = relaySessionId
  }

  async connect(params: AttemptParams): Promise<void> {
    if (typeof RTCPeerConnection === 'undefined') throw new Error('WebRTC is unavailable')
    const pc = new RTCPeerConnection({ iceServers: (this.candidate.ice_servers ?? []) as RTCIceServer[] })
    this.pc = pc
    this.control = pc.createDataChannel('control', { negotiated: true, id: 0, ordered: true })
    this.video = pc.createDataChannel('video', { negotiated: true, id: 1, ordered: false, maxRetransmits: 0 })
    this.controlQueue = new RTCChannelQueue(this.control)
    this.videoQueue = new RTCChannelQueue(this.video)

    const answerWaiter = this.waitForAnswer()
    pc.onicecandidate = (event) => {
      this.signaling.send({
        type: 'rtc-ice',
        relay_session_id: this.relaySessionId,
        attempt_id: this.attemptId,
        candidate: event.candidate?.candidate ?? '',
        sdpMid: event.candidate?.sdpMid ?? undefined,
        sdpMLineIndex: event.candidate?.sdpMLineIndex ?? undefined,
        usernameFragment: event.candidate?.usernameFragment ?? undefined
      })
    }
    this.unsubscribeSignal = this.signaling.onMessage(msg => {
      if (msg.type !== 'rtc-ice' || msg.attempt_id !== this.attemptId || !this.pc) return
      const candidateText = typeof msg.candidate === 'string' ? msg.candidate : ''
      const init: RTCIceCandidateInit = {
        candidate: candidateText,
        sdpMid: typeof msg.sdpMid === 'string' ? msg.sdpMid : undefined,
        sdpMLineIndex: typeof msg.sdpMLineIndex === 'number' ? msg.sdpMLineIndex : undefined,
        usernameFragment: typeof msg.usernameFragment === 'string' ? msg.usernameFragment : undefined
      }
      this.addRemoteIce(candidateText ? init : null)
    })

    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    this.signaling.send({ type: 'rtc-offer', relay_session_id: this.relaySessionId, attempt_id: this.attemptId, sdp: offer.sdp ?? '' })
    await answerWaiter
    await this.waitOpen(this.controlQueue, 'control')
    await this.waitOpen(this.videoQueue, 'video')

    await this.establish(
      params,
      bytes => this.sendRTCControlText(bytes),
      async () => this.readHandshakeText(),
      bytes => this.sendRTCControl(bytes),
      async () => this.readHandshakeBinary()
    )
    this.reading = true
    void this.readControlLoop()
    void this.readVideoLoop()
  }

  private waitForAnswer(): Promise<void> {
    return new Promise((resolve, reject) => {
      const off = this.signaling.onMessage(msg => {
        if (msg.attempt_id !== this.attemptId) return
        if (msg.type === 'error') {
          off()
          reject(signalError(msg, 'WebRTC signaling failed'))
          return
        }
        if (msg.type !== 'rtc-answer' || typeof msg.sdp !== 'string' || !this.pc) return
        off()
        this.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp }).then(() => {
          this.remoteAnswerSet = true
          this.flushRemoteIce()
          resolve()
        }, reject)
      })
    })
  }

  private addRemoteIce(init: RTCIceCandidateInit | null): void {
    const pc = this.pc
    if (!pc) return
    if (!this.remoteAnswerSet) {
      this.pendingRemoteIce.push(init)
      return
    }
    void pc.addIceCandidate(init).catch(err => console.warn('[transport] bad remote ICE candidate', err))
  }

  private flushRemoteIce(): void {
    const pc = this.pc
    if (!pc) return
    for (const init of this.pendingRemoteIce.splice(0)) {
      void pc.addIceCandidate(init).catch(err => console.warn('[transport] bad remote ICE candidate', err))
    }
  }

  private async waitOpen(queue: RTCChannelQueue, name: string): Promise<void> {
    if (queue.channel.readyState === 'open') return
    while (true) {
      const item = await queue.read()
      if (item.open) return
      if (item.closed) throw new Error(`WebRTC ${name} channel closed before opening`)
    }
  }

  private async readHandshakeText(): Promise<Uint8Array> {
    while (true) {
      const item = await this.controlQueue!.read()
      if (item.closed) throw new Error('WebRTC control channel closed during handshake')
      if (item.text) return new TextEncoder().encode(item.text)
    }
  }

  private async readHandshakeBinary(): Promise<Uint8Array> {
    while (true) {
      const item = await this.controlQueue!.read()
      if (item.closed) throw new Error('WebRTC control channel closed during authentication')
      if (item.binary) return item.binary
    }
  }

  private sendRTCControl(bytes: Uint8Array): void {
    const max = this.pc?.sctp?.maxMessageSize
    if (max && bytes.length > max) throw new Error('WebRTC control message exceeds negotiated SCTP maximum message size')
    this.control?.send(bytesCopy(bytes))
  }

  private sendRTCControlText(bytes: Uint8Array): void {
    const max = this.pc?.sctp?.maxMessageSize
    if (max && bytes.length > max) throw new Error('WebRTC handshake exceeds negotiated SCTP maximum message size')
    this.control?.send(new TextDecoder().decode(bytes))
  }

  protected writeControlEnvelope(envelope: Uint8Array): void {
    this.sendRTCControl(envelope)
  }

  private async readControlLoop(): Promise<void> {
    try {
      while (!this.closed && this.reading) {
        const item = await this.controlQueue!.read()
        if (item.closed) throw new Error('control channel closed')
        if (!item.binary) continue
        const rec = await this.e2e!.decryptControl(item.binary)
        if (rec.kind === KIND_END) this.handleEndOfControl()
        else this.handleControlPayload(rec.payload)
      }
    } catch (err) {
      if (!this.closed) {
        console.warn('[transport] webrtc control closed', err)
        this.controlHandler?.({ type: 'transport-closed' })
      }
    }
  }

  private async readVideoLoop(): Promise<void> {
    try {
      while (!this.closed && this.reading) {
        const item = await this.videoQueue!.read()
        if (item.closed) throw new Error('video channel closed')
        if (!item.binary) continue
        let rec
        try {
          rec = await this.e2e!.decryptVideo(item.binary, true)
        } catch (err) {
          // Unordered unreliable delivery can legitimately present a duplicate
          // or a fragment that has fallen behind the replay window. Rejection
          // means dropping that record, not terminating an otherwise healthy
          // video channel.
          if (err instanceof E2EReplayError) continue
          throw err
        }
        if (rec.kind === KIND_END) continue
        this.noteBytes(rec.payload.length)
        for (const frame of this.reassembler.push(rec.payload)) this.videoHandler?.(frame)
      }
    } catch (err) {
      if (!this.closed) {
        console.warn('[transport] webrtc video closed', err)
        this.controlHandler?.({ type: 'transport-closed' })
      }
    }
  }

  close(): void {
    this.closeWithEnd(() => {
      try { this.control?.close() } catch { /* ignore */ }
      try { this.video?.close() } catch { /* ignore */ }
      try { this.pc?.close() } catch { /* ignore */ }
      this.unsubscribeSignal?.()
    })
  }
}

export class Transport {
  private activeConnection: V1Connection | null = null
  private active: ActiveTransport = null
  private msgHandler: MessageHandler | null = null
  private videoHandler: VideoHandler | null = null
  private statsHandler: StatsHandler | null = null
  private statsTimer: number | undefined
  private bitrate = 0
  private windowBytes = 0
  private lastWindow = performance.now()
  private rtt = 0
  private rttAt = 0
  private pendingSince: number[] = []
  private relaySignaling: RelaySignaling | null = null
  private relaySession: { relaySessionId: string, clientSessionId: string, attemptId: string } | null = null
  private relayCloseListener: (() => void) | null = null
  onMessage(h: MessageHandler) { this.msgHandler = h }
  setVideoHandler(h: VideoHandler) { this.videoHandler = h }
  onStats(h: StatsHandler) { this.statsHandler = h }

  get connected(): boolean { return this.activeConnection !== null }
  get kind(): ActiveTransport { return this.active }

  async connect(opts: ConnectOptions): Promise<void> {
    this.close()
    try {
      try {
        if (opts.relay) await this.connectRelay(opts)
        else if (opts.direct) await this.connectDirect(opts)
        else throw new Error('no connection path configured')
      } catch (err) {
        // A lost selection acknowledgement makes the old client_session_id
        // ambiguous. The only unambiguous recovery is a fresh connect intent;
        // never select a sibling under the old identifier.
        if (!(err instanceof SelectionAmbiguousError)) throw err
        this.close()
        if (opts.relay) await this.connectRelay(opts)
        else if (opts.direct) await this.connectDirect(opts)
      }
      this.statsTimer = globalThis.setInterval(() => this.tickStats(), 1000)
    } catch (err) {
      this.close()
      throw err
    }
  }

  private async connectDirect(opts: ConnectOptions): Promise<void> {
    const direct = opts.direct!
    const clientSessionId = randomId('cs')
    const candidates: Candidate[] = []
    if (direct.wtUrl && typeof WebTransport !== 'undefined') {
      candidates.push({ attempt_id: randomAttemptId(), path: 'wt-direct', transport: 'wt', url: direct.wtUrl, })
    }
    const wtTransport = new URL(direct.wsUrl).protocol === 'wss:' ? 'wss' : 'ws'
    candidates.push({ attempt_id: randomAttemptId(), path: `${wtTransport}-direct`, transport: wtTransport, url: direct.wsUrl })
    const winner = await this.raceCandidates(candidates, null, clientSessionId, opts, direct)
    this.activate(winner)
  }

  private async connectRelay(opts: ConnectOptions): Promise<void> {
    const relay = opts.relay!
    this.relaySignaling = relay.signaling
    try {
      await relay.signaling.open()
      const clientSessionId = randomId('cs')
      const planPromise = new Promise<CandidatePlan>((resolve, reject) => {
        const off = relay.signaling.onMessage(msg => {
          if (msg.type === 'error' && msg.in_response_to === 'connect') {
            off()
            reject(signalError(msg, 'relay connect failed'))
          } else if (msg.type === 'candidates' && msg.client_session_id === clientSessionId) {
            off()
            try { resolve(parseCandidatePlan(msg, clientSessionId)) } catch (err) { reject(err) }
          }
        })
      })
      relay.signaling.sendConnect(relay.hostId, clientSessionId)
      const plan = await withTimeout(planPromise, 8000, 'timed out waiting for relay candidate plan')
      const winner = await this.raceCandidates(plan.candidates, plan, clientSessionId, opts, opts.direct)
      relay.signaling.send({
        type: 'connect-complete',
        relay_session_id: plan.relay_session_id,
        client_session_id: clientSessionId,
        attempt_id: winner.attemptId
      })
      this.relaySession = { relaySessionId: plan.relay_session_id, clientSessionId, attemptId: winner.attemptId }
      this.activate(winner)
      const connection = winner
      const off = relay.signaling.onMessage(msg => {
        if (msg.type === 'session-close' && msg.relay_session_id === plan.relay_session_id && msg.client_session_id === clientSessionId) {
          if (this.relayCloseListener === off) this.relayCloseListener = null
          off()
          this.relaySession = null
          connection.close()
          if (this.activeConnection === connection) this.handleControl({ type: 'transport-closed' })
        }
      })
      this.relayCloseListener = off
    } catch (err) {
      const terminal = classifyFailure(err) === 'forbidden' || err instanceof SelectionAmbiguousError
      // Relay-mediated setup can fail when a previously paired host is actually
      // reachable on the local network. Direct fallback keeps LAN operation
      // independent of relay availability and still reruns distance-e2e-v1.
      if (!terminal && opts.direct) {
        await this.connectDirect({ ...opts, relay: undefined })
        return
      }
      throw err
    }
  }

  private async raceCandidates(candidates: Candidate[], plan: CandidatePlan | null, clientSessionId: string, opts: ConnectOptions, direct: DirectConnectConfig | undefined): Promise<V1Connection> {
    const scopeFor = (candidate: Candidate) => candidateSuppressionScope(candidate, plan, opts)
    const usable = candidates.filter(c => !candidateSuppressed(c, scopeFor(c)) && !(c.transport === 'ws' && location.protocol === 'https:'))
    if (!usable.length) throw new Error('no usable transport candidates')
    let next = 0
    interface Handle { conn: V1Connection | null, cancelled: boolean }
    const handles = new Map<Candidate, Handle>()
    const running = new Map<Candidate, Promise<{ conn: V1Connection | null, candidate: Candidate, err?: unknown }>>()
    const failures: unknown[] = []
    const selections = new AttemptSelectionCoordinator()

    const launch = (candidate: Candidate) => {
      const handle: Handle = { conn: null, cancelled: false }
      handles.set(candidate, handle)
      const promise = this.tryCandidate(candidate, plan, clientSessionId, opts, direct, handle, selections)
        .then(conn => ({ conn, candidate }))
        .catch(err => ({ conn: null, candidate, err }))
      running.set(candidate, promise)
    }

    while (next < Math.min(2, usable.length)) launch(usable[next++])
    while (running.size) {
      const result = await Promise.race(running.values())
      running.delete(result.candidate)
      if (result.conn) {
        for (const [candidate, handle] of handles) {
          if (candidate === result.candidate) continue
          handle.cancelled = true
          handle.conn?.close()
        }
        clearCandidateFailure(result.candidate, scopeFor(result.candidate))
        return result.conn
      }
      if (result.err instanceof CandidateCancelledError) continue
      if (result.err instanceof SelectionAmbiguousError) {
        for (const handle of handles.values()) {
          handle.cancelled = true
          handle.conn?.close()
        }
        throw result.err
      }
      failures.push(result.err)
      recordCandidateFailure(result.candidate, scopeFor(result.candidate))
      if (plan) this.reportFailure(plan, clientSessionId, result.candidate, result.err)
      if (next < usable.length) launch(usable[next++])
    }
    const first = failures[0]
    throw first instanceof Error ? first : new Error('all transport candidates failed')
  }

  private reportFailure(plan: CandidatePlan, clientSessionId: string, candidate: Candidate, err: unknown): void {
    try {
      this.relaySignaling?.send({
        type: 'failure-report',
        relay_session_id: plan.relay_session_id,
        client_session_id: clientSessionId,
        attempt_id: candidate.attempt_id,
        failure_class: classifyFailure(err),
        code: err instanceof Error && /timeout|timed out/.test(err.message) ? 'timeout' : 'connect-failed'
      })
    } catch { /* signaling may already be down */ }
  }

  private async tryCandidate(candidate: Candidate, plan: CandidatePlan | null, clientSessionId: string, opts: ConnectOptions, direct: DirectConnectConfig | undefined, handle: { conn: V1Connection | null, cancelled: boolean } | undefined, selections: AttemptSelectionCoordinator): Promise<V1Connection> {
    const budget = plan ? candidateBudget(plan, candidate) : candidate.transport === 'wt' ? 1500 : 2000
    const relayAuth = plan && candidate.client_relay_token ? {
      relay_session_id: plan.relay_session_id,
      attempt_id: candidate.attempt_id,
      client_relay_token: candidate.client_relay_token
    } : null
    let conn: V1Connection
    if (candidate.transport === 'wt') {
      if (!candidate.url) throw new Error('WT candidate has no URL')
      const advertised = [candidate.cert_sha256, candidate.next_cert_sha256].filter((v): v is string => typeof v === 'string' && isValidFingerprint(v))
      const hashes = advertised.length ? advertised : (candidate.path === 'wt-direct' ? direct?.wtCertHashes ?? [] : [])
      conn = new WebTransportV1Connection(candidate.url, hashes, relayAuth, candidate.attempt_id)
    } else if (candidate.transport === 'ws' || candidate.transport === 'wss') {
      if (!candidate.url) throw new Error('WebSocket candidate has no URL')
      conn = new WebSocketV1Connection(candidate.url, relayAuth, candidate.attempt_id)
    } else if (candidate.transport === 'wrtc') {
      if (!plan || !this.relaySignaling) throw new Error('WebRTC requires relay signaling')
      conn = new WebRTCV1Connection(candidate, this.relaySignaling, plan.relay_session_id, candidate.attempt_id)
    } else {
      throw new Error(`unsupported candidate transport ${candidate.transport}`)
    }

    if (handle) handle.conn = conn
    if (handle?.cancelled) {
      conn.close()
      throw new CandidateCancelledError()
    }
    const params: AttemptParams = {
      hostId: plan ? '' : '',
      clientSessionId,
      attemptId: candidate.attempt_id,
      deviceId: opts.deviceId,
      identity: opts.identity,
      sessionKey: opts.sessionKey,
      agent: opts.agent
    }
    if (plan && opts.relay) params.hostId = opts.relay.hostId
    try {
      const started = performance.now()
      await withTimeout(conn.connect(params), budget, 'candidate budget expired')
      if (handle?.cancelled) throw new CandidateCancelledError()
      await selections.select(conn, clientSessionId, () => budget - (performance.now() - started), () => !!handle?.cancelled)
      if (handle?.cancelled) throw new CandidateCancelledError()
      return conn
    } catch (err) {
      conn.close()
      throw err
    }
  }

  private activate(conn: V1Connection): void {
    conn.setControlHandler(msg => this.handleControl(msg))
    conn.setVideoHandler(frame => this.videoHandler?.(frame))
    this.activeConnection = conn
    this.active = conn.transport === 'wss' ? 'wss' : conn.transport === 'wrtc' ? 'wrtc' : conn.transport === 'wt' ? 'wt' : 'ws'
  }

  private handleControl(msg: ControlMessage): void {
    if (msg.type === 'transport-closed' && this.relaySession && this.relaySignaling?.isOpen) {
      const session = this.relaySession
      this.relaySession = null
      try {
        this.relaySignaling.send({
          type: 'failure-report',
          relay_session_id: session.relaySessionId,
          client_session_id: session.clientSessionId,
          attempt_id: session.attemptId,
          failure_class: 'transport',
          code: 'transport-closed'
        })
      } catch { /* signaling may already be down */ }
    }
    if ((msg.type === 'displays' || msg.type === 'started') && this.pendingSince.length) {
      this.rttAt = performance.now()
      this.rtt = Math.round(this.rttAt - this.pendingSince.shift()!)
    }
    this.msgHandler?.(msg)
  }

  send(msg: ClientMessage | { type: 'request-keyframe' }): void {
    if (!this.activeConnection) throw new Error('not connected')
    if (msg.type === 'list-displays' || msg.type === 'start') this.pendingSince.push(performance.now())
    this.activeConnection.sendControlJson(msg)
  }

  requestKeyframe(): void {
    this.send({ type: 'request-keyframe' })
  }

  listDisplays(): void { this.send({ type: 'list-displays' }) }
  start(displayId: number, opts: { fps?: number; codec?: string; bitrate?: number } = {}): void {
    this.send({ type: 'start', display_id: displayId, ...opts })
  }
  stop(): void { this.send({ type: 'stop' }) }

  getStats(): TransportStats {
    return { bitrate: this.bitrate, rtt: this.rtt, rttAt: this.rttAt, rxBytes: this.activeConnection?.rxBytes ?? 0 }
  }

  close(): void {
    if (this.statsTimer) globalThis.clearInterval(this.statsTimer)
    this.statsTimer = undefined
    this.relayCloseListener?.()
    this.relayCloseListener = null
    const session = this.relaySession
    if (session && this.relaySignaling?.isOpen) {
      try {
        this.relaySignaling.send({ type: 'session-close', relay_session_id: session.relaySessionId, client_session_id: session.clientSessionId, attempt_id: session.attemptId, reason: 'user-disconnect' })
      } catch { /* signaling already closed */ }
    }
    this.relaySession = null
    try { this.activeConnection?.close() } catch { /* transport close must be idempotent */ }
    this.activeConnection = null
    this.active = null
    this.relaySignaling?.close()
    this.relaySignaling = null
    this.bitrate = 0
    this.windowBytes = 0
    this.rtt = 0
    this.rttAt = 0
    this.pendingSince = []
  }

  private tickStats(): void {
    const now = performance.now()
    const dt = (now - this.lastWindow) / 1000
    const rx = this.activeConnection?.rxBytes ?? 0
    const delta = rx - this.windowBytes
    this.windowBytes = rx
    if (dt > 0) this.bitrate = Math.max(0, Math.round((delta * 8) / dt))
    this.lastWindow = now
    this.statsHandler?.(this.getStats())
  }
}
