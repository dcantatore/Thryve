/**
 * Store — the persistence boundary. `SqliteStore` (drizzle, on the unit) and
 * `MemoryStore` (tests, browser demo) implement the same interface, so every
 * router, the scheduler and the grow cycle are storage-agnostic.
 */
import type { AutomationRule, RunOutcome } from '../autopilot/types'
import type { NotificationChannel, NotificationRule, NotificationRun } from '../notify/types'
import type { ActivityToken, FeedItem, IosDevice } from '../notify/ios/types'
import type { SensorId } from '../hardware/contract'
import type { Category, Succession, Zone } from '../plants/catalog'
import type { PlanResult, SowingWave } from '../plants/planner'
import type { RegionCalibration } from '../vision/regions'

export interface DeviceSettings {
  unitName: string
  timezone: string
  /** Where the unit is, for curves that follow sunrise and sunset; null until the owner sets it. */
  latitude: number | null
  longitude: number | null
  temperatureUnit: 'C' | 'F'
  waterFullCm: number
  waterEmptyCm: number
  tankCapacityL: number
  thinningReminderDays: number
  rootCheckReminderDays: number
  harvestReminderDays: number
  nutrientReminderDays: number
  apiKey: string
  mqttUrl: string | null
  mqttUsername: string | null
  mqttPassword: string | null
  mqttTlsEnabled: boolean
  mqttTlsInsecure: boolean
  captureIntervalMin: number
  /** How often held telemetry goes to the card in one transaction (ADR-0021); a power cut loses at most this much. */
  telemetryFlushMin: number
  primaryAnalyzer: string
  analysisArtifacts: boolean
  /** Move the pump cycles to the next growth stage's watering preset as the plants age. */
  followGrowCycle: boolean
  /** Light curves Your schedules turned off for a schedule's light preset, to turn back on; null when none. */
  libraryLightsOff: string[] | null
  /** Light curves turning Auto on switched off, to turn back on when it's turned off; null when none. */
  autoLightsOff: string[] | null
  analysisIngestToken: string
  /** Pod boxes the owner moved on the cameras' stills (#143); null keeps the measured defaults. */
  podRegions: RegionCalibration | null
  mirrorEndpoint: string | null
  mirrorBucket: string | null
  mirrorRegion: string
  mirrorPrefix: string
  mirrorAccessKeyId: string | null
  mirrorSecretAccessKey: string | null
  autopilotEnabled: boolean
  /**
   * Pump power, 1–100 % duty: what a run that doesn't name its own speed drives the pump at, and the
   * most any run from core may. 30 by default, seedypod's level; the stock Gardyn firmware runs the
   * pump at 100. hald's `limits.pump_max_duty` still caps it (ADR-0009).
   */
  pumpPower: number
  /** Ramp each pump start up over `pumpSoftStartMs`; off switches it straight on, as stock does. */
  pumpSoftStart: boolean
  /** The soft start's length, 100–10000 ms. */
  pumpSoftStartMs: number
  /**
   * The tower as the owner set it up when they picked the unit's model (ADR-0032): its columns, and
   * the cameras the pods are shared between. Null until they pick one, which keeps a Home's layout.
   * Changed only through `unit.setModel`; the pod count is the pods themselves.
   */
  unitLayout: UnitLayoutSetting | null
  /** HomeKit bridge (ADR 0023); off until turned on in Settings. Changed only through `homekit.setEnabled`. */
  homekitEnabled: boolean
  /** False until the owner picks Welcome → Set up a new garden, or restores a backup. */
  setupComplete: boolean
  /** Push notifications kill switch: off stops every notification rule. */
  notificationsEnabled: boolean
  /** Global quiet hours (HH:MM local); null = none. */
  notifyQuietStart: string | null
  notifyQuietEnd: string | null
  updatedAt: string
}

export interface UnitLayoutSetting {
  columns: number
  cameras: Array<'upper' | 'lower'>
}

export interface LightSetpoint {
  /** Minutes past local midnight, 0–1439. */
  minute: number
  /** 0–100. */
  level: number
}
/**
 * A curve that follows the sun: each day its setpoints are rewritten from
 * that day's sunrise and sunset, stretched or trimmed about midday to
 * between `minHours` and `maxHours` of full light, and moved `shiftMin`.
 */
