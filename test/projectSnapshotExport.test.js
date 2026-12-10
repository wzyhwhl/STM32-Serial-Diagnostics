import { describe, expect, it } from 'vitest'
import { describePort, parseCubeProject, wiringHint } from '../src/utils/cubeProject.js'
import { createDiagnosticRecording, replayDiagnosticRecording } from '../src/utils/diagnosticRecording.js'
import { buildDiagnosticReport, projectConfigurationComparison } from '../src/utils/diagnosticReport.js'
import { createSerialSample, interpretSample } from '../src/utils/serialDiagnostics.js'

function preparedRun() {
  const project = parseCubeProject('receiver.ioc', 'Mcu.CPN=STM32F103C8T6\nPA9.Signal=USART1_TX\nPA10.Signal=USART1_RX', [
    'huart1.Instance=USART1;huart1.Init.BaudRate=115200;huart1.Init.WordLength=UART_WORDLENGTH_8B;huart1.Init.Parity=UART_PARITY_NONE;huart1.Init.StopBits=UART_STOPBITS_1;huart1.Init.HwFlowCtl=UART_HWCONTROL_NONE;HAL_UART_Transmit(&huart1,b,n,100);',
  ])
  const sample = createSerialSample('', true, 10, { record: true, startedAt: 0 })
  const bytes = new Uint8Array(44 * 4)
  for (let i = 0; i < 4; i++)
    bytes.set([0, 0, 128, 127], i * 44 + 40)
  sample.append(bytes, 1000)
  const port = JSON.parse(JSON.stringify(project.ports[0]))
  const run = {
    startedAt: '2026-12-06T08:00:00.000Z',
    endedAt: '2026-12-06T08:00:02.000Z',
    status: 'completed',
    acquisition: '波特率扫描',
    mode: 'auto',
    expected: '',
    channelCount: 0,
    durationMs: 2000,
    deviceKey: 'test-only',
    deviceLabel: '模拟端口（自动测试）',
    error: '',
    format: { baudRate: 9600, dataBits: 8, parity: 'none', stopBits: 1, flowControl: 'none' },
    rates: [9600, 115200],
    port,
    projectDetails: [project.name, project.chip, describePort(port), wiringHint(port)],
    results: [{ baudRate: 115200, ...interpretSample(sample.finish(2000)) }],
  }
  return { project, run }
}

describe('engineering snapshot export and recording replay', () => {
  it('exports all five project comparisons with pin hints and keeps the captured snapshot after a source change', () => {
    const { project, run } = preparedRun()
    const comparisons = projectConfigurationComparison(run)
    expect(comparisons).toHaveLength(5)
    expect(comparisons.every(row => row.status === '一致')).toBe(true)
    expect(comparisons[0]).toMatchObject({ expected: 115200, current: 115200 })

    project.name = 'changed.ioc'
    project.ports[0].tx = 'PB6'
    project.ports[0].settings.parity.entries[0].raw = 'UART_PARITY_EVEN'
    const report = buildDiagnosticReport(run)
    expect(report).toContain('receiver.ioc')
    expect(report).toContain('PA9（TX）')
    expect(report).not.toContain('changed.ioc')
    expect(report).not.toContain('UART_PARITY_EVEN')
    for (const row of comparisons)
      expect(report).toContain(`工程对照 ${row.label}：工程 ${row.expected} / 采样设置 ${row.current} / 一致`)
  })

  it('preserves project comparisons through JSON export and replay while identifying offline provenance', () => {
    const { run } = preparedRun()
    const file = createDiagnosticRecording({ ...run, projectComparison: projectConfigurationComparison(run) })
    const restored = replayDiagnosticRecording(JSON.parse(JSON.stringify(file)))
    expect(restored.projectDetails).toEqual(run.projectDetails)
    expect(restored.projectComparison).toEqual(projectConfigurationComparison(run))
    expect(restored.results[0]).toMatchObject({ channelCount: 10, justFloatTotalFrames: 4 })
    const report = buildDiagnosticReport(restored)
    expect(report).toContain('离线回放（非新实测）')
    expect(report).toContain('工程对照 有效数据位：工程 8 / 采样设置 8 / 一致')
    expect(report).toContain('源码: UART_WORDLENGTH_8B')
    expect(report).toContain('receiver.ioc')
  })
})
