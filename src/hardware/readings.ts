/**
 * Readings from external sources (ADR 0033): any device with a source's token
 * posts pH, EC or water temperature to `POST /api/readings`. Each reading is
 * taken or refused by itself; the ones taken are stored under their own times,
 * and the newest fresh one per quantity becomes the sensor's current reading
 * through `ExternalHal`.
 */
import { z } from 'zod'
import type { EventBus } from '../lib/eventBus'
import type { Store, TelemetryPoint } from '../store/types'
import { FULL_RESOLUTION_DAYS } from '../telemetry/retention'
import { remoteHost } from './boost'
import { Reading } from './contract'
import { freshForMs } from './external'
import type { HalClient } from './types'

/** The quantities a source may post; others wait for an ADR. */
export const EXTERNAL_SENSORS = ['ph', 'ec', 'water_temp'] as const
export type ExternalSensor = typeof EXTERNAL_SENSORS[number]

export const MAX_READINGS = 1000
export const MAX_BODY_BYTES = 1_000_000
/** A device's clock may run this far ahead of the unit's. */
export const FUTURE_SLACK_MS = 5 * 60_000
/** History is taken as far back as telemetry is kept at full resolution: older rows have been thinned already. */
export const HISTORY_MS = FULL_RESOLUTION_DAYS * 86_400_000

/** `places` decimals, and never a negative zero. */
const rounded = (v: number, places: number) => Math.round(v * 10 ** places) / 10 ** places + 0

const CANONICAL: Record<ExternalSensor, string> = { ph: 'pH', ec: 'mS/cm', water_temp: '°C' }
/** The units taken for each quantity, and how each becomes the canonical one. Both micro signs are in use. */
const UNITS: Record<ExternalSensor, Array<[string, (v: number) => number]>> = {
  ph: [['pH', v => v]],
  ec: [['mS/cm', v => v], ['µS/cm', v => v / 1000], ['μS/cm', v => v / 1000]],
  water_temp: [['°C', v => v], ['°F', v => (v - 32) * 5 / 9]],
}
/** Decimals a converted value keeps: a whole µS/cm, and a temperature as hald rounds the unit's own. */
const CONVERTED_PLACES: Record<ExternalSensor, number> = { ph: 3, ec: 3, water_temp: 2 }
const UNIT_HINT: Record<ExternalSensor, string> = { ph: 'pH', ec: 'mS/cm or µS/cm', water_temp: '°C or °F' }
/** What the quantity cannot read, whatever the probe. */
const IMPOSSIBLE: Record<ExternalSensor, (v: number) => string | null> = {
  ph: v => v < 0 || v > 14 ? 'a pH is between 0 and 14' : null,
  ec: v => v < 0 ? 'an EC can\'t be negative' : null,
  water_temp: () => null,
}

const Time = Reading.shape.ts
/** How much of a wrong `sensor` or `unit` a refusal quotes. */
const SHOWN_MAX = 40

/** One reading as a device posts it. */
export const PostedReading = z.object({
  sensor: z.enum(EXTERNAL_SENSORS),
  value: z.number(),
  /** pH; mS/cm or µS/cm; °C or °F. */
  unit: z.string(),
  /** When it was read, with an offset. */
  ts: Time,
})

/** The body of `POST /api/readings`. Readings are checked one by one, so a bad one never fails the batch. */
export const ReadingsBatch = z.object({
  source: z.object({
    model: z.string().max(120).optional(),
    /** How often the device reads (s): a reading is current for three of these, at most 15 minutes. */
    interval_s: z.number().optional(),
    /** The port the device takes `POST /api/boost` on, to be told when the pump runs (ADR 0035). Left out, it isn't told. */
    boost_port: z.number().int().min(1).max(65535).optional(),
  }).optional(),
  readings: z.array(z.unknown()),
  /** When each probe was last calibrated. */
  calibrated: z.object({ ph: Time.optional(), ec: Time.optional(), water_temp: Time.optional() }).optional(),
})
export type ReadingsBatch = z.infer<typeof ReadingsBatch>

