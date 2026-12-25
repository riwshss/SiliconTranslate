import type { Translate } from '../../shared/i18n'
import { describeVideoState, type VideoState } from '../../shared/messages'
import type { VideoSettings } from '../../shared/settings'
import { html, type UiHost } from './host'
import { ICONS } from './icons'

/** A line stays this long when nothing follows it. */
const LINE_MS = 12_000
/** The capsule steps back once everything runs. */
const CAPSULE_MS = 4_000

export interface SubtitleLine {
  readonly original: string
  readonly translated: string | null
}

export interface SubtitleHandlers {
  onMode(): void
  onSize(): void
  onStop(): void
}

export interface SubtitleView {
  setState(state: VideoState): void
  /** `lang` of the translation, for the right glyph forms. */
  setOptions(options: Pick<VideoSettings, 'displayMode' | 'fontSize'>, t: Translate, lang: string): void
  setLine(line: SubtitleLine | null): void
  place(box: { left: number; top: number; width: number; height: number }): void
  destroy(): void
}

const MARKUP = `
  <div class="subs">
    <div class="subs-bar glass">
      <i class="subs-dot"></i>
      <span class="subs-status" role="status"></span>
      <button type="button" class="icon-btn" data-action="mode">${ICONS.bilingual}</button>
      <button type="button" class="icon-btn" data-action="size">${ICONS.textSize}</button>
      <button type="button" class="icon-btn" data-action="stop">${ICONS.stop}</button>
    </div>
    <div class="subs-text" hidden><p class="subs-original" dir="auto"></p><p class="subs-translated" dir="auto"></p></div>
  </div>`

/** Clicks and keys on the capsule must not pause or seek the player underneath. */
const SHIELDED_EVENTS = ['click', 'dblclick', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'keydown', 'keyup']

export function createSubtitleView(ui: UiHost, handlers: SubtitleHandlers, initial: { options: VideoSettings; t: Translate; lang: string }): SubtitleView {
  const root = html(MARKUP)
  const find = (selector: string) => root.querySelector(selector) as HTMLElement
  const [bar, status, text, original, translated] = ['.subs-bar', '.subs-status', '.subs-text', '.subs-original', '.subs-translated'].map(find)
  const buttons = { mode: find('[data-action="mode"]'), size: find('[data-action="size"]'), stop: find('[data-action="stop"]') }
  let state: VideoState | null = null
  let line: SubtitleLine | null = null
  let { t } = initial
  let isBilingual = true
  let lineTimer: ReturnType<typeof setTimeout> | undefined
  let capsuleTimer: ReturnType<typeof setTimeout> | undefined

  SHIELDED_EVENTS.forEach((type) => bar.addEventListener(type, (e) => e.stopPropagation()))
  // Focus stays with the player, so its own keys (space, arrows) go on working.
  bar.addEventListener('mousedown', (e) => e.preventDefault())
  buttons.mode.addEventListener('click', handlers.onMode)
  buttons.size.addEventListener('click', handlers.onSize)
  buttons.stop.addEventListener('click', handlers.onStop)

  const renderState = () => {
    if (!state) return
    bar.dataset.status = state.status
    status.textContent = describeVideoState(state, t)
    bar.classList.remove('is-quiet')
    clearTimeout(capsuleTimer)
    if (state.status === 'listening' || state.status === 'paused') capsuleTimer = setTimeout(() => bar.classList.add('is-quiet'), CAPSULE_MS)
  }

  const renderLine = () => {
    const hasTranslation = !!line?.translated && line.translated !== line.original
    // Without a translation (none needed, or it failed) the original is the subtitle.
    const showOriginal = !!line && (isBilingual || line.translated === line.original)
    original.hidden = !showOriginal
    translated.hidden = !hasTranslation
    original.classList.toggle('is-minor', hasTranslation)
    original.textContent = line?.original ?? ''
    translated.textContent = hasTranslation ? (line?.translated ?? '') : ''
    text.hidden = !showOriginal && !hasTranslation
  }

  const setOptions: SubtitleView['setOptions'] = (options, nextT, lang) => {
    t = nextT
    isBilingual = options.displayMode === 'bilingual'
    root.dataset.size = options.fontSize
    translated.lang = lang
    buttons.mode.classList.toggle('is-on', isBilingual)
    buttons.mode.setAttribute('aria-pressed', String(isBilingual))
    const labels = { mode: t('modeBilingual'), size: t('videoSize'), stop: t('videoStop') }
    for (const [name, label] of Object.entries(labels)) {
      const button = buttons[name as keyof typeof buttons]
      button.title = label
      button.setAttribute('aria-label', label)
    }
    renderState()
    renderLine()
  }

  setOptions(initial.options, initial.t, initial.lang)
  ui.layer.append(root)

  return {
    setState(next) {
      state = next
      renderState()
    },
    setOptions,
    setLine(next) {
      line = next
      renderLine()
      clearTimeout(lineTimer)
      text.classList.remove('is-faded')
      lineTimer = setTimeout(() => text.classList.add('is-faded'), LINE_MS)
    },
    place({ left, top, width, height }) {
      Object.assign(root.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` })
    },
    destroy() {
      clearTimeout(lineTimer)
      clearTimeout(capsuleTimer)
      root.remove()
    },
  }
}
