import type { ConnectionConfig } from './types'
import { normalizeFingerprint } from './transport'

const STORAGE_KEY = 'distance-connections'
const HISTORY_KEY = 'distance-history'

export const DEFAULT_PORT = 52020
export const DEFAULT_AUTH_PORT = 52021
export const DEFAULT_SECURE_AUTH_PORT = 52022

// How many rotated fingerprints to keep per connection. The agent rotates when
// fewer than 7 days remain on a 14-day cert, so a handful covers any realistic
// gap between client sessions.
const MAX_FINGERPRINTS = 4

// Viewer tokens were never persisted and pairing has removed them entirely.
// Older clients stored one with the host, so it is scrubbed from storage on
// load and stripped defensively on every save.
function withoutToken(conn: ConnectionConfig): ConnectionConfig {
  const copy: Record<string, unknown> = { ...conn }
  delete copy.token
  return copy as unknown as ConnectionConfig
}

export function loadConnections(): ConnectionConfig[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) return []
    const conns = parsed.filter((c): c is ConnectionConfig => !!c && typeof c === 'object')
    if (conns.some(c => 'token' in c)) saveConnections(conns)
    return conns.map(withoutToken)
  } catch {
    return []
  }
}

export function saveConnections(conns: ConnectionConfig[]): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(conns.map(withoutToken)))
}

export interface AppendResult {
  changed: boolean
  fingerprints: string[]
}

/**
 * Append a fingerprint to a stored connection, newest first, deduped and capped.
 * Used for the connect-time push and for mid-stream rotation broadcasts.
 */
export function appendFingerprint(id: string, fingerprint: string): AppendResult {
  const normalized = normalizeFingerprint(fingerprint)
  const conns = loadConnections()
  const conn = conns.find(c => c.id === id)
  if (!conn) return { changed: false, fingerprints: [] }

  const existing = (conn.fingerprints ?? []).map(normalizeFingerprint).filter(fp => fp.length > 0)
  if (existing[0] === normalized) return { changed: false, fingerprints: existing }

  const next = [normalized, ...existing.filter(fp => fp !== normalized)].slice(0, MAX_FINGERPRINTS)
  conn.fingerprints = next
  saveConnections(conns)
  return { changed: true, fingerprints: next }
}

// Split a pasted endpoint into host and port. IPv6 needs brackets for the
// port to be unambiguous; bare IPv6 (several colons, no brackets) is left as a host.
export function splitHostPort(value: string): { host: string, port?: string } {
  const clean = value.trim().replace(/^https?:\/\//, '').replace(/\/$/, '')
  const bracketed = clean.match(/^(\[[^\]]+\]):(\d{1,5})$/)
  if (bracketed) return { host: bracketed[1], port: bracketed[2] }
  const plain = clean.match(/^([^:]+):(\d{1,5})$/)
  if (plain) return { host: plain[1], port: plain[2] }
  return { host: clean }
}

export function endpoint(conn: ConnectionConfig): string {
  const direct = conn.host ? (conn.port === DEFAULT_PORT ? conn.host : `${conn.host}:${conn.port}`) : ''
  if (conn.relayHostId) return direct ? `relay · ${direct}` : 'relay'
  return direct
}

// When each connection last connected or failed, for the home cards.
// Timestamps only.
export interface Seen { ok?: number, failed?: number }

export function loadHistory(): Record<string, Seen> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '{}')
    return parsed && typeof parsed === 'object' ? parsed as Record<string, Seen> : {}
  } catch {
    return {}
  }
}

export function recordOutcome(id: string, ok: boolean, now = Date.now()): void {
  const history = loadHistory()
  history[id] = { ...history[id], [ok ? 'ok' : 'failed']: now }
  localStorage.setItem(HISTORY_KEY, JSON.stringify(history))
}

export function forgetHistory(id: string): void {
  const history = loadHistory()
  delete history[id]
  localStorage.setItem(HISTORY_KEY, JSON.stringify(history))
}

export function ago(then: number, now = Date.now()): string {
  const min = Math.floor((now - then) / 60_000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.floor(h / 24)
  if (d < 2) return 'yesterday'
  if (d < 14) return `${d} days ago`
  if (d < 60) return `${Math.floor(d / 7)} weeks ago`
  return new Date(then).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

export function lastFailed(seen: Seen | undefined): boolean {
  return !!seen?.failed && (!seen.ok || seen.failed > seen.ok)
}

export function describeSeen(seen: Seen | undefined, now = Date.now()): string {
  if (lastFailed(seen)) return `Couldn\u2019t connect ${ago(seen!.failed!, now)}`
  return seen?.ok ? ago(seen.ok, now) : 'Never connected'
}

// The same, for the right edge of a result row.
export function shortSeen(seen: Seen | undefined, now = Date.now()): string {
  if (lastFailed(seen)) return 'couldn\u2019t connect'
  return seen?.ok ? ago(seen.ok, now) : 'never'
}

// The last frame of each computer seen in this page session. Memory only: a
// picture of a remote screen is never written to storage.
export const thumbnails = new Map<string, string>()
