// Offscreen document: the only extension context that can hold a tab's audio stream. It keeps the
// tab audible, samples it on the side, and sends WAV pieces to the service worker.

import { encodeWav, PcmSlicer, SAMPLE_RATE } from '../core/pcm'
import type { CaptureCommand, CaptureEvent, MediaInfo } from '../shared/messages'

/** Digital silence this long while the player is audible: the audio is DRM-protected. */
const PROTECTED_AFTER_SEC = 8
/** Pieces waiting while the ASR server is busy; older ones are dropped so subtitles never lag far behind. */
const MAX_WAITING = 2
const BASE64_STEP = 0x8000

interface Capture {
  readonly stream: MediaStream
  readonly contexts: readonly AudioContext[]
}

interface Piece {
  readonly epoch: number
  readonly id: number
  readonly samples: Float32Array
}

const slicer = new PcmSlicer()
let capture: Capture | null = null
let epoch = 0
let media: MediaInfo = { paused: false, audible: false, rate: 1 }
let pieceId = 0
let waiting: Piece[] = []
let isSending = false
let zeroSamples = 0
let isProtected = false

function send(event: CaptureEvent): Promise<unknown> {
  return chrome.runtime.sendMessage(event).catch((err: unknown) => console.error('[silk] background unreachable', err))
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += BASE64_STEP) binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_STEP))
  return btoa(binary)
}

/** One piece at a time: the reply arrives once it has been recognized. */
async function drain(): Promise<void> {
  if (isSending) return
  isSending = true
  for (let piece = waiting.shift(); piece; piece = waiting.shift()) {
    await send({ type: 'silk:capture-chunk', epoch: piece.epoch, id: piece.id, wav: toBase64(encodeWav(piece.samples)) })
  }
  isSending = false
}

function enqueue(samples: Float32Array | null): void {
  if (!samples) return
  waiting = [...waiting, { epoch, id: ++pieceId, samples }].slice(-MAX_WAITING)
  void drain()
}

function watchForProtection(samples: Float32Array): void {
  if (samples.some((s) => s !== 0)) {
    zeroSamples = 0
    if (isProtected) void send({ type: 'silk:capture-signal', signal: 'audible' })
    isProtected = false
    return
  }
  zeroSamples = media.audible ? zeroSamples + samples.length : 0
  if (isProtected || zeroSamples < PROTECTED_AFTER_SEC * SAMPLE_RATE) return
  isProtected = true
  void send({ type: 'silk:capture-signal', signal: 'protected' })
}

function onSamples(samples: Float32Array): void {
  if (!capture || media.paused) return
  watchForProtection(samples)
  enqueue(slicer.push(samples, media.rate))
}

function forgetAudio(): void {
  slicer.reset()
  waiting = []
  zeroSamples = 0
  isProtected = false
}

/** Stopping every track is what removes the capture mark from the tab. */
async function release({ stream, contexts }: Capture): Promise<void> {
  stream.getTracks().forEach((track) => track.stop())
  await Promise.all(contexts.map((context) => context.close()))
}

async function stop(): Promise<void> {
  const current = capture
  capture = null
  forgetAudio()
  if (current) await release(current)
}

async function start(command: Extract<CaptureCommand, { type: 'silk:offscreen-start' }>): Promise<void> {
  await stop()
  epoch = command.epoch
  media = command.media
  // Chrome's own constraint syntax for tab capture; not in the standard types.
  const audio = { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: command.streamId } } as unknown as MediaTrackConstraints
  const stream = await navigator.mediaDevices.getUserMedia({ audio, video: false })
  // Capturing mutes the tab, so its sound is played back here, at the device's own rate. Sampling
  // runs in a second context: the browser resamples (with proper filtering) to what Whisper
  // expects, and with no path from there to a destination there can be no echo.
  const playback = new AudioContext()
  const sampler = new AudioContext({ sampleRate: SAMPLE_RATE })
  const next: Capture = { stream, contexts: [playback, sampler] }
  try {
    playback.createMediaStreamSource(stream).connect(playback.destination)
    await sampler.audioWorklet.addModule('pcm-worklet.js')
    const tap = new AudioWorkletNode(sampler, 'silk-pcm', { numberOfOutputs: 0 })
    tap.port.onmessage = (event: MessageEvent<Float32Array>) => onSamples(event.data)
    sampler.createMediaStreamSource(stream).connect(tap)
    await Promise.all([playback.resume(), sampler.resume()])
  } catch (err) {
    await release(next)
    throw err
  }
  stream.getAudioTracks()[0]?.addEventListener('ended', () => void send({ type: 'silk:capture-signal', signal: 'ended' }))
  capture = next
}

function updateMedia(command: Extract<CaptureCommand, { type: 'silk:offscreen-media' }>): void {
  if (command.epoch !== epoch) {
    epoch = command.epoch
    forgetAudio()
  }
  media = command.media
  // The last line of a video would otherwise wait for more audio that never comes.
  if (command.isEnded) enqueue(slicer.flush())
}

chrome.runtime.onMessage.addListener((message: CaptureCommand, sender, sendResponse) => {
  // Commands come from the service worker only: it is the one sender without a tab.
  if (sender.id !== chrome.runtime.id || sender.tab) return false
  switch (message?.type) {
    case 'silk:offscreen-start':
      start(message).then(
        () => sendResponse({ ok: true }),
        (err: unknown) => {
          console.error('[silk] failed to capture the tab', err)
          sendResponse({ ok: false })
        },
      )
      return true
    case 'silk:offscreen-media':
      updateMedia(message)
      return false
    case 'silk:offscreen-stop':
      stop().then(() => sendResponse({ ok: true }))
      return true
    default:
      return false
  }
})
