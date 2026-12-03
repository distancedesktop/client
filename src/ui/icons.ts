// 16px stroke icons. Inline SVG keeps the bundle dependency-free and is
// unaffected by the page's CSP.
const PATHS = {
  plus: '<path d="M8 3.5v9M3.5 8h9"/>',
  sidebar: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M6 3v10"/>',
  edit: '<path d="M10.2 3.3l2.5 2.5L6 12.5H3.5V10z"/>',
  close: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>',
  stop: '<rect x="4.5" y="4.5" width="7" height="7" rx="1" fill="currentColor" stroke="none"/>',
  play: '<path d="M5.5 3.8v8.4L12 8z" fill="currentColor" stroke="none"/>',
  retry: '<path d="M12.5 8a4.5 4.5 0 1 1-1.3-3.2"/><path d="M12 2.5v2.8H9.2"/>',
  expand: '<path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/>',
  collapse: '<path d="M6 2.5V6H2.5M13.5 6H10V2.5M10 13.5V10h3.5M2.5 10H6v3.5"/>',
  eye: '<path d="M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8z"/><circle cx="8" cy="8" r="1.9"/>',
  eyeOff: '<path d="M2.5 2.5l11 11M6.6 4C7 3.9 7.5 3.8 8 3.8c4 0 6.2 4.2 6.2 4.2a11 11 0 0 1-1.6 2.2M10.9 10.9C10 11.6 9.1 12.2 8 12.2 4 12.2 1.8 8 1.8 8a11 11 0 0 1 2.6-3.1"/>',
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.2"/><path d="M10.5 5.5V3.7c0-.7-.5-1.2-1.2-1.2H3.7c-.7 0-1.2.5-1.2 1.2v5.6c0 .7.5 1.2 1.2 1.2h1.8"/>',
  log: '<path d="M3 4.5l3 3.5-3 3.5M8 11.5h5"/>'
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
  btn.className = `icon-btn ${cls}`.trim()
  btn.setAttribute('aria-label', label)
  btn.title = label
  btn.append(icon(name))
  return btn
}
