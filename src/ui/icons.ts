// 16px stroke icons. Inline SVG keeps the bundle dependency-free and is
// unaffected by the page's CSP.
const PATHS = {
  plus: '<path d="M8 3.5v9M3.5 8h9"/>',
  edit: '<path d="M10.2 3.3l2.5 2.5L6 12.5H3.5V10z"/>',
  close: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>',
  play: '<path d="M5.5 3.8v8.4L12 8z" fill="currentColor" stroke="none"/>',
  retry: '<path d="M12.5 8a4.5 4.5 0 1 1-1.3-3.2"/><path d="M12 2.5v2.8H9.2"/>',
  expand: '<path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/>',
  contract: '<path d="M6 2.5v3.5H2.5M13.5 6H10V2.5M10 13.5V10h3.5M2.5 10H6v3.5"/>',
  eye: '<path d="M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8z"/><circle cx="8" cy="8" r="1.9"/>',
  eyeOff: '<path d="M2.5 2.5l11 11M6.6 4C7 3.9 7.5 3.8 8 3.8c4 0 6.2 4.2 6.2 4.2a11 11 0 0 1-1.6 2.2M10.9 10.9C10 11.6 9.1 12.2 8 12.2 4 12.2 1.8 8 1.8 8a11 11 0 0 1 2.6-3.1"/>',
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.2"/><path d="M10.5 5.5V3.7c0-.7-.5-1.2-1.2-1.2H3.7c-.7 0-1.2.5-1.2 1.2v5.6c0 .7.5 1.2 1.2 1.2h1.8"/>',
  log: '<path d="M3 4.5l3 3.5-3 3.5M8 11.5h5"/>',
  mouse: '<path d="M4 2.5l9.5 6.8-5 .7L6.2 14.5z"/>',
  keyboard: '<rect x="2" y="4.5" width="12" height="8" rx="1.5"/><path d="M4 7h1M7 7h1M10 7h1M4 9.2h1M7 9.2h1M10 9.2h1M5 11h6"/>',
  gamepad: '<path d="M6.4 5h3.2a4 4 0 0 1 3.9 3.1l.7 3.4a1.8 1.8 0 0 1-3.2 1.4L9.7 11.5H6.3L5 12.9a1.8 1.8 0 0 1-3.2-1.4l.7-3.4A4 4 0 0 1 6.4 5z"/><path d="M5.5 8h2M6.5 7v2M10.8 8.2h.01M12 9.4h.01"/>',
  mic: '<rect x="6" y="2" width="4" height="7" rx="2"/><path d="M4.5 8a3.5 3.5 0 0 0 7 0M8 11.5v3M6 14.5h4"/>',
  stats: '<path d="M3 13V9M6.3 13V5M9.7 13V7.5M13 13V3"/>',
  back: '<path d="M9.5 3.5L5 8l4.5 4.5"/>',
  forward: '<path d="M6.5 3.5L11 8l-4.5 4.5"/>',
  search: '<circle cx="7" cy="7" r="4.3"/><path d="M10.2 10.2l3.3 3.3"/>',
  chevron: '<path d="M4.5 6.5L8 10l3.5-3.5"/>',
  monitor: '<rect x="2" y="3" width="12" height="8" rx="1.3"/><path d="M6 13.5h4M8 11v2.5"/>',
  dots: '<circle cx="8" cy="3.8" r=".9" fill="currentColor"/><circle cx="8" cy="8" r=".9" fill="currentColor"/><circle cx="8" cy="12.2" r=".9" fill="currentColor"/>',
  more: '<circle cx="3.5" cy="8" r=".9" fill="currentColor"/><circle cx="8" cy="8" r=".9" fill="currentColor"/><circle cx="12.5" cy="8" r=".9" fill="currentColor"/>',
  cmd: '<path d="M5.5 5.5h5v5h-5z"/><path d="M5.5 5.5V4a1.5 1.5 0 1 0-1.5 1.5h1.5M10.5 5.5V4A1.5 1.5 0 1 1 12 5.5h-1.5M5.5 10.5V12A1.5 1.5 0 1 1 4 10.5h1.5M10.5 10.5V12a1.5 1.5 0 1 0 1.5-1.5h-1.5"/>',
  sliders: '<path d="M2.5 4.5h5.5M12 4.5h1.5M2.5 11.5h1.5M8 11.5h5.5"/><circle cx="10" cy="4.5" r="1.8"/><circle cx="6" cy="11.5" r="1.8"/>',
  gear: '<path d="M6.66 3.6L6.87 1.6H9.13L9.34 3.6L11.14 4.64L12.98 3.82L14.11 5.78L12.48 6.97V9.03L14.11 10.22L12.98 12.18L11.14 11.36L9.34 12.4L9.13 14.4H6.87L6.66 12.4L4.86 11.36L3.02 12.18L1.89 10.22L3.52 9.03V6.97L1.89 5.78L3.02 3.82L4.86 4.64z"/><circle cx="8" cy="8" r="2"/>'
} as const

export type IconName = keyof typeof PATHS

export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', 'icon')
  svg.innerHTML = PATHS[name]
  return svg
}

export function iconButton(name: IconName, label: string, cls = ''): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = `ib ${cls}`.trim()
  btn.setAttribute('aria-label', label)
  btn.title = label
  btn.append(icon(name))
  return btn
}
