/**
 * Events (ADR 0034): when the grow light was on and when the pump ran, as
 * intervals a chart shades behind its lines. `GET /api/events` and core's own
 * charts both read them here. A top-off is an event too, of one instant: each
 * one in the tank log, logged by a person or seen in the EC readings (ADR 0036).
 *
 * They come from the record of what the actuators were seen to do
 * (`actuator_events`, which the Recorder writes), never from the schedule.
 * Pump runs from before that record began are read from the pump-current
 * telemetry instead, to the minute; the light has no earlier record.
 */
import { z } from 'zod'
import { Reading } from '../hardware/contract'
import type { ActuatorEvent, RecordedActuator, Store } from '../store/types'
import { FULL_RESOLUTION_DAYS } from './retention'

/** The kinds this server has. `dose` is reserved by the contract. */
export const EVENT_KINDS = ['light', 'pump', 'top-up'] as const
export type EventKind = typeof EVENT_KINDS[number]

/** The longest window one request may ask for. */
export const MAX_SPAN_DAYS = 400
/** The most events one reply holds; past it the oldest are dropped and `truncated` is set. */
export const MAX_EVENTS = 2000
/** The most rows of one actuator read for a reply: 400 days of a light that ramps twice a day. */
export const MAX_ROWS = 20_000
/** hald refuses a dry-run cutoff under this (A), so a running pump draws more. */
export const PUMP_RUNNING_A = 0.1
/** Telemetry is a sample a minute: a run ends a sample after its last one, and a longer silence is two runs. */
const SAMPLE_MS = 60_000
const SAME_RUN_MS = 150_000
/** One read of pump telemetry, about 3,000 rows, so a long window never holds the event loop for all of it. */
const SLICE_MS = 2 * 86_400_000
/** One read of an actuator's rows: a light that ramps twice a day writes about 1,300 in this long. */
const PAGE_MS = 30 * 86_400_000
const DAY_MS = 86_400_000

const Time = Reading.shape.ts

export const PodEvent = z.object({
  kind: z.string(),
  /** The event's own bounds, not clipped to the window asked for. */
  start: z.string(),
  /** Null while it is still going. */
  end: z.string().nullable(),
  /** The light's brightness, 0 to 1. */
  level: z.number().min(0).max(1).optional(),
  label: z.string().optional(),
})
export type PodEvent = z.infer<typeof PodEvent>

export const EventsReply = z.object({
  from: z.string(),
  to: z.string(),
  /** The kinds asked for that this server has. */
  kinds: z.array(z.string()),
  events: z.array(PodEvent),
  /** True when there were more than the cap and the oldest were dropped. */
  truncated: z.boolean(),
})
export type EventsReply = z.infer<typeof EventsReply>

/** The query of `GET /api/events`, as the OpenAPI document shows it. */
export const EventsQuery = z.object({
  from: Time,
  to: Time,
  /** Comma-separated; every kind when left out or empty. A kind this server doesn't have returns nothing. */
  kinds: z.string().optional(),
})

export interface EventsWindow { from: Date, to: Date, kinds: EventKind[] }

/** The window a query asks for, or what is wrong with it. */
export function parseEventsQuery(q: { from?: string, to?: string, kinds?: string }): EventsWindow | string {
  if (!q.from || !q.to) return 'from and to are required: RFC 3339 times with an offset, like 2026-12-17T10:00:00Z'
  if (!Time.safeParse(q.from).success) return 'from must be an RFC 3339 time with an offset, like 2026-12-17T10:00:00Z'
  if (!Time.safeParse(q.to).success) return 'to must be an RFC 3339 time with an offset, like 2026-12-17T10:00:00Z'
  const from = new Date(q.from)
  const to = new Date(q.to)
  if (from.getTime() >= to.getTime()) return 'from must be before to'
  if (to.getTime() - from.getTime() > MAX_SPAN_DAYS * DAY_MS) return `the window is over ${MAX_SPAN_DAYS} days; ask for less`
  const asked = q.kinds?.split(',').map(k => k.trim()).filter(Boolean) ?? []
  return { from, to, kinds: asked.length ? EVENT_KINDS.filter(k => asked.includes(k)) : [...EVENT_KINDS] }
}

