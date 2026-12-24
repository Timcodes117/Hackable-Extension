/** Mic capture at 16 kHz PCM + playback of 24 kHz PCM from Gemini Live. */

import micWorkletUrl from './micWorklet?worker&url'

const MIC_SAMPLE_RATE = 16000

type MicHandle = {
  stop: () => void
}

async function openMic(onPcm: (pcm: ArrayBuffer) => void): Promise<MicHandle> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
  })
  let audioCtx: AudioContext | null = null
  const stop = () => {
    stream.getTracks().forEach((t) => t.stop())
    void audioCtx?.close()
  }
  try {
    // Running the context at 16 kHz makes Chrome resample the mic properly
    // (with filtering), instead of us dropping samples by hand.
    audioCtx = new AudioContext({ sampleRate: MIC_SAMPLE_RATE })
    await audioCtx.audioWorklet.addModule(micWorkletUrl)
    const capture = new AudioWorkletNode(audioCtx, 'mic-capture', { channelCount: 1, channelCountMode: 'explicit' })
    capture.port.onmessage = (ev: MessageEvent<ArrayBuffer>) => onPcm(ev.data)
    audioCtx.createMediaStreamSource(stream).connect(capture)
    // Its output is silence; Chrome only runs nodes that reach the destination.
    capture.connect(audioCtx.destination)
    return {
      stop: () => {
        capture.port.onmessage = null
        capture.disconnect()
        stop()
      },
    }
  } catch (err) {
    stop()
    throw err
  }
}

/** The one microphone. Overlapping start() calls share a single capture. */
export class Mic {
  private handle: MicHandle | null = null
  private opening: Promise<boolean> | null = null

  get active(): boolean {
    return this.handle != null
  }

  /** True once capturing; false if stop() was called while Chrome was opening it. */
  start(onPcm: (pcm: ArrayBuffer) => void): Promise<boolean> {
    if (this.handle) return Promise.resolve(true)
    if (this.opening) return this.opening
    const opening: Promise<boolean> = openMic(onPcm).then(
      (handle) => {
        if (this.opening !== opening) {
          handle.stop()
          return false
        }
        this.opening = null
        this.handle = handle
        return true
      },
      (err) => {
        if (this.opening !== opening) return false
        this.opening = null
        throw err
      },
    )
    this.opening = opening
    return opening
  }

  stop() {
    this.opening = null
    this.handle?.stop()
    this.handle = null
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
