import type { ConnectionConfig } from '../types'
import { el } from '../util'
import { iconButton } from './icons'
import { isValidFingerprint, normalizeFingerprint } from '../transport'

const STORAGE_KEY = 'distance-connections'

// How many rotated fingerprints to keep per connection. The agent rotates when
// fewer than 7 days remain on a 14-day cert, so a handful covers any realistic
// gap between client sessions.
const MAX_FINGERPRINTS = 4

// Viewer tokens are never persisted: StreamPanel asks for one at connect time
// and keeps it in memory. Older clients stored it with the host, so it is
// scrubbed from storage on load and stripped defensively on every save.
function withoutToken(conn: ConnectionConfig): ConnectionConfig {
  const copy: Record<string, unknown> = { ...conn }
  delete copy.token
  return copy as unknown as ConnectionConfig
}

export function loadConnections(): ConnectionConfig[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) return []
    const conns = parsed.filter((c): c is ConnectionConfig => !!c && typeof c === 'object')
    if (conns.some(c => 'token' in c)) saveConnections(conns)
    return conns.map(withoutToken)
  } catch {
    return []
  }
}

export function saveConnections(conns: ConnectionConfig[]): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(conns.map(withoutToken)))
}

export interface AppendResult {
  changed: boolean
  fingerprints: string[]
}

/**
 * Append a fingerprint to a stored connection, newest first, deduped and capped.
 * Used for the connect-time push and for mid-stream rotation broadcasts.
 */
export function appendFingerprint(id: string, fingerprint: string): AppendResult {
  const normalized = normalizeFingerprint(fingerprint)
  const conns = loadConnections()
  const conn = conns.find(c => c.id === id)
  if (!conn) return { changed: false, fingerprints: [] }

  const existing = (conn.fingerprints ?? []).map(normalizeFingerprint).filter(fp => fp.length > 0)
  if (existing[0] === normalized) return { changed: false, fingerprints: existing }

  const next = [normalized, ...existing.filter(fp => fp !== normalized)].slice(0, MAX_FINGERPRINTS)
  conn.fingerprints = next
  saveConnections(conns)
  return { changed: true, fingerprints: next }
}

export interface SidebarCallbacks {
  onSelect: (config: ConnectionConfig) => void
  onDelete: (id: string) => void
  onAdd: (config: ConnectionConfig) => void
  onUpdate: (config: ConnectionConfig) => void
  onCollapse: () => void
}

const DEFAULT_PORT = 52020
let fieldSeq = 0

// Split a pasted endpoint into host and port. IPv6 needs brackets for the
// port to be unambiguous; bare IPv6 (several colons, no brackets) is left as a host.
export function splitHostPort(value: string): { host: string, port?: string } {
  const clean = value.trim().replace(/^https?:\/\//, '').replace(/\/$/, '')
  const bracketed = clean.match(/^(\[[^\]]+\]):(\d{1,5})$/)
  if (bracketed) return { host: bracketed[1], port: bracketed[2] }
  const plain = clean.match(/^([^:]+):(\d{1,5})$/)
  if (plain) return { host: plain[1], port: plain[2] }
  return { host: clean }
}

export class Sidebar {
  private root: HTMLElement
  private cbs: SidebarCallbacks
  private connections: ConnectionConfig[]
  private statuses: Record<string, string> = {}
  private rows = new Map<string, HTMLElement>()
  private activeId: string | null = null
  private session: HTMLElement | null = null
  // null: list view. A string id edits that connection, '' adds a new one.
  private editing: string | null = null

  constructor(root: HTMLElement, cbs: SidebarCallbacks) {
    this.root = root
    this.cbs = cbs
    this.connections = loadConnections()
    if (this.connections.length === 0) this.editing = ''
  }

  updateStatus(id: string, status: string): void {
    this.statuses[id] = status
    const row = this.rows.get(id)
    if (row) row.dataset.status = status
  }

  setConnections(conns: ConnectionConfig[]): void {
    this.connections = conns
    saveConnections(conns)
    if (conns.length === 0) this.editing = ''
    this.render()
  }

  // Re-read from storage without clobbering it, for changes made elsewhere
  // (a cached fingerprint push, for instance). An open form is left alone so
  // a background update never wipes what the user is typing.
  reload(): void {
    this.connections = loadConnections()
    if (this.editing === null) this.render()
  }

