<script setup>
import { Activity } from 'lucide-vue-next'
import { computed, inject, nextTick, onBeforeUnmount, ref } from 'vue'
import { usePlotterStore } from '@/store/usePlotterStore'
import { useSerialStore } from '@/store/useSerialStore'
import { compareProjectFormat, compareRate, describePort, readCubeProject, wiringHint } from '@/utils/cubeProject'
import { createDiagnosticRecording, MAX_RECORDING_FILE_BYTES, parseDiagnosticRecording, replayDiagnosticRecording } from '@/utils/diagnosticRecording'
import { buildDiagnosticReport, compareDiagnosticRuns, diagnosticAdvice, DIAGNOSTICS_VERSION, formatChannel, formatDiagnosticTime, OUTCOMES, projectConfigurationComparison, RUN_STATES } from '@/utils/diagnosticReport'
import { BAUD_RATES, interpretSample, JUSTFLOAT_MAX_CHANNELS, scanSerialPort } from '@/utils/serialDiagnostics'

import PlotterPanel from './PlotterPanel/PlotterPanel.vue'
import ProjectFormatTable from './ProjectFormatTable.vue'

const serial = inject('serial')
const { connected, connecting, disconnecting } = serial
const { baudRate, baudRateList, dataBits, stopBits, parity, flowControl } = useSerialStore()
const plotter = usePlotterStore()
const activeTab = ref('results')
const tabs = [{ id: 'results', label: '检测结果' }, { id: 'project', label: '工程与接线' }, { id: 'recording', label: '录制回放' }, { id: 'chart', label: '曲线' }]
const applying = ref(false)
const open = ref(false)

const busy = ref(false)
const mode = ref('auto')
const expected = ref('UART_OK')
const seconds = ref(2)
const channelCount = ref(0)
const record = ref(true)
const loadedRecording = ref(null)
const loadingRecording = ref(false)
const run = ref(null)
const previousRun = ref(null)
const results = computed(() => run.value?.results ?? [])
const advice = computed(() => diagnosticAdvice(run.value))
const retest = computed(() => compareDiagnosticRuns(previousRun.value, run.value))
const status = ref('')
const notice = ref('')
const project = ref(null)
const importing = ref(false)
const selection = ref('')
const selectedPort = computed(() => project.value?.ports.find(port => port.id === selection.value))
const matchedRate = computed(() => run.value?.status === 'completed' && run.value.source !== 'replay' ? results.value.find(row => ['match', 'justFloat'].includes(row.kind))?.baudRate : undefined)
const comparison = computed(() => compareRate(run.value?.port, matchedRate.value))
const projectRows = computed(() => projectConfigurationComparison(run.value))
const previewRows = computed(() => compareProjectFormat(selectedPort.value, { baudRate: Number(baudRate.value), dataBits: Number(dataBits.value), stopBits: Number(stopBits.value), parity: parity.value, flowControl: flowControl.value }))
const hasRecording = computed(() => run.value?.source === 'replay' ? Boolean(loadedRecording.value) : results.value.some(row => row.recording))
const projectDetails = computed(() => {
  if (!project.value)
    return []
  const lines = [[project.value.name, project.value.chip].filter(Boolean).join(' · ')]
  if (selectedPort.value)
    lines.push(describePort(selectedPort.value), wiringHint(selectedPort.value))
  return lines
})
const deviceIds = new WeakMap()
let nextDeviceId = 0
let controller

function navigateTabs(event) {
  const index = tabs.findIndex(tab => tab.id === activeTab.value)
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : event.key === 'ArrowRight' ? (index + 1) % tabs.length : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : -1
  if (next < 0)
    return
  event.preventDefault()
  activeTab.value = tabs[next].id
  event.currentTarget.querySelectorAll('[role="tab"]')[next].focus()
}

function showLiveChart() {
  const match = results.value.find(row => row.kind === 'justFloat')
  plotter.startLive({ protocol: match ? 'justFloat' : 'text', channelCount: match?.channelCount ?? 0 })
  activeTab.value = 'chart'
}

