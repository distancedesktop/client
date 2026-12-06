import type { DisplayInfo } from '../types'
import { el } from '../util'
import { Popover } from './popover'

// Mirrored or unpositioned displays cannot be drawn at their arrangement.
export function displaysOverlap(ds: DisplayInfo[]): boolean {
  return ds.some((a, i) => ds.some((b, j) =>
    i < j && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height))
}

// Agent display ids are opaque (CGDirectDisplayIDs on macOS), so displays
// are numbered by position: left to right, then top to bottom.
export function displayNumber(ds: DisplayInfo[], id: number): number {
  const order = displaysOverlap(ds) ? ds : [...ds].sort((a, b) => a.x - b.x || a.y - b.y)
  return order.findIndex(d => d.id === id) + 1
}

export function displaySize(d: DisplayInfo): string {
  return `${d.width} \u00d7 ${d.height}${d.refresh_rate ? ` \u00b7 ${Math.round(d.refresh_rate)} Hz` : ''}`
}

// Tile rectangles at the reported arrangement, scaled into a w×h box; a row
// when the arrangement overlaps.
export function layoutDisplays(ds: DisplayInfo[], w: number, h: number) {
  const overlaps = displaysOverlap(ds)
  let offset = 0
  const rects = ds.map(d => {
    if (!overlaps) return { d, x: d.x, y: d.y }
    const r = { d, x: offset, y: 0 }
    offset += d.width
    return r
  })
  const minX = Math.min(...rects.map(r => r.x))
  const minY = Math.min(...rects.map(r => r.y))
  const spanX = Math.max(...rects.map(r => r.x + r.d.width)) - minX
  const spanY = Math.max(...rects.map(r => r.y + r.d.height)) - minY
  const scale = Math.min(w / spanX, h / spanY)
  return {
    width: Math.round(spanX * scale),
    height: Math.round(spanY * scale),
    tiles: rects.map(({ d, x, y }) => ({
      d,
      left: (x - minX) * scale,
      top: (y - minY) * scale,
      width: d.width * scale,
      height: d.height * scale
    }))
  }
}

export interface PickerHost {
  displays: DisplayInfo[]
  selectedDisplayId: number
  switchDisplay: (id: number) => void
}

// Displays drawn where they sit in space, so "the left monitor" is picked by
// position. Choosing one switches the running stream straight away.
export class DisplayPicker {
  readonly pop: Popover
  private host: PickerHost

  constructor(host: PickerHost) {
    this.host = host
    this.pop = new Popover(el('div', { class: 'pop displays', role: 'dialog', 'aria-label': 'Displays' }))
  }

  get isOpen(): boolean {
    return this.pop.isOpen
  }

  open(trigger: HTMLElement): void {
    this.render()
    this.pop.open(trigger, undefined, false)
    this.pop.el.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus()
  }

  refresh(): void {
    if (this.isOpen) this.render()
  }

  private render(): void {
    const { displays, selectedDisplayId } = this.host
    if (!displays.length) {
      this.pop.el.replaceChildren(el('p', { class: 'hint', text: 'No displays reported yet' }))
      return
    }
    const coarse = window.matchMedia('(pointer: coarse)').matches
    const { width, height, tiles } = layoutDisplays(displays, 420, coarse ? 180 : 138)
    const desk = el('div', { class: 'desk' })
    desk.style.width = `${width}px`
    desk.style.height = `${height}px`
    tiles.forEach(({ d, ...box }, i) => {
      const n = displayNumber(displays, d.id)
      const on = d.id === selectedDisplayId
      const tile = el('button', {
        type: 'button',
        class: 'mon',
        'aria-pressed': String(on),
        'aria-label': `Display ${n}, ${d.width} by ${d.height}${on ? ', streaming' : ''}`
      }, [el('b', { text: String(n) }), el('small', { text: displaySize(d) })])
      tile.style.setProperty('--i', String(i))
      // Inset so neighbouring displays read as separate screens.
      Object.assign(tile.style, {
        left: `${box.left + 4}px`,
        top: `${box.top + 4}px`,
        width: `${box.width - 8}px`,
        height: `${box.height - 8}px`
      })
      tile.classList.toggle('small', box.height < 80)
      tile.addEventListener('click', () => this.host.switchDisplay(d.id))
      desk.append(tile)
    })
    this.pop.el.replaceChildren(desk)
  }
}
