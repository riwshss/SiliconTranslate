// Audio maths for the video subtitles: cutting 16 kHz mono samples into sentence-sized pieces and
// wrapping them as WAV. Pure (no Web Audio types), so it can be unit-tested.

export const SAMPLE_RATE = 16_000

/** Seconds per piece. The first one is shorter so the first line shows up quickly. */
const FIRST_LIMITS = { min: 3.5, max: 6 }
const NEXT_LIMITS = { min: 6, max: 10 }
/** Shortest limits a fast-forwarded video can bring them down to. */
const FLOOR_LIMITS = { min: 2.5, max: 4 }

const TAIL_SEC = 0.25
/** A tail quieter than this is a pause between sentences: a good place to cut. */
const PAUSE_RMS = 0.008
/** A whole piece quieter than this has no speech and is not worth sending. */
const SILENCE_RMS = 0.0025

/** One worklet message (0.1 s) can overshoot the longest piece. */
const CAPACITY = (NEXT_LIMITS.max + 1) * SAMPLE_RATE

export function rms(samples: Float32Array): number {
  if (!samples.length) return 0
  let sum = 0
  for (const s of samples) sum += s * s
  return Math.sqrt(sum / samples.length)
}

/** A video at 2× says twice as much per second: cut twice as often. */
export function sliceLimits(isFirst: boolean, playbackRate: number): { min: number; max: number } {
  const { min, max } = isFirst ? FIRST_LIMITS : NEXT_LIMITS
  const speed = Math.max(1, playbackRate)
  return { min: Math.max(FLOOR_LIMITS.min, min / speed), max: Math.max(FLOOR_LIMITS.max, max / speed) }
}

/** Collects samples and hands out a piece at each pause, or at the length limit when nobody pauses. */
export class PcmSlicer {
  private readonly buffer = new Float32Array(CAPACITY)
  private length = 0
  private isFirst = true

  push(samples: Float32Array, playbackRate = 1): Float32Array | null {
    const room = samples.subarray(0, CAPACITY - this.length)
    this.buffer.set(room, this.length)
    this.length += room.length
    const { min, max } = sliceLimits(this.isFirst, playbackRate)
    const seconds = this.length / SAMPLE_RATE
    if (seconds < min) return null
    const tail = this.buffer.subarray(this.length - TAIL_SEC * SAMPLE_RATE, this.length)
    return seconds < max && rms(tail) >= PAUSE_RMS ? null : this.flush()
  }

  /** Everything collected so far, or null when it is silent. */
  flush(): Float32Array | null {
    const piece = this.buffer.slice(0, this.length)
    this.length = 0
    if (rms(piece) < SILENCE_RMS) return null
    this.isFirst = false
    return piece
  }

  /** Forgets the collected samples (seek): the next piece is a quick first one again. */
  reset(): void {
    this.length = 0
    this.isFirst = true
  }
}

/** 16-bit little-endian mono WAV: the standard 44-byte RIFF header, then the samples. */
export function encodeWav(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const dataBytes = samples.length * 2
  const bytes = new Uint8Array(44 + dataBytes)
  const view = new DataView(bytes.buffer)
  const ascii = (offset: number, text: string) => bytes.set([...text].map((c) => c.charCodeAt(0)), offset)
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  ascii(8, 'WAVEfmt ')
  view.setUint32(16, 16, true) // fmt chunk size
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, SAMPLE_RATE, true)
  view.setUint32(28, SAMPLE_RATE * 2, true) // bytes per second
  view.setUint16(32, 2, true) // bytes per frame
  view.setUint16(34, 16, true) // bits per sample
  ascii(36, 'data')
  view.setUint32(40, dataBytes, true)
  samples.forEach((sample, i) => {
    const s = Math.max(-1, Math.min(1, sample))
    view.setInt16(44 + i * 2, Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), true)
  })
  return bytes
}
