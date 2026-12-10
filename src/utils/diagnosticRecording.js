import { createSerialSample, interpretSample, MAX_RECORDING_BYTES, MAX_RECORDING_CHUNKS } from './serialDiagnostics.js'

export const MAX_RECORDING_FILE_BYTES = 4 * 1024 * 1024
const KINDS = new Set(['match', 'justFloat', 'text', 'raw', 'silent', 'openError', 'readError', 'closeError'])

function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('录制文件对象格式不正确')
  return value
}

function string(value, limit = 1024) {
  if (typeof value !== 'string' || value.length > limit)
    throw new Error('录制文件文字字段不正确或过长')
  return value
}

function number(value, min, max, integer = false) {
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value)))
    throw new Error('录制文件数值超出允许范围')
  return value
}

function choice(value, choices) {
  if (!choices.includes(value))
    throw new Error('录制文件选项不受支持')
  return value
}

function list(value, limit) {
  if (!Array.isArray(value) || value.length > limit)
    throw new Error('录制文件列表不正确或过长')
  return value
}

function date(value) {
  const text = string(value, 50)
  if (!Number.isFinite(Date.parse(text)) || !/(?:Z|[+-]\d{2}:\d{2})$/.test(text))
    throw new Error('录制文件时间必须包含时区')
  return text
}

function metadata(value) {
  const run = object(value)
  const format = object(run.format)
  return {
    startedAt: date(run.startedAt),
    endedAt: date(run.endedAt),
    status: choice(run.status, ['completed', 'stopped', 'failed', 'cancelled']),
    acquisition: string(run.acquisition, 128),
    mode: choice(run.mode, ['auto', 'text', 'justFloat']),
    expected: string(run.expected, 96),
    channelCount: number(run.channelCount, 0, 32, true),
    durationMs: number(run.durationMs, 0, 60000),
    format: {
      baudRate: number(format.baudRate, 1, 4000000, true),
      dataBits: number(format.dataBits, 5, 9, true),
      stopBits: choice(format.stopBits, [0.5, 1, 1.5, 2]),
      parity: choice(format.parity, ['none', 'even', 'odd', 'mark', 'space']),
      flowControl: choice(format.flowControl, ['none', 'hardware']),
    },
    rates: list(run.rates, 32).map(rate => number(rate, 1, 4000000, true)),
    deviceLabel: string(run.deviceLabel, 256),
    deviceKey: string(run.deviceKey, 128),
    error: string(run.error || '', 2048),
    projectDetails: list(run.projectDetails, 16).map(line => string(line, 2048)),
    projectComparison: list(run.projectComparison || [], 5).map((value) => {
      const row = object(value)
      const scalar = value => value === null || typeof value === 'string' ? value === null ? null : string(value, 128) : number(value, 0, 4000000)
      return { key: string(row.key, 32), label: string(row.label, 32), expected: scalar(row.expected), current: scalar(row.current), status: string(row.status, 64), evidence: string(row.evidence, 4096), note: string(row.note || '', 512) }
    }),
  }
}

function encodeBytes(bytes) {
  let text = ''
  for (let offset = 0; offset < bytes.length; offset += 32768)
    text += String.fromCharCode(...bytes.subarray(offset, offset + 32768))
  return btoa(text)
}

export function createDiagnosticRecording(run) {
  if (!run.results.some(row => row.recording))
    throw new Error('本次没有录制数据，请启用录制后重新检测')
  const value = {
    type: 'serial-diagnostics-recording',
    schemaVersion: 1,
    appVersion: 'v9.0.0',
    run: metadata(run),
    trials: run.results.map((row) => {
      const capture = row.recording
      return {
        baudRate: row.baudRate,
        durationMs: capture?.durationMs ?? 0,
        received: row.received ?? 0,
        recordedBytes: capture?.recordedBytes ?? 0,
        truncated: capture?.truncated ?? Boolean(row.received),
        outcome: row.kind,
        detail: row.detail || '',
        chunks: capture?.chunks.map(chunk => ({ atMs: chunk.atMs, data: encodeBytes(chunk.data) })) ?? [],
      }
    }),
  }
  // Export uses the same validation and bounds as import.
  return parseDiagnosticRecording(JSON.stringify(value))
}

