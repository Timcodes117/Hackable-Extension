import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Mic } from '../src/lib/audio'

let tracks: { stop: ReturnType<typeof vi.fn> }[]
let addModule: ReturnType<typeof vi.fn>

beforeEach(() => {
  tracks = []
  addModule = vi.fn(async () => undefined)
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async () => {
        const track = { stop: vi.fn() }
        tracks.push(track)
        return { getTracks: () => [track] }
      },
    },
  })
  vi.stubGlobal(
    'AudioContext',
    class {
      audioWorklet = { addModule }
      createMediaStreamSource = () => ({ connect: () => undefined })
      close = async () => undefined
    },
  )
  vi.stubGlobal(
    'AudioWorkletNode',
    class {
      port = {}
      connect = () => undefined
      disconnect = () => undefined
    },
  )
})
afterEach(() => vi.unstubAllGlobals())

test('overlapping starts open one mic', async () => {
  const mic = new Mic()
  expect(await Promise.all([mic.start(() => {}), mic.start(() => {})])).toEqual([true, true])
  expect(tracks).toHaveLength(1)
  mic.stop()
  expect(tracks[0]!.stop).toHaveBeenCalled()
  expect(mic.active).toBe(false)
})

test('stopping while the mic is opening releases it', async () => {
  const mic = new Mic()
  const first = mic.start(() => {})
  mic.stop()
  const second = mic.start(() => {})
  expect(await first).toBe(false)
  expect(await second).toBe(true)
  expect(tracks[0]!.stop).toHaveBeenCalled()
  expect(tracks[1]!.stop).not.toHaveBeenCalled()
})

test('a failed audio setup releases the mic and can be retried', async () => {
  const mic = new Mic()
  addModule.mockRejectedValueOnce(new Error('no worklet'))
  await expect(mic.start(() => {})).rejects.toThrow('no worklet')
  expect(tracks[0]!.stop).toHaveBeenCalled()
  expect(await mic.start(() => {})).toBe(true)
})
