import { compareProjectFormat, compareRate } from './cubeProject.js'

export const DIAGNOSTICS_VERSION = 'v9.0.0'
export const OUTCOMES = {
  match: '收到预期文本',
  justFloat: '检出连续 JustFloat 帧',
  text: '收到可读文本',
  raw: '收到原始数据',
  silent: '本轮未收到数据',
  openError: '打开失败',
  readError: '读取异常',
  closeError: '关闭失败',
}
export const RUN_STATES = { running: '检测中', completed: '已结束', stopped: '已停止（结果不完整）', failed: '检测异常', cancelled: '未选择端口' }

export function formatDiagnosticTime(value) {
  const date = new Date(value)
  if (!value || !Number.isFinite(date.getTime()))
    return '—'
  const parts = Object.fromEntries(new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date).map(part => [part.type, part.value]))
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}.${String(date.getUTCMilliseconds()).padStart(3, '0')}（北京时间 UTC+08:00）`
}

export function projectConfigurationComparison(run) {
  if (run?.source === 'replay')
    return run.projectComparison || []
  if (!run?.port)
    return []
  const match = run.results.find(row => ['justFloat', 'match'].includes(row.kind))
  return compareProjectFormat(run.port, { ...run.format, baudRate: match?.baudRate ?? run.format.baudRate })
}

export function representativeResult(run) {
  const rows = run?.results ?? []
  return rows.find(row => ['justFloat', 'match'].includes(row.kind))
    ?? rows.reduce((best, row) => !best || (row.received ?? 0) > (best.received ?? 0) ? row : best, null)
}

export function resultEvidence(row) {
  if (!row)
    return '尚无采样结果'
  if (row.kind === 'justFloat')
    return `${row.baudRate} bps · ${row.channelCount} 通道 · ${row.frameBytes} 字节/帧 · 最长连续 ${row.justFloatFrames} 帧`
  return `${row.baudRate} bps · ${OUTCOMES[row.kind]} · ${row.received ?? 0} 字节`
}

export function diagnosticAdvice(run) {
  if (!run || run.status === 'running')
    return []
  const rows = run.results
  const advice = []
  if (run.source === 'replay') {
    advice.push({ observation: '当前为离线回放，识别结果由保存的字节重新计算，没有访问串口。', cause: `原始采集方式：${run.sourceAcquisition}；原始状态：${RUN_STATES[run.sourceStatus] || run.sourceStatus}。${run.recordingTruncated ? '录制不完整，统计仅覆盖保存的数据。' : '按录制分块和时间重算，不能代表新的实机测试。'}`, next: '可调整文本或通道数后重新分析；验证当前开发板时执行实时检测。' })
  }
  if (run.status === 'stopped') {
    advice.push({ observation: '本次检测已手动停止，未完成所有采样。', cause: '现有记录仅反映已完成的轮次。', next: '保持板端持续发送，点击「复测并对比」完成一次检测。' })
  }
  const errorKinds = ['openError', 'readError', 'closeError']
  const failure = rows.find(row => errorKinds.includes(row.kind))
    ?? (run.source === 'replay' ? rows.find(row => errorKinds.includes(row.sourceOutcome)) : undefined)
  if (failure || run.status === 'failed') {
    const kind = errorKinds.includes(failure?.kind) ? failure.kind : failure?.sourceOutcome
    const opening = kind === 'openError'
    advice.push({ observation: failure ? `${run.source === 'replay' ? '原始采集记录：' : ''}${failure.baudRate} bps ${OUTCOMES[kind]}：${failure.detail || failure.sourceDetail || ''}` : run.error, cause: opening ? '端口可能被其他程序占用、设备不可用，或驱动不支持该配置。' : '接收流或端口操作中断，可能与拔线、设备复位或驱动状态有关。', next: run.source === 'replay' ? '此错误来自原始采集，不能用缺失的录制字节推断当前接线；重新实机检测后确认。' : opening ? '关闭其他串口工具，确认设备和串口参数后复测。' : '检查 USB 连接，重新选择设备并复测；保留错误原文。' })
  }
  const match = rows.find(row => ['justFloat', 'match'].includes(row.kind))
  if (match) {
    const next = run.source === 'replay' ? '核对录制来源和固件格式；需要确认当前设备时执行实时检测。' : run.acquisition === '当前连接采样' ? '保持当前连接，观察数据是否持续，并改变已知输入核对通道变化。' : compareRate(run.port, match.baudRate) || '使用该波特率连接，观察数据是否持续，并与固件输出核对。'
    advice.push({ observation: resultEvidence(match), cause: match.kind === 'justFloat' ? '识别依据为至少 4 个完整帧的固定间隔帧尾 00 00 80 7F。结构匹配仍需结合固件确认协议。' : '接收流包含本次指定的 UTF-8 文本。', next })
    if (match.nonFiniteChannels?.length) {
      advice.push({ observation: `最近一帧 ${match.nonFiniteChannels.map(i => `CH${i}`).join('、')} 含 NaN 或 Inf。`, cause: '可能是固件计算结果异常，也可能是通道数或帧边界推断不符。', next: '手动指定固件通道数复测，并核对对应变量。' })
    }
    if (match.unchangedFrames >= 10) {
      advice.push({ observation: `最近 ${match.unchangedFrames} 个已识别帧的通道值相同。`, cause: '可能是正常静态输入，也可能是上游数据没有更新。', next: '改变传感器或摇杆输入后复测，查看通道值是否变化。' })
    }
  }
  else if (rows.length && !failure) {
    const received = rows.reduce((sum, row) => sum + (row.received ?? 0), 0)
    if (!received) {
      advice.push({ observation: '已完成的采样轮次均未收到字节。', cause: '可能接错 TX 引脚、未共地、固件未发送，或采样窗口错过输出；仅凭静默无法确定原因。', next: run.wiring || '确认板端 TX 接模块 RXD、GND 共地，并让固件在采样期间持续发送后复测。' })
    }
    else {
      advice.push({ observation: `收到 ${received} 字节，但未满足本次文本或 JustFloat 识别条件。`, cause: rows.some(row => row.kind === 'text') ? '存在可读文本，但可能与预期文本不一致。' : '可能使用其他协议、帧格式或编码，也可能采样太短。', next: run.mode === 'justFloat' ? '核对固件的通道数、帧尾及小端浮点格式，手动指定通道数并延长采样后复测。' : '填写固件实际发送的固定文本，或选择 JustFloat 并核对通道数后复测。' })
    }
  }
  if (run.status === 'cancelled')
    advice.push({ observation: '尚未选择可采样的端口。', cause: '本次没有执行串口采样。', next: '点击「开始检测」，选择开发板对应的 USB 串口。' })
  return advice
}

function frameFormat(run) {
  const f = run.format
  return `${f.dataBits} 数据位 / ${f.parity} 校验 / ${f.stopBits} 停止位 / 流控 ${f.flowControl}`
}

export function compareDiagnosticRuns(previous, current) {
  if (!previous || !current || current.status === 'running')
    return null
  const notes = []
  if (previous.source === 'replay' || current.source === 'replay')
    notes.push('对比包含离线回放，不能当作两次新的实机测试。')
  if (!previous.deviceKey || previous.deviceKey !== current.deviceKey)
    notes.push('端口不同或设备身份未确认；VID/PID 相同也不能证明是同一块板。')
  for (const [key, label] of Object.entries({ dataBits: '数据位', parity: '校验位', stopBits: '停止位', flowControl: '流控' })) {
    if (previous.format[key] !== current.format[key])
      notes.push(`${label}：${previous.format[key]} → ${current.format[key]}`)
  }
  for (const [key, label] of Object.entries({ mode: '检测方式', expected: '预期文本', channelCount: '指定通道数', acquisition: '采样方式' })) {
    if (previous[key] !== current[key])
      notes.push(`${label}：${String(previous[key])} → ${String(current[key])}`)
  }
  if (previous.durationMs !== current.durationMs)
    notes.push(`采样时长：${previous.durationMs / 1000} 秒 → ${current.durationMs / 1000} 秒`)
  if (JSON.stringify(previous.rates) !== JSON.stringify(current.rates))
    notes.push(`候选波特率：${previous.rates.join(' / ')} → ${current.rates.join(' / ')}`)
  if (JSON.stringify(previous.projectDetails) !== JSON.stringify(current.projectDetails))
    notes.push('导入工程或所选板端串口已改变。')
  if (previous.status !== 'completed' || current.status !== 'completed')
    notes.push('至少一次检测未正常结束，结果可能不完整。')
  const before = representativeResult(previous)
  const after = representativeResult(current)
  const metrics = row => row?.kind === 'justFloat' ? `${row.justFloatTotalFrames} 帧 / ${row.justFloatFps.toFixed(1)} 帧/秒（采样平均）` : '—'
  return {
    notes,
    rows: [
      { label: '时间', before: formatDiagnosticTime(previous.startedAt), after: formatDiagnosticTime(current.startedAt) },
      { label: '状态', before: RUN_STATES[previous.status], after: RUN_STATES[current.status] },
      { label: '识别结果', before: resultEvidence(before), after: resultEvidence(after) },
      { label: '有效帧', before: metrics(before), after: metrics(after) },
      { label: '最近通道值', before: before?.channels?.map(formatChannel).join(' / ') || '—', after: after?.channels?.map(formatChannel).join(' / ') || '—' },
    ],
  }
}

export function formatChannel(value) {
  return Number.isFinite(value) ? String(Number(value.toPrecision(6))) : String(value)
}

function reportRun(run, label) {
  return [
    label,
    `数据来源：${run.source === 'replay' ? '离线回放（非新实测）' : '实时串口采集'}`,
    `开始：${formatDiagnosticTime(run.startedAt)}；结束：${formatDiagnosticTime(run.endedAt)}；状态：${RUN_STATES[run.status]}`,
    `带时区原始时间：${run.startedAt} → ${run.endedAt || '—'}`,
    run.source === 'replay' ? `回放分析时间：${formatDiagnosticTime(run.replayedAt)}；原始采集方式：${run.sourceAcquisition}；原始状态：${RUN_STATES[run.sourceStatus]}；${run.sourceError || ''}` : '',
    `设备：${run.deviceLabel || '未选择'}；端口标识：${run.deviceKey || '未知（仅本页会话内标识）'}`,
    ...run.projectDetails,
    ...projectConfigurationComparison(run).map(row => `工程对照 ${row.label}：工程 ${row.expected ?? '未知'} / 采样设置 ${row.current} / ${row.status}；依据 ${row.evidence} ${row.note}`),
    `方式：${run.acquisition}；检测：${run.mode}；预期文本：${JSON.stringify(run.expected)}；JustFloat 通道：${run.channelCount || '自动 1–32'}`,
    `${frameFormat(run)}；每轮 ${run.durationMs / 1000} 秒；候选波特率：${run.rates.join(' / ')}`,
    run.error || '',
    ...diagnosticAdvice(run).flatMap(item => [`观察：${item.observation}`, `可能原因/依据：${item.cause}`, `下一步：${item.next}`]),
    ...run.results.flatMap(row => [
      '',
      resultEvidence(row),
      `采样 ${((row.durationMs ?? 0) / 1000).toFixed(3)} 秒；接收 ${row.received ?? 0} 字节`,
      row.kind === 'justFloat' ? `累计有效 ${row.justFloatTotalFrames} 帧；采样平均 ${row.justFloatFps.toFixed(1)} 帧/秒；最后有效帧距采样结束 ${row.lastFrameAgeMs.toFixed(0)} ms` : '',
      row.channels?.map((v, i) => `CH${i} = ${String(v)}`).join('  ') || '',
      row.detail || '',
      row.text || '',
      row.hex ? `HEX 预览：${row.hex}` : '',
      row.truncated ? '字节样本超过 16 KiB；文本/HEX 仅为预览，完整原始数据未写入报告。' : '文本/HEX 仅为有限预览。',
      row.recording ? `独立录制：${row.recording.recordedBytes} / ${row.recording.received} 字节，${row.recording.truncated ? '已达上限或不完整' : '完整'}；原始字节需另存录制 JSON。` : '',
      run.source === 'replay' ? `录制原接收 ${row.sourceReceived} 字节；原结果 ${OUTCOMES[row.sourceOutcome]}；${row.recordingTruncated ? '录制不完整，仅重算保存的字节' : '录制完整'}；${row.sourceDetail || ''}` : '',
    ]),
  ].join('\r\n')
}

export function buildDiagnosticReport(current, previous) {
  const comparison = compareDiagnosticRuns(previous, current)
  return [
    `STM32 串口自动检测报告 ${DIAGNOSTICS_VERSION}`,
    '本报告是串口采样与工程静态解析的记录，不代表真实开发板测试已通过。',
    reportRun(current, '本次检测'),
    ...(previous ? ['', reportRun(previous, '上次检测')] : []),
    ...(comparison ? ['', '复测对比', ...comparison.notes, ...comparison.rows.map(row => `${row.label}：${row.before} → ${row.after}`)] : []),
  ].join('\r\n')
}
