/** Mic capture at 16 kHz PCM + playback of 24 kHz PCM from Gemini Live. */

const MIC_SAMPLE_RATE = 16000
// ~64 ms per chunk at 16 kHz; Live recommends 20–100 ms chunks.
const MIC_BUFFER_SIZE = 1024

function floatTo16BitPCM(input: Float32Array): ArrayBuffer {
  const out = new Int16Array(input.length)
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]!))
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff
  }
  return out.buffer
}

export type MicHandle = {
  stop: () => void
}

export async function startMic(onPcm: (pcm: ArrayBuffer) => void): Promise<MicHandle> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
  })

  // Running the context at 16 kHz makes Chrome resample the mic properly
  // (with filtering), instead of us dropping samples by hand.
  const audioCtx = new AudioContext({ sampleRate: MIC_SAMPLE_RATE })
  const source = audioCtx.createMediaStreamSource(stream)
  const processor = audioCtx.createScriptProcessor(MIC_BUFFER_SIZE, 1, 1)
  const mute = audioCtx.createGain()
  mute.gain.value = 0

  processor.onaudioprocess = (ev) => {
    onPcm(floatTo16BitPCM(ev.inputBuffer.getChannelData(0)))
  }

  source.connect(processor)
  processor.connect(mute)
  mute.connect(audioCtx.destination)

  return {
    stop: () => {
      processor.disconnect()
      source.disconnect()
      mute.disconnect()
      stream.getTracks().forEach((t) => t.stop())
      void audioCtx.close()
    },
  }
}

// Gemini's voice output is mastered quietly; boost it and let the compressor
// catch peaks so the boost doesn't clip.
const PLAYBACK_GAIN = 2.8

export class PcmPlayer {
  private ctx: AudioContext | null = null
  private output: AudioNode | null = null
  private nextTime = 0
  private readonly sources = new Set<AudioBufferSourceNode>()
  private readonly sampleRate: number

  constructor(sampleRate = 24000) {
    this.sampleRate = sampleRate
  }

  private ensureCtx() {
    if (!this.ctx) {
      const ctx = new AudioContext({ sampleRate: this.sampleRate })
      const gain = ctx.createGain()
      gain.gain.value = PLAYBACK_GAIN
      const limiter = ctx.createDynamicsCompressor()
      limiter.threshold.value = -6
      limiter.knee.value = 6
      limiter.ratio.value = 12
      limiter.attack.value = 0.003
      limiter.release.value = 0.15
      gain.connect(limiter)
      limiter.connect(ctx.destination)
      this.ctx = ctx
      this.output = gain
      this.nextTime = ctx.currentTime
    }
    return this.ctx
  }

  /** True while mentor PCM is still scheduled — used to mute the mic uplink. */
  get playing(): boolean {
    if (this.sources.size > 0) return true
    if (!this.ctx) return false
    return this.nextTime > this.ctx.currentTime + 0.04
  }

  resume() {
    void this.ctx?.resume()
  }

  enqueue(pcm: ArrayBuffer) {
    const int16 = new Int16Array(pcm)
    if (!int16.length) return
    const ctx = this.ensureCtx()
    void ctx.resume()
    const float32 = new Float32Array(int16.length)
    for (let i = 0; i < int16.length; i++) float32[i] = int16[i]! / 0x8000
    const buffer = ctx.createBuffer(1, float32.length, this.sampleRate)
    buffer.copyToChannel(float32, 0)
    const src = ctx.createBufferSource()
    src.buffer = buffer
    src.connect(this.output!)
    src.onended = () => this.sources.delete(src)
    const startAt = Math.max(ctx.currentTime, this.nextTime)
    src.start(startAt)
    this.sources.add(src)
    this.nextTime = startAt + buffer.duration
  }

  /** Drop everything queued, e.g. when the student interrupts the mentor. */
  flush() {
    this.sources.forEach((src) => {
      try {
        src.stop()
      } catch {
        /* already stopped */
      }
    })
    this.sources.clear()
    this.nextTime = this.ctx?.currentTime ?? 0
  }

  stop() {
    this.flush()
    void this.ctx?.close()
    this.ctx = null
    this.output = null
    this.nextTime = 0
  }
}
