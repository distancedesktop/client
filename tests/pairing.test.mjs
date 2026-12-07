import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerHooks } from 'node:module'
import { readFile } from 'node:fs/promises'
import { ed25519 } from '@noble/curves/ed25519'
import { hkdf } from '@noble/hashes/hkdf'
import { hmac } from '@noble/hashes/hmac'
import { sha256 } from '@noble/hashes/sha256'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context)
    }
    return nextResolve(specifier, context)
  }
})

const { startSpake2, finishSpake2, startSpake2Agent, finishSpake2Agent, pairingTranscript } = await import('../src/pairing/spake2.ts')
const { pairWithAgent, authenticateAgent, AgentHttpError } = await import('../src/pairing/protocol.ts')
const { loadIdentity, MemoryIdentityBacking } = await import('../src/pairing/identity.ts')
const { b64urlDecode, b64urlEncode, bytesToHex, concatBytes, equalBytes, hexToBytes, utf8 } = await import('../src/pairing/encoding.ts')

const vector = JSON.parse(await readFile(new URL('../testdata/pairing_vectors.json', import.meta.url), 'utf8'))

function fixedRandom(hexes) {
  const queue = hexes.map(hexToBytes)
  return {
    bytes(length) {
      const next = queue.shift()
      if (!next || next.length !== length) throw new Error(`test random length ${length} unavailable`)
      return next
    }
  }
}

function pairKeys(shared) {
  return {
    confirm: hkdf(sha256, shared, utf8('distance-pair-v1'), utf8('confirm'), 32),
    seal: hkdf(sha256, shared, utf8('distance-pair-v1'), utf8('seal'), 32)
  }
}

async function aesSeal(key, plaintext, nonce) {
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'AES-GCM' }, false, ['encrypt'])
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, cryptoKey, plaintext))
  return concatBytes(nonce, ciphertext)
}

async function aesOpen(key, sealed) {
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'AES-GCM' }, false, ['decrypt'])
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.slice(0, 12) }, cryptoKey, sealed.slice(12)))
}

test('SPAKE2 and confirmations match the agent interop vector', async () => {
  const started = startSpake2(vector.code, fixedRandom([vector.client_random_hex]).bytes)
  assert.equal(b64urlEncode(started.message), vector.pake_msg_A)
  const messageB = b64urlDecode(vector.pake_msg_B)
  const shared = finishSpake2(started.state, messageB)
  assert.equal(b64urlEncode(shared), vector.shared_key_K)

  const transcript = pairingTranscript(started.message, vector.client_name, messageB, vector.session_id)
  assert.equal(bytesToHex(transcript), vector.transcript_sha256_hex)
  const keys = pairKeys(shared)
  assert.equal(b64urlEncode(keys.confirm), vector.k_confirm)
  assert.equal(b64urlEncode(keys.seal), vector.k_seal)
  assert.equal(b64urlEncode(hmac(sha256, keys.confirm, concatBytes(utf8('A'), transcript))), vector.confirm_A)
  assert.equal(b64urlEncode(hmac(sha256, keys.confirm, concatBytes(utf8('B'), transcript))), vector.confirm_B)

  const clientPlain = concatBytes(b64urlDecode(vector.client_pubkey), utf8(vector.client_name))
  const sealedA = await aesSeal(keys.seal, clientPlain, hexToBytes(vector.client_nonce_hex))
  assert.equal(b64urlEncode(sealedA), vector.sealed_client)
  const agentPlain = concatBytes(b64urlDecode(vector.agent_pubkey), hexToBytes(vector.agent_tls_cert_spki_sha256_hex), hexToBytes(vector.agent_tls_cert_sha256_hex))
  const sealedB = await aesSeal(keys.seal, agentPlain, hexToBytes(vector.agent_nonce_hex))
  assert.equal(b64urlEncode(sealedB), vector.sealed_agent)

  const authMessage = concatBytes(
    utf8('distance-auth-v1'),
    hexToBytes(vector.auth_nonce_hex)
  )
  assert.equal(bytesToHex(authMessage), vector.auth_message_hex)
  assert.equal(b64urlEncode(ed25519.sign(authMessage, hexToBytes(vector.agent_identity_seed_hex))), vector.agent_auth_sig)
  assert.equal(b64urlEncode(ed25519.sign(authMessage, hexToBytes(vector.client_identity_seed_hex))), vector.client_auth_sig)

  assert.throws(() => finishSpake2(started.state, started.message), /reflected SPAKE2 message/)
  const identityPoint = concatBytes(new Uint8Array([1]), new Uint8Array(31))
  assert.throws(() => finishSpake2(started.state, identityPoint), /invalid SPAKE2 identity message/)
})

