/** Mic capture off the main thread, so a busy problem page can't glitch it. */

// AudioWorkletGlobalScope is not in TypeScript's DOM lib.
declare class AudioWorkletProcessor {
  readonly port: MessagePort
}
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void

// 64 ms at 16 kHz; Live recommends 20–100 ms chunks.
const CHUNK_SAMPLES = 1024

class MicCapture extends AudioWorkletProcessor {
  private chunk = new Int16Array(CHUNK_SAMPLES)
  private filled = 0

  process(inputs: Float32Array[][]): boolean {
    for (const sample of inputs[0]?.[0] ?? []) {
      const s = Math.max(-1, Math.min(1, sample))
      this.chunk[this.filled++] = s < 0 ? s * 0x8000 : s * 0x7fff
      if (this.filled < CHUNK_SAMPLES) continue
      this.port.postMessage(this.chunk.buffer, [this.chunk.buffer])
      this.chunk = new Int16Array(CHUNK_SAMPLES)
      this.filled = 0
    }
    return true
  }
}

registerProcessor('mic-capture', MicCapture)
