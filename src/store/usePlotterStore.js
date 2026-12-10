import { createGlobalState, useLocalStorage } from '@vueuse/core'
import { computed, ref, shallowRef, watch } from 'vue'
import { parseDiagnosticRecording, replayDiagnosticRecording } from '@/utils/diagnosticRecording'
import { parsePlotterLine } from '@/utils/plotterParser'
import { createJustFloatDetector } from '@/utils/serialDiagnostics'

export const PLOTTER_MAX_POINT_OPTIONS = [1000, 5000, 10000]
export const DEFAULT_PLOTTER_MAX_POINTS = 5000
export const PLOTTER_PARTIAL_LINE_IDLE_MS = 120
export const PLOTTER_TIME_MODES = ['relative', 'absolute']
export const DEFAULT_PLOTTER_TIME_MODE = 'absolute'

function normalizeMaxPoints(value) {
  return PLOTTER_MAX_POINT_OPTIONS.includes(Number(value)) ? Number(value) : DEFAULT_PLOTTER_MAX_POINTS
}
function normalizeTimeMode(value) {
  return PLOTTER_TIME_MODES.includes(value) ? value : DEFAULT_PLOTTER_TIME_MODE
}
function normalizeChannels(value) {
  const count = Number(value)
  return Number.isInteger(count) && count >= 0 && count <= 32 ? count : 0
}
function toUint8Array(data) {
  if (data instanceof Uint8Array)
    return data
  if (data instanceof ArrayBuffer)
    return new Uint8Array(data)
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return new Uint8Array(data || [])
}