/**
 * One actuator's rows, oldest first, as intervals: a row with a level opens
 * one and closes the one before it (a brightness change is two events); a row
 * at 0 or with no level closes it. One still open after the last row is still going.
 */
export function intervals(kind: RecordedActuator, rows: ActuatorEvent[]): PodEvent[] {
  const out: PodEvent[] = []
  let open: { start: string, level: number } | null = null
  const close = (end: string | null) => {
    // Two rows of one time leave nothing between them.
    if (open && open.start !== end) out.push({ kind, start: open.start, end, ...(kind === 'light' && { level: Math.round(open.level * 10) / 1000 }) })
    open = null
  }
  for (const r of rows) {
    close(r.ts)
    if (r.level !== null && r.level > 0) open = { start: r.ts, level: r.level }
  }
  close(null)
  return out
}

/** Sample times (ms, oldest first) at which the pump drew current, as runs. */
export function runsFromSamples(times: number[]): PodEvent[] {
  const out: PodEvent[] = []
  let start: number | null = null
  let last = 0
  const close = () => {
    if (start !== null) out.push({ kind: 'pump', start: new Date(start).toISOString(), end: new Date(last + SAMPLE_MS).toISOString() })
  }
  for (const t of times) {
    if (start !== null && t - last > SAME_RUN_MS) {
      close()
      start = null
    }
    start ??= t
    last = t
  }
  close()
  return out
}

export interface EventsDeps {
  store: Store
  now?: () => Date
}

/**
 * Pump runs in [from, to) from the pump-current telemetry, newest first until
 * `max` are found. Only the days telemetry is kept a row a minute: thinned to
 * one per 15 minutes, a 5-minute run is mostly gone.
 */
async function pumpFromTelemetry(d: EventsDeps, from: number, to: number, max: number): Promise<{ events: PodEvent[], truncated: boolean }> {
  const floor = Math.max(from, (d.now?.() ?? new Date()).getTime() - FULL_RESOLUTION_DAYS * DAY_MS)
  let events: PodEvent[] = []
  for (let end = to; end > floor; end -= SLICE_MS) {
    const begin = Math.max(floor, end - SLICE_MS)
    // A sample past the slice's end joins a run that crosses it; the rest of that run is merged below.
    const times = d.store.telemetry.above('pump_a', new Date(begin).toISOString(), new Date(Math.min(to, end + SAME_RUN_MS)).toISOString(), PUMP_RUNNING_A).map(t => Date.parse(t))
    const runs = runsFromSamples(times).filter(r => Date.parse(r.start) < end)
    const next = events[0]
    const lastRun = runs.at(-1)
    if (next && lastRun && lastRun.end !== null && lastRun.end >= next.start) events = [...runs.slice(0, -1), { ...next, start: lastRun.start }, ...events.slice(1)]
    else events = [...runs, ...events]
    if (events.length > max) return { events: events.slice(-max), truncated: true }
    if (begin > floor) await breathe()
  }
  return { events, truncated: false }
}

/** Lets whatever else is waiting run: one read is short, and a long window is many. */
const breathe = () => new Promise(resolve => setImmediate(resolve))

/**
 * An actuator's rows for [from, to), with the row before and the row after,
 * read a page at a time from the newest. Past MAX_ROWS the oldest are left
 * out, and with them the row before the window: it no longer leads up to the
 * first row that is here.
 */
async function rowsOf(d: EventsDeps, actuator: RecordedActuator, from: number, to: number): Promise<{ rows: ActuatorEvent[], truncated: boolean }> {
  const iso = (ms: number) => new Date(ms).toISOString()
  let rows: ActuatorEvent[] = []
  let after: ActuatorEvent[] = []
  for (let end = to; end > from; end -= PAGE_MS) {
    const begin = Math.max(from, end - PAGE_MS)
    const page = d.store.actuatorEvents.range(actuator, iso(begin), iso(end), MAX_ROWS + 1)
    if (end === to) after = page.filter(r => r.ts >= iso(end))
    rows = [...page.filter(r => r.ts >= iso(begin) && r.ts < iso(end)), ...rows]
    if (rows.length > MAX_ROWS) return { rows: [...rows.slice(-MAX_ROWS), ...after], truncated: true }
    if (begin === from) return { rows: [...page.filter(r => r.ts < iso(begin)), ...rows, ...after], truncated: false }
    await breathe()
  }
  return { rows, truncated: false }
}

