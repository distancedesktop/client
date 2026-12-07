import { sha256 } from '@noble/hashes/sha256'
import { bufferBytes, bytesToHex } from './encoding'

export interface IdentityKeyMaterial {
  privateKey: CryptoKey
  publicKey: Uint8Array
  deviceId: string
}

export interface IdentityBacking {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete?(key: string): Promise<void>
}

const DB_NAME = 'distance-client-crypto'
const STORE = 'identity'
const KEY = 'ed25519-v1'

// Non-extractable WebCrypto keys are structured-cloneable into IndexedDB in
// browsers that support Ed25519. That is the browser-viewer storage required
// by the pairing spec; this pure-web client has no OS-keychain API.
export async function loadIdentity(backing: IdentityBacking = new IndexedDbIdentityBacking()): Promise<IdentityKeyMaterial> {
  const existing = await backing.get(KEY) as { privateKey?: CryptoKey, publicKey?: CryptoKey } | undefined
  if (existing?.privateKey && existing.publicKey) return materialize(existing.privateKey, existing.publicKey)

  if (!globalThis.crypto?.subtle) throw new Error('WebCrypto is not available in this browser')
  let keys: CryptoKeyPair
  try {
    keys = await globalThis.crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']) as CryptoKeyPair
  } catch {
    throw new Error('This browser does not support non-extractable Ed25519 keys')
  }
  await backing.set(KEY, { privateKey: keys.privateKey, publicKey: keys.publicKey })
  return materialize(keys.privateKey, keys.publicKey)
}

async function materialize(privateKey: CryptoKey, publicKey: CryptoKey): Promise<IdentityKeyMaterial> {
  const raw = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', publicKey))
  return { privateKey, publicKey: raw, deviceId: deviceIdForPublicKey(raw) }
}

export function deviceIdForPublicKey(publicKey: Uint8Array): string {
  return bytesToHex(sha256(publicKey).slice(0, 16))
}

export async function signIdentity(identity: IdentityKeyMaterial, message: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.sign({ name: 'Ed25519' }, identity.privateKey, bufferBytes(message)))
}

export class IndexedDbIdentityBacking implements IdentityBacking {
  private dbPromise: Promise<IDBDatabase> | null = null

  async get(key: string): Promise<unknown> {
    const db = await this.open()
    return new Promise((resolve, reject) => {
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(key)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
  }

  async set(key: string, value: unknown): Promise<void> {
    const db = await this.open()
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite')
      tx.objectStore(STORE).put(value, key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  }

  async delete(key: string): Promise<void> {
    const db = await this.open()
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite')
      tx.objectStore(STORE).delete(key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  }

  private open(): Promise<IDBDatabase> {
    this.dbPromise ??= new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => req.result.createObjectStore(STORE)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    return this.dbPromise
  }
}

export class MemoryIdentityBacking implements IdentityBacking {
  private values = new Map<string, unknown>()
  async get(key: string): Promise<unknown> {
    return this.values.get(key)
  }
  async set(key: string, value: unknown): Promise<void> {
    this.values.set(key, value)
  }
  async delete(key: string): Promise<void> {
    this.values.delete(key)
  }
}
