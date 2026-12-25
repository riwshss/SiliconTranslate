import type { Entitlement } from './entitlement'
import type { MessageKey, Translate } from './i18n'
import type { DisplayMode } from './settings'

export const PORT_BATCH = 'silk:batch'
export const PORT_STREAM = 'silk:stream'

export type ErrorCode =
  | 'quota'
  | 'install-limit'
  | 'upgrade'
  | 'model-locked'
  | 'auth'
  | 'rate-limit'
  | 'bad-request'
  | 'network'
  | 'server'
  | 'bad-response'
  | 'aborted'
  | 'extension'

/** `message` is already in the interface language. */
export interface WireError {
  readonly code: ErrorCode
  readonly message: string
}

/** content → background over PORT_BATCH. `texts` are serialized markup strings. */
export interface BatchRequest {
  readonly texts: string[]
  readonly context: string
}

export type BatchEvent =
  | { readonly type: 'item'; readonly index: number; readonly text: string }
  | { readonly type: 'end'; readonly failed: number[]; readonly error?: WireError }

/** content → background over PORT_STREAM (selection popover). */
export interface StreamRequest {
  readonly text: string
  /** Translate the other way round (the card's switch-direction button). */
  readonly isReversed?: boolean
}

export type StreamEvent =
  | { readonly type: 'meta'; readonly targetLabel: string; readonly speech: string; readonly lang: string }
  | { readonly type: 'delta'; readonly text: string }
  | { readonly type: 'end'; readonly error?: WireError }

/** popup → background: entitlement and today's quota for the Silk AI engine, fetched live. */
export interface AccountRequest {
  readonly type: 'silk:account'
}

export type AccountResult =
  | { readonly ok: true; readonly latencyMs: number; readonly entitlement: Entitlement }
  | { readonly ok: false; readonly message: string }

/** popup / background (keyboard shortcut) → content via tabs.sendMessage */
export type TabMessage =
  | { readonly type: 'silk:get-state' }
  | { readonly type: 'silk:set-mode'; readonly mode: DisplayMode }
  /** The keyboard shortcut: original → default mode → the other mode → original. */
  | { readonly type: 'silk:toggle' }

export interface PageState {
  readonly mode: DisplayMode
  readonly started: boolean
  readonly done: number
  readonly total: number
  readonly failed: number
  readonly error: string | null
}

// ───────────── video subtitles ─────────────

export type VideoStatus = 'idle' | 'connecting' | 'listening' | 'paused' | 'warn' | 'error' | 'drm'

export interface VideoState {
  readonly status: VideoStatus
  /** Captured tab; null when idle. */
  readonly tabId: number | null
  /** Grows with every start and seek; results of an older epoch are thrown away. */
  readonly epoch: number
  /** What went wrong, for warn / error, with `detail` as its {detail} parameter. */
  readonly note: MessageKey | null
  readonly detail: string
}

export const IDLE_VIDEO: VideoState = { status: 'idle', tabId: null, epoch: 0, note: null, detail: '' }

const STATUS_LABELS: Record<Exclude<VideoStatus, 'idle'>, MessageKey> = {
  connecting: 'videoConnecting',
  listening: 'videoListening',
  paused: 'videoPaused',
  warn: 'videoOriginalOnly',
  error: 'videoError',
  drm: 'videoDrm',
}

/** The one line that describes a session, on the video and in the popup. */
export function describeVideoState(state: VideoState, t: Translate): string {
  if (state.status === 'idle') return ''
  return t(state.note ?? STATUS_LABELS[state.status], { detail: state.detail })
}

/** The page's current player, as far as the audio slicing needs to know. */
export interface MediaInfo {
  readonly paused: boolean
  /** A video is playing unmuted, so captured silence means protected audio. */
  readonly audible: boolean
  readonly rate: number
}

/** The page has no player of its own (e.g. it sits in a cross-origin frame): just listen. */
export const NO_PLAYER: MediaInfo = { paused: false, audible: false, rate: 1 }

/** popup → background. `streamId` comes from tabCapture in the popup's click. */
export type VideoCommand =
  | { readonly type: 'silk:video-start'; readonly tabId: number; readonly streamId: string }
  | { readonly type: 'silk:video-state' }
  | { readonly type: 'silk:video-test' }

export type VideoTestResult = { readonly ok: true; readonly latencyMs: number } | { readonly ok: false; readonly note: MessageKey; readonly detail: string }

/** content → background. */
export type VideoPageEvent =
  | { readonly type: 'silk:video-media'; readonly event: 'change' | 'seek' | 'ended'; readonly media: MediaInfo }
  /** Also sent by the popup. */
  | { readonly type: 'silk:video-stop' }

/** offscreen → background. `wav` is base64. */
export type CaptureEvent =
  | { readonly type: 'silk:capture-chunk'; readonly epoch: number; readonly id: number; readonly wav: string }
  | { readonly type: 'silk:capture-signal'; readonly signal: 'protected' | 'audible' | 'ended' }

/** background → offscreen. */
export type CaptureCommand =
  | { readonly type: 'silk:offscreen-start'; readonly streamId: string; readonly epoch: number; readonly media: MediaInfo }
  | { readonly type: 'silk:offscreen-media'; readonly epoch: number; readonly media: MediaInfo; readonly isEnded: boolean }
  | { readonly type: 'silk:offscreen-stop' }

/** background → content via tabs.sendMessage; `silk:video-show` is answered with the page's MediaInfo. */
export type VideoOverlayMessage =
  | { readonly type: 'silk:video-show'; readonly state: VideoState }
  | { readonly type: 'silk:video-hide' }
  | { readonly type: 'silk:video-ping' }
  | {
      readonly type: 'silk:video-caption'
      readonly epoch: number
      readonly id: number
      readonly original: string
      /** Null while the translation is on its way; equal to `original` when none is needed or it failed. */
      readonly translated: string | null
    }
