<script setup>
import { Clock, Pause, Play, RotateCcw, Timer, Trash2 } from 'lucide-vue-next'
import UPlot from 'uplot'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { PLOTTER_MAX_POINT_OPTIONS, usePlotterStore } from '@/store/usePlotterStore'
import { MAX_RECORDING_FILE_BYTES, parseDiagnosticRecording } from '@/utils/diagnosticRecording'
import 'uplot/dist/uPlot.min.css'

defineOptions({
  name: 'PlotterPanel',
})

const plotter = usePlotterStore()
const { paused, autoScroll, maxPoints, timeMode, series, pointMeta, pointCount, chartData, revision, protocol, channelCount, source, sourceLabel, replayTrials, selectedTrial, detectedChannels, decodedFrames, invalidValues, plotNotice } = plotter
const importError = ref('')
const importing = ref(false)
const chartEl = ref(null)
const staticData = computed(() => pointCount.value >= 4 && series.value.length > 0 && series.value.every(item => item.values.every(value => value === 0)))

async function importRecording(event) {
  const file = event.target.files?.[0]
  event.target.value = ''
  if (!file || importing.value)
    return
  importing.value = true
  importError.value = ''
  try {
    if (file.size > MAX_RECORDING_FILE_BYTES)
      throw new Error('录制文件不能超过 4 MiB')
    plotter.loadRecording(parseDiagnosticRecording(await file.text()))
  }
  catch (error) {
    importError.value = `导入失败：${error.message}`
  }
  finally {
    importing.value = false
  }
}
const tooltip = ref(null)
const dragging = ref(false)
const maxPointsModel = computed({
  get: () => String(maxPoints.value),
  set: value => maxPoints.value = Number(value),
})
const seriesSignature = computed(() => series.value.map(item => `${item.name}:${item.visible}`).join('|'))
const timeModeTitle = computed(() => timeMode.value === 'absolute' ? '切换到相对时间' : '切换到实际时间')
const xAxisLabel = computed(() => timeMode.value === 'absolute' ? 'Received Time' : 'Elapsed')
const MIN_ZOOM_SPAN_SECONDS = 0.001

let chart = null
let resizeObserver = null
let pendingUpdate = false
let dragState = null

