import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerHooks } from 'node:module'
import { ed25519 } from '@noble/curves/ed25519'
import { VideoRecordParser } from '../src/video.ts'
import { Decoder } from '../src/decoder.ts'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context)
    }
    return nextResolve(specifier, context)
  }
})
const { StreamPanel } = await import('../src/ui/stream.ts')
const { Transport } = await import('../src/transport.ts')
const { loadConnections, saveConnections, appendFingerprint, splitHostPort, describeSeen, recordOutcome, forgetHistory, loadHistory } = await import('../src/store.ts')
const { getDebugLogs } = await import('../src/util.ts')
const { DEFAULTS, parseSettings, loadSettings, bitrateBps } = await import('../src/settings.ts')
const { ConnectionHealth, poorMetric } = await import('../src/ui/health.ts')
const { chord, SHORTCUTS } = await import('../src/ui/shortcuts.ts')
const { filterCommands } = await import('../src/ui/palette.ts')
const { displayNumber, layoutDisplays } = await import('../src/ui/displays.ts')
const { MemoryPairingStore } = await import('../src/pairing/store.ts')
const { deviceIdForPublicKey } = await import('../src/pairing/identity.ts')
const { AgentHttpError } = await import('../src/pairing/protocol.ts')
const { b64urlDecode, b64urlEncode, concatBytes, utf8 } = await import('../src/pairing/encoding.ts')

const testIdentityKeys = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])
const testIdentityPublic = new Uint8Array(await crypto.subtle.exportKey('raw', testIdentityKeys.publicKey))
const testIdentity = {
  privateKey: testIdentityKeys.privateKey,
  publicKey: testIdentityPublic,
  deviceId: deviceIdForPublicKey(testIdentityPublic)
}

function wire(flags, timestampMs, data) {
  const bytes = new Uint8Array(13 + data.length)
  const view = new DataView(bytes.buffer)
  bytes[0] = flags
  view.setBigUint64(1, BigInt(timestampMs), false)
  view.setUint32(9, data.length, false)
  bytes.set(data, 13)
  return bytes
}

const records = [
  { flags: 1, timestampMs: 0, data: Uint8Array.of(0, 0, 0, 1, 0x65, 0x80, 9) },
  { flags: 0, timestampMs: 16777217, data: Uint8Array.of(0, 0, 1, 0x41, 0x80) },
  { flags: 0x81, timestampMs: 4294967297, data: Uint8Array.of(0, 0, 1, 0x65, 5, 4, 3, 2, 1) }
]
const bytes = new Uint8Array(records.flatMap(r => [...wire(r.flags, r.timestampMs, r.data)]))

test('records survive every two-part split, including header and payload boundaries', () => {
  for (let at = 0; at <= bytes.length; at++) {
    const parser = new VideoRecordParser()
    assert.deepEqual([...parser.push(bytes.subarray(0, at)), ...parser.push(bytes.subarray(at))], records)
    parser.finish()
  }
})

test('one-byte reads, coalesced records, and varied read sizes preserve payloads and metadata', () => {
  for (const sizes of [[1], [bytes.length], [2, 17, 1, 5, 13], [7, 4, 29, 3]]) {
    const parser = new VideoRecordParser()
    let offset = 0
    let index = 0
    const got = []
    while (offset < bytes.length) {
      const next = offset + sizes[index++ % sizes.length]
      got.push(...parser.push(bytes.subarray(offset, next)))
      offset = next
    }
    parser.finish()
    assert.deepEqual(got, records)
  }
})

test('empty input is harmless, incomplete records are not emitted and fail at EOF', () => {
  const parser = new VideoRecordParser()
  assert.deepEqual(parser.push(new Uint8Array()), [])
  parser.finish()
  const record = wire(1, 1, records[0].data)
  for (let end = 1; end < record.length; end++) {
    const partial = new VideoRecordParser()
    assert.deepEqual(partial.push(record.subarray(0, end)), [])
    assert.throws(() => partial.finish(), /truncated video record/)
  }
})

test('rejects zero/oversized payloads and timestamps that cannot be represented in microseconds', () => {
  for (const length of [0, 64 * 1024 * 1024 + 1, 0xffffffff]) {
    const header = new Uint8Array(13)
    new DataView(header.buffer).setUint32(9, length, false)
    assert.throws(() => new VideoRecordParser().push(header), /invalid video payload length/)
  }
  assert.throws(() => new VideoRecordParser().push(wire(1, 0xffffffffffffffffn, Uint8Array.of(1))), /timestamp/)
})

class MockVideoDecoder {
  static chunks = []
  static configs = []
  static failNextConfigure = false
  state = 'unconfigured'
  configure(config) {
    if (MockVideoDecoder.failNextConfigure) {
      MockVideoDecoder.failNextConfigure = false
      throw new Error('malformed SPS rejected by WebCodecs')
    }
    MockVideoDecoder.configs.push(config)
    this.state = 'configured'
  }
  decode(chunk) { MockVideoDecoder.chunks.push(chunk) }
  close() { this.state = 'closed' }
}
globalThis.VideoDecoder = MockVideoDecoder
globalThis.EncodedVideoChunk = class { constructor(init) { Object.assign(this, init) } }

function decoder() {
  MockVideoDecoder.chunks = []
  MockVideoDecoder.configs = []
  return new Decoder({ getContext: () => ({ drawImage() {} }) })
}
function annexB(...nals) { return new Uint8Array(nals.flatMap(nal => [0, 0, 0, 1, ...nal])) }
const sps = [0x67, 0x64, 0, 0x34, 0xac, 0xd9]
const pps = [0x68, 0xee, 0x3c, 0x80]
const idr = [0x65, 0x80, 0x33]

