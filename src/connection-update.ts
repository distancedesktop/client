import type { ConnectionConfig } from './types'
import { LocalStoragePairingStore, type PairingStore } from './pairing/store'
import { deleteSessionKey } from './pairing/session-key'
import { IndexedDbIdentityBacking, type IdentityBacking } from './pairing/identity'

// A relay host ID is the stable identity of the selected target. Unlike a LAN
// address, changing it means the user chose a different agent even when the
// saved direct fallback address is unchanged.
export function relayTargetChanged(prev: ConnectionConfig, next: ConnectionConfig): boolean {
  return !!prev.relayHostId && !!next.relayHostId && prev.relayHostId !== next.relayHostId
}

export function connectionEndpointChanged(prev: ConnectionConfig, next: ConnectionConfig): boolean {
  return (prev.relayHostId ?? '') !== (next.relayHostId ?? '') || prev.host !== next.host || prev.port !== next.port ||
    !!prev.trustedCert !== !!next.trustedCert || (prev.authPort ?? 52022) !== (next.authPort ?? 52022) ||
    prev.fingerprints.join() !== next.fingerprints.join()
}

export async function resetPairingForRelayTargetChange(
  prev: ConnectionConfig,
  next: ConnectionConfig,
  pairingStore: PairingStore = new LocalStoragePairingStore(),
  backing: IdentityBacking = new IndexedDbIdentityBacking()
): Promise<boolean> {
  if (!relayTargetChanged(prev, next)) return false
  pairingStore.delete(next.id)
  await deleteSessionKey(next.id, backing)
  return true
}
