// Control protocol shared with distancedesktop/agent. In relay protocol v1 every
// message is one complete JSON object inside a distance-e2e-v1 control record.

export interface ConnectionConfig {
  id: string
  name: string
  host: string
  port: number
  // SHA-256 whole-certificate hashes (hex) passed to WebTransport. Pairing
  // also stores the agent SPKI hash for protocol authentication, but that
  // value is distinct and is never usable as a WebTransport certificate pin.
  // Empty until pairing completes (or when trustedCert is set for proxies).
  fingerprints: string[]
  // Pairing/API and WebSocket TCP port. Self-signed agents use plaintext HTTP/WS
  // on 52021 with distance-e2e-v1 encryption; CA-trusted agents use HTTPS/WSS
  // on 52022. WebTransport itself remains on `port` (UDP 52020 by default).
  authPort?: number
  // Agent is behind a reverse proxy or serves a publicly trusted cert
  // (agent run with --cert/--key). Trusted certs use HTTPS/WSS; self-signed
  // agents use plaintext HTTP/WS plus pairing-key session encryption.
  trustedCert?: boolean
  // Relay-mediated host identity when this computer is selected from a relay
  // host list. `host` remains an optional direct/LAN fallback endpoint.
  relayHostId?: string
}

export interface DisplayInfo {
  id: number
  width: number
  height: number
  x: number
  y: number
  refresh_rate: number
}

// Remote input is injected by the agent only for the active stream owner.
export type InputMessage =
  | { type: 'input'; kind: 'mouse'; dx: number; dy: number; buttons: number }
  | { type: 'input'; kind: 'mousedown'; button: number }
  | { type: 'input'; kind: 'mouseup'; button: number }
  | { type: 'input'; kind: 'wheel'; dx: number; dy: number }
  | { type: 'input'; kind: 'key'; code: string; down: boolean }
  | { type: 'input'; kind: 'touch'; id: number; x: number; y: number; phase: 'start' | 'move' | 'end' }

// Client -> Server. `codec` and `bitrate` are accepted by the agent's `start`
// handler even though AGENTS.md documents only display_id/fps. The client
// sends `bitrate` in bits per second, and omits it to leave the rate to the agent.
export type ClientMessage =
  | { type: 'list-displays' }
  | { type: 'start'; display_id: number; fps?: number; codec?: string; bitrate?: number }
  | { type: 'stop' }
  | InputMessage

// Server -> Client.
// - `fingerprint-refresh` is pushed unconditionally on connect when the agent
//   runs its own cert manager, and broadcast on rotation (rotation only reaches
//   sessions subscribed to a live stream).
// - `displays` also arrives unsolicited right after the connect-time
//   fingerprint, before any `list-displays` request.
// - `stream-ended` means the agent's stream itself ended; the WebTransport
//   session is still alive. Transport drops are reported to the UI as the
//   client-internal `transport-closed` instead.
// - `pong` is NOT IMPLEMENTED SERVER-SIDE: session.go has no `ping` case, so a
//   ping is answered with {"type":"error","message":"unknown type: ping"}.
export type ServerMessage =
  | { type: 'displays'; displays: DisplayInfo[] }
  | { type: 'started'; width: number; height: number; codec: string }
  | { type: 'stopped' }
  | { type: 'stream-ended' }
  | { type: 'error'; message: string }
  | { type: 'fingerprint-refresh'; algorithm: string; fingerprint: string }
  | { type: 'pong'; t: number }

export type ControlMessage = ServerMessage | { type: 'transport-closed' }

// Connect payload as encoded in a QR / paste blob by the agent's web UI.
export interface ConnectPayload {
  host: string
  port?: number
  fingerprint: string
  label?: string
}

export type ConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'streaming'
