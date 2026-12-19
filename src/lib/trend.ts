import type { SensorId } from '@/src/hardware/contract'

export type Trend = 'rising' | 'falling' | 'steady'

/** How much a reading has to move over the window before it counts as moving; the sensors box judges by the same. */
export const TREND_BAND: Partial<Record<SensorId, number>> = { ph: 0.05, ec: 0.025, water_temp: 0.5 }
/** The window the trend is taken over, and the least of it that has to hold readings. */
export const TREND_HOURS = 1
const MIN_SPAN_MS = 15 * 60_000

/** Which way a quantity went between the first and last of `points` (oldest first); null with under 15 minutes of them or no band for it. */
export function trendOf(points: ReadonlyArray<{ ts: string, value: number }> | undefined, band: number | undefined): Trend | null {
  const first = points?.[0]
  const last = points?.[points.length - 1]
  if (!first || !last || band === undefined) return null
  if (Date.parse(last.ts) - Date.parse(first.ts) < MIN_SPAN_MS) return null
  const change = last.value - first.value
  if (Math.abs(change) < band) return 'steady'
  return change > 0 ? 'rising' : 'falling'
}