/** Which ends of the sun's day the light extends past. */
export type SunExtend = 'both' | 'evening' | 'morning'

export interface SunFollow {
  minHours: number
  maxHours: number
  /** How long each sunrise and sunset ramp takes, centred on the light's on and off times. */
  rampMin: number
  /** Minutes later (or earlier, negative) than the sun's midday the window centres on, or than the sunrise or sunset it's anchored to. */
  shiftMin: number
  /** Where the hours past the sun's day go: split about midday (`both`, the default), all after sunset, or all before sunrise. */
  extend?: SunExtend
  /** Auto: take minHours and maxHours from the grow protocol instead (`AUTO_HOURS`). */
  auto?: boolean
}
export interface LightSpec { setpoints: LightSetpoint[], sun?: SunFollow }
export interface PumpSpec { minute: number, durationS: number, level?: number }

export interface Schedule {
  id: string
  kind: 'light' | 'pump'
  name: string
  enabled: boolean
  /** Bitmask Mon=1 … Sun=64. */
  days: number
  spec: LightSpec | PumpSpec
  createdAt: string
  updatedAt: string
}

export interface ScheduleRun { scheduleId: string, key: string, firedAt: string, result: string }

export interface PumpAttempt {
  runKey: string
  attempt: number
  at: string
  result: 'accepted' | 'refused'
  reason: string | null
  reportedStart: string | null
  requestedS: number
}

export interface LightReceipt {
  at: string
  target: number | null
  reported: number | null
  outcome: 'matched' | 'held' | 'not-matched' | 'unconfirmed' | 'no-target'
  source: 'manual' | 'autopilot' | 'schedule' | null
  fault: string | null
}

export type FrameCheck = 'scored' | 'dark' | 'damaged' | 'unreadable' | 'failed' | 'no-result'
export const MAX_LIGHT_RECEIPTS = 256

export interface AlertQuery { activeOnly?: boolean, kind?: string, since?: string, limit?: number, offset?: number }

export interface AlertRow {
  id: number
  kind: string
  active: boolean
  detail: string
  raisedAt: string
  clearedAt: string | null
  acknowledgedAt: string | null
  dismissedAt: string | null
}

export type GrowStage = 'germination' | 'seedling' | 'vegetative' | 'harvest' | 'ended'
export interface GrowCycle {
  id: string
  startedAt: string
  endedAt: string | null
  stage: GrowStage
  notes: string
  issued: string[]
  /** The grow protocol (ADR-0030); null until germination ends, chosen by the planted crops. */
  protocolId: string | null
  /** Days added to days-since-sowing for the protocol day: Advance and Release move it. */
  shiftDays: number
  /** The held stage and since when, or both null. */
  holdStageId: string | null
  holdSince: string | null
  /** What comes after the protocol: stay in maintenance, switch to `thenScheduleId` when maintenance begins, or a reminder at first harvest. */
  thenKind: ThenKind
  thenScheduleId: string | null
  /** When the chosen Then fired; choosing again clears it. */
  thenDoneAt: string | null
  /** The day each stage began on the unit's calendar, recorded when Advance or Release move the clock. */
  stageStarts: Record<string, string>
}

export type ThenKind = 'stay' | 'schedule' | 'remind'
/** The protocol fields of a grow cycle, as `grow.setProtocol` takes them. */
export type GrowProtocolState = Pick<GrowCycle, 'protocolId' | 'shiftDays' | 'holdStageId' | 'holdSince' | 'thenKind' | 'thenScheduleId' | 'thenDoneAt' | 'stageStarts'>

/** One pump cycle of a saved schedule; `days` is the weekday mask (bit 0 = Monday). */
export interface SavedCycle { minute: number, durationS: number, days: number }
/** One of Your schedules (ADR-0030): a named set of pump cycles, with a light preset if it sets the light. */
export interface SavedSchedule {
  id: string
  name: string
  cycles: SavedCycle[]
  lightPresetId: string | null
  createdAt: string
  updatedAt: string
  lastUsedAt: string | null
}

