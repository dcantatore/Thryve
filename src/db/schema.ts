/**
 * thryve.db — configuration and state. Telemetry is downsampled into the
 * same file (one unit, modest volume); split into a second DB like sleepypod's
 * biometrics.db only if it grows.
 */
import { sql } from 'drizzle-orm'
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
  /** Push notifications kill switch: off stops every notification rule. */
  notificationsEnabled: integer({ mode: 'boolean' }).notNull().default(true),
  /** Global quiet hours (HH:MM local); null = none. Per-rule hours can tighten this. */
  notifyQuietStart: text(),
  notifyQuietEnd: text(),
  /** Pump power, % duty: the level for runs without their own speed, and the most any run from core may use. */
  pumpPower: integer().notNull().default(30),
  /** Ramp each pump start up gently, over pumpSoftStartMs, so its inrush doesn't brown the Pi out. */
  pumpSoftStart: integer({ mode: 'boolean' }).notNull().default(true),
  pumpSoftStartMs: integer().notNull().default(1500),
  /** JSON: the tower's columns and the cameras its pods are shared between, set with the unit's model (ADR-0032); null = a Home's. */
  unitLayout: text({ mode: 'json' }).$type<UnitLayoutSetting>(),
  /** HomeKit bridge (ADR 0023): off by default; set through homekit.setEnabled once the bridge started. */
  homekitEnabled: integer({ mode: 'boolean' }).notNull().default(false),
  /** Off on a new database so the first run opens on Welcome (ADR-0021); databases from before it migrate as set up. */
  setupComplete: integer({ mode: 'boolean' }).notNull().default(true),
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

export const pumpAttempts = sqliteTable('pump_attempts', {
  runKey: text().notNull(),
  attempt: integer().notNull(),
  at: text().notNull(),
  result: text({ enum: ['accepted', 'refused'] }).notNull(),
  reason: text(),
  reportedStart: text(),
  requestedS: integer().notNull(),
}, t => [uniqueIndex('pump_attempt_key').on(t.runKey, t.attempt)])

export const lightReceipts = sqliteTable('light_receipts', {
  id: integer().primaryKey({ autoIncrement: true }),
  at: text().notNull(),
  target: real(),
  reported: real(),
  outcome: text({ enum: ['matched', 'held', 'not-matched', 'unconfirmed', 'no-target'] }).notNull(),
  source: text({ enum: ['manual', 'autopilot', 'schedule'] }),
  fault: text(),
})

export const frameChecks = sqliteTable('frame_checks', {
  captureId: text().primaryKey(),
  check: text({ enum: ['scored', 'dark', 'damaged', 'unreadable', 'failed', 'no-result'] }).notNull(),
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
}, t => [
  index('alerts_kind_active').on(t.kind, t.active),
  index('alerts_raised_id').on(sql`${t.raisedAt} DESC`, t.id),
  index('alerts_active_raised_id').on(t.active, sql`${t.raisedAt} DESC`, t.id),
  index('alerts_kind_raised_id').on(t.kind, sql`${t.raisedAt} DESC`, t.id),
])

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

export const plantLives = sqliteTable('plant_lives', {
  id: integer().primaryKey({ autoIncrement: true }),
  plant: text().notNull(),
  plantedAt: text(),
  slot: integer(),
  startedAt: text().notNull(),
  endedAt: text(),
}, t => [index('plant_lives_slot').on(t.slot)])

export const plantJournal = sqliteTable('plant_journal', {
  id: integer().primaryKey({ autoIncrement: true }),
  lifeId: integer().notNull(),
  at: text().notNull(),
  kind: text({ enum: ['sowed', 'recorded', 'moved', 'note', 'harvested', 'removed'] }).notNull(),
  slot: integer().notNull(),
  fromSlot: integer(),
  note: text(),
}, t => [index('plant_journal_life').on(t.lifeId, t.id)])

