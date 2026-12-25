// AudioWorklet: mixes the tab's audio down to mono and posts it in 0.1 s blocks. It has no output,
// so nothing it does can reach the speakers.

// The worklet scope is not part of TypeScript's DOM library.
declare const sampleRate: number
declare class AudioWorkletProcessor {
  readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void

class PcmProcessor extends AudioWorkletProcessor {
  private block = new Float32Array(sampleRate / 10)
  private filled = 0

  process([channels]: Float32Array[][]): boolean {
    const frames = channels[0]?.length ?? 0
    for (let i = 0; i < frames; i++) {
      let sum = 0
      for (const channel of channels) sum += channel[i]
      this.block[this.filled++] = sum / channels.length
      if (this.filled < this.block.length) continue
      this.port.postMessage(this.block, [this.block.buffer])
      this.block = new Float32Array(sampleRate / 10)
      this.filled = 0
    }
    return true
  }
}

registerProcessor('silk-pcm', PcmProcessor)
