import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { createJustFloatDetector } from '../src/utils/serialDiagnostics.js'

function frames(channels, count, value = (frame, channel) => frame + channel / 4) {
  const bytes = new Uint8Array((channels * 4 + 4) * count)
  const view = new DataView(bytes.buffer)
  for (let frame = 0; frame < count; frame++) {
    for (let channel = 0; channel < channels; channel++)
      view.setFloat32(frame * (channels * 4 + 4) + channel * 4, value(frame, channel), true)
    bytes.set([0, 0, 128, 127], frame * (channels * 4 + 4) + channels * 4)
  }
  return bytes
}
const fixturePaths = [
  ['public/samples/receiver-v8.serialdiag.json', 119],
  ['docs/hardware-2026-12-06/串口诊断录制-2026-12-06T07-17-34-622Z.serialdiag.json', 80],
  ['docs/hardware-2026-12-06/串口诊断录制-2026-12-06T07-40-02-409Z.serialdiag (1).json', 80],
]
const recording = () => JSON.parse(readFileSync(fixturePaths[0][0], 'utf8'))

describe('justFloat streaming frames', () => {
  it.each([1, 7, 10, 32])('emits all initial and later frames once for %i channels across arbitrary chunks', (channels) => {
    const output = []
    const detector = createJustFloatDetector(0, frame => output.push(frame))
    const bytes = frames(channels, 9)
    for (let offset = 0; offset < bytes.length; offset += 13)
      detector.append(bytes.subarray(offset, offset + 13), offset, offset)
    expect(output).toHaveLength(9)
    expect(output.map(frame => frame.channels)).toEqual(Array.from({ length: 9 }, (_, frame) => Array.from({ length: channels }, (_, channel) => frame + channel / 4)))
    expect(new Set(output.map(frame => frame.tailPosition)).size).toBe(9)
    expect(detector.finish(bytes.length, 1000).justFloatTotalFrames).toBe(output.length)
  })

  it('reconfirms after a byte gap without emitting corrupted or duplicate frames', () => {
    const output = []
    const detector = createJustFloatDetector(7, frame => output.push(frame))
    const first = frames(7, 5)
    const second = frames(7, 5, frame => 20 + frame)
    detector.append(first, 0, 10)
    detector.append(new Uint8Array([1, 2, 3]), first.length, 20)
    detector.append(second, first.length + 3, 30)
    expect(output).toHaveLength(10)
    expect(output.map(frame => frame.channels[0])).toEqual([0, 1, 2, 3, 4, 20, 21, 22, 23, 24])
  })

  it('retains raw nonfinite channel values for callers to represent explicitly', () => {
    const output = []
    const detector = createJustFloatDetector(2, frame => output.push(frame))
    detector.append(frames(2, 4, (_, channel) => channel ? Infinity : Number.NaN), 0, 0)
    expect(output).toHaveLength(4)
    expect(Number.isNaN(output[0].channels[0])).toBe(true)
    expect(output[0].channels[1]).toBe(Infinity)
  })
})