class MockPairingAgent {
  constructor({ code = vector.code, agentSecret = new Uint8Array(32).fill(7), spki = new Uint8Array(32).fill(9), certificate = new Uint8Array(32).fill(8) } = {}) {
    this.code = code
    this.agentSecret = agentSecret
    this.agentPublic = ed25519.getPublicKey(agentSecret)
    this.spki = spki
    this.certificate = certificate
    this.requests = []
    this.wrongAttempts = 0
    this.ticketCounter = 0
  }

  async get(path) {
    if (path === '/api/info') return { spki_hash: bytesToHex(this.spki), fingerprint: bytesToHex(this.certificate) }
    throw new AgentHttpError(404, 'not found')
  }

  async post(path, body) {
    this.requests.push({ path, body: structuredClone(body) })
    if (path === '/pair/v1/start') return this.pairStart(body)
    if (path === '/pair/v1/finish') return this.pairFinish(body)
    if (path === '/auth/v1/challenge') return this.challenge(body)
    if (path === '/auth/v1/response') return this.response(body)
    throw new AgentHttpError(404, 'not found')
  }

  pairStart(body) {
    const started = startSpake2Agent(this.code, fixedRandom([vector.agent_random_hex]).bytes)
    this.session = {
      state: started.state,
      messageA: b64urlDecode(body.pake_msg_A),
      messageB: started.message,
      clientName: body.client_name,
      id: vector.session_id
    }
    return { pake_msg_B: b64urlEncode(started.message), session_id: this.session.id }
  }

  async pairFinish(body) {
    const session = this.session
    assert.equal(body.session_id, session.id)
    const shared = finishSpake2Agent(session.state, session.messageA)
    const keys = pairKeys(shared)
    const transcript = pairingTranscript(session.messageA, session.clientName, session.messageB, session.id)
    const expectedA = hmac(sha256, keys.confirm, concatBytes(utf8('A'), transcript))
    if (!equalBytes(expectedA, b64urlDecode(body.confirm_A))) {
      this.wrongAttempts++
      throw new AgentHttpError(403, 'pairing confirmation failed')
    }
    const clientPlain = await aesOpen(keys.seal, b64urlDecode(body.sealed))
    assert.equal(clientPlain.length, 32 + new TextEncoder().encode(session.clientName).length)
    const confirmB = hmac(sha256, keys.confirm, concatBytes(utf8('B'), transcript))
    const sealed = await aesSeal(keys.seal, concatBytes(this.agentPublic, this.spki, this.certificate), new Uint8Array(12).fill(4))
    return { confirm_B: b64urlEncode(confirmB), sealed: b64urlEncode(sealed) }
  }

  challenge(body) {
    this.lastDeviceId = body.device_id
    this.nonce = new Uint8Array(32).fill(3)
    const sig = ed25519.sign(concatBytes(utf8('distance-auth-v1'), this.nonce), this.agentSecret)
    return { nonce: b64urlEncode(this.nonce), agent_sig: b64urlEncode(sig) }
  }

