/**
 * seedypod.db — configuration and state. Telemetry is downsampled into the
 * same file (one unit, modest volume); split into a second DB like sleepypod's
 * biometrics.db only if it grows.
 */
import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import type { UnitLayoutSetting } from '../store/types'
import type { RegionCalibration } from '../vision/regions'

export const deviceSettings = sqliteTable('device_settings', {
  id: integer().primaryKey().default(1),
  unitName: text().notNull().default('Gardyn'),
  timezone: text().notNull().default('UTC'),
  /** For light curves that follow the sun; null until set. */
  latitude: real(),
  longitude: real(),
  temperatureUnit: text({ enum: ['C', 'F'] }).notNull().default('C'),
  /** Tank calibration: sensor→surface distance when full / empty (cm). */
  waterFullCm: real().notNull().default(5),
  waterEmptyCm: real().notNull().default(20),
  tankCapacityL: real().notNull().default(19),
  /** Reminders (days after cycle start; 0 disables). */
  thinningReminderDays: integer().notNull().default(14),
  rootCheckReminderDays: integer().notNull().default(21),
  harvestReminderDays: integer().notNull().default(35),
  nutrientReminderDays: integer().notNull().default(7),
  /** Optional API key for non-localhost REST/MCP (empty = off). */
  apiKey: text().notNull().default(''),
  /** Core-level MQTT bridge (ADR-0013); unset = dormant. */
  mqttUrl: text(),
  mqttUsername: text(),
  mqttPassword: text(),
  mqttTlsEnabled: integer({ mode: 'boolean' }).notNull().default(false),
  mqttTlsInsecure: integer({ mode: 'boolean' }).notNull().default(false),
  captureIntervalMin: integer().notNull().default(60),
  telemetryFlushMin: integer().notNull().default(5),
  /** Analyser whose green fraction drives pod trends (ADR-0019). */
  primaryAnalyzer: text().notNull().default('green-threshold'),
  /** Store large analyser outputs (masks) in the blob sink. */
  analysisArtifacts: integer({ mode: 'boolean' }).notNull().default(false),
  /** Move the pump cycles to the next growth stage's watering preset as the plants age. */
  followGrowCycle: integer({ mode: 'boolean' }).notNull().default(true),
  /** Light curves Your schedules turned off for a schedule's light preset, to turn back on (ADR-0030). */
  libraryLightsOff: text({ mode: 'json' }).$type<string[]>(),
  /** Light curves turning Auto on switched off, to turn back on when it's turned off. */
  autoLightsOff: text({ mode: 'json' }).$type<string[]>(),
  /** Bearer token for POST /api/analyses/results; empty = ingest off. */
  analysisIngestToken: text().notNull().default(''),
  /** JSON: pod boxes moved per camera and slot, as fractions of the frame (#143); null = measured defaults. */
  podRegions: text({ mode: 'json' }).$type<RegionCalibration>(),
  /** Opt-in S3-compatible mirror for stills and artifacts; unset = off. */
  mirrorEndpoint: text(),
  mirrorBucket: text(),
  mirrorRegion: text().notNull().default('auto'),
  mirrorPrefix: text().notNull().default(''),
  mirrorAccessKeyId: text(),
  mirrorSecretAccessKey: text(),
  /** Autopilot kill switch (ADR-0020): off stops every rule and drops their light leases. */
  autopilotEnabled: integer({ mode: 'boolean' }).notNull().default(true),
  /** JSON: the tower's columns and the cameras its pods are shared between, set with the unit's model (ADR-0037); null = a Home's. */
  unitLayout: text({ mode: 'json' }).$type<UnitLayoutSetting>(),
  /** HomeKit bridge (ADR 0023): off by default; set through homekit.setEnabled once the bridge started. */
  homekitEnabled: integer({ mode: 'boolean' }).notNull().default(false),
  /** Off on a new database so the first run opens on Welcome (ADR-0021); databases from before it migrate as set up. */
  setupComplete: integer({ mode: 'boolean' }).notNull().default(true),
  /** Outbound notifications (ADR-0032): where pod events go; off until the owner picks one. */
  notifyTarget: text({ enum: ['off', 'ntfy', 'webhook'] }).notNull().default('off'),
  ntfyServer: text().notNull().default('https://ntfy.sh'),
  ntfyTopic: text(),
  webhookUrl: text(),
  webhookFormat: text({ enum: ['json', 'discord', 'slack'] }).notNull().default('json'),
  webhookSecret: text(),
  /** Event groups that notify; null = the defaults (alerts, reminders, autopilot). */
  notifyGroups: text({ mode: 'json' }).$type<string[]>(),
  updatedAt: text().notNull(),
})