/** The tank log's top-offs in [from, to), oldest first: each an instant, labelled by whether a sensor saw it or someone logged it. */
function topUps(d: EventsDeps, from: Date, to: Date): { events: PodEvent[], truncated: boolean } {
  const rows = d.store.tankActions.list({ kind: 'top_off', limit: MAX_EVENTS + 1 })
  const events = rows.filter(a => a.ts >= from.toISOString() && a.ts < to.toISOString()).reverse()
    .map(a => ({ kind: 'top-up', start: a.ts, end: a.ts, label: a.source === 'sensor' ? 'detected' : 'logged' }))
  return { events, truncated: rows.length > MAX_EVENTS }
}

async function eventsOf(d: EventsDeps, kind: EventKind, from: Date, to: Date): Promise<{ events: PodEvent[], truncated: boolean }> {
  if (kind === 'top-up') return topUps(d, from, to)
  const { rows, truncated } = await rowsOf(d, kind, from.getTime(), to.getTime())
  const recorded = { events: intervals(kind, rows), truncated }
  if (kind !== 'pump' || recorded.truncated) return recorded
  // Before the pump's record begins, its current is the only trace of a run.
  const began = d.store.actuatorEvents.firstTs('pump')
  const until = Math.min(to.getTime(), began ? Date.parse(began) : Infinity)
  if (until <= from.getTime()) return recorded
  const earlier = await pumpFromTelemetry(d, from.getTime(), until, MAX_EVENTS)
  // A run under way when the record began is on both: the record's start is the later, so the sampled one stops there.
  const clipped = earlier.events.map(e => (e.end !== null && began && e.end > began ? { ...e, end: began } : e)).filter(e => e.start !== e.end)
  return { events: [...clipped, ...recorded.events], truncated: earlier.truncated }
}

/**
 * Each run of light events that follow one another without a break (a ramp's
 * steps, a dimmed evening after a bright day) as one event at its mean level
 * over time. `events` holds one kind's, oldest first.
 */
export function mergeSteps(events: PodEvent[]): PodEvent[] {
  const out: PodEvent[] = []
  // Of the run being built: its length (ms) and its level summed over that length.
  let length = 0
  let sum = 0
  for (const e of events) {
    const prev = out.at(-1)
    // One still going has no length yet: it joins the run without moving its level.
    const ms = e.end === null ? 0 : Date.parse(e.end) - Date.parse(e.start)
    if (!prev || prev.end !== e.start) {
      out.push({ ...e })
      length = ms
      sum = (e.level ?? 0) * ms
      continue
    }
    length += ms
    sum += (e.level ?? 0) * ms
    prev.end = e.end
    if (prev.level !== undefined && length > 0) prev.level = Math.round((sum / length) * 1000) / 1000
  }
  return out
}

/**
 * The events of these kinds that overlap [from, to), by start and then kind.
 * Over MAX_EVENTS, the light's brightness steps are merged first (`mergeSteps`),
 * so a long window keeps every on-period; still over it, the oldest go and
 * `truncated` says so.
 */
export async function eventsBetween(d: EventsDeps, w: EventsWindow): Promise<EventsReply> {
  const from = w.from.toISOString()
  const to = w.to.toISOString()
  let truncated = false
  const byKind: PodEvent[][] = []
  for (const kind of w.kinds) {
    const got = await eventsOf(d, kind, w.from, w.to)
    truncated ||= got.truncated
    // One that starts inside the window overlaps it, though an instant has no length to overlap with.
    byKind.push(got.events.filter(e => e.start < to && (e.end === null || e.end > from || e.start >= from)))
  }
  const over = byKind.reduce((n, es) => n + es.length, 0) > MAX_EVENTS
  let events = byKind.flatMap((es, i) => (over && w.kinds[i] === 'light' ? mergeSteps(es) : es))
  events.sort((a, b) => a.start.localeCompare(b.start) || a.kind.localeCompare(b.kind))
  if (events.length > MAX_EVENTS) {
    events = events.slice(-MAX_EVENTS)
    truncated = true
  }
  return { from, to, kinds: w.kinds, events, truncated }
}
