import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  }
})

const { RelayPairingEndpoints, candidateBudget, candidateSuppressed, clearCandidateFailure, parseCandidatePlan, recordCandidateFailure } = await import('../src/relay.ts')
const { loadSessionKey, saveSessionKey, deleteSessionKey } = await import('../src/pairing/session-key.ts')
const { MemoryIdentityBacking } = await import('../src/pairing/identity.ts')

function installLocalStorage() {
  const values = new Map()
  globalThis.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
    clear: () => values.clear()
  }
}
installLocalStorage()

test('relay pairing proxy keeps SPAKE2 bodies opaque and uses explicit bearer authentication', async () => {
  const calls = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify({ proxied: true }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const endpoints = new RelayPairingEndpoints({ baseUrl: 'https://relay.example/', accessToken: 'token-1' }, 'host_abc')
    const body = { pake_msg_A: 'opaque', client_name: 'browser' }
    assert.deepEqual(await endpoints.post('/pair/v1/start', body), { proxied: true })
    assert.equal(calls[0].url, 'https://relay.example/v1/hosts/host_abc/pair/v1/start')
    assert.equal(calls[0].init.headers.authorization, 'Bearer token-1')
    assert.equal(calls[0].init.body, JSON.stringify(body))
    assert.equal(calls[0].url.includes('token-1'), false)
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('candidate plans preserve array order and ws budget covers wss', () => {
  const msg = {
    type: 'candidates',
    relay_session_id: 'rs_1',
    client_session_id: 'cs_1',
    race_group: ['b', 'a'],
    budgets_ms: { ws: 2345, wt: 1111 },
    candidates: [
      { attempt_id: 'a', path: 'wt-relay', transport: 'wt', url: 'https://relay.example/v1/client/wt' },
      { attempt_id: 'b', path: 'wss-relay', transport: 'wss', url: 'wss://relay.example/v1/client/ws' }
    ]
  }
  const plan = parseCandidatePlan(msg, 'cs_1')
  assert.deepEqual(plan.candidates.map(c => c.attempt_id), ['a', 'b'])
  assert.equal(candidateBudget(plan, plan.candidates[1]), 2345)
  assert.equal(candidateBudget(plan, plan.candidates[0]), 1111)
})

test('candidate failure suppression backs off repeatedly failing candidates and success clears it', () => {
  const candidate = { attempt_id: 'a', path: 'wt-direct', transport: 'wt', url: 'https://host.example/wt' }
  clearCandidateFailure(candidate)
  assert.equal(candidateSuppressed(candidate), false)
  recordCandidateFailure(candidate)
  assert.equal(candidateSuppressed(candidate), false)
  recordCandidateFailure(candidate)
  assert.equal(candidateSuppressed(candidate), true)
  clearCandidateFailure(candidate)
  assert.equal(candidateSuppressed(candidate), false)
})

test('candidate failure suppression is scoped to relay and target identity', () => {
  const candidate = { attempt_id: 'a', path: 'wt-relay', transport: 'wt', url: 'https://relay.example/v1/client/wt' }
  const relayOneHostA = 'relay:https://relay.example|host:host_a'
  const relayOneHostB = 'relay:https://relay.example|host:host_b'
  const relayTwoHostA = 'relay:https://relay-two.example|host:host_a'
  for (const scope of [relayOneHostA, relayOneHostB, relayTwoHostA]) clearCandidateFailure(candidate, scope)
  recordCandidateFailure(candidate, relayOneHostA)
  recordCandidateFailure(candidate, relayOneHostA)
  assert.equal(candidateSuppressed(candidate, relayOneHostA), true)
  assert.equal(candidateSuppressed(candidate, relayOneHostB), false)
  assert.equal(candidateSuppressed(candidate, relayTwoHostA), false)
  clearCandidateFailure(candidate, relayOneHostA)
  assert.equal(candidateSuppressed(candidate, relayOneHostA), false)
})

test('raw v1 pairing session keys round-trip and legacy non-extractable keys do not migrate', async () => {
  const backing = new MemoryIdentityBacking()
  const raw = new Uint8Array(32).fill(9)
  await saveSessionKey('c', raw, backing)
  assert.equal(raw.every(b => b === 0), true, 'the caller copy is erased')
  assert.deepEqual(await loadSessionKey('c', backing), new Uint8Array(32).fill(9))
  await backing.set('ws-session-key:legacy', await crypto.subtle.importKey('raw', new Uint8Array(32).fill(1), 'HKDF', false, ['deriveKey']))
  assert.equal(await loadSessionKey('legacy', backing), undefined)
  await deleteSessionKey('c', backing)
  assert.equal(await loadSessionKey('c', backing), undefined)
})

test('signaling sends auth as the first message and accepts auth-ok before connect', async () => {
  const { RelaySignaling } = await import('../src/relay.ts')
  const previousWS = globalThis.WebSocket
  const previousLocation = globalThis.location
  const sent = []
  class FakeWebSocket {
    static OPEN = 1
    static instances = []
    constructor(url) {
      this.url = String(url)
      this.readyState = 0
      this.listeners = new Map()
      FakeWebSocket.instances.push(this)
      queueMicrotask(() => {
        this.readyState = 1
        this.emit('open')
      })
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    emit(type, event = {}) {
      for (const fn of this.listeners.get(type) ?? []) fn(event)
    }
    send(text) {
      sent.push(JSON.parse(text))
      queueMicrotask(() => this.emit('message', { data: JSON.stringify({ type: 'auth-ok' }) }))
    }
    close() { this.readyState = 3 }
  }
  globalThis.WebSocket = FakeWebSocket
  globalThis.location = { protocol: 'https:' }
  try {
    const signaling = new RelaySignaling({ baseUrl: 'https://relay.example', accessToken: 'secret-token' })
    await signaling.open()
    assert.equal(FakeWebSocket.instances[0].url, 'wss://relay.example/v1/signal')
    assert.deepEqual(sent[0], { type: 'auth', access_token: 'secret-token' })
    assert.equal(FakeWebSocket.instances[0].url.includes('secret-token'), false)
    signaling.sendConnect('host_1', 'cs_1')
    assert.equal(sent[1].type, 'connect')
    assert.equal(sent[1].browser_https_page, true)
    assert.ok(sent[1].capabilities.includes('ws'))
    assert.ok(sent[1].capabilities.includes('wss'))
    signaling.close()
  } finally {
    globalThis.WebSocket = previousWS
    globalThis.location = previousLocation
  }
})

test('changing the relay origin drops the stored token even when the field still contains it', async () => {
  const { relayConfigForSave, saveRelayConfig, loadRelayConfig } = await import('../src/relay.ts')
  const existing = { baseUrl: 'https://relay-one.example', accessToken: 'old-secret' }
  assert.deepEqual(
    relayConfigForSave(existing, { baseUrl: 'https://relay-two.example', accessToken: 'old-secret' }),
    { baseUrl: 'https://relay-two.example', accessToken: '' }
  )
  assert.deepEqual(
    relayConfigForSave(existing, { baseUrl: 'https://relay-two.example', accessToken: 'new-secret' }),
    { baseUrl: 'https://relay-two.example', accessToken: '' },
    'even a token submitted in the same edit is not trusted across an origin change'
  )
  assert.deepEqual(
    relayConfigForSave(existing, { baseUrl: 'https://relay-one.example/', accessToken: 'old-secret' }),
    { baseUrl: 'https://relay-one.example', accessToken: 'old-secret' }
  )

  installLocalStorage()
  saveRelayConfig(existing)
  saveRelayConfig({ baseUrl: 'https://relay-two.example', accessToken: 'old-secret' })
  assert.equal(loadRelayConfig().accessToken, '')
  assert.equal(loadRelayConfig().baseUrl, 'https://relay-two.example')

  // Regression: the settings input may still visibly contain the old secret
  // after the first origin change. A second URL edit must not re-save it.
  saveRelayConfig({ baseUrl: 'https://relay-three.example', accessToken: 'old-secret' })
  assert.equal(loadRelayConfig().accessToken, '')
  assert.equal(loadRelayConfig().baseUrl, 'https://relay-three.example')

  saveRelayConfig({ baseUrl: 'https://relay-three.example', accessToken: 'explicit-secret' })
  assert.equal(loadRelayConfig().accessToken, 'explicit-secret', 'a token entered after the origin change is saved')
})