export const usePlotterStore = createGlobalState(() => {
  const paused = ref(false)
  const autoScroll = ref(true)
  const maxPoints = useLocalStorage('plotter:maxPoints', DEFAULT_PLOTTER_MAX_POINTS, { listenToStorageChanges: false })
  const protocol = useLocalStorage('plotter:protocol', 'text', { listenToStorageChanges: false })
  const channelCount = useLocalStorage('plotter:channelCount', 0, { listenToStorageChanges: false })
  protocol.value = protocol.value === 'justFloat' ? 'justFloat' : 'text'
  channelCount.value = normalizeChannels(channelCount.value)
  const source = ref('live')
  const sourceLabel = ref('实时串口')
  const recording = shallowRef(null)
  const selectedTrial = ref(0)
  const detectedChannels = ref(0)
  const decodedFrames = ref(0)
  const invalidValues = ref(0)
  const plotNotice = ref('')
  const revision = ref(0)
  const timeMode = ref(DEFAULT_PLOTTER_TIME_MODE)
  const sampleTimes = ref([])
  const pointMeta = ref([])
  const series = ref([])
  const lineBuffer = ref('')
  let lastSampleTime = -Infinity
  let pendingLineTime = 0
  let decoder = new TextDecoder()
  let partialLineTimer = null
  let detector
  let streamOffset = 0
  let batching = 0
  let staging = null
  let stagedCount = 0
  let stageLimit = 0

  const replayTrials = computed(() => recording.value?.trials.map((trial, index) => ({ index, baudRate: trial.baudRate, received: trial.received })) ?? [])
  const xValues = computed(() => {
    if (source.value === 'replay' || timeMode.value === 'absolute')
      return sampleTimes.value.map(timestamp => timestamp / 1000)
    const origin = sampleTimes.value[0] || 0
    return sampleTimes.value.map(timestamp => (timestamp - origin) / 1000)
  })
  const pointCount = computed(() => sampleTimes.value.length)
  const chartData = computed(() => [xValues.value, ...series.value.map(item => item.values)])

  function trimToMaxPoints() {
    const extra = sampleTimes.value.length - normalizeMaxPoints(maxPoints.value)
    if (extra <= 0)
      return
    sampleTimes.value.splice(0, extra)
    pointMeta.value.splice(0, extra)
    series.value.forEach(item => item.values.splice(0, extra))
    revision.value++
  }
  function ensureSeries(name) {
    let item = series.value.find(item => item.name === name)
    if (item)
      return item
    if (series.value.length >= 32) {
      plotNotice.value = '最多显示 32 条曲线，额外通道已忽略。'
      return null
    }
    item = { name, values: Array.from({ length: sampleTimes.value.length }, () => null), visible: true }
    series.value.push(item)
    return item
  }
  function normalizeTimestamp(time) {
    return Number.isFinite(Number(time)) ? Number(time) : Date.now()
  }
  function nextSampleTime(time, step = 1) {
    const timestamp = normalizeTimestamp(time)
    lastSampleTime = timestamp <= lastSampleTime ? lastSampleTime + step : timestamp
    return lastSampleTime
  }
  function appendSamples(samples, time, rawData = '', binary = false) {
    if (!samples.length)
      return
    if (staging) {
      staging[stagedCount % stageLimit] = { samples, time, rawData, binary }
      stagedCount++
      return
    }
    const receivedAt = normalizeTimestamp(time)
    sampleTimes.value.push(nextSampleTime(receivedAt, binary || source.value === 'replay' ? 0.001 : 1))
    pointMeta.value.push({ receivedAt, rawData: String(rawData || '').trim().slice(0, 512), ...(source.value === 'replay' ? { relativeMs: receivedAt } : {}) })
    series.value.forEach(item => item.values.push(null))
    const index = sampleTimes.value.length - 1
    samples.forEach((sample, channel) => {
      const item = ensureSeries(sample.name || `CH${channel + 1}`)
      if (item)
        item.values[index] = Number.isFinite(sample.value) ? sample.value : null
    })
    if (!batching)
      trimToMaxPoints()
    revision.value++
  }
  function appendLine(line, time = Date.now()) {
    appendSamples(parsePlotterLine(line), time, line)
  }
  function clearPartialLineTimer() {
    if (partialLineTimer)
      clearTimeout(partialLineTimer)
    partialLineTimer = null
  }
  function flushPendingLine() {
    clearPartialLineTimer()
    const line = lineBuffer.value
    lineBuffer.value = ''
    appendLine(line, source.value === 'replay' ? pendingLineTime : pendingLineTime || Date.now())
  }
  function resetLiveStream() {
    clearPartialLineTimer()
    lineBuffer.value = ''
    pendingLineTime = 0
    decoder = new TextDecoder()
    streamOffset = 0
    detector = createJustFloatDetector(channelCount.value, (frame) => {
      detectedChannels.value = frame.channels.length
      decodedFrames.value++
      invalidValues.value += frame.channels.filter(value => !Number.isFinite(value)).length
      appendSamples(frame.channels.map((value, i) => ({ name: `CH${i}`, value })), frame.time, `JustFloat ${frame.channels.join(', ')}`, true)
    })
  }
  function appendData(dataBuffer, time, options = {}) {
    if (protocol.value === 'justFloat') {
      const bytes = toUint8Array(dataBuffer)
      detector.append(bytes, streamOffset, normalizeTimestamp(time))
      streamOffset += bytes.byteLength
      return
    }
    clearPartialLineTimer()
    const timestamp = normalizeTimestamp(time)
    const text = decoder.decode(toUint8Array(dataBuffer), { stream: true })
    if (!text)
      return
    const lines = `${lineBuffer.value}${text}`.split(/\r\n|\n|\r/)
    lineBuffer.value = lines.pop() || ''
    pendingLineTime = timestamp
    lines.forEach(line => appendLine(line, timestamp))
    if (options.flush)
      flushPendingLine()
    else if (lineBuffer.value.trim())
      partialLineTimer = setTimeout(flushPendingLine, PLOTTER_PARTIAL_LINE_IDLE_MS)
  }
  function appendChunk(dataBuffer, time = Date.now(), options = {}) {
    if (paused.value || source.value !== 'live')
      return
    batching++
    try {
      appendData(dataBuffer, time, options)
    }
    finally {
      batching--
      trimToMaxPoints()
    }
  }
  function clear() {
    sampleTimes.value = []
    pointMeta.value = []
    series.value = []
    lastSampleTime = -Infinity
    resetLiveStream()
    detectedChannels.value = 0
    decodedFrames.value = 0
    invalidValues.value = 0
    plotNotice.value = ''
    revision.value++
  }
  function configure(protocolValue, channels) {
    protocol.value = protocolValue === 'justFloat' ? 'justFloat' : 'text'
    channelCount.value = normalizeChannels(channels)
  }
  function startLive(options = {}) {
    source.value = 'live'
    sourceLabel.value = '实时串口'
    recording.value = null
    selectedTrial.value = 0
    configure(options.protocol ?? protocol.value, options.channelCount ?? channelCount.value)
    paused.value = false
    clear()
  }
  function loadRecording(value, options = {}) {
    const file = parseDiagnosticRecording(JSON.stringify(value))
    const analyzed = replayDiagnosticRecording(file)
    const preferred = analyzed.results.findIndex(row => row.kind === 'justFloat' || row.kind === 'match')
    const index = options.trialIndex ?? (preferred >= 0 ? preferred : 0)
    if (!Number.isInteger(index) || !file.trials[index])
      throw new Error('录制中没有所选采样轮次')
    const trial = file.trials[index]
    const binary = file.run.mode === 'justFloat' || trial.outcome === 'justFloat' || analyzed.results[index].kind === 'justFloat'
    configure(options.protocol ?? (binary ? 'justFloat' : 'text'), options.channelCount ?? file.run.channelCount)
    source.value = 'replay'
    sourceLabel.value = `离线录制 · ${trial.baudRate} bps${trial.truncated ? ' · 录制不完整' : ''}`
    recording.value = file
    selectedTrial.value = index
    paused.value = false
    timeMode.value = 'relative'
    clear()
    stageLimit = normalizeMaxPoints(maxPoints.value)
    staging = []
    stagedCount = 0
    try {
      let previousTime = 0
      for (const chunk of trial.chunks) {
        if (protocol.value === 'text' && chunk.atMs - previousTime >= PLOTTER_PARTIAL_LINE_IDLE_MS)
          flushPendingLine()
        appendData(Uint8Array.from(atob(chunk.data), char => char.charCodeAt(0)), chunk.atMs)
        previousTime = chunk.atMs
      }
      if (protocol.value === 'text')
        flushPendingLine()
      const pending = staging
      staging = null
      batching++
      try {
        for (let i = Math.max(0, stagedCount - stageLimit); i < stagedCount; i++) {
          const sample = pending[i % stageLimit]
          appendSamples(sample.samples, sample.time, sample.rawData, sample.binary)
        }
      }
      finally {
        batching--
      }
      trimToMaxPoints()
      if (trial.truncated)
        plotNotice.value = '录制不完整；图中仅包含保存的字节。'
    }
    finally {
      staging = null
      clearPartialLineTimer()
    }
    return pointCount.value
  }
  function setProtocol(value, channels = channelCount.value) {
    if (source.value === 'replay' && recording.value)
      return loadRecording(recording.value, { protocol: value, channelCount: channels, trialIndex: selectedTrial.value })
    configure(value, channels)
    clear()
  }
  function selectReplayTrial(index) {
    return loadRecording(recording.value, { trialIndex: Number(index) })
  }
  function setSeriesVisible(name, visible) {
    const item = series.value.find(item => item.name === name)
    if (item)
      item.visible = visible
  }
  function toggleSeries(name) {
    const item = series.value.find(item => item.name === name)
    if (item)
      item.visible = !item.visible
  }

  resetLiveStream()
  watch(paused, resetLiveStream, { flush: 'sync' })
  watch(maxPoints, (value) => {
    const normalized = normalizeMaxPoints(value)
    if (normalized !== value)
      maxPoints.value = normalized
    trimToMaxPoints()
  }, { immediate: true })
  watch(timeMode, (value) => {
    const normalized = source.value === 'replay' ? 'relative' : normalizeTimeMode(value)
    if (normalized !== value)
      timeMode.value = normalized
  }, { immediate: true, flush: 'sync' })

  return {
    protocol,
    channelCount,
    source,
    sourceLabel,
    recording,
    selectedTrial,
    replayTrials,
    detectedChannels,
    decodedFrames,
    invalidValues,
    plotNotice,
    revision,
    paused,
    autoScroll,
    maxPoints,
    timeMode,
    series,
    pointMeta,
    pointCount,
    chartData,
    appendChunk,
    clear,
    startLive,
    loadRecording,
    setProtocol,
    selectReplayTrial,
    resetLiveStream,
    setSeriesVisible,
    toggleSeries,
  }
})
