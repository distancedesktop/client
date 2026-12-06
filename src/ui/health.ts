// Poor-connection detection from signals the client really has. WebTransport
// exposes neither packet loss nor its QUIC round trip, and capture frame rate
// is content-driven on several backends, so a low fps alone is not evidence
// of a bad network. Video record timestamps are stamped by the agent as each
// frame is published; comparing their progress with local arrival time gives
// the stream's relative lag without assuming frames arrive at a fixed rate.

const LAG_BAD = 700
const LAG_GOOD = 300
// Consecutive one-second samples needed to change state, so a single spike
// neither raises the warning nor makes it flicker.
const ENTER_AFTER = 3
const LEAVE_AFTER = 5

export interface HealthSample {
  // How much later frames are arriving than they did at the stream's baseline,
  // in milliseconds. Zero before the first frame.
  lagMs: number
}

export class ConnectionHealth {
  poor = false
  private bad = 0
  private good = 0

  sample({ lagMs }: HealthSample): boolean {
    const isBad = lagMs > LAG_BAD
    const isGood = lagMs <= LAG_GOOD
    this.bad = isBad ? this.bad + 1 : 0
    this.good = isGood ? this.good + 1 : 0
    if (!this.poor && this.bad >= ENTER_AFTER) this.poor = true
    else if (this.poor && this.good >= LEAVE_AFTER) this.poor = false
    return this.poor
  }

  reset(): void {
    this.poor = false
    this.bad = 0
    this.good = 0
  }
}

export function poorMetric({ lagMs }: HealthSample): [string, string] {
  return [String(Math.max(0, Math.round(lagMs))), 'ms behind']
}
