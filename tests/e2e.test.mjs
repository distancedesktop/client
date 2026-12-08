import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerHooks } from 'node:module'
import { ed25519, x25519 } from '@noble/curves/ed25519'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha256'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  }
})

const {
  KIND_CONTROL,
  KIND_VIDEO,
  KIND_VIDEO_FRAGMENT,
  LANE_CONTROL,
  LANE_VIDEO,
  E2EAuthenticationError,
  StreamFrameParser,
  createClientHello,
  establishClientE2E,
  frameStreamRecord,
  testTranscriptHash,
  u32be
} = await import('../src/e2e.ts')
const { VideoFragmentReassembler, serializeVideoRecord } = await import('../src/video-fragment.ts')
const { b64urlEncode, bytesToHex, concatBytes, hexToBytes, utf8 } = await import('../src/pairing/encoding.ts')
const { loadIdentity, MemoryIdentityBacking, deviceIdForPublicKey } = await import('../src/pairing/identity.ts')

function hex(s) { return hexToBytes(s) }
const clientX = hex('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff')
const serverX = hex('ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100')
const clientNonce = hex('000102030405060708090a0b0c0d0e0f')
const serverNonce = hex('f0e0d0c0b0a090807060504030201000')
const pairingKey = hex('2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a')
const agentSecret = hex('0707070707070707070707070707070707070707070707070707070707070707')
const agentPublic = ed25519.getPublicKey(agentSecret)
const fields = { deviceId: 'client-device', hostId: 'host_test', clientSessionId: 'cs_test', attemptId: 'attempt_test' }

function randomQueue(values) {
  const queue = [...values]
  return length => {
    const next = queue.shift()
    assert.equal(next.length, length)
    return next.slice()
  }
}

function serverHello() {
  return utf8(JSON.stringify({
    type: 'server-hello',
    version: 'distance-e2e-v1',
    agent_device_id: deviceIdForPublicKey(agentPublic),
    host_id: fields.hostId,
    client_session_id: fields.clientSessionId,
    attempt_id: fields.attemptId,
    server_nonce: b64urlEncode(serverNonce),
    x25519_server: b64urlEncode(x25519.getPublicKey(serverX))
  }))
}

function keyMaterial(clientHelloBytes, serverHelloBytes) {
  const transcript = testTranscriptHash(clientHelloBytes, serverHelloBytes)
  const shared = x25519.getSharedSecret(clientX, x25519.getPublicKey(serverX))
  const ikm = concatBytes(shared, pairingKey)
  return {
    transcript,
    controlC2A: hkdf(sha256, ikm, transcript, utf8('distance-e2e-v1/control/client-to-agent'), 32),
    controlA2C: hkdf(sha256, ikm, transcript, utf8('distance-e2e-v1/control/agent-to-client'), 32),
    videoA2C: hkdf(sha256, ikm, transcript, utf8('distance-e2e-v1/video/agent-to-client'), 32)
  }
}

function nonce(lane, counter) {
  const out = new Uint8Array(12)
  const view = new DataView(out.buffer)
  view.setUint32(0, lane, false)
  view.setBigUint64(4, BigInt(counter), false)
  return out
}

function aad(lane, counter) {
  return concatBytes(utf8('distance-e2e-record-v1'), nonce(lane, counter))
}

async function encryptRaw(keyBytes, lane, counter, plaintext) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt'])
  const iv = nonce(lane, counter)
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(lane, counter), tagLength: 128 }, key, plaintext))
  return concatBytes(iv, sealed)
}

async function fixture() {
  const hello = createClientHello(fields, randomQueue([clientX, clientNonce]))
  const server = serverHello()
  const keys = keyMaterial(hello.payload, server)
  const identity = await loadIdentity(new MemoryIdentityBacking())
  const established = await establishClientE2E(hello, fields, server, pairingKey.slice(), {
    deviceId: deviceIdForPublicKey(agentPublic),
    publicKey: agentPublic
  })
  return { hello, server, keys, identity, session: established.session, transcript: established.transcriptHash }
}

