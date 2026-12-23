/**
 * TankHal — the tank's percentage by the distances saved in Settings › Tank.
 * hald works `water_level_pct` out from hal.toml's `[tank]`, which stays at
 * its defaults on a unit; the owner marks the tank full in Settings. So the
 * percentage is worked out again here, from hald's `water_distance`, and
 * everything that reads a `HalClient` sees that one: the snapshot, each
 * `sensor` event, and the level a pump run ended at. A change to the distances
 * sends the level again, so nothing waits for the next reading.
 *
 * Nothing here reaches hald: its level guard goes by the distance
 * (`water_low_cm`), never by the percentage.
 */
import type { EventBus } from '../lib/eventBus'
import type { ActuatorCommand, ActuatorId, ActuatorState, AlertKind, CalibrationCommand, CalibrationResult, CameraSetup, DeviceResult, Limits, PumpGuardCommand, PumpRun, Reading, SensorId, UnitModel, UnitModelResult } from './contract'
import type { HalClient, HalEvent, HalSnapshot, Unsubscribe } from './types'

export interface TankDistances {
  waterFullCm: number
  waterEmptyCm: number
}

export interface TankHalOptions {
  /** The distances in Settings. */
  tank: () => TankDistances
  /** Tells of a change to Settings. */
  events?: EventBus
}

/** 0–100 % from a surface distance, clamped, as hald's `TankGeometry::level_pct` does it. */
export function tankLevelPct(distanceCm: number, tank: TankDistances): number {
  const span = tank.waterEmptyCm - tank.waterFullCm
  if (span <= 0) return 0
  return Math.max(0, Math.min(100, ((tank.waterEmptyCm - distanceCm) / span) * 100))
}

export class TankHal implements HalClient {
  private readonly listeners = new Set<(e: HalEvent) => void>()
  private readonly unsubscribe: Unsubscribe[]
  private tank: TankDistances
  captureFull?: HalClient['captureFull']
  damagedFrames?: HalClient['damagedFrames']
  hubBoots?: HalClient['hubBoots']

  constructor(private readonly inner: HalClient, private readonly o: TankHalOptions) {
    this.tank = distances(o.tank())
    this.unsubscribe = [
      inner.subscribe(e => this.onInner(e)),
      o.events?.subscribe((e) => {
        if (e.kind === 'mutation' && e.path === 'settings') this.settingsChanged()
      }) ?? (() => {}),
    ]
    // Only what the hardware client has: callers ask whether these exist.
    this.captureFull = inner.captureFull?.bind(inner)
    this.damagedFrames = inner.damagedFrames?.bind(inner)
    this.hubBoots = inner.hubBoots?.bind(inner)
  }

  snapshot(): HalSnapshot {
    const snap = this.inner.snapshot()
    const level = snap.sensors.water_level_pct && this.level(snap.sensors.water_distance)
    const out: HalSnapshot = level ? { ...snap, sensors: { ...snap.sensors, water_level_pct: level } } : snap
    const q = snap.quality?.water_level_pct
    const good = q && this.level(snap.quality?.water_distance?.lastGood)
    if (q && good) out.quality = { ...snap.quality, water_level_pct: { ...q, lastGood: good } }
    if (snap.lastRun) out.lastRun = this.run(snap.lastRun)
    return out
  }

  setActuator(id: ActuatorId, cmd: ActuatorCommand): Promise<ActuatorState> {
    return this.inner.setActuator(id, cmd)
  }

  acknowledgeAlert(kind: AlertKind): Promise<void> {
    return this.inner.acknowledgeAlert(kind)
  }

  calibrate(id: SensorId, cmd: CalibrationCommand): Promise<CalibrationResult> {
    return this.inner.calibrate(id, cmd)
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
    for (const u of this.unsubscribe) u()
    this.listeners.clear()
    await this.inner.close()
  }

  private onInner(e: HalEvent): void {
    if (e.type === 'pumpRun') return this.emit({ type: 'pumpRun', run: this.run(e.run) })
    if (e.type !== 'sensor' || e.id !== 'water_level_pct') return this.emit(e)
    // hald reads the distance first, so the one held is this round's. With none, hald's level stands.
    this.emit({ type: 'sensor', id: e.id, reading: this.level(this.inner.snapshot().sensors.water_distance) ?? e.reading })
  }

  /** New distances move the level at once, by the distance last read. */
  private settingsChanged(): void {
    const tank = distances(this.o.tank())
    if (tank.waterFullCm === this.tank.waterFullCm && tank.waterEmptyCm === this.tank.waterEmptyCm) return
    this.tank = tank
    const reading = this.snapshot().sensors.water_level_pct
    if (reading) this.emit({ type: 'sensor', id: 'water_level_pct', reading })
  }

  /** The level a distance reading stands for: its time and quality, the percentage by Settings. */
  private level(distance: Reading | null | undefined): Reading | undefined {
    return distance ? { ...distance, value: tankLevelPct(distance.value, this.tank), unit: '%' } : undefined
  }

  private run(run: PumpRun): PumpRun {
    return run.levelCm === null || run.levelPct === null ? run : { ...run, levelPct: tankLevelPct(run.levelCm, this.tank) }
  }

  private emit(e: HalEvent): void {
    for (const l of this.listeners) l(e)
  }
}

function distances(s: TankDistances): TankDistances {
  return { waterFullCm: s.waterFullCm, waterEmptyCm: s.waterEmptyCm }
}
