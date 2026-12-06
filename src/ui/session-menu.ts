import type { Settings, StatsMode } from '../settings'
import { el } from '../util'
import { icon, type IconName } from './icons'
import { kbds, modKey, seg, uid } from './controls'
import { Popover } from './popover'
import { OS_LABEL, SHORTCUTS, type HostOS } from './shortcuts'

const OS_PREF = 'distance-shortcut-os'
const SOON = 'not supported yet'

export interface MenuHost {
  readonly name: string
  readonly prefs: Settings
  readonly inputUnsupported: boolean
  readonly statsMode: StatsMode
  readonly canSendKeys: boolean
  readonly isFullscreen: boolean
  setInput: (kind: 'keyboard' | 'mouse', on: boolean) => void
  setStats: (mode: StatsMode) => void
  toggleFullscreen: () => void
  sendChord: (codes: string[]) => boolean
  setPref: <K extends keyof Settings>(key: K, value: Settings[K]) => void
  resetPrefs: () => void
  openCommands: () => void
  edit: () => void
  showLog: () => void
  disconnect: () => void
}

type View = 'main' | 'shortcuts' | 'settings'

// The ⋯ menu: quick input toggles and stats up top, with Send shortcut and
// Session settings drilling in place under the same anchor.
export class SessionMenu {
  readonly pop: Popover
  private host: MenuHost
  private view: View = 'main'
  private os: HostOS