test('handshake key derivation, nonce construction and control record are exact', async () => {
  const { keys, session } = await fixture()
  const payload = utf8(JSON.stringify({ type: 'list-displays' }))
  const got = await session.encryptControl(payload)
  const expected = await encryptRaw(keys.controlC2A, LANE_CONTROL, 0, concatBytes(new Uint8Array([KIND_CONTROL]), payload))
  assert.deepEqual(got, expected)
  assert.deepEqual(got.slice(0, 12), nonce(LANE_CONTROL, 0))
})

test('server key confirmation verifies exact ASCII-prefix signature and transcript', async () => {
  const { keys, session, transcript } = await fixture()
  const payload = utf8(JSON.stringify({
    type: 'server-auth',
    transcript_hash: bytesToHex(transcript),
    sig: b64urlEncode(ed25519.sign(concatBytes(utf8('distance-e2e-server-auth-v1'), transcript), agentSecret))
  }))
  session.verifyServerAuthPayload(payload)
  const envelope = await encryptRaw(keys.controlA2C, LANE_CONTROL, 0, concatBytes(new Uint8Array([KIND_CONTROL]), payload))
  const decrypted = await session.decryptControl(envelope)
  assert.equal(new TextDecoder().decode(decrypted.payload), new TextDecoder().decode(payload))
})

test('wrong transcript in server-auth fails verification', async () => {
  const { session, transcript } = await fixture()
  const wrong = transcript.slice()
  wrong[0] ^= 1
  const payload = utf8(JSON.stringify({
    type: 'server-auth',
    transcript_hash: bytesToHex(transcript),
    sig: b64urlEncode(ed25519.sign(concatBytes(utf8('distance-e2e-server-auth-v1'), wrong), agentSecret))
  }))
  assert.throws(() => session.verifyServerAuthPayload(payload), E2EAuthenticationError)
})

test('video record decrypts with lane one key and exact big-endian nonce', async () => {
  const { keys, session } = await fixture()
  const record = serializeVideoRecord({ flags: 1, timestampMs: 1234, data: new Uint8Array([0, 0, 0, 1, 0x65]) })
  const envelope = await encryptRaw(keys.videoA2C, LANE_VIDEO, 0, concatBytes(new Uint8Array([KIND_VIDEO]), record))
  const got = await session.decryptVideo(envelope, false)
  assert.equal(got.kind, KIND_VIDEO)
  assert.deepEqual(got.payload, record)
  assert.deepEqual(envelope.slice(0, 12), nonce(LANE_VIDEO, 0))
})

test('reordered unreliable video fragments are accepted and replay is rejected', async () => {
  const { keys, session } = await fixture()
  const make = counter => encryptRaw(keys.videoA2C, LANE_VIDEO, counter, concatBytes(new Uint8Array([KIND_VIDEO_FRAGMENT]), new Uint8Array(21).fill(counter + 1)))
  const one = await make(1)
  const zero = await make(0)
  assert.equal((await session.decryptVideo(one, true)).counter, 1n)
  assert.equal((await session.decryptVideo(zero, true)).counter, 0n)
  await assert.rejects(session.decryptVideo(one, true), E2EAuthenticationError)
})

test('direct client with empty host_id accepts an enrolled agent host_id', async () => {
  const directFields = { ...fields, hostId: '' }
  const hello = createClientHello(directFields, randomQueue([clientX, clientNonce]))
  const server = utf8(JSON.stringify({
    type: 'server-hello',
    version: 'distance-e2e-v1',
    agent_device_id: deviceIdForPublicKey(agentPublic),
    host_id: 'host_enrolled',
    client_session_id: directFields.clientSessionId,
    attempt_id: directFields.attemptId,
    server_nonce: b64urlEncode(serverNonce),
    x25519_server: b64urlEncode(x25519.getPublicKey(serverX))
  }))
  const established = await establishClientE2E(hello, directFields, server, pairingKey.slice(), {
    deviceId: deviceIdForPublicKey(agentPublic),
    publicKey: agentPublic
  })
  assert.equal(established.serverHello.hostId, 'host_enrolled')
})

