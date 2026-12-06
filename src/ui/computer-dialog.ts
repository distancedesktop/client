import type { ConnectionConfig } from '../types'
import { el } from '../util'
import { isValidFingerprint, normalizeFingerprint } from '../transport'
import { loadConnections, splitHostPort, DEFAULT_PORT } from '../store'
import { closeDialog, uid } from './controls'

export interface ComputerDialogCallbacks {
  onAdd: (config: ConnectionConfig) => void
  onUpdate: (config: ConnectionConfig) => void
  onRemove: (id: string) => void
}

// Add or edit a saved computer. The viewer token is never part of it.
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
    const port = input('text', { name: 'port', class: 'mono', inputmode: 'numeric', autocomplete: 'off', 'aria-label': 'Port', maxlength: '5' })
    const fp = el('textarea', { rows: '2', spellcheck: 'false', autocomplete: 'off', class: 'in mono', placeholder: 'SHA-256, 64 hex characters', 'aria-label': 'SHA-256 fingerprint' })
    const nameError = el('p', { class: 'field-error', id: `${id}-name-err`, role: 'alert' })
    const hostError = el('p', { class: 'field-error', id: `${id}-addr-err`, role: 'alert' })
    const fpError = el('p', { class: 'field-error', id: `${id}-fp-err`, role: 'alert' })
    name.setAttribute('aria-describedby', nameError.id)
    host.setAttribute('aria-describedby', hostError.id)
    port.setAttribute('aria-describedby', hostError.id)
    fp.setAttribute('aria-describedby', fpError.id)

    // Agents started with --cert/--key (or fronted by a reverse proxy) serve a
    // certificate the browser already trusts. There is no cert manager in that
    // mode, so there is no fingerprint to pin and none gets pushed.
    const pinRadio = input('radio', { name: `${id}-cert`, value: 'pin' })
    const caRadio = input('radio', { name: `${id}-cert`, value: 'ca' })
    const segmented = el('div', { class: 'seg wide', role: 'radiogroup', 'aria-label': 'Certificate' }, [
      el('label', {}, [pinRadio, el('span', { text: 'Fingerprint' })]),
      el('label', {}, [caRadio, el('span', { text: 'Trusted CA' })])
    ])
    const fpHint = el('p', { class: 'hint' }, [el('code', { text: 'distance-agent --fingerprint' })])
    const caHint = el('p', {
      class: 'hint',
      text: 'For a reverse proxy or a CA-signed --cert. The browser validates it; self-signed certificates won\u2019t connect.'
    })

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
    host.value = conn?.host ?? prefill?.host ?? ''
    port.value = String(conn?.port ?? prefill?.port ?? DEFAULT_PORT)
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

    host.addEventListener('input', () => setError(host, hostError, ''))
    fp.addEventListener('input', () => setError(fp, fpError, ''))
    port.addEventListener('input', () => setError(port, hostError, ''))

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
      el('fieldset', { class: 'f' }, [el('legend', { text: 'Certificate' }), segmented, fp, fpError, fpHint, caHint]),
      el('p', { class: 'hint', text: 'The viewer token is asked for each time you connect.' }),
      actions
    )

    form.addEventListener('submit', (e) => {
      e.preventDefault()
      splitHost()
      const hostValue = host.value.trim()
      const portValue = port.value.trim() === '' ? DEFAULT_PORT : Number(port.value.trim())
      const trustedCert = caRadio.checked
      const fpValue = normalizeFingerprint(fp.value)

      const errors: Array<[HTMLElement, HTMLElement, string]> = []
      if (!hostValue) errors.push([host, hostError, 'Required'])
      else if (!Number.isInteger(portValue) || portValue < 1 || portValue > 65535) errors.push([port, hostError, 'Port must be 1\u201365535'])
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
