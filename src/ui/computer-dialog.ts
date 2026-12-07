import type { ConnectionConfig } from '../types'
import { el } from '../util'
import { loadConnections, splitHostPort, DEFAULT_PORT, DEFAULT_AUTH_PORT, DEFAULT_SECURE_AUTH_PORT } from '../store'
import { closeDialog, uid } from './controls'

export interface ComputerDialogCallbacks {
  onAdd: (config: ConnectionConfig) => void
  onUpdate: (config: ConnectionConfig) => void
  onRemove: (id: string) => void
}

// Add or edit a saved computer. Certificates and keys are established by the
// first pairing exchange; users only provide addresses here.
export class ComputerDialog {
  private dialog: HTMLDialogElement
  private cbs: ComputerDialogCallbacks

  constructor(cbs: ComputerDialogCallbacks) {
    this.cbs = cbs
    this.dialog = el('dialog', { class: 'panel-dialog computer' })
    this.dialog.addEventListener('cancel', (e) => {
      e.preventDefault()
      closeDialog(this.dialog)
    })
    document.body.append(this.dialog)
  }

  get isOpen(): boolean {
    return this.dialog.open
  }

  open(conn: ConnectionConfig | null, prefill?: { host: string, port?: string }): void {
    const titleId = uid('dlg')
    this.dialog.setAttribute('aria-labelledby', titleId)
    this.dialog.replaceChildren(this.form(conn, prefill, titleId))
    if (!this.dialog.open) this.dialog.showModal()
    ;(this.dialog.querySelector<HTMLElement>(conn ? '[name="name"]' : '[name="host"]'))?.focus()
  }