test('decodes each complete AU immediately, with header keyframe flags and millisecond timestamps', () => {
  const d = decoder()
  const frames = [
    { flags: 1, timestampMs: 1234, data: annexB(sps, pps, idr, [0x65, 0x40, 0x44]) },
    { flags: 0, timestampMs: 1251, data: annexB(idr) }
  ]
  const parser = new VideoRecordParser()
  for (const f of frames) {
    for (const b of wire(f.flags, f.timestampMs, f.data)) {
      for (const frame of parser.push(Uint8Array.of(b))) d.feedFrame(frame)
    }
  }
  assert.equal(MockVideoDecoder.configs[0].codec, 'avc1.640034')
  assert.equal(MockVideoDecoder.chunks.length, 2)
  assert.deepEqual(MockVideoDecoder.chunks.map(c => [c.type, c.timestamp]), [['key', 1234000], ['delta', 1251000]])
  assert.deepEqual([...MockVideoDecoder.chunks[1].data], [0, 0, 0, 3, ...idr])
  assert.deepEqual([...MockVideoDecoder.chunks[0].data].slice(-7), [0, 0, 0, 3, 0x65, 0x40, 0x44])
  d.close()
})

test('drops pre-keyframe AUs and empty data; malformed SPS does not stop following frames', () => {
  const d = decoder()
  d.feedFrame({ flags: 1, timestampMs: 0, data: new Uint8Array() })
  d.feedFrame({ flags: 0, timestampMs: 1, data: annexB(sps, pps, idr) })
  assert.equal(MockVideoDecoder.chunks.length, 0)
  for (const bad of [[0x67], [0x67, 0], [0x67, 0, 0, 2]]) {
    assert.doesNotThrow(() => d.feedFrame({ flags: 1, timestampMs: 2, data: annexB(bad, pps, idr) }))
  }
  d.feedFrame({ flags: 1, timestampMs: 3, data: annexB(sps, pps, idr) })
  assert.equal(MockVideoDecoder.chunks.length, 1)
  assert.equal(MockVideoDecoder.chunks[0].timestamp, 3000)
  d.close()
})

test('WebCodecs configuration failure is contained and a later valid keyframe recovers', () => {
  const d = decoder()
  MockVideoDecoder.failNextConfigure = true
  const warn = console.error
  console.error = () => {}
  try {
    assert.doesNotThrow(() => d.feedFrame({ flags: 1, timestampMs: 1, data: annexB(sps, pps, idr) }))
    d.feedFrame({ flags: 1, timestampMs: 2, data: annexB(sps, pps, idr) })
    assert.ok(MockVideoDecoder.chunks.some(c => c.timestamp === 2000))
  } finally {
    console.error = warn
    d.close()
  }
})

