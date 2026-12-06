import { ed25519 } from '@noble/curves/ed25519'
import { sha256 } from '@noble/hashes/sha256'
import { sha512 } from '@noble/hashes/sha512'
import { bytesToBigIntLE, concatBytes, equalBytes, lengthPrefixed, utf8 } from './encoding'

const Point = ed25519.Point
const ORDER = ed25519.CURVE.n
const COFACTOR = ed25519.CURVE.h

// RFC 9382 edwards25519 SPAKE2 seed points.
const M = Point.fromHex('d048032c6ea0b6d697ddc2e86bda85a33adac920f1bf18e1b0c6d166a5cecdaf')
const N = Point.fromHex('d3bfb518f44f3430f29d0c92af503865a1ed3281dc69b35dd868ba85f886c4ab')

export const CLIENT_IDENTITY = 'distance-client'
export const AGENT_IDENTITY = 'distance-agent'

// SHA-512(domain || NUL || digits), interpreted little-endian and reduced
// modulo the edwards25519 order. This derivation is the pairing protocol's
// concrete deviation from the original shared spec, which left it undefined.
export function passwordScalar(code: string): bigint {
  if (!/^\d{6}$/.test(code)) throw new Error('pairing code must be six digits')
  const digest = sha512(concatBytes(utf8('distance-pair-v1-password'), new Uint8Array([0]), utf8(code)))
  return bytesToBigIntLE(digest) % ORDER
}

function randomScalar(randomBytes: (length: number) => Uint8Array): bigint {
  // Interop with the agent uses a 64-byte little-endian uniform scalar, the
  // same wide reduction as filippo.io/edwards25519 SetUniformBytes.
  return bytesToBigIntLE(randomBytes(64)) % ORDER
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
  if (equalBytes(messageB, state.messageA)) throw new Error('reflected SPAKE2 message')
  const pB = Point.fromBytes(messageB, false)
  if (pB.equals(Point.ZERO)) throw new Error('invalid SPAKE2 identity message')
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
  if (equalBytes(messageA, state.messageA)) throw new Error('reflected SPAKE2 message')
  const pA = Point.fromBytes(messageA, false)
  if (pA.equals(Point.ZERO)) throw new Error('invalid SPAKE2 identity message')
  const shared = pA.subtract(M.multiply(state.w)).multiply(state.x).multiply(COFACTOR)
  if (shared.equals(Point.ZERO)) throw new Error('invalid SPAKE2 shared point')
  return shared.toBytes()
}

// SHA-256 of uint64-little-endian length-prefixed fields in exactly this
// order. This is the agent's concrete resolution of the circular transcript
// definition in the original shared spec.
export function pairingTranscript(
  messageA: Uint8Array,
  clientName: string,
  messageB: Uint8Array,
  sessionId: string
): Uint8Array {
  const input = concatBytes(
    lengthPrefixed(utf8(CLIENT_IDENTITY)),
    lengthPrefixed(utf8(AGENT_IDENTITY)),
    lengthPrefixed(messageA),
    lengthPrefixed(utf8(clientName)),
    lengthPrefixed(messageB),
    lengthPrefixed(utf8(sessionId))
  )
  return sha256(input)
}

function defaultRandom(length: number): Uint8Array {
  const out = new Uint8Array(length)
  globalThis.crypto.getRandomValues(out)
  return out
}
