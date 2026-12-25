// The "video subtitles" card: starts and stops the session, and holds its settings.

import type { MessageKey, Translate } from '../shared/i18n'
import { getLanguage } from '../shared/languages'
import { describeVideoState, IDLE_VIDEO, type VideoCommand, type VideoPageEvent, type VideoState, type VideoTestResult } from '../shared/messages'
import {
  isValidAsrKey,
  isValidAsrModel,
  loadVideoSettings,
  onVideoSettingsChanged,
  parseAsrUrl,
  saveVideoSettings,
  SOURCE_LANGS,
  type SubtitleMode,
  type SubtitleSize,
  type VideoSettings,
} from '../shared/settings'
import { sitePattern } from '../shared/site-access'
import { segmented } from './segmented'

export interface VideoCard {
  /** Re-renders everything that depends on the interface language. */
  repaint(): void
}

interface VideoCardContext {
  /** Active tab, or null on pages extensions cannot run on. */
  readonly tabId: number | null
  readonly t: Translate
  /** Makes sure the content script runs in the tab (injected through activeTab if needed). */
  injectPage(): Promise<unknown>
}

type Kind = 'ok' | 'warn' | 'error' | ''

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

const KINDS: Partial<Record<VideoState['status'], Kind>> = { listening: 'ok', warn: 'warn', drm: 'warn', error: 'error' }

function setText(id: string, text: string, kind: Kind = ''): void {
  const el = $(id)
  el.textContent = text
  el.className = `small ${kind}`
}

const ask = <T>(message: VideoCommand | VideoPageEvent) => chrome.runtime.sendMessage(message) as Promise<T>

/** Must run in a click. The browser's prompt closes the popup: the next click then finds the grant. */
async function requestAccess(access: chrome.permissions.Permissions, onPrompt: () => void): Promise<boolean> {
  if (await chrome.permissions.contains(access)) return true
  onPrompt()
  return chrome.permissions.request(access)
}

