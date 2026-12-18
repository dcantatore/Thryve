import { useNow } from '@/src/components/System/useNow'
import type { Reading, SensorId } from '@/src/hardware/contract'
import { cn } from '@/lib/utils'
import { secondsAgo } from '@/src/lib/timeAgo'
import { trpc } from '@/src/utils/trpc'

/** hald's default `telemetry_interval_s`, which it doesn't report. */
const TELEMETRY_MS = 10_000
/** Three ticks missed. One late tick on a busy single core is not news. */
export const STALE_AFTER_MS = 3 * TELEMETRY_MS
const CLOCK_MS = 10 * 60_000

type Readings = ReadonlyArray<Pick<Reading, 'ts' | 'quality'> | undefined>

const held = (readings: Readings) => readings.filter(r => !!r)

/** How long readings may go quiet: one limit for all of them, or one each, in their order. */
type StaleAfter = number | readonly number[]

/** Whether readings shown together can't be trusted: any gone quiet by its own limit or marked stale by hald, else any suspect. */
export function readingFlag(readings: Readings, now: number, staleAfterMs: StaleAfter = STALE_AFTER_MS): 'stale' | 'suspect' | null {
  const limit = (i: number) => (typeof staleAfterMs === 'number' ? staleAfterMs : staleAfterMs[i] ?? STALE_AFTER_MS)
  if (readings.some((r, i) => r && (now - Date.parse(r.ts) > limit(i) || r.quality === 'stale'))) return 'stale'
  if (readings.some(r => r?.quality === 'suspect')) return 'suspect'
  return null
}

/** What to say about readings shown together: the oldest's age, and whether any can't be trusted. */
export function readingAge(readings: Readings, now: number, staleAfterMs: StaleAfter = STALE_AFTER_MS): { text: string, warn: boolean } {
  const shown = held(readings)
  if (!shown.length) return { text: 'no reading', warn: false }
  const updated = `updated ${secondsAgo(Math.min(...shown.map(r => Date.parse(r.ts))), now)}`
  const flag = readingFlag(readings, now, staleAfterMs)
  return flag ? { text: `${flag} · ${updated}`, warn: true } : { text: updated, warn: false }
}

/** When the newest reading came in, amber once even that one has gone quiet; null with none to date. */
export function lastUpdate(readings: Readings, now: number): { text: string, warn: boolean } | null {
  const shown = held(readings)
  if (!shown.length) return null
  const newest = Math.max(...shown.map(r => Date.parse(r.ts)))
  return { text: `updated ${secondsAgo(newest, now)}`, warn: now - newest > STALE_AFTER_MS }
}

/**
 * How far the unit's clock runs ahead of this browser's. Readings are stamped by
 * the unit, which has no battery clock and may have no internet to set it by,
 * so comparing them to the browser's time alone could mark every reading stale.
 * This is core's clock and the stamps are hald's, one clock on the supported
 * single-Pi install. With hald on another host, ages are off by the difference
 * between the two; fixing that means core stamping each reading as it arrives,
 * a change to the shared contract.
 */
function useUnitClockOffset(): number {
  const unit = trpc.system.healthcheck.useQuery(undefined, { staleTime: CLOCK_MS, refetchInterval: CLOCK_MS })
  return unit.data ? Date.parse(unit.data.ts) - unit.dataUpdatedAt : 0
}

/** The time by the unit's clock, re-read every second. */
export function useUnitNow(): number {
  const now = useNow(1000)
  return now + useUnitClockOffset()
}

/**
 * How long a quantity's reading may go without a newer one before it is stale.
 * A source off the unit (ADR 0033) reads at its own pace, and core drops its
 * reading once that pace makes it old, so until then it is current. A probe
 * on the unit wins its quantity, and a source that posted it before goes on
 * owning it: the probe's reading is held to hald's pace, not the source's.
 */
export function useStaleAfter(): (id: SensorId) => number {
  const sources = trpc.externalSources.list.useQuery().data ?? []
  const own = trpc.devices.list.useQuery().data?.sensors ?? []
  return (id) => {
    if (own.some(d => d.status === 'ready' && d.ids.includes(id))) return STALE_AFTER_MS
    return Math.max(STALE_AFTER_MS, ...sources.filter(s => !s.revokedAt && s.sensors.includes(id)).map(s => s.freshS * 1000))
  }
}

/** "updated 8s ago", amber once stale or suspect. It ticks alone, so the page around it doesn't re-render. */
export function ReadingAge({ readings, staleAfterMs, className }: { readings: Readings, staleAfterMs?: StaleAfter, className?: string }) {
  const { text, warn } = readingAge(readings, useUnitNow(), staleAfterMs)
  return <span data-testid="reading-age" className={cn('font-mono text-[10px]', warn ? 'text-warn' : 'text-fg-3', className)}>{text}</span>
}

/** An amber "stale" or "suspect" on readings that can't be trusted, and nothing while they're fresh. */
export function ReadingFlag({ readings, staleAfterMs, className }: { readings: Readings, staleAfterMs?: StaleAfter, className?: string }) {
  const flag = readingFlag(readings, useUnitNow(), staleAfterMs)
  return flag && <span data-testid="reading-flag" className={cn('font-mono text-[10px] text-warn', className)}>{flag}</span>
}

/** One "updated 4s ago" for a group of readings, going by the newest; nothing until there is one. */
export function ReadingsUpdated({ readings, className }: { readings: Readings, className?: string }) {
  const update = lastUpdate(readings, useUnitNow())
  return update && <span data-testid="readings-updated" className={cn('font-mono text-[10px]', update.warn ? 'text-warn' : 'text-fg-3', className)}>{update.text}</span>
}