export type PodStatus = 'empty' | 'seeded' | 'growing' | 'harvest' | 'attention'
export interface Pod {
  slot: number
  plant: string | null
  plantedAt: string | null
  status: PodStatus
  notes: string
  updatedAt: string
  /** When the status last changed. */
  statusSince: string | null
  /** The last time the pod was cut (ADR-0022). */
  lastHarvestAt: string | null
}

/** Whether a pod has anything to lose: a plant, a status other than empty, or a note. */
export function podHolds(p: Pick<Pod, 'plant' | 'status' | 'notes'>): boolean {
  return p.status !== 'empty' || !!p.plant || p.notes.trim() !== ''
}

/** A tower can't be made smaller while the pods it would lose hold something. */
export class PodsInUse extends Error {
  readonly name = 'PodsInUse'
  constructor(readonly slots: number[]) {
    super(`pod${slots.length === 1 ? '' : 's'} ${slots.join(', ')} still hold${slots.length === 1 ? 's' : ''} something`)
  }
}

export type PodPatch = Partial<Omit<Pod, 'slot' | 'updatedAt' | 'statusSince'>>
/** fromSlot means an owner-confirmed physical move, never an inference. */
export interface PodChange { slot: number, patch: PodPatch, fromSlot?: number }
export interface PlantLife {
  id: number
  plant: string
  plantedAt: string | null
  slot: number | null
  startedAt: string
  endedAt: string | null
}
export const PLANT_EVENT_KINDS = ['sowed', 'recorded', 'moved', 'note', 'harvested', 'removed'] as const
export interface PlantEvent {
  id: number
  lifeId: number
  at: string
  kind: typeof PLANT_EVENT_KINDS[number]
  slot: number
  fromSlot: number | null
  note: string | null
}
export const MAX_CORE_STARTS = 100
export interface CoreStart { at: string, version: string }

/** A plant profile's key: its name trimmed and in lower case, so "Basil " and "basil" are one profile. */
export const profileKey = (name: string): string => name.trim().toLowerCase()

/** Per-crop harvest knowledge (ADR-0022); every field but the name is optional. */
export interface PlantProfile {
  /** The name in lower case, trimmed: what pods are matched by. */
  key: string
  name: string
  harvestMinDays: number | null
  harvestMaxDays: number | null
  targetCover: number | null
  notes: string
  source: 'user' | 'agent'
  updatedAt: string
}

/** A plant added to the planner catalog on this unit (#130), merged after Gardyn's built-in ones. */
export interface CustomPlant {
  /** Slug of the name at creation; stable across renames. */
  id: string
  name: string
  category: Category
  zone: Zone
  /** First harvest window in months after starting the yCube. */
  harvestMonths: [number, number]
  careLevel: 'beginner' | 'intermediate' | 'expert' | null
  /** 'large' plants shade neighbours; the planner spaces them apart. */
  size: 'large' | 'normal'
  succession: Succession
  source: 'user' | 'agent'
  createdAt: string
  updatedAt: string
}

export interface Capture { id: string, camera: 'upper' | 'lower', ts: string, path: string, bytes: number }

/** A saved pod plan: what was asked for, where it goes, and when each wave is sown. */
export interface PlanRow {
  id: string
  name: string
  model: 'home' | 'studio' | 'nursery'
  mode: 'staggered' | 'batch'
  request: { plantId: string, count: number }[]
  layout: PlanResult
  sowing: SowingWave[]
  createdAt: string
  updatedAt: string
  appliedAt: string | null
  /** Sow reminders already raised, so each fires once. */
  issued: string[]
}
/** One measurement of one pod in one capture by one analyser (ADR-0019). */
export interface AnalysisRow {
  captureId: string
  ts: string
  camera: 'upper' | 'lower'
  analyzer: string
  version: number
  source: 'device' | 'remote'
  slot: number
  metric: string
  value: number
  detail: Record<string, unknown> | null
  artifact: string | null
}
export interface AnalysisPoint { ts: string, value: number, captureId: string }
export interface LatestAnalysisQuery {
  analyzer: string
  metric: string
  slots: readonly number[]
  fromTs: string
}
export type AgreementReading = Pick<AnalysisRow, 'captureId' | 'slot' | 'analyzer' | 'version' | 'metric' | 'value' | 'detail'>
export interface OmittedAnalysisSlots {
  captureId: string
  runs: Array<{ analyzer: string, version: number }>
  slots: number[]
}
/** What the table holds per analyser@version. */
export interface AnalyzerStats { analyzer: string, version: number, source: 'device' | 'remote', rows: number, captures: number, firstTs: string, lastTs: string }
export interface TelemetryPoint { ts: string, sensor: SensorId, value: number }

