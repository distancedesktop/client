import type { InputMessage } from '../types'

// Chords the local OS or browser would swallow, spelled the way the host's OS
// spells them. The agent does not report its OS, so the user picks the set.
export type HostOS = 'mac' | 'windows'

export interface Shortcut {
  label: string
  keys: string[]
  // KeyboardEvent.code values, pressed in order and released in reverse.
  codes: string[]
}

const s = (label: string, keys: string[], codes: string[]): Shortcut => ({ label, keys, codes })

export const SHORTCUTS: Record<HostOS, Shortcut[][]> = {
  mac: [
    [
      s('Switch app', ['\u2318', 'Tab'], ['MetaLeft', 'Tab']),
      s('Close window', ['\u2318', 'W'], ['MetaLeft', 'KeyW']),
      s('Quit app', ['\u2318', 'Q'], ['MetaLeft', 'KeyQ']),
      s('Force Quit\u2026', ['\u2325', '\u2318', 'Esc'], ['AltLeft', 'MetaLeft', 'Escape'])
    ],
    [
      s('Spotlight', ['\u2318', 'Space'], ['MetaLeft', 'Space']),
      s('Mission Control', ['\u2303', '\u2191'], ['ControlLeft', 'ArrowUp']),
      s('Screenshot area', ['\u21e7', '\u2318', '4'], ['ShiftLeft', 'MetaLeft', 'Digit4']),
      s('Lock screen', ['\u2303', '\u2318', 'Q'], ['ControlLeft', 'MetaLeft', 'KeyQ'])
    ]
  ],
  windows: [
    [
      s('Switch app', ['Alt', 'Tab'], ['AltLeft', 'Tab']),
      s('Close tab', ['Ctrl', 'W'], ['ControlLeft', 'KeyW']),
      s('Close app', ['Alt', 'F4'], ['AltLeft', 'F4']),
      s('Task Manager', ['Ctrl', 'Shift', 'Esc'], ['ControlLeft', 'ShiftLeft', 'Escape'])
    ],
    [
      s('Start menu', ['Win'], ['MetaLeft']),
      s('Show desktop', ['Win', 'D'], ['MetaLeft', 'KeyD']),
      s('Screenshot area', ['Win', 'Shift', 'S'], ['MetaLeft', 'ShiftLeft', 'KeyS']),
      s('Run\u2026', ['Win', 'R'], ['MetaLeft', 'KeyR'])
    ]
  ]
}

export const OS_LABEL: Record<HostOS, string> = { mac: 'macOS', windows: 'Windows' }

// One press and release of a chord as the agent's key input messages.
export function chord(codes: string[]): InputMessage[] {
  return [
    ...codes.map(code => ({ type: 'input', kind: 'key', code, down: true }) as InputMessage),
    ...[...codes].reverse().map(code => ({ type: 'input', kind: 'key', code, down: false }) as InputMessage)
  ]
}
