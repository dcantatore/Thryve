import { useState } from 'react'
import { SegmentedControl } from '@/src/components/ds/forms'
import { WaterQualityHistory } from '@/src/components/Sensors/WaterQualityHistory'
import type { SensorId } from '@/src/hardware/contract'
import { trpc } from '@/src/utils/trpc'

const RANGES = [{ value: '24', label: '24h' }, { value: '168', label: '7d' }, { value: '720', label: '30d' }] as const
type Hours = typeof RANGES[number]['value']
/** The quantities charted, as on Sensors. */
const CHARTED: SensorId[] = ['ph', 'ec']
const EYEBROW = 'font-mono text-[11px] font-medium uppercase tracking-[0.1em] text-fg-3'

/**
 * pH and EC over time on the Water page, with the light's hours and the pump's
 * runs behind them: where watering is looked at, what it did to the water
 * belongs. Only for quantities an external source has posted (ADR 0033), by
 * the rule Sensors charts them by; nothing at all when there are none.
 */
export function WaterQuality() {
  const devices = trpc.devices.list.useQuery().data
  const external = trpc.externalSources.list.useQuery().data
  const [hours, setHours] = useState<Hours>('24')
  // The unit's own probe wins a quantity, and a source's history outlasts its token and its last reading.
  const own = (id: SensorId) => devices?.sensors.some(d => d.status === 'ready' && d.ids.includes(id))
  const ids = devices ? CHARTED.filter(id => !own(id) && external?.some(s => s.sensors.includes(id))) : []
  if (ids.length === 0) return null
  return (
    <div className="flex flex-col gap-2.5" data-testid="water-quality">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className={EYEBROW}>Water quality</h2>
        <SegmentedControl size="sm" ariaLabel="Water quality range" value={hours} options={RANGES} onChange={setHours} className="font-mono" />
      </div>
      <WaterQualityHistory ids={ids} hours={Number(hours)} />
    </div>
  )
}