export function parseDiagnosticRecording(text) {
  if (typeof text !== 'string' || text.length > MAX_RECORDING_FILE_BYTES || new TextEncoder().encode(text).length > MAX_RECORDING_FILE_BYTES)
    throw new Error('录制文件不能超过 4 MiB')
  let value
  try {
    value = object(JSON.parse(text.replace(/^\uFEFF/, '')))
  }
  catch {
    throw new Error('无法读取录制 JSON 文件')
  }
  if (value.type !== 'serial-diagnostics-recording' || value.schemaVersion !== 1)
    throw new Error('不支持的录制文件类型或版本；TXT 报告不包含可回放的原始数据')
  let totalBytes = 0
  let totalChunks = 0
  const trials = list(value.trials, 32).map((value) => {
    const trial = object(value)
    const durationMs = number(trial.durationMs, 0, 60000)
    let previousTime = 0
    let saved = 0
    const chunks = list(trial.chunks, MAX_RECORDING_CHUNKS).map((value) => {
      if (++totalChunks > MAX_RECORDING_CHUNKS)
        throw new Error('录制分块超过 8192 个')
      const chunk = object(value)
      const atMs = number(chunk.atMs, previousTime, durationMs)
      previousTime = atMs
      const data = string(chunk.data, Math.ceil(MAX_RECORDING_BYTES / 3) * 4)
      if (!data.length || !/^(?:[A-Z\d+/]{4})*(?:[A-Z\d+/]{2}==|[A-Z\d+/]{3}=)?$/i.test(data))
        throw new Error('录制字节不是有效 Base64')
      const bytes = atob(data)
      saved += bytes.length
      totalBytes += bytes.length
      if (totalBytes > MAX_RECORDING_BYTES)
        throw new Error('原始录制数据超过 1 MiB')
      return { atMs, data }
    })
    if (!KINDS.has(trial.outcome) || typeof trial.truncated !== 'boolean')
      throw new Error('录制结果或完整性标记无效')
    const received = number(trial.received, 0, 1000000000, true)
    if (trial.recordedBytes !== saved || received < saved || (received > saved && !trial.truncated))
      throw new Error('录制字节计数与完整性标记不一致')
    return { baudRate: number(trial.baudRate, 1, 4000000, true), durationMs, received, recordedBytes: saved, truncated: trial.truncated, outcome: trial.outcome, detail: string(trial.detail || '', 2048), chunks }
  })
  return { type: value.type, schemaVersion: 1, appVersion: string(value.appVersion, 32), run: metadata(value.run), trials }
}

export function replayDiagnosticRecording(value, options = {}) {
  const file = parseDiagnosticRecording(JSON.stringify(value))
  const mode = choice(options.mode ?? file.run.mode, ['auto', 'text', 'justFloat'])
  const expected = mode === 'justFloat' ? '' : string(options.expected ?? file.run.expected, 96)
  const channelCount = number(options.channelCount ?? file.run.channelCount, 0, 32, true)
  const results = file.trials.map((trial) => {
    const sample = createSerialSample(expected, mode !== 'text', channelCount, { startedAt: 0 })
    for (const chunk of trial.chunks)
      sample.append(Uint8Array.from(atob(chunk.data), char => char.charCodeAt(0)), chunk.atMs)
    return {
      baudRate: trial.baudRate,
      ...interpretSample(sample.finish(trial.durationMs)),
      recordingTruncated: trial.truncated,
      sourceReceived: trial.received,
      sourceOutcome: trial.outcome,
      sourceDetail: trial.detail,
    }
  })
  return {
    ...file.run,
    source: 'replay',
    sourceStatus: file.run.status,
    sourceError: file.run.error,
    sourceAcquisition: file.run.acquisition,
    acquisition: '离线回放',
    status: 'completed',
    error: '',
    replayedAt: new Date().toISOString(),
    mode,
    expected,
    channelCount,
    deviceKey: `replay:${file.run.deviceKey}`,
    recordingTruncated: file.trials.some(trial => trial.truncated),
    results,
  }
}
