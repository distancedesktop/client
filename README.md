# client

Browser viewer for [Distance](https://github.com/distancedesktop/agent),
implementing the client side of **Distance Relay Protocol v1**. The client is
vanilla TypeScript built with Vite: no Electron shell, framework, or
relay-hosted application code is required.

The v1 session protocol is `distance-e2e-v1` on every application transport.
Pairing remains the only application authorization mechanism. The relay is used
for discovery, signaling, WebRTC coordination, and optional forwarding; it does
not receive pairing keys, plaintext input, plaintext control messages, or video
plaintext.

## Usage

```bash
npm install
npm run dev        # dev server on :5173
npm run build      # static bundle in dist/
npm run typecheck  # TypeScript without emit
npm test           # Node protocol and regression tests
```

Serve `dist/` from a static host controlled independently of the relay. This
supply-chain boundary is required for the relay trust model: a relay-hosted
browser client could modify the end-to-end encryption code. WebCrypto requires a
secure context (`https://` or `localhost`).

## Relay mode

Open **Settings** and enter:

- relay base URL, for example `https://relay.example`;
- a relay access token issued by the deployment.

The client calls `GET /v1/hosts` with `Authorization: Bearer <token>` and uses
the returned list only as a reachability/discovery statement. When adding a
computer, choose **Relay** and select an online host. The host list never
authorizes access by itself.

First-connect pairing uses the same six-digit SPAKE2 exchange as direct pairing,
but the client posts the opaque pairing bodies to:

```text
POST /v1/hosts/{host_id}/pair/v1/start
POST /v1/hosts/{host_id}/pair/v1/finish
```

The relay proxies those bodies without needing to understand them. The six-digit
code itself is never transmitted or stored.

For an already paired relay host, the client opens authenticated WSS signaling
at `/v1/signal`, sends the first-message `auth`, waits for `auth-ok`, sends a
`connect` intent, and races candidates in the array order returned by the relay.
It uses the first two unattempted candidates concurrently, honors
`budgets_ms` (`ws` also covers `wss`), reports `transport`, `e2e-auth`, and
`forbidden` failures with `failure-report`, temporarily suppresses repeatedly
failing candidates, and sends `connect-complete` only after:

1. the transport and channels are ready;
2. the `distance-e2e-v1` handshake and mutual key confirmation complete; and
3. the agent acknowledges the first application control message,
   `select-attempt`, with `selected`.

A lost selection acknowledgement is ambiguous, so the client closes that attempt
and starts a fresh connect intent rather than selecting a sibling under the old
`client_session_id`. Relayed WT and WSS tokens are sent only in the in-band
`relay-auth` routing prelude, never in URLs or browser headers. User-initiated
closure sends `session-close` when signaling is still available.

A relay connection can include an optional direct LAN fallback address in the
computer dialog. If relay setup is unavailable and the device was already
paired, the client can connect directly on that LAN endpoint. Direct fallback
still reruns the full v1 end-to-end handshake; there is no plaintext or
ticket-only downgrade path.

## Direct/LAN mode

Choose **Direct / LAN** and enter the agent address. Direct operation remains
supported for previously paired agents when no relay is configured or the relay
is unreachable. The client races direct WebTransport (`https://host:52020/wt`)
against the direct WebSocket endpoint when both are available:

- self-signed/pinning agents use plaintext HTTP pairing and `ws://` on `52021`,
  with all application data protected by `distance-e2e-v1`;
- CA-trusted agents use HTTPS/WSS on `52022`;
- the self-signed WebTransport certificate hash learned during pairing is used
  only for browser `serverCertificateHashes` availability, not as the
  end-to-end trust root.

An HTTPS-hosted browser client cannot open plaintext `ws://` to a non-loopback
agent because browsers enforce mixed-content rules. Use a CA-trusted agent
certificate, an HTTPS relay path, localhost development, or a desktop runtime in
that deployment.

## `distance-e2e-v1`

Every candidate performs the v1 handshake before application traffic:

- plaintext `client-hello` and `server-hello` JSON;
- fresh per-attempt X25519 keys, with low-order/all-zero results rejected;
- transcript hash over the exact framed hello payload bytes;
- HKDF-SHA-256 over `x25519_shared || pairing_session_key`, using the
  transcript hash as salt;
- separate AES-256-GCM lane keys for client-to-agent control,
  agent-to-client control, and agent-to-client video;
- nonces `u32be lane_id || u64be counter` and the specified associated-data
  string;
- encrypted `client-auth` and `server-auth` Ed25519 transcript signatures
  before any application data;
- exact-next counters on reliable lanes and a sliding replay window on
  unreliable WebRTC video;
- kind-4 end-of-lane records and lane counter/block limits.

WT control uses u32be-framed messages on one client-initiated bidirectional
stream. WT video uses agent-initiated unidirectional streams. WS/WSS handshake
messages are text messages and encrypted records are binary messages sharing one
socket. WebRTC uses negotiated data channels `control` (id 0, ordered/reliable)
and `video` (id 1, unordered/`maxRetransmits: 0`); video uses the specified
≤1024-byte fragment format, rejects declared access units over 4 MiB, discards
incomplete frames safely, reassembles complete records for WebCodecs, and sends
`request-keyframe` when the decoder is waiting for a keyframe.

## Pairing storage and a browser limitation

The pairing exchange stores the agent's Ed25519 public key and certificate pin
as public metadata. The client's long-term Ed25519 private identity key remains
a non-extractable WebCrypto key in IndexedDB.

`distance-e2e-v1` intentionally concatenates raw secrets as
`x25519_shared || pairing_session_key` before HKDF extraction. WebCrypto cannot
concatenate additional input key material in front of the internal bytes of a
non-extractable HKDF `CryptoKey`. A conforming pure-browser client therefore
cannot use the older non-extractable pairing-session key object for this
construction. The v1 client deliberately stores the raw 32-byte pairing session
key in IndexedDB/private browser storage instead. This is a browser-platform
limitation of the specified key schedule, not a different HKDF construction.
The raw key never enters localStorage and the in-memory caller copy is erased
after pairing and after each connect attempt.

Pairings created before this storage format contain only the old
non-extractable HKDF key and cannot be migrated without breaking the specified
construction. They are rejected and the user is asked to pair again.

## Application/video protocol

After authentication, kind-1 control records carry exactly one complete JSON
object: `displays`, `start`, `stop`, `stream-ended`, input events, errors, and
session-setup messages such as `select-attempt`/`selected`.

Reliable video lanes carry the existing complete access-unit record:

| Bytes | Description |
|-------|-------------|
| 1 | flags; bit 0 marks an IDR/keyframe |
| 8 | timestamp in milliseconds since stream start, unsigned big-endian |
| 4 | payload length in bytes, unsigned big-endian |
| N | one complete H.264 access unit in Annex B format |

The client assembles each record before converting Annex B to AVCC for
WebCodecs. Streams can be joined mid-GOP; pre-keyframe access units are dropped
and a keyframe request is sent when possible.

## Tests

The Node test suite includes machine-checkable v1 handshake/record coverage:
key derivation, nonce construction, a control record, a video record, reordered
unreliable video fragments and replay rejection, stream framing, low-order
X25519 rejection, wrong-transcript authentication failure, WebRTC fragment
reassembly, relay pairing proxy behavior, candidate-plan ordering/budgets,
candidate suppression, and raw session-key migration behavior.

Run all tests with Node 24+:

```bash
node --test tests/*.test.mjs
```

## Requirements

A browser with WebCrypto, Ed25519 WebCrypto support, and WebCodecs.
WebTransport and WebRTC are optional candidate transports; WS/WSS remains the
baseline fallback.

| Browser | Notes |
|---------|-------|
| Chrome / Edge | WebTransport, WebRTC, WebCodecs |
| Firefox | WebTransport 114+, WebRTC, WebCodecs |
| Safari | WebTransport 26.4+, WebRTC, WebCodecs |