test('relay client rejects a different host_id', async () => {
  const hello = createClientHello(fields, randomQueue([clientX, clientNonce]))
  const bad = utf8(JSON.stringify({
    type: 'server-hello',
    version: 'distance-e2e-v1',
    agent_device_id: deviceIdForPublicKey(agentPublic),
    host_id: 'host_other',
    client_session_id: fields.clientSessionId,
    attempt_id: fields.attemptId,
    server_nonce: b64urlEncode(serverNonce),
    x25519_server: b64urlEncode(x25519.getPublicKey(serverX))
  }))
  await assert.rejects(establishClientE2E(hello, fields, bad, pairingKey.slice(), {
    deviceId: deviceIdForPublicKey(agentPublic),
    publicKey: agentPublic
  }), E2EAuthenticationError)
})

test('low-order X25519 public key is rejected before traffic keys are derived', async () => {
  const hello = createClientHello(fields, randomQueue([clientX, clientNonce]))
  const bad = utf8(JSON.stringify({
    type: 'server-hello',
    version: 'distance-e2e-v1',
    agent_device_id: deviceIdForPublicKey(agentPublic),
    host_id: fields.hostId,
    client_session_id: fields.clientSessionId,
    attempt_id: fields.attemptId,
    server_nonce: b64urlEncode(serverNonce),
    x25519_server: b64urlEncode(new Uint8Array(32))
  }))
  await assert.rejects(establishClientE2E(hello, fields, bad, pairingKey.slice(), { deviceId: deviceIdForPublicKey(agentPublic), publicKey: agentPublic }), E2EAuthenticationError)
})

test('u32be stream framing round-trips exact records', () => {
  const first = new Uint8Array([1, 2, 3])
  const second = new Uint8Array([4, 5])
  const wire = concatBytes(frameStreamRecord(first), frameStreamRecord(second))
  assert.deepEqual(wire.slice(0, 4), u32be(3))
  const parser = new StreamFrameParser()
  assert.deepEqual(parser.push(wire.slice(0, 3)), [])
  assert.deepEqual(parser.push(wire.slice(3)), [first, second])
})

test('WebRTC fragment reassembly handles reordering and reconstructs one video record', () => {
  const au = new Uint8Array(1500).map((_, i) => i & 0xff)
  const parts = [au.slice(0, 1024), au.slice(1024)]
  const fragment = (index) => {
    const out = new Uint8Array(21 + parts[index].length)
    const view = new DataView(out.buffer)
    view.setUint32(0, 7, false)
    view.setUint16(4, index, false)
    view.setUint16(6, 2, false)
    view.setUint8(8, 1)
    view.setBigUint64(9, 42n, false)
    view.setUint32(17, au.length, false)
    out.set(parts[index], 21)
    return out
  }
  const r = new VideoFragmentReassembler()
  assert.deepEqual(r.push(fragment(1), 100), [])
  const complete = r.push(fragment(0), 101)
  assert.equal(complete.length, 1)
  assert.equal(complete[0].flags, 1)
  assert.equal(complete[0].timestampMs, 42)
  assert.deepEqual(complete[0].data, au)
  assert.throws(() => {
    const bad = fragment(0)
    new DataView(bad.buffer).setUint32(17, 4 * 1024 * 1024 + 1, false)
    r.push(bad, 102)
  })
})

test('unreliable replay window stays bounded and expires positions behind the window', async () => {
  const { ReplayWindow, E2EReplayError } = await import('../src/e2e.ts')
  const window = new ReplayWindow(4)
  for (let counter = 0n; counter <= 10n; counter++) window.mark(counter)
  assert.equal(window.wouldAccept(10n), false, 'the newest position is already seen')
  assert.equal(window.wouldAccept(6n), false, 'positions behind the window expire')
  assert.equal(window.bitmap.toString(2).length <= 4, true, 'the bitmap does not grow with session length')
  const sparse = new ReplayWindow(4)
  sparse.mark(0n)
  sparse.mark(4n)
  assert.equal(sparse.wouldAccept(1n), true, 'an in-window gap is still acceptable')
  assert.equal(sparse.wouldAccept(0n), false, 'an in-window duplicate is rejected')

  const { keys, session } = await fixture()
  const fragmentPayload = concatBytes(new Uint8Array([KIND_VIDEO_FRAGMENT]), new Uint8Array(21).fill(1))
  const envelope = await encryptRaw(keys.videoA2C, LANE_VIDEO, 0, fragmentPayload)
  await session.decryptVideo(envelope, true)
  await assert.rejects(session.decryptVideo(envelope, true), E2EReplayError)
})
