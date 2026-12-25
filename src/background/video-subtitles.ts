// Video subtitles: tab audio (offscreen document) → speech recognition on the user's ASR server →
// the normal Silk translation → captions in the page overlay. One tab at a time.

import { escapeText, stripMarkup } from '../core/markup-text'
import { encodeWav, SAMPLE_RATE } from '../core/pcm'
import { isLikelyInLanguage, shouldTranslateText } from '../core/text-filter'
import { AsrError, cleanTranscript, transcribe } from '../core/video-asr'
import type { MessageKey } from '../shared/i18n'
import {
  IDLE_VIDEO,
  NO_PLAYER,
  type CaptureCommand,
  type CaptureEvent,
  type ErrorCode,
  type MediaInfo,
  type VideoCommand,
  type VideoOverlayMessage,
  type VideoPageEvent,
  type VideoState,
  type VideoTestResult,
} from '../shared/messages'
import { loadSettings, loadVideoSettings } from '../shared/settings'
import { translateBatch } from './translator'

const OFFSCREEN_PAGE = 'offscreen.html'
/** Survives the service worker being shut down while a video is paused; gone with the browser. */
const SESSION_KEY = 'videoSession'
/** A translation this late has missed its scene: show the original instead. */
const TRANSLATE_TIMEOUT_MS = 12_000
/** The first request may have to load the model. */
const TEST_TIMEOUT_MS = 60_000
const MAX_RATE = 16

/** Refusals worth naming; anything else is a passing hiccup and gets a general note. */
const NAMED_REFUSALS: ReadonlySet<ErrorCode> = new Set(['quota', 'install-limit', 'upgrade', 'model-locked', 'auth'])

let state: VideoState = IDLE_VIDEO
/** Aborted on every seek and stop, so a stale piece costs neither ASR time nor quota. */
let inFlight = new AbortController()
/** The player as last reported, also while a start is still on its way. */
let player: MediaInfo = NO_PLAYER

const restored: Promise<void> = chrome.storage.session
  .get(SESSION_KEY)
  .then((stored) => {
    state = (stored[SESSION_KEY] as VideoState | undefined) ?? IDLE_VIDEO
  })
  .catch((err) => console.error('[silk] failed to restore the subtitle session', err))

/** Starts and stops run one after another. */
let lifecycle: Promise<unknown> = restored
function exclusive<T>(job: () => Promise<T>): Promise<T> {
  const run = lifecycle.then(job)
  lifecycle = run.catch(() => undefined)
  return run
}

const isCurrent = (epoch: number) => state.status !== 'idle' && state.epoch === epoch

/** Undefined when the page has no content script (it navigated away). */
function sendToPage(tabId: number, message: VideoOverlayMessage): Promise<unknown> {
  return chrome.tabs.sendMessage(tabId, message, { frameId: 0 }).catch(() => undefined)
}

function sendToCapture(command: CaptureCommand): Promise<unknown> {
  return chrome.runtime.sendMessage(command).catch(() => undefined)
}

function setState(patch: Partial<VideoState>): void {
  const next = { ...state, ...patch }
  if ((Object.keys(next) as (keyof VideoState)[]).every((key) => next[key] === state[key])) return
  state = next
  chrome.storage.session.set({ [SESSION_KEY]: state }).catch((err) => console.error('[silk] failed to keep the subtitle session', err))
  if (state.tabId !== null) void sendToPage(state.tabId, { type: 'silk:video-show', state })
}

function toMediaInfo(value: unknown): MediaInfo {
  const media = value as Partial<MediaInfo> | undefined
  const rate = Number(media?.rate)
  return media ? { paused: media.paused === true, audible: media.audible === true, rate: rate > 0 && rate <= MAX_RATE ? rate : 1 } : NO_PLAYER
}

// ───────────── start / stop ─────────────

async function hasOffscreen(): Promise<boolean> {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType] })
  return contexts.length > 0
}

/** Ends the capture and closes the offscreen document, which clears the tab's capture mark. */
async function tearDown(): Promise<void> {
  const { tabId } = state
  inFlight.abort()
  state = IDLE_VIDEO
  await chrome.storage.session.remove(SESSION_KEY)
  if (await hasOffscreen()) {
    await sendToCapture({ type: 'silk:offscreen-stop' })
    await chrome.offscreen.closeDocument().catch((err) => console.error('[silk] failed to close the offscreen document', err))
  }
  if (tabId !== null) await sendToPage(tabId, { type: 'silk:video-hide' })
}

