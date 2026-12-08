import { ed25519, x25519 } from '@noble/curves/ed25519'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha256'
import { b64urlDecode, b64urlEncode, bufferBytes, bytesToHex, concatBytes, equalBytes, utf8 } from './pairing/encoding'
import { deviceIdForPublicKey, signIdentity, type IdentityKeyMaterial } from './pairing/identity'

export const E2E_VERSION = 'distance-e2e-v1'
export const LANE_CONTROL = 0
export const LANE_VIDEO = 1
export const KIND_CONTROL = 1
export const KIND_VIDEO = 2
export const KIND_VIDEO_FRAGMENT = 3
export const KIND_END = 4
export const MAX_HANDSHAKE_JSON = 4096
export const MAX_RECORD_PLAINTEXT = 4 * 1024 * 1024
export const MAX_ENVELOPE = 12 + MAX_RECORD_PLAINTEXT + 16
const RECORD_AAD_PREFIX = utf8('distance-e2e-record-v1')
const CLIENT_AUTH_PREFIX = utf8('distance-e2e-client-auth-v1')
const SERVER_AUTH_PREFIX = utf8('distance-e2e-server-auth-v1')
const COUNTER_LIMIT = 1n << 24n
const AES_BLOCK_LIMIT = 2 ** 34

const CONTROL_C2A_INFO = 'distance-e2e-v1/control/client-to-agent'
const CONTROL_A2C_INFO = 'distance-e2e-v1/control/agent-to-client'
const VIDEO_A2C_INFO = 'distance-e2e-v1/video/agent-to-client'

export class E2EError extends Error {}
export class E2EVersionError extends E2EError {}
export class E2EAuthenticationError extends E2EError {}
export class E2EReplayError extends E2EAuthenticationError {}

export interface ClientHelloFields {
  deviceId: string
  hostId: string
  clientSessionId: string
  attemptId: string
}

export interface ClientHelloState {
  privateKey: Uint8Array
  publicKey: Uint8Array
  clientNonce: Uint8Array
  payload: Uint8Array
}

export interface AgentIdentity {
  deviceId: string
  publicKey: Uint8Array
}

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length)
  globalThis.crypto.getRandomValues(out)
  return out
}

export function strictB64urlDecode(text: unknown, length: number, field: string): Uint8Array {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw new E2EError(`${field} is not unpadded base64url`)
  const out = b64urlDecode(text)
  if (out.length !== length) throw new E2EError(`${field} has invalid length`)
  return out
}

export function u32be(value: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, value, false)
  return out
}

export function frameStreamRecord(payload: Uint8Array): Uint8Array {
  return concatBytes(u32be(payload.length), payload)
}

export class StreamFrameParser {
  private pending = new Uint8Array(0)
  private maxFrame: number
  constructor(maxFrame = MAX_ENVELOPE) {
    this.maxFrame = maxFrame
  }

  push(chunk: Uint8Array): Uint8Array[] {
    this.pending = bufferBytes(concatBytes(this.pending, chunk))
    const out: Uint8Array[] = []
    while (this.pending.length >= 4) {
      const len = new DataView(this.pending.buffer, this.pending.byteOffset, 4).getUint32(0, false)
      if (len === 0 || len > this.maxFrame) throw new E2EError(`invalid stream frame length ${len}`)
      if (this.pending.length < 4 + len) break
      out.push(this.pending.slice(4, 4 + len))
      this.pending = this.pending.slice(4 + len)
    }
    return out
  }

  finish(): void {
    if (this.pending.length) throw new E2EError('truncated stream frame')
  }
}

function nonceFor(lane: number, counter: bigint): Uint8Array {
  const out = new Uint8Array(12)
  const view = new DataView(out.buffer)
  view.setUint32(0, lane, false)
  view.setBigUint64(4, counter, false)
  return out
}

