import { describe, expect, it } from 'vitest'
import { compareProjectFormat, compareRate, parseCubeProject, readCubeProject, wiringHint } from '../src/utils/cubeProject.js'

const config = 'Mcu.CPN=STM32F103C8T6\r\nPA9.Signal=USART1_TX\r\nPA3.Signal=USART2_RX\r\nUSART2.BaudRate=9600'
const code = [
  'huart1.Instance = USART1; huart1.Init.BaudRate = 115200U;',
  'huart2.Instance = USART2;',
  'HAL_UART_Transmit_DMA(&huart1, buf, n);',
  'HAL_UART_Receive_IT(&huart2, buf, n);',
  '/* HAL_UART_Transmit(&huart2, buf, n, 100); */',
].join('\n')

describe('cubeIDE source hints', () => {
  it('links HAL handles to the right pins and ignores commented calls', () => {
    const project = parseCubeProject('test.ioc', config, [code])
    expect(project.selected).toBe('USART1')
    const [tx, rx] = project.ports
    expect(tx.rate).toBe(115200)
    expect(wiringHint(tx)).toContain('PA9')
    expect(rx).toMatchObject({ receives: true, sends: false, rate: 9600 })
    expect(compareRate(tx, 9600)).toContain('实测匹配 9600')
    expect(compareRate(tx, 115200)).toContain('一致')
    expect(compareRate(tx, undefined)).toBe('')
  })

  it('leaves multiple senders and conflicting rates for the user to resolve', () => {
    const project = parseCubeProject('test.ioc', `${config}\nUSART1.BaudRate=57600`, [code, 'HAL_UART_Transmit(&huart2, b, n, 1);'])
    expect(project.selected).toBe('')
    expect(project.ports[0].rate).toBeNull()
  })

  it('refuses mixed workspaces', async () => {
    await expect(readCubeProject([{ name: 'a.ioc' }, { name: 'b.ioc' }])).rejects.toThrow('一个')
  })

  it.each([[8, 'EVEN', 7], [9, 'ODD', 8], [8, 'NONE', 8]])('converts %i-bit HAL word length with %s parity into %i data bits', (bits, parity, dataBits) => {
    const parsed = parseCubeProject('test.ioc', config, [code, `huart1.Init.WordLength=UART_WORDLENGTH_${bits}B; huart1.Init.Parity=UART_PARITY_${parity}; huart1.Init.StopBits=UART_STOPBITS_1; huart1.Init.HwFlowCtl=UART_HWCONTROL_NONE;`])
    const tx = parsed.ports[0]
    expect(tx.format).toMatchObject({ baudRate: 115200, wordLength: bits, dataBits, parity: parity.toLowerCase(), stopBits: 1, flowControl: 'none' })
    const comparison = compareProjectFormat(tx, { baudRate: 115200, dataBits, parity: parity.toLowerCase(), stopBits: 1, flowControl: 'none' })
    expect(comparison.every(row => row.status === '一致')).toBe(true)
    expect(comparison.find(row => row.key === 'dataBits').note).toContain('字长包含校验位')
  })

  it('retains ioc/source conflicts and expressions instead of inventing default settings', () => {
    const project = parseCubeProject('test.ioc', `${config}\nUSART1.Parity=PARITY_EVEN`, [code, 'huart1.Init.Parity=UART_PARITY_NONE;huart1.Init.StopBits=MY_STOPBITS;'])
    const port = project.ports[0]
    expect(port.format).toMatchObject({ parity: null, dataBits: null, stopBits: null, flowControl: null })
    const rows = compareProjectFormat(port, { baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 1, flowControl: 'none' })
    expect(rows.find(row => row.key === 'parity')).toMatchObject({ status: '配置冲突' })
    expect(rows.find(row => row.key === 'stopBits')).toMatchObject({ status: '待核对', evidence: '源码: MY_STOPBITS' })
    expect(rows.find(row => row.key === 'flowControl').evidence).toContain('不推断默认值')
  })

  it('recognizes ioc frame settings and flags unsupported browser configurations', () => {
    const project = parseCubeProject('test.ioc', `${config}\nUSART1.WordLength=WORDLENGTH_9B\nUSART1.Parity=PARITY_NONE\nUSART1.StopBits=STOPBITS_1_5\nUSART1.HwFlowCtl=HWCONTROL_RTS`, [code])
    const rows = compareProjectFormat(project.ports[0], { baudRate: 9600, dataBits: 8, parity: 'even', stopBits: 1, flowControl: 'hardware' })
    expect(rows.map(row => row.status)).toEqual(['不同', '浏览器不支持此配置', '不同', '浏览器不支持此配置', '浏览器不支持此配置'])
  })

  it('does not resolve a runtime macro even when another source uses a literal rate', () => {
    const port = parseCubeProject('test.ioc', config, [code, 'huart1.Init.BaudRate=UART_RATE;']).ports[0]
    expect(port.rate).toBeNull()
    expect(port.rates).toEqual([115200])
    expect(port.settings.baudRate.status).toBe('unknown')
  })
})
