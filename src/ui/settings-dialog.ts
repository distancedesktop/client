import { el } from '../util'
import { DEFAULTS, loadSettings, saveSettings, type Settings } from '../settings'
import { closeDialog, select, toggle, uid } from './controls'
import { loadRelayConfig, saveRelayConfig } from '../relay'

type Key = keyof Settings
type Row = [label: string, key: Key, hint?: string]

const SOON = 'not supported yet'

const OPTIONS: { [K in Key]?: Array<[Settings[K], string]> } = {
  bitrate: [['auto', 'Auto'], ['10', '10 Mbps'], ['25', '25 Mbps'], ['50', '50 Mbps']],
  fps: [[30, '30 fps'], [60, '60 fps']],
  scaling: [['fit', 'Fit to window'], ['1:1', '1:1 pixels']],
  browserKeys: [['host', 'Send to host'], ['local', 'Keep local']],
  stats: [['off', 'Off'], ['basic', 'Basic'], ['detailed', 'Detailed']],
  micDevice: [['default', 'System default']],
  decoder: [['auto', 'Auto'], ['hardware', 'Hardware'], ['software', 'Software']]
}

// Groups in two balanced columns; a group-level note marks a whole group the
// agent cannot act on yet.
const COLUMNS: Array<Array<[string, Row[], string?]>> = [
  [
    ['Stream', [['Bitrate', 'bitrate'], ['Frame rate', 'fps'], ['Scaling', 'scaling'], ['Start in fullscreen', 'startFullscreen']]],
    ['Input', [['Keyboard', 'keyboard'], ['Mouse', 'mouse'], ['Gamepad', 'gamepad', SOON], ['Browser keys', 'browserKeys', 'in fullscreen']]]
  ],
  [
    ['Audio', [['Sound', 'sound'], ['Microphone', 'microphone'], ['Microphone device', 'micDevice']], SOON],
    ['Clipboard', [['Copy to host', 'clipboardToHost'], ['Copy from host', 'clipboardFromHost']], SOON],
    ['Diagnostics', [['Stats overlay', 'stats'], ['Video decoder', 'decoder', SOON]]]
  ]
]

// Client-wide defaults for new sessions in this browser, saved as they change.
export class SettingsDialog {
  private dialog: HTMLDialogElement
  private settings: Settings = loadSettings()

  constructor() {
    this.dialog = el('dialog', { class: 'panel-dialog settings', 'aria-labelledby': 'settings-title' })
    this.dialog.addEventListener('cancel', (e) => {
      e.preventDefault()
      closeDialog(this.dialog)
    })
    document.body.append(this.dialog)
  }

  open(): void {
    this.settings = loadSettings()
    this.render()
    if (!this.dialog.open) this.dialog.showModal()
    this.dialog.querySelector<HTMLElement>('.btn.primary')?.focus()
  }

  private set<K extends Key>(key: K, value: Settings[K]): void {
    this.settings = { ...this.settings, [key]: value }
    saveSettings(this.settings)
  }

  private render(): void {
    const done = el('button', { type: 'button', class: 'btn primary', text: 'Done' })
    done.addEventListener('click', () => closeDialog(this.dialog))
    const reset = el('button', { type: 'button', class: 'btn ghost', text: 'Reset all' })
    reset.addEventListener('click', () => {
      this.settings = { ...DEFAULTS }
      saveSettings(this.settings)
      this.render()
      this.dialog.querySelector<HTMLElement>('.btn.ghost')?.focus()
    })
    const relay = loadRelayConfig()
    const relayUrl = el('input', { type: 'url', class: 'in mono', value: relay.baseUrl, placeholder: 'https://relay.example', autocomplete: 'off', spellcheck: 'false' })
    const relayToken = el('input', { type: 'password', class: 'in mono', value: relay.accessToken, placeholder: 'access token', autocomplete: 'off', spellcheck: 'false' })
    const relayError = el('p', { class: 'field-error', role: 'alert' })
    const saveRelay = () => {
      try {
        const before = loadRelayConfig()
        saveRelayConfig({ baseUrl: relayUrl.value, accessToken: relayToken.value })
        const after = loadRelayConfig()
        if (after.baseUrl !== before.baseUrl && after.accessToken === '') relayToken.value = ''
        relayError.textContent = ''
      } catch (err) {
        relayError.textContent = err instanceof Error ? err.message : 'Invalid relay URL'
      }
    }
    relayUrl.addEventListener('change', saveRelay)
    relayToken.addEventListener('change', saveRelay)
    const relaySection = el('section', { class: 'relay-settings' }, [
      el('h3', { text: 'Relay' }),
      el('div', { class: 'group relay-grid' }, [
        el('label', { class: 'set-label', text: 'Base URL' }), relayUrl,
        el('label', { class: 'set-label', text: 'Access token' }), relayToken
      ]),
      relayError,
      el('p', { class: 'hint', text: 'The relay must use HTTPS. The token is stored in this browser and never sent in candidate URLs.' })
    ])
    this.dialog.replaceChildren(el('div', { class: 'panel' }, [
      el('header', {}, [
        el('h2', { id: 'settings-title', text: 'Settings' }),
        el('p', { class: 'hint', text: 'Defaults for new sessions in this browser' })
      ]),
      relaySection,
      el('div', { class: 'cols' }, COLUMNS.map(groups => el('div', { class: 'col' }, groups.map(([name, rows, note]) => {
        const head = el('h3', { id: uid('grp') }, [name, ...(note ? [el('span', { class: 'soon', text: note })] : [])])
        return el('section', { 'aria-labelledby': head.id }, [head, el('div', { class: 'group' }, rows.map(r => this.row(...r)))])
      })))),
      el('footer', { class: 'acts' }, [reset, el('span', { class: 'sp' }), done])
    ]))
  }

  private row(label: string, key: Key, hint?: string): HTMLElement {
    const value = this.settings[key]
    const options = OPTIONS[key] as Array<[string | number, string]> | undefined
    const name = hint === SOON ? `${label}, ${SOON}` : label
    const control = options
      ? select(name, options, value as string | number, v => this.set(key, v as Settings[Key]))
      : toggle(name, value as boolean, on => this.set(key, on as Settings[Key]))
    return el('div', { class: 'set-row' }, [
      el('span', { class: 'set-label' }, [label, ...(hint ? [el('small', { text: hint })] : [])]),
      control
    ])
  }
}