function aadFor(lane: number, counter: bigint): Uint8Array {
  return concatBytes(RECORD_AAD_PREFIX, nonceFor(lane, counter))
}

function transcriptHash(clientHello: Uint8Array, serverHello: Uint8Array): Uint8Array {
  return sha256(concatBytes(u32be(clientHello.length), clientHello, u32be(serverHello.length), serverHello))
}

async function importAesKey(bytes: Uint8Array, usages: KeyUsage[]): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey('raw', bufferBytes(bytes), { name: 'AES-GCM', length: 256 }, false, usages)
}

function zero(bytes: Uint8Array): void {
  bytes.fill(0)
}

// Known small-order/invalid Montgomery u-coordinate encodings. The scalar
// multiplication output check below is the mandatory defense; this input
// rejection makes the failure explicit before key derivation.
const LOW_ORDER_INPUTS = new Set([
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0100000000000000000000000000000000000000000000000000000000000000',
  'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
  '5f9c95bca3508c24b1d0b1559c83ef5b04445c42f1aa5d6e62a4c3399d9f8f00',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'
])

function validateServerPublicKey(publicKey: Uint8Array): void {
  if (publicKey.length !== 32) throw new E2EAuthenticationError('invalid X25519 public key length')
  if (LOW_ORDER_INPUTS.has(bytesToHex(publicKey))) throw new E2EAuthenticationError('low-order X25519 public key')
}

export function createClientHello(fields: ClientHelloFields, random: (length: number) => Uint8Array = randomBytes): ClientHelloState {
  const privateKey = random(32)
  // X25519 secret keys are clamped internally by noble; the random input is
  // still erased after the one ephemeral use required by the specification.
  const publicKey = x25519.getPublicKey(privateKey)
  const clientNonce = random(16)
  const payload = utf8(JSON.stringify({
    type: 'client-hello',
    version: E2E_VERSION,
    device_id: fields.deviceId,
    host_id: fields.hostId,
    client_session_id: fields.clientSessionId,
    attempt_id: fields.attemptId,
    client_nonce: b64urlEncode(clientNonce),
    x25519_client: b64urlEncode(publicKey)
  }))
  if (payload.length > MAX_HANDSHAKE_JSON) throw new E2EError('client-hello is too large')
  return { privateKey, publicKey, clientNonce, payload }
}

export interface EstablishedE2E {
  session: E2ESession
  transcriptHash: Uint8Array
  serverHello: ServerHello
}

export interface ServerHello {
  agentDeviceId: string
  hostId: string
  clientSessionId: string
  attemptId: string
  serverNonce: Uint8Array
  x25519Server: Uint8Array
}

export function parseServerHello(payload: Uint8Array): ServerHello {
  if (payload.length > MAX_HANDSHAKE_JSON) throw new E2EError('server-hello is too large')
  let msg: Record<string, unknown>
  try { msg = JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown> } catch { throw new E2EError('server-hello is malformed JSON') }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw new E2EError('server-hello is malformed JSON')
  if (msg.version !== E2E_VERSION) throw new E2EVersionError('unknown end-to-end protocol version')
  if (msg.type !== 'server-hello') throw new E2EError('expected server-hello')
  if (typeof msg.agent_device_id !== 'string' || typeof msg.host_id !== 'string' ||
      typeof msg.client_session_id !== 'string' || typeof msg.attempt_id !== 'string') {
    throw new E2EError('server-hello is missing required fields')
  }
  return {
    agentDeviceId: msg.agent_device_id,
    hostId: msg.host_id,
    clientSessionId: msg.client_session_id,
    attemptId: msg.attempt_id,
    serverNonce: strictB64urlDecode(msg.server_nonce, 16, 'server_nonce'),
    x25519Server: strictB64urlDecode(msg.x25519_server, 32, 'x25519_server')
  }
}