export type ReadingQuality = 'good' | 'stale' | 'suspect'

export interface QualitySample { ts: string, sensor: string, quality: ReadingQuality }

export interface QualityCounts { samples: number, good: number, suspect: number }

export interface TrustedShare { trustedPct: number | null, samples: number, trusted: number, hours: number }

export interface PumpRun {
  id: number
  startedAt: string
  endedAt: string | null
  durationS: number
  source: 'scheduled' | 'manual'
  scheduleId: string | null
  scheduledDurationS: number | null
  fault: string | null
  level: number | null
}
/** One off-card backup attempt (ADR-0021). A finished download counts as a success. */
export interface BackupRecord {
  id: number
  ts: string
  destination: 'download' | 'bucket'
  name: string
  bytes: number
  ok: boolean
  detail: string
}
/** What can be done to the tank (ADR-0029); chores count from the last one of their kind. */
export const TANK_ACTION_KINDS = ['feed', 'top_off', 'refresh', 'ph_down', 'ph_up', 'clean', 'trim_roots', 'thin', 'other'] as const
export type TankActionKind = typeof TANK_ACTION_KINDS[number]
export const TANK_UNITS = ['tsp', 'tbsp', 'mL', 'L', 'gal', 'g'] as const
export type TankUnit = typeof TANK_UNITS[number]

/** One thing done to the tank, so readings can be attributed to it: "fed 1 tsp MaxiGro". */
export interface TankAction {
  id: number
  /** When it was done. */
  ts: string
  kind: TankActionKind
  amount: number | null
  unit: TankUnit | null
  product: string | null
  note: string
  source: 'user' | 'agent'
  /** When it was logged. */
  createdAt: string
}

/**
 * What a pod shows in a capture (#184), the classes a pod classifier is trained on.
 * `empty` is a capped pod with no yCube; `seeded` has a yCube in but nothing up yet.
 */
export const POD_LABELS = ['empty', 'seeded', 'sprouted', 'growing', 'ready', 'unhealthy'] as const
export type PodLabelValue = typeof POD_LABELS[number]

/** The grower's label for one pod in one capture. */
export interface PodLabel {
  captureId: string
  /** The capture's time and camera. */
  ts: string
  camera: 'upper' | 'lower'
  slot: number
  label: PodLabelValue
  labelledAt: string
  /** The pod's plant and sowing date when it was first labelled; null when it had none. */
  plant: string | null
  plantedAt: string | null
  /** How it was saved (#261): picked with no suggestion, the suggestion accepted, or the suggestion corrected. */
  source: PodLabelSource
  /** What the tagger suggested; null when it suggested nothing. */
  suggested: PodLabelValue | null
  /** Where the suggestion came from: `carry`, `record` or `pod-state@<version>`; null with none. */
  suggestedBy: string | null
  /** The model's confidence, when the model made the suggestion. */
  suggestedConfidence: number | null
}

export const LABEL_SOURCES = ['picked', 'accepted', 'corrected'] as const
export type PodLabelSource = typeof LABEL_SOURCES[number]
type Suggestion = 'source' | 'suggested' | 'suggestedBy' | 'suggestedConfidence'
/** A label to save: without a suggestion it is `picked`. */
export type PodLabelInput = Omit<PodLabel, Suggestion> & Partial<Pick<PodLabel, Suggestion>>

/** Where a page of labels ends: the last row's capture time, capture and pod. */
export interface PodLabelCursor { ts: string, captureId: string, slot: number }

/** A suggestion the grower dismissed on one photo (#261): the pod isn't visible there, or isn't a pod. Not a label. */
export interface SuggestionDismissal {
  captureId: string
  /** The capture's time, denormalised so the export's window never joins. */
  ts: string
  slot: number
  dismissedAt: string
}

