import type { VideoFrameRecord } from './video'

export const MAX_FRAGMENT_PAYLOAD = 1024
export const MAX_VIDEO_AU = 4 * 1024 * 1024
const HEADER = 4 + 2 + 2 + 1 + 8 + 4
const MAX_INCOMPLETE_FRAMES = 128
const FRAME_EXPIRY_MS = 2000

export class VideoFragmentError extends Error {}

interface IncompleteFrame {
  count: number
  flags: number
  timestampMs: number
  total: number
  parts: Array<Uint8Array | undefined>
  received: number
  bytes: number
  firstSeen: number
}

/** Reassembles kind-3 WebRTC video fragments into complete kind-2 record payloads. */
export class VideoFragmentReassembler {
  private frames = new Map<number, IncompleteFrame>()
  private highestFrame = -1

  push(fragment: Uint8Array, now = performance.now()): VideoFrameRecord[] {
    if (fragment.length < HEADER) throw new VideoFragmentError('video fragment is too short')
    const view = new DataView(fragment.buffer, fragment.byteOffset, fragment.length)
    const frameId = view.getUint32(0, false)
    const index = view.getUint16(4, false)
    const count = view.getUint16(6, false)
    const flags = view.getUint8(8)
    const timestamp = view.getBigUint64(9, false)
    const total = view.getUint32(17, false)
    const payload = fragment.slice(HEADER)

    if (count === 0 || index >= count) throw new VideoFragmentError('invalid video fragment index/count')
    if (payload.length === 0 || payload.length > MAX_FRAGMENT_PAYLOAD) throw new VideoFragmentError('invalid video fragment payload size')
    if (total === 0 || total > MAX_VIDEO_AU) throw new VideoFragmentError('invalid fragmented access-unit length')
    if (timestamp > BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 1000))) throw new VideoFragmentError('video timestamp exceeds microsecond precision')

    this.highestFrame = Math.max(this.highestFrame, frameId)
    this.discardOld(now)

    // Sequence arithmetic is monotonically increasing in v1; very old frames
    // are treated as lost rather than retained indefinitely.
    if (this.highestFrame - frameId > 256) return []
    let frame = this.frames.get(frameId)
    if (!frame) {
      if (this.frames.size >= MAX_INCOMPLETE_FRAMES) this.discardOldest()
      frame = { count, flags, timestampMs: Number(timestamp), total, parts: new Array(count), received: 0, bytes: 0, firstSeen: now }
      this.frames.set(frameId, frame)
    }
    if (frame.count !== count || frame.total !== total || frame.flags !== flags || frame.timestampMs !== Number(timestamp)) {
      this.frames.delete(frameId)
      throw new VideoFragmentError('inconsistent video fragment headers')
    }
    if (!frame.parts[index]) {
      frame.parts[index] = payload
      frame.received++
      frame.bytes += payload.length
      if (frame.bytes > frame.total) {
        this.frames.delete(frameId)
        throw new VideoFragmentError('video fragments exceed declared length')
      }
    }
    if (frame.received !== frame.count) return []
    if (frame.bytes !== frame.total) {
      this.frames.delete(frameId)
      throw new VideoFragmentError('video fragments do not match declared length')
    }

    const data = new Uint8Array(frame.total)
    let at = 0
    for (const part of frame.parts) {
      if (!part) throw new VideoFragmentError('internal incomplete video frame')
      data.set(part, at)
      at += part.length
    }
    this.frames.delete(frameId)
    return [{ flags: frame.flags, timestampMs: frame.timestampMs, data }]
  }

  expire(now = performance.now()): void {
    this.discardOld(now)
  }

  private discardOld(now: number): void {
    for (const [id, frame] of this.frames) {
      if (now - frame.firstSeen > FRAME_EXPIRY_MS || this.highestFrame - id > 256) this.frames.delete(id)
    }
  }

  private discardOldest(): void {
    let oldest: number | undefined
    let oldestAt = Infinity
    for (const [id, frame] of this.frames) {
      if (frame.firstSeen < oldestAt) {
        oldest = id
        oldestAt = frame.firstSeen
      }
    }
    if (oldest !== undefined) this.frames.delete(oldest)
  }
}

/** Serialize a complete access unit as the reliable kind-2 video record payload. */
export function serializeVideoRecord(frame: VideoFrameRecord): Uint8Array {
  if (frame.data.length === 0 || frame.data.length > MAX_VIDEO_AU) throw new VideoFragmentError('invalid video access-unit length')
  const out = new Uint8Array(13 + frame.data.length)
  const view = new DataView(out.buffer)
  view.setUint8(0, frame.flags)
  view.setBigUint64(1, BigInt(frame.timestampMs), false)
  view.setUint32(9, frame.data.length, false)
  out.set(frame.data, 13)
  return out
}