  // The active connection's row hosts the session controls of its StreamPanel.
  setActive(id: string | null, session: HTMLElement | null): void {
    this.activeId = id
    this.session = session
    if (this.editing === null) this.render()
  }

  showForm(id = ''): void {
    this.editing = id
    this.render()
  }

  // Focus a row control, falling back to the active row, then the first row.
  focusRow(id: string | null = null, part: 'main' | 'edit' = 'main'): void {
    const q = (sel: string) => this.root.querySelector<HTMLElement>(sel)
    const target = (id ? q(`.conn[data-id="${CSS.escape(id)}"] .conn-${part}`) : null)
      ?? q('.conn.active .conn-main') ?? q('.conn-main') ?? q('input, button')
    target?.focus()
  }

  render(): void {
    // Rebuilding the list must not throw away keyboard focus.
    const focused = document.activeElement instanceof HTMLElement && this.root.contains(document.activeElement)
      ? document.activeElement
      : null
    const focusId = focused?.closest<HTMLElement>('.conn')?.dataset.id
    const focusCls = focused?.classList.contains('conn-edit') ? '.conn-edit' : '.conn-main'
    this.build()
    // Session controls are moved, not rebuilt, so whatever had focus in them
    // (the token field, say) can simply keep it.
    if (focused?.isConnected && this.session?.contains(focused)) focused.focus()
    else if (focusId && this.editing === null) {
      this.root.querySelector<HTMLElement>(`.conn[data-id="${CSS.escape(focusId)}"] ${focusCls}`)?.focus()
    }
  }

  private build(): void {
    this.rows.clear()
    if (this.editing !== null) {
      const conn = this.connections.find(c => c.id === this.editing) ?? null
      this.root.replaceChildren(this.header(conn ? 'Edit connection' : 'New connection', false), this.form(conn))
      return
    }
    const list = el('ul', { class: 'conn-list' })
    for (const conn of this.connections) list.append(this.row(conn))
    list.addEventListener('keydown', (e) => this.onListKey(e))
    this.root.replaceChildren(this.header('Connections', true), list)
  }

  private header(title: string, withAdd: boolean): HTMLElement {
    const head = el('div', { class: 'side-head' }, [el('h1', { class: 'side-title', text: title })])
    if (withAdd) {
      const add = iconButton('plus', 'Add connection')
      add.addEventListener('click', () => this.showForm())
      head.append(add)
    }
    const collapse = iconButton('sidebar', 'Hide sidebar')
    collapse.setAttribute('aria-keyshortcuts', 'Control+B Meta+B')
    collapse.addEventListener('click', () => this.cbs.onCollapse())
    head.append(collapse)
    return head
  }

  private row(conn: ConnectionConfig): HTMLElement {
    const active = conn.id === this.activeId
    const li = el('li', { class: active ? 'conn active' : 'conn' })
    li.dataset.status = this.statuses[conn.id] ?? 'disconnected'
    li.dataset.id = conn.id
    this.rows.set(conn.id, li)

    const main = el('button', { class: 'conn-main', type: 'button' })
    if (active) main.setAttribute('aria-current', 'true')
    main.append(
      el('span', { class: 'conn-dot', 'aria-hidden': 'true' }),
      el('span', { class: 'conn-name', text: conn.name }),
      el('span', { class: 'conn-host', text: `${conn.host}:${conn.port}` })
    )
    main.addEventListener('click', () => this.cbs.onSelect(conn))

    const edit = iconButton('edit', `Edit ${conn.name}`, 'conn-edit')
    edit.addEventListener('click', () => this.showForm(conn.id))

    li.append(el('div', { class: 'conn-row' }, [main, edit]))
    if (active && this.session) li.append(this.session)
    return li
  }

