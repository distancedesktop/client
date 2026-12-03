import { formatBitrate } from '../util'

export interface StatsView {
  fps: number
  rtt: number
  bitrate: number
  width: number
  height: number
  online: boolean
}

export class StatsOverlay {
  public el: HTMLElement
  private visible = false
  private last: StatsView = { fps: 0, rtt: 0, bitrate: 0, width: 0, height: 0, online: false }

  constructor() {
    this.el = document.createElement('div')
    this.el.className = 'stats hidden'
    this.el.setAttribute('aria-hidden', 'true')
  }

  get isVisible(): boolean {
    return this.visible
  }

  toggle(): void {
    this.setVisible(!this.visible)
  }

  show(): void {
    this.setVisible(true)
  }

  setVisible(on: boolean): void {
    this.visible = on
    this.el.classList.toggle('hidden', !on)
    if (on) this.render()
  }

  update(v: Partial<StatsView>): void {
    this.last = { ...this.last, ...v }
    if (this.visible) this.render()
  }

  private cell(v: string, unit: string, cls = ''): string {
    return `<span class="stat ${cls}">${v}<span class="u">${unit}</span></span>`
  }

  private render(): void {
    const v = this.last
    const rttCls = v.rtt > 150 ? 'crit' : v.rtt > 60 ? 'bad' : ''
    const [rate, unit] = v.bitrate ? formatBitrate(v.bitrate).split(' ') : ['\u2013', 'bps']
    this.el.innerHTML =
      `<span class="link ${v.online ? '' : 'crit'}"></span>` +
      this.cell(v.fps ? `${v.fps}` : '\u2013', 'fps', v.fps === 0 ? 'bad' : '') +
      this.cell(v.rtt ? `${v.rtt}` : '\u2013', 'ms', rttCls) +
      this.cell(rate, unit, v.bitrate === 0 ? 'bad' : '') +
      (v.width ? `<span class="stat">${v.width}\u00d7${v.height}</span>` : '')
  }
}