/** The batch as the OpenAPI document shows it. */
export const ReadingsBody = ReadingsBatch.extend({ readings: z.array(PostedReading).max(MAX_READINGS) })

export const ReadingsOutcome = z.object({
  /** Readings that became a sensor's current value. */
  current: z.number().int(),
  /** Readings stored as history only. */
  history: z.number().int(),
  /** Readings not taken, by their place in the posted `readings` (from 0). */
  refused: z.array(z.object({ index: z.number().int(), reason: z.string() })),
})
export type ReadingsOutcome = z.infer<typeof ReadingsOutcome>

/** A posted reading in its canonical unit, or why it isn't one. */
export function canonical(raw: unknown): { sensor: ExternalSensor, reading: Reading } | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'not a reading: send { sensor, value, unit, ts }'
  const { sensor, value, unit, ts } = raw as Record<string, unknown>
  if (!EXTERNAL_SENSORS.includes(sensor as ExternalSensor)) return `sensor ${shown(sensor)} isn't taken: send ${EXTERNAL_SENSORS.join(', ')}`
  const id = sensor as ExternalSensor
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'value must be a number'
  const convert = UNITS[id].find(([u]) => u === unit)?.[1]
  if (!convert) return `unit ${shown(unit)} isn't one for ${id}: send ${UNIT_HINT[id]}`
  if (!Time.safeParse(ts).success) return 'ts must be an ISO 8601 time with an offset, like 2026-12-17T10:00:00Z'
  const converted = convert(value)
  if (!Number.isFinite(converted)) return `value is too large in ${unit as string}`
  // Before rounding: -0.1 µS/cm would round to a zero that passes.
  const impossible = IMPOSSIBLE[id](converted)
  if (impossible) return impossible
  return { sensor: id, reading: { ts: new Date(ts as string).toISOString(), value: unit === CANONICAL[id] ? converted : rounded(converted, CONVERTED_PLACES[id]), unit: CANONICAL[id], quality: 'good' } }
}

/** A field that isn't what was asked for, named in a refusal. Never serialised whole: it can be nested deeper than the stack. */
function shown(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v.length > SHOWN_MAX ? `${v.slice(0, SHOWN_MAX)}…` : v)
  if (typeof v === 'object' && v !== null) return Array.isArray(v) ? 'an array' : 'an object'
  return String(v)
}

export interface IngestDeps {
  store: Store
  hal: HalClient
  events: EventBus
  now?: () => Date
  /** False while no time server has set the unit's clock since boot. */
  clockSynced?: () => boolean
}

/**
 * Takes a batch from the source with this id. `revoked` when the source was
 * revoked meanwhile (its token was good when the request began, and its body
 * arrived after); `unstored` when the batch held history the card refused,
 * which the device must not count as delivered; `ahead` when readings were
 * ahead of a clock no time server has set, which are not taken and not refused
 * (the rest of the batch is stored, as history). One
 * source per quantity (ADR 0018): the unit's own probe wins, and between
 * sources the first to post a quantity owns it until that source is revoked.
 *
 * The source is read here and written back with nothing awaited in between:
 * two posts from one source, bodies in flight together, each add to what the
 * other came to own.
 *
 * `from` is the address the batch came from: with `source.boost_port` it is
 * where the source is told of pump runs (ADR 0035), and each batch says so
 * again or stops it.
 */
