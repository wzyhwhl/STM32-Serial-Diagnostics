import { describe, expect, it, vi } from 'vitest'
import { createSerialSample, interpretSample, scanSerialPort } from '../src/utils/serialDiagnostics.js'

const encode = value => new TextEncoder().encode(value)

function justFloatData(channelCount, frames, values = []) {
  const frameBytes = channelCount * 4 + 4
  const bytes = new Uint8Array(frameBytes * frames)
  const view = new DataView(bytes.buffer)
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < channelCount; channel++)
      view.setFloat32(frame * frameBytes + channel * 4, values[channel] ?? channel + 0.25, true)
    bytes.set([0, 0, 128, 127], frame * frameBytes + frameBytes - 4)
  }
  return bytes
}

function fakePort(streamForRate) {
  const attempts = []
  let closes = 0
  return {
    attempts,
    get closes() { return closes },
    async open({ baudRate }) {
      attempts.push(baudRate)
      this.readable = streamForRate(baudRate)
    },
    async close() {
      if (this.readable?.locked)
        throw new Error('reader still locked')
      closes += 1
    },
  }
}

async function scan(port, controller = new AbortController(), durationMs = 5) {
  const results = []
  await scanSerialPort(port, { dataBits: 8, stopBits: 1, parity: 'none' }, {
    rates: [115200, 9600, 19200],
    expected: 'UART_OK',
    durationMs,
    onResult: row => results.push(row),
    signal: controller.signal,
  })
  return results
}

