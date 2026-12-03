import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerHooks } from 'node:module'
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
const { loadConnections, saveConnections, appendFingerprint, splitHostPort } = await import('../src/ui/sidebar.ts')
const { getDebugLogs } = await import('../src/util.ts')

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
        inputEnabled: true,
        input: { attach() {}, detach() {} },
        stats: { update: size => sizes.push(size) },
        cbs: { onStatusChange: status => statuses.push(status) },
        updateToolbar() {},
        transport: {
          start(displayId, options) {
            assert.equal(displayId, 0)
            assert.equal(options.fps, 60)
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
      assert.deepEqual(sizes, [{ width: 1920, height: 1080 }])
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

test('FPS updates refresh the streaming label without replacing Stop or input controls', () => {
  const previousDocument = globalThis.document
  globalThis.document = {
    createElement: tag => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    fullscreenElement: null,
    activeElement: null
  }
  const panel = Object.create(StreamPanel.prototype)
  const updates = []
  Object.assign(panel, {
    streaming: true,
    live: true,
    inputEnabled: true,
    status: 'streaming',
    displays: [{ id: 0, width: 1920, height: 1080, x: 0, y: 0, refresh_rate: 60 }],
    selectedDisplayId: 0,
    config: { id: 'c', name: 'Desk', host: 'desk', port: 52020, fingerprints: [] },
    cbs: {},
    decoder: { currentFps: 0 },
    stats: { update: value => updates.push(value), isVisible: true },
    stateLabel: new FakeElement('span'),
    metaLabel: new FakeElement('span'),
    body: new FakeElement('div'),
    controls: new FakeElement('div')
  })
  try {
    panel.renderControls()
    const controls = [...panel.body.children]
    const nodes = walk(panel.body)
    const stop = nodes.find(n => n.tagName === 'button' && n.textContent === 'Stop')
    const input = nodes.find(n => n.tagName === 'label' && n.textContent === 'Control input')
    assert.ok(stop, 'Stop is rendered while streaming')
    assert.ok(input, 'the input toggle is rendered while streaming')
    assert.equal(panel.stateLabel.textContent, 'Streaming')
    assert.equal(panel.metaLabel.textContent, '0 fps')
    for (const fps of [60, 59, 0]) {
      panel.updateFps(fps)
      assert.equal(panel.metaLabel.textContent, `${fps} fps`)
      assert.deepEqual(updates.at(-1), { fps })
      assert.ok(panel.body.children.length === controls.length && panel.body.children.every((c, i) => c === controls[i]),
        'controls are not rebuilt on an fps tick')
      assert.ok(walk(panel.body).includes(stop) && walk(panel.body).includes(input))
    }
    panel.streaming = false
    panel.updateFps(30)
    assert.equal(panel.metaLabel.textContent, '0 fps')
    assert.deepEqual(updates.at(-1), { fps: 30 })
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

test('unsupported fullscreen clears the switch instead of leaving a false state', () => {
  const previousDocument = globalThis.document
  globalThis.document = {
    documentElement: {},
    fullscreenElement: null,
    getElementById: () => null
  }
  const panel = Object.create(StreamPanel.prototype)
  const box = { checked: true }
  panel.fullscreenSwitch = box
  try {
    panel.setFullscreen(true)
    assert.equal(box.checked, false)
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

// A StreamPanel with a scripted transport, for the token gate's state machine.
function gatedPanel(connect) {
  const panel = Object.create(StreamPanel.prototype)
  const statuses = []
  Object.assign(panel, {
    config: { id: 'c', name: 'Desk', host: 'desk.local', port: 52020, fingerprints: ['a'.repeat(64)] },
    cbs: { onStatusChange: status => statuses.push(status), onError() {} },
    transport: { connect, close() {}, listDisplays() {} },
    decoder: { reset() {} },
    input: { detach() {} },
    updateToolbar() {},
    status: 'connecting',
    attempt: 0,
    connecting: false,
    destroyed: false,
    reconnectTimer: undefined,
    tokenDraft: '',
    sessionToken: '',
    gate: 'enter',
    authenticated: false,
    everConnected: false,
    lastError: '',
    streaming: false,
    live: false,
    displays: []
  })
  return { panel, statuses }
}

const tick = () => new Promise(resolve => setImmediate(resolve))

test('token gate: no connect before a token, first failure keeps the draft, reconnects reuse the in-memory token', async () => {
  const previousWindow = globalThis.window
  const previousDebug = console.debug
  const timers = []
  globalThis.window = { setTimeout: fn => timers.push(fn), clearTimeout() {} }
  console.debug = () => {}
  const urls = []
  let refuse = true
  const { panel, statuses } = gatedPanel(async ({ url }) => {
    urls.push(url)
    if (refuse) throw new Error('Opening handshake failed.')
  })
  try {
    await panel.connect()
    assert.deepEqual(statuses, ['token'], 'opening a session asks for the token')
    assert.equal(urls.length, 0, 'nothing touches the network before the gate is submitted')

    panel.submitToken(' wrong-token ')
    await tick()
    assert.equal(new URL(urls[0]).searchParams.get('token'), 'wrong-token')
    assert.deepEqual(statuses.slice(1), ['connecting', 'token'])
    assert.equal(panel.gate, 'failed')
    assert.equal(panel.tokenDraft, ' wrong-token ', 'the draft survives a failed first connect')
    assert.equal(panel.gateDraft, ' wrong-token ', 'an unauthenticated draft may be carried across an endpoint fix')
    assert.equal(panel.lastError, 'Opening handshake failed.')
    assert.equal(timers.length, 0, 'a first-connect failure does not enter the reconnect loop')
    assert.equal(urls.length, 1)

    refuse = false
    panel.submitToken('right-token')
    await tick()
    assert.equal(statuses.at(-1), 'connected')
    assert.equal(panel.authenticated, true)

    // A drop after the token worked reconnects with it, without the gate.
    refuse = true
    panel.handleMessage({ type: 'stream-ended' })
    assert.equal(statuses.at(-1), 'reconnecting')
    timers.shift()()
    await tick()
    refuse = false
    timers.shift()()
    await tick()
    assert.equal(statuses.at(-1), 'connected')
    assert.ok(!statuses.slice(4).includes('token'), 'reconnects never return to the gate while the token works')

    // Once retries run out, back to the gate with the draft intact.
    refuse = true
    panel.handleMessage({ type: 'stream-ended' })
    while (timers.length) {
      timers.shift()()
      await tick()
    }
    assert.equal(statuses.at(-1), 'token')
    assert.equal(panel.gate, 'lost')
    assert.equal(panel.tokenDraft, 'right-token')
    assert.equal(panel.gateDraft, '', 'a token that worked on the old endpoint is not carried to a new one')
    assert.equal(panel.sessionToken, '')
    assert.equal(urls.length, 1 + 1 + 2 + 8)
    assert.ok(urls.slice(1).every(u => new URL(u).searchParams.get('token') === 'right-token'))

    // A gate-submitted connect after giving up is a first connect again.
    const before = urls.length
    panel.submitToken('right-token')
    await tick()
    assert.equal(panel.gate, 'failed')
    assert.equal(timers.length, 0)
    assert.equal(urls.length, before + 1)
  } finally {
    console.debug = previousDebug
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test('token gate: a browser error echoing the URL never puts the token in the log or on screen', async () => {
  const previousDebug = console.debug
  console.debug = () => {}
  const { panel } = gatedPanel(async ({ url }) => {
    throw new SyntaxError(`Failed to construct 'WebTransport': The URL '${url}' is invalid.`)
  })
  try {
    panel.submitToken('s3cret-token')
    await tick()
    assert.equal(panel.gate, 'failed')
    assert.match(panel.lastError, /token=\[redacted\]/)
    assert.equal(panel.lastError.includes('s3cret'), false)
    assert.equal(getDebugLogs().some(line => line.includes('s3cret')), false)
    assert.equal(panel.tokenDraft, 's3cret-token')
  } finally {
    console.debug = previousDebug
  }
})

test('token gate renders as session controls with the draft and fitting actions', () => {
  const previousDocument = globalThis.document
  globalThis.document = {
    createElement: tag => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    activeElement: null
  }
  const { panel } = gatedPanel(async () => {})
  Object.assign(panel, {
    status: 'token',
    tokenDraft: 'half-typed',
    lastError: 'Opening handshake failed.',
    cbs: { onShowLog() {} },
    stateLabel: new FakeElement('span'),
    metaLabel: new FakeElement('span'),
    body: new FakeElement('div'),
    controls: new FakeElement('div')
  })
  try {
    for (const [gate, label, submit] of [
      ['enter', 'Viewer token required', 'Connect'],
      ['failed', 'Couldn\u2019t connect', 'Connect'],
      ['lost', 'Connection lost', 'Reconnect']
    ]) {
      panel.gate = gate
      panel.renderControls()
      const nodes = walk(panel.body)
      const input = nodes.find(n => n.tagName === 'input')
      assert.equal(panel.stateLabel.textContent, label)
      assert.equal(panel.controls.dataset.gate, gate)
      assert.equal(input.value, 'half-typed')
      assert.equal(input.getAttribute('type'), 'password')
      assert.equal(input.readOnly, false)
      assert.ok(nodes.some(n => n.tagName === 'button' && n.textContent === submit))
      const text = panel.body.textContent
      assert.equal(text.includes('Opening handshake failed.'), gate !== 'enter')
      if (gate === 'failed') assert.match(text, /viewer token, host, port and certificate/)
    }
    panel.status = 'connecting'
    panel.gate = 'failed'
    panel.renderControls()
    const busy = walk(panel.body).find(n => n.tagName === 'input')
    assert.equal(panel.stateLabel.textContent, 'Connecting\u2026')
    assert.equal(busy.readOnly, true, 'the field stays in place but read-only while connecting')
    assert.equal(busy.value, 'half-typed')
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})
