import { getDebugLogs, onDebugLogUpdate } from '../util'
import { iconButton } from './icons'

export class DebugOverlay {
  private root: HTMLElement
  private list: HTMLElement
  private count: HTMLElement
  private visible = false

  constructor(root: HTMLElement) {
    this.root = root
    this.root.className = 'debug-overlay hidden'
    this.root.setAttribute('role', 'region')
    this.root.setAttribute('aria-label', 'Connection log')

    this.count = document.createElement('span')
    this.count.className = 'debug-count'
    const title = document.createElement('span')
    title.className = 'debug-title'
    title.textContent = 'Connection log'

    const copy = iconButton('copy', 'Copy log')
    copy.addEventListener('click', () => {
      void navigator.clipboard?.writeText(getDebugLogs().join('\n')).then(() => {
        copy.classList.add('done')
        window.setTimeout(() => copy.classList.remove('done'), 1200)
      })
    })
    const close = iconButton('close', 'Close log')
    close.addEventListener('click', () => this.toggle())

    const bar = document.createElement('div')
    bar.className = 'debug-bar'
    bar.append(title, this.count, copy, close)

    this.list = document.createElement('div')
    this.list.className = 'debug-log'
    this.list.tabIndex = 0
    this.root.append(bar, this.list)

    window.addEventListener('keydown', (e) => {
      // Under pointer lock every key belongs to the remote desktop.
      if (document.pointerLockElement) return
      if (e.key.toLowerCase() === 'd' && e.shiftKey && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        this.toggle()
      } else if (e.key === 'Escape' && this.visible) {
        this.toggle()
      }
    })

    onDebugLogUpdate(() => {
      if (this.visible) this.renderLogs()
    })
  }

  get isVisible(): boolean {
    return this.visible
  }

  toggle(): void {
    this.visible = !this.visible
    this.root.classList.toggle('hidden', !this.visible)
    if (this.visible) this.renderLogs(true)
  }

  show(): void {
    if (!this.visible) this.toggle()
  }

  private renderLogs(scroll = false): void {
    const list = this.list
    const pinned = scroll || list.scrollHeight - list.scrollTop - list.clientHeight < 24
    const logs = getDebugLogs()
    this.count.textContent = logs.length ? String(logs.length) : ''
    if (logs.length === 0) {
      list.replaceChildren(Object.assign(document.createElement('p'), { className: 'debug-empty', textContent: 'Nothing logged yet.' }))
      return
    }
    list.replaceChildren(...logs.map(line => {
      const row = document.createElement('div')
      const m = line.match(/^\[([^\]]+)\] (.*)$/)
      const ts = document.createElement('span')
      ts.className = 'ts'
      ts.textContent = m ? m[1] : ''
      row.append(ts, m ? m[2] : line)
      return row
    }))
    if (pinned) list.scrollTop = list.scrollHeight
  }
}