async function start(tabId: number, streamId: string): Promise<VideoState> {
  await tearDown()
  inFlight = new AbortController()
  // A clock reading, so it is larger than any epoch of an earlier session.
  const epoch = Date.now()
  state = { ...IDLE_VIDEO, status: 'connecting', tabId, epoch }
  await chrome.storage.session.set({ [SESSION_KEY]: state })
  try {
    const reported = await sendToPage(tabId, { type: 'silk:video-show', state })
    if (!reported) throw new Error('the page has no content script')
    player = toMediaInfo(reported)
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PAGE,
      reasons: ['USER_MEDIA' as chrome.offscreen.Reason],
      justification: 'Captures the audio of the tab the user picked, to show live translated subtitles.',
    })
    const reply = (await sendToCapture({ type: 'silk:offscreen-start', streamId, epoch: state.epoch, media: player })) as { ok?: boolean } | undefined
    if (!reply?.ok) throw new Error('tab capture was refused')
    setState({ status: player.paused ? 'paused' : 'listening' })
    return state
  } catch (err) {
    console.error('[silk] failed to start video subtitles', err)
    await tearDown()
    return { ...IDLE_VIDEO, status: 'error', note: 'videoErrCapture' }
  }
}

const stop = () =>
  exclusive(async () => {
    await tearDown()
    return state
  })

const stopTab = (tabId: number) => exclusive(async () => (state.tabId === tabId ? tearDown() : undefined))

// ───────────── page and capture events ─────────────

function onMedia({ event, media }: Extract<VideoPageEvent, { type: 'silk:video-media' }>): void {
  player = toMediaInfo(media)
  if (event === 'seek') {
    inFlight.abort()
    inFlight = new AbortController()
    setState({ epoch: state.epoch + 1 })
  }
  if (state.status === 'listening' && player.paused) setState({ status: 'paused' })
  else if (state.status === 'paused' && !player.paused) setState({ status: 'listening' })
  void sendToCapture({ type: 'silk:offscreen-media', epoch: state.epoch, media: player, isEnded: event === 'ended' })
}

function onSignal(signal: Extract<CaptureEvent, { type: 'silk:capture-signal' }>['signal']): void {
  if (signal === 'ended') void stop()
  else if (signal === 'protected') setState({ status: 'drm', note: null, detail: '' })
  else if (state.status === 'drm') setState({ status: 'listening' })
}

/** Resolves once the piece is recognized; its translation goes on while the next piece is heard. */
async function onChunk({ epoch, id, wav }: Extract<CaptureEvent, { type: 'silk:capture-chunk' }>): Promise<void> {
  if (!isCurrent(epoch)) return
  const { signal } = inFlight
  let text: string
  try {
    const [settings, audio] = await Promise.all([loadVideoSettings(), fetch(`data:audio/wav;base64,${wav}`).then((res) => res.blob())])
    text = cleanTranscript(await transcribe(settings, audio, signal))
  } catch (err) {
    if (!isCurrent(epoch) || signal.aborted) return
    if (!(err instanceof AsrError)) console.error('[silk] speech recognition failed', err)
    const { key, detail } = err instanceof AsrError ? err : new AsrError('videoErrResponse')
    setState({ status: 'error', note: key, detail })
    return
  }
  if (!isCurrent(epoch)) return
  if (state.status === 'error') setState({ status: 'listening', note: null, detail: '' })
  if (text) void showCaption(epoch, id, text, signal)
}

async function showCaption(epoch: number, id: number, original: string, signal: AbortSignal): Promise<void> {
  const show = (translated: string | null) => {
    if (isCurrent(epoch) && state.tabId !== null) void sendToPage(state.tabId, { type: 'silk:video-caption', epoch, id, original, translated })
  }
  const clearWarning = () => isCurrent(epoch) && state.status === 'warn' && setState({ status: 'listening', note: null })
  try {
    const [settings, { sourceLang }] = await Promise.all([loadSettings(), loadVideoSettings()])
    const isInTarget = sourceLang === settings.targetLang.split('-')[0] || isLikelyInLanguage(original, settings.targetLang)
    if (isInTarget || !shouldTranslateText(original)) {
      show(original)
      clearWarning()
      return
    }
    show(null)
    const title = await chrome.tabs.get(state.tabId ?? -1).then(
      (tab) => tab.title ?? '',
      () => '',
    )
    let translated = ''
    const outcome = await translateBatch(
      settings,
      [escapeText(original)],
      title,
      (_, markup) => (translated = stripMarkup(markup)),
      AbortSignal.any([signal, AbortSignal.timeout(TRANSLATE_TIMEOUT_MS)]),
    )
    if (!isCurrent(epoch)) return
    show(translated || original)
    if (translated) clearWarning()
    else onTranslateFailure(outcome.error?.code)
  } catch (err) {
    if (!isCurrent(epoch)) return
    show(original)
    onTranslateFailure((err as { code?: ErrorCode }).code)
  }
}

