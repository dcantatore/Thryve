import type { SensorQuality } from './quality'
import type { ActuatorCommand, ActuatorId, ActuatorState, Alert, AlertKind, ButtonPress, CalibrationCommand, CalibrationResult, CameraSetup, DeviceInventory, DeviceResult, Limits, PumpGuardCommand, PumpRun, Reading, SensorId, SystemInfo, UnitModel, UnitModelResult } from './contract'

export interface HalSnapshot {
  system: SystemInfo | null
  online: boolean
  sensors: Partial<Record<SensorId, Reading>>
  actuators: Partial<Record<ActuatorId, ActuatorState>>
  alerts: Partial<Record<AlertKind, Alert>>
  /** Configured sensor devices and addable kinds; null until hald publishes it. */
  devices: DeviceInventory | null
  /** The pump's last run as hald recorded it; absent until one ends, and from an older hald. */
  lastRun?: PumpRun | null
  /** Each sensor's flaky readings over the last hour and its last good one; absent where nothing counts them (the simulator). */
  quality?: Partial<Record<SensorId, SensorQuality>>
}

export type HalEvent
  = | { type: 'sensor', id: SensorId, reading: Reading }
    | { type: 'actuator', id: ActuatorId, state: ActuatorState }
    | { type: 'alert', alert: Alert }
    | { type: 'availability', online: boolean }
    | { type: 'system', system: SystemInfo }
    | { type: 'devices', devices: DeviceInventory }
    | { type: 'button', press: ButtonPress }
    | { type: 'pumpRun', run: PumpRun }

export type Unsubscribe = () => void

/**
 * The one interface core uses to talk to hardware. Implemented by
 * MqttHalClient (real hald over MQTT/HTTP) and SimHal (in-process fake used
 * by dev, tests and the browser demo).
 */
export interface HalClient {
  snapshot(): HalSnapshot
  setActuator(id: ActuatorId, cmd: ActuatorCommand): Promise<ActuatorState>
  acknowledgeAlert(kind: AlertKind): Promise<void>
  /** Store a probe calibration point; resolves with the daemon's result (ok or the refusal). */
  calibrate(id: SensorId, cmd: CalibrationCommand): Promise<CalibrationResult>
  /** Add a probe of an addable kind at an I²C address; resolves with hald's verdict (ok or the refusal). */
  addSensor(kind: string, addr: number): Promise<DeviceResult>
  /** Remove an app-added probe; sensors from hal.toml are refused. */
  removeSensor(kind: string, addr: number): Promise<DeviceResult>
  /**
   * Change the dry-run guard: the spin-up grace (ms), the current cutoff (A) and
   * which guard runs, any of them. hald holds the numbers to hal.toml's bounds,
   * refuses a guard when hal.toml locks it, and resolves with the limits it then
   * reports. Nothing here can turn the guard off.
   */
  setPumpGuard(cmd: PumpGuardCommand): Promise<Limits>
  /**
   * Set the unit up as a Gardyn model: hald keeps the choice and swaps its
   * cameras to match. `cameras` goes with `other` and only with it. Resolves
   * with hald's verdict (ok or the refusal); the new `system` is in the
   * snapshot by then.
   */
  setUnitModel(model: UnitModel, cameras?: CameraSetup[]): Promise<UnitModelResult>
  captureStill(camera: 'upper' | 'lower'): Promise<Uint8Array>
  /**
   * A still at the sensor's full size (2592×1944), where the yCube dot codes
   * are readable (#224). Occasional and on demand only; an older hald has none.
   */
  captureFull?(camera: 'upper' | 'lower'): Promise<Uint8Array>
  /** Frames the last still from this camera refused as damaged, retries included. */
  damagedFrames?(camera: 'upper' | 'lower'): number
  /** Of the boots on record, how many the USB hub didn't come up by itself. */
  hubBoots?(): { missing: number, total: number } | null
  /**
   * Readings from sources outside the unit (ADR 0033); only the client
   * `createHal` returns takes them. Whether the unit's own hardware reads this
   * quantity, which then wins over any source.
   */
  hasOwn?(id: SensorId): boolean
  /**
   * A source's reading of a quantity, current for `freshMs` after its time.
   * True when it is the sensor's current reading; false when it is too old to
   * be, older than the current one, or the unit reads the quantity itself.
   */
  offerExternal?(source: number, id: SensorId, reading: Reading, freshMs: number): boolean
  /** Take a source's readings out of the snapshot now (it was revoked). */
  dropExternal?(source: number): void
  subscribe(listener: (event: HalEvent) => void): Unsubscribe
  close(): Promise<void>
}