function getCssColor(name) {
  if (typeof window === 'undefined')
    return ''
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

function chartColors() {
  return ['#2563eb', '#dc2626', '#16a34a', '#9333ea', '#ea580c', '#0891b2', '#db2777', '#65a30d', '#4f46e5', '#a16207', '#0d9488', '#7c3aed']
}

function chartSize() {
  const rect = chartEl.value?.getBoundingClientRect()
  return {
    width: Math.max(100, Math.floor(rect?.width || 100)),
    height: Math.max(100, Math.floor(rect?.height || 100)),
  }
}

function formatClockTime(value) {
  const date = new Date(value * 1000)
  return formatDateTime(date)
}

function formatDateTime(date) {
  const pad = number => String(number).padStart(2, '0')
  const padMilliseconds = number => String(number).padStart(3, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${padMilliseconds(date.getMilliseconds())}`
}

function buildOptions() {
  const colors = chartColors()
  const muted = getCssColor('--muted-foreground')
  const border = getCssColor('--border')
  return {
    ...chartSize(),
    legend: {
      show: false,
    },
    cursor: {
      drag: {
        x: false,
        y: false,
      },
    },
    scales: {
      x: {
        time: timeMode.value === 'absolute',
      },
    },
    axes: [
      {
        label: xAxisLabel.value,
        values: timeMode.value === 'absolute'
          ? (_plot, values) => values.map(formatClockTime)
          : (_plot, values) => values.map(value => `${Number(value).toFixed(2).replace(/\.?0+$/, '')}s`),
        stroke: muted,
        grid: { stroke: border },
        ticks: { stroke: border },
      },
      {
        stroke: muted,
        grid: { stroke: border },
        ticks: { stroke: border },
      },
    ],
    series: [
      {},
      ...series.value.map((item, index) => ({
        label: item.name,
        stroke: colors[index % colors.length],
        width: 2,
        show: item.visible,
        spanGaps: false,
      })),
    ],
  }
}

function destroyChart() {
  chart?.destroy()
  chart = null
}

function createChart() {
  if (!chartEl.value)
    return
  destroyChart()
  chart = new UPlot(buildOptions(), chartData.value, chartEl.value)
}

function syncSeriesVisibility() {
  if (!chart)
    return
  series.value.forEach((item, index) => {
    chart.setSeries(index + 1, { show: item.visible }, false)
  })
}

function updateChart() {
  if (!chart) {
    createChart()
    return
  }

  if (chart.series.length !== series.value.length + 1 || series.value.some((item, index) => chart.series[index + 1]?.label !== item.name)) {
    createChart()
    return
  }

  chart.setData(chartData.value, autoScroll.value)
  syncSeriesVisibility()
}

function scheduleChartUpdate() {
  if (pendingUpdate)
    return
  pendingUpdate = true
  requestAnimationFrame(() => {
    pendingUpdate = false
    updateChart()
  })
}

function resizeChart() {
  if (!chart) {
    createChart()
    return
  }
  chart.setSize(chartSize())
}

function togglePaused() {
  paused.value = !paused.value
}

function clearPlotter() {
  plotter.clear()
  scheduleChartUpdate()
}

function toggleAutoScroll() {
  autoScroll.value = !autoScroll.value
  if (autoScroll.value)
    scheduleChartUpdate()
}

function toggleTimeMode() {
  if (source.value === 'replay')
    return
  timeMode.value = timeMode.value === 'absolute' ? 'relative' : 'absolute'
}

function isInsidePlot(event) {
  if (!chart)
    return false
  const rect = chart.rect
  return event.clientX >= rect.left
    && event.clientX <= rect.left + rect.width
    && event.clientY >= rect.top
    && event.clientY <= rect.top + rect.height
}

function onChartClick(event) {
  if (dragState?.hasDragged)
    return

  const rect = chartEl.value?.getBoundingClientRect()
  if (!rect)
    return

  const y = event.clientY - rect.top
  if (y >= rect.height - 36)
    toggleTimeMode()
}

function clampRange(min, max) {
  const xData = chartData.value[0]
  const dataMin = xData[0]
  const dataMax = xData[xData.length - 1]
  const dataSpan = dataMax - dataMin
  const rangeSpan = max - min
  if (!Number.isFinite(dataSpan) || dataSpan <= 0 || rangeSpan >= dataSpan) {
    return { min: dataMin, max: dataMax }
  }

  if (min < dataMin) {
    return {
      min: dataMin,
      max: dataMin + rangeSpan,
    }
  }
  if (max > dataMax) {
    return {
      min: dataMax - rangeSpan,
      max: dataMax,
    }
  }
  return { min, max }
}

function onChartWheel(event) {
  if (!chart || pointCount.value < 2)
    return

  const plotRect = chart.rect
  const mouseLeft = Math.min(Math.max(event.clientX - plotRect.left, 0), plotRect.width)
  const center = chart.posToVal(mouseLeft, 'x')
  const scale = chart.scales.x
  const currentMin = Number(scale.min)
  const currentMax = Number(scale.max)
  if (!Number.isFinite(center) || !Number.isFinite(currentMin) || !Number.isFinite(currentMax))
    return

  event.preventDefault()
  autoScroll.value = false

  const zoomFactor = event.deltaY < 0 ? 0.8 : 1.25
  const leftSpan = Math.max(center - currentMin, MIN_ZOOM_SPAN_SECONDS)
  const rightSpan = Math.max(currentMax - center, MIN_ZOOM_SPAN_SECONDS)
  let nextMin = center - leftSpan * zoomFactor
  let nextMax = center + rightSpan * zoomFactor

  const xData = chartData.value[0]
  const dataMin = xData[0]
  const dataMax = xData[xData.length - 1]
  const dataSpan = dataMax - dataMin
  if (event.deltaY > 0 && Number.isFinite(dataSpan) && dataSpan > 0) {
    if (nextMin < dataMin)
      nextMin = dataMin
    if (nextMax > dataMax)
      nextMax = dataMax
  }

  if (nextMax - nextMin < MIN_ZOOM_SPAN_SECONDS)
    return

  chart.setScale('x', { min: nextMin, max: nextMax })
}

function onChartMouseDown(event) {
  if (event.button !== 0 || !chart || pointCount.value < 2 || !isInsidePlot(event))
    return

  const scale = chart.scales.x
  const min = Number(scale.min)
  const max = Number(scale.max)
  if (!Number.isFinite(min) || !Number.isFinite(max))
    return

  event.preventDefault()
  autoScroll.value = false
  dragState = {
    startX: event.clientX,
    min,
    max,
    width: chart.rect.width,
    hasDragged: false,
  }
  dragging.value = true
  window.addEventListener('mousemove', onWindowMouseMove)
  window.addEventListener('mouseup', onWindowMouseUp)
}

function onWindowMouseMove(event) {
  if (!chart || !dragState)
    return

  const dx = event.clientX - dragState.startX
  if (Math.abs(dx) > 2)
    dragState.hasDragged = true

  const span = dragState.max - dragState.min
  const shift = -dx * span / Math.max(dragState.width, 1)
  const range = clampRange(dragState.min + shift, dragState.max + shift)
  chart.setScale('x', range)
}

function onWindowMouseUp() {
  window.removeEventListener('mousemove', onWindowMouseMove)
  window.removeEventListener('mouseup', onWindowMouseUp)
  dragging.value = false
  setTimeout(() => {
    dragState = null
  }, 0)
}

function onChartMouseMove(event) {
  if (!chart || !isInsidePlot(event)) {
    tooltip.value = null
    return
  }

  const rect = chartEl.value?.getBoundingClientRect()
  const plotRect = chart.rect
  const mouseLeft = event.clientX - plotRect.left
  const mouseTop = event.clientY - plotRect.top
  const index = chart.posToIdx(mouseLeft)
  const xData = chartData.value[0]
  if (index < 0 || index >= xData.length) {
    tooltip.value = null
    return
  }

  const pointLeft = chart.valToPos(xData[index], 'x')
  if (Math.abs(pointLeft - mouseLeft) > 12) {
    tooltip.value = null
    return
  }

  const values = []
  let nearPoint = false
  series.value.forEach((item) => {
    const value = item.values[index]
    if (value == null)
      return
    values.push({ name: item.name, value })
    if (!item.visible)
      return
    const pointTop = chart.valToPos(value, 'y')
    if (Math.abs(pointTop - mouseTop) <= 18)
      nearPoint = true
  })

  if (!nearPoint || !values.length) {
    tooltip.value = null
    return
  }

  const meta = pointMeta.value[index]
  tooltip.value = {
    left: event.clientX - rect.left + 12,
    top: event.clientY - rect.top + 12,
    receivedAt: meta?.relativeMs != null ? `轮次相对时间 ${(meta.relativeMs / 1000).toFixed(3)} s` : meta?.receivedAt ? formatDateTime(new Date(meta.receivedAt)) : '',
    rawData: meta?.rawData || '',
    values,
  }
}

function onChartMouseLeave() {
  tooltip.value = null
}

function toggleSeries(name) {
  plotter.toggleSeries(name)
  scheduleChartUpdate()
}

watch([revision, seriesSignature, autoScroll], scheduleChartUpdate)

watch(timeMode, () => {
  createChart()
})

onMounted(() => {
  nextTick(() => {
    createChart()
    resizeObserver = new ResizeObserver(resizeChart)
    if (chartEl.value)
      resizeObserver.observe(chartEl.value)
  })
})

onBeforeUnmount(() => {
  onWindowMouseUp()
  resizeObserver?.disconnect()
  destroyChart()
})
</script>

<template>
  <div class="h-full w-full flex flex-col bg-background">
    <div class="shrink-0 border-b px-3 py-2 flex flex-wrap items-center gap-2">
      <Button
        variant="outline"
        size="icon"
        class="size-8 cursor-pointer"
        :title="paused ? '继续绘图' : '暂停绘图'"
        @click="togglePaused"
      >
        <Play v-if="paused" class="size-4" />
        <Pause v-else class="size-4" />
      </Button>

      <Button
        variant="outline"
        size="icon"
        class="size-8 cursor-pointer"
        title="清空"
        @click="clearPlotter"
      >
        <Trash2 class="size-4" />
      </Button>

      <Button
        variant="outline"
        size="icon"
        class="size-8 cursor-pointer"
        :class="{ 'bg-accent text-accent-foreground': autoScroll }"
        title="自动滚动"
        @click="toggleAutoScroll"
      >
        <RotateCcw class="size-4" />
      </Button>

      <Button
        variant="outline"
        size="icon"
        class="size-8 cursor-pointer"
        :title="source === 'replay' ? '回放使用轮次相对时间' : timeModeTitle"
        :disabled="source === 'replay'"
        @click="toggleTimeMode"
      >
        <Clock v-if="timeMode === 'absolute'" class="size-4" />
        <Timer v-else class="size-4" />
      </Button>

      <Select v-model="maxPointsModel">
        <SelectTrigger class="h-8 w-28">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem
            v-for="option in PLOTTER_MAX_POINT_OPTIONS"
            :key="option"
            :value="String(option)"
          >
            {{ option }}
          </SelectItem>
        </SelectContent>
      </Select>

      <div class="ml-auto text-xs text-muted-foreground tabular-nums">
        {{ pointCount }} pts
      </div>
    </div>

    <div class="shrink-0 border-b px-3 py-2 grid gap-2 text-xs">
      <div class="flex flex-wrap items-center gap-2">
        <label>解析
          <select aria-label="曲线解析协议" :value="protocol" class="h-8 rounded border bg-background px-2" @change="plotter.setProtocol($event.target.value)">
            <option value="text">文本数字</option>
            <option value="justFloat">JustFloat</option>
          </select>
        </label>
        <label v-if="protocol === 'justFloat'">通道
          <select aria-label="曲线通道数" :value="channelCount" class="h-8 rounded border bg-background px-2" @change="plotter.setProtocol(protocol, Number($event.target.value))">
            <option :value="0">自动 1–32</option>
            <option v-for="count in 32" :key="count" :value="count">{{ count }}</option>
          </select>
        </label>
        <Button variant="outline" size="sm" :disabled="importing" @click="$refs.plotRecording.click()">
          导入曲线录制
        </Button>
        <input ref="plotRecording" type="file" accept=".json,.serialdiag.json" hidden @change="importRecording">
        <template v-if="source === 'replay'">
          <select aria-label="曲线录制轮次" :value="selectedTrial" class="h-8 rounded border bg-background px-2" @change="plotter.selectReplayTrial(Number($event.target.value))">
            <option v-for="trial in replayTrials" :key="trial.index" :value="trial.index">
              第 {{ trial.index + 1 }} 轮 · {{ trial.baudRate }} bps
            </option>
          </select>
          <Button variant="outline" size="sm" @click="plotter.startLive()">
            切回实时曲线
          </Button>
        </template>
      </div>
      <p role="status">
        {{ sourceLabel }} · {{ source === 'replay' ? '仅显示录制数据；横轴为本轮相对时间' : '等待当前已连接串口输入' }}<span v-if="protocol === 'justFloat'"> · 已解码 {{ decodedFrames }} 帧 / {{ detectedChannels }} 通道</span>
      </p>
      <p v-if="staticData">
        当前保留的数据各通道均为零，曲线重合为水平线；动态变化需改变板端输入验证。
      </p>
      <p v-if="invalidValues">
        {{ invalidValues }} 个 NaN / Inf 值以曲线缺口显示。
      </p>
      <p v-if="plotNotice || importError" class="text-destructive">
        {{ importError || plotNotice }}
      </p>
      <p class="text-muted-foreground">
        切换解析设置或来源会清空或重算曲线；回放按原分块时间即时绘制，最多保留 {{ maxPoints }} 点。
      </p>
    </div>

    <div class="relative flex-1 min-h-0">
      <div
        ref="chartEl"
        class="absolute inset-0 plotter-chart"
        :class="dragging ? 'cursor-grabbing' : 'cursor-grab'"
        :title="timeModeTitle"
        @click="onChartClick"
        @mousedown="onChartMouseDown"
        @mousemove="onChartMouseMove"
        @mouseleave="onChartMouseLeave"
        @wheel="onChartWheel"
      />
      <div
        v-if="tooltip"
        class="absolute z-10 max-w-70 rounded-md border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md pointer-events-none"
        :style="{ left: `${tooltip.left}px`, top: `${tooltip.top}px` }"
      >
        <div class="font-medium">
          {{ tooltip.receivedAt }}
        </div>
        <div class="mt-1 text-muted-foreground break-all">
          {{ tooltip.rawData }}
        </div>
        <div class="mt-2 grid gap-1">
          <div
            v-for="item in tooltip.values"
            :key="item.name"
            class="flex items-center justify-between gap-3 tabular-nums"
          >
            <span>{{ item.name }}</span>
            <span>{{ item.value }}</span>
          </div>
        </div>
      </div>
      <div
        v-if="!pointCount"
        class="absolute inset-0 flex flex-col items-center justify-center gap-3 text-base text-muted-foreground pointer-events-none"
      >
        <img
          src="/串口助手_64.png"
          alt=""
          aria-hidden="true"
          class="size-12 rounded-xl opacity-40 grayscale select-none"
          draggable="false"
        >
        <div class="text-lg text-foreground">
          等待数字数据...
        </div>
        <div class="text-sm leading-6 text-center">
          {{ protocol === 'justFloat' ? '等待至少 4 个完整的小端 Float32 帧，帧尾 00 00 80 7F。' : '每段串口数据识别为一组，格式可以是：' }}
        </div>
        <div v-if="protocol === 'text'" class="grid gap-1.5 text-sm font-mono text-left">
          <div>一个数： 12.3</div>
          <div>逗号分隔：1,2,3</div>
          <div>空格分隔：1 2 3</div>
          <div>键值对：temp:24 hum:63</div>
          <div>键值对：temp=24,hum=63</div>
        </div>
      </div>
    </div>

    <div
      v-if="series.length"
      class="shrink-0 border-t px-3 py-2 flex flex-wrap items-center gap-2"
    >
      <button
        v-for="(item, index) in series"
        :key="item.name"
        type="button"
        class="h-7 px-2 rounded-md border text-xs cursor-pointer flex items-center gap-1.5"
        :class="item.visible ? 'bg-background text-foreground' : 'bg-muted text-muted-foreground opacity-70'"
        @click="toggleSeries(item.name)"
      >
        <span
          class="size-2 rounded-full"
          :style="{ backgroundColor: item.visible ? chartColors()[index % chartColors().length] : 'var(--muted-foreground)' }"
        />
        <span>{{ item.name }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.plotter-chart :deep(.uplot) {
  width: 100%;
  height: 100%;
  color: var(--foreground);
  background: var(--background);
}

.plotter-chart :deep(.u-wrap) {
  width: 100%;
  height: 100%;
}

.plotter-chart :deep(.u-over),
.plotter-chart :deep(.u-under) {
  border-radius: var(--radius-sm);
}
</style>
