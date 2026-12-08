import { AgentHttpError, type PairingEndpoints } from './pairing/protocol'

export interface RelayConfig {
  baseUrl: string
  accessToken: string
}

export interface RelayHost {
  host_id: string
  name: string
  online: boolean
  transports: string[]
  direct_endpoints?: Array<Record<string, unknown>>
}

export interface IceServer {
  urls: string | string[]
  username?: string
  credential?: string
}

export interface Candidate {
  attempt_id: string
  path: string
  transport: 'wt' | 'wrtc' | 'ws' | 'wss' | string
  url?: string
  scope?: string
  cert_sha256?: string
  next_cert_sha256?: string
  rank?: number
  client_relay_token?: string
  ice_servers?: IceServer[]
}

export interface CandidatePlan {
  relay_session_id: string
  client_session_id: string
  race_group: string[]
  budgets_ms: Record<string, number>
  candidates: Candidate[]
}

const RELAY_CONFIG_KEY = 'distance-relay-config-v1'
const SUPPRESSION_KEY = 'distance-relay-candidate-failures-v1'

export function normalizeRelayBaseUrl(value: string): string {
  const clean = value.trim().replace(/\/+$/, '')
  if (!clean) return ''
  const url = new URL(clean)
  if (url.protocol !== 'https:') throw new Error('Relay URL must use HTTPS')
  return url.toString().replace(/\/+$/, '')
}

export function loadRelayConfig(): RelayConfig {
  try {
    const parsed = JSON.parse(localStorage.getItem(RELAY_CONFIG_KEY) ?? '{}') as Partial<RelayConfig>
    return { baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : '', accessToken: typeof parsed.accessToken === 'string' ? parsed.accessToken : '' }
  } catch {
    return { baseUrl: '', accessToken: '' }
  }
}

export function relayConfigForSave(existing: RelayConfig, entered: RelayConfig): RelayConfig {
  const baseUrl = normalizeRelayBaseUrl(entered.baseUrl)
  const previousBaseUrl = normalizeRelayBaseUrl(existing.baseUrl)
  // A relay bearer token is authority for one origin. Any origin change drops
  // it unconditionally: because a password field can still display the old
  // secret, string comparison cannot distinguish an explicit re-entry from a
  // stale control value. The user enters the token again after changing origin.
  return { baseUrl, accessToken: baseUrl === previousBaseUrl ? entered.accessToken.trim() : '' }
}

export function saveRelayConfig(config: RelayConfig): void {
  const normalized = relayConfigForSave(loadRelayConfig(), config)
  localStorage.setItem(RELAY_CONFIG_KEY, JSON.stringify(normalized))
}

export function relayConfigured(config = loadRelayConfig()): boolean {
  return !!config.baseUrl && !!config.accessToken
}

