import { describe, expect, it } from 'vitest'
import { buildDiagnosticReport, compareDiagnosticRuns, diagnosticAdvice, formatDiagnosticTime } from '../src/utils/diagnosticReport.js'

function run(overrides = {}) {
  return {
    status: 'completed',
    startedAt: '2026-12-06T10:00:00.000Z',
    endedAt: '2026-12-06T10:00:02.000Z',
    deviceKey: 'port-1',
    deviceLabel: 'VID 1a86 / PID 7523',
    mode: 'auto',
    expected: 'UART_OK',
    channelCount: 0,
    durationMs: 2000,
    format: { baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' },
    acquisition: '波特率扫描',
    rates: [115200, 9600],
    projectDetails: ['receiver.ioc'],
    wiring: 'PA9 接 RXD，GND 共地。',
    results: [{ baudRate: 115200, kind: 'silent', received: 0 }],
    ...overrides,
  }
}

describe('diagnostic advice and evidence report', () => {
  it('presents silence as several possible causes and gives the project wiring step', () => {
    const [advice] = diagnosticAdvice(run())
    expect(advice.observation).toContain('未收到字节')
    expect(advice.cause).toContain('仅凭静默无法确定原因')
    expect(advice.next).toContain('PA9')
  })

  it('keeps partial and failed captures visible and never calls them a completed success', () => {
    const stopped = diagnosticAdvice(run({ status: 'stopped' }))
    expect(stopped[0].observation).toContain('手动停止')
    const failed = diagnosticAdvice(run({ status: 'failed', results: [{ baudRate: 115200, kind: 'readError', detail: 'device lost' }] }))
    expect(failed[0].observation).toContain('device lost')
    expect(failed[0].next).toContain('重新选择设备')
  })

  it('explains an unmatched readable message without assuming the baud rate is confirmed', () => {
    const advice = diagnosticAdvice(run({ results: [{ baudRate: 115200, kind: 'text', received: 12 }] }))
    expect(advice[0].cause).toContain('预期文本不一致')
    expect(advice[0].next).toContain('实际发送')
  })

  it('warns about non-finite and static channel values while retaining structural evidence', () => {
    const advice = diagnosticAdvice(run({ results: [{ baudRate: 115200, kind: 'justFloat', channelCount: 7, frameBytes: 32, justFloatFrames: 20, nonFiniteChannels: [2], unchangedFrames: 15 }] }))
    expect(advice[0].observation).toContain('7 通道')
    expect(advice[0].cause).toContain('结构匹配')
    expect(advice[1].observation).toContain('CH2')
    expect(advice[2].cause).toContain('正常静态输入')
  })

  it('marks changed device and settings as comparison limitations', () => {
    const before = run()
    const after = run({ deviceKey: 'port-2', expected: 'HELLO', channelCount: 7, status: 'stopped', durationMs: 5000, projectDetails: ['other.ioc'] })
    const comparison = compareDiagnosticRuns(before, after)
    expect(comparison.notes.join('\n')).toMatch(/端口不同/)
    expect(comparison.notes.join('\n')).toMatch(/指定通道数：0 → 7/)
    expect(comparison.notes.join('\n')).toMatch(/采样时长/)
    expect(comparison.notes.join('\n')).toMatch(/导入工程/)
    expect(comparison.notes.join('\n')).toMatch(/不完整/)
    expect(compareDiagnosticRuns(before, run()).notes).toEqual([])
  })

  it('exports both immutable capture contexts, stopped state, metadata and precise channel values', () => {
    const before = run()
    const current = run({ status: 'stopped', projectDetails: ['changed.ioc'], results: [{ kind: 'justFloat', baudRate: 9600, channelCount: 1, frameBytes: 8, justFloatFrames: 4, justFloatTotalFrames: 4, justFloatFps: 2, lastFrameAgeMs: 20, channels: [Infinity], received: 32, durationMs: 2000, hex: '00 00 80 7f' }] })
    const text = buildDiagnosticReport(current, before)
    expect(text).toContain('v9.0.0')
    expect(text).toContain('VID 1a86 / PID 7523')
    expect(text).toContain('已停止（结果不完整）')
    expect(text).toContain('receiver.ioc')
    expect(text).toContain('changed.ioc')
    expect(text).toContain('CH0 = Infinity')
    expect(text).toContain('复测对比')
    expect(text).toContain('仅为有限预览')
    expect(before.status).toBe('completed')
    expect(before.projectDetails).toEqual(['receiver.ioc'])
  })

  it('displays Beijing time deterministically and preserves original ISO timestamps in reports', () => {
    expect(formatDiagnosticTime('2026-12-06T06:14:49.230Z')).toBe('2026-12-06 14:14:49.230（北京时间 UTC+08:00）')
    expect(formatDiagnosticTime('bad')).toBe('—')
    expect(buildDiagnosticReport(run())).toContain('2026-12-06T10:00:00.000Z')
  })

  it('names the changed acquisition method precisely', () => {
    const comparison = compareDiagnosticRuns(run(), run({ acquisition: '当前连接采样', rates: [115200] }))
    expect(comparison.notes).toContain('采样方式：波特率扫描 → 当前连接采样')
    expect(comparison.notes).toContain('候选波特率：115200 / 9600 → 115200')
    expect(comparison.notes.join('\n')).not.toContain('采样时长：')
  })

  it('offers connected advice and labels replayed evidence separately from live captures', () => {
    const results = [{ kind: 'match', baudRate: 115200, received: 7 }]
    expect(diagnosticAdvice(run({ acquisition: '当前连接采样', results }))[0].next).toContain('保持当前连接')
    const replay = run({ source: 'replay', sourceStatus: 'completed', sourceAcquisition: '当前连接采样', acquisition: '离线回放', recordingTruncated: true, results })
    expect(diagnosticAdvice(replay)[0].observation).toContain('没有访问串口')
    expect(diagnosticAdvice(replay)[0].cause).toContain('录制不完整')
    expect(compareDiagnosticRuns(run(), replay).notes.join('\n')).toContain('不能当作两次新的实机测试')
  })

  it('keeps original capture errors distinct from silence in an offline recording', () => {
    const advice = diagnosticAdvice(run({ source: 'replay', sourceStatus: 'failed', sourceAcquisition: '波特率扫描', results: [{ baudRate: 115200, kind: 'silent', received: 0, sourceOutcome: 'openError', sourceDetail: 'busy' }] }))
    expect(advice[1].observation).toContain('原始采集记录：115200 bps 打开失败：busy')
    expect(advice[1].next).toContain('不能用缺失的录制字节推断当前接线')
    expect(advice.some(item => item.observation.includes('均未收到字节'))).toBe(false)
  })
})
