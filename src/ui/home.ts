import type { ConnectionConfig } from '../types'
import { el } from '../util'
import { describeSeen, endpoint, lastFailed, loadConnections, loadHistory, shortSeen, splitHostPort, thumbnails, DEFAULT_PORT, type Seen } from '../store'
import { icon, iconButton } from './icons'
import { button, kbds, modKey, thumb } from './controls'
import { Palette, type Command } from './palette'
import { Popover } from './popover'

export interface HomeCallbacks {
  onConnect: (conn: ConnectionConfig) => void
  onAdd: (prefill?: { host: string, port?: string }) => void
  onEdit: (conn: ConnectionConfig) => void
  onRemove: (conn: ConnectionConfig) => void
  onSettings: () => void
  onShowLog: () => void
}

// The app shell: a connect/search field over a grid of saved computers.
// Typing turns the field into a palette of matches and actions.
export class Home {
  private root: HTMLElement
  private cbs: HomeCallbacks
  private search: HTMLInputElement
  private searchBox: HTMLElement
  private palette: Palette
  private grid: HTMLElement
  private menu: Popover
  // Opened from ⌘K or the commands button: everything is listed before typing.
  private showAll = false

  constructor(root: HTMLElement, cbs: HomeCallbacks) {
    this.root = root
    this.cbs = cbs
    const mod = modKey()

    const settings = iconButton('gear', 'Settings')
    settings.addEventListener('click', () => cbs.onSettings())
    const commands = iconButton('cmd', 'Commands')
    commands.title = `Commands (${mod} K)`
    commands.setAttribute('aria-keyshortcuts', 'Meta+K Control+K')
    commands.addEventListener('click', () => this.focusSearch(true))
    const add = button('', () => cbs.onAdd(), 'btn', 'plus')
    add.append(el('span', { class: 't', text: 'Add computer' }))
    add.setAttribute('aria-label', 'Add computer')

    this.search = el('input', {
      type: 'text',
      class: 'search-input',
      placeholder: 'Connect to a computer or paste an address',
      'aria-label': 'Connect to a computer or paste an address',
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false'
    })
    this.palette = new Palette(this.search, () => this.commands(), (cmd) => {
      this.search.value = ''
      this.closeSearch()
      cmd.run()
    }, true)
    this.palette.setEnabled(false)
    this.searchBox = el('div', { class: 'search' }, [
      el('div', { class: 'bar' }, [
        icon('search'),
        this.search,
        el('span', { class: 'keys', 'aria-hidden': 'true' }, kbds(mod, 'K')),
        el('kbd', { class: 'esc', 'aria-hidden': 'true', text: 'esc' })
      ]),
      this.palette.list
    ])
    this.search.addEventListener('focus', () => this.syncSearch())
    this.search.addEventListener('input', () => this.syncSearch())
    this.search.addEventListener('blur', () => this.closeSearch())
    this.search.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      if (this.search.value) {
        this.search.value = ''
        this.showAll = false
        this.syncSearch()
      } else {
        this.closeSearch()
      }
    })

    this.grid = el('ul', { class: 'grid', 'aria-label': 'Computers' })
    this.grid.addEventListener('keydown', (e) => this.onGridKey(e))
    this.menu = new Popover(el('div', { class: 'pop card-menu', role: 'menu' }))

    root.replaceChildren(
      el('header', { class: 'top' }, [
        el('div', { class: 'brand' }, [icon('monitor'), el('span', { text: 'Distance' })]),
        el('span', { class: 'sp' }),
        settings,
        commands,
        add
      ]),
      el('main', { class: 'home' }, [this.searchBox, el('div', { class: 'cards' }, [this.grid])])
    )
    this.render()
  }

  render(): void {
    this.menu.close(false)
    const conns = loadConnections()
    const history = loadHistory()
    const focusId = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('.card')?.dataset.id
    this.grid.replaceChildren(...conns.map(c => this.card(c, history[c.id])))
    if (!conns.length) {
      const add = el('button', { type: 'button', class: 'card-main' }, [el('span', { class: 'c' }, [icon('plus')]), 'Add computer'])
      add.addEventListener('click', () => this.cbs.onAdd())
      this.grid.append(el('li', { class: 'card add' }, [add]))
    }
    if (focusId) this.focusCard(focusId)
  }

  focusSearch(showAll = false): void {
    this.showAll = showAll
    this.search.focus()
    this.syncSearch()
  }

  focusCard(id: string): void {
    this.grid.querySelector<HTMLElement>(`.card[data-id="${CSS.escape(id)}"] .card-main`)?.focus()
  }

  private syncSearch(): void {
    const open = this.showAll || this.search.value.trim() !== ''
    this.searchBox.dataset.open = String(open)
    this.root.querySelector('.home')?.toggleAttribute('data-searching', open)
    this.search.setAttribute('aria-expanded', String(open))
    this.palette.setEnabled(open)
    if (open) this.palette.render()
  }

  private closeSearch(): void {
    this.showAll = false
    this.searchBox.dataset.open = 'false'
    this.root.querySelector('.home')?.removeAttribute('data-searching')
    this.search.setAttribute('aria-expanded', 'false')
    this.palette.setEnabled(false)
  }

  private commands(): Command[] {
    const query = this.search.value.trim()
    const conns = loadConnections()
    const history = loadHistory()
    const out: Command[] = []
    const addr = splitHostPort(query)
    const port = Number(addr.port ?? DEFAULT_PORT)
    if (addr.host && /^[^\s/?#@]+$/.test(addr.host) && !conns.some(c => c.host === addr.host && c.port === port)) {
      out.push({
        group: '',
        label: `Add ${addr.host} as a new computer`,
        labelNode: el('span', {}, ['Add ', el('b', { text: addr.host }), ' as a new computer']),
        detail: `port ${port}`,
        keywords: query,
        icon: 'plus',
        right: kbds('\u21b5'),
        run: () => this.cbs.onAdd(addr)
      })
    }
    for (const c of conns) {
      const seen = history[c.id]
      out.push({
        group: 'Computers',
        label: c.name,
        detail: `${c.host}:${c.port}`,
        thumb: { src: thumbnails.get(c.id), bad: lastFailed(seen) },
        right: [shortSeen(seen)],
        run: () => this.cbs.onConnect(c)
      })
    }
    out.push(
      { group: 'Commands', label: 'Add computer', icon: 'plus', run: () => this.cbs.onAdd() },
      { group: 'Commands', label: 'Settings', keywords: 'preferences defaults', icon: 'gear', run: () => this.cbs.onSettings() },
      { group: 'Commands', label: 'Connection log', keywords: 'debug', icon: 'log', right: kbds(modKey(), '\u21e7', 'D'), run: () => this.cbs.onShowLog() }
    )
    return out
  }

  private card(conn: ConnectionConfig, seen: Seen | undefined): HTMLElement {
    const shot = thumb(thumbnails.get(conn.id), lastFailed(seen))
    shot.append(el('span', { class: 'go', 'aria-hidden': 'true' }, ['Connect', ...kbds('\u21b5')]))
    const hostId = `card-host-${conn.id}`
    const main = el('button', {
      type: 'button',
      class: 'card-main',
      'aria-label': `Connect to ${conn.name}`,
      'aria-describedby': hostId
    }, [
      shot,
      el('span', { class: 'meta' }, [
        el('span', { class: 'nm', text: conn.name }),
        el('span', { class: 'sub', id: hostId, text: endpoint(conn) }),
        el('span', { class: 'when', text: describeSeen(seen) })
      ])
    ])
    main.addEventListener('click', () => this.cbs.onConnect(conn))
    const more = iconButton('dots', `More for ${conn.name}`, 'card-more')
    more.setAttribute('aria-haspopup', 'menu')
    more.setAttribute('aria-expanded', 'false')
    more.addEventListener('click', () => this.openMenu(conn, more))
    const li = el('li', { class: 'card' }, [main, more])
    li.dataset.id = conn.id
    return li
  }

  private openMenu(conn: ConnectionConfig, trigger: HTMLElement): void {
    if (this.menu.isOpen && trigger.getAttribute('aria-expanded') === 'true') {
      this.menu.close()
      return
    }
    const item = (label: string, run: () => void, cls = '') => {
      const b = el('button', { type: 'button', role: 'menuitem', class: `menu-row ${cls}`.trim(), text: label })
      b.addEventListener('click', run)
      return b
    }
    const remove = item('Remove', () => {
      if (!remove.classList.contains('armed')) {
        remove.classList.add('armed')
        remove.textContent = 'Confirm remove'
        return
      }
      this.menu.close(false)
      this.cbs.onRemove(conn)
    }, 'danger')
    this.menu.el.setAttribute('aria-label', conn.name)
    this.menu.el.replaceChildren(
      item('Connect', () => { this.menu.close(false); this.cbs.onConnect(conn) }),
      item('Edit', () => { this.menu.close(false); this.cbs.onEdit(conn) }),
      remove
    )
    trigger.closest('.card')?.append(this.menu.el)
    this.menu.open(trigger)
  }

  // Arrow keys move between cards in reading order and by row.
  private onGridKey(e: KeyboardEvent): void {
    const target = e.target as HTMLElement
    if (!target.classList.contains('card-main')) return
    const mains = [...this.grid.querySelectorAll<HTMLElement>('.card-main')]
    const cols = getComputedStyle(this.grid).gridTemplateColumns.split(' ').length || 1
    const i = mains.indexOf(target)
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols }[e.key]
    if (step === undefined || !mains[i + step]) return
    e.preventDefault()
    mains[i + step].focus()
  }
}