async function relayJson<T>(config: RelayConfig, method: string, path: string, body?: unknown): Promise<T> {
  const base = normalizeRelayBaseUrl(config.baseUrl)
  if (!base || !config.accessToken) throw new AgentHttpError(0, 'relay is not configured')
  let res: Response
  try {
    res = await fetch(`${base}${path}`, {
      method,
      credentials: 'omit',
      cache: 'no-store',
      headers: {
        authorization: `Bearer ${config.accessToken}`,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  } catch (err) {
    throw new AgentHttpError(0, err instanceof Error ? err.message : 'relay is unreachable')
  }
  if (!res.ok) {
    let message = res.statusText || `HTTP ${res.status}`
    try {
      const parsed = await res.json() as { error?: unknown, message?: unknown }
      if (typeof parsed.error === 'string') message = parsed.error
      else if (typeof parsed.message === 'string') message = parsed.message
    } catch { /* non-JSON error */ }
    throw new AgentHttpError(res.status, message)
  }
  return await res.json() as T
}

export async function listRelayHosts(config: RelayConfig): Promise<RelayHost[]> {
  const res = await relayJson<{ hosts?: unknown }>(config, 'GET', '/v1/hosts')
  if (!Array.isArray(res.hosts)) throw new AgentHttpError(0, 'relay returned a malformed host list')
  return res.hosts.filter((h): h is RelayHost => !!h && typeof h === 'object' &&
    typeof (h as RelayHost).host_id === 'string' && typeof (h as RelayHost).name === 'string')
}

// pairWithAgent calls /pair/v1/start and /pair/v1/finish. This adapter maps
// those exact end-to-end SPAKE2 bodies onto the relay's host-scoped proxy API;
// the relay remains a transport for opaque pairing bytes.
export class RelayPairingEndpoints implements PairingEndpoints {
  private config: RelayConfig
  private hostId: string
  constructor(config: RelayConfig, hostId: string) {
    this.config = config
    this.hostId = hostId
  }
  async post(path: string, body: unknown): Promise<unknown> {
    if (path !== '/pair/v1/start' && path !== '/pair/v1/finish') throw new AgentHttpError(404, 'unsupported relay pairing endpoint')
    return relayJson(this.config, 'POST', `/v1/hosts/${encodeURIComponent(this.hostId)}${path}`, body)
  }
  async get(): Promise<unknown> {
    throw new AgentHttpError(404, 'relay pairing does not expose agent metadata endpoints')
  }
}

export class SignalingError extends Error {
  readonly code: string
  constructor(message: string, code = 'internal-error') {
    super(message)
    this.code = code
  }
}

type SignalHandler = (msg: Record<string, unknown>) => void
const SIGNALING_MAX_BYTES = 64 * 1024

export class RelaySignaling {
  private ws: WebSocket | null = null
  private handlers = new Set<SignalHandler>()
  private authenticated = false

  private config: RelayConfig
  constructor(config: RelayConfig) {
    this.config = config
  }

  get baseUrl(): string {
    return normalizeRelayBaseUrl(this.config.baseUrl)
  }

  get isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN && this.authenticated
  }

  async open(timeoutMs = 5000): Promise<void> {
    const base = normalizeRelayBaseUrl(this.config.baseUrl)
    const url = new URL(`${base}/v1/signal`)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    if (url.protocol === 'ws:' && location.protocol === 'https:') throw new SignalingError('refusing mixed-content relay websocket', 'bad-request')
    const ws = new WebSocket(url)
    this.ws = ws
    const messages: Array<Record<string, unknown>> = []
    const waiters: Array<() => void> = []
    const notify = () => {
      for (const wake of waiters.splice(0)) wake()
    }
    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string' || new TextEncoder().encode(event.data).length > SIGNALING_MAX_BYTES) return
      try {
        const msg = JSON.parse(event.data) as Record<string, unknown>
        if (!this.authenticated) {
          messages.push(msg)
          notify()
          return
        }
        for (const h of this.handlers) h(msg)
      } catch { /* malformed relay signaling ignored */ }
    })
    ws.addEventListener('close', notify)
    ws.addEventListener('error', notify)

    await new Promise<void>((resolve, reject) => {
      const timer = globalThis.setTimeout(() => reject(new SignalingError('timed out opening relay signaling', 'timeout')), timeoutMs)
      ws.addEventListener('open', () => {
        globalThis.clearTimeout(timer)
        resolve()
      }, { once: true })
      ws.addEventListener('error', () => {
        globalThis.clearTimeout(timer)
        reject(new SignalingError('relay signaling connection failed', 'transport'))
      }, { once: true })
    })

    ws.send(JSON.stringify({ type: 'auth', access_token: this.config.accessToken }))
    const deadline = performance.now() + timeoutMs
    while (performance.now() < deadline) {
      const auth = messages.shift()
      if (auth) {
        if (auth.type === 'auth-ok') {
          this.authenticated = true
          messages.length = 0
          return
        }
        if (auth.type === 'error') throw signalError(auth, 'relay authentication failed')
      }
      if (ws.readyState !== WebSocket.OPEN) throw new SignalingError('relay signaling closed during authentication', 'transport')
      await new Promise<void>(resolve => {
        const timer = globalThis.setTimeout(resolve, Math.max(1, deadline - performance.now()))
        waiters.push(() => {
          globalThis.clearTimeout(timer)
          resolve()
        })
      })
    }
    throw new SignalingError('timed out waiting for relay auth-ok', 'timeout')
  }

  onMessage(handler: SignalHandler): () => void {
    this.handlers.add(handler)
    return () => this.handlers.delete(handler)
  }

  send(msg: Record<string, unknown>): void {
    if (!this.isOpen) throw new SignalingError('relay signaling is not authenticated', 'unauthenticated')
    const text = JSON.stringify(msg)
    if (new TextEncoder().encode(text).length > 64 * 1024) throw new SignalingError('signaling message exceeds 64 KiB', 'bad-request')
    this.ws?.send(text)
  }

  sendConnect(hostId: string, clientSessionId: string): void {
    const capabilities: string[] = []
    if (typeof WebTransport !== 'undefined') capabilities.push('wt')
    if (typeof RTCPeerConnection !== 'undefined') capabilities.push('wrtc')
    capabilities.push('ws', 'wss')
    this.send({
      type: 'connect',
      host_id: hostId,
      client_session_id: clientSessionId,
      capabilities,
      browser_https_page: location.protocol === 'https:'
    })
  }

  close(): void {
    try { this.ws?.close() } catch { /* already closed */ }
    this.ws = null
    this.authenticated = false
  }
}