function showReplayChart() {
  try {
    const file = run.value.source === 'replay' ? loadedRecording.value : createDiagnosticRecording(run.value)
    const index = results.value.findIndex(row => ['justFloat', 'match'].includes(row.kind))
    plotter.loadRecording(file, { trialIndex: Math.max(0, index), protocol: results.value[index]?.kind === 'justFloat' || run.value.mode === 'justFloat' ? 'justFloat' : 'text', channelCount: run.value.channelCount })
    activeTab.value = 'chart'
  }
  catch (error) {
    notice.value = `曲线回放失败：${error.message}`
  }
}
function captureDevice(active, port) {
  if (!deviceIds.has(port))
    deviceIds.set(port, `port-${++nextDeviceId}`)
  active.deviceKey = deviceIds.get(port)
  const info = port.getInfo()
  const hex = value => value == null ? '未知' : value.toString(16).padStart(4, '0')
  active.deviceLabel = `VID ${hex(info.usbVendorId)} / PID ${hex(info.usbProductId)}`
}

async function importProject(event) {
  const files = Array.from(event.target.files)
  event.target.value = ''
  if (!files.length || busy.value || importing.value)
    return
  importing.value = true
  notice.value = ''
  try {
    const parsed = await readCubeProject(files)
    project.value = parsed
    selection.value = parsed.selected
  }
  catch (error) {
    notice.value = `导入失败。${error.message}`
  }
  finally {
    importing.value = false
  }
}

function removeProject() {
  project.value = null
  selection.value = ''
  notice.value = ''
}

function checkDevice() {
  if (!serial.port.value || deviceIds.get(serial.port.value) !== run.value?.deviceKey) {
    notice.value = '当前设备与检测时不同，请对当前串口重新检测。'
    return false
  }
  return true
}

async function applyAndConnect() {
  if (!matchedRate.value || busy.value || applying.value || connected.value || connecting.value || disconnecting.value || !checkDevice())
    return
  const port = serial.port.value
  const options = { ...run.value.format, baudRate: matchedRate.value }
  applying.value = true
  notice.value = ''
  try {
    if (!baudRateList.value.includes(options.baudRate))
      baudRateList.value.push(options.baudRate)
    baudRate.value = options.baudRate
    dataBits.value = options.dataBits
    stopBits.value = options.stopBits
    parity.value = options.parity
    flowControl.value = options.flowControl
    await nextTick()
    if (serial.port.value !== port || !checkDevice())
      throw new Error('设备已变化，请重新检测')
    await serial.openPort(options)
    notice.value = `已按本次采样设置连接 ${options.baudRate} bps。可查看实时曲线。`
  }
  catch (error) {
    notice.value = `连接失败，可重试：${error.message}`
  }
  finally {
    applying.value = false
  }
}

function applyRate() {
  const rate = matchedRate.value
  if (!rate || busy.value || applying.value || connected.value || connecting.value || disconnecting.value || !checkDevice())
    return
  if (!baudRateList.value.includes(rate))
    baudRateList.value.push(rate)
  baudRate.value = rate
  notice.value = `串口设置已更新为 ${rate} bps。关闭检测窗口后即可连接。`
}

function setOpen(value) {
  if (value || (!busy.value && !applying.value))
    open.value = value
}

function stop() {
  controller?.abort()
}

