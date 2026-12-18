import type { inferRouterOutputs } from '@trpc/server'
import { InlineError, Skeleton } from '@/src/components/ds/core'
import { fmtDay, fmtTime } from '@/src/components/charts/format'
import { TimeChart } from '@/src/components/charts/TimeChart'
import type { SensorId } from '@/src/hardware/contract'
import { SENSOR_META, withUnit } from '@/src/lib/sensorMeta'
import { fmtStamp } from '@/src/lib/timeAgo'
import type { AppRouter } from '@/src/server/routers/app'
import { trpc } from '@/src/utils/trpc'

type Events = inferRouterOutputs<AppRouter>['telemetry']['events']
export type PodEvent = Events['events'][number]

/** A stretch of the chart to shade, in epoch ms. */
export interface Band { from: number, to: number, className: string }

/** Gaps and bands under this share of the window are too narrow to see: the first are closed, the second dropped. */
const MIN_SHARE = 0.004
/** The light as a band the height of the plot, fainter when dimmed; the pump as a strip along its floor, never under 3 px wide. */
const LIGHT = ['bg-light/[0.07]', 'bg-light/[0.12]', 'bg-light/[0.18]'] as const
const PUMP = 'top-auto bottom-0 h-2 min-w-[3px] rounded-sm bg-chart-water/80'
/** The units readings are stored in (ADR 0033). */
const UNIT: Partial<Record<SensorId, string>> = { ph: 'pH', ec: 'mS/cm' }
/** `--chart-ec` has no value in the stylesheet yet; until it has one, EC takes the other water-quality colour. */
const COLOR: Partial<Record<SensorId, string>> = { ec: 'var(--chart-ec, var(--chart-phv))' }
const round = (v: number) => Math.round(v * 100) / 100

const lightClass = (level: number | undefined) => LIGHT[level === undefined || level >= 0.67 ? 2 : level >= 0.34 ? 1 : 0]

/**
 * Light and pump events as bands for a chart from `from` to `to` (epoch ms):
 * clipped to it, one still going ended at `now`, neighbours of one look joined
 * across a gap too narrow to see, and light bands too narrow to see dropped, so
 * a week reads as days and nights and not as every step of every sunrise.
 */
export function shading(events: PodEvent[], from: number, to: number, now: number): Band[] {
  const min = (to - from) * MIN_SHARE
  const out: Band[] = []
  for (const kind of ['light', 'pump']) {
    const bands: Band[] = []
    for (const e of events) {
      if (e.kind !== kind) continue
      const b = { from: Math.max(from, Date.parse(e.start)), to: Math.min(to, e.end === null ? now : Date.parse(e.end)), className: kind === 'light' ? lightClass(e.level) : PUMP }
      if (b.to <= b.from) continue
      const prev = bands.at(-1)
      if (prev && prev.className === b.className && b.from - prev.to <= min) prev.to = b.to
      else bands.push(b)
    }
    out.push(...bands.filter(b => kind === 'pump' || b.to - b.from >= min))
  }
  return out
}

/**
 * pH and EC from an external source (ADR 0033) over time, with when the light
 * was on and the pump ran shaded behind them (ADR 0034). `ids` are the
 * quantities to chart; the shading is left out where there is none to show.
 */
export function WaterQualityHistory({ ids, hours }: { ids: SensorId[], hours: number }) {
  // The same requests as the tiles, so they share one fetch each.
  const histories = trpc.useQueries(t => ids.map(sensor => t.telemetry.history({ sensor, hours, maxPoints: hours <= 24 ? 144 : 336 }, { refetchInterval: 60_000 })))
  const events = trpc.telemetry.events.useQuery({ hours }, { refetchInterval: 60_000 })
  const ev = events.data
  const from = ev ? Date.parse(ev.from) : 0
  const to = ev ? Date.parse(ev.to) : 0
  const bands = ev ? shading(ev.events, from, to, to) : []
  const lit = bands.some(b => b.className !== PUMP)
  const pumped = bands.some(b => b.className === PUMP)
  // Before the light's record begins, an unshaded chart doesn't mean the light was off.
  const lightNote = !ev
    ? null
    : ev.lightSince === null
      ? 'Light times will show here once the unit has recorded some.'
      : Date.parse(ev.lightSince) > from ? `Light times are recorded from ${fmtStamp(ev.lightSince)}.` : null
  return (
    <section className="flex flex-col gap-4 rounded-[14px] border border-line bg-surface p-4 sm:p-5" aria-label="Water quality over time">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1.5">
        <h2 className="text-[15px] font-medium">Water quality over time</h2>
        {(lit || pumped) && (
          <div className="flex flex-wrap gap-x-3.5 gap-y-1 text-[11px] text-fg-2" aria-label="Shading">
            {lit && (
              <span className="flex items-center gap-1.5">
                <span className="inline-block h-3 w-3.5 rounded-[3px] border border-light/40 bg-light/[0.18]" />
                Light on
              </span>
            )}
            {pumped && (
              <span className="flex items-center gap-1.5">
                <span className="inline-block h-2 w-3.5 rounded-sm bg-chart-water/80" />
                Pump running
              </span>
            )}
          </div>
        )}
      </div>
      {ids.map((id, i) => {
        const q = histories[i]
        const title = SENSOR_META[id].label
        const unit = UNIT[id] ?? ''
        const shown = (v: number) => (unit === 'pH' ? String(round(v)) : withUnit(round(v), unit))
        return (
          <div key={id} className="flex flex-col gap-1.5" data-testid={`quality-${id}`}>
            <span className="text-[13px] text-fg-2">{unit && unit !== title ? `${title} · ${unit}` : title}</span>
            {q?.isLoading && <Skeleton className="h-[120px] w-full" />}
            {q?.error && <InlineError>{`Couldn't load the ${title} history: ${q.error.message}`}</InlineError>}
            {q && !q.isLoading && !q.error && (
              <TimeChart
                series={[{ name: title, color: COLOR[id] ?? SENSOR_META[id].color, points: (q.data ?? []).map(p => ({ x: Date.parse(p.ts), y: p.value })) }]}
                height={120}
                spans={bands}
                formatX={hours <= 24 ? fmtTime : fmtDay}
                formatY={shown}
                empty={`No ${title} recorded in this window.`}
                label={`${title}${lit ? ', with the light\'s hours shaded' : ''}${pumped ? `${lit ? ' and' : ', with'} pump runs marked` : ''}`}
              />
            )}
          </div>
        )
      })}
      {(lightNote || events.error) && (
        <p className="text-xs leading-normal text-fg-3 text-pretty" data-testid="quality-note">
          {events.error ? 'Couldn\'t load the light and pump times, so the charts are unshaded.' : lightNote}
        </p>
      )}
    </section>
  )
}
