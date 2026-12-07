const PAIRINGS_KEY = 'distance-pairings-v1'

export interface PairedAgent {
  agentDeviceId: string
  // Raw ed25519 public keys and certificate pins are public data. They are
  // stored as base64url/hex; private identity keys never enter localStorage.
  // SPKI and certificateSha256 are sealed at pairing, covered by auth signatures,
  // and the certificate hash is consumed by WebTransport.
  agentPublicKey: string
  spkiSha256: string
  certificateSha256: string
  clientName: string
  pairedAt: number
  lastSeen?: number
  // Version 1 means the pairing-derived WebSocket session key is expected in
  // non-extractable IndexedDB storage. Pairings written before that key existed
  // must be repeated; plaintext transport cannot fall back to unencrypted media.
  sessionKeyVersion?: number
}

export interface PairingStore {
  get(connectionId: string): PairedAgent | undefined
  set(connectionId: string, pairing: PairedAgent): void
  delete(connectionId: string): void
}

export class LocalStoragePairingStore implements PairingStore {
  get(connectionId: string): PairedAgent | undefined {
    return readAll()[connectionId]
  }

  set(connectionId: string, pairing: PairedAgent): void {
    const all = readAll()
    all[connectionId] = pairing
    localStorage.setItem(PAIRINGS_KEY, JSON.stringify(all))
  }

  delete(connectionId: string): void {
    const all = readAll()
    delete all[connectionId]
    localStorage.setItem(PAIRINGS_KEY, JSON.stringify(all))
  }
}

export class MemoryPairingStore implements PairingStore {
  private values = new Map<string, PairedAgent>()
  get(connectionId: string): PairedAgent | undefined {
    return this.values.get(connectionId)
  }
  set(connectionId: string, pairing: PairedAgent): void {
    this.values.set(connectionId, pairing)
  }
  delete(connectionId: string): void {
    this.values.delete(connectionId)
  }
}

function readAll(): Record<string, PairedAgent> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(PAIRINGS_KEY) ?? '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, PairedAgent>
  } catch {
    return {}
  }
}
