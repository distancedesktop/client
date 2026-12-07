import './style.css'
import type { ConnectionConfig } from './types'
import { forgetHistory, lastFailed, loadConnections, loadHistory, recordOutcome, saveConnections, shortSeen, thumbnails } from './store'
import { StreamPanel } from './ui/stream'
import { DebugOverlay } from './ui/debug'
import { Home } from './ui/home'
import { ComputerDialog } from './ui/computer-dialog'
import { SettingsDialog } from './ui/settings-dialog'
import { CommandOverlay, type Command } from './ui/palette'
import { kbds, modKey } from './ui/controls'
import { $, debugLog } from './util'
import { LocalStoragePairingStore } from './pairing/store'
import { deleteSessionKey } from './pairing/session-key'

const appEl = $('#app')
const homeEl = $('#home')
const sessionEl = $('#session')
const debugOverlay = new DebugOverlay($('#debug-overlay'))
const settingsDialog = new SettingsDialog()
const commandOverlay = new CommandOverlay()

let activePanel: StreamPanel | null = null
let activeId: string | null = null

const computerDialog = new ComputerDialog({
  onAdd(config) {
    saveConnections([...loadConnections(), config])
    home.render()
    // Nothing else is open, so the new connection is what the user wants to see.
    if (!activePanel) openSession(config)
  },
  onUpdate(config) {
    const conns = loadConnections()
    const prev = conns.find(c => c.id === config.id)
    saveConnections(conns.map(c => c.id === config.id ? config : c))
    home.render()
    if (activeId !== config.id || !activePanel || !prev) return
    const reconnect = prev.host !== config.host || prev.port !== config.port ||
      !!prev.trustedCert !== !!config.trustedCert || (prev.authPort ?? 52022) !== (config.authPort ?? 52022) ||
      prev.fingerprints.join() !== config.fingerprints.join()
    // A new endpoint is a new session. Pairing remains bound to the agent's
    // device identity, so a legitimate host move does not require re-pairing.
    if (reconnect) openSession(config)
    else {
      activePanel.rename(config.name)
      setTitle(config.name)
    }
  },
  onRemove: removeConnection
})

const home = new Home(homeEl, {
  onConnect: (conn) => openSession(conn),
  onAdd: (prefill) => computerDialog.open(null, prefill),
  onEdit: (conn) => computerDialog.open(conn),
  onRemove: (conn) => removeConnection(conn.id),
  onSettings: () => settingsDialog.open(),
  onShowLog: () => debugOverlay.show()
})

function removeConnection(id: string): void {
  new LocalStoragePairingStore().delete(id)
  void deleteSessionKey(id)
  saveConnections(loadConnections().filter(c => c.id !== id))
  forgetHistory(id)
  thumbnails.delete(id)
  if (activeId === id) closeSession()
  home.render()
  home.focusSearch()
}

function openSession(config: ConnectionConfig): void {
  destroyPanel()
  activeId = config.id
  appEl.dataset.view = 'session'
  homeEl.inert = true
  sessionEl.hidden = false
  setTitle(config.name)
  activePanel = new StreamPanel(sessionEl, config, {
    onStatusChange(status: string) {
      appEl.dataset.session = status
    },
    onError(message: string) {
      debugLog('Error:', message)
    },
    onConfigChange() {
      home.render()
    },
    onOutcome(ok: boolean) {
      recordOutcome(config.id, ok)
    },
    onBack: closeSession,
    onEdit: editActive,
    onShowLog() {
      debugOverlay.show()
    },
    onCommands: openCommands
  })
  // An unpaired session starts at its pairing gate; focus its code field.
  activePanel.focusGate()
  activePanel.startFullscreenForPairedSession()
}

function closeSession(): void {
  const id = activeId
  destroyPanel()
  activeId = null
  delete appEl.dataset.view
  delete appEl.dataset.session
  sessionEl.hidden = true
  homeEl.inert = false
  commandOverlay.close()
  if (document.fullscreenElement) void document.exitFullscreen()
  setTitle('')
  home.render()
  if (id) home.focusCard(id)
}

function destroyPanel(): void {
  if (activePanel) {
    activePanel.destroy()
    activePanel = null
  }
}

function editActive(): void {
  const conn = loadConnections().find(c => c.id === activeId)
  if (conn) computerDialog.open(conn)
}

// ⌘K: the palette over a session; on home the search field is the palette.
function openCommands(): void {
  if (!activePanel) {
    home.focusSearch(true)
    return
  }
  if (appEl.dataset.session !== 'pairing') commandOverlay.open(sessionCommands)
}

function sessionCommands(): Command[] {
  const items = activePanel?.commands() ?? []
  const history = loadHistory()
  const mod = modKey()
  const conns = loadConnections()
  for (const c of conns) {
    if (c.id === activeId) continue
    const seen = history[c.id]
    items.push({
      group: 'Switch computer',
      label: c.name,
      detail: c.host,
      thumb: { src: thumbnails.get(c.id), bad: lastFailed(seen) },
      right: [shortSeen(seen)],
      run: () => openSession(c)
    })
  }
  const name = conns.find(c => c.id === activeId)?.name ?? ''
  items.push(
    { group: 'More', label: `Edit ${name}`, icon: 'edit', right: kbds(mod, 'E'), run: editActive },
    { group: 'More', label: 'Connection log', keywords: 'debug', icon: 'log', right: kbds(mod, '\u21e7', 'D'), run: () => debugOverlay.show() },
    { group: 'More', label: 'Settings', keywords: 'preferences defaults', icon: 'gear', run: () => settingsDialog.open() }
  )
  return items
}

function setTitle(name: string): void {
  document.title = name ? `${name} \u00b7 Distance` : 'Distance'
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target instanceof HTMLInputElement) return !['checkbox', 'radio', 'button', 'submit'].includes(target.type)
  return target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target.isContentEditable
}

window.addEventListener('keydown', (e) => {
  // Under pointer lock every key belongs to the remote desktop.
  if (document.pointerLockElement || e.defaultPrevented) return
  const mod = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey
  const key = e.key.toLowerCase()
  if (mod && key === 'k') {
    e.preventDefault()
    if (commandOverlay.isOpen) commandOverlay.close()
    else if (!document.querySelector('dialog[open]')) openCommands()
    return
  }
  if (document.querySelector('dialog[open]')) return
  if (mod && key === 'e' && activePanel) {
    e.preventDefault()
    editActive()
    return
  }
  if (isTyping(e.target) || e.metaKey || e.ctrlKey || e.altKey) return
  if ((e.key === '~' || e.key === '`') && activePanel) activePanel.cycleStats()
})