  response(body) {
    const signed = concatBytes(utf8('distance-auth-v1'), this.nonce)
    assert.equal(body.device_id, this.lastDeviceId)
    assert.equal(ed25519.verify(b64urlDecode(body.sig), signed, this.clientPublic), true)
    return {
      ticket: `ticket-${++this.ticketCounter}`,
      spki_hash: bytesToHex(this.spki),
      cert_hash: bytesToHex(this.certificate)
    }
  }
}

async function testIdentity() {
  return loadIdentity(new MemoryIdentityBacking())
}

test('mocked agent pairing succeeds and returns the agent key and pinned hash', async () => {
  const identity = await testIdentity()
  const agent = new MockPairingAgent()
  const random = fixedRandom([vector.client_random_hex, vector.client_nonce_hex])
  const result = await pairWithAgent(agent, identity, vector.code, vector.client_name, random)
  assert.equal(result.pairing.agentPublicKey, b64urlEncode(agent.agentPublic))
  assert.equal(result.pairing.spkiSha256, bytesToHex(agent.spki))
  assert.equal(result.pairing.certificateSha256, bytesToHex(agent.certificate))
  assert.equal(result.pairing.clientName, vector.client_name)
  assert.deepEqual(agent.requests.map(r => r.path), ['/pair/v1/start', '/pair/v1/finish'])
  assert.equal(JSON.stringify(agent.requests).includes(vector.code), false, 'the code never travels over the wire')
})

test('wrong pairing code fails confirmation without exposing a distinct error', async () => {
  const identity = await testIdentity()
  const agent = new MockPairingAgent({ code: vector.code })
  const random = fixedRandom([vector.client_random_hex, vector.client_nonce_hex])
  await assert.rejects(
      pairWithAgent(agent, identity, '000000', vector.client_name, random),
      err => err.status === 403 && err.message === 'pairing confirmation failed'
  )
  assert.equal(agent.wrongAttempts, 1)
  assert.deepEqual(agent.requests.map(r => r.path), ['/pair/v1/start', '/pair/v1/finish'])
})


test('auth accepts rotated certificate hashes after proving the paired agent identity', async () => {
  const identity = await testIdentity()
  const agent = new MockPairingAgent()
  agent.clientPublic = identity.publicKey
  const paired = {
    agentDeviceId: 'unused',
    agentPublicKey: b64urlEncode(agent.agentPublic),
    spkiSha256: bytesToHex(agent.spki),
    certificateSha256: bytesToHex(new Uint8Array(32).fill(6)),
    clientName: vector.client_name,
    pairedAt: Date.now()
  }
  const auth = await authenticateAgent(agent, identity, paired)
  assert.equal(auth.ticket, 'ticket-1')
  assert.equal(auth.spkiSha256, bytesToHex(agent.spki))
  assert.equal(auth.certificateSha256, bytesToHex(agent.certificate))
  assert.deepEqual(agent.requests.map(r => r.path), ['/auth/v1/challenge', '/auth/v1/response'])
})


test('reconnect authenticates with stored keys and receives a ticket without any code', async () => {
  const identity = await testIdentity()
  const agent = new MockPairingAgent()
  agent.clientPublic = identity.publicKey
  const paired = {
    agentDeviceId: 'unused',
    agentPublicKey: b64urlEncode(agent.agentPublic),
    spkiSha256: bytesToHex(agent.spki),
    certificateSha256: bytesToHex(agent.certificate),
    clientName: vector.client_name,
    pairedAt: Date.now()
  }
  const first = await authenticateAgent(agent, identity, paired)
  const second = await authenticateAgent(agent, identity, paired)
  assert.equal(first.ticket, 'ticket-1')
  assert.equal(second.ticket, 'ticket-2')
  assert.equal(first.spkiSha256, bytesToHex(agent.spki))
  assert.equal(first.certificateSha256, bytesToHex(agent.certificate))
  assert.deepEqual(agent.requests.map(r => r.path), [
    '/auth/v1/challenge', '/auth/v1/response',
    '/auth/v1/challenge', '/auth/v1/response'
  ])
})
