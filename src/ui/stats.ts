import type { StatsMode } from '../settings'
import { el, formatBitrate } from '../util'

export interface StatsView {
  fps: number
  targetFps: number
  // Control round trip, ms. Measured on display requests, so it is a little
  // above the network round trip.
  rtt: number
  bitrate: number
  // Requested from the agent in bps; 0 when left to the agent.
  targetBitrate: number
  rxBytes: number
  width: number
  height: number
  codec: string
}

const EMPTY: StatsView = { fps: 0, targetFps: 0, rtt: 0, bitrate: 0, targetBitrate: 0, rxBytes: 0, width: 0, height: 0, codec: '' }

export class StatsOverlay {
  readonly el: HTMLElement
  private mode: StatsMode = 'off'
  private last: StatsView = { ...EMPTY }

  constructor() {
    this.el = el('div', { class: 'stats', 'aria-hidden': 'true' })
    this.el.hidden = true
  }

  get current(): StatsMode {
    return this.mode
  }

  setMode(mode: StatsMode): void {
    this.mode = mode
    this.el.hidden = mode === 'off'
    this.el.dataset.mode = mode
    this.render()
  }

  update(v: Partial<StatsView>): void {
    this.last = { ...this.last, ...v }
    if (this.mode !== 'off') this.render()
  }

  private render(): void {
    const v = this.last
    const [rate, unit] = v.bitrate ? formatBitrate(v.bitrate).split(' ') : ['\u2013', 'Mbps']
    const size = v.width ? `${v.width}\u00d7${v.height}` : ''
    if (this.mode === 'basic') {
      this.el.replaceChildren(
        cell(v.fps ? String(v.fps) : '\u2013', 'fps', v.fps > 0 && v.fps < v.targetFps * 0.5),
        cell(v.rtt ? String(v.rtt) : '\u2013', 'ms', v.rtt > 150),
        cell(rate, unit),
        ...(size ? [cell(size, '')] : [])
      )
    } else if (this.mode === 'detailed') {
      const row = (label: string, value: string, sub = '', bad = false) =>
        el('div', { class: bad ? 'bad' : '' }, [el('dt', { text: label }), el('dd', {}, [value, ...(sub ? [el('u', { text: sub })] : [])])])
      this.el.replaceChildren(el('dl', {}, [
        row('Frame rate', v.fps ? String(v.fps) : '\u2013', `/ ${v.targetFps} fps`, v.fps > 0 && v.fps < v.targetFps * 0.5),
        row('Round trip', v.rtt ? `${v.rtt}` : '\u2013', 'ms', v.rtt > 150),
        row('Bitrate', `${rate} ${unit}`, v.targetBitrate ? `/ ${formatBitrate(v.targetBitrate)}` : 'auto'),
        row('Resolution', size || '\u2013'),
        row('Codec', v.codec || '\u2013'),
        row('Received', formatBytes(v.rxBytes))
      ]))
    }
  }
}

function cell(value: string, unit: string, bad = false): HTMLElement {
  return el('span', { class: bad ? 'bad' : '' }, [value, ...(unit ? [el('u', { text: unit })] : [])])
}

function formatBytes(n: number): string {
  if (n < 1e6) return `${(n / 1e3).toFixed(0)} kB`
  if (n < 1e9) return `${(n / 1e6).toFixed(1)} MB`
  return `${(n / 1e9).toFixed(2)} GB`
}