let onRefused: (code: ErrorCode | undefined) => void = () => undefined

/** Subtitles go on in the original language, with a quiet note. */
function onTranslateFailure(code: ErrorCode | undefined): void {
  onRefused(code)
  const note: MessageKey = code && NAMED_REFUSALS.has(code) ? `error.${code}` : 'videoOriginalOnly'
  if (state.status === 'listening' || state.status === 'warn') setState({ status: 'warn', note, detail: '' })
}

/** One second of silence through the real endpoint: checks address, model and key together. */
async function testAsr(): Promise<VideoTestResult> {
  const started = performance.now()
  try {
    const silence = new Blob([encodeWav(new Float32Array(SAMPLE_RATE))], { type: 'audio/wav' })
    await transcribe(await loadVideoSettings(), silence, undefined, TEST_TIMEOUT_MS)
    return { ok: true, latencyMs: Math.round(performance.now() - started) }
  } catch (err) {
    const { key, detail } = err instanceof AsrError ? err : new AsrError('videoErrResponse')
    return { ok: false, note: key, detail }
  }
}

// ───────────── wiring ─────────────

type VideoMessage = VideoCommand | VideoPageEvent | CaptureEvent

/** The answer to a message, or null when it is not one of ours. */
function handle(message: VideoMessage, sender: chrome.runtime.MessageSender): Promise<unknown> | null {
  const isOwnPage = !!sender.url?.startsWith(chrome.runtime.getURL(''))
  switch (message?.type) {
    case 'silk:video-start':
      return isOwnPage ? exclusive(() => start(message.tabId, message.streamId)) : null
    case 'silk:video-state':
      return restored.then(() => state)
    case 'silk:video-test':
      return isOwnPage ? testAsr() : null
    case 'silk:video-stop':
      return isOwnPage ? stop() : stopTab(sender.tab?.id ?? -1)
    case 'silk:video-media':
      return restored.then(() => (state.status !== 'idle' && sender.tab?.id === state.tabId ? onMedia(message) : undefined))
    case 'silk:capture-chunk':
      return isOwnPage ? restored.then(() => onChunk(message)) : null
    case 'silk:capture-signal':
      return isOwnPage ? restored.then(() => (state.status === 'idle' ? undefined : onSignal(message.signal))) : null
    default:
      return null
  }
}

/**
 * Opening the popup marked this tab as "invoked" while tabCapture was not granted yet, and Chrome
 * neither upgrades that mark nor drops it on a reload: capture only works in a new tab. The old
 * tab stays, paused.
 */
async function moveToFreshTab(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (tab?.id === undefined) return
  await chrome.scripting
    .executeScript({ target: { tabId: tab.id }, func: () => document.querySelectorAll('video').forEach((video) => video.pause()) })
    .catch((err) => console.warn('[silk] could not pause the old tab', err))
  await chrome.tabs.duplicate(tab.id)
}

/** `refused` hears about backend refusals, so the plan or the install token can be fetched again. */
export function registerVideoSubtitles(refused: (code: ErrorCode | undefined) => void): void {
  onRefused = refused
  chrome.runtime.onMessage.addListener((message: VideoMessage, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false
    const answer = handle(message, sender)
    if (!answer) return false
    answer
      .catch((err: unknown) => console.error('[silk] video subtitles failed', err))
      .then((value) => sendResponse(value ?? null))
    return true
  })
  chrome.permissions.onAdded.addListener(({ permissions }) => {
    if (permissions?.includes('tabCapture')) moveToFreshTab().catch((err) => console.error('[silk] failed to open a fresh tab', err))
  })
  chrome.tabs.onRemoved.addListener((tabId) => void stopTab(tabId))
  // A new document has no overlay to answer the ping; an in-page navigation (SPA) keeps it.
  chrome.tabs.onUpdated.addListener(async (tabId, change) => {
    if (!change.status) return
    await restored
    if (state.tabId !== tabId || state.status === 'connecting') return
    if (!(await sendToPage(tabId, { type: 'silk:video-ping' }))) await stopTab(tabId)
  })
}
