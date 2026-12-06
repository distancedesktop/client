import { ed25519 } from '@noble/curves/ed25519'
import { hkdf } from '@noble/hashes/hkdf'
import { hmac } from '@noble/hashes/hmac'
import { sha256 } from '@noble/hashes/sha256'
import { b64urlDecode, b64urlEncode, bufferBytes, bytesToHex, concatBytes, equalBytes, hexToBytes, utf8 } from './encoding'
import { deviceIdForPublicKey, signIdentity, type IdentityKeyMaterial } from './identity'
import type { PairedAgent } from './store'
import { finishSpake2, pairingTranscript, startSpake2 } from './spake2'

export class AgentHttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export class AgentAuthenticationError extends Error {}

export interface PairingEndpoints {
  post(path: string, body: unknown): Promise<unknown>
  get(path: string): Promise<unknown>
}

export interface RandomSource {
  bytes(length: number): Uint8Array
}

export interface PairingResult {
  pairing: PairedAgent
}

export interface AuthResult {
  ticket: string
  spkiSha256: string
  certificateSha256: string
}

const PAIR_SALT = utf8('distance-pair-v1')
const AUTH_CONTEXT = utf8('distance-auth-v1')

export function defaultRandomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length)
  globalThis.crypto.getRandomValues(out)
  return out
}

export function defaultClientName(): string {
  return 'Distance web client'
}

// Deterministic key schedule specified by the pairing design. `info` is the
// exact ASCII string "confirm" or "seal".
function pairKeys(shared: Uint8Array): { confirm: Uint8Array, seal: Uint8Array } {
  return {
    confirm: hkdf(sha256, shared, PAIR_SALT, utf8('confirm'), 32),
    seal: hkdf(sha256, shared, PAIR_SALT, utf8('seal'), 32)
  }
}

async function seal(key: Uint8Array, plaintext: Uint8Array, random: RandomSource): Promise<Uint8Array> {
  const nonce = random.bytes(12)
  const cryptoKey = await globalThis.crypto.subtle.importKey('raw', bufferBytes(key), { name: 'AES-GCM' }, false, ['encrypt'])
  const ciphertext = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv: bufferBytes(nonce) }, cryptoKey, bufferBytes(plaintext)))
  return concatBytes(nonce, ciphertext)
}

async function openSealed(key: Uint8Array, sealedBytes: Uint8Array): Promise<Uint8Array> {
  if (sealedBytes.length < 12 + 16) throw new Error('sealed payload is too short')
  const nonce = sealedBytes.slice(0, 12)
  const ciphertext = sealedBytes.slice(12)
  const cryptoKey = await globalThis.crypto.subtle.importKey('raw', bufferBytes(key), { name: 'AES-GCM' }, false, ['decrypt'])
  try {
    return new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: bufferBytes(nonce) }, cryptoKey, bufferBytes(ciphertext)))
  } catch {
    throw new Error('pairing confirmation failed')
  }
}

// One round of the pairing exchange. Throws a generic confirmation error for
// a wrong code; the agent intentionally does not distinguish that case either.
export async function pairWithAgent(
  endpoints: PairingEndpoints,
  identity: IdentityKeyMaterial,
  code: string,
  clientName = defaultClientName(),
  random: RandomSource = { bytes: defaultRandomBytes }
): Promise<PairingResult> {
  const started = startSpake2(code, len => random.bytes(len))
  const startResponse = await endpoints.post('/pair/v1/start', {
    pake_msg_A: b64urlEncode(started.message),
    client_name: clientName
  }) as { pake_msg_B?: unknown, session_id?: unknown }
  if (typeof startResponse.pake_msg_B !== 'string' || typeof startResponse.session_id !== 'string') {
    throw new Error('agent returned a malformed pairing start response')
  }

  const messageB = b64urlDecode(startResponse.pake_msg_B)
  const shared = finishSpake2(started.state, messageB)
  const keys = pairKeys(shared)
  const transcript = pairingTranscript(started.message, clientName, messageB, startResponse.session_id)
  const confirmA = hmac(sha256, keys.confirm, concatBytes(utf8('A'), transcript))
  const sealedA = await seal(keys.seal, concatBytes(identity.publicKey, utf8(clientName)), random)

  const finishResponse = await endpoints.post('/pair/v1/finish', {
    session_id: startResponse.session_id,
    confirm_A: b64urlEncode(confirmA),
    sealed: b64urlEncode(sealedA)
  }) as { confirm_B?: unknown, sealed?: unknown }
  if (typeof finishResponse.confirm_B !== 'string' || typeof finishResponse.sealed !== 'string') {
    throw new Error('agent returned a malformed pairing finish response')
  }

  const expectedB = hmac(sha256, keys.confirm, concatBytes(utf8('B'), transcript))
  if (!equalBytes(expectedB, b64urlDecode(finishResponse.confirm_B))) {
    throw new Error('pairing confirmation failed')
  }
  const plaintext = await openSealed(keys.seal, b64urlDecode(finishResponse.sealed))
  if (plaintext.length !== 64) throw new Error('agent pairing payload is malformed')
  const agentPublicKey = plaintext.slice(0, 32)
  const spki = plaintext.slice(32, 64)
  const info = await readAgentInfo(endpoints)
  return {
    pairing: {
      agentDeviceId: deviceIdForPublicKey(agentPublicKey),
      agentPublicKey: b64urlEncode(agentPublicKey),
      spkiSha256: bytesToHex(spki),
      certificateSha256: info.certificateSha256,
      clientName,
      pairedAt: Date.now()
    }
  }
}