describe('serial diagnostics', () => {
  it.each([1, 7, 10, 16, 32])('identifies exactly four complete frames with %i channels', (channelCount) => {
    const sample = createSerialSample('', true)
    const bytes = justFloatData(channelCount, 4)
    for (let i = 0; i < bytes.length; i += 3)
      sample.append(bytes.subarray(i, i + 3))
    expect(interpretSample(sample.finish())).toMatchObject({
      kind: 'justFloat',
      channelCount,
      frameBytes: channelCount * 4 + 4,
      justFloatFrames: 4,
      justFloatTotalFrames: 4,
      channels: Array.from({ length: channelCount }, (_, i) => i + 0.25),
    })
  })

  it('does not accept three frames or a partial frame as four complete frames', () => {
    for (const bytes of [justFloatData(7, 3), justFloatData(7, 4).subarray(2)]) {
      const sample = createSerialSample('', true)
      sample.append(bytes)
      expect(interpretSample(sample.finish()).kind).not.toBe('justFloat')
    }
  })

  it('allows a fixed channel count and rejects incompatible or invalid counts', () => {
    const sample = createSerialSample('', true, 10)
    sample.append(justFloatData(7, 8))
    expect(interpretSample(sample.finish()).kind).not.toBe('justFloat')
    expect(() => createSerialSample('', true, 33)).toThrow('1–32')
    expect(() => createSerialSample('', true, 1.5)).toThrow('1–32')
  })

  it('reconfirms after a byte gap and distinguishes total frames from the longest run', () => {
    const sample = createSerialSample('', true, 7)
    sample.append(justFloatData(7, 4))
    sample.append(Uint8Array.of(42))
    sample.append(justFloatData(7, 5))
    expect(interpretSample(sample.finish())).toMatchObject({ justFloatFrames: 5, justFloatTotalFrames: 9 })
  })

  it('reports sampling average fps, last-frame age, static data and non-finite channels', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
    try {
      const sample = createSerialSample('', true, 3)
      sample.append(justFloatData(3, 15, [Number.NaN, Infinity, -Infinity]), 900)
      expect(interpretSample(sample.finish(1100))).toMatchObject({
        kind: 'justFloat',
        durationMs: 1000,
        justFloatFps: 15,
        lastFrameAgeMs: 200,
        nonFiniteChannels: [0, 1, 2],
        unchangedFrames: 12,
      })
    }
    finally {
      clock.mockRestore()
    }
  })

  it('prefers the fundamental spacing over a multiple of the frame size', () => {
    const sample = createSerialSample('', true)
    sample.append(justFloatData(1, 40))
    expect(interpretSample(sample.finish())).toMatchObject({ channelCount: 1, justFloatFrames: 40 })
  })

  it('matches text split across reads after the bounded preview', () => {
    const sample = createSerialSample('UART_OK')
    sample.append(new Uint8Array(18000))
    sample.append(encode('UART_'))
    sample.append(encode('OK'))
    expect(interpretSample(sample.finish())).toMatchObject({ kind: 'match', received: 18007, truncated: true })
  })

  it('distinguishes silence and binary data', () => {
    const sample = createSerialSample('UART_OK')
    expect(interpretSample(sample.finish()).kind).toBe('silent')
    sample.append(new Uint8Array([0x00, 0xFF]))
    expect(interpretSample(sample.finish())).toMatchObject({ kind: 'raw', hex: '00 ff' })
  })

  it('recognizes 44-byte JustFloat frames across read boundaries and rejects isolated tails', async () => {
    const frame = new Uint8Array(44)
    frame.set([0x80, 0x7F], 42)
    const payload = new Uint8Array(5 * frame.length)
    for (let offset = 0; offset < payload.length; offset += frame.length)
      payload.set(frame, offset)

    const port = fakePort(rate => new ReadableStream({
      start(stream) {
        if (rate === 115200) {
          stream.enqueue(payload.subarray(2, 43))
          stream.enqueue(payload.subarray(43))
        }
        else {
          stream.enqueue(new Uint8Array([0, 0, 0x80, 0x7F, 0, 0, 0x80, 0x7F]))
        }
      },
    }))
    const results = []
    await scanSerialPort(port, {}, {
      rates: [9600, 115200, 57600],
      expected: 'UART_OK',
      justFloat: true,
      durationMs: 5,
      onResult: row => results.push(row),
      signal: new AbortController().signal,
    })
    expect(results.map(row => row.kind)).toEqual(['raw', 'justFloat'])
    expect(results[1].justFloatFrames).toBe(4)
    expect(port.closes).toBe(2)
  })

  it('keeps known text recognizable while also checking for JustFloat', () => {
    const sample = createSerialSample('UART_OK', true)
    expect(interpretSample(sample.finish()).kind).toBe('silent')
    sample.append(Uint8Array.of(0xFF, 0, 0, 0x80, 0x7F))
    expect(interpretSample(sample.finish()).kind).toBe('raw')
    sample.append(encode('UART_'))
    sample.append(encode('OK'))
    expect(interpretSample(sample.finish()).kind).toBe('match')
  })

  it('decodes the latest aligned little-endian channels beyond the preview', () => {
    const sample = createSerialSample('', true)
    sample.append(new Uint8Array(17003))
    const data = new Uint8Array(44 * 6)
    const view = new DataView(data.buffer)
    for (let frame = 0; frame < 6; frame++) {
      view.setFloat32(frame * 44, -1.25, true)
      view.setFloat32(frame * 44 + 36, frame, true)
      data.set([0, 0, 128, 127], frame * 44 + 40)
    }
    sample.append(data.subarray(0, 217))
    sample.append(data.subarray(217))
    expect(interpretSample(sample.finish()).channels).toEqual([-1.25, 0, 0, 0, 0, 0, 0, 0, 0, 5])
  })

  it('cleans up each trial and stops scanning after a match', async () => {
    const port = fakePort(rate => new ReadableStream({
      start(stream) {
        stream.enqueue(encode(rate === 9600 ? 'UART_OK' : 'other'))
      },
    }))
    const found = await scan(port)
    expect(found.map(row => row.kind)).toEqual(['text', 'match'])
    expect(port.attempts).toEqual([115200, 9600])
    expect(port.closes).toBe(2)
  })

  it('reports a port access error without trying every baud rate', async () => {
    const port = fakePort(() => {
      throw new DOMException('busy', 'NetworkError')
    })
    expect(await scan(port)).toMatchObject([{ kind: 'openError', detail: 'busy' }])
    expect(port.attempts).toEqual([115200])
    expect(port.closes).toBe(0)
  })

  it('cancels a silent read and releases the port', async () => {
    const controller = new AbortController()
    const port = fakePort(() => new ReadableStream({ start: () => setTimeout(() => controller.abort(), 5) }))
    expect(await scan(port, controller, 1000)).toEqual([])
    expect(port.closes).toBe(1)
  })

  it('reports a device disconnect even if the earlier bytes matched', async () => {
    const port = fakePort(() => new ReadableStream({
      start(stream) {
        stream.enqueue(encode('UART_OK'))
        stream.close()
      },
    }))
    expect(await scan(port)).toMatchObject([{ kind: 'readError', received: 7 }])
    expect(port.closes).toBe(1)
  })

  it('does not continue scanning after a close failure', async () => {
    const port = fakePort(() => new ReadableStream())
    port.close = async () => {
      throw new Error('close failed')
    }
    expect(await scan(port)).toMatchObject([{ kind: 'closeError', detail: 'close failed' }])
    expect(port.attempts).toEqual([115200])
  })

  it('can reuse the same port after cancelling an in-progress scan', async () => {
    const controller = new AbortController()
    let trial = 0
    const port = fakePort(() => new ReadableStream({
      start(stream) {
        if (++trial === 1)
          setTimeout(() => controller.abort(), 5)
        else
          stream.enqueue(encode('UART_OK'))
      },
    }))
    expect(await scan(port, controller, 1000)).toEqual([])
    expect(port.closes).toBe(1)
    expect(await scan(port)).toMatchObject([{ baudRate: 115200, kind: 'match' }])
    expect(port.closes).toBe(2)
    expect(port.attempts).toEqual([115200, 115200])
  })

  it('can retry successfully once an exclusive port access error is cleared', async () => {
    let occupied = true
    const port = fakePort(() => {
      if (occupied)
        throw new DOMException('port is already in use', 'NetworkError')
      return new ReadableStream({ start: stream => stream.enqueue(encode('UART_OK')) })
    })
    expect(await scan(port)).toMatchObject([{ kind: 'openError', detail: 'port is already in use' }])
    expect(port.closes).toBe(0)
    occupied = false
    expect(await scan(port)).toMatchObject([{ kind: 'match' }])
    expect(port.closes).toBe(1)
    expect(port.attempts).toEqual([115200, 115200])
  })
})