test('start resets before sending; late started preserves the IDR and reset waits for a new keyframe', () => {
  const previousDocument = globalThis.document
  globalThis.document = { getElementById: () => null }
  try {
    for (const videoFirst of [true, false]) {
      const d = decoder()
      const keyframe = { flags: 1, timestampMs: 1, data: annexB(sps, pps, idr) }
      const delta = { flags: 0, timestampMs: 2, data: annexB([0x41, 0x80, 0x33]) }
      d.feedFrame(keyframe)
      MockVideoDecoder.chunks = []

      const panel = Object.create(StreamPanel.prototype)
      const sizes = []
      const statuses = []
      Object.assign(panel, {
        decoder: d,
        selectedDisplayId: 0,
        prefs: { ...DEFAULTS },
        input: { attach() {}, detach() {} },
        stats: { update: size => sizes.push(size) },
        cbs: { onStatusChange: status => statuses.push(status) },
        render() {},
        transport: {
          start(displayId, options) {
            assert.equal(displayId, 0)
            assert.deepEqual(options, { fps: 60 }, 'an automatic bitrate is left to the agent')
            d.feedFrame(delta)
            assert.equal(MockVideoDecoder.chunks.length, 0, 'reset must wait for an IDR')
            const started = () => panel.handleMessage({ type: 'started', codec: 'h264', width: 1920, height: 1080 })
            if (!videoFirst) started()
            d.feedFrame(keyframe)
            if (videoFirst) started()
            d.feedFrame(delta)
          }
        }
      })
      panel.startStream()
      assert.deepEqual(MockVideoDecoder.chunks.map(c => c.type), ['key', 'delta'])
      assert.deepEqual(sizes.map(v => [v.width, v.height, v.codec, v.targetFps]), [[1920, 1080, 'h264', 60]])
      assert.deepEqual(statuses, ['streaming'])
      assert.equal(panel.streaming, true)
      d.close()
    }
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

test('viewer tokens are scrubbed from new and legacy saved connections', () => {
  const previousStorage = globalThis.localStorage
  let stored = null
  let writes = 0
  globalThis.localStorage = {
    getItem: () => stored,
    setItem: (_key, value) => { stored = value; writes++ }
  }
  const conn = { id: 'id', name: 'Host', host: 'example.com', port: 52020, fingerprints: ['a'.repeat(64)] }
  try {
    saveConnections([{ ...conn, token: 'session-secret' }])
    assert.equal(stored.includes('session-secret'), false)
    assert.deepEqual(JSON.parse(stored), [conn])

    stored = JSON.stringify([{ ...conn, token: 'legacy-secret' }, { ...conn, id: 'other' }])
    const loaded = loadConnections()
    assert.ok(loaded.every(c => !('token' in c)), 'loaded configs carry no token')
    assert.equal(stored.includes('legacy-secret'), false, 'legacy token is scrubbed from storage on load')
    assert.deepEqual(JSON.parse(stored), [conn, { ...conn, id: 'other' }])

    writes = 0
    loadConnections()
    assert.equal(writes, 0, 'token-free storage is not rewritten on load')

    // Fingerprint rotation caching rewrites the entry and must not bring a token back.
    stored = JSON.stringify([{ ...conn, token: 'legacy-secret' }])
    assert.equal(appendFingerprint('id', 'B'.repeat(64)).changed, true)
    assert.equal(stored.includes('legacy-secret'), false)
    assert.deepEqual(JSON.parse(stored)[0].fingerprints, ['b'.repeat(64), 'a'.repeat(64)])
  } finally {
    if (previousStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previousStorage
  }
})

test('pasted endpoints split bracketed IPv6 and hostname ports', () => {
  assert.deepEqual(splitHostPort('[2001:db8::1]:52099'), { host: '[2001:db8::1]', port: '52099' })
  assert.deepEqual(splitHostPort('desktop.local:52099'), { host: 'desktop.local', port: '52099' })
  assert.deepEqual(splitHostPort('https://desktop.local:52099/'), { host: 'desktop.local', port: '52099' })
  assert.deepEqual(splitHostPort('2001:db8::1'), { host: '2001:db8::1' })
})

test('transport close is harmless when empty, active or already closed', async () => {
  const t = new Transport()
  assert.doesNotThrow(() => t.close())
  for (const fail of [false, true]) {
    let writerCloses = 0
    let sessionCloses = 0
    t.ctrlWriter = {
      close() {
        writerCloses++
        return fail ? Promise.reject(new Error('The session is closed')) : Promise.resolve()
      }
    }
    t.wt = {
      close() {
        sessionCloses++
        if (fail) throw new Error('The session is closed')
      }
    }
    assert.doesNotThrow(() => t.close())
    assert.doesNotThrow(() => t.close())
    assert.equal(t.connected, false)
    assert.equal(writerCloses, 1)
    assert.equal(sessionCloses, 1)
    await new Promise(resolve => setImmediate(resolve))
  }
})

test('transport.closed rejection and close during its notification do not leak rejections', async () => {
  const previousWT = globalThis.WebTransport
  const previousWindow = globalThis.window
  let rejectClosed
  globalThis.WebTransport = class {
    ready = Promise.resolve()
    closed = new Promise((_, reject) => { rejectClosed = reject })
    async createBidirectionalStream() {
      return {
        writable: { getWriter: () => ({ close: () => Promise.reject(new Error('The session is closed')) }) },
        readable: { getReader: () => ({}) }
      }
    }
    close() { throw new Error('The session is closed') }
  }
  globalThis.window = { setInterval: () => 1, clearInterval() {} }
  const t = new Transport()
  t.readControlLoop = async () => {}
  t.readVideoLoop = async () => {}
  let notifications = 0
  t.onMessage(() => {
    notifications++
    t.close()
    throw new Error('The session is closed')
  })
  try {
    await t.connect({ url: 'https://localhost:52020/wt', fingerprints: [] })
    rejectClosed(new Error('The session is closed'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(notifications, 1)
    assert.equal(t.connected, false)
  } finally {
    t.close()
    if (previousWT === undefined) delete globalThis.WebTransport
    else globalThis.WebTransport = previousWT
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

// Just enough DOM for StreamPanel's session controls.
class FakeElement {
  constructor(tag) {
    this.tagName = tag
    this.children = []
    this.attributes = {}
    this.dataset = {}
    this.style = {}
    this.className = ''
    this._text = undefined
  }
  get textContent() {
    return this._text ?? this.children.map(c => typeof c === 'string' ? c : c.textContent).join('')
  }
  set textContent(v) {
    this._text = v
    this.children = []
  }
  set innerHTML(_v) { this.children = [] }
  append(...nodes) {
    this._text = undefined
    this.children.push(...nodes)
  }
  replaceChildren(...nodes) {
    this._text = undefined
    this.children = nodes
  }
  setAttribute(k, v) { this.attributes[k] = v }
  getAttribute(k) { return this.attributes[k] ?? null }
  addEventListener() {}
  contains() { return false }
}

function walk(node, out = []) {
  if (node instanceof FakeElement) {
    out.push(node)
    node.children.forEach(c => walk(c, out))
  }
  return out
}

test('FPS ticks update the stats overlay without re-rendering the session', () => {
  const panel = Object.create(StreamPanel.prototype)
  const updates = []
  let renders = 0
  Object.assign(panel, { stats: { update: v => updates.push(v) }, render: () => renders++ })
  for (const fps of [60, 59, 0]) {
    panel.updateFps(fps)
    assert.deepEqual(updates.at(-1), { fps })
  }
  assert.equal(renders, 0, 'the toolbar and menus are not rebuilt on an fps tick')
})

test('unsupported fullscreen leaves the fullscreen control unpressed', () => {
  const previousDocument = globalThis.document
  globalThis.document = {
    documentElement: {},
    fullscreenElement: null,
    getElementById: () => null,
    createElementNS: (_ns, tag) => new FakeElement(tag)
  }
  const panel = Object.create(StreamPanel.prototype)
  const btn = new FakeElement('button')
  btn.setAttribute('aria-pressed', 'true')
  Object.assign(panel, { fsBtn: btn, menu: { refresh() {} } })
  try {
    panel.setFullscreen(true)
    assert.equal(btn.getAttribute('aria-pressed'), 'false')
    assert.equal(btn.getAttribute('aria-label'), 'Fullscreen')
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

// A StreamPanel with a scripted transport and mocked auth endpoints, for the
// pairing/ticket connect state machine.
const agentSecret = new Uint8Array(32).fill(7)
const agentPublic = ed25519.getPublicKey(agentSecret)
const pairedSpkiHex = 'aa'.repeat(32)
const pairedCertHex = 'bb'.repeat(32)

function authEndpoints(ticketPrefix = 'ticket') {
  const state = { calls: [], tickets: 0, nonce: new Uint8Array(32), spkiHash: pairedSpkiHex, certHash: pairedCertHex }
  return {
    state,
    async get(path) {
      if (path === '/api/info') return { spki_hash: pairedSpkiHex, fingerprint: pairedCertHex }
      throw new Error(`unexpected endpoint ${path}`)
    },
    async post(path, body) {
      state.calls.push({ path, body: structuredClone(body) })
      if (path === '/auth/v1/challenge') {
        state.nonce = new Uint8Array(32).fill(state.tickets + 1)
        const sig = ed25519.sign(concatBytes(utf8('distance-auth-v1'), state.nonce), agentSecret)
        return { nonce: b64urlEncode(state.nonce), agent_sig: b64urlEncode(sig) }
      }
      if (path === '/auth/v1/response') {
        const signed = concatBytes(utf8('distance-auth-v1'), state.nonce)
        if (!ed25519.verify(b64urlDecode(body.sig), signed, testIdentity.publicKey)) throw new Error('bad client signature')
        return { ticket: `${ticketPrefix}-${++state.tickets}`, spki_hash: state.spkiHash, cert_hash: state.certHash }
      }
      throw new Error(`unexpected endpoint ${path}`)
    }
  }
}

function gatedPanel(connect, endpoints = authEndpoints(), { paired = true } = {}) {
  const panel = Object.create(StreamPanel.prototype)
  const statuses = []
  const pairingStore = new MemoryPairingStore()
  if (paired) {
    pairingStore.set('c', {
      agentDeviceId: 'agent-device',
      agentPublicKey: b64urlEncode(agentPublic),
      spkiSha256: pairedSpkiHex,
      certificateSha256: pairedCertHex,
      clientName: 'Test client',
      pairedAt: Date.now()
    })
  }
  Object.assign(panel, {
    config: { id: 'c', name: 'Desk', host: 'desk.local', port: 52020, fingerprints: [pairedCertHex] },
    cbs: { onStatusChange: status => statuses.push(status), onError() {}, onOutcome() {}, onConfigChange() {} },
    transport: { connect, close() {}, listDisplays() {} },
    decoder: { reset() {} },
    input: { detach() {} },
    render() {},
    status: 'connecting',
    attempt: 0,
    connecting: false,
    destroyed: false,
    reconnectTimer: undefined,
    pairingStore,
    identity: testIdentity,
    paired: undefined,
    pairingDraft: '',
    pairingShown: false,
    pairingBusy: false,
    sessionTicket: '',
    gate: 'enter',
    authenticated: false,
    everConnected: false,
    lastError: '',
    streaming: false,
    live: false,
    displays: [],
    agentEndpoints: () => endpoints,
    fetchCurrentFingerprint: async () => null
  })
  return { panel, statuses, endpoints }
}

const tick = async () => {
  for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve))
}

test('pairing gate: an unpaired host prompts before any network connect', async () => {
  const urls = []
  const { panel, statuses } = gatedPanel(async ({ url }) => urls.push(url), authEndpoints(), { paired: false })
  await panel.connect()
  assert.deepEqual(statuses, ['pairing'])
  assert.equal(urls.length, 0)
})

test('pairing gate: auth 401 keeps the stored pairing and shows Pair again', async () => {
  const endpoints = {
    state: { calls: [] },
    async post(path) {
      this.state.calls.push(path)
      throw new AgentHttpError(401, 'unknown device')
    }
  }
  const { panel, statuses } = gatedPanel(async () => {
    throw new Error('transport must not be attempted')
  }, endpoints)
  await panel.connect()
  assert.equal(statuses.at(-1), 'pairing')
  assert.equal(panel.gate, 'again')
  assert.notEqual(panel.paired, undefined)
  assert.notEqual(panel.pairingStore.get('c'), undefined)
  assert.deepEqual(endpoints.state.calls, ['/auth/v1/challenge'])
})

test('pairing gate: a different paired agent shows Pair again without erasing the saved pairing', async () => {
  const endpoints = authEndpoints()
  const replacementSecret = new Uint8Array(32).fill(8)
  const post = endpoints.post
  endpoints.post = async (path, body) => {
    if (path !== '/auth/v1/challenge') return post(path, body)
    endpoints.state.calls.push({ path, body: structuredClone(body) })
    endpoints.state.nonce = new Uint8Array(32).fill(9)
    const sig = ed25519.sign(concatBytes(utf8('distance-auth-v1'), endpoints.state.nonce), replacementSecret)
    return { nonce: b64urlEncode(endpoints.state.nonce), agent_sig: b64urlEncode(sig) }
  }
  const { panel, statuses } = gatedPanel(async () => {
    throw new Error('transport must not be attempted')
  }, endpoints)
  await panel.connect()
  assert.equal(statuses.at(-1), 'pairing')
  assert.equal(panel.gate, 'again')
  assert.match(panel.lastError, /does not match/)
  assert.notEqual(panel.pairingStore.get('c'), undefined)
})

test('ticket connect: first failure is not a pairing prompt; reconnects authenticate fresh tickets without a code', async () => {
  const previousWindow = globalThis.window
  const previousDebug = console.debug
  const timers = []
  globalThis.window = { setTimeout: fn => timers.push(fn), clearTimeout() {}, setInterval: () => 1, clearInterval() {} }
  console.debug = () => {}
  const urls = []
  let refuse = false
  const endpoints = authEndpoints()
  const { panel, statuses } = gatedPanel(async ({ url }) => {
    urls.push(url)
    if (refuse) throw new Error('Opening handshake failed.')
  }, endpoints)
  try {
    await panel.connect()
    assert.equal(statuses.at(-1), 'connected')
    assert.equal(new URL(urls[0]).searchParams.get('ticket'), 'ticket-1')
    assert.equal(endpoints.state.tickets, 1)

    refuse = true
    panel.handleMessage({ type: 'transport-closed' })
    assert.equal(statuses.at(-1), 'reconnecting')
    timers.shift()()
    await tick()
    assert.equal(statuses.at(-1), 'reconnecting', 'a failed reconnect stays in backoff')
    refuse = false
    for (let i = 0; i < 30 && statuses.at(-1) !== 'connected'; i++) {
      const timer = timers.shift()
      if (timer) timer()
      await tick()
    }
    assert.equal(statuses.at(-1), 'connected')
    assert.equal(new URL(urls.at(-1)).searchParams.get('ticket'), `ticket-${endpoints.state.tickets}`)
    assert.ok(endpoints.state.tickets >= 2, 'each reconnect gets a fresh single-use ticket')
    assert.ok(!statuses.includes('pairing'), 'reconnects never ask for the pairing code again')
    assert.equal(JSON.stringify(endpoints.state.calls).includes('123456'), false)
  } finally {
    console.debug = previousDebug
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test('ticket connect: a browser error echoing the URL never puts the ticket in the log or on screen', async () => {
  const previousDebug = console.debug
  console.debug = () => {}
  const { panel } = gatedPanel(async ({ url }) => {
    throw new SyntaxError(`Failed to construct 'WebTransport': The URL '${url}' is invalid.`)
  })
  try {
    await panel.connect()
    assert.equal(panel.status, 'disconnected')
    assert.match(panel.lastError, /ticket=\[redacted\]/)
    assert.equal(panel.lastError.includes('ticket-1'), false)
    assert.equal(getDebugLogs().some(line => line.includes('ticket-1')), false)
  } finally {
    console.debug = previousDebug
  }
})

test('auth uses the agent\'s current certificate hash before the first transport attempt', async () => {
  const previousDebug = console.debug
  console.debug = () => {}
  const rotatedCertHex = 'cc'.repeat(32)
  const endpoints = authEndpoints()
  endpoints.state.certHash = rotatedCertHex
  const attempts = []
  let fetches = 0
  const { panel, statuses } = gatedPanel(async opts => attempts.push(opts), endpoints)
  panel.fetchCurrentFingerprint = async () => {
    fetches++
    throw new Error('endpoint must not be needed')
  }
  try {
    await panel.connect()
    assert.equal(statuses.at(-1), 'connected')
    assert.equal(attempts.length, 1)
    assert.equal(attempts[0].fingerprints[0], rotatedCertHex)
    assert.equal(fetches, 0)
    assert.equal(panel.pairingStore.get('c').certificateSha256, rotatedCertHex)
    assert.deepEqual(endpoints.state.calls.map(r => r.path), ['/auth/v1/challenge', '/auth/v1/response'])
  } finally {
    console.debug = previousDebug
  }
})

test('certificate failure fetches the plaintext fingerprint and retries without re-pairing', async () => {
  const previousDebug = console.debug
  const previousFetch = globalThis.fetch
  console.debug = () => {}
  const rotatedCertHex = 'cc'.repeat(32)
  const endpoints = authEndpoints()
  const attempts = []
  const fetches = []
  globalThis.fetch = async url => {
    fetches.push(String(url))
    return { ok: true, text: async () => `${rotatedCertHex}\n` }
  }
  const { panel, statuses } = gatedPanel(async opts => {
    attempts.push(opts)
    if (attempts.length === 1) throw new Error('Opening handshake failed.')
  }, endpoints)
  delete panel.fetchCurrentFingerprint
  try {
    await panel.connect()
    assert.equal(statuses.at(-1), 'connected', panel.lastError)
    assert.equal(attempts.length, 2)
    assert.deepEqual(fetches, ['http://desk.local:52021/fingerprint'])
    assert.equal(new URL(attempts[0].url).searchParams.get('ticket'), 'ticket-1')
    assert.equal(new URL(attempts[1].url).searchParams.get('ticket'), 'ticket-1', 'the unused ticket is retried')
    assert.equal(attempts[0].fingerprints[0], pairedCertHex)
    assert.equal(attempts[1].fingerprints[0], rotatedCertHex)
    assert.equal(endpoints.state.tickets, 1, 'recovery does not authenticate or pair again')
    assert.deepEqual(endpoints.state.calls.map(r => r.path), ['/auth/v1/challenge', '/auth/v1/response'])
    assert.equal(panel.pairingStore.get('c').certificateSha256, rotatedCertHex)
    assert.equal(panel.config.fingerprints[0], rotatedCertHex)
    assert.equal(statuses.includes('pairing'), false)
  } finally {
    console.debug = previousDebug
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  }
})

test('certificate recovery leaves the original failure when the endpoint returns the pinned hash', async () => {
  const previousDebug = console.debug
  console.debug = () => {}
  const endpoints = authEndpoints()
  const attempts = []
  let fetches = 0
  const { panel } = gatedPanel(async opts => {
    attempts.push(opts)
    throw new Error('Opening handshake failed.')
  }, endpoints)
  panel.fetchCurrentFingerprint = async () => {
    fetches++
    return pairedCertHex
  }
  try {
    await panel.connect()
    assert.equal(panel.status, 'disconnected')
    assert.equal(attempts.length, 1)
    assert.equal(fetches, 1)
    assert.match(panel.lastError, /Opening handshake failed/)
    assert.equal(panel.pairingStore.get('c').certificateSha256, pairedCertHex)
    assert.equal(panel.gate, 'enter', 'a transport failure is not a re-pairing prompt')
  } finally {
    console.debug = previousDebug
  }
})

test('certificate recovery does not restore a deleted pairing', async () => {
  const previousDebug = console.debug
  console.debug = () => {}
  const endpoints = authEndpoints()
  const attempts = []
  let finishFetch
  const { panel } = gatedPanel(async opts => {
    attempts.push(opts)
    throw new Error('Opening handshake failed.')
  }, endpoints)
  panel.fetchCurrentFingerprint = () => new Promise(resolve => {
    finishFetch = () => resolve('cc'.repeat(32))
  })
  try {
    const connecting = panel.connect()
    await tick()
    assert.equal(attempts.length, 1)
    assert.equal(typeof finishFetch, 'function')
    panel.destroyed = true
    panel.pairingStore.delete('c')
    finishFetch()
    await connecting
    assert.equal(attempts.length, 1)
    assert.equal(panel.pairingStore.get('c'), undefined)
  } finally {
    console.debug = previousDebug
  }
})

test('pairing gate panel keeps the draft, masks it, and fits its actions to why it is up', () => {
  const previousDocument = globalThis.document
  globalThis.document = {
    createElement: tag => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    activeElement: null
  }
  const { panel } = gatedPanel(async () => {})
  Object.assign(panel, {
    status: 'pairing',
    pairingDraft: '1234',
    lastError: 'pairing confirmation failed',
    cbs: { onShowLog() {}, onBack() {} },
    center: new FakeElement('div'),
    announce: new FakeElement('div'),
    panelKey: ''
  })
  try {
    for (const [gate, title, submit] of [
      ['enter', 'Desk', 'Pair and connect'],
      ['failed', 'Pairing failed', 'Pair and connect'],
      ['again', 'Pair again', 'Pair again']
    ]) {
      panel.gate = gate
      panel.renderPanel()
      const nodes = walk(panel.center)
      const input = nodes.find(n => n.tagName === 'input')
      assert.equal(nodes.find(n => n.tagName === 'h2').textContent, title)
      assert.equal(panel.announce.textContent, title)
      assert.equal(input.value, '1234')
      assert.equal(input.getAttribute('type'), 'password')
      assert.equal(input.getAttribute('autocomplete'), 'one-time-code')
      assert.equal(input.getAttribute('inputmode'), 'numeric')
      assert.equal(input.getAttribute('maxlength'), '6')
      assert.ok(nodes.some(n => n.tagName === 'button' && n.attributes.type === 'submit' && n.textContent.startsWith(submit)))
      const text = panel.center.textContent
      assert.equal(text.includes('pairing confirmation failed'), gate !== 'enter')
      assert.match(text, /never saved/)
      assert.match(text, /distance-agent pair/)
    }
    panel.status = 'connecting'
    panel.gate = 'failed'
    panel.renderPanel()
    const nodes = walk(panel.center)
    assert.equal(nodes.find(n => n.tagName === 'h2').textContent, 'Connecting')
    assert.equal(nodes.some(n => n.tagName === 'input'), false, 'connecting shows progress, not the field')
    assert.ok(nodes.some(n => n.attributes.role === 'progressbar'))
    assert.equal(panel.pairingDraft, '1234', 'the draft waits in memory in case the attempt fails')
    assert.equal(panel.center.textContent.includes('1234'), false)
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

// A connected StreamPanel with a recording transport, for auto-start, display
// switching and session settings.
function sessionPanel() {
  const panel = Object.create(StreamPanel.prototype)
  const sent = []
  const statuses = []
  const calls = { attach: 0, detach: 0, reset: 0 }
  Object.assign(panel, {
    config: { id: 'c', name: 'Desk', host: 'desk.local', port: 52020, fingerprints: ['a'.repeat(64)] },
    cbs: { onStatusChange: status => statuses.push(status), onError() {} },
    transport: {
      connected: true,
      start: (display_id, opts) => sent.push({ type: 'start', display_id, ...opts }),
      stop: () => sent.push({ type: 'stop' }),
      listDisplays: () => sent.push({ type: 'list-displays' }),
      send: msg => sent.push(msg)
    },
    decoder: { configure() {}, reset: () => calls.reset++ },
    input: { attach: () => calls.attach++, detach: () => calls.detach++ },
    stats: { update() {} },
    stage: { dataset: {} },
    canvas: { style: { setProperty() {} } },
    picker: { pop: { close() {} } },
    menu: { refresh() {} },
    render() {},
    prefs: { ...DEFAULTS },
    displays: [],
    selectedDisplayId: 0,
    status: 'connected',
    pendingStops: 0,
    halt: null
  })
  return { panel, sent, statuses, calls }
}

const d1 = { id: 7, width: 2560, height: 1440, x: 0, y: 0, refresh_rate: 60 }
const d2 = { id: 9, width: 1920, height: 1080, x: 2560, y: 200, refresh_rate: 60 }
const started = { type: 'started', codec: 'h264', width: 2560, height: 1440 }

function withDocument(doc, fn) {
  const previous = globalThis.document
  globalThis.document = doc
  try { return fn() } finally {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
}

test('connecting streams the first display without a start step, once', () => {
  const previousDebug = console.debug
  console.debug = () => {}
  const { panel, sent, statuses } = sessionPanel()
  try {
    panel.handleMessage({ type: 'displays', displays: [d1, d2] })
    assert.deepEqual(sent, [{ type: 'start', display_id: 7, fps: 60 }])
    panel.handleMessage({ type: 'displays', displays: [d1, d2] })
    assert.equal(sent.length, 1, 'a second display list while starting does not start again')
    panel.handleMessage(started)
    assert.equal(statuses.at(-1), 'streaming')
    panel.handleMessage({ type: 'displays', displays: [d1, d2] })
    assert.equal(sent.length, 1, 'display probes while streaming never restart the stream')
  } finally {
    console.debug = previousDebug
  }
})

test('no displays halts instead of spinning; an agent refusal to start shows on the panel', () => {
  const previousDebug = console.debug
  console.debug = () => {}
  try {
    const { panel, sent } = sessionPanel()
    panel.handleMessage({ type: 'displays', displays: [] })
    assert.equal(sent.length, 0)
    assert.match(panel.halt.title, /No displays/)

    const second = sessionPanel()
    second.panel.handleMessage({ type: 'displays', displays: [d1] })
    second.panel.handleMessage({ type: 'error', message: 'capture failed' })
    assert.equal(second.panel.starting, false)
    assert.equal(second.panel.halt.detail, 'capture failed')
    assert.equal(second.panel.halt.resume, true)
  } finally {
    console.debug = previousDebug
  }
})

test('picking a display restarts the stream on it; the restart\'s own stopped is not a halt', () => {
  const previousDebug = console.debug
  console.debug = () => {}
  const { panel, sent, calls } = sessionPanel()
  try {
    panel.handleMessage({ type: 'displays', displays: [d1, d2] })
    panel.handleMessage(started)
    sent.length = 0
    panel.switchDisplay(9)
    assert.deepEqual(sent, [{ type: 'stop' }, { type: 'start', display_id: 9, fps: 60 }])
    assert.ok(calls.detach > 0, 'input is released while the stream restarts')
    panel.handleMessage({ type: 'stopped' })
    assert.equal(panel.halt, null)
    panel.handleMessage({ ...started, width: 1920, height: 1080 })
    assert.equal(panel.streaming, true)
    panel.switchDisplay(9)
    assert.equal(sent.length, 2, 'the display already streaming is not restarted')

    // A stop the client did not ask for leaves the session halted, resumable.
    const resets = calls.reset
    panel.handleMessage({ type: 'stopped' })
    assert.equal(panel.streaming, false)
    assert.equal(panel.halt.title, 'Stream stopped')
    assert.equal(calls.reset, resets + 1)
    assert.deepEqual(sent.at(-1), { type: 'list-displays' })
    panel.handleMessage({ type: 'displays', displays: [d1, d2] })
    assert.equal(sent.filter(m => m.type === 'start').length, 1, 'nothing restarts until Resume')
  } finally {
    console.debug = previousDebug
  }
})

test('stream-ended halts without reconnecting or restarting the stream', () => {
  const previousDebug = console.debug
  console.debug = () => {}
  const { panel, sent, calls } = sessionPanel()
  try {
    panel.handleMessage({ type: 'displays', displays: [d1] })
    panel.handleMessage(started)
    sent.length = 0
    panel.handleMessage({ type: 'stream-ended' })
    assert.equal(panel.streaming, false)
    assert.equal(panel.halt.title, 'Stream ended')
    assert.equal(panel.halt.resume, true)
    assert.equal(calls.reset, 1)
    assert.deepEqual(sent, [{ type: 'list-displays' }], 'the live session only refreshes displays')
    assert.equal(sent.some(m => m.type === 'start'), false)
  } finally {
    console.debug = previousDebug
  }
})

test('bitrate and frame rate changes restart a running stream with the new values; scaling does not', () => {
  const previousDebug = console.debug
  console.debug = () => {}
  const previousWindow = globalThis.window
  globalThis.window = { devicePixelRatio: 2 }
  const { panel, sent } = sessionPanel()
  const zoom = []
  panel.canvas = { style: { setProperty: (k, v) => zoom.push([k, v]) } }
  try {
    withDocument({ fullscreenElement: null }, () => {
      panel.handleMessage({ type: 'displays', displays: [d1] })
      panel.handleMessage(started)
      sent.length = 0
      panel.setPref('scaling', '1:1')
      assert.equal(sent.length, 0)
      assert.equal(panel.stage.dataset.scaling, '1:1')
      assert.deepEqual(zoom.at(-1), ['zoom', '0.5'], '1:1 maps canvas pixels onto device pixels')
      panel.setPref('bitrate', '25')
      assert.deepEqual(sent, [{ type: 'stop' }, { type: 'start', display_id: 7, fps: 60, bitrate: 25_000_000 }])
      panel.setPref('bitrate', '25')
      assert.equal(sent.length, 2, 'an unchanged value does not restart')
      panel.handleMessage({ type: 'stopped' })
      panel.handleMessage(started)
      panel.setPref('fps', 30)
      assert.deepEqual(sent.slice(2), [{ type: 'stop' }, { type: 'start', display_id: 7, fps: 30, bitrate: 25_000_000 }])
      assert.equal(DEFAULTS.fps, 60, 'session changes never touch the defaults')
    })
  } finally {
    console.debug = previousDebug
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test('input toggles filter by kind, and turning one off releases held keys first', () => {
  const { panel, sent } = sessionPanel()
  Object.assign(panel, { streaming: true, inputOn: true })
  panel.input = {
    attach() {},
    // Losing capture releases what the host still holds, through the same path.
    detach: () => panel.forwardInput({ type: 'input', kind: 'key', code: 'KeyA', down: false })
  }
  panel.setInput('keyboard', false)
  assert.deepEqual(sent, [{ type: 'input', kind: 'key', code: 'KeyA', down: false }])
  assert.equal(panel.prefs.keyboard, false)
  assert.equal(panel.inputOn, true, 'mouse input is still captured')
  panel.forwardInput({ type: 'input', kind: 'key', code: 'KeyB', down: true })
  panel.forwardInput({ type: 'input', kind: 'mousedown', button: 0 })
  assert.deepEqual(sent.slice(1), [{ type: 'input', kind: 'mousedown', button: 0 }])
})

test('send shortcut presses the chord and releases it in reverse, only when keyboard input may go out', () => {
  assert.deepEqual(chord(['ShiftLeft', 'MetaLeft', 'Digit4']).map(m => `${m.code}:${m.down ? 'down' : 'up'}`), [
    'ShiftLeft:down', 'MetaLeft:down', 'Digit4:down', 'Digit4:up', 'MetaLeft:up', 'ShiftLeft:up'
  ])
  for (const os of Object.keys(SHORTCUTS)) {
    for (const s of SHORTCUTS[os].flat()) assert.ok(s.codes.length && s.codes.every(c => /^[A-Z]/.test(c)), `${os} ${s.label}`)
  }
  const { panel, sent } = sessionPanel()
  assert.equal(panel.sendChord(['MetaLeft', 'Space']), false, 'nothing is sent before the stream runs')
  panel.streaming = true
  assert.equal(panel.sendChord(['MetaLeft', 'Space']), true)
  assert.deepEqual(sent.map(m => [m.kind, m.code, m.down]), [
    ['key', 'MetaLeft', true], ['key', 'Space', true], ['key', 'Space', false], ['key', 'MetaLeft', false]
  ])
  panel.prefs = { ...panel.prefs, keyboard: false }
  assert.equal(panel.sendChord(['MetaLeft', 'Space']), false)
  panel.prefs = { ...panel.prefs, keyboard: true }
  panel.inputUnsupported = true
  assert.equal(panel.sendChord(['MetaLeft', 'Space']), false)
  assert.equal(sent.length, 4)
})

test('poor connection needs sustained media lag to appear and sustained recovery to clear', () => {
  const h = new ConnectionHealth()
  const good = { lagMs: 40 }
  const bad = { lagMs: 900 }
  const middling = { lagMs: 500 }
  assert.equal(h.sample(bad), false)
  assert.equal(h.sample(bad), false)
  assert.equal(h.sample(good), false, 'a broken run starts over')
  for (let i = 0; i < 2; i++) h.sample(bad)
  assert.equal(h.sample(bad), true)
  for (let i = 0; i < 10; i++) assert.equal(h.sample(middling), true, 'in-between samples hold the warning')
  for (let i = 0; i < 4; i++) assert.equal(h.sample(good), true)
  assert.equal(h.sample(good), false)
  assert.deepEqual(poorMetric(bad), ['900', 'ms behind'])
})

test('settings fall back to defaults for anything unknown, and bitrate is sent in bits per second', () => {
  assert.deepEqual(parseSettings(null), DEFAULTS)
  const parsed = parseSettings({ fps: 30, bitrate: '999', scaling: '1:1', stats: 'loud', keyboard: 'yes', mouse: false, token: 'nope' })
  assert.equal(parsed.fps, 30)
  assert.equal(parsed.bitrate, 'auto')
  assert.equal(parsed.scaling, '1:1')
  assert.equal(parsed.stats, 'basic')
  assert.equal(parsed.keyboard, true)
  assert.equal(parsed.mouse, false)
  assert.equal('token' in parsed, false)
  assert.equal(bitrateBps('auto'), undefined)
  assert.equal(bitrateBps('10'), 10_000_000)

  const previousStorage = globalThis.localStorage
  const store = { 'distance-stats': '0' }
  globalThis.localStorage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v } }
  try {
    assert.equal(loadSettings().stats, 'off', 'the old stats switch carries over')
    store['distance-settings'] = JSON.stringify({ ...DEFAULTS, stats: 'detailed' })
    assert.equal(loadSettings().stats, 'detailed')
  } finally {
    if (previousStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previousStorage
  }
})

test('home cards describe the last outcome; history holds only timestamps', () => {
  const now = Date.UTC(2026, 11, 6, 12)
  assert.equal(describeSeen(undefined, now), 'Never connected')
  assert.equal(describeSeen({ ok: now - 2 * 3600e3 }, now), '2 h ago')
  assert.equal(describeSeen({ ok: now - 5 * 86400e3, failed: now - 30 * 3600e3 }, now), 'Couldn\u2019t connect yesterday')
  assert.equal(describeSeen({ ok: now - 60e3, failed: now - 3600e3 }, now), '1 min ago')
  assert.equal(describeSeen({ ok: now - 21 * 86400e3 }, now), '3 weeks ago')

  const previousStorage = globalThis.localStorage
  const store = {}
  globalThis.localStorage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v } }
  try {
    recordOutcome('x', true, 1)
    recordOutcome('x', false, 2)
    assert.deepEqual(loadHistory(), { x: { ok: 1, failed: 2 } })
    forgetHistory('x')
    assert.deepEqual(loadHistory(), {})
  } finally {
    if (previousStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previousStorage
  }
})

test('palette search matches every term and hides search-only commands until typing', () => {
  const cmds = [
    { group: 'Desk', label: 'Keyboard input', run() {} },
    { group: 'Send shortcut', label: 'Lock screen', detail: '\u2303 \u2318 Q', searchOnly: true, run() {} },
    { group: 'Switch computer', label: 'Render box', detail: 'render.lan', run() {} }
  ]
  assert.deepEqual(filterCommands(cmds, '').map(c => c.label), ['Keyboard input', 'Render box'])
  assert.deepEqual(filterCommands(cmds, 'lock').map(c => c.label), ['Lock screen'])
  assert.deepEqual(filterCommands(cmds, 'render lan').map(c => c.label), ['Render box'])
  assert.deepEqual(filterCommands(cmds, 'switch box').map(c => c.label), ['Render box'])
  assert.deepEqual(filterCommands(cmds, 'nothing'), [])
})

test('displays are numbered and laid out by position', () => {
  const left = { id: 99, width: 1920, height: 1080, x: -1920, y: 0, refresh_rate: 60 }
  assert.equal(displayNumber([d1, left], 99), 1)
  assert.equal(displayNumber([d1, left], 7), 2)
  const { width, height, tiles } = layoutDisplays([d1, d2], 420, 138)
  assert.ok(width <= 420 && height <= 138)
  assert.ok(tiles[1].left > tiles[0].left + tiles[0].width - 1, 'the right display sits to the right')
  assert.ok(tiles[1].top > 0, 'and lower, as arranged')
  const mirrored = layoutDisplays([d1, { ...d2, x: 0, y: 0 }], 420, 138)
  assert.equal(mirrored.tiles[1].top, 0, 'overlapping displays fall back to a row')
})
