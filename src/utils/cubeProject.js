const FIELD_LABELS = { baudRate: '波特率', wordLength: 'HAL 字长', parity: '校验位', stopBits: '停止位', flowControl: '流控' }

function settingValue(key, raw) {
  if (key === 'baudRate') {
    const value = Number.parseInt(raw)
    return /^\d+[ul]*$/i.test(raw) && Number.isSafeInteger(value) && value > 0 ? value : null
  }
  const token = raw.replace(/^(?:UART|USART)_/, '')
  if (key === 'wordLength')
    return /^WORDLENGTH_[789]B$/.test(token) ? Number(token.match(/\d/)[0]) : null
  if (key === 'parity')
    return ({ PARITY_NONE: 'none', PARITY_EVEN: 'even', PARITY_ODD: 'odd' })[token] ?? null
  if (key === 'stopBits')
    return ({ STOPBITS_0_5: 0.5, STOPBITS_1: 1, STOPBITS_1_5: 1.5, STOPBITS_2: 2 })[token] ?? null
  return ({ HWCONTROL_NONE: 'none', HWCONTROL_RTS_CTS: 'hardware', HWCONTROL_RTS: 'rts', HWCONTROL_CTS: 'cts' })[token] ?? null
}

function resolveSetting(entries = []) {
  const values = [...new Set(entries.map(entry => entry.value).filter(value => value !== null))]
  const status = values.length > 1 ? 'conflict' : !entries.length || entries.some(entry => entry.value === null) ? 'unknown' : 'known'
  return { value: status === 'known' ? values[0] : null, status, entries }
}