describe('v9 curve sources', () => {
  beforeEach(() => {
    vi.resetModules()
    localStorage.clear()
  })
  afterEach(() => vi.useRealTimers())
  async function store() {
    const { usePlotterStore } = await import('../src/store/usePlotterStore.js')
    return usePlotterStore()
  }

  it.each(fixturePaths)('replays existing hardware recording %s into exactly %i points (offline evidence)', async (path, count) => {
    const plotter = await store()
    expect(plotter.loadRecording(JSON.parse(readFileSync(path, 'utf8')))).toBe(count)
    expect(plotter.decodedFrames.value).toBe(count)
    expect(plotter.source.value).toBe('replay')
    expect(plotter.series.value.map(item => item.name)).toEqual(Array.from({ length: 10 }, (_, i) => `CH${i}`))
    expect(plotter.series.value.every(item => item.values.length === count && item.values.every(value => value === 0))).toBe(true)
    expect(plotter.chartData.value[0].every((value, i, times) => i === 0 || value > times[i - 1])).toBe(true)
    expect(plotter.pointMeta.value.every(meta => Number.isFinite(meta.relativeMs))).toBe(true)
    expect(plotter.chartData.value[0].at(-1)).toBeLessThan(10)
    plotter.clear()
  })

  it('keeps live bytes out of replay, reanalyzes protocol changes and switches back to live', async () => {
    const plotter = await store()
    plotter.loadRecording(recording())
    plotter.appendChunk(frames(10, 4), 100)
    expect(plotter.pointCount.value).toBe(119)
    plotter.setProtocol('justFloat', 7)
    expect(plotter.pointCount.value).toBe(0)
    plotter.setProtocol('justFloat', 10)
    expect(plotter.pointCount.value).toBe(119)
    plotter.startLive({ protocol: 'justFloat', channelCount: 10 })
    expect(plotter.source.value).toBe('live')
    expect(plotter.pointCount.value).toBe(0)
    plotter.appendChunk(frames(10, 4), 100)
    expect(plotter.pointCount.value).toBe(4)
  })

  it('bounds a long offline replay while retaining the final values and total decoded frame count', async () => {
    const plotter = await store()
    const file = recording()
    const bytes = frames(1, 1100)
    file.run.channelCount = 1
    Object.assign(file.trials[0], { received: bytes.length, recordedBytes: bytes.length, chunks: [{ atMs: 1000, data: btoa(String.fromCharCode(...bytes)) }] })
    plotter.maxPoints.value = 1000
    plotter.loadRecording(file)
    expect(plotter.decodedFrames.value).toBe(1100)
    expect(plotter.pointCount.value).toBe(1000)
    expect(plotter.series.value[0].values[0]).toBe(100)
    expect(plotter.series.value[0].values.at(-1)).toBe(1099)
  })

  it('selects separate rounds and marks truncated recordings', async () => {
    const plotter = await store()
    const file = recording()
    file.trials.push(structuredClone(file.trials[0]))
    file.trials[1].baudRate = 57600
    file.trials[1].truncated = true
    file.trials[1].received += 1
    plotter.loadRecording(file)
    plotter.selectReplayTrial(1)
    expect(plotter.selectedTrial.value).toBe(1)
    expect(plotter.sourceLabel.value).toContain('57600')
    expect(plotter.plotNotice.value).toContain('不完整')
    expect(plotter.pointCount.value).toBe(119)
    plotter.timeMode.value = 'absolute'
    await nextTick()
    expect(plotter.timeMode.value).toBe('relative')
  })

  it('does not join a pre-pause partial frame with post-resume bytes', async () => {
    const plotter = await store()
    plotter.startLive({ protocol: 'justFloat', channelCount: 7 })
    const bytes = frames(7, 4)
    plotter.appendChunk(bytes.subarray(0, 16), 100)
    plotter.paused.value = true
    plotter.appendChunk(bytes, 200)
    plotter.paused.value = false
    plotter.appendChunk(bytes.subarray(16), 300)
    expect(plotter.pointCount.value).toBe(0)
    plotter.appendChunk(bytes, 400)
    expect(plotter.pointCount.value).toBe(7)
  })

  it('plots NaN and Inf as gaps and keeps updating at the point limit', async () => {
    const plotter = await store()
    plotter.startLive({ protocol: 'justFloat', channelCount: 2 })
    plotter.appendChunk(frames(2, 4, (_, channel) => channel ? Infinity : Number.NaN), 100)
    expect(plotter.invalidValues.value).toBe(8)
    expect(plotter.series.value.every(item => item.values.every(value => value === null))).toBe(true)
    plotter.startLive({ protocol: 'justFloat', channelCount: 1 })
    plotter.maxPoints.value = 1000
    await nextTick()
    plotter.appendChunk(frames(1, 1100), 200)
    expect(plotter.pointCount.value).toBe(1000)
    expect(plotter.series.value[0].values[0]).toBe(100)
    const revision = plotter.revision.value
    plotter.appendChunk(frames(1, 1, () => 9999), 201)
    expect(plotter.pointCount.value).toBe(1000)
    expect(plotter.revision.value).toBeGreaterThan(revision)
    expect(plotter.series.value[0].values.at(-1)).toBe(9999)
  })

  it('resets partial parsing on connection transitions and removes the watcher on cleanup', async () => {
    const { connectPlotterData } = await import('../src/composables/usePlotterDataBridge/index.js')
    const serial = { connected: ref(true), onPlotterData: vi.fn(() => vi.fn()) }
    const plotter = { appendChunk: vi.fn(), resetLiveStream: vi.fn() }
    const cleanup = connectPlotterData(serial, plotter)
    serial.connected.value = false
    serial.connected.value = true
    expect(plotter.resetLiveStream).toHaveBeenCalledTimes(2)
    cleanup()
    serial.connected.value = false
    expect(plotter.resetLiveStream).toHaveBeenCalledTimes(2)
  })
})