/**
 * A yCube dot code (#224): four marks read away from the solid dot, each `o`
 * open, `|` bar, `/` slanted bar or `h` half filled.
 */
export const POD_CODE = /^[o|/h]{4}$/

/** A code the owner has said is this plant (#224). Only confirmed pairs are kept. */
export interface PodCodePair {
  code: string
  plant: string
  confirmedAt: string
}

/** What the last pod-ID still of a pod's camera read under it (#224). */
export interface PodCodeRead {
  slot: number
  camera: 'upper' | 'lower'
  /** Null when nothing was read with enough confidence. */
  code: string | null
  confidence: number
  /** When the pod-ID still was taken. */
  ts: string
}

/** One sample of the SD card's sectors-written counter; `bytes` were written since the previous sample. */
export interface FlashSample { ts: string, sectors: number, bytes: number }

export interface Store {
  diagnostics: {
    recordAttempt(attempt: PumpAttempt): void
    attempts(keys: string[]): PumpAttempt[]
    recordLight(receipt: LightReceipt): void
    lights(limit: number): LightReceipt[]
    markFrame(id: string, check: FrameCheck): void
    frame(id: string): FrameCheck | null
    frameProblems(since: string, limit: number): Array<{ captureId: string, camera: Capture['camera'], ts: string, check: FrameCheck }>
    recordCoreStart(start: CoreStart): void
    coreStarts(limit: number): CoreStart[]
  }
  settings: {
    get(): DeviceSettings
    update(patch: Partial<Omit<DeviceSettings, 'updatedAt'>>): DeviceSettings
  }
  schedules: {
    list(): Schedule[]
    get(id: string): Schedule | null
    upsert(s: Omit<Schedule, 'createdAt' | 'updatedAt'> & Partial<Pick<Schedule, 'createdAt'>>): Schedule
    remove(id: string): boolean
    /** Returns false if the key was already recorded (idempotent firing). */
    recordRun(run: ScheduleRun): boolean
    /** What came of a recorded run (`fired`, `refused: <why>`); a key never recorded is left alone. */
    setRunResult(key: string, result: string): void
    recentRuns(limit?: number): ScheduleRun[]
  }
  alerts: {
    list(opts?: AlertQuery): AlertRow[]
    /**
     * Raise (or refresh detail of) the active alert of this kind. A raise is always written.
     * `live` marks a refresh as a reading that changes every sample: it stays in memory, `list`
     * shows it, and it reaches the row with the next clear, acknowledge or dismiss (ADR-0021).
     */
    raise(kind: string, detail: string, ts: string, opts?: { live?: boolean }): AlertRow
    clear(kind: string, ts: string): AlertRow | null
    acknowledge(id: number, ts: string): AlertRow | null
    dismiss(id: number, ts: string): AlertRow | null
  }
  grow: {
    current(): GrowCycle | null
    start(ts: string, notes?: string): GrowCycle
    /** Move the open cycle's start, with its stage and issued reminders as of then; null with none open. */
    setStart(ts: string, stage: GrowStage, issued: string[]): GrowCycle | null
    setStage(stage: GrowStage, ts: string): GrowCycle | null
    markIssued(reminder: string): void
    /** Change the open cycle's protocol fields; null with no open cycle. */
    setProtocol(patch: Partial<GrowProtocolState>): GrowCycle | null
    end(ts: string): GrowCycle | null
    history(): GrowCycle[]
  }
  pods: {
    list(): Pod[]
    /** A changed status also moves `statusSince` to `ts`. */
    update(slot: number, patch: PodPatch, ts: string): Pod
    apply(changes: PodChange[], ts: string): Pod[]
    /**
     * Make the tower hold `count` pods: slots it gains start empty, slots past `count` go.
     * Throws `PodsInUse`, changing nothing, while a slot that would go holds something.
     */
    resize(count: number, ts: string): Pod[]
  }
  plantJournal: {
    active(): PlantLife[]
    archive(limit: number, before?: number): PlantLife[]
    get(id: number): PlantLife | null
    events(id: number): PlantEvent[]
  }
  plants: {
    list(): PlantProfile[]
    upsert(p: Omit<PlantProfile, 'key' | 'updatedAt'>, ts: string): PlantProfile
    remove(name: string): boolean
  }
  customPlants: {
    /** Oldest first. */
    list(): CustomPlant[]
    get(id: string): CustomPlant | null
    upsert(p: Omit<CustomPlant, 'createdAt' | 'updatedAt'>, ts: string): CustomPlant
    remove(id: string): boolean
  }
  scheduleLibrary: {
    /** Oldest first. */
    list(): SavedSchedule[]
    get(id: string): SavedSchedule | null
    upsert(s: Omit<SavedSchedule, 'createdAt' | 'updatedAt' | 'lastUsedAt'>, ts: string): SavedSchedule
    markUsed(id: string, ts: string): void
    remove(id: string): boolean
  }
  captures: {
    add(c: Capture): void
    list(camera?: 'upper' | 'lower', limit?: number): Capture[]
    /** Earliest or latest entries in a half-open occupancy window. */
    during(camera: 'upper' | 'lower', start: string, end: string | null, limit: number, oldest?: boolean): Capture[]
    /** Capture count and recorded bytes in the inclusive timestamp window. */
    totals(fromTs: string, toTs: string): { count: number, bytes: number }
    get(id: string): Capture | null
    prune(camera: 'upper' | 'lower', keep: number): Capture[]
  }
  telemetry: {
    /** Held in memory until the next `flush` (ADR-0021); `range` sees it straight away. */
    add(points: TelemetryPoint[]): void
    range(sensor: SensorId, fromTs: string, toTs: string, maxPoints?: number): TelemetryPoint[]
    /** Unreduced history in timestamp order, with bounded reads for streaming. */
    scan(sensor: SensorId, fromTs: string, toTs: string): Iterable<TelemetryPoint>
    count(sensor: SensorId, fromTs: string, toTs: string): number
    /** Writes held rows in one transaction. A failed write keeps them for the next try. */
    flush(): void
    /** Keeps each sensor's first row of each `bucketMin` in [fromTs, toTs), in one transaction, and says how many went. */
    thin(sensors: readonly SensorId[], fromTs: string, toTs: string, bucketMin: number): number
    /** The first stored row's time, which is where thinning starts. */
    oldestTs(): string | null
  }
  sensorQuality: {
    add(samples: QualitySample[]): void
    at(sensor: string, timestamps: string[]): QualitySample[]
    range(sensor: string, fromTs: string, toTs: string): QualitySample[]
    counts(sensor: string, fromTs: string, toTs: string): QualityCounts
    trustedShare(sensor: string, nowTs: string, windowS: number): TrustedShare
  }
  pumpRuns: {
    open(startedAt: string, level: number | null, recent: ScheduleRun[]): PumpRun
    close(endedAt: string, fault: string | null): PumpRun | null
    list(opts?: { from?: string, to?: string, limit?: number }): PumpRun[]
  }
  counters: {
    add(key: string, delta: number, ts: string): number
    get(key: string): number
  }
  backups: {
    add(r: Omit<BackupRecord, 'id'>): BackupRecord
    /** Newest first. */
    list(limit?: number): BackupRecord[]
    lastSuccess(destination?: BackupRecord['destination']): BackupRecord | null
  }
  flash: {
    add(sample: FlashSample): void
    last(): FlashSample | null
    /** Samples at or after `fromTs`, oldest first. */
    since(fromTs: string): FlashSample[]
    prune(beforeTs: string): number
  }
  analyses: {
    /** Upsert on (capture, analyser, version, slot, metric): re-running is idempotent. */
    /** If present, drop device scores from these removed boxes for the versions just scored. */
    add(rows: AnalysisRow[], omitted?: OmittedAnalysisSlots): void
    /** Oldest → newest for one pod; `version` defaults to the newest version that has rows. */
    series(q: { analyzer: string, version?: number, slot: number, metric: string, limit?: number }): AnalysisPoint[]
    forCapture(captureId: string): AnalysisRow[]
    /** Agreement metrics on labelled capture/slot pairs, with only the fields required to score them. */
    agreementReadings(): AgreementReading[]
    /** Latest row per requested slot from the analyser's newest version, ordered by slot. No older-version fallback. */
    latestBySlot(q: LatestAnalysisQuery): AnalysisRow[]
    /** Remove what the unit itself scored for one capture; remote results stay. */
    removeDevice(captureId: string): void
    /** Rows whose capture time falls in [fromTs, toTs], oldest first. */
    range(fromTs: string, toTs: string): AnalysisRow[]
    /** Bounded, chronological pages for exports. New rows after the scan begins are excluded. */
    scan(fromTs: string, toTs: string): Iterable<AnalysisRow>
    /** The latest version with stored results, or null if the analyser has none. */
    latestVersion(analyzer: string): number | null
    count(fromTs: string, toTs: string): number
    stats(): AnalyzerStats[]
  }
  podLabels: {
    /**
     * Upsert on (capture, slot): relabelling a pod replaces its label. The plant
     * snapshot from the first labelling stays, unless it was null.
     */
    set(l: PodLabelInput): PodLabel
    remove(captureId: string, slot: number): boolean
    /** By slot. */
    forCapture(captureId: string): PodLabel[]
    /** Labels whose capture time falls in [fromTs, toTs], oldest first, then by slot. */
    range(fromTs: string, toTs: string): PodLabel[]
    /** One pod's newest `limit` labels whose capture time falls in [from, to] (either end open), oldest first. */
    forSlot(slot: number, q: { from?: string, to?: string, limit: number }): PodLabel[]
    count(fromTs: string, toTs: string): number
    /** Newest capture first, then by pod; `before` continues after a page's last row. */
    list(q: { label?: PodLabelValue, camera?: 'upper' | 'lower', limit: number, before?: PodLabelCursor }): PodLabel[]
    /** How many pods carry each label. */
    counts(): Record<PodLabelValue, number>
    /** How many labels each source and suggester saved, by source then suggester (none first). */
    bySource(): Array<{ source: PodLabelSource, suggestedBy: string | null, n: number }>
    /** Each pod's label on the newest capture before `ts` that labelled it (the first by id on a tie), by slot. */
    lastBefore(ts: string): PodLabel[]
    /** Labelled captures, newest first, with how many of their pods are labelled. */
    captures(limit?: number): Array<{ captureId: string, ts: string, camera: 'upper' | 'lower', pods: number }>
  }
  /** Suggestions dismissed per photo and pod (#261), kept apart from labels so no count or export of labels sees them. */
  dismissals: {
    /** Upsert on (capture, slot): dismissing again keeps the first time. */
    dismiss(d: SuggestionDismissal): SuggestionDismissal
    restore(captureId: string, slot: number): boolean
    /** By slot. */
    forCapture(captureId: string): SuggestionDismissal[]
    /** Dismissals whose capture time falls in [fromTs, toTs], oldest first, then by slot. */
    range(fromTs: string, toTs: string): SuggestionDismissal[]
  }
  podCodes: {
    /** Owner-confirmed pairs, by code. */
    pairs(): PodCodePair[]
    pair(code: string): PodCodePair | null
    /** Upsert on code: a correction replaces the plant. */
    confirm(code: string, plant: string, ts: string): PodCodePair
    forget(code: string): boolean
    /** The latest read of every pod, by slot. */
    reads(): PodCodeRead[]
    /** Replace one camera's reads with a new pod-ID still's. */
    setReads(camera: 'upper' | 'lower', reads: PodCodeRead[]): void
  }
  notifications: {
    channels: {
      list(): NotificationChannel[]
      get(id: number): NotificationChannel | null
      create(ch: Omit<NotificationChannel, 'id' | 'createdAt' | 'updatedAt'>, ts: string): NotificationChannel
      update(id: number, patch: Partial<Omit<NotificationChannel, 'id' | 'createdAt' | 'updatedAt'>>, ts: string): NotificationChannel | null
      remove(id: number): boolean
    }
    rules: {
      list(): NotificationRule[]
      get(id: number): NotificationRule | null
      create(rule: Omit<NotificationRule, 'id' | 'createdAt' | 'updatedAt'>, ts: string): NotificationRule
      update(id: number, patch: Partial<Omit<NotificationRule, 'id' | 'createdAt' | 'updatedAt'>>, ts: string): NotificationRule | null
      remove(id: number): boolean
    }
    runs: {
      add(run: Omit<NotificationRun, 'id'>): void
      /** Newest first. */
      list(q?: { ruleId?: number, limit?: number }): NotificationRun[]
      prune(beforeTs: string): number
    }
    /** The iPhone app channel: registered phones, Live Activity tokens, and the feed they catch up from. */
    ios: {
      devices: {
        list(): IosDevice[]
        get(deviceId: string): IosDevice | null
        upsert(d: Omit<IosDevice, 'createdAt' | 'updatedAt'>, ts: string): IosDevice
        setToken(deviceId: string, token: string | null, ts: string): void
        remove(deviceId: string): boolean
      }
      activityTokens: {
        list(): ActivityToken[]
        /** One "start" token per phone, one "update" token per activity. */
        upsert(t: Omit<ActivityToken, 'updatedAt'>, ts: string): void
        removeToken(token: string): void
        removeKind(kind: ActivityToken['kind']): void
        removeDevice(deviceId: string): void
      }
      feed: {
        add(item: Omit<FeedItem, 'id'>): FeedItem
        /** Oldest first. */
        after(afterId: number, limit: number): FeedItem[]
        latestId(): number | null
        /** Keep only the newest `keep`. */
        prune(keep: number): void
      }
    }
  }
  automations: {
    list(): Automation[]
    get(id: number): Automation | null
    create(rule: Omit<AutomationRule, 'id'>, ts: string): Automation
    update(id: number, patch: Partial<Omit<AutomationRule, 'id'>>, ts: string): Automation | null
    remove(id: number): boolean
    addRun(run: Omit<AutomationRun, 'id'>): void
    /** Newest first. */
    runs(q?: { automationId?: number, limit?: number }): AutomationRun[]
    /** Drop runs older than `beforeTs`; returns how many went. */
    pruneRuns(beforeTs: string): number
  }
  tankActions: {
    add(a: Omit<TankAction, 'id' | 'createdAt'>, createdAt: string): TankAction
    /** Newest first by when it was done. */
    list(q?: { kind?: TankActionKind, limit?: number }): TankAction[]
    remove(id: number): boolean
  }
  plans: {
    list(): PlanRow[]
    get(id: string): PlanRow | null
    save(p: Omit<PlanRow, 'createdAt' | 'updatedAt' | 'appliedAt' | 'issued'>): PlanRow
    remove(id: string): boolean
    markApplied(id: string, ts: string): PlanRow | null
    markIssued(id: string, key: string): void
  }
  close(): void
}

