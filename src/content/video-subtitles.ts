// Page side of the video subtitles: follows the player (position, fullscreen, play / pause / seek)
// and shows the lines the service worker sends. Nothing exists in the page until a session starts.

import { resolveUiLang, translator } from '../shared/i18n'
import { NO_PLAYER, type MediaInfo, type VideoOverlayMessage, type VideoPageEvent, type VideoState } from '../shared/messages'
import {
  DEFAULT_VIDEO_SETTINGS,
  loadVideoSettings,
  onVideoSettingsChanged,
  saveVideoSettings,
  SUBTITLE_SIZES,
  type Settings,
  type VideoSettings,
} from '../shared/settings'
import { createUiHost } from './ui/host'
import { createSubtitleView, type SubtitleLine } from './ui/subtitles'

/** A smaller jump keeps the audio already collected. */
const SEEK_SEC = 2
/** Smaller players (previews, a sliver left on screen) cannot hold subtitles. */
const MIN_WIDTH = 160
const MIN_HEIGHT = 90
/** Catches what no event reports: a player moved by the page, a swapped <video>, a wiped host. */
const CHECK_MS = 1000
const MEDIA_EVENTS = ['play', 'playing', 'pause', 'ended', 'seeking', 'seeked', 'ratechange', 'volumechange', 'timeupdate', 'emptied']

