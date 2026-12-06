# client

Web viewer for [Distance](https://github.com/distancedesktop/agent) — connects to
a Distance agent over raw WebTransport and decodes its H.264 stream in the
browser.

No Electron, no framework: vanilla TypeScript built with Vite.

## Usage

```bash
npm install
npm run dev      # dev server on :5173
npm run build    # static bundle in dist/
```

Serve `dist/` from any static host. WebTransport requires a secure context, so
use `https://` (or `localhost`) when serving it.

Add a connection with only the agent's host or IP. The WebTransport port
defaults to `52020`; pairing and authentication use the agent HTTPS port
(`52022` by default).

On the first connect the client asks for the six-digit code printed by
`distance-agent pair`. The code is the password for a SPAKE2 exchange and is
never sent directly or stored. Pairing stores the agent's Ed25519 public key
and pinned certificate hash; the client's long-term Ed25519 private key is a
non-extractable WebCrypto key in IndexedDB. Later connects use a signed
challenge/response to receive a short-lived, single-use ticket, which is sent
as `?ticket=` on the WebTransport URL (browsers cannot set headers on a
WebTransport CONNECT). Tickets are kept only in memory. If the agent answers
`401` for the device, the client shows **Pair again**. Viewer tokens saved by
older clients are scrubbed from local storage on the next load.

Once connected, the client streams the agent's first display straight away;
the toolbar's display picker switches displays, and the ⋯ menu holds input
toggles, shortcuts, stats and per-session settings. Frame rate and bitrate are
only sent with `start`, so changing them restarts the stream. **Settings** (the
gear on the home screen) are defaults for new sessions, kept in this browser's
local storage. Audio, microphone, clipboard, gamepad and decoder choices are
stored for later but marked as not supported yet: the agent protocol has no
messages for them.

## Pairing protocol notes and browser limits

The implementation uses RFC 9382 SPAKE2 points for edwards25519, with the
project-specific scalar and transcript encodings documented in
`src/pairing/spake2.ts` and vectors in `testdata/pairing_vectors.json`.
`testdata/spake2-reference` is the tiny Go/filippo.io-edwards25519 reference
that generates them.

Two parts of the ideal pairing design cannot be implemented literally by a
pure-browser client: `fetch` cannot disable certificate verification for the
first self-signed HTTPS pairing request, and WebTransport
`serverCertificateHashes` pins the hash of the whole certificate rather than
only its SPKI. The client therefore treats the pinned value received during
pairing as the certificate hash expected by WebTransport. Pairing endpoints
must additionally be reachable in a way the browser trusts (for development,
a local trusted shim/proxy or a CA-trusted deployment) unless the runtime
provides a native certificate-verification escape hatch.

## Protocol

Control messages are newline-delimited JSON on one bidirectional stream. See
`src/types.ts` for the message shapes, which track the agent's `src/session.go`.

Video uses framed records on server-initiated unidirectional streams:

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

A browser with both WebTransport and WebCodecs:

| Browser | Required |
|---------|----------|
| Chrome / Edge | 97+ |
| Firefox | 114+, with WebCodecs enabled |
| Safari | 26.4+ (WebTransport); WebCodecs H.264 needs 16.4+ |