  private onListKey(e: KeyboardEvent): void {
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End']
    if (!keys.includes(e.key) || !(e.target as HTMLElement).classList.contains('conn-main')) return
    const buttons = [...this.root.querySelectorAll<HTMLButtonElement>('.conn-main')]
    const i = buttons.indexOf(e.target as HTMLButtonElement)
    const next = e.key === 'Home' ? 0
      : e.key === 'End' ? buttons.length - 1
        : Math.min(buttons.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))
    e.preventDefault()
    buttons[next]?.focus()
  }

  private closeForm(): void {
    const edited = this.editing
    this.editing = this.connections.length === 0 ? '' : null
    this.render()
    this.focusRow(edited || null, 'edit')
  }

  private form(conn: ConnectionConfig | null): HTMLElement {
    const form = el('form', { class: 'conn-form', novalidate: '' })
    const firstRun = this.connections.length === 0

    const name = input('text', { placeholder: 'Optional', autocomplete: 'off', spellcheck: 'false' })
    const host = input('text', { placeholder: 'hostname or IP', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off', 'aria-label': 'Host' })
    const port = input('text', { inputmode: 'numeric', autocomplete: 'off', class: 'port', 'aria-label': 'Port', maxlength: '5' })
    const fp = el('textarea', { rows: '2', spellcheck: 'false', autocomplete: 'off', class: 'mono', placeholder: 'SHA-256, 64 hex characters' })

    const uid = `form-${++fieldSeq}`
    const nameField = field('Name', name)
    const hostError = el('p', { class: 'field-error', id: `${uid}-addr-err`, role: 'alert' })
    const hostField = {
      root: el('fieldset', { class: 'field' }, [
        el('legend', { text: 'Address' }),
        el('div', { class: 'pair' }, [host, el('span', { class: 'pair-sep', text: ':', 'aria-hidden': 'true' }), port]),
        hostError
      ]),
      error: hostError
    }
    host.setAttribute('aria-describedby', hostError.id)
    port.setAttribute('aria-describedby', hostError.id)

    // Agents started with --cert/--key (or fronted by a reverse proxy) serve a
    // certificate the browser already trusts. There is no cert manager in that
    // mode, so there is no fingerprint to pin and none gets pushed.
    const pinRadio = input('radio', { name: `${uid}-cert`, value: 'pin' })
    const caRadio = input('radio', { name: `${uid}-cert`, value: 'ca' })
    const segmented = el('div', { class: 'segmented', role: 'radiogroup', 'aria-label': 'Certificate' }, [
      el('label', {}, [pinRadio, el('span', { text: 'Fingerprint' })]),
      el('label', {}, [caRadio, el('span', { text: 'Trusted CA' })])
    ])
    const fpHint = el('p', { class: 'field-hint' }, [code('distance-agent --fingerprint')])
    const caHint = el('p', {
      class: 'field-hint',
      text: 'For a reverse proxy or a CA-signed --cert. The browser validates it; self-signed certificates won\u2019t connect.'
    })
    const fpError = el('p', { class: 'field-error', id: `${uid}-err`, role: 'alert' })
    fp.setAttribute('aria-describedby', fpError.id)
    fp.setAttribute('aria-label', 'SHA-256 fingerprint')
    const certField = el('fieldset', { class: 'field' }, [el('legend', { text: 'Certificate' }), segmented, fp, fpError, fpHint, caHint])

    const original = conn ? normalizeFingerprint(conn.fingerprints[0] ?? '') : ''
    const olderPins = conn && !conn.trustedCert ? conn.fingerprints.length - 1 : 0
    if (olderPins > 0) {
      fpHint.prepend(el('span', {
        class: 'hint-line',
        text: `Also pinning ${olderPins} rotated fingerprint${olderPins > 1 ? 's' : ''}; editing this replaces ${olderPins > 1 ? 'them' : 'it'}.`
      }))
    }

    const syncCert = () => {
      const ca = caRadio.checked
      fp.hidden = ca
      fpHint.hidden = ca
      caHint.hidden = !ca
      setError(fp, fpError, '')
    }
    pinRadio.addEventListener('change', syncCert)
    caRadio.addEventListener('change', syncCert)

    name.value = conn?.name ?? ''
    host.value = conn?.host ?? ''
    port.value = String(conn?.port ?? DEFAULT_PORT)
    fp.value = conn && !conn.trustedCert ? (conn.fingerprints[0] ?? '') : ''
    ;(conn?.trustedCert ? caRadio : pinRadio).checked = true
    syncCert()

    // Pasting "host:port" into the address splits it.
    const syncNamePlaceholder = () => { name.placeholder = host.value.trim() || 'Optional' }
    const splitHost = () => {
      const parsed = splitHostPort(host.value)
      if (!parsed.port) return
      host.value = parsed.host
      port.value = parsed.port
      syncNamePlaceholder()
    }
    host.addEventListener('change', splitHost)
    host.addEventListener('input', syncNamePlaceholder)
    syncNamePlaceholder()

    host.addEventListener('input', () => setError(host, hostField.error, ''))
    fp.addEventListener('input', () => setError(fp, fpError, ''))
    port.addEventListener('input', () => setError(port, hostField.error, ''))

    const actions = el('div', { class: 'form-actions' })
    if (conn) {
      const remove = el('button', { type: 'button', class: 'btn btn-ghost btn-danger', text: 'Remove' })
      let armed: number | undefined
      const disarm = () => {
        window.clearTimeout(armed)
        armed = undefined
        remove.textContent = 'Remove'
        remove.classList.remove('armed')
      }
      remove.addEventListener('click', () => {
        if (armed === undefined) {
          remove.textContent = 'Confirm remove'
          remove.classList.add('armed')
          armed = window.setTimeout(disarm, 4000)
          return
        }
        disarm()
        this.editing = null
        this.cbs.onDelete(conn.id)
      })
      remove.addEventListener('blur', disarm)
      actions.append(remove)
    }
    actions.append(el('span', { class: 'spacer' }))
    if (!firstRun) {
      const cancel = el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel' })
      cancel.addEventListener('click', () => this.closeForm())
      actions.append(cancel)
    }
    actions.append(el('button', { type: 'submit', class: 'btn btn-primary', text: conn ? 'Save' : 'Add' }))

    const tokenNote = el('p', { class: 'field-hint form-note', text: 'The viewer token is asked for when you connect and is never saved.' })

    form.append(nameField.root, hostField.root, certField, tokenNote, actions)
    form.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !firstRun) {
        e.preventDefault()
        this.closeForm()
      }
    })

    form.addEventListener('submit', (e) => {
      e.preventDefault()
      splitHost()
      const hostValue = host.value.trim()
      const portValue = port.value.trim() === '' ? DEFAULT_PORT : Number(port.value.trim())
      const trustedCert = caRadio.checked
      const fpValue = normalizeFingerprint(fp.value)

      const errors: Array<[HTMLElement, HTMLElement, string]> = []
      if (!hostValue) errors.push([host, hostField.error, 'Required'])
      else if (!Number.isInteger(portValue) || portValue < 1 || portValue > 65535) errors.push([port, hostField.error, 'Port must be 1\u201365535'])
      // Without trusted-cert mode the fingerprint is mandatory: pinning is the
      // only way to reach the agent's self-signed cert, and saving an empty list
      // would produce a connection that StreamPanel.connect always rejects.
      if (!trustedCert && !isValidFingerprint(fpValue)) {
        errors.push([fp, fpError, fpValue
          ? 'Expected 64 hex characters (SHA-256)'
          : 'Required, or switch to Trusted CA'])
      }
      for (const [ctl, out, msg] of errors) setError(ctl, out, msg)
      if (errors.length) {
        errors[0][0].focus()
        return
      }

      // An explicit edit replaces the pinned set: a fingerprint the user
      // removed must not stay trusted. Untouched, the stored list (which may
      // have gained a rotation push while the form was open) is kept.
      const stored = conn ? loadConnections().find(c => c.id === conn.id) ?? conn : null
      const keepPins = stored && !stored.trustedCert && !trustedCert && fpValue === original
      const config: ConnectionConfig = {
        id: stored?.id ?? crypto.randomUUID(),
        name: name.value.trim() || hostValue,
        host: hostValue,
        port: portValue,
        fingerprints: trustedCert ? [] : keepPins ? stored.fingerprints : [fpValue],
        trustedCert
      }
      this.editing = null
      if (stored) this.cbs.onUpdate(config)
      else this.cbs.onAdd(config)
      // A session opened by the save has already moved focus to its token gate.
      if (!this.root.contains(document.activeElement)) this.focusRow(config.id, stored ? 'edit' : 'main')
    })

    queueMicrotask(() => (conn ? name : host).focus())
    return form
  }
}

function input(type: string, attrs: Record<string, string> = {}): HTMLInputElement {
  return el('input', { type, ...attrs })
}

function code(text: string): HTMLElement {
  return el('code', { text })
}

function field(label: string, control: HTMLElement) {
  const id = `f-${++fieldSeq}`
  control.id = id
  const error = el('p', { class: 'field-error', id: `${id}-err`, role: 'alert' })
  control.setAttribute('aria-describedby', error.id)
  return { root: el('div', { class: 'field' }, [el('label', { for: id, text: label }), control, error]), error }
}

function setError(ctl: HTMLElement, out: HTMLElement, msg: string): void {
  out.textContent = msg
  if (msg) ctl.setAttribute('aria-invalid', 'true')
  else ctl.removeAttribute('aria-invalid')
}
