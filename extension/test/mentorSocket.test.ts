import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { emptyContext } from '../src/adapters/types'
import { MentorSocket } from '../src/lib/mentorSocket'

class FakeWebSocket {
  static OPEN = 1
  static last: FakeWebSocket
  readyState = 1
  sent: { type: string; context?: { title: string | null } }[] = []
  onopen?: () => void
  onclose?: (ev: { code: number; reason: string }) => void
  constructor() {
    FakeWebSocket.last = this
    queueMicrotask(() => this.onopen?.())
  }
  send(data: string) {
    this.sent.push(JSON.parse(data))
  }
  close() {
    this.readyState = 3
  }
}

const context = (title: string) => ({ ...emptyContext('leetcode'), title })
const types = () => FakeWebSocket.last.sent.map((m) => m.type)

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', FakeWebSocket)
  vi.stubGlobal('window', globalThis)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('context updates wait for session.start, and only the newest is sent', async () => {
  const socket = new MentorSocket('ws://test')
  await socket.connect()
  socket.send({ type: 'context.update', context: context('old') })
  socket.send({ type: 'context.update', context: context('new') })
  expect(types()).toEqual([])
  socket.send({ type: 'session.start' })
  expect(types()).toEqual(['session.start', 'context.update'])
  expect(FakeWebSocket.last.sent[1]!.context!.title).toBe('new')

  socket.send({ type: 'context.update', context: context('live') })
  expect(types()).toHaveLength(3)
  socket.holdContext()
  socket.send({ type: 'context.update', context: context('next problem') })
  expect(types()).toHaveLength(3)
})

test('pings every 30 s until the socket closes', async () => {
  const onClose = vi.fn()
  const socket = new MentorSocket('ws://test', { onClose })
  await socket.connect()
  vi.advanceTimersByTime(60_000)
  expect(types()).toEqual(['ping', 'ping'])
  FakeWebSocket.last.onclose?.({ code: 1006, reason: '' })
  expect(onClose).toHaveBeenCalledWith(1006, '')
  expect(vi.getTimerCount()).toBe(0)

  await socket.connect()
  socket.close()
  expect(vi.getTimerCount()).toBe(0)
})
