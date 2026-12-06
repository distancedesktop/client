import { el } from '../util'
import { icon, type IconName } from './icons'
import { closeDialog, kbds, thumb, uid } from './controls'

export interface Command {
  group: string
  label: string
  // Rich replacement for the plain label (the bold address in "Add …").
  labelNode?: Node
  detail?: string
  keywords?: string
  icon?: IconName
  thumb?: { src?: string, bad?: boolean }
  right?: Array<Node | string>
  // Only offered once something has been typed.
  searchOnly?: boolean
  // Toggles stay open so the new state is visible.
  keep?: boolean
  run: () => void
}

export function filterCommands(cmds: Command[], query: string): Command[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) return cmds.filter(c => !c.searchOnly)
  return cmds.filter(c => {
    const hay = `${c.label} ${c.detail ?? ''} ${c.keywords ?? ''} ${c.group}`.toLowerCase()
    return terms.every(t => hay.includes(t))
  })
}

// A value pill for toggles in a result row: outlined when off, white for a mode.
export function pill(text: string, on = false, solid = false): HTMLElement {
  return el('span', { class: `pill${on ? ' on' : ''}${solid ? ' solid' : ''}`, text })
}

function highlight(text: string, query: string): Array<Node | string> {
  const i = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1
  if (i < 0) return [text]
  return [text.slice(0, i), el('mark', { text: text.slice(i, i + query.length) }), text.slice(i + query.length)]
}

// A filtered, grouped result list driven from a text field (combobox pattern):
// focus stays in the field and the arrows move the selection.
export class Palette {
  readonly list: HTMLElement
  private input: HTMLInputElement
  private source: () => Command[]
  private onRun: (cmd: Command) => void
  private footer: boolean
  private shown: Command[] = []
  private rows: HTMLElement[] = []
  private sel = 0
  private enabled = true

  constructor(input: HTMLInputElement, source: () => Command[], onRun: (cmd: Command) => void, footer = false) {
    this.input = input
    this.source = source
    this.onRun = onRun
    this.footer = footer
    this.list = el('div', { class: 'pal', role: 'listbox', id: uid('pal'), 'aria-label': 'Results' })
    input.setAttribute('role', 'combobox')
    input.setAttribute('aria-autocomplete', 'list')
    input.setAttribute('aria-controls', this.list.id)
    input.setAttribute('aria-expanded', 'false')
    input.addEventListener('keydown', (e) => this.onKey(e))
    // Clicking a result must not take focus from the field.
    this.list.addEventListener('pointerdown', (e) => e.preventDefault())
  }

  get count(): number {
    return this.shown.length
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled
  }

  render(resetSelection = true): void {
    const query = this.input.value.trim()
    this.shown = filterCommands(this.source(), query)
    if (resetSelection) this.sel = 0
    this.sel = Math.min(this.sel, Math.max(0, this.shown.length - 1))
    this.rows = []
    const nodes: Node[] = []
    let group: HTMLElement | null = null
    let groupName = ''
    this.shown.forEach((cmd, i) => {
      if (!group || cmd.group !== groupName) {
        groupName = cmd.group
        const head = el('div', { class: 'grp', id: uid('grp'), text: cmd.group })
        group = el('div', { role: 'group', 'aria-labelledby': head.id }, cmd.group ? [head] : [])
        nodes.push(group)
      }
      group.append(this.row(cmd, i, query))
    })
    if (!this.shown.length) nodes.push(el('div', { class: 'empty', text: 'No matches' }))
    if (this.footer) {
      nodes.push(el('div', { class: 'foot', 'aria-hidden': 'true' }, [
        el('span', {}, [...kbds('\u2191', '\u2193'), ' select']),
        el('span', {}, [...kbds('\u21b5'), ' run']),
        el('span', {}, [...kbds('esc'), ' clear'])
      ]))
    }
    this.list.replaceChildren(...nodes)
    this.select(this.sel)
  }