export const schedules = sqliteTable('schedules', {
  id: text().primaryKey(),
  kind: text({ enum: ['light', 'pump'] }).notNull(),
  name: text().notNull(),
  enabled: integer({ mode: 'boolean' }).notNull().default(true),
  /** Bitmask Mon=1 … Sun=64; 127 = every day. */
  days: integer().notNull().default(127),
  /** JSON: light → {setpoints:[{minute, level}]}; pump → {minute, durationS, level?} */
  spec: text().notNull(),
  createdAt: text().notNull(),
  updatedAt: text().notNull(),
})

export const scheduleRuns = sqliteTable('schedule_runs', {
  id: integer().primaryKey({ autoIncrement: true }),
  scheduleId: text().notNull(),
  /** Idempotency key: `${scheduleId}:${localDate}:${minute}` */
  key: text().notNull().unique(),
  firedAt: text().notNull(),
  result: text().notNull(),
})

export const alerts = sqliteTable('alerts', {
  id: integer().primaryKey({ autoIncrement: true }),
  /** HAL kinds (water_low, pump_fault, …) or core kinds (reminder_thinning, hal_offline, …). */
  kind: text().notNull(),
  active: integer({ mode: 'boolean' }).notNull().default(true),
  detail: text().notNull().default(''),
  raisedAt: text().notNull(),
  clearedAt: text(),
  acknowledgedAt: text(),
  dismissedAt: text(),
}, t => [index('alerts_kind_active').on(t.kind, t.active)])

export const growCycles = sqliteTable('grow_cycles', {
  id: text().primaryKey(),
  startedAt: text().notNull(),
  endedAt: text(),
  stage: text({ enum: ['germination', 'seedling', 'vegetative', 'harvest', 'ended'] }).notNull().default('germination'),
  notes: text().notNull().default(''),
  /** Reminders already issued for this cycle, JSON string[]. */
  issued: text().notNull().default('[]'),
  /** The grow protocol (ADR-0030); null until germination ends, chosen by the planted crops. */
  protocolId: text(),
  /** Days added to days-since-sowing for the protocol day: Advance and Release move it. */
  shiftDays: integer().notNull().default(0),
  holdStageId: text(),
  holdSince: text(),
  thenKind: text({ enum: ['stay', 'schedule', 'remind'] }).notNull().default('stay'),
  thenScheduleId: text(),
  /** When the chosen Then fired; choosing again clears it. */
  thenDoneAt: text(),
  /** The day each stage began, JSON { stageId: YYYY-MM-DD }, kept when Advance or Release move the clock. */
  stageStarts: text().notNull().default('{}'),
})

export const pods = sqliteTable('pods', {
  slot: integer().primaryKey(),
  plant: text(),
  plantedAt: text(),
  status: text({ enum: ['empty', 'seeded', 'growing', 'harvest', 'attention'] }).notNull().default('empty'),
  notes: text().notNull().default(''),
  updatedAt: text().notNull(),
  /** When the status last changed, for "ready for 2 d". */
  statusSince: text(),
  /** The last cut (ADR-0022): camera readiness counts only photos after it. */
  lastHarvestAt: text(),
})

/** The sprouting tray beside the tower (src/plants/nursery.ts): what each nursery pod holds and the tower pod it waits for. */
export const nurseryPods = sqliteTable('nursery_pods', {
  slot: integer().primaryKey(),
  plant: text(),
  /** Sow date, YYYY-MM-DD; null while only planned. */
  plantedAt: text(),
  status: text({ enum: ['empty', 'planned', 'seeded', 'sprouted'] }).notNull().default('empty'),
  notes: text().notNull().default(''),
  /** The tower pod it goes to. */
  targetSlot: integer(),
  /** When it moves: after the harvest of `triggerSlot` (else the target), or on `triggerDate`; null when the target frees. */
  trigger: text({ enum: ['harvest', 'date'] }),
  triggerSlot: integer(),
  triggerDate: text(),
  updatedAt: text().notNull(),
})

