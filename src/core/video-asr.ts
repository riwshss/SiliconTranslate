// Client for an OpenAI-compatible speech-to-text endpoint (POST /v1/audio/transcriptions), normally
// a Whisper server on the user's own machine, and the filter for lines Whisper makes up in silence.

import type { MessageKey } from '../shared/i18n'
import type { VideoSettings } from '../shared/settings'

/** `key` is shown in the interface language, with `detail` as its {detail} parameter. */
export class AsrError extends Error {
  constructor(
    readonly key: Extract<MessageKey, `videoErr${string}`>,
    readonly detail = '',
  ) {
    super(`${key} ${detail}`.trim())
    this.name = 'AsrError'
  }
}

export type AsrConfig = Pick<VideoSettings, 'asrUrl' | 'asrModel' | 'asrApiKey' | 'sourceLang'>

const TIMEOUT_MS = 15_000
const MAX_DETAIL_CHARS = 120

/**
 * The recognized text of `wav`. Throws AsrError, or an AbortError when `signal` was aborted.
 */
export async function transcribe(cfg: AsrConfig, wav: Blob, signal?: AbortSignal, timeoutMs = TIMEOUT_MS): Promise<string> {
  const form = new FormData()
  form.append('file', wav, 'chunk.wav')
  form.append('model', cfg.asrModel)
  if (cfg.sourceLang !== 'auto') form.append('language', cfg.sourceLang)
  form.append('response_format', 'json')

  const timeout = AbortSignal.timeout(timeoutMs)
  try {
    const res = await fetch(cfg.asrUrl, {
      method: 'POST',
      headers: cfg.asrApiKey ? { Authorization: `Bearer ${cfg.asrApiKey}` } : {},
      body: form,
      credentials: 'omit',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    const body = await res.text()
    if (!res.ok) throw new AsrError('videoErrHttp', `${res.status} ${errorDetail(body)}`.trim())
    return parseTranscript(body)
  } catch (err) {
    if (err instanceof AsrError || signal?.aborted) throw err
    if (timeout.aborted) throw new AsrError('videoErrTimeout')
    throw new AsrError('videoErrOffline', new URL(cfg.asrUrl).host)
  }
}

function errorDetail(body: string): string {
  try {
    const json = JSON.parse(body) as { error?: { message?: unknown } | string; detail?: unknown; message?: unknown }
    const detail = (typeof json.error === 'object' ? json.error?.message : json.error) ?? json.detail ?? json.message
    return typeof detail === 'string' ? detail.slice(0, MAX_DETAIL_CHARS) : ''
  } catch {
    return ''
  }
}

/** Accepts `{ text }`, `{ segments: [{ text }] }` and plain text. */
export function parseTranscript(body: string): string {
  const raw = body.trim()
  if (raw.startsWith('<')) throw new AsrError('videoErrResponse')
  if (!raw.startsWith('{')) return raw
  let json: { text?: unknown; segments?: unknown }
  try {
    json = JSON.parse(raw) as typeof json
  } catch {
    throw new AsrError('videoErrResponse')
  }
  if (typeof json.text === 'string') return json.text.trim()
  if (!Array.isArray(json.segments)) throw new AsrError('videoErrResponse')
  return json.segments
    .map((segment: { text?: unknown } | null) => (typeof segment?.text === 'string' ? segment.text : ''))
    .join('')
    .trim()
}

/** Closing phrases of the videos Whisper was trained on; it repeats them over music and silence. */
const HALLUCINATIONS = [
  /ご(視|覧|清)聴.*ありがとう/,
  /チャンネル登録/,
  /thank(s| you)( (so|very) much)? for watching/i,
  /(sub(title)?s|captions?|captioned|subtitled|transcribed|transcription) by\b/i,
  /字幕\s*(组|組|志愿者|志願者|制作|製作|提供|by)/i,
  /(感谢|感謝|谢谢|謝謝).{0,6}(观看|觀看|收看|收听|收聽)/,
  /[请請]不吝/,
  /시청해\s*주셔서\s*감사/,
]
/** A longer sentence that contains such a phrase is more likely real speech. */
const MAX_HALLUCINATION_CHARS = 60
/** The same short phrase four times or more in a row. */
const REPEATED = /(.{1,40}?)[\s\p{P}]*(?:\1[\s\p{P}]*){3,}/gsu
const REPEATED_SHARE = 0.8

/** The transcript without made-up sentences; '' when nothing worth showing is left. */
export function cleanTranscript(text: string): string {
  const kept = text
    .split(/(?<=[。！？!?\n]|\.(?=\s))/)
    .filter((sentence) => sentence.trim().length > MAX_HALLUCINATION_CHARS || !HALLUCINATIONS.some((re) => re.test(sentence)))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
  if (!/[\p{L}\p{N}]/u.test(kept)) return ''
  const repeated = [...kept.matchAll(REPEATED)].reduce((sum, match) => sum + match[0].length, 0)
  return repeated >= kept.length * REPEATED_SHARE ? '' : kept
}
