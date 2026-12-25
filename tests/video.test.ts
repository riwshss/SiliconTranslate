import { describe, expect, it } from 'vitest'
import { encodeWav, PcmSlicer, SAMPLE_RATE } from '../src/core/pcm'
import { cleanTranscript } from '../src/core/video-asr'

describe('video subtitles', () => {
  it('cuts the first piece at a pause and wraps it as 16 kHz mono WAV', () => {
    const slicer = new PcmSlicer()
    expect(slicer.push(new Float32Array(4 * SAMPLE_RATE).fill(0.5))).toBeNull()
    const piece = slicer.push(new Float32Array(0.25 * SAMPLE_RATE))
    expect(piece).toHaveLength(4.25 * SAMPLE_RATE)

    const wav = encodeWav(piece!)
    const view = new DataView(wav.buffer)
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe('RIFF')
    expect(view.getUint32(24, true)).toBe(SAMPLE_RATE)
    expect(view.getUint32(40, true)).toBe(wav.length - 44)
    expect(view.getInt16(44, true)).toBe(16384)
  })

  it('drops what Whisper makes up in silence and keeps speech', () => {
    for (const made of ['ご視聴ありがとうございました', 'Thank you for watching!', 'Subtitles by the Amara.org community', '字幕组', '…。！', 'you you you you you']) {
      expect(cleanTranscript(made), made).toBe('')
    }
    expect(cleanTranscript('He opened the door. Thanks for watching.')).toBe('He opened the door.')
    expect(cleanTranscript('No, no, no, I said stop.')).toBe('No, no, no, I said stop.')
  })
})
