import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  }
})

const { AttemptSelectionCoordinator, SelectionAmbiguousError } = await import('../src/transport.ts')

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function fakeConnection(name, calls, behavior) {
  return {
    async select() {
      calls.push(name)
      if (behavior) return behavior()
    }
  }
}

test('attempt selections serialize and a selected winner blocks sibling selection', async () => {
  const coordinator = new AttemptSelectionCoordinator()
  const calls = []
  const firstGate = deferred()
  const first = coordinator.select(fakeConnection('first', calls, () => firstGate.promise), 'cs', () => 100, () => false)
  const second = coordinator.select(fakeConnection('second', calls), 'cs', () => 100, () => false)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(calls, ['first'])
  firstGate.resolve()
  await first
  await assert.rejects(second, /cancelled after a sibling won/)
  assert.deepEqual(calls, ['first'], 'the sibling never transmits select-attempt')
})

test('an unambiguous selection rejection allows the next handshaked sibling', async () => {
  const coordinator = new AttemptSelectionCoordinator()
  const calls = []
  const first = coordinator.select(fakeConnection('first', calls, () => Promise.reject(new Error('selection rejected'))), 'cs', () => 100, () => false)
  const second = coordinator.select(fakeConnection('second', calls), 'cs', () => 100, () => false)
  await assert.rejects(first, /selection rejected/)
  await second
  assert.deepEqual(calls, ['first', 'second'])
})

test('an ambiguous selection blocks every queued sibling in that connect intent', async () => {
  const coordinator = new AttemptSelectionCoordinator()
  const calls = []
  const first = coordinator.select(fakeConnection('first', calls, () => Promise.reject(new SelectionAmbiguousError())), 'cs', () => 100, () => false)
  const second = coordinator.select(fakeConnection('second', calls), 'cs', () => 100, () => false)
  await assert.rejects(first, SelectionAmbiguousError)
  await assert.rejects(second, /cancelled after a sibling won/)
  assert.deepEqual(calls, ['first'], 'no sibling selection is sent under an ambiguous client session')
})

test('a cancelled WebSocket candidate cannot continue handshaking if it opens late', async () => {
  const { WebSocketV1Connection, CandidateCancelledError } = await import('../src/transport.ts')
  const previousWS = globalThis.WebSocket
  const previousLocation = globalThis.location
  const instances = []
  class FakeWebSocket {
    static OPEN = 1
    constructor(url) {
      this.url = String(url)
      this.readyState = 0
      this.listeners = new Map()
      this.sent = []
      this.closeCalls = 0
      instances.push(this)
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    emit(type, event = {}) { for (const fn of this.listeners.get(type) ?? []) fn(event) }
    send(data) { this.sent.push(data) }
    close() {
      this.closeCalls++
      this.readyState = 3
    }
  }
  globalThis.WebSocket = FakeWebSocket
  globalThis.location = { protocol: 'http:' }
  try {
    const conn = new WebSocketV1Connection('ws://agent.example/ws', null, 'attempt_ws')
    const connect = conn.connect({})
    connect.catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 0))
    conn.close()
    instances[0].emit('open')
    await assert.rejects(connect, CandidateCancelledError)
    assert.equal(instances[0].closeCalls, 1)
    assert.equal(instances[0].sent.length, 0, 'no relay-auth or client-hello is sent after cancellation')
  } finally {
    globalThis.WebSocket = previousWS
    globalThis.location = previousLocation
  }
})

test('structured signaling forbidden codes are terminal failure classifications', async () => {
  const { classifyFailure } = await import('../src/transport.ts')
  const { SignalingError } = await import('../src/relay.ts')
  assert.equal(classifyFailure(new SignalingError('host access requires another account', 'forbidden')), 'forbidden')
  assert.equal(classifyFailure(new SignalingError('the relay declined this request', 'host-unavailable')), 'transport')
})

function fakeRelaySignaling() {
  const handlers = new Set()
  return {
    baseUrl: 'https://relay.example',
    handlers,
    sent: [],
    isOpen: true,
    async open() {},
    close() { this.isOpen = false },
    onMessage(handler) {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
    emit(msg) {
      for (const handler of [...handlers]) handler(msg)
    },
    send(msg) { this.sent.push(msg) },
    sendConnect(_hostId, clientSessionId) {
      queueMicrotask(() => this.emit({
        type: 'candidates',
        relay_session_id: 'rs_test',
        client_session_id: clientSessionId,
        race_group: [],
        budgets_ms: {},
        candidates: []
      }))
    }
  }
}

test('failed relay racing does not leave a session-close listener behind for direct fallback', async () => {
  const { Transport } = await import('../src/transport.ts')
  const transport = new Transport()
  const signaling = fakeRelaySignaling()
  transport.raceCandidates = async () => { throw new Error('relay candidates failed') }
  let directFallback = false
  transport.connectDirect = async () => { directFallback = true }
  await transport.connectRelay({
    relay: { signaling, hostId: 'host_a' },
    direct: { wsUrl: 'ws://agent.example/ws' }
  })
  assert.equal(directFallback, true)
  assert.equal(signaling.handlers.size, 0, 'no relay session-close listener may survive into direct fallback')
})

test('relay session-close listener is scoped to its winner and removed on close', async () => {
  const { Transport } = await import('../src/transport.ts')
  const transport = new Transport()
  const signaling = fakeRelaySignaling()
  let closes = 0
  const winner = {
    transport: 'wss',
    path: 'wss-relay',
    attemptId: 'attempt_winner',
    rxBytes: 0,
    close() { closes++ },
    setControlHandler() {},
    setVideoHandler() {},
    sendControlJson() {}
  }
  transport.raceCandidates = async () => winner
  await transport.connectRelay({
    relay: { signaling, hostId: 'host_a' },
    direct: { wsUrl: 'ws://agent.example/ws' }
  })
  assert.equal(signaling.handlers.size, 1)
  transport.close()
  assert.equal(signaling.handlers.size, 0)
  assert.equal(closes, 1)
})
