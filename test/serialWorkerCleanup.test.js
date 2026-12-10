import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('serial worker stream cleanup', () => {
  let messageHandler
  let replies
  let requestId

  async function request(type, payload = {}) {
    const id = ++requestId
    messageHandler({ data: { id, type, payload } })

    return new Promise((resolve) => {
      const poll = () => {
        const reply = replies.find(item => item.id === id)
        if (reply) {
          resolve(reply)
          return
        }
        setTimeout(poll, 0)
      }
      poll()
    })
  }

  beforeEach(async () => {
    vi.resetModules()
    messageHandler = null
    replies = []
    requestId = 0

    vi.stubGlobal('self', {
      addEventListener: vi.fn((type, handler) => {
        if (type === 'message')
          messageHandler = handler
      }),
      postMessage: vi.fn((message) => {
        replies.push(message)
      }),
    })
    vi.stubGlobal('indexedDB', undefined)

    await import('../src/workers/serial.worker.js')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('delivers continuous data within 40ms without inventing a text boundary and cancels deadlines on close', async () => {
    let input
    const readable = new ReadableStream({
      start(controller) {
        input = controller
      },
    })
    await request('attachSerialStreams', { readable, writable: new WritableStream(), recordCacheEnabled: false })
    vi.useFakeTimers()
    const expected = []
    for (let index = 0; index < 90; index++) {
      expected.push(index)
      input.enqueue(new Uint8Array([index]))
      await vi.advanceTimersByTimeAsync(1)
    }
    const early = replies.filter(item => item.type === 'plotterData')
    expect(early.length).toBeGreaterThanOrEqual(2)
    expect(early.every(item => item.payload.flush === false)).toBe(true)
    const closing = request('closeSerialStreams')
    await vi.advanceTimersByTimeAsync(1)
    await closing
    const events = replies.filter(item => item.type === 'plotterData')
    expect(events.at(-1).payload.flush).toBe(true)
    const received = events.flatMap(item => Array.from(new Uint8Array(item.payload.dataBuffer)))
    expect(received).toEqual(expected)
    await vi.advanceTimersByTimeAsync(100)
    expect(replies.filter(item => item.type === 'plotterData')).toHaveLength(events.length)
    expect(readable.locked).toBe(false)
  })

  it('flushes large chunks promptly without dropping bytes or treating the chunk as a complete text line', async () => {
    let input
    const readable = new ReadableStream({
      start(controller) {
        input = controller
      },
    })
    await request('attachSerialStreams', { readable, writable: new WritableStream(), recordCacheEnabled: false })
    vi.useFakeTimers()
    const bytes = Uint8Array.from({ length: 40000 }, (_, index) => index % 256)
    input.enqueue(bytes)
    await vi.advanceTimersByTimeAsync(0)
    const events = replies.filter(item => item.type === 'plotterData')
    expect(events).toHaveLength(1)
    expect(events[0].payload.flush).toBe(false)
    expect(new Uint8Array(events[0].payload.dataBuffer)).toEqual(bytes)
    const closing = request('closeSerialStreams')
    await vi.advanceTimersByTimeAsync(1)
    await closing
  })

  it('cancels the reader and closes the writer before reporting the serial streams closed', async () => {
    let resolveRead
    const pendingRead = new Promise((resolve) => {
      resolveRead = resolve
    })
    const reader = {
      read: vi.fn(() => pendingRead),
      cancel: vi.fn(() => {
        resolveRead({ done: true })
        return Promise.resolve()
      }),
      releaseLock: vi.fn(),
    }
    const writer = {
      write: vi.fn(() => Promise.resolve()),
      close: vi.fn(() => Promise.resolve()),
      abort: vi.fn(() => Promise.resolve()),
      releaseLock: vi.fn(),
    }
    const readable = {
      getReader: vi.fn(() => reader),
    }
    const writable = {
      getWriter: vi.fn(() => writer),
    }

    await request('attachSerialStreams', {
      readable,
      writable,
      recordCacheEnabled: false,
    })
    await request('sendSerial', { dataBuffer: new Uint8Array([0x01]).buffer })
    const closeReply = await request('closeSerialStreams')

    expect(closeReply.error).toBeUndefined()
    expect(readable.getReader).toHaveBeenCalled()
    expect(writable.getWriter).toHaveBeenCalled()
    expect(reader.cancel).toHaveBeenCalled()
    expect(writer.write).toHaveBeenCalled()
    expect(writer.close).toHaveBeenCalled()
    expect(writer.abort).not.toHaveBeenCalled()
    expect(writer.releaseLock).toHaveBeenCalled()
  })

  it('samples new bytes from an open connection without restarting the reader', async () => {
    let input
    const readable = new ReadableStream({
      start: (controller) => { input = controller },
    })
    const writable = new WritableStream()
    const encoder = new TextEncoder()

    await request('attachSerialStreams', { readable, writable, recordCacheEnabled: false })
    try {
      input.enqueue(encoder.encode('previous data'))
      await new Promise(resolve => setTimeout(resolve, 10))
      const capture = request('sampleSerial', { durationMs: 500, expected: 'UART_OK' })
      input.enqueue(encoder.encode('UART_'))
      input.enqueue(encoder.encode('OK'))
      const reply = await capture
      expect(reply.payload).toMatchObject({ matched: true, received: 7, error: '' })
      expect(readable.locked).toBe(true)

      const pending = request('sampleSerial', { durationMs: 10000, expected: '' })
      await request('cancelSerialSample')
      expect((await pending).payload.received).toBe(0)
      expect(readable.locked).toBe(true)
    }
    finally {
      await request('closeSerialStreams')
    }
    expect(readable.locked).toBe(false)
  })

  it('validates channel options before capture and decodes variable-channel frames in the worker', async () => {
    let input
    const readable = new ReadableStream({
      start: (controller) => { input = controller },
    })
    await request('attachSerialStreams', { readable, writable: new WritableStream(), recordCacheEnabled: false })
    try {
      const invalid = await request('sampleSerial', { durationMs: 500, expected: '', justFloat: true, channelCount: 33 })
      expect(invalid.error).toContain('1–32')
      const capture = request('sampleSerial', { durationMs: 500, expected: '', justFloat: true, channelCount: 7, record: true })
      const bytes = new Uint8Array(32 * 4)
      const view = new DataView(bytes.buffer)
      for (let frame = 0; frame < 4; frame++) {
        view.setFloat32(frame * 32, 1.25, true)
        bytes.set([0, 0, 128, 127], frame * 32 + 28)
      }
      input.enqueue(bytes.subarray(0, 15))
      input.enqueue(bytes.subarray(15))
      const captured = (await capture).payload
      expect(captured).toMatchObject({ channelCount: 7, frameBytes: 32, justFloatFrames: 4, justFloatTotalFrames: 4, channels: [1.25, 0, 0, 0, 0, 0, 0], error: '' })
      expect(captured.recording).toMatchObject({ recordedBytes: 128, received: 128, truncated: false })
      expect(captured.recording.chunks.map(chunk => chunk.data.length)).toEqual([15, 113])
      expect(readable.locked).toBe(true)
    }
    finally {
      await request('closeSerialStreams')
    }
    expect(readable.locked).toBe(false)
  })

  it('starts a fresh sample after cancellation without restarting the live reader or reusing old bytes', async () => {
    let input
    const readable = new ReadableStream({
      start(controller) {
        input = controller
      },
    })
    const getReader = vi.spyOn(readable, 'getReader')
    const encode = value => new TextEncoder().encode(value)
    await request('attachSerialStreams', { readable, writable: new WritableStream(), recordCacheEnabled: false })
    try {
      const first = request('sampleSerial', { durationMs: 10000, expected: 'UART_OK', record: true })
      input.enqueue(encode('UART_'))
      await new Promise(resolve => setTimeout(resolve, 10))
      await request('cancelSerialSample')
      expect((await first).payload).toMatchObject({ received: 5, matched: false })
      expect(readable.locked).toBe(true)

      const second = request('sampleSerial', { durationMs: 500, expected: 'UART_OK', record: true })
      input.enqueue(encode('OK'))
      expect((await second).payload).toMatchObject({ received: 2, matched: false, recording: { recordedBytes: 2 } })

      const third = request('sampleSerial', { durationMs: 500, expected: 'UART_OK', record: true })
      input.enqueue(encode('UART_OK'))
      expect((await third).payload).toMatchObject({ received: 7, matched: true, recording: { recordedBytes: 7 } })
      expect(getReader).toHaveBeenCalledTimes(1)
      expect(readable.locked).toBe(true)
    }
    finally {
      await request('closeSerialStreams')
    }
    expect(readable.locked).toBe(false)
  })

  it('retains a stream error during sampling and accepts a new stream attachment afterward', async () => {
    let input
    const readable = new ReadableStream({
      start(controller) {
        input = controller
      },
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await request('attachSerialStreams', { readable, writable: new WritableStream(), recordCacheEnabled: false })
    const pending = request('sampleSerial', { durationMs: 10000, expected: 'UART_OK' })
    input.error(new Error('simulated device disconnect'))
    expect((await pending).payload.error).toContain('simulated device disconnect')
    await request('closeSerialStreams')
    expect(readable.locked).toBe(false)

    let recoveredInput
    const recovered = new ReadableStream({
      start(controller) {
        recoveredInput = controller
      },
    })
    await request('attachSerialStreams', { readable: recovered, writable: new WritableStream(), recordCacheEnabled: false })
    try {
      const next = request('sampleSerial', { durationMs: 500, expected: 'UART_OK' })
      recoveredInput.enqueue(new TextEncoder().encode('UART_OK'))
      expect((await next).payload).toMatchObject({ matched: true, received: 7, error: '' })
    }
    finally {
      await request('closeSerialStreams')
    }
  })
})