export async function initVideoCard({ tabId, t, injectPage }: VideoCardContext): Promise<VideoCard> {
  let settings = await loadVideoSettings()
  let state: VideoState = IDLE_VIDEO
  /** Shown instead of the state until the next change: a hint or why a start failed. */
  let note: MessageKey | null = null
  const toggle = $<HTMLButtonElement>('video-toggle')
  const inputs = { url: $<HTMLInputElement>('asr-url'), model: $<HTMLInputElement>('asr-model'), key: $<HTMLInputElement>('asr-key') }

  const save = async (patch: Partial<VideoSettings>) => {
    settings = await saveVideoSettings(patch)
  }
  const modeSeg = segmented($('video-mode'), (value) => void save({ displayMode: value as SubtitleMode }))
  const sizeSeg = segmented($('video-size'), (value) => void save({ fontSize: value as SubtitleSize }))

  const isHere = () => state.status !== 'idle' && state.tabId === tabId
  const render = () => {
    toggle.textContent = t(isHere() ? 'videoStop' : 'videoStart')
    toggle.disabled = tabId === null
    if (note) setText('video-status', t(note), 'warn')
    else if (state.status !== 'idle' && state.tabId !== null && !isHere()) setText('video-status', t('videoOtherTab'))
    else setText('video-status', describeVideoState(state, t), KINDS[state.status])
  }
  const setNote = (next: MessageKey | null) => {
    note = next
    render()
  }
  const refreshState = async () => {
    state = (await ask<VideoState | null>({ type: 'silk:video-state' })) ?? IDLE_VIDEO
    // A failed start ends idle too; its reason stays readable.
    setNote(state.status === 'idle' ? note : null)
  }

  const fillSettings = () => {
    modeSeg.setValue(settings.displayMode)
    sizeSeg.setValue(settings.fontSize)
    const lang = $<HTMLSelectElement>('video-lang')
    const label = (code: string) => (code === 'auto' ? t('videoSourceAuto') : code === 'zh' ? t('videoChinese') : getLanguage(code).label)
    lang.replaceChildren(...SOURCE_LANGS.map((code) => new Option(label(code), code)))
    lang.value = settings.sourceLang
  }

  /** Saves the server settings and returns the address, or null when one of the fields is wrong. */
  const saveAsr = async (): Promise<URL | null> => {
    const url = parseAsrUrl(inputs.url.value)
    const checks: [HTMLInputElement, boolean, MessageKey][] = [
      [inputs.url, !!url, 'videoUrlInvalid'],
      [inputs.model, isValidAsrModel(inputs.model.value.trim()), 'videoModelInvalid'],
      [inputs.key, isValidAsrKey(inputs.key.value.trim()), 'videoKeyInvalid'],
    ]
    checks.forEach(([input, isValid]) => input.setAttribute('aria-invalid', String(!isValid)))
    const wrong = checks.find(([, isValid]) => !isValid)
    if (wrong) $<HTMLDetailsElement>('video-asr').open = true
    setText('asr-result', wrong ? t(wrong[2]) : '', 'error')
    if (wrong || !url) return null
    await save({ asrUrl: url.href, asrModel: inputs.model.value.trim(), asrApiKey: inputs.key.value.trim() })
    return url
  }

  const start = async () => {
    const url = await saveAsr()
    if (!url || tabId === null) return
    // One prompt for both. tabCapture is optional, as Chrome words it like access to every site;
    // `chrome.tabCapture` does not exist before the grant.
    const access: chrome.permissions.Permissions = { permissions: ['tabCapture'], origins: [sitePattern(url)] }
    if (!(await requestAccess(access, () => setNote('videoAllow')))) return setNote('videoErrDenied')
    setNote('videoConnecting')
    await injectPage()
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId })
    state = await ask<VideoState>({ type: 'silk:video-start', tabId, streamId })
    setNote(state.tabId === null ? state.note : null)
  }

  const stop = async () => {
    state = await ask<VideoState>({ type: 'silk:video-stop' })
    setNote(null)
  }

  const testAsr = async () => {
    const url = await saveAsr()
    if (!url) return
    if (!(await requestAccess({ origins: [sitePattern(url)] }, () => setText('asr-result', t('videoAllow'))))) return setText('asr-result', t('videoErrDenied'), 'error')
    setText('asr-result', t('connChecking'))
    const result = await ask<VideoTestResult>({ type: 'silk:video-test' })
    if (result.ok) setText('asr-result', t('videoAsrOk', { ms: result.latencyMs }), 'ok')
    else setText('asr-result', t(result.note, { detail: result.detail }), 'error')
  }

  /** Runs one click at a time and shows that it is busy. */
  const onClick = (button: HTMLButtonElement, job: () => Promise<unknown>, onFail: () => void) =>
    button.addEventListener('click', async () => {
      if (button.classList.contains('is-loading')) return
      button.classList.add('is-loading')
      try {
        await job()
      } catch (err) {
        console.error('[silk] video subtitles failed', err)
        onFail()
      } finally {
        button.classList.remove('is-loading')
      }
    })
  onClick(toggle, () => (isHere() ? stop() : start()), () => setNote('videoErrCapture'))
  onClick($('asr-test'), testAsr, () => setText('asr-result', t('backgroundUnreachable'), 'error'))

  inputs.url.value = settings.asrUrl
  inputs.model.value = settings.asrModel
  inputs.key.value = settings.asrApiKey
  Object.values(inputs).forEach((input) => input.addEventListener('change', () => void saveAsr()))
  $('video-lang').addEventListener('change', (e) => void save({ sourceLang: (e.target as HTMLSelectElement).value }))
  // The buttons on the video change the same settings and the same session.
  onVideoSettingsChanged((next) => {
    settings = next
    fillSettings()
  })
  chrome.storage.session.onChanged.addListener(() => void refreshState())
  fillSettings()
  render()
  await refreshState()

  return {
    repaint() {
      fillSettings()
      modeSeg.repaint()
      sizeSeg.repaint()
      render()
    },
  }
}
