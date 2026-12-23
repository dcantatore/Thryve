/**
 * ExternalHal — the unit's sensors plus the ones external sources post
 * (ADR 0033). It wraps the hardware client, so everything that reads a
 * `HalClient` sees a posted pH as if a probe had reported it: the reading is
 * in `snapshot().sensors`, the quantity is in `system.caps.sensors`, and each
 * new one is a `sensor` event.
 *
 * A posted reading is current only while it is fresh. After that the sensor
 * leaves the snapshot and the caps, the way a removed probe does: a `system`
 * event with the new caps, and a `sensors` mutation so clients drop the value
 * they hold. Nothing here is kept across a restart: a source's next post
 * brings its sensors back.
 *
 * The unit's own probe always wins, and nothing here reaches hald: the pump's
 * guards read the unit's own sensors.
 */
import type { EventBus } from '../lib/eventBus'
import type { ActuatorCommand, ActuatorId, ActuatorState, AlertKind, CalibrationCommand, CalibrationResult, CameraSetup, DeviceResult, Limits, PumpGuardCommand, Reading, SensorId, SystemInfo, UnitModel, UnitModelResult } from './contract'
import type { HalClient, HalEvent, HalSnapshot, Unsubscribe } from './types'

/** How often a source is taken to read when it doesn't say. */
export const DEFAULT_INTERVAL_S = 60
/** However slowly a source reads, a reading this old is not current. */
export const MAX_FRESH_MS = 15 * 60_000
export const CALIBRATE_ON_DEVICE = 'calibrate it on the device'

/** How long a reading stays current: three of its source's intervals, at most 15 minutes. */
export function freshForMs(intervalS: number | null | undefined): number {
  return Math.min((intervalS && intervalS > 0 ? intervalS : DEFAULT_INTERVAL_S) * 3000, MAX_FRESH_MS)
}

export interface ExternalHalOptions {
  /** Told `sensors` changed when a sensor leaves, so clients refetch them. */
  events?: EventBus
  now?: () => Date
}

interface Held {
  source: number
  reading: Reading
  /** Epoch ms from which the reading is no longer current. */
  until: number
  timer: ReturnType<typeof setTimeout>
}

export class ExternalHal implements HalClient {
  private readonly listeners = new Set<(e: HalEvent) => void>()
  private readonly held = new Map<SensorId, Held>()
  /** Quantities a source has posted since core started, so calibrating one is answered here. */
  private readonly posted = new Set<SensorId>()
  private readonly unsubscribe: Unsubscribe
  captureFull?: HalClient['captureFull']
  damagedFrames?: HalClient['damagedFrames']
  hubBoots?: HalClient['hubBoots']

  constructor(private readonly inner: HalClient, private readonly o: ExternalHalOptions = {}) {
    this.unsubscribe = inner.subscribe(e => this.onInner(e))
    // Only what the hardware client has: callers ask whether these exist.
    this.captureFull = inner.captureFull?.bind(inner)
    this.damagedFrames = inner.damagedFrames?.bind(inner)
    this.hubBoots = inner.hubBoots?.bind(inner)
  }

  private now(): number {
    return (this.o.now?.() ?? new Date()).getTime()
  }

  snapshot(): HalSnapshot {
    const snap = this.inner.snapshot()
    const now = this.now()
    // By the clock as well as the timers: a timer can run late, and a stale reading must never show.
    const current = [...this.held].filter(([id, h]) => now < h.until && !ownedBy(snap, id))
    if (current.length === 0) return snap
    return {
      ...snap,
      sensors: { ...snap.sensors, ...Object.fromEntries(current.map(([id, h]) => [id, h.reading])) },
      system: snap.system && withSensors(snap.system, current.map(([id]) => id)),
    }
  }

  hasOwn(id: SensorId): boolean {
    return ownedBy(this.inner.snapshot(), id)
  }

