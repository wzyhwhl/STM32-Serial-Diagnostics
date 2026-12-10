export const BAUD_RATES = [115200, 9600, 57600, 38400, 19200, 230400]

const SAMPLE_LIMIT = 16384
const encoder = new TextEncoder()

export const JUSTFLOAT_MAX_CHANNELS = 32
export const MAX_RECORDING_BYTES = 1024 * 1024
export const MAX_RECORDING_CHUNKS = 8192
const JUSTFLOAT_MIN_FRAMES = 4

export function createJustFloatDetector(channelCount = 0, onFrame) {
  if (!Number.isInteger(channelCount) || channelCount < 0 || channelCount > JUSTFLOAT_MAX_CHANNELS)
    throw new Error('JustFloat 通道数应为自动或 1–32')
  const sizes = channelCount ? [channelCount * 4 + 4] : Array.from({ length: JUSTFLOAT_MAX_CHANNELS }, (_, i) => (i + 2) * 4)
  const candidates = sizes.map(frameBytes => ({ frameBytes, phases: Array.from({ length: frameBytes }), total: 0, longest: 0, countedUntil: -Infinity, unchangedFrames: 0 }))
  // Retain four full frames so a newly confirmed stream can emit its first
  // three frames as well as the confirming fourth frame.
  const ring = new Uint8Array((JUSTFLOAT_MAX_CHANNELS * 4 + 4) * JUSTFLOAT_MIN_FRAMES)
  const times = new Float64Array(ring.length)
  const payload = new DataView(new ArrayBuffer(JUSTFLOAT_MAX_CHANNELS * 4))
  let window = 0
  let best
  let emittedUntil = -1

  function decodeFrame(tailPosition, frameBytes) {
    for (let i = 0; i < frameBytes - 4; i++)
      payload.setUint8(i, ring[(tailPosition + 1 - frameBytes + i) % ring.length])
    return Array.from({ length: (frameBytes - 4) / 4 }, (_, i) => payload.getFloat32(i * 4, true))
  }

  return {
    append(chunk, offset, now) {
      for (const [index, byte] of chunk.entries()) {
        window = (window << 8) | byte
        const position = offset + index
        ring[position % ring.length] = byte
        times[position % ring.length] = now
        if (position < 3 || window !== 0x0000807F)
          continue
        for (const candidate of candidates) {
          const { frameBytes, phases } = candidate
          const phase = position % frameBytes
          const state = phases[phase] ||= { lastTail: -Infinity, run: 0 }
          const contiguous = position - state.lastTail === frameBytes
          // A capture starting inside a frame must not count that partial frame.
          state.run = contiguous ? state.run + 1 : position + 1 >= frameBytes ? 1 : 0
          state.lastTail = position
          if (state.run < JUSTFLOAT_MIN_FRAMES || position - candidate.countedUntil < frameBytes)
            continue
          // Merge re-confirmed runs across phase shifts without counting overlapping
          // payload markers as additional frames of the same size.
          candidate.lastBatch = Math.min(state.run, Math.floor((position - candidate.countedUntil) / frameBytes))
          candidate.total += candidate.lastBatch
          candidate.longest = Math.max(candidate.longest, state.run)
          const channels = decodeFrame(position, frameBytes)
          candidate.unchangedFrames = position - candidate.countedUntil === frameBytes && candidate.channels?.every((value, i) => Object.is(value, channels[i]))
            ? candidate.unchangedFrames + 1
            : 1
          candidate.countedUntil = position
          candidate.channels = channels
          candidate.lastFrameAt = now
          // The fundamental frame spacing produces a longer run than its multiples.
          if (!best || candidate.longest > best.longest || (candidate.longest === best.longest && frameBytes < best.frameBytes))
            best = candidate
        }
        if (onFrame && best?.countedUntil === position) {
          for (let back = Math.min(best.lastBatch, JUSTFLOAT_MIN_FRAMES) - 1; back >= 0; back--) {
            const tail = position - back * best.frameBytes
            if (tail <= emittedUntil)
              continue
            onFrame({ channels: decodeFrame(tail, best.frameBytes), time: times[tail % ring.length], frameBytes: best.frameBytes, tailPosition: tail })
            emittedUntil = tail
          }
        }
      }
    },
    finish(now, durationMs) {
      if (!best)
        return { justFloatFrames: 0 }
      return {
        justFloatFrames: best.longest,
        justFloatTotalFrames: best.total,
        channelCount: best.channels.length,
        frameBytes: best.frameBytes,
        channels: best.channels,
        justFloatFps: durationMs > 0 ? best.total * 1000 / durationMs : 0,
        lastFrameAgeMs: Math.max(0, now - best.lastFrameAt),
        unchangedFrames: best.unchangedFrames,
        nonFiniteChannels: best.channels.flatMap((value, i) => Number.isFinite(value) ? [] : [i]),
      }
    },
  }
}