  private row(cmd: Command, i: number, query: string): HTMLElement {
    const lead = cmd.thumb ? thumb(cmd.thumb.src, cmd.thumb.bad, 'th') : el('span', { class: 'ic' }, cmd.icon ? [icon(cmd.icon)] : [])
    const label = el('span', { class: 'tx' }, cmd.labelNode ? [cmd.labelNode.cloneNode(true)] : highlight(cmd.label, query))
    if (cmd.detail) label.append(el('small', {}, highlight(cmd.detail, query)))
    const row = el('div', { class: 'row', role: 'option', id: uid('opt') }, [lead, label, el('span', { class: 'rt' }, cmd.right ?? [])])
    row.style.setProperty('--i', String(i))
    row.addEventListener('pointermove', () => { if (this.sel !== i) this.select(i) })
    row.addEventListener('click', () => this.run(i))
    this.rows.push(row)
    return row
  }

  private select(i: number): void {
    this.sel = i
    this.rows.forEach((r, j) => r.setAttribute('aria-selected', String(j === i)))
    const row = this.rows[i]
    if (row) {
      this.input.setAttribute('aria-activedescendant', row.id)
      row.scrollIntoView({ block: 'nearest' })
    } else {
      this.input.removeAttribute('aria-activedescendant')
    }
  }

  private run(i: number): void {
    const cmd = this.shown[i]
    if (!cmd) return
    this.onRun(cmd)
    if (cmd.keep) this.render(false)
  }

  private onKey(e: KeyboardEvent): void {
    if (!this.enabled || e.isComposing) return
    const n = this.shown.length
    let next = -1
    if (e.key === 'ArrowDown') next = n ? (this.sel + 1) % n : -1
    else if (e.key === 'ArrowUp') next = n ? (this.sel - 1 + n) % n : -1
    else if (e.key === 'Enter') {
      e.preventDefault()
      this.run(this.sel)
      return
    } else return
    e.preventDefault()
    if (next >= 0) this.select(next)
  }
}

// The command palette as a modal over the session: the field drops in, the
// results unroll under it.
export class CommandOverlay {
  readonly dialog: HTMLDialogElement
  private input: HTMLInputElement
  private palette: Palette
  private source: () => Command[] = () => []

  constructor() {
    this.input = el('input', {
      type: 'text',
      placeholder: 'Search commands and computers',
      'aria-label': 'Search commands and computers',
      autocomplete: 'off',
      spellcheck: 'false'
    })
    this.palette = new Palette(this.input, () => this.source(), (cmd) => {
      if (cmd.keep) cmd.run()
      else closeDialog(this.dialog, () => cmd.run())
    })
    this.dialog = el('dialog', { class: 'cmd', 'aria-label': 'Commands' }, [
      el('div', { class: 'bar focus' }, [icon('search'), this.input, el('kbd', { text: 'esc' })]),
      this.palette.list
    ])
    this.input.addEventListener('input', () => this.palette.render())
    this.dialog.addEventListener('cancel', (e) => {
      e.preventDefault()
      closeDialog(this.dialog)
    })
    // A press on the backdrop lands on the dialog element itself.
    this.dialog.addEventListener('click', (e) => { if (e.target === this.dialog) closeDialog(this.dialog) })
    document.body.append(this.dialog)
  }

  get isOpen(): boolean {
    return this.dialog.open
  }

  open(source: () => Command[]): void {
    this.source = source
    this.input.value = ''
    this.palette.render()
    // Rows cascade in only while the palette opens, not on every keystroke.
    this.dialog.classList.add('entering')
    window.setTimeout(() => this.dialog.classList.remove('entering'), 600)
    if (!this.dialog.open) this.dialog.showModal()
    this.input.setAttribute('aria-expanded', 'true')
    this.input.focus()
  }

  close(): void {
    closeDialog(this.dialog)
  }
}