  constructor(host: MenuHost) {
    this.host = host
    this.pop = new Popover(el('div', { class: 'pop menu', role: 'dialog', 'aria-label': 'Session menu' }))
    const stored = localStorage.getItem(OS_PREF)
    this.os = stored === 'mac' || stored === 'windows' ? stored : /Mac/.test(navigator.platform ?? '') ? 'mac' : 'windows'
    // Escape inside a drill-in steps back instead of closing.
    this.pop.el.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || this.view === 'main') return
      e.preventDefault()
      e.stopPropagation()
      this.show('main', this.view)
    }, true)
  }

  get isOpen(): boolean {
    return this.pop.isOpen
  }

  open(trigger: HTMLElement, view: View = 'main', onClose?: () => void): void {
    this.view = view
    this.render(false)
    this.pop.open(trigger, onClose)
  }

  close(restoreFocus = true): void {
    this.pop.close(restoreFocus)
  }

  // Re-render in place after a state change, keeping focus on the same control.
  refresh(): void {
    if (!this.isOpen) return
    const key = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-k]')?.dataset.k
    this.render(false)
    if (key) this.focusKey(key)
  }

  private show(view: View, from?: View): void {
    this.view = view
    this.render(true)
    if (from) this.focusKey(from)
    else this.pop.focusFirst()
  }

  private focusKey(key: string): void {
    const node = this.pop.el.querySelector<HTMLElement>(`[data-k="${key}"]`)
    ;(node?.matches('.seg') ? node.querySelector<HTMLElement>('input:checked') : node)?.focus()
  }

  private render(animate: boolean): void {
    const body = this.view === 'main' ? this.mainView() : this.view === 'shortcuts' ? this.shortcutsView() : this.settingsView()
    body.forEach((n, i) => n instanceof HTMLElement && n.style.setProperty('--i', String(i)))
    const view = el('div', { class: `menu-view${animate ? ' enter' : ''}`, 'data-view': this.view }, body)
    this.pop.el.dataset.view = this.view
    this.pop.el.replaceChildren(view)
  }

  private row(k: string, iconName: IconName, label: string, run: () => void, trail: Node[] = []): HTMLElement {
    const b = el('button', { type: 'button', class: 'menu-row', 'data-k': k }, [icon(iconName), el('span', { class: 'lbl', text: label }), ...trail])
    b.addEventListener('click', run)
    return b
  }

  private drill(k: View, iconName: IconName, label: string): HTMLElement {
    const b = this.row(k, iconName, label, () => this.show(k), [el('span', { class: 'go' }, [icon('forward')])])
    b.setAttribute('aria-haspopup', 'true')
    return b
  }

  private mainView(): Node[] {
    const h = this.host
    const input = (k: string, iconName: IconName, label: string, on: boolean, run?: () => void) => {
      const b = el('button', {
        type: 'button',
        class: 'input-toggle',
        'data-k': k,
        'aria-pressed': String(on),
        'aria-label': run ? label : `${label}, ${SOON}`,
        title: run ? label : `${label} \u2014 ${SOON}`
      }, [icon(iconName)])
      if (run) b.addEventListener('click', run)
      else b.disabled = true
      return b
    }
    const live = !h.inputUnsupported
    const kb = input('keyboard', 'keyboard', 'Keyboard input', live && h.prefs.keyboard, live ? () => h.setInput('keyboard', !h.prefs.keyboard) : undefined)
    const mouse = input('mouse', 'mouse', 'Mouse input', live && h.prefs.mouse, live ? () => h.setInput('mouse', !h.prefs.mouse) : undefined)
    const stats = seg('Stats overlay', [['off', 'off'], ['basic', 'basic'], ['detailed', 'detailed']], h.statsMode, (m: StatsMode) => h.setStats(m))
    stats.dataset.k = 'stats'
    return [
      el('div', { class: 'inputs' }, [kb, mouse, input('gamepad', 'gamepad', 'Gamepad input', false), input('mic', 'mic', 'Microphone', false)]),
      sep(),
      this.row('fullscreen', h.isFullscreen ? 'contract' : 'expand', h.isFullscreen ? 'Exit fullscreen' : 'Fullscreen', () => h.toggleFullscreen()),
      this.drill('shortcuts', 'keyboard', 'Send shortcut'),
      el('div', { class: 'menu-row static' }, [icon('stats'), el('span', { class: 'lbl', text: 'Stats overlay', 'aria-hidden': 'true' }), stats]),
      sep(),
      this.row('commands', 'cmd', 'All commands', () => { this.close(false); h.openCommands() }, [el('span', { class: 'keys' }, kbds(modKey(), 'K'))]),
      this.drill('settings', 'sliders', 'Session settings'),
      this.row('edit', 'edit', `Edit ${h.name}`, () => { this.close(false); h.edit() }),
      this.row('log', 'log', 'Connection log', () => { this.close(false); h.showLog() }),
      sep(),
      this.row('disconnect', 'close', 'Disconnect', () => { this.close(false); h.disconnect() })
    ]
  }

  private header(title: string, trail: HTMLElement): HTMLElement {
    const back = el('button', { type: 'button', class: 'menu-back', 'data-k': 'back', 'aria-label': `Back from ${title}` }, [icon('back'), el('span', { text: title })])
    back.addEventListener('click', () => this.show('main', this.view))
    return el('div', { class: 'menu-head' }, [back, trail])
  }

  private shortcutsView(): Node[] {
    const h = this.host
    const other: HostOS = this.os === 'mac' ? 'windows' : 'mac'
    const osBtn = el('button', {
      type: 'button',
      class: 'menu-aside mono',
      'data-k': 'os',
      text: OS_LABEL[this.os],
      'aria-label': `Host keyboard: ${OS_LABEL[this.os]}. Switch to ${OS_LABEL[other]}`,
      title: `Switch to ${OS_LABEL[other]} shortcuts`
    })
    osBtn.addEventListener('click', () => {
      this.os = other
      localStorage.setItem(OS_PREF, other)
      this.refresh()
    })
    const nodes: Node[] = [this.header('Send shortcut', osBtn)]
    if (!h.canSendKeys) {
      nodes.push(el('p', { class: 'menu-note', text: h.inputUnsupported ? 'The agent does not accept input.' : 'Turn on keyboard input to send shortcuts.' }))
    }
    SHORTCUTS[this.os].forEach((group, gi) => {
      if (gi) nodes.push(sep())
      group.forEach((s, i) => {
        const status = el('span', { class: 'sent', 'aria-live': 'polite' })
        const b = el('button', { type: 'button', class: 'menu-row chord', 'data-k': `sc-${gi}-${i}` }, [
          el('span', { class: 'keys' }, kbds(...s.keys)),
          el('span', { class: 'lbl', text: s.label }),
          status
        ])
        b.disabled = !h.canSendKeys
        b.addEventListener('click', () => {
          if (!h.sendChord(s.codes)) return
          b.classList.remove('flash')
          void b.offsetWidth
          b.classList.add('flash')
          status.textContent = 'sent'
          window.setTimeout(() => { status.textContent = '' }, 1200)
        })
        nodes.push(b)
      })
    })
    return nodes
  }

  private settingsView(): Node[] {
    const h = this.host
    const p = h.prefs
    const reset = el('button', { type: 'button', class: 'menu-aside', 'data-k': 'reset', text: 'Reset' })
    reset.title = 'Back to your defaults from Settings'
    reset.addEventListener('click', () => {
      h.resetPrefs()
      this.refresh()
    })
    const setting = (k: string, label: string, hint: string, control: HTMLElement) => {
      control.dataset.k = k
      const id = uid('set')
      control.setAttribute('aria-labelledby', id)
      return el('div', { class: 'set-row' }, [el('span', { class: 'set-label', id }, [label, ...(hint ? [el('small', { text: hint })] : [])]), control])
    }
    const group = (name: string, note = '') => el('div', { class: 'menu-group' }, [name, ...(note ? [el('small', { text: note })] : [])])
    const pick = <K extends keyof Settings>(key: K, options: Array<[Settings[K], string]>) =>
      seg(key, options as Array<[string | number, string]>, p[key] as string | number, v => {
        h.setPref(key, v as Settings[K])
        this.refresh()
      })
    const micPicker = el('span', { class: 'dropdown small' }, [el('select', { disabled: '' }, [el('option', { text: 'Not available' })]), icon('chevron')])
    const clip = el('div', { class: 'chips', role: 'group' }, ['send', 'receive'].map(t => el('button', { type: 'button', class: 'chip', 'aria-pressed': 'false', disabled: '', text: t })))
    return [
      this.header('Session settings', reset),
      group('Stream', 'bitrate and frame rate restart the stream'),
      setting('bitrate', 'Bitrate', 'Mbps', pick('bitrate', [['auto', 'auto'], ['10', '10'], ['25', '25'], ['50', '50']])),
      setting('fps', 'Frame rate', 'fps', pick('fps', [[30, '30'], [60, '60']])),
      setting('scaling', 'Scaling', '', pick('scaling', [['fit', 'fit'], ['1:1', '1:1']])),
      group('Audio', SOON),
      setting('sound', 'Sound', '', seg('Sound', [['off', 'off'], ['on', 'on']], 'off', () => {}, true)),
      setting('mic', 'Microphone', '', micPicker),
      group('Input'),
      setting('clipboard', 'Clipboard', SOON, clip),
      setting('browserKeys', 'Browser keys', 'in fullscreen', pick('browserKeys', [['local', 'local'], ['host', 'host']]))
    ]
  }
}

function sep(): HTMLElement {
  return el('div', { class: 'sep', role: 'separator' })
}