async function start(choosePort = false) {
  if (applying.value || busy.value || importing.value || loadingRecording.value || connecting.value || disconnecting.value)
    return
  activeTab.value = 'results'
  const durationMs = Math.round(Number(seconds.value) * 1000)
  if (!Number.isFinite(durationMs) || durationMs < 500 || durationMs > 10000) {
    notice.value = '采样时间请填 0.5 到 10 秒。'
    return
  }
  const format = {
    baudRate: Number(baudRate.value),
    dataBits: Number(dataBits.value),
    stopBits: Number(stopBits.value),
    parity: parity.value,
    flowControl: flowControl.value,
  }
  const justFloat = mode.value !== 'text'
  const signature = mode.value === 'justFloat' ? '' : expected.value
  const channels = justFloat ? Number(channelCount.value) : 0
  const rates = connected.value ? [format.baudRate] : [...new Set([format.baudRate, ...(selectedPort.value?.rates ?? []), ...BAUD_RATES])].filter(rate => Number.isInteger(rate) && rate > 0).slice(0, 32)
  previousRun.value = run.value
  run.value = {
    startedAt: new Date().toISOString(),
    endedAt: '',
    status: 'running',
    error: '',
    source: 'live',
    mode: mode.value,
    expected: signature,
    channelCount: channels,
    durationMs,
    format,
    rates,
    acquisition: connected.value ? '当前连接采样' : '波特率扫描',
    projectDetails: [...projectDetails.value],
    port: selectedPort.value ? JSON.parse(JSON.stringify(selectedPort.value)) : null,
    wiring: selectedPort.value ? `${wiringHint(selectedPort.value)} 确认固件持续发送后复测。` : '',
    deviceKey: '',
    deviceLabel: '',
    results: [],
  }
  const active = run.value
  notice.value = ''
  busy.value = true
  controller = new AbortController()
  const { signal } = controller
  try {
    if (connected.value) {
      captureDevice(active, serial.port.value)
      status.value = '正在采集当前连接的新数据…'
      const captured = await serial.sampleCurrentConnection(durationMs, signature, signal, justFloat, channels, record.value)
      if (!signal.aborted) {
        active.results.push({
          baudRate: format.baudRate,
          ...interpretSample(captured),
          ...(captured.error ? { kind: 'readError', detail: captured.error } : {}),
        })
      }
    }
    else {
      status.value = '正在选择串口…'
      const port = (!choosePort && serial.port.value) || await serial.requestPort()
      if (!port) {
        active.status = 'cancelled'
        return
      }
      captureDevice(active, port)
      if (signal.aborted)
        return
      status.value = '正在逐个波特率接收数据…'
      await scanSerialPort(port, format, {
        rates,
        expected: signature,
        justFloat,
        channelCount: channels,
        record: record.value,
        durationMs,
        signal,
        onResult: row => active.results.push(row),
      })
    }
    active.status = active.results.some(row => ['readError', 'closeError'].includes(row.kind) || (row.kind === 'openError' && row.errorName !== 'NotSupportedError')) ? 'failed' : 'completed'
  }
  catch (error) {
    active.status = 'failed'
    active.error = error?.message || String(error)
    notice.value = active.error
  }
  finally {
    if (signal.aborted) {
      active.status = 'stopped'
      notice.value = '已停止检测；保留已完成轮次，尚未完成的采样不计入结果。'
    }
    active.endedAt = new Date().toISOString()
    busy.value = false
    status.value = ''
  }
}

function exportReport() {
  const content = buildDiagnosticReport(run.value, previousRun.value)
  download(new Blob(['\uFEFF', content], { type: 'text/plain;charset=utf-8' }), `串口自动检测报告-${DIAGNOSTICS_VERSION}-${run.value.startedAt.replace(/[:.]/g, '-')}.txt`)
}

function download(blob, name) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  globalThis.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function exportRecording() {
  try {
    const recording = run.value.source === 'replay' ? loadedRecording.value : createDiagnosticRecording({ ...run.value, projectComparison: projectRows.value })
    download(new Blob([JSON.stringify(recording)], { type: 'application/json' }), `串口诊断录制-${run.value.startedAt.replace(/[:.]/g, '-')}.serialdiag.json`)
  }
  catch (error) {
    notice.value = `保存录制失败：${error.message}`
  }
}

function showRecording(recording, useCurrentOptions = false) {
  const replayed = replayDiagnosticRecording(recording, useCurrentOptions ? { mode: mode.value, expected: expected.value, channelCount: Number(channelCount.value) } : {})
  previousRun.value = run.value
  run.value = replayed
  loadedRecording.value = recording
  if (!useCurrentOptions) {
    mode.value = replayed.mode
    expected.value = replayed.expected
    channelCount.value = replayed.channelCount
  }
  if (plotter.source.value === 'replay')
    showReplayChart()
  notice.value = '已按录制分块与时间重新分析；这是离线回放，未访问串口。'
}