/**
 * Optional per-crop harvest knowledge (ADR-0022), keyed by the plant's name in
 * lower case. Entered by hand or filled in by an agent over MCP; the camera's
 * estimate works without any.
 */
export const plantProfiles = sqliteTable('plant_profiles', {
  key: text().primaryKey(),
  name: text().notNull(),
  /** Harvest window, days from planting. */
  harvestMinDays: integer(),
  harvestMaxDays: integer(),
  /** Leaf cover (green fraction, 0–1) at which the plant is ready to cut. */
  targetCover: real(),
  notes: text().notNull().default(''),
  source: text({ enum: ['user', 'agent'] }).notNull().default('user'),
  updatedAt: text().notNull(),
})

export const captures = sqliteTable('captures', {
  id: text().primaryKey(),
  camera: text({ enum: ['upper', 'lower'] }).notNull(),
  ts: text().notNull(),
  path: text().notNull(),
  bytes: integer().notNull(),
}, t => [index('captures_camera_ts').on(t.camera, t.ts)])

export const telemetry = sqliteTable('telemetry', {
  id: integer().primaryKey({ autoIncrement: true }),
  ts: text().notNull(),
  sensor: text().notNull(),
  value: real().notNull(),
}, t => [index('telemetry_sensor_ts').on(t.sensor, t.ts)])

export const counters = sqliteTable('counters', {
  key: text().primaryKey(),
  value: real().notNull().default(0),
  updatedAt: text().notNull(),
})

/** Off-card backups (ADR-0021): every download and bucket upload, kept as a log for the staleness alert and Settings → Backup. */
export const backups = sqliteTable('backups', {
  id: integer().primaryKey({ autoIncrement: true }),
  ts: text().notNull(),
  destination: text().notNull(),
  name: text().notNull(),
  bytes: integer().notNull().default(0),
  ok: integer({ mode: 'boolean' }).notNull(),
  detail: text().notNull().default(''),
}, t => [index('backups_ts').on(t.ts)])

/** Hourly samples of the SD card's sectors-written counter (ADR-0021); `bytes` is the write since the previous sample. */
export const flashSamples = sqliteTable('flash_samples', {
  ts: text().primaryKey(),
  sectors: integer().notNull(),
  bytes: integer().notNull(),
})

/**
 * Capture analysis results (ADR-0019): one row per capture × analyser@version
 * × pod × metric, so analysers compare on shared captures and a re-run at a
 * new version sits beside the old rows instead of replacing them.
 */
export const analysisResults = sqliteTable('analysis_results', {
  id: integer().primaryKey({ autoIncrement: true }),
  captureId: text().notNull(),
  /** Capture timestamp, denormalised so series queries never join. */
  ts: text().notNull(),
  camera: text({ enum: ['upper', 'lower'] }).notNull(),
  analyzer: text().notNull(),
  version: integer().notNull(),
  source: text({ enum: ['device', 'remote'] }).notNull(),
  slot: integer().notNull(),
  metric: text().notNull(),
  value: real().notNull(),
  /** Small JSON; large outputs live in the blob sink under `artifact`. */
  detail: text(),
  artifact: text(),
}, t => [
  uniqueIndex('analysis_results_key').on(t.captureId, t.analyzer, t.version, t.slot, t.metric),
  index('analysis_results_series').on(t.analyzer, t.metric, t.slot, t.ts),
])

/**
 * What the grower says each pod shows in a capture (#184): the ground truth a
 * trained pod classifier learns from (ADR-0019). One label per capture and pod;
 * relabelling replaces it. Rows outlive the capture's pruning, so a season of
 * labels survives on a mirrored unit.
 */
