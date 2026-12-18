/**
 * Recorder — turns HAL events into durable rows: downsampled telemetry,
 * persisted alerts (mirroring the HAL's latched state), the cumulative
 * light-hours counter used for LED-aging reminders, and when the light and
 * the pump turned on, off or changed level (ADR 0034). Telemetry and those
 * changes reach the card in batches, on this timer (ADR-0021).
 */
import { SensorId, type ActuatorState } from '../hardware/contract'
import { EXTERNAL_SENSORS } from '../hardware/readings'
import type { HalEvent } from '../hardware/types'
import type { CoreEvent, EventBus } from '../lib/eventBus'
import { RECORDED_ACTUATORS, type RecordedActuator, type Store, type TelemetryPoint } from '../store/types'

export interface RecorderOptions {
  store: Store
  events: EventBus
  /** Minimum seconds between stored samples per sensor. */
  sampleIntervalS?: number
  now?: () => Date
}

export const LIGHT_HOURS_KEY = 'light_hours'
/**
 * A level change smaller than this (in points of 100) waits: a sunrise ramp
 * moves a few points a minute, and a row for each would be a row a minute.
 */
export const LEVEL_STEP = 5
/** A smaller change is recorded once the level has stayed there this long, so a ramp's last step isn't lost. */
export const LEVEL_SETTLE_MS = 5 * 60_000
/** Sensors whose rows carry the unit's own clock: a source's readings may be dated ahead of it (ADR 0033). */
const OWN_SENSORS = SensorId.options.filter(id => !(EXTERNAL_SENSORS as readonly SensorId[]).includes(id))

/** What is on record for an actuator, and a small change waiting to settle. */
interface Seen {
  /** The level of its last row: null after a gap, undefined with no row yet. */
  level: number | null | undefined
  pending: { level: number, at: number } | null
}

export class Recorder {
  private readonly lastSample = new Map<SensorId, number>()
  private lightOnSince: number | null = null
  private readonly seen = new Map<RecordedActuator, Seen>()
  private started = false
  private unsub: (() => void) | null = null
  private flushTimer: ReturnType<typeof setInterval> | null = null
  private readonly now: () => Date
  private readonly intervalMs: number

  constructor(private readonly opts: RecorderOptions) {
    this.now = opts.now ?? (() => new Date())
    this.intervalMs = (opts.sampleIntervalS ?? 60) * 1000
  }

  start(): void {
    this.closeAfterRestart()
    this.started = true
    this.unsub = this.opts.events.subscribe(e => this.handle(e))
    this.scheduleFlush()
  }

  stop(): void {
    this.flushLightHours()
    // Whatever is on now ends here on the record: nobody is watching until the next start.
    if (this.started) this.unknownFrom(this.now().getTime())
    this.started = false
    this.unsub?.()
    this.unsub = null
    if (this.flushTimer) clearInterval(this.flushTimer)
    this.flushTimer = null
  }

  handle(e: CoreEvent): void {
    if (e.kind === 'mutation' && e.path === 'settings') this.scheduleFlush()
    if (e.kind !== 'hal') return
    this.onHal(e.event)
  }

  /** Flushes first, so a changed interval can't stretch how much a power cut would lose. */
  private scheduleFlush(): void {
    const { store } = this.opts
    if (this.flushTimer) clearInterval(this.flushTimer)
    store.telemetry.flush()
    this.flushTimer = setInterval(() => this.flush(), store.settings.get().telemetryFlushMin * 60_000)
  }

  /** What the timer does: held rows go to the card, with any small level change that has settled. */
  flush(): void {
    this.settle(this.now().getTime())
    this.opts.store.telemetry.flush()
  }