  private form(conn: ConnectionConfig | null, prefill: { host: string, port?: string } | undefined, titleId: string): HTMLElement {
    const form = el('form', { class: 'panel', novalidate: '' })
    const id = uid('form')

    const name = input('text', { name: 'name', id: `${id}-name`, placeholder: 'Optional', autocomplete: 'off', spellcheck: 'false' })
    const host = input('text', { name: 'host', id: `${id}-host`, class: 'mono', placeholder: 'hostname or IP', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off' })
    const port = input('text', { name: 'port', class: 'mono', inputmode: 'numeric', autocomplete: 'off', 'aria-label': 'WebTransport port', maxlength: '5' })
    const authPort = input('text', { name: 'auth-port', id: `${id}-auth-port`, class: 'mono', inputmode: 'numeric', autocomplete: 'off', maxlength: '5' })
    const nameError = el('p', { class: 'field-error', id: `${id}-name-err`, role: 'alert' })
    const hostError = el('p', { class: 'field-error', id: `${id}-addr-err`, role: 'alert' })
    const authError = el('p', { class: 'field-error', id: `${id}-auth-err`, role: 'alert' })
    name.setAttribute('aria-describedby', nameError.id)
    host.setAttribute('aria-describedby', hostError.id)
    port.setAttribute('aria-describedby', hostError.id)
    authPort.setAttribute('aria-describedby', authError.id)

    const pinRadio = input('radio', { name: `${id}-cert`, value: 'pin' })
    const caRadio = input('radio', { name: `${id}-cert`, value: 'ca' })
    const segmented = el('div', { class: 'seg wide', role: 'radiogroup', 'aria-label': 'Certificate' }, [
      el('label', {}, [pinRadio, el('span', { text: 'Pairing pin' })]),
      el('label', {}, [caRadio, el('span', { text: 'Trusted CA' })])
    ])
    ;(conn?.trustedCert ? caRadio : pinRadio).checked = true

    name.value = conn?.name ?? ''
    host.value = conn?.host ?? prefill?.host ?? ''
    port.value = String(conn?.port ?? prefill?.port ?? DEFAULT_PORT)
    const defaultAuthPort = () => caRadio.checked ? DEFAULT_SECURE_AUTH_PORT : DEFAULT_AUTH_PORT
    authPort.value = String(conn?.authPort ?? defaultAuthPort())

    const syncAuthPortDefault = (previous: number) => {
      if (!conn?.authPort && Number(authPort.value) === previous) authPort.value = String(defaultAuthPort())
    }
    pinRadio.addEventListener('change', () => syncAuthPortDefault(DEFAULT_SECURE_AUTH_PORT))
    caRadio.addEventListener('change', () => syncAuthPortDefault(DEFAULT_AUTH_PORT))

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

    host.addEventListener('input', () => setError(host, hostError, ''))
    port.addEventListener('input', () => setError(port, hostError, ''))
    authPort.addEventListener('input', () => setError(authPort, authError, ''))

    const actions = el('div', { class: 'acts' })
    if (conn) {
      const remove = el('button', { type: 'button', class: 'btn ghost danger', text: 'Remove' })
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
        closeDialog(this.dialog, () => this.cbs.onRemove(conn.id))
      })
      remove.addEventListener('blur', disarm)
      actions.append(remove)
    }
    const cancel = el('button', { type: 'button', class: 'btn ghost', text: 'Cancel' })
    cancel.addEventListener('click', () => closeDialog(this.dialog))
    actions.append(el('span', { class: 'sp' }), cancel, el('button', { type: 'submit', class: 'btn primary', text: conn ? 'Save' : 'Add' }))

    form.append(
      el('h2', { id: titleId, text: conn ? `Edit ${conn.name}` : 'Add computer' }),
      el('div', { class: 'f' }, [el('label', { for: name.id, text: 'Name' }), name, nameError]),
      el('fieldset', { class: 'f' }, [
        el('legend', { text: 'Address' }),
        el('div', { class: 'pair' }, [host, el('span', { text: ':', 'aria-hidden': 'true' }), port]),
        hostError
      ]),
      el('div', { class: 'f' }, [el('label', { for: authPort.id, text: 'API / WebSocket port' }), authPort, authError]),
      el('fieldset', { class: 'f' }, [
        el('legend', { text: 'Certificate' }),
        segmented,
        el('p', { class: 'hint', text: 'Pairing pin uses the agent’s plaintext API port with pairing-key session encryption. Trusted CA uses HTTPS/WSS for a reverse proxy or CA-signed certificate the browser already trusts.' })
      ]),
      el('p', { class: 'hint', text: 'On the first connect Distance asks for the six-digit code shown by distance-agent pair. No token or certificate fingerprint is needed.' }),
      actions
    )

    form.addEventListener('submit', (e) => {
      e.preventDefault()
      splitHost()
      const hostValue = host.value.trim()
      const portValue = port.value.trim() === '' ? DEFAULT_PORT : Number(port.value.trim())
      const trustedCert = caRadio.checked
      const modeAuthDefault = trustedCert ? DEFAULT_SECURE_AUTH_PORT : DEFAULT_AUTH_PORT
      const authPortValue = authPort.value.trim() === '' ? modeAuthDefault : Number(authPort.value.trim())

      const errors: Array<[HTMLElement, HTMLElement, string]> = []
      if (!hostValue) errors.push([host, hostError, 'Required'])
      else if (!Number.isInteger(portValue) || portValue < 1 || portValue > 65535) errors.push([port, hostError, 'WebTransport port must be 1–65535'])
      if (!Number.isInteger(authPortValue) || authPortValue < 1 || authPortValue > 65535) errors.push([authPort, authError, 'API port must be 1–65535'])
      for (const [ctl, out, msg] of errors) setError(ctl, out, msg)
      if (errors.length) {
        errors[0][0].focus()
        return
      }

      const stored = conn ? loadConnections().find(c => c.id === conn.id) ?? conn : null
      const config: ConnectionConfig = {
        id: stored?.id ?? crypto.randomUUID(),
        name: name.value.trim() || hostValue,
        host: hostValue,
        port: portValue,
        fingerprints: trustedCert || stored?.trustedCert ? [] : stored?.fingerprints ?? [],
        authPort: authPortValue === modeAuthDefault ? undefined : authPortValue,
        trustedCert
      }
      closeDialog(this.dialog, () => stored ? this.cbs.onUpdate(config) : this.cbs.onAdd(config))
    })
    return form
  }
}

function input(type: string, attrs: Record<string, string> = {}): HTMLInputElement {
  const node = el('input', { type, ...attrs })
  if (type !== 'radio') node.classList.add('in')
  return node
}

function setError(ctl: HTMLElement, out: HTMLElement, msg: string): void {
  out.textContent = msg
  if (msg) ctl.setAttribute('aria-invalid', 'true')
  else ctl.removeAttribute('aria-invalid')
}