export const podLabels = sqliteTable('pod_labels', {
  id: integer().primaryKey({ autoIncrement: true }),
  captureId: text().notNull(),
  /** Capture timestamp and camera, denormalised so the export's window never joins. */
  ts: text().notNull(),
  camera: text({ enum: ['upper', 'lower'] }).notNull(),
  slot: integer().notNull(),
  label: text({ enum: ['empty', 'seeded', 'sprouted', 'growing', 'ready', 'unhealthy'] }).notNull(),
  labelledAt: text().notNull(),
  /** The pod's plant and sowing date when it was first labelled, so its history keeps them after a replant. */
  plant: text(),
  plantedAt: text(),
  /** Picked with no suggestion, a suggestion accepted, or one corrected (#261). */
  source: text({ enum: ['picked', 'accepted', 'corrected'] }).notNull().default('picked'),
  suggested: text({ enum: ['empty', 'seeded', 'sprouted', 'growing', 'ready', 'unhealthy'] }),
  /** `carry`, `record` or `pod-state@<version>`. */
  suggestedBy: text(),
  /** The model's confidence, when the model made the suggestion. */
  suggestedConfidence: real(),
}, t => [
  uniqueIndex('pod_labels_key').on(t.captureId, t.slot),
  index('pod_labels_ts').on(t.ts),
])

/**
 * Suggestions the grower dismissed (#261), per capture and pod: the pod can't be
 * seen there, or its box isn't on a pod. Not labels, so label counts never see them.
 */
export const suggestionDismissals = sqliteTable('suggestion_dismissals', {
  captureId: text().notNull(),
  /** Capture timestamp, denormalised so the export's window never joins. */
  ts: text().notNull(),
  slot: integer().notNull(),
  dismissedAt: text().notNull(),
}, t => [
  uniqueIndex('suggestion_dismissals_key').on(t.captureId, t.slot),
  index('suggestion_dismissals_ts').on(t.ts),
])

/** Owner-confirmed yCube dot code → plant pairs (#224). Unconfirmed pairs are never stored. */
export const podCodes = sqliteTable('pod_codes', {
  code: text().primaryKey(),
  plant: text().notNull(),
  confirmedAt: text().notNull(),
})

/** The latest dot-code read of each pod, from its camera's last pod-ID still (#224). */
export const podCodeReads = sqliteTable('pod_code_reads', {
  slot: integer().primaryKey(),
  camera: text({ enum: ['upper', 'lower'] }).notNull(),
  code: text(),
  confidence: real().notNull(),
  ts: text().notNull(),
})

/** Each pod's box as its dot codes measure it, and how many pod-ID reads in a row agreed (#224). */
export const podBoxReads = sqliteTable('pod_box_reads', {
  slot: integer().primaryKey(),
  camera: text({ enum: ['upper', 'lower'] }).notNull(),
  x: real().notNull(),
  y: real().notNull(),
  w: real().notNull(),
  h: real().notNull(),
  reads: integer().notNull(),
  ts: text().notNull(),
})

/** Autopilot rules (ADR-0020); the AST lives in JSON columns validated by zod at the API. */
export const automations = sqliteTable('automations', {
  id: integer().primaryKey({ autoIncrement: true }),
  name: text().notNull(),
  enabled: integer({ mode: 'boolean' }).notNull().default(true),
  dryRun: integer({ mode: 'boolean' }).notNull().default(true),
  priority: integer().notNull().default(50),
  cooldownMin: integer(),
  trigger: text().notNull(),
  conditions: text().notNull(),
  actions: text().notNull(),
  createdAt: text().notNull(),
  updatedAt: text().notNull(),
})

/** One row per evaluation where a rule's trigger was active: the audit log behind "why did it do that". */
export const automationRuns = sqliteTable('automation_runs', {
  id: integer().primaryKey({ autoIncrement: true }),
  automationId: integer().notNull(),
  firedAt: text().notNull(),
  outcome: text({ enum: ['fired', 'skipped', 'clamped', 'dry_run', 'refused', 'error'] }).notNull(),
  detail: text().notNull().default('{}'),
}, t => [index('automation_runs_rule_time').on(t.automationId, t.firedAt)])

/** Plants added to the planner catalog on this unit (#130); Gardyn's built-in ones live in src/plants/catalog.json. */
export const customPlants = sqliteTable('custom_plants', {
  id: text().primaryKey(),
  name: text().notNull(),
  category: text({ enum: ['fruiting', 'vegetable', 'legume', 'flower', 'herb', 'green', 'lettuce'] }).notNull(),
  zone: text({ enum: ['high', 'medium', 'low'] }).notNull(),
  /** First harvest window, months after starting the yCube. */
  harvestMinMonths: integer().notNull(),
  harvestMaxMonths: integer().notNull(),
  careLevel: text({ enum: ['beginner', 'intermediate', 'expert'] }),
  size: text({ enum: ['large', 'normal'] }).notNull().default('normal'),
  succession: text({ enum: ['fast-greens', 'long-greens-herbs', 'fast-fruiting', 'long-fruiting', 'flowers'] }).notNull(),
  /** JSON array of zones beyond its ideal where it still does acceptably; null takes its category's default. */
  tolerates: text(),
  source: text({ enum: ['user', 'agent'] }).notNull().default('user'),
  createdAt: text().notNull(),
  updatedAt: text().notNull(),
})

