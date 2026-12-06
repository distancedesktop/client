import type { InputMessage } from './types'

type Send = (msg: InputMessage) => void

/**
 * Captures local input and serializes it to the control bidi stream.
 *
 * - Pointer Lock gives relative mouse motion (movementX/Y) with no clipping.
 * - Wheel and multi-touch (normalized 0..1) are forwarded for remote injection.
 *
 * The agent injects these events only for the active stream owner.
 */
export class InputController {
  private send: Send
  private target: HTMLElement | null = null
  private locked = false
  private heldButtons = new Set<number>()
  private heldKeys = new Set<string>()
  private bound: Array<[EventTarget, string, EventListener, AddEventListenerOptions | boolean]> = []

  constructor(send: Send) {
    this.send = send
  }

  attach(target: HTMLElement): void {
    if (this.target) this.detach()
    this.target = target

    this.on(target, 'click', () => {
      if (!this.locked && target.requestPointerLock) {
        target.requestPointerLock()
      }
    })

    this.on(document, 'pointerlockchange', () => {
      this.locked = document.pointerLockElement === target
      target.classList.toggle('locked', this.locked)
      if (!this.locked) this.releaseHeld()
    })

    this.on(target, 'mousemove', (e) => {
      if (!this.locked) return
      const ev = e as MouseEvent
      this.send({ type: 'input', kind: 'mouse', dx: ev.movementX, dy: ev.movementY, buttons: ev.buttons })
    })

    this.on(target, 'mousedown', (e) => {
      if (!this.locked) return
      const ev = e as MouseEvent
      this.heldButtons.add(ev.button)
      this.send({ type: 'input', kind: 'mousedown', button: ev.button })
    })

    this.on(target, 'mouseup', (e) => {
      if (!this.locked) return
      const ev = e as MouseEvent
      this.heldButtons.delete(ev.button)
      this.send({ type: 'input', kind: 'mouseup', button: ev.button })
    })

    this.on(target, 'wheel', (e) => {
      if (!this.locked) return
      e.preventDefault()
      const ev = e as WheelEvent
      this.send({ type: 'input', kind: 'wheel', dx: ev.deltaX, dy: ev.deltaY })
    }, { passive: false })

    // Suppress the context menu so right-click can be sent to the remote.
    this.on(target, 'contextmenu', (e) => e.preventDefault())

    this.on(window, 'keydown', (e) => this.onKey(e as KeyboardEvent, true))
    this.on(window, 'keyup', (e) => this.onKey(e as KeyboardEvent, false))

    this.on(target, 'touchstart', (e) => this.onTouch(e as TouchEvent, 'start'), { passive: false })
    this.on(target, 'touchmove', (e) => this.onTouch(e as TouchEvent, 'move'), { passive: false })
    this.on(target, 'touchend', (e) => this.onTouch(e as TouchEvent, 'end'), { passive: false })
  }

  get isLocked(): boolean {
    return this.locked
  }

  release(): void {
    if (this.locked && document.exitPointerLock) document.exitPointerLock()
    const kb = (navigator as Navigator & { keyboard?: { unlock?: () => void } }).keyboard
    if (kb?.unlock) kb.unlock()
  }

  detach(): void {
    this.releaseHeld()
    this.release()
    for (const [t, type, fn, opts] of this.bound) t.removeEventListener(type, fn, opts)
    this.bound = []
    this.target?.classList.remove('locked')
    this.target = null
    this.locked = false
  }

  private on(
    t: EventTarget,
    type: string,
    fn: (e: Event) => void,
    opts?: AddEventListenerOptions | boolean
  ): void {
    t.addEventListener(type, fn, opts)
    this.bound.push([t, type, fn as EventListener, opts ?? false])
  }

  private onKey(e: KeyboardEvent, down: boolean): void {
    if (!this.locked) return
    // Stop the page from acting on keys we forward (scroll, find, ...).
    if (SWALLOW_KEYS.includes(e.key)) e.preventDefault()
    if (down) this.heldKeys.add(e.code)
    else this.heldKeys.delete(e.code)
    this.send({ type: 'input', kind: 'key', code: e.code, down })
  }

  // Losing pointer lock (Escape, focus change) swallows the matching releases,
  // so release whatever the remote still thinks is held.
  private releaseHeld(): void {
    const releases: InputMessage[] = [
      ...[...this.heldButtons].map(button => ({ type: 'input', kind: 'mouseup', button }) as InputMessage),
      ...[...this.heldKeys].map(code => ({ type: 'input', kind: 'key', code, down: false }) as InputMessage)
    ]
    this.heldButtons.clear()
    this.heldKeys.clear()
    try {
      for (const msg of releases) this.send(msg)
    } catch {
      /* transport already closed; the agent releases held input on teardown */
    }
  }

  private onTouch(e: TouchEvent, phase: 'start' | 'move' | 'end'): void {
    const target = this.target
    if (!target) return
    e.preventDefault()
    const rect = target.getBoundingClientRect()
    const content = contentRect(target, rect)
    const touches = e.changedTouches
    for (let i = 0; i < touches.length; i++) {
      const t = touches[i]
      const rawX = content.width ? (t.clientX - content.left) / content.width : 0
      const rawY = content.height ? (t.clientY - content.top) / content.height : 0
      // Fit mode can letterbox the remote inside the canvas element. A touch in
      // the bars has no remote pixel; ignore it, while clamping a drag that
      // crosses the edge so the contact remains continuous.
      if (phase === 'start' && (rawX < 0 || rawX > 1 || rawY < 0 || rawY > 1)) continue
      const x = Math.min(1, Math.max(0, rawX))
      const y = Math.min(1, Math.max(0, rawY))
      this.send({ type: 'input', kind: 'touch', id: t.identifier, x, y, phase })
    }
  }
}

function contentRect(target: HTMLElement, rect: DOMRect): { left: number, top: number, width: number, height: number } {
  const canvas = target as HTMLCanvasElement
  const sourceWidth = canvas.width
  const sourceHeight = canvas.height
  if (!sourceWidth || !sourceHeight || !rect.width || !rect.height) return rect
  if (getComputedStyle(target).objectFit !== 'contain') return rect
  const scale = Math.min(rect.width / sourceWidth, rect.height / sourceHeight)
  const width = sourceWidth * scale
  const height = sourceHeight * scale
  return {
    left: rect.left + (rect.width - width) / 2,
    top: rect.top + (rect.height - height) / 2,
    width,
    height
  }
}

const FN_KEYS = ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12']
const ARROW_KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']

const SWALLOW_KEYS = ['Tab', 'Space', ...ARROW_KEYS, "'", '/', ...FN_KEYS]