export const coreStarts = sqliteTable('core_starts', {
  id: integer().primaryKey({ autoIncrement: true }),
  at: text().notNull(),
  version: text().notNull(),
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

/** Every tank-level (and other) quality sample, not downsampled, for trusted-% and setup debounce. */
export const sensorQuality = sqliteTable('sensor_quality', {
  id: integer().primaryKey({ autoIncrement: true }),
  ts: text().notNull(),
  sensor: text().notNull(),
  quality: text().notNull(),
}, t => [index('sensor_quality_sensor_ts').on(t.sensor, t.ts)])

/** Actual pump runs, including manual ones, closed when the pump stops. */
export const pumpRuns = sqliteTable('pump_runs', {
  id: integer().primaryKey({ autoIncrement: true }),
  startedAt: text().notNull(),
  endedAt: text(),
  durationS: real().notNull().default(0),
  source: text().notNull(),
  scheduleId: text(),
  scheduledDurationS: real(),
  fault: text(),
  level: real(),
}, t => [index('pump_runs_started').on(t.startedAt)])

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
  index('analysis_results_analyzer_version').on(t.analyzer, t.version),
  index('analysis_results_ts').on(t.ts),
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
  source: text({ enum: ['user', 'agent'] }).notNull().default('user'),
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

/** Push notification delivery channels (Pushover, Pushbullet, Apprise API). Secrets stay in `secrets`. */
export const notificationChannels = sqliteTable('notification_channels', {
  id: integer().primaryKey({ autoIncrement: true }),
  name: text().notNull(),
  kind: text({ enum: ['pushover', 'pushbullet', 'apprise', 'ios'] }).notNull(),
  enabled: integer({ mode: 'boolean' }).notNull().default(true),
  /** Non-secret config JSON (device, sound, server URL, tags). */
  config: text().notNull().default('{}'),
  /** Secret fields JSON (tokens, keys, Apprise URLs). Never returned in full. */
  secrets: text().notNull().default('{}'),
  createdAt: text().notNull(),
  updatedAt: text().notNull(),
})

/** IF/THEN notification rules: a trigger, Autopilot-style conditions, and channels to notify. */
export const notificationRules = sqliteTable('notification_rules', {
  id: integer().primaryKey({ autoIncrement: true }),
  name: text().notNull(),
  enabled: integer({ mode: 'boolean' }).notNull().default(false),
  trigger: text().notNull(),
  conditions: text().notNull(),
  /** JSON number[]; empty means every enabled channel. */
  channelIds: text().notNull().default('[]'),
  titleTemplate: text().notNull(),
  messageTemplate: text().notNull(),
  priority: text({ enum: ['lowest', 'low', 'normal', 'high', 'emergency'] }).notNull().default('normal'),
  cooldownMin: integer().notNull().default(60),
  quietHours: text(),
  ignoreQuietHours: integer({ mode: 'boolean' }).notNull().default(false),
  repeatWhileTrue: integer({ mode: 'boolean' }).notNull().default(false),
  createdAt: text().notNull(),
  updatedAt: text().notNull(),
})

/** iPhones running the Thryve app, registered as the "ios" channel's recipients. */
export const notificationIosDevices = sqliteTable('notification_ios_devices', {
  deviceId: text().primaryKey(),
  name: text().notNull(),
  /** APNs device token (hex); null when the phone only checks in. */
  token: text(),
  environment: text({ enum: ['sandbox', 'production'] }).notNull(),
  bundleId: text().notNull(),
  createdAt: text().notNull(),
  updatedAt: text().notNull(),
})

/** ActivityKit push tokens for the watering Live Activity: "start" (push-to-start) and "update". */
export const notificationActivityTokens = sqliteTable('notification_activity_tokens', {
  id: integer().primaryKey({ autoIncrement: true }),
  deviceId: text().notNull(),
  kind: text({ enum: ['start', 'update'] }).notNull(),
  activityId: text(),
  token: text().notNull(),
  environment: text({ enum: ['sandbox', 'production'] }).notNull(),
  updatedAt: text().notNull(),
}, t => [index('notification_activity_tokens_device').on(t.deviceId, t.kind)])

/** What the "ios" channel sent, for phones without push to catch up on (newest few hundred). */
export const notificationFeed = sqliteTable('notification_feed', {
  id: integer().primaryKey({ autoIncrement: true }),
  title: text().notNull(),
  body: text().notNull(),
  level: text({ enum: ['info', 'warning', 'critical'] }).notNull(),
  alertId: integer(),
  createdAt: text().notNull(),
})

export const notificationRuns = sqliteTable('notification_runs', {
  id: integer().primaryKey({ autoIncrement: true }),
  ruleId: integer().notNull(),
  firedAt: text().notNull(),
  outcome: text({ enum: ['sent', 'skipped', 'quiet', 'cooldown', 'dedup', 'error', 'disabled'] }).notNull(),
  detail: text().notNull().default('{}'),
}, t => [index('notification_runs_rule_time').on(t.ruleId, t.firedAt)])
