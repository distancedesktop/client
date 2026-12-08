import { IndexedDbIdentityBacking, type IdentityBacking } from './identity'

const PREFIX = 'ws-session-key:'

interface StoredRawSessionKey {
  kind: 'distance-e2e-session-key-v1'
  bytes: Uint8Array
}

// distance-e2e-v1 concatenates x25519_shared || pairing_session_key before
// HKDF extraction. WebCrypto HKDF cannot concatenate an additional secret in
// front of a non-extractable key's internal IKM, so the v1 construction is
// impossible to implement from the old non-extractable CryptoKey. Browser
// structured-clone private storage is therefore used for a raw 32-byte copy.
// This is a deliberate browser-platform limitation, documented in README.md;
// the Ed25519 identity private key remains non-extractable. Values written by
// older clients as non-extractable HKDF keys deliberately do not migrate:
// those pairings must be repeated.
export async function saveSessionKey(connectionId: string, keyBytes: Uint8Array, backing: IdentityBacking = new IndexedDbIdentityBacking()): Promise<Uint8Array> {
  if (keyBytes.length !== 32) throw new Error('pairing session key must be 32 bytes')
  const stored = new Uint8Array(keyBytes)
  await backing.set(PREFIX + connectionId, { kind: 'distance-e2e-session-key-v1', bytes: stored } satisfies StoredRawSessionKey)
  keyBytes.fill(0)
  return stored
}

export async function loadSessionKey(connectionId: string, backing: IdentityBacking = new IndexedDbIdentityBacking()): Promise<Uint8Array | undefined> {
  const value = await backing.get(PREFIX + connectionId) as StoredRawSessionKey | undefined
  if (value?.kind !== 'distance-e2e-session-key-v1' || !(value.bytes instanceof Uint8Array) || value.bytes.length !== 32) return undefined
  return new Uint8Array(value.bytes)
}

export async function deleteSessionKey(connectionId: string, backing: IdentityBacking = new IndexedDbIdentityBacking()): Promise<void> {
  await backing.delete?.(PREFIX + connectionId)
}
