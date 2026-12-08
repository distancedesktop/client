import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  }
})

const { connectionEndpointChanged, relayTargetChanged, resetPairingForRelayTargetChange } = await import('../src/connection-update.ts')
const { MemoryPairingStore } = await import('../src/pairing/store.ts')
const { MemoryIdentityBacking } = await import('../src/pairing/identity.ts')
const { loadSessionKey, saveSessionKey } = await import('../src/pairing/session-key.ts')

function config(relayHostId, extra = {}) {
  return {
    id: 'conn-1', name: 'computer', host: '192.0.2.10', port: 52020,
    fingerprints: [], relayHostId, ...extra
  }
}

test('a change between two relay host IDs is a target and endpoint change', () => {
  assert.equal(relayTargetChanged(config('host-a'), config('host-b')), true)
  assert.equal(connectionEndpointChanged(config('host-a'), config('host-b')), true)
})

test('direct path changes and partial relay IDs do not count as relay target changes', () => {
  assert.equal(relayTargetChanged(config('host-a'), config(undefined)), false)
  assert.equal(relayTargetChanged(config(undefined), config('host-b')), false)
  assert.equal(relayTargetChanged(config('host-a'), config('host-a')), false)
  assert.equal(relayTargetChanged(config(undefined, { host: '192.0.2.10' }), config(undefined, { host: '192.0.2.11' })), false)
  assert.equal(connectionEndpointChanged(config('host-a'), config(undefined)), true, 'relay to direct is still a session endpoint change')
  assert.equal(connectionEndpointChanged(config(undefined), config('host-b')), true, 'direct to relay is still a session endpoint change')
})

test('direct host moves remain endpoint changes without resetting pairing', async () => {
  const store = new MemoryPairingStore()
  const backing = new MemoryIdentityBacking()
  const before = config(undefined, { host: '192.0.2.10' })
  const after = config(undefined, { host: '192.0.2.11' })
  store.set(before.id, pairing())
  const key = new Uint8Array(32).fill(7)
  await saveSessionKey(before.id, key, backing)

  assert.equal(connectionEndpointChanged(before, after), true)
  assert.equal(await resetPairingForRelayTargetChange(before, after, store, backing), false)
  assert.ok(store.get(before.id), 'direct host moves keep pairing')
  assert.ok(await loadSessionKey(before.id, backing), 'direct host moves keep the v1 session key')
})

test('changing relay host IDs deletes pairing and the v1 session key but not the fallback endpoint', async () => {
  const store = new MemoryPairingStore()
  const backing = new MemoryIdentityBacking()
  const before = config('host-a')
  const after = config('host-b')
  store.set(before.id, pairing())
  const key = new Uint8Array(32).fill(9)
  await saveSessionKey(before.id, key, backing)

  assert.equal(await resetPairingForRelayTargetChange(before, after, store, backing), true)
  assert.equal(store.get(before.id), undefined)
  assert.equal(await loadSessionKey(before.id, backing), undefined)
  assert.equal(after.host, before.host, 'the direct fallback field is deliberately unchanged')
})

function pairing() {
  return {
    agentDeviceId: 'agent', agentPublicKey: 'pk', spkiSha256: 'spki', certificateSha256: 'cert',
    clientName: 'browser', pairedAt: 1, sessionKeyVersion: 1
  }
}
