import { bufferBytes } from './encoding'
import { IndexedDbIdentityBacking, type IdentityBacking } from './identity'

const PREFIX = 'ws-session-key:'

// The symmetric pairing secret is stored as a non-extractable HKDF CryptoKey
// in IndexedDB, beside the non-extractable identity key. It never enters
// localStorage; only public pairing metadata lives there.
export async function saveSessionKey(connectionId: string, keyBytes: Uint8Array, backing: IdentityBacking = new IndexedDbIdentityBacking()): Promise<CryptoKey> {
  const key = await globalThis.crypto.subtle.importKey('raw', bufferBytes(keyBytes), 'HKDF', false, ['deriveKey'])
  await backing.set(PREFIX + connectionId, key)
  keyBytes.fill(0)
  return key
}

export async function loadSessionKey(connectionId: string, backing: IdentityBacking = new IndexedDbIdentityBacking()): Promise<CryptoKey | undefined> {
  const key = await backing.get(PREFIX + connectionId)
  return key instanceof CryptoKey ? key : undefined
}

export async function deleteSessionKey(connectionId: string, backing: IdentityBacking = new IndexedDbIdentityBacking()): Promise<void> {
  await backing.delete?.(PREFIX + connectionId)
}