async function importRecording(event) {
  const file = event.target.files?.[0]
  event.target.value = ''
  if (!file || applying.value || busy.value || loadingRecording.value)
    return
  loadingRecording.value = true
  try {
    if (file.size > MAX_RECORDING_FILE_BYTES)
      throw new Error('录制文件不能超过 4 MiB')
    showRecording(parseDiagnosticRecording(await file.text()))
  }
  catch (error) {
    notice.value = `回放导入失败：${error.message}`
  }
  finally {
    loadingRecording.value = false
  }
}

async function loadExample() {
  if (applying.value || busy.value || loadingRecording.value)
    return
  loadingRecording.value = true
  try {
    const response = await fetch('/samples/receiver-v8.serialdiag.json')
    if (!response.ok)
      throw new Error('无法加载本机示例文件')
    showRecording(parseDiagnosticRecording(await response.text()))
  }
  catch (error) {
    notice.value = `示例加载失败：${error.message}`
  }
  finally {
    loadingRecording.value = false
  }
}

onBeforeUnmount(stop)
</script>

<template>
  <Dialog :open="open" @update:open="setOpen">
    <DialogTrigger as-child>
      <Button variant="outline" size="sm" class="h-8 px-2">
        <Activity class="size-4" aria-hidden="true" />
        自动检测
      </Button>
    </DialogTrigger>
    <DialogContent class="flex max-h-[90dvh] flex-col overflow-hidden sm:max-w-4xl">
      <DialogHeader class="shrink-0">
        <DialogTitle>串口自动检测 {{ DIAGNOSTICS_VERSION }}</DialogTitle>
        <DialogDescription>
          {{ connected ? '采集当前连接的新数据。' : '按当前帧格式扫描常用波特率。' }}
          请让固件在采样期间持续发送数据。
        </DialogDescription>
      </DialogHeader>
      <div class="shrink-0 text-sm" aria-live="polite">
        {{ run?.source === 'replay' ? '离线录制' : '实时串口' }} · {{ busy ? '正在检测' : applying ? '正在连接' : connected ? '已连接' : '未连接' }} · {{ run?.deviceLabel || '尚无检测设备记录' }}
      </div>
      <div role="tablist" aria-label="串口诊断分区" class="flex shrink-0 flex-wrap gap-1 border-b" @keydown="navigateTabs">
        <button v-for="tab in tabs" :id="`diag-tab-${tab.id}`" :key="tab.id" type="button" role="tab" :aria-selected="activeTab === tab.id" :aria-controls="`diag-panel-${tab.id}`" :tabindex="activeTab === tab.id ? 0 : -1" class="rounded-t px-3 py-2 text-sm" :class="activeTab === tab.id ? 'bg-muted font-medium' : 'text-muted-foreground'" @click="activeTab = tab.id">
          {{ tab.label }}
        </button>
      </div>
      <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div v-show="activeTab === 'project'" id="diag-panel-project" role="tabpanel" aria-labelledby="diag-tab-project" tabindex="0" class="grid gap-3 py-1">
          <section class="grid gap-2 rounded-md border p-3 text-sm">
            <div class="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" :disabled="applying || busy || importing" @click="$refs.folder.click()">
                {{ importing ? '正在分析…' : '导入 CubeIDE 工程' }}
              </Button>
              <input ref="folder" type="file" webkitdirectory multiple hidden @change="importProject">
              <Button v-if="project" variant="ghost" size="sm" :disabled="applying || busy || importing" @click="removeProject">
                移除工程
              </Button>
              <span class="text-muted-foreground">可选，在本机读取 .ioc 和 Src 下的 C 文件</span>
            </div>
            <template v-if="project">
              <strong>{{ projectDetails[0] }}</strong>
              <label class="grid gap-1">
                要查看的板端串口
                <select v-model="selection" :disabled="applying || busy || importing" class="h-9 w-full min-w-0 rounded-md border bg-background px-2">
                  <option value="">请选择串口</option>
                  <option v-for="port in project.ports" :key="port.id" :value="port.id">{{ describePort(port) }}</option>
                </select>
              </label>
              <p v-if="selectedPort">
                {{ wiringHint(selectedPort) }}
              </p>
              <ProjectFormatTable :rows="previewRows" title="当前工程与主界面设置预览" />
            </template>
          </section>
          <ProjectFormatTable v-if="run" :rows="projectRows" :title="run.source === 'replay' ? '录制文件中的工程对照（未核验当前工程）' : '本次工程与采样设置对照'" />
        </div>
        <div v-show="activeTab === 'recording'" id="diag-panel-recording" role="tabpanel" aria-labelledby="diag-tab-recording" tabindex="0" class="grid gap-3 py-1">
          <section class="grid gap-2 rounded-md border p-3 text-sm">
            <strong>诊断录制与离线回放</strong>
            <label class="flex items-center gap-2">
              <input v-model="record" type="checkbox" :disabled="applying || busy">
              实时检测时录制原始字节及分块时间
            </label>
            <p class="text-xs text-muted-foreground">
              每次检测最多 1 MiB、8192 个分块；达到上限会标记不完整，检测继续。录制仅在本页内存中，需保存 JSON；TXT 报告不能回放。
            </p>
            <div class="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" :disabled="applying || busy || importing || loadingRecording" @click="$refs.recordingFile.click()">
                导入录制并回放
              </Button>
              <input ref="recordingFile" type="file" accept=".json,.serialdiag.json" hidden @change="importRecording">
              <Button variant="outline" size="sm" :disabled="applying || busy || importing || loadingRecording" @click="loadExample">
                加载真板录制示例
              </Button>
              <Button v-if="loadedRecording" variant="outline" size="sm" :disabled="applying || busy || loadingRecording" @click="showRecording(loadedRecording, true)">
                按当前识别选项重新分析录制
              </Button>
            </div>
            <p v-if="loadingRecording" aria-live="polite">
              正在校验并分析录制…
            </p>
            <p class="text-xs text-muted-foreground">
              回放按保存的字节、分块和时间即时重算，不占用串口，也不证明当前开发板状态。示例为 2026-12-06 的真实 COM8 原生采样。
            </p>
          </section>
        </div>
        <div v-show="activeTab === 'results'" id="diag-panel-results" role="tabpanel" aria-labelledby="diag-tab-results" tabindex="0" class="grid gap-3 py-1">
          <div class="grid gap-3 sm:grid-cols-[1fr_9rem]">
            <label class="grid gap-1.5 text-sm">
              检测方式
              <select v-model="mode" :disabled="applying || busy" class="h-9 rounded-md border bg-background px-2">
                <option value="auto">自动（文本和 JustFloat）</option>
                <option value="text">文本或原始数据</option>
                <option value="justFloat">JustFloat（1–32 通道）</option>
              </select>
            </label>
            <label class="grid gap-1.5 text-sm">
              每轮采样（秒）
              <Input v-model="seconds" :disabled="applying || busy" type="number" min="0.5" max="10" step="0.5" />
            </label>
            <label v-if="mode !== 'justFloat'" class="grid gap-1.5 text-sm sm:col-span-2">
              预期文本（可留空）
              <Input v-model="expected" :disabled="applying || busy" maxlength="96" />
            </label>
            <label v-if="mode !== 'text'" class="grid gap-1.5 text-sm sm:col-span-2">
              JustFloat 通道数
              <select v-model.number="channelCount" :disabled="applying || busy" class="h-9 rounded-md border bg-background px-2">
                <option :value="0">自动识别（1–32 通道）</option>
                <option v-for="count in JUSTFLOAT_MAX_CHANNELS" :key="count" :value="count">{{ count }} 通道 · {{ count * 4 + 4 }} 字节/帧</option>
              </select>
              <span class="text-xs text-muted-foreground">至少 4 个完整帧确认；已知固件通道数时可手动指定。</span>
            </label>
          </div>
          <section v-if="run" class="grid gap-1 rounded-md border p-3 text-sm" aria-live="polite">
            <strong>{{ RUN_STATES[run.status] }} · {{ run.acquisition }}</strong>
            <p v-if="run.source === 'replay'" class="rounded bg-muted p-2 font-medium">
              离线回放 · 非本次实测；原始方式：{{ run.sourceAcquisition }}，原始状态：{{ RUN_STATES[run.sourceStatus] }}
            </p>
            <p class="break-all text-xs text-muted-foreground">
              {{ formatDiagnosticTime(run.startedAt) }} · {{ run.deviceLabel || '尚未选择设备' }}
            </p>
            <p v-if="run.source === 'replay'" class="text-xs text-muted-foreground">
              回放分析时间：{{ formatDiagnosticTime(run.replayedAt) }}
            </p>
            <p>{{ run.mode }} · {{ run.format.dataBits }} 数据位 / {{ run.format.parity }} 校验 / {{ run.format.stopBits }} 停止位 · 每轮 {{ run.durationMs / 1000 }} 秒</p>
            <p v-if="run.mode !== 'text'">
              JustFloat：{{ run.channelCount ? `${run.channelCount} 通道` : '自动 1–32 通道' }}
            </p>
            <p v-if="run.expected">
              采样预期文本：{{ run.expected }}
            </p>
            <p v-for="detail in run.projectDetails" :key="detail">
              {{ detail }}
            </p>
            <p class="text-xs text-muted-foreground">
              以上记录使用检测开始时的设置。修改上方参数后，点击复测生效；仅在当前页面保留最近两次检测。
            </p>
          </section>
          <section v-for="(item, index) in advice" :key="index" class="grid gap-2 rounded-md border p-3 text-sm">
            <strong>观察：{{ item.observation }}</strong>
            <p class="text-muted-foreground">
              可能原因 / 依据：{{ item.cause }}
            </p>
            <p>下一步：{{ item.next }}</p>
          </section>
          <p v-if="comparison && !busy" class="text-sm">
            {{ comparison }}
          </p>
          <section v-if="retest" class="grid gap-2 rounded-md border p-3 text-sm">
            <strong>复测对比</strong>
            <p v-if="!retest.notes.length" class="text-muted-foreground">
              记录中的检测条件一致。接线及板上固件是否变化需自行核对。
            </p>
            <p v-for="note in retest.notes" :key="note" class="text-muted-foreground">
              {{ note }}
            </p>
            <div class="overflow-x-auto">
              <table class="w-full min-w-96 text-left">
                <caption class="sr-only">
                  上次与本次检测结果
                </caption>
                <thead>
                  <tr>
                    <th scope="col" class="p-2">
                      指标
                    </th><th scope="col" class="p-2">
                      上次
                    </th><th scope="col" class="p-2">
                      本次
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="row in retest.rows" :key="row.label" class="border-t align-top">
                    <th scope="row" class="p-2 font-normal">
                      {{ row.label }}
                    </th>
                    <td class="max-w-64 break-words p-2">
                      {{ row.before }}
                    </td>
                    <td class="max-w-64 break-words p-2">
                      {{ row.after }}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
          <div v-for="row in results" :key="row.baudRate" class="grid gap-1 rounded-md border p-3 text-sm">
            <strong>{{ row.baudRate }} bps · {{ OUTCOMES[row.kind] }} · {{ row.received ?? 0 }} 字节</strong>
            <p v-if="row.justFloatFrames" class="text-muted-foreground">
              {{ row.channelCount }} 通道 · {{ row.frameBytes }} 字节/帧 · 最长连续 {{ row.justFloatFrames }} 帧
            </p>
            <p v-if="row.kind === 'justFloat'" class="text-muted-foreground">
              累计有效 {{ row.justFloatTotalFrames }} 帧 · 采样平均 {{ row.justFloatFps.toFixed(1) }} 帧/秒 · 最后有效帧距采样结束 {{ row.lastFrameAgeMs.toFixed(0) }} ms
            </p>
            <p v-if="row.detail" class="break-all text-muted-foreground">
              {{ row.detail }}
            </p>
            <p v-if="row.recording" class="text-xs text-muted-foreground">
              已录制 {{ row.recording.recordedBytes }} / {{ row.recording.received }} 字节 · {{ row.recording.truncated ? '录制不完整（已达上限），保存 JSON 仅包含已录制部分' : '本轮原始字节录制完整' }}
            </p>
            <p v-if="run?.source === 'replay'" class="text-xs text-muted-foreground">
              原采集 {{ row.sourceReceived }} 字节 / 本次回放 {{ row.received }} 字节 · {{ row.recordingTruncated ? '录制不完整，统计仅覆盖保存的数据' : '录制完整' }}；原记录结果：{{ OUTCOMES[row.sourceOutcome] }} {{ row.sourceDetail }}
            </p>
            <template v-if="row.channels">
              <p class="text-muted-foreground">
                最近一帧的通道值
              </p>
              <dl class="grid grid-cols-2 gap-2 sm:grid-cols-5">
                <div v-for="(value, index) in row.channels" :key="index" class="rounded bg-muted px-2 py-1">
                  <dt class="text-xs text-muted-foreground">
                    CH{{ index }}
                  </dt>
                  <dd class="break-all font-mono" :class="{ 'text-destructive': !Number.isFinite(value) }">
                    {{ formatChannel(value) }}
                  </dd>
                </div>
              </dl>
            </template>
            <details v-if="row.text || row.hex">
              <summary class="cursor-pointer">
                查看原始数据预览
              </summary><pre class="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-xs">{{ row.text || row.hex }}</pre>
            </details>
            <p v-if="row.truncated" class="text-muted-foreground">
              预览已截断。
            </p>
          </div>
        </div>
        <div v-show="activeTab === 'chart'" id="diag-panel-chart" role="tabpanel" aria-labelledby="diag-tab-chart" tabindex="0" class="grid gap-3 py-1">
          <p class="text-xs text-muted-foreground">
            实时曲线需先连接串口；录制曲线可离线查看。下方按钮用于选择来源。
          </p>
          <div v-if="activeTab === 'chart'" class="h-[min(60dvh,36rem)] min-h-80">
            <PlotterPanel />
          </div>
        </div>
      </div>
      <div class="shrink-0 grid gap-2 border-t pt-3">
        <div class="flex flex-wrap gap-2">
          <Button :disabled="applying || busy || importing || loadingRecording || connecting || disconnecting" @click="start()">
            {{ run?.source === 'replay' ? '开始实时检测' : run ? '复测并对比' : '开始检测' }}
          </Button>
          <Button v-if="!connected" variant="outline" :disabled="applying || busy || importing || connecting || disconnecting" @click="start(true)">
            选择其他串口并检测
          </Button>
          <Button v-if="busy" variant="outline" @click="stop">
            停止检测
          </Button>
          <Button v-if="run && !busy" variant="outline" @click="exportReport">
            导出报告
          </Button>
          <Button v-if="hasRecording && !busy" variant="outline" @click="exportRecording">
            保存录制 JSON
          </Button>
          <Button v-if="matchedRate && !busy && !connected && Number(baudRate) !== matchedRate" :disabled="applying || connecting || disconnecting || importing" @click="applyRate">
            应用 {{ matchedRate }} bps
          </Button>
          <Button v-if="matchedRate && !busy && !connected" :disabled="applying || connecting || disconnecting || importing" @click="applyAndConnect">
            {{ applying ? '正在连接…' : '应用并连接' }}
          </Button>
          <Button v-if="!busy" variant="outline" @click="showLiveChart">
            查看实时曲线
          </Button>
          <Button v-if="hasRecording && !busy" variant="outline" @click="showReplayChart">
            查看录制曲线
          </Button>
        </div>
        <p v-if="status || notice" aria-live="polite" class="text-sm">
          {{ notice || status }}
        </p>
      </div>
    </DialogContent>
  </Dialog>
</template>
