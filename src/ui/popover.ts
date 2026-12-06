const FOCUSABLE = 'button:not(:disabled), input:not(:disabled):not([type="radio"]:not(:checked)), select:not(:disabled), textarea, [tabindex="0"]'

// Anchored menu behaviour: an outside press or Escape closes it, focus goes
// back to the trigger, and the up/down arrows walk the controls inside.
export class Popover {
  readonly el: HTMLElement
  private trigger: HTMLElement | null = null
  private onClose: (() => void) | undefined

  constructor(el: HTMLElement) {
    this.el = el
    el.dataset.open = 'false'
    el.inert = true
    el.addEventListener('keydown', (e) => this.onKey(e))
  }

  get isOpen(): boolean {
    return this.el.dataset.open === 'true'
  }

  open(trigger: HTMLElement, onClose?: () => void, focus = true): void {
    if (this.isOpen) this.close(false)
    this.trigger = trigger
    this.onClose = onClose
    trigger.setAttribute('aria-expanded', 'true')
    this.el.inert = false
    this.el.dataset.open = 'true'
    document.addEventListener('pointerdown', this.outside, true)
    if (focus) this.focusFirst()
  }

  close(restoreFocus = true): void {
    if (!this.isOpen) return
    const hadFocus = this.el.contains(document.activeElement)
    this.el.dataset.open = 'false'
    this.el.inert = true
    this.trigger?.setAttribute('aria-expanded', 'false')
    document.removeEventListener('pointerdown', this.outside, true)
    if (restoreFocus && hadFocus) this.trigger?.focus()
    const cb = this.onClose
    this.onClose = undefined
    cb?.()
  }

  focusFirst(): void {
    this.items()[0]?.focus()
  }

  private items(): HTMLElement[] {
    return [...this.el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(n => n.getClientRects().length > 0)
  }

  private outside = (e: PointerEvent) => {
    const t = e.target as Node
    if (!this.el.contains(t) && !this.trigger?.contains(t)) this.close(false)
  }

  private onKey(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      this.close()
      return
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const items = this.items()
    if (!items.length) return
    e.preventDefault()
    const i = items.indexOf(document.activeElement as HTMLElement)
    const next = e.key === 'ArrowDown' ? (i + 1) % items.length : (i <= 0 ? items.length : i) - 1
    items[next].focus()
  }
}
