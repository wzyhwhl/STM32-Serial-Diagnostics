import { describe, expect, it } from 'vitest'
import { createDiagnosticRecording, parseDiagnosticRecording, replayDiagnosticRecording } from '../src/utils/diagnosticRecording.js'
import { createSerialSample, interpretSample, MAX_RECORDING_BYTES, scanSerialPort } from '../src/utils/serialDiagnostics.js'

function frames(count = 4) {
  const bytes = new Uint8Array(44 * count)
  const view = new DataView(bytes.buffer)
  for (let frame = 0; frame < count; frame++) {
    view.setFloat32(frame * 44, frame + 0.25, true)
    bytes.set([0, 0, 128, 127], frame * 44 + 40)
  }
  return bytes
}

function capture(options = {}) {
  const sample = createSerialSample('UART_OK', true, 0, { record: true, startedAt: 0, ...options })
  const bytes = frames()
  sample.append(bytes.subarray(0, 13), 10)
  sample.append(bytes.subarray(13), 1000)
  return { baudRate: 115200, ...interpretSample(sample.finish(2000)) }
}

function run(row = capture()) {
  return {
    startedAt: '2026-12-06T06:14:49.230Z',
    endedAt: '2026-12-06T06:14:51.230Z',
    status: 'completed',
    acquisition: '当前连接采样',
    mode: 'auto',
    expected: 'UART_OK',
    channelCount: 0,
    durationMs: 2000,
    format: { baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' },
    rates: [115200],
    deviceLabel: 'VID 1a86 / PID 7523',
    deviceKey: 'port-1',
    error: '',
    projectDetails: ['receiver.ioc'],
    projectComparison: [],
    results: [row],
  }
}

describe('bounded raw recording and offline diagnostics', () => {
  it('round-trips actual raw chunks and recomputes channels, frame count and timestamps', () => {
    const row = capture()
    const file = createDiagnosticRecording(run(row))
    const replay = replayDiagnosticRecording(parseDiagnosticRecording(JSON.stringify(file)))
    expect(file.trials[0]).toMatchObject({ received: 176, recordedBytes: 176, truncated: false })
    expect(file.trials[0].chunks.map(chunk => chunk.atMs)).toEqual([10, 1000])
    expect(replay).toMatchObject({ source: 'replay', acquisition: '离线回放', sourceAcquisition: '当前连接采样' })
    expect(replay.results[0]).toMatchObject({ kind: 'justFloat', channelCount: 10, justFloatFrames: 4, justFloatTotalFrames: 4, justFloatFps: 2, lastFrameAgeMs: 1000, channels: row.channels })
  })

  it('reanalyzes raw bytes with different channel options rather than trusting saved conclusions', () => {
    const file = createDiagnosticRecording(run())
    const replay = replayDiagnosticRecording(file, { mode: 'justFloat', channelCount: 7 })
    expect(file.trials[0].outcome).toBe('justFloat')
    expect(replay.results[0].kind).toBe('raw')
    expect(replay.results[0].sourceOutcome).toBe('justFloat')
  })

  it('continues full-stream detection after the recording cap and labels incomplete playback', () => {
    const row = capture({ recordingLimit: 44 * 3 })
    expect(row.kind).toBe('justFloat')
    expect(row.recording).toMatchObject({ recordedBytes: 132, received: 176, truncated: true })
    const replay = replayDiagnosticRecording(createDiagnosticRecording(run(row)))
    expect(replay.recordingTruncated).toBe(true)
    expect(replay.results[0]).toMatchObject({ kind: 'raw', received: 132, sourceReceived: 176 })
  })

  it('limits chunk storage and keeps recording disabled when not requested', () => {
    const row = capture({ chunkLimit: 1 })
    expect(row.recording.recordedBytes).toBe(13)
    expect(row.recording.truncated).toBe(true)
    const sample = createSerialSample('', false)
    sample.append(new TextEncoder().encode('hello'))
    expect(sample.finish()).not.toHaveProperty('recording')
  })

  it('shares the one-MiB raw recording budget across scanning rounds', async () => {
    const bytes = new Uint8Array(MAX_RECORDING_BYTES + 1)
    const port = {
      async open() {
        this.readable = new ReadableStream({
          start(stream) {
            stream.enqueue(bytes)
          },
        })
      },
      async close() {},
    }
    const rows = []
    await scanSerialPort(port, {}, { rates: [9600, 115200], expected: '', justFloat: false, record: true, durationMs: 5, signal: new AbortController().signal, onResult: row => rows.push(row) })
    expect(rows.map(row => row.recording.recordedBytes)).toEqual([MAX_RECORDING_BYTES, 0])
    expect(rows.every(row => row.recording.truncated)).toBe(true)
  })

  it.each([
    (file) => { file.schemaVersion = 2 },
    (file) => { file.trials[0].chunks[0].data = '<script>bad</script>' },
    (file) => { file.trials[0].chunks[1].atMs = 5 },
    (file) => { file.trials[0].chunks[0].atMs = 5000 },
    (file) => { file.trials[0].recordedBytes = 1 },
    (file) => { file.trials[0].received = 200 },
    (file) => { file.run.format.baudRate = -1 },
    (file) => { file.run.startedAt = '2026-12-06 14:14:49' },
    (file) => { file.run.expected = 'x'.repeat(97) },
    (file) => { file.trials = Array.from({ length: 33 }, () => file.trials[0]) },
  ])('rejects unsupported or inconsistent recording files %#', (mutate) => {
    const file = createDiagnosticRecording(run())
    mutate(file)
    expect(() => parseDiagnosticRecording(JSON.stringify(file))).toThrow()
  })

  it('rejects a TXT report and oversize input without interpreting it as a recording', () => {
    expect(() => parseDiagnosticRecording('STM32 串口自动检测报告')).toThrow('JSON')
    expect(() => parseDiagnosticRecording(' '.repeat(4 * 1024 * 1024 + 1))).toThrow('4 MiB')
  })

  it('preserves exact float bytes for NaN/Inf without JSON converting channels into null', () => {
    const bytes = frames()
    const view = new DataView(bytes.buffer)
    for (let i = 0; i < 4; i++) {
      view.setFloat32(i * 44 + 4, Number.NaN, true)
      view.setFloat32(i * 44 + 8, -Infinity, true)
    }
    const sample = createSerialSample('', true, 10, { record: true, startedAt: 0 })
    sample.append(bytes, 1000)
    const replay = replayDiagnosticRecording(createDiagnosticRecording(run({ baudRate: 115200, ...interpretSample(sample.finish(2000)) })))
    expect(Number.isNaN(replay.results[0].channels[1])).toBe(true)
    expect(replay.results[0].channels[2]).toBe(-Infinity)
  })
})