export async function authenticateAgent(
  endpoints: PairingEndpoints,
  identity: IdentityKeyMaterial,
  paired: PairedAgent
): Promise<AuthResult> {
  const challenge = await endpoints.post('/auth/v1/challenge', { device_id: identity.deviceId }) as {
    nonce?: unknown
    agent_sig?: unknown
  }
  if (typeof challenge.nonce !== 'string' || typeof challenge.agent_sig !== 'string') {
    throw new Error('agent returned a malformed auth challenge')
  }
  const nonce = b64urlDecode(challenge.nonce)
  if (nonce.length !== 32) throw new Error('agent auth nonce is malformed')

  // Browsers cannot inspect the peer TLS certificate, so the agent exposes
  // the current SPKI and certificate hashes at /api/info. The Ed25519
  // challenge signature below authenticates the SPKI value against the paired
  // agent identity; the certificate hash is only the WebTransport pin.
  const info = await readAgentInfo(endpoints)
  const spki = hexToBytes(info.spkiSha256)

  const signed = concatBytes(AUTH_CONTEXT, nonce, spki)
  const agentPublicKey = b64urlDecode(paired.agentPublicKey)
  let agentValid = false
  try {
    agentValid = ed25519.verify(b64urlDecode(challenge.agent_sig), signed, agentPublicKey)
  } catch {
    agentValid = false
  }
  if (!agentValid) throw new AgentAuthenticationError('agent authentication failed')
  const clientSig = await signIdentity(identity, signed)
  const response = await endpoints.post('/auth/v1/response', {
    device_id: identity.deviceId,
    sig: b64urlEncode(clientSig)
  }) as { ticket?: unknown }
  if (typeof response.ticket !== 'string' || response.ticket.length === 0) {
    throw new Error('agent returned a malformed auth response')
  }
  return { ticket: response.ticket, spkiSha256: info.spkiSha256, certificateSha256: info.certificateSha256 }
}

async function readAgentInfo(endpoints: PairingEndpoints): Promise<{ spkiSha256: string, certificateSha256: string }> {
  const info = await endpoints.get('/api/info') as { spki_hash?: unknown, fingerprint?: unknown }
  if (typeof info.spki_hash !== 'string' || typeof info.fingerprint !== 'string') {
    throw new Error('agent returned a malformed certificate info response')
  }
  const spkiSha256 = info.spki_hash.toLowerCase()
  const certificateSha256 = info.fingerprint.toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(spkiSha256) || !/^[0-9a-f]{64}$/.test(certificateSha256)) {
    throw new Error('agent auth certificate hash is malformed')
  }
  return { spkiSha256, certificateSha256 }
}

async function responseError(res: Response): Promise<string> {
  let message = res.statusText || `HTTP ${res.status}`
  try {
    const parsed = await res.json() as { error?: unknown, message?: unknown }
    if (typeof parsed.error === 'string') message = parsed.error
    else if (typeof parsed.message === 'string') message = parsed.message
  } catch { /* non-JSON error body */ }
  return message
}

export class FetchPairingEndpoints implements PairingEndpoints {
  private baseUrl: string

  constructor(host: string, port: number) {
    const clean = host.replace(/^https?:\/\//, '').replace(/\/$/, '')
    this.baseUrl = `https://${clean}:${port}`
  }

  async get(path: string): Promise<unknown> {
    let res: Response
    try {
      res = await fetch(`${this.baseUrl}${path}`, { credentials: 'omit', cache: 'no-store', headers: { 'accept': 'application/json' } })
    } catch (err) {
      throw new AgentHttpError(0, err instanceof Error ? err.message : 'agent endpoint is unreachable')
    }
    if (!res.ok) throw new AgentHttpError(res.status, await responseError(res))
    return res.json()
  }

  async post(path: string, body: unknown): Promise<unknown> {
    let res: Response
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        credentials: 'omit',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', 'accept': 'application/json' },
        body: JSON.stringify(body)
      })
    } catch (err) {
      throw new AgentHttpError(0, (err as Error).message || 'pairing endpoint is unreachable')
    }
    if (!res.ok) throw new AgentHttpError(res.status, await responseError(res))
    return res.json()
  }
}
