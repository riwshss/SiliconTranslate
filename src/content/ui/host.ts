import { UI_CSS } from './styles'

export interface UiHost {
  readonly layer: HTMLElement
  /** Interface language: picks the font stack (Traditional / Simplified glyph forms). */
  setLang(lang: string): void
  /** Re-attaches the host if a SPA wiped it from the document. */
  ensureAttached(): void
  /** Whether an event originated inside our shadow UI. */
  isInside(event: Event): boolean
  /** Shows the UI above a fullscreen element, or back in the page with null. */
  setFullscreen(element: Element | null): void
  remove(): void
}

/** Zero-size host on <html>; extension UI renders inside its shadow root (the video subtitles have their own). */
export function createUiHost(lang: string): UiHost {
  const host = document.createElement('silk-ui')
  host.setAttribute('style', 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;')
  const shadow = host.attachShadow({ mode: 'open' })
  const style = document.createElement('style')
  style.textContent = UI_CSS
  const layer = document.createElement('div')
  layer.className = 'layer'
  layer.lang = lang
  shadow.append(style, layer)

  const ensureAttached = () => {
    if (!host.isConnected) document.documentElement.append(host)
  }
  const setFullscreen = (element: Element | null) => {
    host.removeAttribute('popover')
    ;(element ?? document.documentElement).append(host)
    if (host.checkVisibility()) return
    // A bare <video>, an <iframe> or a custom element renders no children: join it in the top layer
    // (visible there, but Chrome keeps everything outside the fullscreen element inert).
    document.documentElement.append(host)
    host.setAttribute('popover', 'manual')
    host.showPopover()
  }
  ensureAttached()
  return {
    layer,
    setLang: (next) => (layer.lang = next),
    ensureAttached,
    isInside: (event) => event.composedPath().includes(host),
    setFullscreen,
    remove: () => host.remove(),
  }
}

export function html(markup: string): HTMLElement {
  const template = document.createElement('template')
  template.innerHTML = markup.trim()
  return template.content.firstElementChild as HTMLElement
}
