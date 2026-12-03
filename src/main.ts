import './style.css'
import type { ConnectionConfig } from './types'
import { Sidebar, loadConnections, saveConnections } from './ui/sidebar'
import { StreamPanel } from './ui/stream'
import { DebugOverlay } from './ui/debug'
import { icon } from './ui/icons'
import { $, el, debugLog } from './util'

const appEl = $('#app')
const sidebarEl = $('#sidebar')
const emptyEl = $('#stage-empty')
const streamPanelEl = $('#stream-panel')
const handleEl = $('#sidebar-handle')
const debugOverlay = new DebugOverlay($('#debug-overlay'))

const SIDEBAR_PREF = 'distance-sidebar'
const narrow = window.matchMedia('(max-width: 720px)')
const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? '\u2318' : 'Ctrl'

let activePanel: StreamPanel | null = null
let activeId: string | null = null
let activeStatus = ''

// `sidebarOpen` follows the user's remembered choice. `autoOpened` marks a
// temporary reveal when the session needs a decision while no video is on
// screen; it is undone as soon as streaming resumes.
let sidebarOpen = narrow.matches || localStorage.getItem(SIDEBAR_PREF) !== 'closed'
let autoOpened = false

function setSidebar(open: boolean, remember = false): void {
  const hadFocus = sidebarEl.contains(document.activeElement)
  sidebarOpen = open
  if (remember && !narrow.matches) localStorage.setItem(SIDEBAR_PREF, open ? 'open' : 'closed')
  appEl.classList.toggle('sidebar-closed', !open)
  sidebarEl.inert = !open
  handleEl.setAttribute('aria-expanded', String(open))
  if (!open && hadFocus) handleEl.focus()
}

function toggleSidebar(): void {
  autoOpened = false
  setSidebar(!sidebarOpen, true)
  if (sidebarOpen && !activePanel?.focusGate()) sidebar.focusRow()
}

const sidebar = new Sidebar(sidebarEl, {
  onSelect(config: ConnectionConfig) {
    if (activeId !== config.id) openSession(config)
    else if (activeStatus === 'disconnected') activePanel?.retry()
    else activePanel?.focusGate()
  },
  onDelete(id: string) {
    const conns = loadConnections().filter(c => c.id !== id)
    saveConnections(conns)
    if (activeId === id) closeSession()
    sidebar.setConnections(conns)
    sidebar.focusRow()
    syncEmptyStage()
  },
  onAdd(config: ConnectionConfig) {
    const conns = loadConnections()
    conns.push(config)
    saveConnections(conns)
    sidebar.setConnections(conns)
    syncEmptyStage()
    // Nothing else is open, so the new connection is what the user wants to see.
    if (!activePanel) openSession(config)
  },
  onUpdate(config: ConnectionConfig) {
    const conns = loadConnections()
    const prev = conns.find(c => c.id === config.id)
    const next = conns.map(c => c.id === config.id ? config : c)
    saveConnections(next)
    sidebar.setConnections(next)
    if (activeId !== config.id || !activePanel || !prev) return
    const reconnect = prev.host !== config.host || prev.port !== config.port ||
      !!prev.trustedCert !== !!config.trustedCert || prev.fingerprints.join() !== config.fingerprints.join()
    // A new endpoint is a new session, so the token is asked for again. A draft
    // typed into a gate that never connected comes along: fixing the address
    // after a failed attempt should not mean pasting the token again.
    if (reconnect) openSession(config, activePanel.gateDraft)
    else {
      activePanel.rename(config.name)
      setTitle(config.name)
    }
  },
  onCollapse: toggleSidebar
})

function openSession(config: ConnectionConfig, tokenDraft = ''): void {
  destroyPanel()
  activeId = config.id
  emptyEl.classList.add('hidden')
  streamPanelEl.classList.remove('hidden')
  setTitle(config.name)
  activePanel = new StreamPanel(streamPanelEl, config, {
    onStatusChange(status: string) {
      activeStatus = status
      sidebar.updateStatus(config.id, status)
      followStatus(status)
    },
    onError(message: string) {
      debugLog('Error:', message)
    },
    onConfigChange() {
      sidebar.reload()
    },
    onBack: closeSession,
    onEdit() {
      setSidebar(true)
      sidebar.showForm(config.id)
    },
    onShowLog() {
      debugOverlay.show()
    }
  }, tokenDraft)
  sidebar.setActive(config.id, activePanel.controls)
  // Every session starts at its token gate; the field is the next thing to use.
  activePanel.focusGate()
}

function closeSession(): void {
  const id = activeId
  destroyPanel()
  activeId = null
  activeStatus = ''
  if (id) sidebar.updateStatus(id, 'disconnected')
  sidebar.setActive(null, null)
  streamPanelEl.classList.add('hidden')
  emptyEl.classList.remove('hidden')
  setTitle('')
  if (id) sidebar.focusRow(id)
}

function destroyPanel(): void {
  if (activePanel) {
    activePanel.destroy()
    activePanel = null
  }
}

function followStatus(status: string): void {
  if (status === 'streaming') {
    if (autoOpened || narrow.matches) setSidebar(false)
    autoOpened = false
  } else if ((status === 'token' || status === 'connected' || status === 'disconnected') && !sidebarOpen) {
    autoOpened = true
    setSidebar(true)
  }
}

function setTitle(name: string): void {
  document.title = name ? `${name} \u00b7 Distance` : 'Distance'
}

function renderEmptyStage(): void {
  const shortcut = (label: string, ...keys: string[]) =>
    el('div', {}, [el('dt', { text: label }), el('dd', {}, keys.map(k => el('kbd', { text: k })))])
  emptyEl.replaceChildren(
    el('dl', { class: 'shortcuts' }, [
      shortcut('Toggle sidebar', MOD, 'B'),
      shortcut('Stats overlay', '`'),
      shortcut('Connection log', MOD, 'Shift', 'D')
    ])
  )
}

// Shortcuts mean nothing before the first connection exists.
function syncEmptyStage(): void {
  emptyEl.classList.toggle('bare', loadConnections().length === 0)
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target instanceof HTMLInputElement) return !['checkbox', 'radio', 'button', 'submit'].includes(target.type)
  return target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target.isContentEditable
}

handleEl.append(icon('sidebar'))
handleEl.addEventListener('click', toggleSidebar)
$('#scrim').addEventListener('click', () => setSidebar(false))

window.addEventListener('keydown', (e) => {
  // Under pointer lock every key belongs to the remote desktop.
  if (document.pointerLockElement) return
  const mod = e.metaKey || e.ctrlKey
  if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
    e.preventDefault()
    toggleSidebar()
    return
  }
  if (isTyping(e.target) || mod || e.altKey) return
  if ((e.key === '~' || e.key === '`') && activePanel) {
    activePanel.toggleStats()
  }
})

document.addEventListener('pointerlockchange', () => {
  appEl.classList.toggle('pointer-locked', document.pointerLockElement !== null)
})

// The collapsed-sidebar handle fades once the mouse rests over the stream.
let idleTimer: number | undefined
window.addEventListener('pointermove', () => {
  appEl.classList.remove('idle')
  window.clearTimeout(idleTimer)
  idleTimer = window.setTimeout(() => appEl.classList.add('idle'), 2500)
}, { passive: true })

renderEmptyStage()
syncEmptyStage()
sidebar.render()
setSidebar(sidebarOpen)