interface Box {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

/** The part of an element inside the viewport, or null when too little of it shows. */
function visibleBox(element: Element): Box | null {
  const rect = element.getBoundingClientRect()
  const left = Math.max(0, rect.left)
  const top = Math.max(0, rect.top)
  const width = Math.min(innerWidth, rect.right) - left
  const height = Math.min(innerHeight, rect.bottom) - top
  return width >= MIN_WIDTH && height >= MIN_HEIGHT ? { left, top, width, height } : null
}

const isPlaying = (video: HTMLVideoElement) => !video.paused && !video.ended

/** The playing <video>, the largest on screen first; else the largest one on screen. */
// ponytail: videos inside a page's shadow roots are not found; the subtitles then sit at the bottom of the window.
function findPlayer(): HTMLVideoElement | null {
  const rank = (video: HTMLVideoElement) => {
    const box = visibleBox(video)
    return (isPlaying(video) ? 1e9 : 0) + (box ? box.width * box.height : 0)
  }
  const best = [...document.querySelectorAll('video')].map((video) => ({ video, score: rank(video) })).sort((a, b) => b.score - a.score)[0]
  return best?.score ? best.video : null
}

function mediaInfo(video: HTMLVideoElement | null): MediaInfo {
  if (!video) return NO_PLAYER
  return {
    // A video that never played (a teaser beside an embedded player) says nothing about the tab's sound.
    paused: !isPlaying(video) && video.played.length > 0,
    audible: isPlaying(video) && !video.muted && video.volume > 0,
    rate: video.playbackRate,
  }
}

function fullscreenElement(): Element | null {
  return document.fullscreenElement ?? (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ?? null
}

function startOverlay(getSettings: () => Settings, first: VideoState, onGone: () => void) {
  const lang = () => resolveUiLang(getSettings().uiLang)
  const abort = new AbortController()
  const { signal } = abort
  let state = first
  /** Lines up to this epoch belong to the scene before the last seek. */
  let staleEpoch = 0
  let lineId = 0
  let options: VideoSettings = DEFAULT_VIDEO_SETTINGS
  let player: HTMLVideoElement | null = findPlayer()
  let sentMedia = JSON.stringify(mediaInfo(player))
  let shownIn: Element | null = null
  let lastTime = player?.currentTime ?? 0
  let jumpFrom: number | null = null
  let frame = 0

  const send = (event: VideoPageEvent) => {
    try {
      chrome.runtime.sendMessage(event).catch(() => undefined)
    } catch {
      destroy() // The extension was updated or removed; this overlay is an orphan.
    }
  }
  const save = (patch: Partial<VideoSettings>) => void saveVideoSettings(patch).catch((err) => console.error('[silk] failed to save settings', err))

  const ui = createUiHost(lang())
  const view = createSubtitleView(
    ui,
    {
      onMode: () => save({ displayMode: options.displayMode === 'bilingual' ? 'translated' : 'bilingual' }),
      onSize: () => save({ fontSize: SUBTITLE_SIZES[(SUBTITLE_SIZES.indexOf(options.fontSize) + 1) % SUBTITLE_SIZES.length] }),
      onStop: () => {
        send({ type: 'silk:video-stop' })
        destroy()
      },
    },
    { options, t: translator(lang()), lang: getSettings().targetLang },
  )

  const refresh = () => {
    ui.setLang(lang())
    view.setOptions(options, translator(lang()), getSettings().targetLang)
  }
  const applyOptions = (next: VideoSettings) => {
    options = next
    refresh()
  }

  const layout = () => {
    frame = 0
    const fullscreen = fullscreenElement()
    if (fullscreen !== shownIn || !ui.layer.isConnected) {
      shownIn = fullscreen
      ui.setFullscreen(fullscreen)
    }
    view.place((player && visibleBox(player)) ?? { left: 0, top: 0, width: innerWidth, height: innerHeight })
  }
  const requestLayout = () => (frame ||= requestAnimationFrame(layout))
  const resizes = new ResizeObserver(requestLayout)

  const follow = () => {
    const next = findPlayer()
    if (next === player) return
    if (player) resizes.unobserve(player)
    if (next) resizes.observe(next)
    player = next
    lastTime = next?.currentTime ?? 0
    jumpFrom = null
  }

  const report = (event: Extract<VideoPageEvent, { type: 'silk:video-media' }>['event']) => {
    const media = mediaInfo(player)
    const key = JSON.stringify(media)
    if (event === 'change' && key === sentMedia) return
    sentMedia = key
    send({ type: 'silk:video-media', event, media })
  }

  const onSeek = () => {
    staleEpoch = state.epoch
    view.setLine(null)
    report('seek')
  }

  const onMediaEvent = ({ type, target }: Event) => {
    if (type !== 'timeupdate') follow()
    if (target !== player || !player) return report('change')
    if (type === 'timeupdate') {
      if (!player.seeking) lastTime = player.currentTime
    } else if (type === 'seeking') jumpFrom ??= lastTime
    else if (type === 'seeked') {
      const distance = Math.abs(player.currentTime - (jumpFrom ?? player.currentTime))
      jumpFrom = null
      if (distance > SEEK_SEC) onSeek()
    } else if (type === 'emptied') onSeek()
    else report(type === 'ended' ? 'ended' : 'change')
  }

  const check = () => {
    if (!chrome.runtime?.id) return destroy()
    follow()
    report('change')
    layout()
  }

  const stopListening = onVideoSettingsChanged(applyOptions)
  const timer = setInterval(check, CHECK_MS)
  function destroy() {
    abort.abort()
    clearInterval(timer)
    cancelAnimationFrame(frame)
    resizes.disconnect()
    if (chrome.runtime?.id) stopListening()
    view.destroy()
    ui.remove()
    onGone()
  }

  // Media events don't bubble, but they can be captured.
  MEDIA_EVENTS.forEach((type) => document.addEventListener(type, onMediaEvent, { capture: true, signal }))
  for (const type of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(type, layout, { signal })
  addEventListener('scroll', requestLayout, { capture: true, passive: true, signal })
  addEventListener('resize', requestLayout, { signal })
  addEventListener(
    'pagehide',
    () => {
      send({ type: 'silk:video-stop' })
      destroy()
    },
    { signal },
  )
  if (player) resizes.observe(player)
  view.setState(state)
  layout()
  loadVideoSettings().then(applyOptions, (err) => console.error('[silk] failed to load the subtitle settings', err))

  return {
    refresh,
    destroy,
    setState(next: VideoState) {
      if (next.epoch !== state.epoch) lineId = 0
      state = next
      view.setState(next)
    },
    showLine(epoch: number, id: number, line: SubtitleLine) {
      if (epoch !== state.epoch || epoch <= staleEpoch || id < lineId) return
      // Translations only: the previous line stays until this one is ready.
      if (line.translated === null && options.displayMode === 'translated') return
      lineId = id
      view.setLine(line)
    },
    media: () => mediaInfo(player),
  }
}

export interface VideoSubtitles {
  /** The answer to a message of the service worker. */
  handle(message: VideoOverlayMessage): MediaInfo | boolean
  /** Applies a changed interface or target language. */
  refresh(): void
}

export function createVideoSubtitles(getSettings: () => Settings): VideoSubtitles {
  let overlay: ReturnType<typeof startOverlay> | null = null
  return {
    handle(message) {
      switch (message.type) {
        case 'silk:video-show':
          if (overlay) overlay.setState(message.state)
          else overlay = startOverlay(getSettings, message.state, () => (overlay = null))
          return overlay.media()
        case 'silk:video-caption':
          overlay?.showLine(message.epoch, message.id, message)
          return true
        case 'silk:video-hide':
          overlay?.destroy()
          return true
        case 'silk:video-ping':
          return !!overlay
      }
    },
    refresh: () => overlay?.refresh(),
  }
}
