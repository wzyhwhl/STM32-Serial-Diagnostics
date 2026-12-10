import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import SerialDiagnostics from '../src/components/SerialDiagnostics.vue'
import { usePlotterStore } from '../src/store/usePlotterStore.js'
import { createDiagnosticRecording } from '../src/utils/diagnosticRecording.js'
import { buildDiagnosticReport } from '../src/utils/diagnosticReport.js'
import { createSerialSample, interpretSample, scanSerialPort } from '../src/utils/serialDiagnostics.js'

const settings = {
  baudRate: ref(9600),
  baudRateList: ref([9600, 115200]),
  dataBits: ref(8),
  stopBits: ref(1),
  parity: ref('none'),
  flowControl: ref('none'),
}
vi.mock('@/store/useSerialStore', () => ({ useSerialStore: () => settings }))
vi.mock('@/utils/serialDiagnostics', async original => ({ ...await original(), scanSerialPort: vi.fn() }))
vi.mock('@/utils/diagnosticReport', async original => ({ ...await original(), buildDiagnosticReport: vi.fn(() => 'report') }))
vi.mock('../src/components/PlotterPanel/PlotterPanel.vue', () => ({ __esModule: true, default: { render: () => h('div', 'curve panel') } }))

let app
let host
let serial
const button = label => Array.from(host.querySelectorAll('button')).find(el => el.textContent.trim() === label)
async function click(label) {
  const target = button(label)
  expect(target, label).toBeTruthy()
  target.click()
  await nextTick()
}
async function settle() {
  await vi.waitFor(() => expect(button('复测并对比')?.disabled).toBe(false))
  await nextTick()
}

function recordedRun() {
  const data = new Uint8Array(44 * 4)
  for (let frame = 0; frame < 4; frame++)
    data.set([0, 0, 128, 127], frame * 44 + 40)
  const sample = createSerialSample('', true, 10, { record: true, startedAt: 0 })
  sample.append(data, 1000)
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
    projectDetails: [],
    results: [{ baudRate: 115200, ...interpretSample(sample.finish(2000)) }],
  }
}

async function importFile(file) {
  const input = host.querySelector('input[accept=".json,.serialdiag.json"]')
  Object.defineProperty(input, 'files', { value: [file], configurable: true })
  input.dispatchEvent(new Event('change', { bubbles: true }))
  await nextTick()
  await vi.waitFor(() => expect(host.textContent).not.toContain('正在校验并分析录制'))
}

beforeEach(() => {
  vi.clearAllMocks()
  usePlotterStore().startLive({ protocol: 'text', channelCount: 0 })
  settings.baudRate.value = 9600
  settings.dataBits.value = 8
  settings.stopBits.value = 1
  settings.parity.value = 'none'
  settings.flowControl.value = 'none'
  serial = {
    connected: ref(false),
    connecting: ref(false),
    disconnecting: ref(false),
    port: ref({ getInfo: () => ({ usbVendorId: 0x1A86, usbProductId: 0x7523 }) }),
    requestPort: vi.fn(),
    sampleCurrentConnection: vi.fn(),
    openPort: vi.fn(async () => { serial.connected.value = true }),
  }
  scanSerialPort.mockImplementation(async (_port, _format, options) => {
    options.onResult({ baudRate: 115200, kind: 'match', received: 7, text: 'UART_OK' })
  })
  host = document.createElement('div')
  document.body.append(host)
  app = createApp(SerialDiagnostics)
  app.provide('serial', serial)
  for (const name of ['Dialog', 'DialogTrigger', 'DialogContent', 'DialogHeader', 'DialogTitle', 'DialogDescription'])
    app.component(name, { setup: (_, { slots }) => () => h('div', slots.default?.()) })
  app.component('Button', { setup: (_, { slots, attrs }) => () => h('button', attrs, slots.default?.()) })
  app.component('Input', { props: ['modelValue'], emits: ['update:modelValue'], setup: (props, { emit, attrs }) => () => h('input', { ...attrs, value: props.modelValue, onInput: event => emit('update:modelValue', event.target.value) }) })
  vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:test'), revokeObjectURL: vi.fn() })
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  app.mount(host)
})

