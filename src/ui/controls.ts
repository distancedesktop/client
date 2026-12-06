import { el } from '../util'
import { icon, type IconName } from './icons'

let seq = 0
export const uid = (prefix: string) => `${prefix}-${++seq}`

export function modKey(): string {
  return /Mac|iPhone|iPad/.test(navigator.platform ?? '') ? '\u2318' : 'Ctrl'
}

export function button(label: string, onClick: () => void, cls = 'btn', iconName?: IconName): HTMLButtonElement {
  const btn = el('button', { type: 'button', class: cls })
  if (iconName) btn.append(icon(iconName))
  btn.append(label)
  btn.addEventListener('click', onClick)
  return btn
}

export function kbds(...keys: string[]): HTMLElement[] {
  return keys.map(k => el('kbd', { text: k }))
}

// One-of-several choice as native radios, so arrow keys and forms behave.
// White marks the current one.
export function seg<T extends string | number>(
  label: string,
  options: Array<[T, string]>,
  current: T | null,
  onChange: (v: T) => void,
  disabled = false
): HTMLElement {
  const name = uid('seg')
  const group = el('div', { class: 'seg', role: 'radiogroup', 'aria-label': label })
  for (const [value, text] of options) {
    const radio = el('input', { type: 'radio', name })
    radio.checked = value === current
    radio.disabled = disabled
    radio.addEventListener('change', () => { if (radio.checked) onChange(value) })
    group.append(el('label', {}, [radio, el('span', { text })]))
  }
  return group
}

export function toggle(label: string, checked: boolean, onChange: (on: boolean) => void): HTMLInputElement {
  const box = el('input', { type: 'checkbox', role: 'switch', class: 'switch', 'aria-label': label })
  box.checked = checked
  box.addEventListener('change', () => onChange(box.checked))
  return box
}

export function select<T extends string | number>(
  label: string,
  options: Array<[T, string]>,
  current: T,
  onChange: (v: T) => void
): HTMLElement {
  const sel = el('select', { 'aria-label': label })
  for (const [value, text] of options) {
    const opt = el('option', { value: String(value), text })
    opt.selected = value === current
    sel.append(opt)
  }
  sel.addEventListener('change', () => onChange(options[sel.selectedIndex][0]))
  return el('span', { class: 'dropdown' }, [sel, icon('chevron')])
}

// Plays the exit animation before the dialog leaves the top layer.
export function closeDialog(d: HTMLDialogElement, done?: () => void): void {
  if (!d.open || d.classList.contains('closing')) return
  d.classList.add('closing')
  window.setTimeout(() => {
    d.classList.remove('closing')
    d.close()
    done?.()
  }, 140)
}

export function thumb(src: string | undefined, bad = false, cls = 'shot'): HTMLElement {
  const box = el('span', { class: `${cls}${src ? '' : ' none'}${bad ? ' bad' : ''}` })
  box.append(src ? el('img', { src, alt: '' }) : icon('monitor'))
  return box
}