export async function establishClientE2E(
  hello: ClientHelloState,
  fields: ClientHelloFields,
  serverHelloBytes: Uint8Array,
  pairingSessionKey: Uint8Array,
  agent: AgentIdentity
): Promise<EstablishedE2E> {
  const server = parseServerHello(serverHelloBytes)
  if (server.clientSessionId !== fields.clientSessionId || server.attemptId !== fields.attemptId) {
    throw new E2EAuthenticationError('server-hello does not match this attempt')
  }
  // Direct clients do not necessarily know whether a paired agent is enrolled
  // with a relay. They send an empty host_id and accept the enrolled host_id
  // returned by such an agent; relay-mediated clients know the expected relay
  // host identity and must match it exactly.
  if (fields.hostId && server.hostId !== fields.hostId) throw new E2EAuthenticationError('server-hello host_id mismatch')
  if (server.agentDeviceId !== agent.deviceId || deviceIdForPublicKey(agent.publicKey) !== server.agentDeviceId) {
    throw new E2EAuthenticationError('server device identity does not match the stored pairing')
  }
  validateServerPublicKey(server.x25519Server)

  let shared: Uint8Array
  try {
    shared = x25519.getSharedSecret(hello.privateKey, server.x25519Server)
  } catch {
    throw new E2EAuthenticationError('invalid X25519 public key')
  } finally {
    zero(hello.privateKey)
  }
  if (shared.length !== 32 || equalBytes(shared, new Uint8Array(32))) {
    zero(shared)
    throw new E2EAuthenticationError('invalid all-zero X25519 shared secret')
  }

  const transcript = transcriptHash(hello.payload, serverHelloBytes)
  const ikm = concatBytes(shared, pairingSessionKey)
  const keyBytes = {
    controlC2A: hkdf(sha256, ikm, transcript, utf8(CONTROL_C2A_INFO), 32),
    controlA2C: hkdf(sha256, ikm, transcript, utf8(CONTROL_A2C_INFO), 32),
    videoA2C: hkdf(sha256, ikm, transcript, utf8(VIDEO_A2C_INFO), 32)
  }
  zero(shared)
  zero(ikm)
  const session = new E2ESession(
    await importAesKey(keyBytes.controlC2A, ['encrypt']),
    await importAesKey(keyBytes.controlA2C, ['decrypt']),
    await importAesKey(keyBytes.videoA2C, ['decrypt']),
    transcript,
    agent
  )
  zero(keyBytes.controlC2A)
  zero(keyBytes.controlA2C)
  zero(keyBytes.videoA2C)
  return { session, transcriptHash: transcript, serverHello: server }
}

export class ReplayWindow {
  private highest = -1n
  private bitmap = 0n
  private size: number
  private maskValue: bigint
  constructor(size = 2048) {
    this.size = size
    this.maskValue = (1n << BigInt(size)) - 1n
  }

  wouldAccept(counter: bigint): boolean {
    if (counter < 0n) return false
    if (this.highest < 0n || counter > this.highest) return true
    const diff = this.highest - counter
    if (diff >= BigInt(this.size)) return false
    return ((this.bitmap >> diff) & 1n) === 0n
  }

  mark(counter: bigint): void {
    if (this.highest < 0n) {
      this.highest = counter
      this.bitmap = 1n
      return
    }
    if (counter > this.highest) {
      const diff = counter - this.highest
      this.bitmap = (diff >= BigInt(this.size) ? 1n : ((this.bitmap << diff) | 1n)) & this.maskValue
      this.highest = counter
      return
    }
    const diff = this.highest - counter
    this.bitmap = (this.bitmap | (1n << diff)) & this.maskValue
  }
}

export interface DecryptedRecord {
  lane: number
  counter: bigint
  kind: number
  payload: Uint8Array
}

export class E2ESession {
  private sendControlCounter = 0n
  private recvControlCounter = 0n
  private recvVideoCounter = 0n
  private videoReplay = new ReplayWindow()
  private controlSendBlocks = 0
  private controlRecvBlocks = 0
  private videoRecvBlocks = 0