export function ingestReadings(d: IngestDeps, sourceId: number, batch: ReadingsBatch, from?: string | null): ReadingsOutcome | 'revoked' | 'unstored' | 'ahead' {
  const source = d.store.externalSources.get(sourceId)
  if (!source || source.revokedAt) return 'revoked'
  const now = d.now?.() ?? new Date()
  const others = d.store.externalSources.list().filter(s => s.id !== source.id && !s.revokedAt)
  const onUnit = new Map<ExternalSensor, boolean>()
  const sensors = [...source.sensors]
  const taken: Array<{ sensor: ExternalSensor, reading: Reading }> = []
  const refused: ReadingsOutcome['refused'] = []
  // A clock no time server has set can't say whose time is wrong: what is ahead of it is asked for again, not refused.
  const unsynced = d.clockSynced?.() === false
  let ahead = 0
  const whyNot = (sensor: ExternalSensor, at: number): string | null => {
    if (at - now.getTime() > FUTURE_SLACK_MS) {
      if (unsynced) ahead++
      return 'ts is more than 5 minutes ahead of the unit\'s clock'
    }
    if (now.getTime() - at > HISTORY_MS) return `older than the ${FULL_RESOLUTION_DAYS} days of history the unit takes`
    if (!onUnit.has(sensor)) onUnit.set(sensor, d.hal.hasOwn?.(sensor) ?? false)
    if (onUnit.get(sensor)) return `the unit has its own ${sensor} probe, which wins`
    const owner = others.find(s => s.sensors.includes(sensor))
    return owner ? `${sensor} comes from "${owner.name}": one source per quantity` : null
  }
  batch.readings.forEach((raw, index) => {
    const r = canonical(raw)
    const reason = typeof r === 'string' ? r : whyNot(r.sensor, Date.parse(r.reading.ts))
    if (typeof r === 'string' || reason) {
      refused.push({ index, reason: reason as string })
      return
    }
    if (!sensors.includes(r.sensor)) sensors.push(r.sensor)
    taken.push(r)
  })

  // Before anything shows: what it owns must outlast a restart that follows.
  const intervalS = batch.source?.interval_s !== undefined && batch.source.interval_s > 0 ? batch.source.interval_s : source.intervalS
  const model = batch.source?.model ?? source.model
  const calibrated = { ...source.calibrated, ...batch.calibrated }
  const boostPort = batch.source?.boost_port ?? null
  const boostAddress = boostPort === null ? null : remoteHost(from)
  const changed = sensors.length !== source.sensors.length || intervalS !== source.intervalS || model !== source.model || JSON.stringify(calibrated) !== JSON.stringify(source.calibrated)
    || boostPort !== source.boostPort || boostAddress !== source.boostAddress
  if (changed) d.store.externalSources.update(source.id, { sensors, intervalS, model, calibrated, boostPort, boostAddress })
  d.store.externalSources.posted(source.id, now.toISOString())

  // Only the newest of each quantity can be current; the rest of a backlog is history.
  const freshMs = freshForMs(intervalS)
  let current = 0
  for (const sensor of EXTERNAL_SENSORS) {
    const newest = taken.filter(t => t.sensor === sensor).reduce<Reading | null>((best, t) => !best || t.reading.ts > best.ts ? t.reading : best, null)
    // With readings ahead of an unset clock the two clocks disagree, and none can be called current.
    if (newest && !ahead && d.hal.offerExternal?.(source.id, sensor, newest, freshMs)) current++
  }
  // After the offer: the recorder samples a current reading at its own pace, and this stores whatever it skipped.
  const points: TelemetryPoint[] = taken.map(t => ({ ts: t.reading.ts, sensor: t.sensor, value: t.reading.value }))
  d.store.telemetry.addOnce(points)
  // A backlog is hours of readings the device counts as delivered once it is answered: it goes to the card first.
  const stored = !taken.some(t => now.getTime() - Date.parse(t.reading.ts) >= freshMs) || d.store.telemetry.flush()
  if (changed) d.events.emit({ kind: 'mutation', path: 'externalSources' })
  // Held in memory still, so the same batch sent again adds nothing twice.
  if (!stored) return 'unstored'
  if (ahead) return 'ahead'
  return { current, history: taken.length - current, refused }
}
