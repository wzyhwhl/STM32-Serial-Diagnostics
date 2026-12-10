import { isRef, watch } from 'vue'
import { usePlotterStore } from '@/store/usePlotterStore'

export function connectPlotterData(serial, plotter = usePlotterStore()) {
  if (!serial?.onPlotterData)
    return () => {}

  const stop = isRef(serial.connected) ? watch(serial.connected, () => plotter.resetLiveStream?.(), { flush: 'sync' }) : () => {}
  const unsubscribe = serial.onPlotterData(({ dataBuffer, time, flush }) => {
    plotter.appendChunk(dataBuffer, time, { flush })
  }) || (() => {})
  return () => {
    stop()
    unsubscribe()
  }
}