/** Your schedules (ADR-0030): named sets of pump cycles, with a light preset, to switch between. */
export const scheduleLibrary = sqliteTable('schedule_library', {
  id: text().primaryKey(),
  name: text().notNull(),
  /** JSON { minute, durationS, days }[]. */
  cycles: text().notNull().default('[]'),
  lightPresetId: text(),
  createdAt: text().notNull(),
  updatedAt: text().notNull(),
  lastUsedAt: text(),
})

/** What was done to the tank (ADR-0029): fed, topped off, refreshed, pH adjusted. */
export const tankActions = sqliteTable('tank_actions', {
  id: integer().primaryKey({ autoIncrement: true }),
  /** When it was done, which may be before it was logged. */
  ts: text().notNull(),
  kind: text({ enum: ['feed', 'top_off', 'refresh', 'ph_down', 'ph_up', 'clean', 'trim_roots', 'thin', 'other'] }).notNull(),
  amount: real(),
  unit: text({ enum: ['tsp', 'tbsp', 'mL', 'L', 'gal', 'g'] }),
  product: text(),
  note: text().notNull().default(''),
  /** `sensor`: a top-off seen in the EC readings (ADR 0036), which nobody logged. */
  source: text({ enum: ['user', 'agent', 'sensor'] }).notNull().default('user'),
  createdAt: text().notNull(),
}, t => [index('tank_actions_ts').on(t.ts)])

/** Saved pod plans (src/plants/planner.ts): layout and sowing waves as JSON. */
export const plans = sqliteTable('plans', {
  id: text().primaryKey(),
  name: text().notNull(),
  model: text({ enum: ['home', 'studio', 'nursery'] }).notNull(),
  mode: text({ enum: ['staggered', 'batch'] }).notNull().default('staggered'),
  /** JSON: { plantId, count }[] */
  request: text().notNull(),
  /** JSON: PlanResult */
  layout: text().notNull(),
  /** JSON: SowingWave[] */
  sowing: text().notNull(),
  createdAt: text().notNull(),
  updatedAt: text().notNull(),
  appliedAt: text(),
  /** Sow reminders already raised, JSON string[]. */
  issued: text().notNull().default('[]'),
})

/** Devices registered to post readings to `POST /api/readings` (ADR 0033). The token itself is never stored. */
export const externalSources = sqliteTable('external_sources', {
  id: integer().primaryKey({ autoIncrement: true }),
  name: text().notNull(),
  /** SHA-256 of the token, hex. */
  tokenHash: text().notNull().unique(),
  createdAt: text().notNull(),
  revokedAt: text(),
  lastPostAt: text(),
  /** JSON SensorId[]: the quantities it owns. */
  sensors: text().notNull().default('[]'),
  /** What it says it is, and how often it reads (s). */
  model: text(),
  intervalS: real(),
  /** JSON { [SensorId]: ISO time }: when it says each probe was last calibrated. */
  calibrated: text().notNull().default('{}'),
  /** The port it takes `POST /api/boost` on (ADR 0035), and the address its last batch came from; null while it hasn't asked. */
  boostPort: integer(),
  boostAddress: text(),
})

/**
 * What the light and the pump were seen to do (ADR 0034): a row when one turns
 * on or off or changes level, and one with no level where core stopped knowing
 * (it stopped, or hald went offline). `GET /api/events` builds its intervals from these.
 */
export const actuatorEvents = sqliteTable('actuator_events', {
  id: integer().primaryKey({ autoIncrement: true }),
  ts: text().notNull(),
  actuator: text({ enum: ['light', 'pump'] }).notNull(),
  /** 0–100, 0 when off; null when unknown from here on. */
  level: real(),
}, t => [index('actuator_events_actuator_ts').on(t.actuator, t.ts)])