  onHal(event: HalEvent): void {
    const { store } = this.opts
    const now = this.now()
    switch (event.type) {
      case 'sensor': {
        const last = this.lastSample.get(event.id)
        if (last === undefined || now.getTime() - last >= this.intervalMs) {
          this.lastSample.set(event.id, now.getTime())
          const point: TelemetryPoint = { ts: event.reading.ts, sensor: event.id, value: event.reading.value }
          store.telemetry.add([point])
        }
        break
      }
      case 'actuator': {
        if (event.id === 'light' || event.id === 'pump') this.onLevel(event.id, event.state, now.getTime())
        if (event.id === 'light') {
          if (event.state.on && this.lightOnSince === null) this.lightOnSince = now.getTime()
          if (!event.state.on) this.flushLightHours()
        }
        // Doser faults surface once, as the HAL's acknowledgeable dose_fault alert that names the doser.
        if (event.id.startsWith('dose_')) break
        if (event.state.fault) store.alerts.raise(`${event.id}_fault`, event.state.fault, now.toISOString())
        else store.alerts.clear(`${event.id}_fault`, now.toISOString())
        break
      }
      case 'alert': {
        // hald re-sends its alerts on every connect, so a live detail lost to a power cut comes straight back.
        if (event.alert.active) store.alerts.raise(event.alert.kind, event.alert.detail, event.alert.ts, { live: true })
        else store.alerts.clear(event.alert.kind, event.alert.ts)
        break
      }
      case 'availability': {
        if (event.online) store.alerts.clear('hal_offline', now.toISOString())
        else store.alerts.raise('hal_offline', 'hardware daemon unreachable', now.toISOString())
        // With hald gone nothing says what the light and pump do next.
        if (!event.online) this.unknownFrom(now.getTime())
        break
      }
      default:
        break
    }
  }

  /** Accumulate on-time into the counter (called on off, on stop, and may be called periodically). */
  flushLightHours(): void {
    if (this.lightOnSince === null) return
    const now = this.now().getTime()
    const hours = (now - this.lightOnSince) / 3_600_000
    if (hours > 0) this.opts.store.counters.add(LIGHT_HOURS_KEY, hours, this.now().toISOString())
    this.lightOnSince = null
  }

  private seenOf(id: RecordedActuator): Seen {
    let seen = this.seen.get(id)
    if (!seen) {
      const last = this.opts.store.actuatorEvents.last(id)
      seen = { level: last ? last.level : undefined, pending: null }
      this.seen.set(id, seen)
    }
    return seen
  }

  private record(id: RecordedActuator, level: number | null, at: number): void {
    const seen = this.seenOf(id)
    this.opts.store.actuatorEvents.add({ ts: new Date(at).toISOString(), actuator: id, level })
    seen.level = level
    seen.pending = null
  }

  /**
   * A row when the actuator turns on or off, or its level has moved LEVEL_STEP
   * from the last row's; a smaller move waits for `settle`. hald repeats a
   * state it has already sent, which records nothing.
   */
  private onLevel(id: RecordedActuator, state: ActuatorState, at: number): void {
    const seen = this.seenOf(id)
    const level = state.on ? state.level : 0
    // After a gap only "on" is news: off is what the record already shows from there.
    if (seen.level === null && level === 0) return
    if (seen.level === undefined || seen.level === null || (level > 0) !== (seen.level > 0) || Math.abs(level - seen.level) >= LEVEL_STEP) return this.record(id, level, at)
    if (level === seen.level) seen.pending = null
    else if (seen.pending?.level !== level) seen.pending = { level, at }
  }

  /** Records small level changes that have held for LEVEL_SETTLE_MS (or all of them, with `all`), at the time each began. */
  private settle(now: number, all = false): void {
    for (const id of RECORDED_ACTUATORS) {
      const pending = this.seen.get(id)?.pending
      if (pending && (all || now - pending.at >= LEVEL_SETTLE_MS)) this.record(id, pending.level, pending.at)
    }
  }

  /** Ends what is on at `at` with a row that has no level: from here the record doesn't know. */
  private unknownFrom(at: number): void {
    this.settle(at, true)
    for (const id of RECORDED_ACTUATORS) {
      const level = this.seenOf(id).level
      if (level !== null && level !== undefined && level > 0) this.record(id, null, at)
    }
  }

  /**
   * Core stopped without saying so (a power cut, a crash) while something was
   * on: it ends at the last telemetry row that reached the card, the last time
   * core is known to have been running, not at this start.
   */
  private closeAfterRestart(): void {
    const { store } = this.opts
    const lastStored = store.telemetry.newestStoredTs(OWN_SENSORS)
    for (const id of RECORDED_ACTUATORS) {
      const last = store.actuatorEvents.last(id)
      if (!last || last.level === null || last.level === 0) continue
      const known = Math.min(this.now().getTime(), Math.max(Date.parse(last.ts), lastStored ? Date.parse(lastStored) : 0))
      this.record(id, null, known)
    }
  }
}
