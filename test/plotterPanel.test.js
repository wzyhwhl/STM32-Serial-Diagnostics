import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'

const charts = vi.hoisted(() => [])
vi.mock('uplot', () => ({
  default: class {
    constructor(options, data) {
      this.series = options.series
      this.data = data
      this.setData = vi.fn((data) => {
        this.data = data
      })
      this.setSize = vi.fn()
      this.setSeries = vi.fn()
      this.destroy = vi.fn()
      charts.push(this)
    }
  },
}))

let app
let host
let plotter
const button = title => Array.from(host.querySelectorAll('button')).find(el => el.textContent.trim() === title || el.title === title)
async function settle() {
  await nextTick()
  await nextTick()
}
async function select(label, value) {
  const element = host.querySelector(`select[aria-label="${label}"]`)
  element.value = value
  element.dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
}
beforeEach(async () => {
  vi.resetModules()
  localStorage.clear()
  charts.length = 0
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('requestAnimationFrame', callback => queueMicrotask(callback))
  const { default: Panel } = await import('../src/components/PlotterPanel/PlotterPanel.vue')
  const { usePlotterStore } = await import('../src/store/usePlotterStore.js')
  plotter = usePlotterStore()
  host = document.createElement('div')
  document.body.append(host)
  app = createApp(Panel)
  for (const name of ['Select', 'SelectTrigger', 'SelectValue', 'SelectContent', 'SelectItem'])
    app.component(name, { setup: (_, { slots }) => () => h('div', slots.default?.()) })
  app.component('Button', { setup: (_, { slots, attrs }) => () => h('button', attrs, slots.default?.()) })
  app.mount(host)
  await settle()
})
afterEach(() => {
  app?.unmount()
  host?.remove()
  plotter?.clear()
  vi.unstubAllGlobals()
})

describe('curve panel controls', () => {
  it('switches protocol and channels and updates the chart after the point limit is reached', async () => {
    await select('曲线解析协议', 'justFloat')
    await select('曲线通道数', '10')
    expect(plotter.protocol.value).toBe('justFloat')
    expect(plotter.channelCount.value).toBe(10)
    await select('曲线解析协议', 'text')
    plotter.maxPoints.value = 1000
    plotter.appendChunk(new TextEncoder().encode('1\n'.repeat(1000)), 1000)
    await settle()
    const chart = charts.at(-1)
    chart.setData.mockClear()
    plotter.appendChunk(new TextEncoder().encode('9\n'), 3000)
    await settle()
    expect(chart.setData).toHaveBeenCalled()
    expect(chart.data[1]).toHaveLength(1000)
    expect(chart.data[1].at(-1)).toBe(9)
    plotter.clear()
    plotter.appendChunk(new TextEncoder().encode('pressure:12\n'), 4000)
    await settle()
    expect(charts.at(-1).series[1].label).toBe('pressure')
  })

  it('imports raw recording curves, labels static channels and prevents absolute replay time', async () => {
    const input = host.querySelector('input[type="file"]')
    const raw = readFileSync('public/samples/receiver-v8.serialdiag.json', 'utf8')
    Object.defineProperty(input, 'files', { value: [{ size: raw.length, text: async () => raw }], configurable: true })
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await vi.waitFor(() => expect(plotter.pointCount.value).toBe(119))
    await settle()
    expect(host.textContent).toContain('离线录制 · 115200 bps')
    expect(host.textContent).toContain('119 帧 / 10 通道')
    expect(host.textContent).toContain('曲线重合为水平线')
    expect(button('回放使用轮次相对时间').disabled).toBe(true)
    const replayChart = charts.at(-1)
    expect(replayChart.data[0].at(-1)).toBeLessThan(10)
    button('切回实时曲线').click()
    await settle()
    expect(plotter.source.value).toBe('live')
    expect(plotter.pointCount.value).toBe(0)
    expect(host.textContent).toContain('实时串口')
  })

  it('rejects oversized recording files before reading and preserves the existing source', async () => {
    const text = vi.fn()
    const input = host.querySelector('input[type="file"]')
    Object.defineProperty(input, 'files', { value: [{ size: 5 * 1024 * 1024, text }], configurable: true })
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await settle()
    expect(text).not.toHaveBeenCalled()
    expect(host.textContent).toContain('录制文件不能超过 4 MiB')
    expect(plotter.source.value).toBe('live')
  })
})