export interface Automation extends AutomationRule { createdAt: string, updatedAt: string }
export interface AutomationRun { id: number, automationId: number, firedAt: string, outcome: RunOutcome, detail: unknown }

export const DEFAULT_SETTINGS: Omit<DeviceSettings, 'updatedAt'> = {
  unitName: 'Gardyn',
  timezone: 'UTC',
  latitude: null,
  longitude: null,
  temperatureUnit: 'C',
  waterFullCm: 5,
  waterEmptyCm: 20,
  tankCapacityL: 19,
  thinningReminderDays: 14,
  rootCheckReminderDays: 21,
  harvestReminderDays: 35,
  nutrientReminderDays: 7,
  apiKey: '',
  mqttUrl: null,
  mqttUsername: null,
  mqttPassword: null,
  mqttTlsEnabled: false,
  mqttTlsInsecure: false,
  captureIntervalMin: 60,
  telemetryFlushMin: 5,
  primaryAnalyzer: 'green-threshold',
  analysisArtifacts: false,
  followGrowCycle: true,
  libraryLightsOff: null,
  autoLightsOff: null,
  analysisIngestToken: '',
  podRegions: null,
  mirrorEndpoint: null,
  mirrorBucket: null,
  mirrorRegion: 'auto',
  mirrorPrefix: '',
  mirrorAccessKeyId: null,
  mirrorSecretAccessKey: null,
  autopilotEnabled: true,
  pumpPower: 30,
  pumpSoftStart: true,
  pumpSoftStartMs: 1500,
  unitLayout: null,
  homekitEnabled: false,
  setupComplete: false,
  notificationsEnabled: true,
  notifyQuietStart: null,
  notifyQuietEnd: null,
}