  offerExternal(source: number, id: SensorId, reading: Reading, freshMs: number): boolean {
    if (this.hasOwn(id)) return false
    const at = Date.parse(reading.ts)
    const until = at + freshMs
    if (this.now() >= until) return false
    this.posted.add(id)
    let was = this.held.get(id)
    // Its time passed before its timer ran: the sensor has left every snapshot since, so this one arrives as new.
    if (was && this.now() >= was.until) {
      this.forget(id)
      was = undefined
    }
    if (was) {
      const wasAt = Date.parse(was.reading.ts)
      if (at < wasAt) return false
      clearTimeout(was.timer)
    }
    const timer = setTimeout(() => this.expire(id), until - this.now())
    timer.unref?.()
    this.held.set(id, { source, reading, until, timer })
    // The same reading again (a batch sent twice) is current already, and no news; only how long it stays may differ.
    if (was && at === Date.parse(was.reading.ts) && was.source === source) return true
    if (!was) this.capsChanged()
    this.emit({ type: 'sensor', id, reading })
    return true
  }

  dropExternal(source: number): void {
    const ids = [...this.held].filter(([, h]) => h.source === source).map(([id]) => id)
    for (const id of ids) this.forget(id)
    if (ids.length) this.left()
  }

  /** A probe on a device seedypod doesn't drive: its calibration is the device's (ADR 0033). */
  async calibrate(id: SensorId, cmd: CalibrationCommand): Promise<CalibrationResult> {
    if (this.posted.has(id) && !this.hasOwn(id)) return { ts: new Date(this.now()).toISOString(), point: cmd.point, ok: false, points: null, detail: CALIBRATE_ON_DEVICE }
    return this.inner.calibrate(id, cmd)
  }

  setActuator(id: ActuatorId, cmd: ActuatorCommand): Promise<ActuatorState> {
    return this.inner.setActuator(id, cmd)
  }

  acknowledgeAlert(kind: AlertKind): Promise<void> {
    return this.inner.acknowledgeAlert(kind)
  }

  addSensor(kind: string, addr: number): Promise<DeviceResult> {
    return this.inner.addSensor(kind, addr)
  }

  removeSensor(kind: string, addr: number): Promise<DeviceResult> {
    return this.inner.removeSensor(kind, addr)
  }

  setPumpGuard(cmd: PumpGuardCommand): Promise<Limits> {
    return this.inner.setPumpGuard(cmd)
  }

  setUnitModel(model: UnitModel, cameras?: CameraSetup[]): Promise<UnitModelResult> {
    return this.inner.setUnitModel(model, cameras)
  }

  captureStill(camera: 'upper' | 'lower'): Promise<Uint8Array> {
    return this.inner.captureStill(camera)
  }

  subscribe(listener: (event: HalEvent) => void): Unsubscribe {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async close(): Promise<void> {
    for (const id of [...this.held.keys()]) this.forget(id)
    this.unsubscribe()
    this.listeners.clear()
    await this.inner.close()
  }

  private onInner(e: HalEvent): void {
    if (e.type !== 'system') return this.emit(e)
    // A probe added on the unit takes its quantity over from a source.
    for (const id of [...this.held.keys()]) {
      if (e.system.caps.sensors.includes(id)) this.forget(id)
    }
    const now = this.now()
    this.emit({ type: 'system', system: withSensors(e.system, [...this.held].filter(([, h]) => now < h.until).map(([id]) => id)) })
  }

  /** Its timer ran out. A reading that was replaced or dropped had its timer cleared, so this is the one held. */
  private expire(id: SensorId): void {
    this.forget(id)
    this.left()
  }

  private forget(id: SensorId): void {
    clearTimeout(this.held.get(id)?.timer)
    this.held.delete(id)
  }

  /** A sensor left: its caps go, and clients holding its last value are told to ask again. */
  private left(): void {
    this.capsChanged()
    this.o.events?.emit({ kind: 'mutation', path: 'sensors' })
  }

  /** As hald does when a probe is added or removed; nothing to send before hald has reported. */
  private capsChanged(): void {
    const system = this.snapshot().system
    if (system) this.emit({ type: 'system', system })
  }

  private emit(e: HalEvent): void {
    for (const l of this.listeners) l(e)
  }
}

/** Whether the unit's own hardware reads this quantity: by what hald reports, or before it has, by its readings. */
function ownedBy(snap: HalSnapshot, id: SensorId): boolean {
  return snap.system ? snap.system.caps.sensors.includes(id) : id in snap.sensors
}

function withSensors(system: SystemInfo, ids: SensorId[]): SystemInfo {
  return ids.length ? { ...system, caps: { ...system.caps, sensors: [...system.caps.sensors, ...ids] } } : system
}