afterEach(() => {
  app.unmount()
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('diagnostic panel capture lifecycle', () => {
  it('does not offer one-click connection from a failed run even if an earlier row matched', async () => {
    scanSerialPort.mockImplementationOnce(async (_port, _format, options) => {
      options.onResult({ baudRate: 115200, kind: 'match', received: 7, text: 'UART_OK' })
      throw new Error('close failed')
    })
    await click('开始检测')
    await settle()
    expect(button('应用并连接')).toBeUndefined()
    expect(serial.openPort).not.toHaveBeenCalled()
  })

  it('rebuilds an open replay curve from raw bytes when diagnostic channel options change', async () => {
    const file = createDiagnosticRecording(recordedRun())
    await importFile({ size: 1000, text: async () => JSON.stringify(file) })
    expect(button('应用并连接')).toBeUndefined()
    await click('查看录制曲线')
    const plotter = usePlotterStore()
    expect(plotter.pointCount.value).toBe(4)
    const channels = Array.from(host.querySelectorAll('select')).find(el => el.textContent.includes('自动识别'))
    channels.value = '7'
    channels.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    await click('按当前识别选项重新分析录制')
    expect(plotter.pointCount.value).toBe(0)
    expect(serial.openPort).not.toHaveBeenCalled()
  })

  it('applies the captured format and connects even when the baud rate is already selected', async () => {
    settings.baudRate.value = 115200
    settings.parity.value = 'even'
    settings.stopBits.value = 2
    await click('开始检测')
    await settle()
    settings.parity.value = 'odd'
    settings.stopBits.value = 1
    await click('应用并连接')
    await vi.waitFor(() => expect(serial.openPort).toHaveBeenCalledOnce())
    expect(serial.openPort).toHaveBeenCalledWith({ baudRate: 115200, dataBits: 8, stopBits: 2, parity: 'even', flowControl: 'none' })
    expect(settings.parity.value).toBe('even')
    expect(settings.stopBits.value).toBe(2)
    expect(host.textContent).toContain('已按本次采样设置连接')
  })

  it('blocks duplicate connection clicks and allows retry after a connection failure', async () => {
    await click('开始检测')
    await settle()
    let rejectOpen
    serial.openPort.mockImplementationOnce(() => new Promise((_, reject) => {
      rejectOpen = reject
    }))
    button('应用并连接').click()
    button('应用并连接').click()
    await vi.waitFor(() => expect(serial.openPort).toHaveBeenCalledOnce())
    expect(button('正在连接…').disabled).toBe(true)
    expect(button('复测并对比').disabled).toBe(true)
    rejectOpen(new Error('port busy'))
    await vi.waitFor(() => expect(host.textContent).toContain('连接失败，可重试：port busy'))
    await click('应用并连接')
    await vi.waitFor(() => expect(serial.openPort).toHaveBeenCalledTimes(2))
    expect(serial.connected.value).toBe(true)
  })

  it('refuses to apply results to a replacement device with the same VID and PID', async () => {
    await click('开始检测')
    await settle()
    serial.port.value = { getInfo: () => ({ usbVendorId: 0x1A86, usbProductId: 0x7523 }) }
    await click('应用并连接')
    expect(serial.openPort).not.toHaveBeenCalled()
    expect(host.textContent).toContain('当前设备与检测时不同')
    expect(settings.baudRate.value).toBe(9600)
  })

  it('provides keyboard-accessible sections with matching tab panels', async () => {
    const tabs = host.querySelectorAll('[role="tab"]')
    tabs[0].focus()
    tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    await nextTick()
    expect(document.activeElement).toBe(tabs[1])
    expect(tabs[1].getAttribute('aria-selected')).toBe('true')
    expect(host.querySelector(`#${tabs[1].getAttribute('aria-controls')}`).style.display).not.toBe('none')
  })

  it('keeps each run settings snapshot and exports both runs after a changed-parameter retest', async () => {
    await click('开始检测')
    await settle()
    expect(host.textContent).toContain('接收流包含本次指定的 UTF-8 文本')
    await click('应用 115200 bps')
    expect(settings.baudRate.value).toBe(115200)
    const expected = host.querySelector('input[maxlength="96"]')
    expected.value = 'HELLO'
    expected.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    scanSerialPort.mockImplementationOnce(async (_port, _format, options) => {
      options.onResult({ baudRate: 115200, kind: 'silent', received: 0 })
    })
    await click('复测并对比')
    await settle()
    expect(host.textContent).toContain('预期文本：UART_OK → HELLO')
    await click('导出报告')
    const [current, previous] = buildDiagnosticReport.mock.calls.at(-1)
    expect(current.expected).toBe('HELLO')
    expect(previous.expected).toBe('UART_OK')
    expect(current.results[0].kind).toBe('silent')
    expect(previous.results[0].kind).toBe('match')
    expect(current.deviceKey).toBe(previous.deviceKey)
    expect(current.deviceLabel).toBe('VID 1a86 / PID 7523')
    expect(previous.format.baudRate).toBe(9600)
  })

  it('exports a stopped run even when it produced no complete rows', async () => {
    scanSerialPort.mockImplementationOnce((_port, _format, { signal }) => new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })))
    await click('开始检测')
    await vi.waitFor(() => expect(scanSerialPort).toHaveBeenCalled())
    await click('停止检测')
    await settle()
    expect(host.textContent).toContain('结果不完整')
    expect(button('应用 115200 bps')).toBeUndefined()
    await click('导出报告')
    expect(buildDiagnosticReport.mock.calls.at(-1)[0]).toMatchObject({ status: 'stopped', results: [] })
  })

  it('samples a connected port without opening a scanning reader and forwards the selected channels', async () => {
    serial.connected.value = true
    serial.sampleCurrentConnection.mockResolvedValue({ bytes: new TextEncoder().encode('UART_OK'), received: 7, matched: true })
    const channels = Array.from(host.querySelectorAll('select')).find(el => el.textContent.includes('自动识别'))
    channels.value = '7'
    channels.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    await click('开始检测')
    await settle()
    expect(scanSerialPort).not.toHaveBeenCalled()
    expect(serial.sampleCurrentConnection).toHaveBeenCalledWith(2000, 'UART_OK', expect.any(AbortSignal), true, 7, true)
    expect(host.textContent).toContain('当前连接采样')
  })

  it('records selection cancellation without treating it as a silent board', async () => {
    serial.port.value = null
    serial.requestPort.mockResolvedValue(null)
    await click('开始检测')
    await settle()
    expect(host.textContent).toContain('本次没有执行串口采样')
    expect(host.textContent).not.toContain('可能接错 TX')
    await click('导出报告')
    expect(buildDiagnosticReport.mock.calls.at(-1)[0].status).toBe('cancelled')
  })

  it('imports and reanalyzes a recording without touching the port or offering to apply a replay rate', async () => {
    const file = createDiagnosticRecording(recordedRun())
    await importFile({ size: 1000, text: async () => JSON.stringify(file) })
    expect(host.textContent).toContain('离线回放 · 非本次实测')
    expect(host.textContent).toContain('14:14:49.230（北京时间 UTC+08:00）')
    expect(button('开始实时检测')).toBeTruthy()
    expect(button('应用 115200 bps')).toBeUndefined()
    expect(settings.baudRate.value).toBe(9600)
    expect(scanSerialPort).not.toHaveBeenCalled()
    expect(serial.requestPort).not.toHaveBeenCalled()
    expect(serial.sampleCurrentConnection).not.toHaveBeenCalled()
    const channels = Array.from(host.querySelectorAll('select')).find(el => el.textContent.includes('自动识别'))
    channels.value = '7'
    channels.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    await click('按当前识别选项重新分析录制')
    await click('导出报告')
    expect(buildDiagnosticReport.mock.calls.at(-1)[0].results[0].kind).toBe('raw')
    expect(host.textContent).toContain('不能当作两次新的实机测试')
  })

  it('exports recorded raw bytes as a separate validated JSON download', async () => {
    scanSerialPort.mockImplementationOnce(async (_port, _format, options) => {
      expect(options.record).toBe(true)
      options.onResult(recordedRun().results[0])
    })
    await click('开始检测')
    await settle()
    await click('保存录制 JSON')
    const blob = URL.createObjectURL.mock.calls.at(-1)[0]
    const text = await new Promise((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result)
      reader.readAsText(blob)
    })
    expect(JSON.parse(text)).toMatchObject({ type: 'serial-diagnostics-recording', schemaVersion: 1, trials: [{ recordedBytes: 176, truncated: false }] })
  })

  it('rejects oversize or invalid files while preserving the previous capture', async () => {
    await click('开始检测')
    await settle()
    const read = vi.fn()
    await importFile({ size: 4 * 1024 * 1024 + 1, text: read })
    expect(read).not.toHaveBeenCalled()
    expect(host.textContent).toContain('不能超过 4 MiB')
    await importFile({ size: 100, text: async () => 'not JSON' })
    expect(host.textContent).toContain('回放导入失败')
    await click('导出报告')
    expect(buildDiagnosticReport.mock.calls.at(-1)[0].results[0].kind).toBe('match')
  })

  it('compares all five project parameters and keeps the sampled format after settings change', async () => {
    const input = host.querySelector('input[webkitdirectory]')
    const files = [
      { name: 'receiver.ioc', webkitRelativePath: 'receiver/receiver.ioc', text: async () => 'Mcu.CPN=STM32F103C8T6\nPA9.Signal=USART1_TX' },
      { name: 'main.c', webkitRelativePath: 'receiver/Core/Src/main.c', text: async () => 'huart1.Instance=USART1;huart1.Init.BaudRate=115200;huart1.Init.WordLength=UART_WORDLENGTH_8B;huart1.Init.Parity=UART_PARITY_NONE;huart1.Init.StopBits=UART_STOPBITS_1;huart1.Init.HwFlowCtl=UART_HWCONTROL_NONE;HAL_UART_Transmit(&huart1,b,n,1);' },
    ]
    Object.defineProperty(input, 'files', { value: files })
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await vi.waitFor(() => expect(host.textContent).toContain('当前工程与主界面设置预览'))
    expect(host.textContent).toContain('不同')
    await click('开始检测')
    await settle()
    const table = Array.from(host.querySelectorAll('section')).find(el => el.firstElementChild?.textContent === '本次工程与采样设置对照')
    expect(table.querySelectorAll('tbody tr')).toHaveLength(5)
    expect(Array.from(table.querySelectorAll('tbody tr')).every(row => row.textContent.includes('一致'))).toBe(true)
    settings.dataBits.value = 7
    await nextTick()
    expect(table.textContent).not.toContain('不同')
    await click('导出报告')
    expect(buildDiagnosticReport.mock.calls.at(-1)[0].format.dataBits).toBe(8)
  })
})