export function signalError(msg: Record<string, unknown>, fallback = 'relay protocol error'): SignalingError {
  const code = typeof msg.code === 'string' ? msg.code : 'internal-error'
  const text = typeof msg.message === 'string' ? msg.message : fallback
  return new SignalingError(text, code)
}

export function randomId(prefix: string): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return `${prefix}_${[...bytes].map(b => b.toString(16).padStart(2, '0')).join('')}`
}

interface SuppressionEntry { count: number, until: number }
type SuppressionMap = Record<string, SuppressionEntry>

function readSuppressions(): SuppressionMap {
  try {
    const parsed = JSON.parse(localStorage.getItem(SUPPRESSION_KEY) ?? '{}') as SuppressionMap
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch { return {} }
}

function writeSuppressions(values: SuppressionMap): void {
  localStorage.setItem(SUPPRESSION_KEY, JSON.stringify(values))
}

export function candidateKey(candidate: Candidate, scope = ''): string {
  return JSON.stringify([scope, candidate.path, candidate.transport, candidate.url ?? ''])
}

export function candidateSuppressed(candidate: Candidate, scope = '', now = Date.now()): boolean {
  const entry = readSuppressions()[candidateKey(candidate, scope)]
  return !!entry && entry.until > now && entry.count >= 2
}

export function recordCandidateFailure(candidate: Candidate, scope = '', now = Date.now()): void {
  const all = readSuppressions()
  const key = candidateKey(candidate, scope)
  const previous = all[key]
  const count = previous && previous.until > now - 60_000 ? previous.count + 1 : 1
  const backoff = Math.min(30_000, 1000 * 2 ** Math.min(count, 5))
  all[key] = { count, until: now + backoff }
  writeSuppressions(all)
}

export function clearCandidateFailure(candidate: Candidate, scope = ''): void {
  const all = readSuppressions()
  delete all[candidateKey(candidate, scope)]
  writeSuppressions(all)
}

export function candidateBudget(plan: CandidatePlan, candidate: Candidate): number {
  const key = candidate.transport === 'wss' ? 'ws' : candidate.transport
  const fallback = candidate.transport === 'wt' ? 1500 : candidate.transport === 'wrtc' ? 4000 : 2000
  const value = plan.budgets_ms?.[key]
  return Number.isFinite(value) && value > 0 ? value : fallback
}

export function parseCandidatePlan(msg: Record<string, unknown>, clientSessionId: string): CandidatePlan {
  if (msg.type !== 'candidates') throw signalError(msg, 'expected candidate plan')
  if (typeof msg.relay_session_id !== 'string' || msg.client_session_id !== clientSessionId || !Array.isArray(msg.candidates)) {
    throw new SignalingError('relay returned a malformed candidate plan', 'bad-request')
  }
  const candidates = msg.candidates.filter((c): c is Candidate => !!c && typeof c === 'object' &&
    typeof (c as Candidate).attempt_id === 'string' && typeof (c as Candidate).path === 'string' && typeof (c as Candidate).transport === 'string')
  return {
    relay_session_id: msg.relay_session_id,
    client_session_id: clientSessionId,
    race_group: Array.isArray(msg.race_group) ? msg.race_group.filter((v): v is string => typeof v === 'string') : [],
    budgets_ms: msg.budgets_ms && typeof msg.budgets_ms === 'object' ? msg.budgets_ms as Record<string, number> : {},
    candidates
  }
}