// Recognize CubeMX pin assignments and common HAL initialization statements.
// A transmit call is a source hint. Only a serial capture can verify live output.
export function parseCubeProject(name, configuration, sources) {
  const settings = new Map()
  const ports = new Map()
  function portFor(id) {
    if (!ports.has(id))
      ports.set(id, { id, tx: '', rx: '', rates: new Set(), sends: false, receives: false, settings: {} })
    return ports.get(id)
  }
  function addSetting(port, key, raw, source) {
    if (!port)
      return
    const value = settingValue(key, raw)
    const entries = port.settings[key] ||= []
    entries.push({ raw, value, source })
    if (key === 'baudRate' && value !== null)
      port.rates.add(value)
  }
  for (const line of configuration.split(/\r?\n/)) {
    const separator = line.indexOf('=')
    if (separator < 0)
      continue
    const key = line.slice(0, separator).trim()
    const value = line.slice(separator + 1).trim()
    settings.set(key, value)
    const pin = key.match(/^(P[A-Z]\d+)(?:-[\w-]+)?\.Signal$/i)
    const signal = value.match(/^((?:USART|UART|LPUART)\d+)_(TX|RX)$/i)
    if (pin && signal)
      portFor(signal[1].toUpperCase())[signal[2].toLowerCase()] = pin[1].toUpperCase()
  }
  const code = sources.join('\n').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ')
  const handles = new Map()
  for (const [, handle, id] of code.matchAll(/\b(\w+)\s*\.\s*Instance\s*=\s*((?:USART|UART|LPUART)\d+)\s*;/g))
    handles.set(handle, portFor(id))
  const fields = { BaudRate: 'baudRate', WordLength: 'wordLength', Parity: 'parity', StopBits: 'stopBits', HwFlowCtl: 'flowControl' }
  for (const [, handle, field, raw] of code.matchAll(/\b(\w+)\s*\.\s*Init\s*\.\s*(BaudRate|WordLength|Parity|StopBits|HwFlowCtl)\s*=([^;]+);/g))
    addSetting(handles.get(handle), fields[field], raw.trim(), '源码')
  for (const [, action, handle] of code.matchAll(/\bHAL_(?:UART|USART)_(Transmit|Receive)(?:_IT|_DMA)?\s*\(\s*&\s*(\w+)\s*,/g)) {
    const port = handles.get(handle)
    if (port)
      port[action === 'Transmit' ? 'sends' : 'receives'] = true
  }
  const list = Array.from(ports.values(), (port) => {
    for (const [field, key] of Object.entries({ ...fields, HardwareFlowControl: 'flowControl' })) {
      const raw = settings.get(`${port.id}.${field}`)
      if (raw !== undefined)
        addSetting(port, key, raw, '.ioc')
    }
    const rates = [...port.rates].filter(rate => Number.isSafeInteger(rate) && rate > 0)
    const resolved = Object.fromEntries(Object.keys(FIELD_LABELS).map(key => [key, resolveSetting(port.settings[key])]))
    const format = Object.fromEntries(Object.entries(resolved).map(([key, setting]) => [key, setting.value]))
    format.dataBits = format.wordLength !== null && format.parity !== null ? format.wordLength - (format.parity === 'none' ? 0 : 1) : null
    return { ...port, settings: resolved, format, rates, rate: resolved.baudRate.value }
  })
  if (!list.length)
    throw new Error('工程中未识别到 UART 或 USART，请检查所选目录和 .ioc 配置。')
  const senders = list.filter(port => port.sends)
  const selected = senders.length === 1 ? senders[0].id : list.length === 1 ? list[0].id : ''
  return { name, chip: settings.get('Mcu.CPN') || settings.get('Mcu.Name') || '', ports: list, selected }
}

export async function readCubeProject(files) {
  const configs = files.filter(file => /\.ioc$/i.test(file.name))
  if (configs.length !== 1)
    throw new Error('请选择只包含一个 .ioc 文件的 CubeIDE 工程目录。')
  const config = configs[0]
  const root = config.webkitRelativePath.slice(0, -config.name.length)
  const sources = files.filter(file => file.webkitRelativePath.startsWith(root)
    && /^(?:Core\/)?Src\/.*\.c$/i.test(file.webkitRelativePath.slice(root.length)))
  const contents = await Promise.all(sources.map(file => file.text()))
  return parseCubeProject(config.name, await config.text(), contents)
}

export function describePort(port) {
  const parts = [port.id]
  if (port.tx)
    parts.push(`TX ${port.tx}`)
  if (port.rx)
    parts.push(`RX ${port.rx}`)
  if (port.rate)
    parts.push(`${port.rate} bps`)
  else if (port.rates.length)
    parts.push(`多个速率 ${port.rates.join(' / ')}，请核对初始化`)
  else
    parts.push('速率待核对')
  if (port.format) {
    if (port.format.dataBits !== null)
      parts.push(`${port.format.dataBits} 数据位 / ${port.format.parity} 校验`)
    if (port.format.stopBits !== null)
      parts.push(`${port.format.stopBits} 停止位`)
    if (port.format.flowControl !== null)
      parts.push(`流控 ${port.format.flowControl}`)
  }
  if (port.sends)
    parts.push('源码含发送调用')
  if (port.receives)
    parts.push('源码含接收调用')
  return parts.join(' · ')
}

export function wiringHint(port) {
  if (!port.tx)
    return '请在工程中核对该串口的 TX 引脚。'
  return `读取板端输出时，${port.tx}（TX）接 USB 转串口模块的 RXD，双方 GND 相连。开发板已独立供电时，模块电源脚留空。`
}

export function compareRate(port, measured) {
  if (!port?.rate || !measured)
    return ''
  if (port.rate === measured)
    return `${port.id} 的工程波特率与实测一致。`
  return `${port.id} 在工程中为 ${port.rate} bps，实测匹配 ${measured} bps。请核对所接串口、板上固件版本及运行时配置。`
}

export function compareProjectFormat(port, current) {
  if (!port?.settings)
    return []
  return ['baudRate', 'dataBits', 'parity', 'stopBits', 'flowControl'].map((key) => {
    const settings = key === 'dataBits' ? [port.settings.wordLength, port.settings.parity] : [port.settings[key]]
    const expected = port.format[key]
    const entries = settings.flatMap(setting => setting.entries)
    const conflict = settings.some(setting => setting.status === 'conflict')
    const supported = key === 'dataBits' ? [7, 8].includes(expected) : key === 'stopBits' ? [1, 2].includes(expected) : key === 'flowControl' ? ['none', 'hardware'].includes(expected) : true
    const note = key === 'dataBits' ? 'HAL 字长包含校验位；有效数据位按字长减去校验位计算。' : ''
    return {
      key,
      label: key === 'dataBits' ? '有效数据位' : FIELD_LABELS[key],
      expected,
      current: current[key],
      status: conflict ? '配置冲突' : expected === null ? '待核对' : !supported ? '浏览器不支持此配置' : expected === current[key] ? '一致' : '不同',
      evidence: entries.map(entry => `${entry.source}: ${entry.raw}`).join(' / ') || '未识别到明确配置，不推断默认值。',
      note,
    }
  })
}