  private controlSendKey: CryptoKey
  private controlRecvKey: CryptoKey
  private videoRecvKey: CryptoKey
  readonly transcriptHash: Uint8Array
  private agent: AgentIdentity

  constructor(controlSendKey: CryptoKey, controlRecvKey: CryptoKey, videoRecvKey: CryptoKey, transcriptHash: Uint8Array, agent: AgentIdentity) {
    this.controlSendKey = controlSendKey
    this.controlRecvKey = controlRecvKey
    this.videoRecvKey = videoRecvKey
    this.transcriptHash = transcriptHash
    this.agent = agent
  }

  private async encryptWith(key: CryptoKey, lane: number, counter: bigint, kind: number, payload: Uint8Array): Promise<Uint8Array> {
    if (counter >= COUNTER_LIMIT) throw new E2EError('lane counter limit reached; reconnect required')
    if (payload.length + 1 > MAX_RECORD_PLAINTEXT) throw new E2EError('encrypted record plaintext exceeds 4 MiB')
    if (lane === LANE_CONTROL) {
      const blocks = Math.ceil((payload.length + 1) / 16) + 1
      if (this.controlSendBlocks + blocks >= AES_BLOCK_LIMIT) throw new E2EError('control lane AES block limit reached; reconnect required')
      this.controlSendBlocks += blocks
    }
    const nonce = nonceFor(lane, counter)
    const plaintext = concatBytes(new Uint8Array([kind]), payload)
    const sealed = new Uint8Array(await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: bufferBytes(nonce), additionalData: bufferBytes(aadFor(lane, counter)), tagLength: 128 },
      key,
      bufferBytes(plaintext)
    ))
    return concatBytes(nonce, sealed)
  }

  async encryptControl(payload: Uint8Array): Promise<Uint8Array> {
    const counter = this.sendControlCounter++
    return this.encryptWith(this.controlSendKey, LANE_CONTROL, counter, KIND_CONTROL, payload)
  }

  async encryptControlEnd(): Promise<Uint8Array> {
    const counter = this.sendControlCounter++
    return this.encryptWith(this.controlSendKey, LANE_CONTROL, counter, KIND_END, new Uint8Array(0))
  }

  async buildClientAuth(identity: IdentityKeyMaterial): Promise<Uint8Array> {
    const sig = await signIdentity(identity, concatBytes(CLIENT_AUTH_PREFIX, this.transcriptHash))
    return utf8(JSON.stringify({
      type: 'client-auth',
      transcript_hash: bytesToHex(this.transcriptHash),
      sig: b64urlEncode(sig)
    }))
  }

  verifyServerAuthPayload(payload: Uint8Array): void {
    let msg: Record<string, unknown>
    try { msg = JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown> } catch { throw new E2EAuthenticationError('server-auth is malformed JSON') }
    if (msg.type !== 'server-auth') throw new E2EAuthenticationError('expected server-auth before application data')
    if (msg.transcript_hash !== bytesToHex(this.transcriptHash)) throw new E2EAuthenticationError('server-auth transcript mismatch')
    const sig = strictB64urlDecode(msg.sig, 64, 'sig')
    const input = concatBytes(SERVER_AUTH_PREFIX, this.transcriptHash)
    let ok = false
    try { ok = ed25519.verify(sig, input, this.agent.publicKey) } catch { ok = false }
    if (!ok) throw new E2EAuthenticationError('server-auth signature verification failed')
  }

  private async decryptWith(key: CryptoKey, envelope: Uint8Array): Promise<DecryptedRecord> {
    if (envelope.length < 12 + 16 + 1 || envelope.length > MAX_ENVELOPE) throw new E2EError('invalid encrypted envelope length')
    const view = new DataView(envelope.buffer, envelope.byteOffset, 12)
    const lane = view.getUint32(0, false)
    const counter = view.getBigUint64(4, false)
    const nonce = envelope.slice(0, 12)
    let plaintext: Uint8Array
    try {
      plaintext = new Uint8Array(await globalThis.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: bufferBytes(nonce), additionalData: bufferBytes(aadFor(lane, counter)), tagLength: 128 },
        key,
        bufferBytes(envelope.slice(12))
      ))
    } catch {
      throw new E2EAuthenticationError('encrypted record authentication failed')
    }
    if (plaintext.length === 0) throw new E2EError('encrypted record missing kind byte')
    return { lane, counter, kind: plaintext[0], payload: plaintext.slice(1) }
  }

  async decryptControl(envelope: Uint8Array): Promise<DecryptedRecord> {
    const preliminaryLane = envelope.length >= 12 ? new DataView(envelope.buffer, envelope.byteOffset, 12).getUint32(0, false) : -1
    if (preliminaryLane !== LANE_CONTROL) throw new E2EError('control envelope has wrong lane')
    const counter = envelope.length >= 12 ? new DataView(envelope.buffer, envelope.byteOffset, 12).getBigUint64(4, false) : -1n
    if (counter !== this.recvControlCounter) throw new E2EAuthenticationError('control record counter mismatch')
    if (counter >= COUNTER_LIMIT) throw new E2EError('control lane counter limit reached; reconnect required')
    const rec = await this.decryptWith(this.controlRecvKey, envelope)
    if (rec.kind !== KIND_CONTROL && rec.kind !== KIND_END) throw new E2EError('unexpected control record kind')
    const controlBlocks = Math.ceil((rec.payload.length + 1) / 16) + 1
    if (this.controlRecvBlocks + controlBlocks >= AES_BLOCK_LIMIT) throw new E2EError('control lane AES block limit reached; reconnect required')
    this.controlRecvBlocks += controlBlocks
    this.recvControlCounter++
    return rec
  }

  async decryptVideo(envelope: Uint8Array, unreliable: boolean): Promise<DecryptedRecord> {
    const preliminaryLane = envelope.length >= 12 ? new DataView(envelope.buffer, envelope.byteOffset, 12).getUint32(0, false) : -1
    if (preliminaryLane !== LANE_VIDEO) throw new E2EError('video envelope has wrong lane')
    const counter = envelope.length >= 12 ? new DataView(envelope.buffer, envelope.byteOffset, 12).getBigUint64(4, false) : -1n
    if (unreliable) {
      if (!this.videoReplay.wouldAccept(counter)) throw new E2EReplayError('replayed or expired video record')
    } else if (counter !== this.recvVideoCounter) {
      throw new E2EAuthenticationError('video record counter mismatch')
    }
    if (counter >= COUNTER_LIMIT) throw new E2EError('video lane counter limit reached; reconnect required')
    const rec = await this.decryptWith(this.videoRecvKey, envelope)
    const videoBlocks = Math.ceil((rec.payload.length + 1) / 16) + 1
    if (this.videoRecvBlocks + videoBlocks >= AES_BLOCK_LIMIT) throw new E2EError('video lane AES block limit reached; reconnect required')
    this.videoRecvBlocks += videoBlocks
    const expectedKind = unreliable ? KIND_VIDEO_FRAGMENT : KIND_VIDEO
    if (rec.kind !== expectedKind && rec.kind !== KIND_END) throw new E2EError('unexpected video record kind')
    if (unreliable) this.videoReplay.mark(counter)
    else this.recvVideoCounter++
    return rec
  }
}

export function encodeJsonControl(value: unknown): Uint8Array {
  return utf8(JSON.stringify(value))
}

export function decodeJsonControl(payload: Uint8Array): unknown {
  return JSON.parse(new TextDecoder().decode(payload))
}

export function testTranscriptHash(clientHello: Uint8Array, serverHello: Uint8Array): Uint8Array {
  return transcriptHash(clientHello, serverHello)
}
