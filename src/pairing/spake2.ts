import { ed25519 } from '@noble/curves/ed25519'
import { sha256 } from '@noble/hashes/sha256'
import { bytesToBigIntBE, concatBytes, lengthPrefixed, utf8 } from './encoding'

const Point = ed25519.Point
const ORDER = ed25519.CURVE.n
const COFACTOR = ed25519.CURVE.h

// RFC 9382 edwards25519 SPAKE2 seed points.
const M = Point.fromHex('d048032c6ea0b6d697ddc2e86bda85a33adac920f1bf18e1b0c6d166a5cecdaf')
const N = Point.fromHex('d3bfb518f44f3430f29d0c92af503865a1ed3281dc69b35dd868ba85f886c4ab')

export const CLIENT_IDENTITY = 'distance-client'
export const AGENT_IDENTITY = 'distance-agent'

// The shared spec says the password is the six ASCII digits but does not say
// how SPAKE2 turns it into a scalar. This is the client implementation's
// deterministic derivation, documented as a protocol deviation/interop input:
// big-endian SHA-256(domain || digits), reduced modulo the edwards25519 order.
export function passwordScalar(code: string): bigint {
  if (!/^\d{6}$/.test(code)) throw new Error('pairing code must be six digits')
  const digest = sha256(concatBytes(utf8('distance-pair-v1 password'), utf8(code)))
  return bytesToBigIntBE(digest) % ORDER
}

function randomScalar(randomBytes: (length: number) => Uint8Array): bigint {
  // Rejection sampling keeps x uniform in [0,n).
  while (true) {
    const candidate = bytesToBigIntBE(randomBytes(32))
    if (candidate < ORDER) return candidate
  }
}

export interface Spake2Start {
  message: Uint8Array
  state: Spake2ClientState
}

export interface Spake2ClientState {
  x: bigint
  w: bigint
  messageA: Uint8Array
}

export function startSpake2(code: string, randomBytes: (length: number) => Uint8Array = defaultRandom): Spake2Start {
  const w = passwordScalar(code)
  const x = randomScalar(randomBytes)
  const blinded = Point.BASE.multiply(x).add(M.multiply(w))
  const message = blinded.toBytes()
  return { message, state: { x, w, messageA: message } }
}

export function finishSpake2(state: Spake2ClientState, messageB: Uint8Array): Uint8Array {
  if (messageB.length !== 32) throw new Error('invalid SPAKE2 message length')
  const pB = Point.fromBytes(messageB, false)
  // A computes h*x*(pB-w*N). The cofactor multiplication confines the result
  // to the prime-order subgroup, as required for edwards25519 by RFC 9382.
  const shared = pB.subtract(N.multiply(state.w)).multiply(state.x).multiply(COFACTOR)
  if (shared.equals(Point.ZERO)) throw new Error('invalid SPAKE2 shared point')
  return shared.toBytes()
}


// Server-side counterparts are exported for the mocked-agent interoperability
// tests and for generating vectors; the browser connect path never calls them.
export function startSpake2Agent(code: string, randomBytes: (length: number) => Uint8Array = defaultRandom): Spake2Start {
  const w = passwordScalar(code)
  const y = randomScalar(randomBytes)
  const blinded = Point.BASE.multiply(y).add(N.multiply(w))
  const message = blinded.toBytes()
  return { message, state: { x: y, w, messageA: message } }
}

export function finishSpake2Agent(state: Spake2ClientState, messageA: Uint8Array): Uint8Array {
  if (messageA.length !== 32) throw new Error('invalid SPAKE2 message length')
  const pA = Point.fromBytes(messageA, false)
  const shared = pA.subtract(M.multiply(state.w)).multiply(state.x).multiply(COFACTOR)
  if (shared.equals(Point.ZERO)) throw new Error('invalid SPAKE2 shared point')
  return shared.toBytes()
}

// SPAKE2 already binds K, but the pairing confirmations also need to bind the
// JSON exchange metadata. Length prefixes prevent concatenation ambiguity.
// This transcript is the implementable closest form of the shared spec's
// "all start/finish fields in order": finish's confirm/sealed fields cannot
// be included because they are derived from the transcript itself.
export function pairingTranscript(
  messageA: Uint8Array,
  messageB: Uint8Array,
  shared: Uint8Array,
  sessionId: string,
  clientName: string
): Uint8Array {
  const input = concatBytes(
    lengthPrefixed(utf8(CLIENT_IDENTITY)),
    lengthPrefixed(utf8(AGENT_IDENTITY)),
    lengthPrefixed(messageA),
    lengthPrefixed(messageB),
    lengthPrefixed(shared),
    lengthPrefixed(utf8(sessionId)),
    lengthPrefixed(utf8(clientName))
  )
  return sha256(input)
}

function defaultRandom(length: number): Uint8Array {
  const out = new Uint8Array(length)
  globalThis.crypto.getRandomValues(out)
  return out
}
