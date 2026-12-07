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
paired metadata. During authentication both signatures cover
`distance-auth-v1 || nonce`; the authenticated response returns the agent's
current SPKI and certificate hashes, so certificate rotation does not require
re-pairing. If a WebTransport pinned-certificate check still fails (for example
because the cert rotated after authentication), the client reads the agent's
plaintext `GET /fingerprint` endpoint on TCP 52021 and retries with that current
hash. The certificate hash is only a WebTransport connection parameter, not an
authentication secret.

Two parts of the ideal pairing design cannot be implemented literally by a
pure-browser client: `fetch` cannot disable certificate verification for the
first self-signed HTTPS pairing request, and WebTransport
`serverCertificateHashes` pins the hash of the whole certificate rather than
only its SPKI. The client therefore keeps the protocol SPKI hash and the
browser-consumed certificate hash as distinct values. Pairing and plaintext
fingerprint endpoints must additionally be reachable in a way the browser
trusts and permits. The plaintext recovery listener is always a different
origin from the agent's HTTPS web endpoint, and is mixed content from an HTTPS
page, so a stock browser cannot read it directly. For development, use a local
trusted shim/proxy or a CA-trusted deployment unless the runtime provides a
native certificate-verification escape hatch.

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
