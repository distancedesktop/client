// Client-wide defaults for new sessions, kept in this browser. A session
// starts from a copy and changes only that copy.
export interface Settings {
  bitrate: 'auto' | '10' | '25' | '50'
  fps: 30 | 60
  scaling: 'fit' | '1:1'
  startFullscreen: boolean
  keyboard: boolean
  mouse: boolean
  browserKeys: 'host' | 'local'
  stats: 'off' | 'basic' | 'detailed'
  // Not supported by the agent yet: stored so the choice is ready when it is,
  // and labelled as such wherever it is shown.
  gamepad: boolean
  sound: boolean
  microphone: boolean
  micDevice: 'default'
  clipboardToHost: boolean
  clipboardFromHost: boolean
  decoder: 'auto' | 'hardware' | 'software'
}

export type StatsMode = Settings['stats']

export const DEFAULTS: Readonly<Settings> = {
  bitrate: 'auto',
  fps: 60,
  scaling: 'fit',
  startFullscreen: false,
  keyboard: true,
  mouse: true,
  browserKeys: 'host',
  stats: 'basic',
  gamepad: false,
  sound: true,
  microphone: false,
  micDevice: 'default',
  clipboardToHost: true,
  clipboardFromHost: true,
  decoder: 'auto'
}

export const CHOICES: { [K in keyof Settings]?: readonly Settings[K][] } = {
  bitrate: ['auto', '10', '25', '50'],
  fps: [30, 60],
  scaling: ['fit', '1:1'],
  browserKeys: ['host', 'local'],
  stats: ['off', 'basic', 'detailed'],
  micDevice: ['default'],
  decoder: ['auto', 'hardware', 'software']
}

const KEY = 'distance-settings'
// The stats switch of the previous client, read once when nothing newer exists.
const LEGACY_STATS = 'distance-stats'

// Anything stored that is not a known value for its key falls back to the default.
export function parseSettings(raw: unknown): Settings {
  const stored = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const out: Record<string, unknown> = { ...DEFAULTS }
  for (const [k, def] of Object.entries(DEFAULTS)) {
    const v = stored[k]
    const allowed = CHOICES[k as keyof Settings] as readonly unknown[] | undefined
    if (typeof v === typeof def && (!allowed || allowed.includes(v))) out[k] = v
  }
  return out as unknown as Settings
}

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw) return parseSettings(JSON.parse(raw))
    return { ...DEFAULTS, stats: localStorage.getItem(LEGACY_STATS) === '0' ? 'off' : DEFAULTS.stats }
  } catch {
    return { ...DEFAULTS }
  }
}

export function saveSettings(s: Settings): void {
  localStorage.setItem(KEY, JSON.stringify(s))
}

// Target bitrate for the agent's `start` message, in bits per second;
// undefined leaves the choice to the agent.
export function bitrateBps(b: Settings['bitrate']): number | undefined {
  return b === 'auto' ? undefined : Number(b) * 1_000_000
}
