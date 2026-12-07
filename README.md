# client

Web viewer for [Distance](https://github.com/distancedesktop/agent) — connects to
a Distance agent over an encrypted WebSocket transport, opportunistically
upgrades to WebTransport, and decodes its H.264 stream in the browser.

No Electron, no framework: vanilla TypeScript built with Vite.

## Usage

```bash
npm install
npm run dev      # dev server on :5173
npm run build    # static bundle in dist/
```

Serve `dist/` from any static host. WebCrypto requires a secure context, so use
`https://` or `localhost`; a desktop shell can provide that context without a
public HTTPS deployment. An HTTPS-hosted client cannot use plaintext HTTP/WS to
a non-loopback self-signed agent because browsers enforce mixed-content rules;
that deployment needs a CA-trusted agent certificate. An HTTP-served or desktop
client can use the plaintext pairing-key-encrypted transport.

Add a connection with only the agent's host or IP. The WebTransport upgrade
port defaults to `52020`; plaintext pairing and encrypted WebSocket use `52021`
for self-signed agents, while trusted agents use HTTPS/WSS on `52022`.

On the first connect the client asks for the six-digit code printed by
`distance-agent pair`. The code is the password for a SPAKE2 exchange and is
never sent directly or stored. Pairing stores the agent's Ed25519 public key
and pinned certificate hash; the client's long-term Ed25519 private key is a
non-extractable WebCrypto key in IndexedDB. Pairing also derives a session key,
stored as a non-extractable HKDF key, which encrypts and authenticates the
WebSocket transport with per-session AES-256-GCM keys.

The client connects first with `ws://` for a self-signed agent or `wss://` for a
CA-trusted agent. The agent's encrypted handshake response carries a single-use
WebTransport ticket, its URL and (for a self-signed cert) its certificate pin.
If browser WebTransport and UDP are available the client upgrades and then
retires the WebSocket; otherwise it keeps using the encrypted WebSocket. If the
agent does not recognize the device or its pairing key, the client shows **Pair
again**. Viewer tokens saved by older clients are scrubbed from local storage on
the next load.

Once connected, the client streams the agent's first display straight away;
the toolbar's display picker switches displays, and the ⋯ menu holds input
toggles, shortcuts, stats and per-session settings. Frame rate and bitrate are
only sent with `start`, so changing them restarts the stream. **Settings** (the
gear on the home screen) are defaults for new sessions, kept in this browser's
local storage. Audio, microphone, clipboard, gamepad and decoder choices are
stored for later but marked as not supported yet: the agent protocol has no
messages for them.

## Pairing protocol notes and browser limits

The implementation uses RFC 9382 SPAKE2 points for edwards25519. Its concrete
interoperability choices are the agent's final protocol deviations: the
password scalar is SHA-512 of `distance-pair-v1-password`, a zero byte and the
ASCII digits, interpreted little-endian and reduced modulo the group order;
the transcript is the exact length-prefixed sequence documented in
`src/pairing/spake2.ts`; sealed boxes are `nonce || ciphertext || tag`; and
the compressed shared point is the HKDF input. `testdata/pairing_vectors.json`
is the same vector committed by the agent, and the tiny
Go/filippo.io-edwards25519 reference in `testdata/spake2-reference` pin these
details. Pairing seals the agent's SPKI and whole-certificate hashes into the
paired metadata and derives the `session` HKDF key used for the WebSocket
transport. The pinned certificate hash is the WebTransport pin for a
self-signed agent; a CA-trusted agent omits the pin and relies on normal browser
certificate verification.

Two parts of the ideal pairing design cannot be implemented literally by a
pure-browser client: `fetch` cannot disable certificate verification for a
self-signed HTTPS request, and WebTransport `serverCertificateHashes` pins the
hash of the whole certificate rather than only its SPKI. The client therefore
keeps the protocol SPKI hash and the browser-consumed certificate hash as
distinct values. For self-signed agents it pairs over plaintext HTTP and
protects the subsequent WebSocket with the pairing-derived session key; this is
available only where mixed-content rules permit plaintext connections (an
HTTP-served client, localhost development or a desktop runtime). HTTPS-hosted
browser clients need a CA-trusted agent.

## Protocol

Control messages are newline-delimited JSON on the logical control channel. On
WebTransport that channel is one bidirectional stream; on WebSocket each JSON
message is an encrypted binary control frame. See `src/types.ts` for the message
shapes, which track the agent's `src/session.go`.

Video uses framed records on server-initiated unidirectional streams, or as the
payload of encrypted WebSocket video frames before a WebTransport upgrade:

| Bytes | Description |
|-------|-------------|
| 1 | Flags; bit 0 marks an IDR/keyframe |
| 8 | Timestamp in milliseconds since stream start, unsigned big-endian |
| 4 | Payload length in bytes, unsigned big-endian |
| N | One complete H.264 access unit in Annex B format |

Reads may split a record or contain several records. The client assembles each
record before decoding its payload as one frame, using the IDR flag and converting
the timestamp to WebCodecs microseconds. Payloads must be between 1 byte and
64 MiB in size. Malformed SPS parameter sets are discarded
without stopping reception.

Run the record-parser and decoder regression tests with Node 24+:

```bash
node --test tests/video.test.mjs
```

## Requirements

A browser with WebCrypto and WebCodecs. WebTransport is optional but preferred
when available:

| Browser | Notes |
|---------|-------|
| Chrome / Edge | WebTransport 97+; encrypted WebSocket fallback works without it |
| Firefox | WebTransport 114+; encrypted WebSocket fallback works without it |
| Safari | WebTransport 26.4+; encrypted WebSocket fallback works without it |