export function createSerialSample(expected = '', justFloat = false, channelCount = 0, options = {}) {
  const bytes = new Uint8Array(SAMPLE_LIMIT)
  const target = encoder.encode(expected)
  const tail = new Uint8Array(target.length)
  const detector = justFloat ? createJustFloatDetector(channelCount) : null
  const startedAt = options.startedAt ?? performance.now()
  const recordingLimit = Math.max(0, Math.min(MAX_RECORDING_BYTES, options.recordingLimit ?? MAX_RECORDING_BYTES))
  const chunkLimit = Math.max(0, Math.min(MAX_RECORDING_CHUNKS, options.chunkLimit ?? MAX_RECORDING_CHUNKS))
  const chunks = []
  let recordedBytes = 0
  let recordingTruncated = false
  let received = 0
  let matched = false

  return {
    append(chunk, now = performance.now()) {
      if (options.record) {
        const count = chunks.length < chunkLimit ? Math.min(chunk.byteLength, recordingLimit - recordedBytes) : 0
        if (count > 0) {
          chunks.push({ atMs: Math.max(0, now - startedAt), data: chunk.slice(0, count) })
          recordedBytes += count
        }
        recordingTruncated ||= count < chunk.byteLength
      }
      const available = Math.max(0, SAMPLE_LIMIT - received)
      if (available)
        bytes.set(chunk.subarray(0, available), received)

      // Match the whole stream, including a split token beyond the preview limit.
      if (target.length && !matched) {
        for (let index = 0; index < chunk.length && !matched; index += 1) {
          const position = received + index
          const byte = chunk[index]
          tail[position % target.length] = byte
          if (byte === target.at(-1) && position + 1 >= target.length) {
            const start = position + 1 - target.length
            matched = target.every((value, offset) => tail[(start + offset) % target.length] === value)
          }
        }
      }
      detector?.append(chunk, received, now)
      received += chunk.byteLength
    },
    finish(now = performance.now()) {
      const durationMs = Math.max(0, now - startedAt)
      return {
        bytes: bytes.slice(0, Math.min(received, SAMPLE_LIMIT)),
        received,
        matched,
        durationMs,
        ...(options.record ? { recording: { durationMs, received, recordedBytes, truncated: recordingTruncated, chunks } } : {}),
        ...(detector?.finish(now, durationMs) ?? { justFloatFrames: 0 }),
      }
    },
  }
}

export function interpretSample({ bytes, received, matched, justFloatFrames = 0, ...metrics }) {
  let decoded = ''
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true })
  }
  catch {
    // The sample may use a binary protocol or a different text encoding.
  }
  let controls = false
  for (const character of decoded) {
    const code = character.codePointAt(0)
    if ((code < 32 && !'\r\n\t'.includes(character)) || (code >= 127 && code <= 159))
      controls = true
  }
  const text = decoded.trim() && !controls ? decoded.slice(0, 480) : ''
  return {
    kind: justFloatFrames >= JUSTFLOAT_MIN_FRAMES ? 'justFloat' : matched ? 'match' : text ? 'text' : received ? 'raw' : 'silent',
    received,
    justFloatFrames,
    ...metrics,
    truncated: received > bytes.length,
    text,
    hex: Array.from(bytes.subarray(0, 128), byte => byte.toString(16).padStart(2, '0')).join(' '),
  }
}

export async function scanSerialPort(port, options, { rates, expected, justFloat, channelCount = 0, record = false, durationMs, onResult, signal }) {
  let recordingRemaining = MAX_RECORDING_BYTES
  let chunksRemaining = MAX_RECORDING_CHUNKS
  for (const baudRate of rates) {
    if (signal.aborted)
      break

    let sample
    let opened = false
    let reader
    let timer
    let cancel
    let timedOut = false
    let result
    const stop = () => {
      if (reader)
        cancel ||= reader.cancel().catch(() => {})
      return cancel
    }

    try {
      await port.open({ ...options, baudRate })
      opened = true
      sample = createSerialSample(expected, justFloat, channelCount, { record, recordingLimit: recordingRemaining, chunkLimit: chunksRemaining })
      if (!signal.aborted) {
        if (!port.readable)
          throw new Error('串口没有可用的接收流')
        reader = port.readable.getReader()
        signal.addEventListener('abort', stop, { once: true })
        timer = globalThis.setTimeout(() => {
          timedOut = true
          stop()
        }, durationMs)
        // timedOut is updated by the timeout callback above.
        // eslint-disable-next-line no-unmodified-loop-condition
        while (!signal.aborted && !timedOut) {
          const { value, done } = await reader.read()
          if (done) {
            if (!timedOut && !signal.aborted)
              throw new Error('接收流提前结束，请检查设备是否断开')
            break
          }
          if (value?.byteLength)
            sample.append(value)
        }
      }
      result = interpretSample(sample.finish())
    }
    catch (error) {
      result = {
        ...interpretSample(sample?.finish() ?? { bytes: new Uint8Array(), received: 0 }),
        kind: opened ? 'readError' : 'openError',
        errorName: error?.name || '',
        detail: error?.message || String(error),
      }
    }
    finally {
      globalThis.clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      await stop()
      reader?.releaseLock()
      if (opened) {
        try {
          await port.close()
        }
        catch (error) {
          result = { ...result, kind: 'closeError', detail: error?.message || String(error) }
        }
      }
    }

    if (signal.aborted && result.kind !== 'closeError')
      break
    if (result.recording) {
      recordingRemaining -= result.recording.recordedBytes
      chunksRemaining -= result.recording.chunks.length
    }
    onResult({ baudRate, ...result })
    if (['match', 'justFloat', 'readError', 'closeError'].includes(result.kind)
      || (result.kind === 'openError' && result.errorName !== 'NotSupportedError')) {
      break
    }
  }
}
