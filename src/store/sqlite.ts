import Database from 'better-sqlite3'
import { and, asc, between, count, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SensorId } from '../hardware/contract'
import type { AutomationRule, Condition } from '../autopilot/types'
import type { ChannelConfig, ChannelSecrets, NotificationChannel, NotificationRule, NotificationRun, NotifyPriority, NotifyTrigger } from '../notify/types'
import type { ActivityToken, ApnsEnvironment, FeedItem, FeedLevel, IosDevice } from '../notify/ios/types'
import * as t from '../db/schema'
import { applyPodChanges } from '../grow/plantJournal'
import { qualityCounts, trustedShareOf } from './memory'
import { SqliteTelemetryReader } from './sqliteTelemetry'
import type { AgreementReading, LatestAnalysisQuery, OmittedAnalysisSlots } from './types'
import type { AlertQuery, AlertRow, Automation, AutomationRun, AnalysisPoint, AnalysisRow, AnalyzerStats, BackupRecord, Capture, CustomPlant, DeviceSettings, FlashSample, GrowCycle, GrowProtocolState, GrowStage, LightSpec, PlanRow, PlantProfile, Pod, PodCodePair, PodCodeRead, PodLabel, PodLabelCursor, PodLabelInput, PodLabelSource, PodLabelValue, PumpSpec, SavedCycle, SavedSchedule, Schedule, ScheduleRun, Store, SuggestionDismissal, TankAction, TankActionKind, TelemetryPoint, QualityCounts, QualitySample, PumpRun } from './types'
import { DEFAULT_SETTINGS, MAX_CORE_STARTS, MAX_LIGHT_RECEIPTS, POD_LABELS, podHolds, PodsInUse, profileKey } from './types'

export interface SqliteStoreOptions {
  /** File path or ':memory:'. */
  url: string
  podCount?: number
  /** Override for tests; defaults to src/db/migrations next to the schema. */
  migrationsFolder?: string
}

const here = dirname(fileURLToPath(import.meta.url))

/** About ten hours of a stock unit's rows, under 1 MB: enough to ride out a bad card without growing on a 426 MB board. */
export const MAX_HELD_TELEMETRY = 5_000
/** Cap separately so the high-frequency ranger cannot exhaust RAM during a card fault. */
export const MAX_HELD_QUALITY = 10_000
const BATCH_SIZE = 1_000
const DEFAULT_BUSY_MS = 5_000
/** A buffered write can wait for the next flush instead of blocking the event loop. */
const TELEMETRY_BUSY_MS = 100

/**
 * Migrations live in src/db/migrations. From source (vitest/tsx) that is next
 * to this file; from the esbuild bundle (server/dist/index.js) it is two levels
 * up; MIGRATIONS_DIR overrides both for exotic layouts.
 */
export function defaultMigrationsFolder(): string {
  const candidates = [
    process.env.MIGRATIONS_DIR,
    join(here, '../db/migrations'),
    resolve(here, '../../src/db/migrations'),
    resolve(process.cwd(), 'src/db/migrations'),
  ].filter((c): c is string => !!c)
  return candidates.find(c => existsSync(join(c, 'meta/_journal.json'))) ?? candidates[1] as string
}

export class SqliteStore implements Store {
  private readonly sqlite: Database.Database
  private readonly db
  private readonly telemetryReader
  private readonly countQuality
  private readonly latestAnalysisBySlot
  private readonly selectSettings
  private cachedSettings: DeviceSettings | null = null
  /** Rows waiting for the next flush (ADR-0021). */
  private heldTelemetry: TelemetryPoint[] = []
  private heldQuality: QualitySample[] = []
  /** A full buffer's own flush failed: new samples leave retrying to the timer until a flush lands. */
  private capFlushFailed = false
  /** Newest detail of active alerts whose rows still hold an older one, by alert id. */
  private readonly liveDetail = new Map<number, string>()

  constructor(opts: SqliteStoreOptions) {
    // better-sqlite3 creates the file but not its directory; a fresh install has no ./data yet.
    if (opts.url !== ':memory:') mkdirSync(dirname(resolve(opts.url)), { recursive: true })
    this.sqlite = new Database(opts.url)
    this.sqlite.pragma('journal_mode = WAL')
    this.sqlite.pragma(`busy_timeout = ${DEFAULT_BUSY_MS}`)
    this.db = drizzle(this.sqlite, { schema: t })
    migrate(this.db, { migrationsFolder: opts.migrationsFolder ?? defaultMigrationsFolder() })
    this.seed(opts.podCount ?? 30)
    this.telemetryReader = new SqliteTelemetryReader(this.sqlite)
    this.selectSettings = this.db.select().from(t.deviceSettings).where(eq(t.deviceSettings.id, 1)).prepare()
    this.countQuality = this.sqlite.prepare<unknown[], QualityCounts>(`
      SELECT count(*) AS samples,
        count(CASE WHEN quality = 'good' THEN 1 END) AS good,
        count(CASE WHEN quality = 'suspect' THEN 1 END) AS suspect
      FROM sensor_quality WHERE sensor = ? AND ts BETWEEN ? AND ?
    `)
    // One indexed seek for the newest version, then one bounded seek per requested slot.
    // Fetch just the winning rows by primary key; no frame-wide decode or historical GROUP BY.
    this.latestAnalysisBySlot = this.sqlite.prepare<{ slots: string, analyzer: string, metric: string, fromTs: string }, typeof t.analysisResults.$inferSelect>(`
      WITH latest(version) AS (
        SELECT max(version) FROM analysis_results WHERE analyzer = @analyzer
      )
      SELECT result.* FROM json_each(@slots) AS wanted
      CROSS JOIN latest
      JOIN analysis_results AS result ON result.id = (
        SELECT reading.id FROM analysis_results AS reading
        WHERE reading.analyzer = @analyzer AND reading.metric = @metric
          AND reading.version = latest.version AND reading.slot = wanted.value
          AND reading.ts >= @fromTs
        ORDER BY reading.ts DESC, reading.id DESC LIMIT 1
      )
      ORDER BY result.slot
    `)
  }

  private seed(podCount: number) {
    const now = new Date().toISOString()
    this.db.insert(t.deviceSettings).values({ id: 1, ...DEFAULT_SETTINGS, updatedAt: now }).onConflictDoNothing().run()
    // Only a card with no pods yet: a tower set up with fewer (a Studio's 16) must not grow back at the next start.
    if (this.db.select({ n: count() }).from(t.pods).get()?.n) return
    for (let slot = 1; slot <= podCount; slot++) {
      this.db.insert(t.pods).values({ slot, status: 'empty', notes: '', updatedAt: now, statusSince: now }).onConflictDoNothing().run()
    }
  }

  settings = {
    get: (): DeviceSettings => {
      if (!this.cachedSettings) {
        const row = this.selectSettings.get()
        if (!row) throw new Error('device_settings row missing')
        const settings: DeviceSettings & { id?: number } = row
        delete settings.id
        this.cachedSettings = settings
      }
      // Keep the cache private, including the JSON-valued fields.
      const settings = this.cachedSettings
      return {
        ...settings,
        libraryLightsOff: settings.libraryLightsOff && [...settings.libraryLightsOff],
        autoLightsOff: settings.autoLightsOff && [...settings.autoLightsOff],
        podRegions: settings.podRegions && structuredClone(settings.podRegions),
        unitLayout: settings.unitLayout && structuredClone(settings.unitLayout),
      }
    },
    update: (patch: Partial<Omit<DeviceSettings, 'updatedAt'>>): DeviceSettings => {
      this.db.update(t.deviceSettings).set({ ...patch, updatedAt: new Date().toISOString() }).where(eq(t.deviceSettings.id, 1)).run()
      this.cachedSettings = null
      return this.settings.get()
    },
  }

  schedules = {
    list: (): Schedule[] => this.db.select().from(t.schedules).orderBy(asc(t.schedules.name)).all().map(rowToSchedule),
    get: (id: string): Schedule | null => {
      const r = this.db.select().from(t.schedules).where(eq(t.schedules.id, id)).get()
      return r ? rowToSchedule(r) : null
    },
    upsert: (s: Omit<Schedule, 'createdAt' | 'updatedAt'> & Partial<Pick<Schedule, 'createdAt'>>): Schedule => {
      const now = new Date().toISOString()
      const values = { id: s.id, kind: s.kind, name: s.name, enabled: s.enabled, days: s.days, spec: JSON.stringify(s.spec), createdAt: s.createdAt ?? now, updatedAt: now }
      this.db.insert(t.schedules).values(values).onConflictDoUpdate({ target: t.schedules.id, set: { kind: values.kind, name: values.name, enabled: values.enabled, days: values.days, spec: values.spec, updatedAt: now } }).run()
      return this.schedules.get(s.id) as Schedule
    },
    remove: (id: string): boolean => this.db.delete(t.schedules).where(eq(t.schedules.id, id)).run().changes > 0,
    recordRun: (run: ScheduleRun): boolean => {
      const r = this.db.insert(t.scheduleRuns).values(run).onConflictDoNothing().run()
      return r.changes > 0
    },
    setRunResult: (key: string, result: string): void => {
      this.db.update(t.scheduleRuns).set({ result }).where(eq(t.scheduleRuns.key, key)).run()
    },
    recentRuns: (limit = 50): ScheduleRun[] =>
      this.db.select({ scheduleId: t.scheduleRuns.scheduleId, key: t.scheduleRuns.key, firedAt: t.scheduleRuns.firedAt, result: t.scheduleRuns.result })
        .from(t.scheduleRuns).orderBy(desc(t.scheduleRuns.id)).limit(limit).all(),
  }

  alerts = {
    list: (opts?: AlertQuery): AlertRow[] => {
      const q = this.db.select().from(t.alerts).where(and(
        opts?.activeOnly ? eq(t.alerts.active, true) : undefined,
        opts?.kind === undefined ? undefined : eq(t.alerts.kind, opts.kind),
        opts?.since === undefined ? undefined : gte(t.alerts.raisedAt, opts.since),
      )).orderBy(desc(t.alerts.raisedAt), asc(t.alerts.id))
      const rows = opts?.offset ? q.limit(opts.limit ?? Number.MAX_SAFE_INTEGER).offset(opts.offset).all() : opts?.limit === undefined ? q.all() : q.limit(opts.limit).all()
      return rows.map(r => ({ ...r, detail: this.liveDetail.get(r.id) ?? r.detail }))
    },
    raise: (kind: string, detail: string, ts: string, opts?: { live?: boolean }): AlertRow => {
      const existing = this.db.select().from(t.alerts).where(and(eq(t.alerts.kind, kind), eq(t.alerts.active, true))).get()
      if (existing) {
        if (opts?.live) {
          this.liveDetail.set(existing.id, detail)
        }
        else {
          this.liveDetail.delete(existing.id)
          this.db.update(t.alerts).set({ detail }).where(eq(t.alerts.id, existing.id)).run()
        }
        return { ...existing, detail }
      }
      const r = this.db.insert(t.alerts).values({ kind, active: true, detail, raisedAt: ts }).returning().get()
      return r
    },
    clear: (kind: string, ts: string): AlertRow | null => {
      const existing = this.db.select().from(t.alerts).where(and(eq(t.alerts.kind, kind), eq(t.alerts.active, true))).get()
      if (!existing) return null
      return this.db.update(t.alerts).set({ active: false, clearedAt: ts, ...this.takeLiveDetail(existing.id) }).where(eq(t.alerts.id, existing.id)).returning().get() as AlertRow
    },
    acknowledge: (id: number, ts: string): AlertRow | null =>
      this.db.update(t.alerts).set({ acknowledgedAt: ts, ...this.takeLiveDetail(id) }).where(eq(t.alerts.id, id)).returning().get() ?? null,
    dismiss: (id: number, ts: string): AlertRow | null =>
      this.db.update(t.alerts).set({ dismissedAt: ts, active: false, ...this.takeLiveDetail(id) }).where(eq(t.alerts.id, id)).returning().get() ?? null,
  }

  grow = {
    current: (): GrowCycle | null => {
      const r = this.db.select().from(t.growCycles).where(sql`${t.growCycles.endedAt} IS NULL`).get()
      return r ? rowToCycle(r) : null
    },
    start: (ts: string, notes = ''): GrowCycle => {
      this.db.update(t.growCycles).set({ endedAt: ts, stage: 'ended' }).where(sql`${t.growCycles.endedAt} IS NULL`).run()
      const count = this.db.select({ n: sql<number>`count(*)` }).from(t.growCycles).get()?.n ?? 0
      const row = this.db.insert(t.growCycles).values({ id: `cycle-${count + 1}`, startedAt: ts, stage: 'germination', notes, issued: '[]' }).returning().get()
      return rowToCycle(row)
    },
    setStart: (ts: string, stage: GrowStage, issued: string[]): GrowCycle | null => {
      const r = this.db.update(t.growCycles).set({ startedAt: ts, stage, issued: JSON.stringify(issued) }).where(sql`${t.growCycles.endedAt} IS NULL`).returning().get()
      return r ? rowToCycle(r) : null
    },
    setStage: (stage: GrowStage): GrowCycle | null => {
      const r = this.db.update(t.growCycles).set({ stage }).where(sql`${t.growCycles.endedAt} IS NULL`).returning().get()
      return r ? rowToCycle(r) : null
    },
    markIssued: (reminder: string): void => {
      const c = this.grow.current()
      if (!c || c.issued.includes(reminder)) return
      this.db.update(t.growCycles).set({ issued: JSON.stringify([...c.issued, reminder]) }).where(eq(t.growCycles.id, c.id)).run()
    },
    setProtocol: (patch: Partial<GrowProtocolState>): GrowCycle | null => {
      const { stageStarts, ...rest } = patch
      const r = this.db.update(t.growCycles).set({ ...rest, ...(stageStarts ? { stageStarts: JSON.stringify(stageStarts) } : {}) }).where(sql`${t.growCycles.endedAt} IS NULL`).returning().get()
      return r ? rowToCycle(r) : null
    },
    end: (ts: string): GrowCycle | null => {
      const r = this.db.update(t.growCycles).set({ endedAt: ts, stage: 'ended' }).where(sql`${t.growCycles.endedAt} IS NULL`).returning().get()
      return r ? rowToCycle(r) : null
    },
    history: (): GrowCycle[] => this.db.select().from(t.growCycles).orderBy(desc(t.growCycles.startedAt)).all().map(rowToCycle),
  }

  pods: Store['pods'] = {
    list: (): Pod[] => this.db.select().from(t.pods).orderBy(asc(t.pods.slot)).all(),
    update: (slot, patch, ts) => this.pods.apply([{ slot, patch }], ts)[0] as Pod,
    apply: (changes, ts) => this.sqlite.transaction(() => {
      if (!changes.length) return []
      const slots = changes.map(c => c.slot)
      const pods = this.db.select().from(t.pods).where(inArray(t.pods.slot, slots)).all()
      const lives = this.db.select().from(t.plantLives).where(inArray(t.plantLives.slot, slots)).all()
      const rows = applyPodChanges(pods, lives, changes, ts, {
        create: life => this.db.insert(t.plantLives).values(life).returning().get(),
        save: ({ id, ...life }) => { this.db.update(t.plantLives).set(life).where(eq(t.plantLives.id, id)).run() },
        append: (event) => { this.db.insert(t.plantJournal).values(event).run() },
      })
      for (const { slot, ...row } of rows) this.db.update(t.pods).set(row).where(eq(t.pods.slot, slot)).run()
      return rows
    })(),
    resize: (count, ts) => this.sqlite.transaction(() => {
      const held = this.pods.list().filter(p => p.slot > count && podHolds(p)).map(p => p.slot)
      if (held.length) throw new PodsInUse(held)
      this.db.delete(t.pods).where(gt(t.pods.slot, count)).run()
      for (let slot = 1; slot <= count; slot++) {
        this.db.insert(t.pods).values({ slot, status: 'empty', notes: '', updatedAt: ts, statusSince: ts }).onConflictDoNothing().run()
      }
      return this.pods.list()
    })(),
  }

  plantJournal: Store['plantJournal'] = {
    active: () => this.db.select().from(t.plantLives).where(isNotNull(t.plantLives.slot)).all(),
    archive: (limit, before) => this.db.select().from(t.plantLives).where(and(isNull(t.plantLives.slot), before === undefined ? undefined : lt(t.plantLives.id, before))).orderBy(desc(t.plantLives.id)).limit(limit).all(),
    get: id => this.db.select().from(t.plantLives).where(eq(t.plantLives.id, id)).get() ?? null,
    events: id => this.db.select().from(t.plantJournal).where(eq(t.plantJournal.lifeId, id)).orderBy(asc(t.plantJournal.id)).all(),
  }

  plants = {
    list: (): PlantProfile[] => this.db.select().from(t.plantProfiles).orderBy(asc(t.plantProfiles.key)).all(),
    upsert: (p: Omit<PlantProfile, 'key' | 'updatedAt'>, ts: string): PlantProfile => {
      const row = { ...p, key: profileKey(p.name), updatedAt: ts }
      this.db.insert(t.plantProfiles).values(row).onConflictDoUpdate({ target: t.plantProfiles.key, set: row }).run()
      return row
    },
    remove: (name: string): boolean => this.db.delete(t.plantProfiles).where(eq(t.plantProfiles.key, profileKey(name))).run().changes > 0,
  }

  customPlants = {
    list: (): CustomPlant[] => this.db.select().from(t.customPlants).orderBy(asc(t.customPlants.createdAt), asc(t.customPlants.id)).all().map(rowToCustomPlant),
    get: (id: string): CustomPlant | null => {
      const r = this.db.select().from(t.customPlants).where(eq(t.customPlants.id, id)).get()
      return r ? rowToCustomPlant(r) : null
    },
    upsert: (p: Omit<CustomPlant, 'createdAt' | 'updatedAt'>, ts: string): CustomPlant => {
      const cols = { name: p.name, category: p.category, zone: p.zone, harvestMinMonths: p.harvestMonths[0], harvestMaxMonths: p.harvestMonths[1], careLevel: p.careLevel, size: p.size, succession: p.succession, source: p.source, updatedAt: ts }
      this.db.insert(t.customPlants).values({ ...cols, id: p.id, createdAt: ts }).onConflictDoUpdate({ target: t.customPlants.id, set: cols }).run()
      return this.customPlants.get(p.id) as CustomPlant
    },
    remove: (id: string): boolean => this.db.delete(t.customPlants).where(eq(t.customPlants.id, id)).run().changes > 0,
  }

  scheduleLibrary = {
    list: (): SavedSchedule[] => this.db.select().from(t.scheduleLibrary).orderBy(asc(t.scheduleLibrary.createdAt), asc(t.scheduleLibrary.id)).all().map(rowToSaved),
    get: (id: string): SavedSchedule | null => {
      const r = this.db.select().from(t.scheduleLibrary).where(eq(t.scheduleLibrary.id, id)).get()
      return r ? rowToSaved(r) : null
    },
    upsert: (s: Omit<SavedSchedule, 'createdAt' | 'updatedAt' | 'lastUsedAt'>, ts: string): SavedSchedule => {
      const cols = { name: s.name, cycles: JSON.stringify(s.cycles), lightPresetId: s.lightPresetId, updatedAt: ts }
      this.db.insert(t.scheduleLibrary).values({ ...cols, id: s.id, createdAt: ts }).onConflictDoUpdate({ target: t.scheduleLibrary.id, set: cols }).run()
      return this.scheduleLibrary.get(s.id) as SavedSchedule
    },
    markUsed: (id: string, ts: string): void => {
      this.db.update(t.scheduleLibrary).set({ lastUsedAt: ts }).where(eq(t.scheduleLibrary.id, id)).run()
    },
    remove: (id: string): boolean => this.db.delete(t.scheduleLibrary).where(eq(t.scheduleLibrary.id, id)).run().changes > 0,
  }

  diagnostics: Store['diagnostics'] = {
    recordAttempt: (a) => {
      this.db.insert(t.pumpAttempts).values(a).onConflictDoUpdate({
        target: [t.pumpAttempts.runKey, t.pumpAttempts.attempt], set: a,
      }).run()
    },
    attempts: keys => keys.length ? this.db.select().from(t.pumpAttempts).where(inArray(t.pumpAttempts.runKey, keys)).orderBy(asc(t.pumpAttempts.attempt)).all() : [],
    recordLight: (light) => {
      const { id } = t.lightReceipts
      const table = t.lightReceipts
      this.sqlite.transaction(() => {
        this.db.insert(table).values(light).run()
        const oldest = this.db.select({ id }).from(table).orderBy(desc(id)).limit(1).offset(MAX_LIGHT_RECEIPTS - 1).get()
        if (oldest) this.db.delete(table).where(lt(id, oldest.id)).run()
      })()
    },
    lights: (limit) => {
      const { id, at, target, reported, source, outcome, fault } = t.lightReceipts
      return this.db.select({ at, target, reported, source, outcome, fault }).from(t.lightReceipts).orderBy(desc(id)).limit(limit).all()
    },
    markFrame: (captureId, check) => {
      if (!this.captures.get(captureId)) return
      this.db.insert(t.frameChecks).values({ captureId, check }).onConflictDoUpdate({ target: t.frameChecks.captureId, set: { check } }).run()
    },
    frame: id => this.db.select({ check: t.frameChecks.check }).from(t.frameChecks).where(eq(t.frameChecks.captureId, id)).get()?.check ?? null,
    frameProblems: (since, limit) => this.db.select({ captureId: t.captures.id, camera: t.captures.camera, ts: t.captures.ts, check: t.frameChecks.check })
      .from(t.captures).innerJoin(t.frameChecks, eq(t.frameChecks.captureId, t.captures.id)).where(and(gte(t.captures.ts, since), notInArray(t.frameChecks.check, ['scored'])))
      .orderBy(desc(t.captures.ts)).limit(limit).all(),
    recordCoreStart: start => this.sqlite.transaction(() => {
      this.db.insert(t.coreStarts).values(start).run()
      const cutoff = this.db.select({ id: t.coreStarts.id }).from(t.coreStarts).orderBy(desc(t.coreStarts.id)).limit(1).offset(MAX_CORE_STARTS - 1).get()
      if (cutoff) this.db.delete(t.coreStarts).where(lt(t.coreStarts.id, cutoff.id)).run()
    })(),
    coreStarts: limit => this.db.select({ at: t.coreStarts.at, version: t.coreStarts.version }).from(t.coreStarts).orderBy(desc(t.coreStarts.id)).limit(limit).all(),
  }

  captures = {
    add: (c: Capture): void => {
      this.db.insert(t.captures).values(c).run()
    },
    list: (camera?: 'upper' | 'lower', limit = 100): Capture[] => {
      const q = this.db.select().from(t.captures)
      const rows = camera ? q.where(eq(t.captures.camera, camera)).orderBy(desc(t.captures.ts)).limit(limit).all() : q.orderBy(desc(t.captures.ts)).limit(limit).all()
      return rows
    },
    during: (camera: Capture['camera'], start: string, end: string | null, limit: number, oldest = false) => {
      const order = oldest ? asc : desc
      return this.db.select().from(t.captures).where(and(eq(t.captures.camera, camera), gte(t.captures.ts, start), end ? lt(t.captures.ts, end) : undefined))
        .orderBy(order(t.captures.ts), order(t.captures.id)).limit(limit).all()
    },
    get: (id: string): Capture | null => this.db.select().from(t.captures).where(eq(t.captures.id, id)).get() ?? null,
    totals: (from: string, to: string) => this.db.select({ count: count(), bytes: sql<number>`coalesce(sum(${t.captures.bytes}), 0)` })
      .from(t.captures).where(between(t.captures.ts, from, to)).get() ?? { count: 0, bytes: 0 },
    prune: (camera: 'upper' | 'lower', keep: number): Capture[] => {
      const rows = this.db.select().from(t.captures).where(eq(t.captures.camera, camera)).orderBy(desc(t.captures.ts)).all()
      const drop = rows.slice(keep)
      for (const d of drop) {
        this.db.delete(t.captures).where(eq(t.captures.id, d.id)).run()
        this.db.delete(t.frameChecks).where(eq(t.frameChecks.captureId, d.id)).run()
      }
      return drop
    },
  }

  telemetry = {
    add: (pts: TelemetryPoint[]): void => {
      for (const p of pts) this.heldTelemetry.push(p)
      this.flushAtCapacity()
    },
    range: (sensor: SensorId, fromTs: string, toTs: string, maxPoints = 500): TelemetryPoint[] =>
      this.telemetryReader.range(sensor, fromTs, toTs, maxPoints, this.heldTelemetry),
    count: (sensor: SensorId, fromTs: string, toTs: string): number =>
      this.telemetryReader.count(sensor, fromTs, toTs, this.heldTelemetry),
    scan: (sensor: SensorId, fromTs: string, toTs: string): Iterable<TelemetryPoint> =>
      this.telemetryReader.scan(sensor, fromTs, toTs, this.heldTelemetry),
    flush: (): void => {
      if (this.heldTelemetry.length === 0 && this.heldQuality.length === 0) return
      try {
        this.sqlite.pragma(`busy_timeout = ${TELEMETRY_BUSY_MS}`)
        // A quality insert that fails after telemetry must not duplicate
        // the earlier inserts when both buffers are retried.
        this.sqlite.transaction(() => {
          for (let start = 0; start < this.heldTelemetry.length; start += BATCH_SIZE) {
            this.db.insert(t.telemetry).values(this.heldTelemetry.slice(start, start + BATCH_SIZE)).run()
          }
          for (let start = 0; start < this.heldQuality.length; start += BATCH_SIZE) {
            this.db.insert(t.sensorQuality).values(this.heldQuality.slice(start, start + BATCH_SIZE)).run()
          }
        }).immediate()
        this.heldTelemetry = []
        this.heldQuality = []
        this.capFlushFailed = false
      }
      catch (e) {
        console.warn(`telemetry flush failed, holding ${this.heldTelemetry.length} rows and ${this.heldQuality.length} quality samples: ${(e as Error).message}`)
      }
      finally {
        // This synchronous transaction never yields with another operation's timeout changed.
        this.sqlite.pragma(`busy_timeout = ${DEFAULT_BUSY_MS}`)
      }
    },
    thin: (sensors: readonly SensorId[], fromTs: string, toTs: string, bucketMin: number): number => {
      // ts is ISO 8601, so the first 14 characters end at the hour, and the minutes follow.
      // Inlined: a bound JS number arrives as a REAL, and the division wouldn't round down.
      const minutes = sql`CAST(substr(${t.telemetry.ts}, 15, 2) AS INTEGER) / ${sql.raw(String(Math.trunc(bucketMin)))}`
      // One transaction, or each sensor would write the same table pages to the WAL again.
      return this.sqlite.transaction(() => sensors.reduce((removed, sensor) => {
        // Per sensor, because the only index that reaches ts starts with it.
        const window = and(eq(t.telemetry.sensor, sensor), gte(t.telemetry.ts, fromTs), lt(t.telemetry.ts, toTs))
        const firsts = this.db.select({ id: sql<number>`min(${t.telemetry.id})` }).from(t.telemetry).where(window).groupBy(sql`substr(${t.telemetry.ts}, 1, 14)`, minutes)
        return removed + this.db.delete(t.telemetry).where(and(window, notInArray(t.telemetry.id, firsts))).run().changes
      }, 0))()
    },
    oldestTs: (): string | null => this.db.select({ ts: t.telemetry.ts }).from(t.telemetry).orderBy(asc(t.telemetry.id)).limit(1).get()?.ts ?? null,
  }

  sensorQuality = {
    add: (samples: QualitySample[]): void => {
      if (samples.length === 0) return
      for (const sample of samples) this.heldQuality.push(sample)
      this.flushAtCapacity()
    },
    at: (sensor: string, timestamps: string[]): QualitySample[] => {
      if (!timestamps.length) return []
      const wanted = new Set(timestamps)
      const rows = this.db.select().from(t.sensorQuality).where(and(eq(t.sensorQuality.sensor, sensor), inArray(t.sensorQuality.ts, timestamps))).all()
      return [...rows, ...this.heldQuality.filter(s => s.sensor === sensor && wanted.has(s.ts))].map(({ ts, sensor, quality }) => ({ ts, sensor, quality: quality as QualitySample['quality'] }))
    },
    range: (sensor: string, fromTs: string, toTs: string): QualitySample[] => {
      const rows = this.db.select({ ts: t.sensorQuality.ts, sensor: t.sensorQuality.sensor, quality: t.sensorQuality.quality })
        .from(t.sensorQuality)
        .where(and(eq(t.sensorQuality.sensor, sensor), gte(t.sensorQuality.ts, fromTs), lte(t.sensorQuality.ts, toTs)))
        .orderBy(asc(t.sensorQuality.ts)).all() as QualitySample[]
      const held = this.heldQuality.filter(s => s.sensor === sensor && s.ts >= fromTs && s.ts <= toTs)
      return held.length ? [...rows, ...held].sort((a, b) => a.ts.localeCompare(b.ts)) : rows
    },
    counts: (sensor: string, fromTs: string, toTs: string): QualityCounts => {
      const stored = this.countQuality.get(sensor, fromTs, toTs) ?? { samples: 0, good: 0, suspect: 0 }
      const held = qualityCounts(this.heldQuality.filter(s => s.sensor === sensor && s.ts >= fromTs && s.ts <= toTs))
      return { samples: stored.samples + held.samples, good: stored.good + held.good, suspect: stored.suspect + held.suspect }
    },
    trustedShare: (sensor: string, nowTs: string, windowS: number) => {
      const fromTs = new Date(Date.parse(nowTs) - windowS * 1000).toISOString()
      return trustedShareOf(this.sensorQuality.counts(sensor, fromTs, nowTs), windowS)
    },
  }

  private flushAtCapacity(): void {
    if (this.heldTelemetry.length < MAX_HELD_TELEMETRY && this.heldQuality.length < MAX_HELD_QUALITY) return
    // A failing card gets one attempt at capacity. Future samples don't retry
    // synchronously on every event, but the normal flush timer still tries.
    if (!this.capFlushFailed) {
      this.telemetry.flush()
      this.capFlushFailed = this.heldTelemetry.length > 0 || this.heldQuality.length > 0
    }
    if (this.heldTelemetry.length > MAX_HELD_TELEMETRY) this.heldTelemetry.splice(0, this.heldTelemetry.length - MAX_HELD_TELEMETRY)
    if (this.heldQuality.length > MAX_HELD_QUALITY) this.heldQuality.splice(0, this.heldQuality.length - MAX_HELD_QUALITY)
  }

  pumpRuns = {
    open: (startedAt: string, level: number | null, recent: ScheduleRun[]): PumpRun => {
      const started = Date.parse(startedAt)
      const hit = recent.find(r => Math.abs(Date.parse(r.firedAt) - started) <= 10_000 && !r.result.startsWith('refused'))
      const spec = hit ? this.schedules.get(hit.scheduleId) : null
      const scheduledDurationS = spec?.kind === 'pump' ? (spec.spec as PumpSpec).durationS : null
      const row = this.db.insert(t.pumpRuns).values({
        startedAt,
        endedAt: null,
        durationS: 0,
        source: hit ? 'scheduled' : 'manual',
        scheduleId: hit?.scheduleId ?? null,
        scheduledDurationS,
        fault: null,
        level,
      }).returning().get()
      return rowToPumpRun(row)
    },
    close: (endedAt: string, fault: string | null): PumpRun | null => {
      const open = this.db.select().from(t.pumpRuns).where(isNull(t.pumpRuns.endedAt)).orderBy(desc(t.pumpRuns.id)).limit(1).get()
      if (!open) return null
      const durationS = Math.max(0, (Date.parse(endedAt) - Date.parse(open.startedAt)) / 1000)
      const row = this.db.update(t.pumpRuns).set({ endedAt, durationS, fault }).where(eq(t.pumpRuns.id, open.id)).returning().get()
      return rowToPumpRun(row)
    },
    list: (opts?: { from?: string, to?: string, limit?: number }): PumpRun[] => {
      const conds = []
      if (opts?.from) conds.push(gte(t.pumpRuns.startedAt, opts.from))
      if (opts?.to) conds.push(lte(t.pumpRuns.startedAt, opts.to))
      const q = this.db.select().from(t.pumpRuns)
      const rows = (conds.length ? q.where(and(...conds)) : q).orderBy(desc(t.pumpRuns.startedAt), desc(t.pumpRuns.id)).limit(opts?.limit ?? 50).all()
      const now = Date.now()
      return rows.map((r) => {
        const run = rowToPumpRun(r)
        if (!run.endedAt) run.durationS = Math.max(0, (now - Date.parse(run.startedAt)) / 1000)
        return run
      })
    },
  }

  counters = {
    add: (key: string, delta: number, ts: string): number => {
      this.db.insert(t.counters).values({ key, value: delta, updatedAt: ts })
        .onConflictDoUpdate({ target: t.counters.key, set: { value: sql`${t.counters.value} + ${delta}`, updatedAt: ts } }).run()
      return this.counters.get(key)
    },
    get: (key: string): number => this.db.select().from(t.counters).where(eq(t.counters.key, key)).get()?.value ?? 0,
  }

  backups = {
    add: (r: Omit<BackupRecord, 'id'>): BackupRecord => rowToBackup(this.db.insert(t.backups).values(r).returning().get()),
    list: (limit = 50): BackupRecord[] => this.db.select().from(t.backups).orderBy(desc(t.backups.ts), desc(t.backups.id)).limit(limit).all().map(rowToBackup),
    lastSuccess: (destination?: BackupRecord['destination']): BackupRecord | null => {
      const r = this.db.select().from(t.backups).where(destination ? and(eq(t.backups.ok, true), eq(t.backups.destination, destination)) : eq(t.backups.ok, true)).orderBy(desc(t.backups.ts), desc(t.backups.id)).limit(1).get()
      return r ? rowToBackup(r) : null
    },
  }

  /**
   * SQLite's online backup: a consistent copy while core keeps writing (ADR-0021).
   * The copy is a single file (no WAL) and counts as set up, so a unit restored
   * from it doesn't open on Welcome.
   */
  async backupTo(path: string): Promise<void> {
    this.telemetry.flush()
    // A copy without these rows would look fine and lose them on a restore.
    if (this.heldTelemetry.length > 0) throw new Error(`the card refused ${this.heldTelemetry.length} telemetry rows, so a backup would leave them out`)
    if (this.heldQuality.length > 0) throw new Error(`the card refused ${this.heldQuality.length} quality samples, so a backup would leave them out`)
    await this.sqlite.backup(path)
    const copy = new Database(path)
    try {
      copy.pragma('journal_mode = DELETE')
      copy.prepare('UPDATE device_settings SET setupComplete = 1').run()
    }
    finally {
      copy.close()
    }
  }

  flash = {
    add: (sample: FlashSample): void => {
      this.db.insert(t.flashSamples).values(sample).onConflictDoUpdate({ target: t.flashSamples.ts, set: { sectors: sample.sectors, bytes: sample.bytes } }).run()
    },
    last: (): FlashSample | null => this.db.select().from(t.flashSamples).orderBy(desc(t.flashSamples.ts)).limit(1).get() ?? null,
    since: (fromTs: string): FlashSample[] => this.db.select().from(t.flashSamples).where(gte(t.flashSamples.ts, fromTs)).orderBy(asc(t.flashSamples.ts)).all(),
    prune: (beforeTs: string): number => this.db.delete(t.flashSamples).where(lt(t.flashSamples.ts, beforeTs)).run().changes,
  }

  analyses = {
    add: (rows: AnalysisRow[], omitted?: OmittedAnalysisSlots): void => {
      if (rows.length === 0 && !omitted?.slots.length) return
      const a = t.analysisResults
      this.sqlite.transaction(() => {
        if (omitted?.slots.length && omitted.runs.length) {
          for (const run of omitted.runs) {
            this.db.delete(a).where(and(eq(a.captureId, omitted.captureId), eq(a.source, 'device'),
              eq(a.analyzer, run.analyzer), eq(a.version, run.version), inArray(a.slot, omitted.slots))).run()
          }
        }
        for (const r of rows) {
          const values = { ...r, detail: r.detail ? JSON.stringify(r.detail) : null }
          this.db.insert(t.analysisResults).values(values).onConflictDoUpdate({
            target: [t.analysisResults.captureId, t.analysisResults.analyzer, t.analysisResults.version, t.analysisResults.slot, t.analysisResults.metric],
            set: { value: values.value, detail: values.detail, artifact: values.artifact, source: values.source, ts: values.ts, camera: values.camera },
          }).run()
        }
      })()
    },
    latestVersion: (analyzer: string): number | null => {
      const a = t.analysisResults
      return this.db.select({ version: a.version }).from(a).where(eq(a.analyzer, analyzer)).orderBy(desc(a.version)).limit(1).get()?.version ?? null
    },
    series: (q: { analyzer: string, version?: number, slot: number, metric: string, limit?: number }): AnalysisPoint[] => {
      const a = t.analysisResults
      const version = q.version ?? this.analyses.latestVersion(q.analyzer)
      if (version === null) return []
      return this.db.select({ ts: a.ts, value: a.value, captureId: a.captureId }).from(a)
        .where(and(eq(a.analyzer, q.analyzer), eq(a.version, version), eq(a.slot, q.slot), eq(a.metric, q.metric)))
        .orderBy(desc(a.ts)).limit(q.limit ?? 200).all().reverse()
    },
    forCapture: (captureId: string): AnalysisRow[] =>
      this.db.select().from(t.analysisResults).where(eq(t.analysisResults.captureId, captureId))
        .orderBy(asc(t.analysisResults.analyzer), asc(t.analysisResults.version), asc(t.analysisResults.slot), asc(t.analysisResults.metric)).all().map(rowToAnalysis),
    agreementReadings: (): AgreementReading[] => {
      const a = t.analysisResults
      const l = t.podLabels
      return this.db.select({ captureId: a.captureId, slot: a.slot, analyzer: a.analyzer, version: a.version, metric: a.metric, value: a.value, detail: a.detail })
        .from(l).innerJoin(a, and(eq(a.captureId, l.captureId), eq(a.slot, l.slot)))
        .where(inArray(a.metric, ['green_fraction', 'pod_state'])).all()
        .map(r => ({ ...r, detail: r.detail ? JSON.parse(r.detail) as Record<string, unknown> : null }))
    },
    latestBySlot: ({ analyzer, metric, slots, fromTs }: LatestAnalysisQuery): AnalysisRow[] =>
      slots.length ? this.latestAnalysisBySlot.all({ analyzer, metric, slots: JSON.stringify([...new Set(slots)]), fromTs }).map(rowToAnalysis) : [],
    removeDevice: (captureId: string): void => {
      this.db.delete(t.analysisResults).where(and(eq(t.analysisResults.captureId, captureId), eq(t.analysisResults.source, 'device'))).run()
    },
    range: (fromTs: string, toTs: string): AnalysisRow[] =>
      this.db.select().from(t.analysisResults).where(and(gte(t.analysisResults.ts, fromTs), lte(t.analysisResults.ts, toTs)))
        .orderBy(asc(t.analysisResults.ts), asc(t.analysisResults.id)).all().map(rowToAnalysis),
    scan: (from: string, to: string): Iterable<AnalysisRow> => {
      const a = t.analysisResults
      const lastId = this.db.select({ id: sql<number>`coalesce(max(${a.id}), 0)` }).from(a).get()?.id ?? 0
      const db = this.db
      return (function* () {
        let after: { ts: string, id: number } | undefined
        for (;;) {
          const page: (typeof a.$inferSelect)[] = db.select().from(a).where(and(
            between(a.ts, after?.ts ?? from, to), lte(a.id, lastId),
            after && sql`(${a.ts}, ${a.id}) > (${after.ts}, ${after.id})`,
          )).orderBy(asc(a.ts), asc(a.id)).limit(128).all()
          for (const row of page) yield rowToAnalysis(row)
          if (page.length < 128) return
          after = page.at(-1)
        }
      })()
    },
    count: (from: string, to: string): number => this.db.select({ n: count() }).from(t.analysisResults).where(between(t.analysisResults.ts, from, to)).get()?.n ?? 0,
    stats: (): AnalyzerStats[] =>
      this.db.all<AnalyzerStats>(sql`SELECT analyzer, version, source, count(*) AS rows, count(DISTINCT captureId) AS captures, min(ts) AS firstTs, max(ts) AS lastTs
        FROM analysis_results GROUP BY analyzer, version, source ORDER BY analyzer, version`),
  }

  podLabels = {
    set: (input: PodLabelInput): PodLabel => {
      const l: PodLabel = { source: 'picked', suggested: null, suggestedBy: null, suggestedConfidence: null, ...input }
      return rowToLabel(this.db.insert(t.podLabels).values(l).onConflictDoUpdate({
        target: [t.podLabels.captureId, t.podLabels.slot],
        // The right-hand sides read the row as it was, so a kept snapshot keeps its date too.
        set: {
          label: l.label,
          labelledAt: l.labelledAt,
          ts: l.ts,
          camera: l.camera,
          source: l.source,
          suggested: l.suggested,
          suggestedBy: l.suggestedBy,
          suggestedConfidence: l.suggestedConfidence,
          plant: sql`coalesce(${t.podLabels.plant}, excluded.plant)`,
          plantedAt: sql`CASE WHEN ${t.podLabels.plant} IS NULL THEN excluded.plantedAt ELSE ${t.podLabels.plantedAt} END`,
        },
      }).returning().get() as typeof t.podLabels.$inferSelect)
    },
    remove: (captureId: string, slot: number): boolean =>
      this.db.delete(t.podLabels).where(and(eq(t.podLabels.captureId, captureId), eq(t.podLabels.slot, slot))).run().changes > 0,
    forCapture: (captureId: string): PodLabel[] =>
      this.db.select().from(t.podLabels).where(eq(t.podLabels.captureId, captureId)).orderBy(asc(t.podLabels.slot)).all().map(rowToLabel),
    range: (fromTs: string, toTs: string): PodLabel[] =>
      this.db.select().from(t.podLabels).where(and(gte(t.podLabels.ts, fromTs), lte(t.podLabels.ts, toTs)))
        .orderBy(asc(t.podLabels.ts), asc(t.podLabels.captureId), asc(t.podLabels.slot)).all().map(rowToLabel),
    forSlot: (slot: number, q: { from?: string, to?: string, limit: number }): PodLabel[] =>
      this.db.select().from(t.podLabels).where(and(
        eq(t.podLabels.slot, slot),
        q.from === undefined ? undefined : gte(t.podLabels.ts, q.from),
        q.to === undefined ? undefined : lte(t.podLabels.ts, q.to),
      )).orderBy(desc(t.podLabels.ts), desc(t.podLabels.captureId)).limit(q.limit).all().reverse().map(rowToLabel),
    count: (from: string, to: string): number => this.db.select({ n: count() }).from(t.podLabels).where(between(t.podLabels.ts, from, to)).get()?.n ?? 0,
    list: (q: { label?: PodLabelValue, camera?: 'upper' | 'lower', limit: number, before?: PodLabelCursor }): PodLabel[] => {
      const b = q.before
      return this.db.select().from(t.podLabels).where(and(
        q.label ? eq(t.podLabels.label, q.label) : undefined,
        q.camera ? eq(t.podLabels.camera, q.camera) : undefined,
        b ? or(lt(t.podLabels.ts, b.ts), and(eq(t.podLabels.ts, b.ts), or(lt(t.podLabels.captureId, b.captureId), and(eq(t.podLabels.captureId, b.captureId), gt(t.podLabels.slot, b.slot))))) : undefined,
      )).orderBy(desc(t.podLabels.ts), desc(t.podLabels.captureId), asc(t.podLabels.slot)).limit(q.limit).all().map(rowToLabel)
    },
    counts: (): Record<PodLabelValue, number> => {
      const out = Object.fromEntries(POD_LABELS.map(l => [l, 0])) as Record<PodLabelValue, number>
      for (const r of this.db.select({ label: t.podLabels.label, n: sql<number>`count(*)` }).from(t.podLabels).groupBy(t.podLabels.label).all()) out[r.label] = r.n
      return out
    },
    bySource: (): Array<{ source: PodLabelSource, suggestedBy: string | null, n: number }> =>
      this.db.select({ source: t.podLabels.source, suggestedBy: t.podLabels.suggestedBy, n: sql<number>`count(*)` }).from(t.podLabels)
        .groupBy(t.podLabels.source, t.podLabels.suggestedBy).orderBy(asc(t.podLabels.source), asc(t.podLabels.suggestedBy)).all(),
    lastBefore: (ts: string): PodLabel[] => {
      const newest = this.db.select({ slot: t.podLabels.slot, ts: sql<string>`max(${t.podLabels.ts})`.as('newest') }).from(t.podLabels)
        .where(lt(t.podLabels.ts, ts)).groupBy(t.podLabels.slot).as('newest')
      return this.db.select({ l: t.podLabels }).from(t.podLabels).innerJoin(newest, and(eq(t.podLabels.slot, newest.slot), eq(t.podLabels.ts, newest.ts)))
        .orderBy(asc(t.podLabels.slot), asc(t.podLabels.captureId)).all().map(r => rowToLabel(r.l))
        .filter((l, i, all) => all[i - 1]?.slot !== l.slot)
    },
    captures: (limit = 50): Array<{ captureId: string, ts: string, camera: 'upper' | 'lower', pods: number }> =>
      this.db.select({ captureId: t.podLabels.captureId, ts: t.podLabels.ts, camera: t.podLabels.camera, pods: sql<number>`count(*)` }).from(t.podLabels)
        .groupBy(t.podLabels.captureId).orderBy(desc(t.podLabels.ts), asc(t.podLabels.captureId)).limit(limit).all(),
  }

  dismissals = {
    dismiss: (d: SuggestionDismissal): SuggestionDismissal =>
      this.db.insert(t.suggestionDismissals).values(d)
        .onConflictDoUpdate({ target: [t.suggestionDismissals.captureId, t.suggestionDismissals.slot], set: { ts: d.ts } }).returning().get(),
    restore: (captureId: string, slot: number): boolean =>
      this.db.delete(t.suggestionDismissals).where(and(eq(t.suggestionDismissals.captureId, captureId), eq(t.suggestionDismissals.slot, slot))).run().changes > 0,
    forCapture: (captureId: string): SuggestionDismissal[] =>
      this.db.select().from(t.suggestionDismissals).where(eq(t.suggestionDismissals.captureId, captureId)).orderBy(asc(t.suggestionDismissals.slot)).all(),
    range: (fromTs: string, toTs: string): SuggestionDismissal[] =>
      this.db.select().from(t.suggestionDismissals).where(and(gte(t.suggestionDismissals.ts, fromTs), lte(t.suggestionDismissals.ts, toTs)))
        .orderBy(asc(t.suggestionDismissals.ts), asc(t.suggestionDismissals.captureId), asc(t.suggestionDismissals.slot)).all(),
  }

  podCodes = {
    pairs: (): PodCodePair[] => this.db.select().from(t.podCodes).orderBy(asc(t.podCodes.code)).all(),
    pair: (code: string): PodCodePair | null => this.db.select().from(t.podCodes).where(eq(t.podCodes.code, code)).get() ?? null,
    confirm: (code: string, plant: string, ts: string): PodCodePair =>
      this.db.insert(t.podCodes).values({ code, plant, confirmedAt: ts })
        .onConflictDoUpdate({ target: t.podCodes.code, set: { plant, confirmedAt: ts } }).returning().get(),
    forget: (code: string): boolean => this.db.delete(t.podCodes).where(eq(t.podCodes.code, code)).run().changes > 0,
    reads: (): PodCodeRead[] => this.db.select().from(t.podCodeReads).orderBy(asc(t.podCodeReads.slot)).all(),
    setReads: (camera: 'upper' | 'lower', reads: PodCodeRead[]): void => {
      this.db.transaction((tx) => {
        tx.delete(t.podCodeReads).where(eq(t.podCodeReads.camera, camera)).run()
        if (reads.length) tx.insert(t.podCodeReads).values(reads.map(r => ({ ...r, camera }))).onConflictDoUpdate({ target: t.podCodeReads.slot, set: { camera, code: sql`excluded.code`, confidence: sql`excluded.confidence`, ts: sql`excluded.ts` } }).run()
      })
    },
  }

  automations = {
    list: (): Automation[] => this.db.select().from(t.automations).orderBy(asc(t.automations.id)).all().map(rowToAutomation),
    get: (id: number): Automation | null => {
      const r = this.db.select().from(t.automations).where(eq(t.automations.id, id)).get()
      return r ? rowToAutomation(r) : null
    },
    create: (rule: Omit<AutomationRule, 'id'>, ts: string): Automation => {
      const r = this.db.insert(t.automations).values({ ...automationColumns(rule), createdAt: ts, updatedAt: ts }).returning().get()
      return rowToAutomation(r)
    },
    update: (id: number, patch: Partial<Omit<AutomationRule, 'id'>>, ts: string): Automation | null => {
      const r = this.db.update(t.automations).set({ ...automationColumns(patch), updatedAt: ts }).where(eq(t.automations.id, id)).returning().get()
      return r ? rowToAutomation(r) : null
    },
    remove: (id: number): boolean => {
      this.db.delete(t.automationRuns).where(eq(t.automationRuns.automationId, id)).run()
      return this.db.delete(t.automations).where(eq(t.automations.id, id)).run().changes > 0
    },
    addRun: (run: Omit<AutomationRun, 'id'>): void => {
      this.db.insert(t.automationRuns).values({ ...run, detail: JSON.stringify(run.detail ?? {}) }).run()
    },
    runs: (q?: { automationId?: number, limit?: number }): AutomationRun[] => {
      const base = this.db.select().from(t.automationRuns)
      const rows = (q?.automationId !== undefined ? base.where(eq(t.automationRuns.automationId, q.automationId)) : base)
        .orderBy(desc(t.automationRuns.id)).limit(q?.limit ?? 100).all()
      return rows.map(r => ({ ...r, detail: JSON.parse(r.detail) as unknown }))
    },
    pruneRuns: (beforeTs: string): number => this.db.delete(t.automationRuns).where(lt(t.automationRuns.firedAt, beforeTs)).run().changes,
  }

  notifications = {
    channels: {
      list: (): NotificationChannel[] => this.db.select().from(t.notificationChannels).orderBy(asc(t.notificationChannels.id)).all().map(rowToNotifyChannel),
      get: (id: number): NotificationChannel | null => {
        const r = this.db.select().from(t.notificationChannels).where(eq(t.notificationChannels.id, id)).get()
        return r ? rowToNotifyChannel(r) : null
      },
      create: (ch: Omit<NotificationChannel, 'id' | 'createdAt' | 'updatedAt'>, ts: string): NotificationChannel => {
        const r = this.db.insert(t.notificationChannels).values({ ...notifyChannelColumns(ch), createdAt: ts, updatedAt: ts }).returning().get()
        return rowToNotifyChannel(r)
      },
      update: (id: number, patch: Partial<Omit<NotificationChannel, 'id' | 'createdAt' | 'updatedAt'>>, ts: string): NotificationChannel | null => {
        const r = this.db.update(t.notificationChannels).set({ ...notifyChannelColumns(patch), updatedAt: ts }).where(eq(t.notificationChannels.id, id)).returning().get()
        return r ? rowToNotifyChannel(r) : null
      },
      remove: (id: number): boolean => this.db.delete(t.notificationChannels).where(eq(t.notificationChannels.id, id)).run().changes > 0,
    },
    rules: {
      list: (): NotificationRule[] => this.db.select().from(t.notificationRules).orderBy(asc(t.notificationRules.id)).all().map(rowToNotifyRule),
      get: (id: number): NotificationRule | null => {
        const r = this.db.select().from(t.notificationRules).where(eq(t.notificationRules.id, id)).get()
        return r ? rowToNotifyRule(r) : null
      },
      create: (rule: Omit<NotificationRule, 'id' | 'createdAt' | 'updatedAt'>, ts: string): NotificationRule => {
        const r = this.db.insert(t.notificationRules).values({ ...notifyRuleColumns(rule), createdAt: ts, updatedAt: ts }).returning().get()
        return rowToNotifyRule(r)
      },
      update: (id: number, patch: Partial<Omit<NotificationRule, 'id' | 'createdAt' | 'updatedAt'>>, ts: string): NotificationRule | null => {
        const r = this.db.update(t.notificationRules).set({ ...notifyRuleColumns(patch), updatedAt: ts }).where(eq(t.notificationRules.id, id)).returning().get()
        return r ? rowToNotifyRule(r) : null
      },
      remove: (id: number): boolean => {
        this.db.delete(t.notificationRuns).where(eq(t.notificationRuns.ruleId, id)).run()
        return this.db.delete(t.notificationRules).where(eq(t.notificationRules.id, id)).run().changes > 0
      },
    },
    runs: {
      add: (run: Omit<NotificationRun, 'id'>): void => {
        this.db.insert(t.notificationRuns).values({ ...run, detail: JSON.stringify(run.detail ?? {}) }).run()
      },
      list: (q?: { ruleId?: number, limit?: number }): NotificationRun[] => {
        const base = this.db.select().from(t.notificationRuns)
        const rows = (q?.ruleId !== undefined ? base.where(eq(t.notificationRuns.ruleId, q.ruleId)) : base)
          .orderBy(desc(t.notificationRuns.id)).limit(q?.limit ?? 100).all()
        return rows.map(r => ({ ...r, outcome: r.outcome as NotificationRun['outcome'], detail: JSON.parse(r.detail) as unknown }))
      },
      prune: (beforeTs: string): number => this.db.delete(t.notificationRuns).where(lt(t.notificationRuns.firedAt, beforeTs)).run().changes,
    },
    ios: {
      devices: {
        list: (): IosDevice[] => this.db.select().from(t.notificationIosDevices).all().map(rowToIosDevice),
        get: (deviceId: string): IosDevice | null => {
          const r = this.db.select().from(t.notificationIosDevices).where(eq(t.notificationIosDevices.deviceId, deviceId)).get()
          return r ? rowToIosDevice(r) : null
        },
        upsert: (d: Omit<IosDevice, 'createdAt' | 'updatedAt'>, ts: string): IosDevice => {
          const r = this.db.insert(t.notificationIosDevices).values({ ...d, createdAt: ts, updatedAt: ts })
            .onConflictDoUpdate({ target: t.notificationIosDevices.deviceId, set: { name: d.name, token: d.token, environment: d.environment, bundleId: d.bundleId, updatedAt: ts } })
            .returning().get()
          return rowToIosDevice(r)
        },
        setToken: (deviceId: string, token: string | null, ts: string): void => {
          this.db.update(t.notificationIosDevices).set({ token, updatedAt: ts }).where(eq(t.notificationIosDevices.deviceId, deviceId)).run()
        },
        remove: (deviceId: string): boolean => this.db.delete(t.notificationIosDevices).where(eq(t.notificationIosDevices.deviceId, deviceId)).run().changes > 0,
      },
      activityTokens: {
        list: (): ActivityToken[] => this.db.select().from(t.notificationActivityTokens).orderBy(asc(t.notificationActivityTokens.id)).all()
          .map(r => ({ deviceId: r.deviceId, kind: r.kind as ActivityToken['kind'], activityId: r.activityId, token: r.token, environment: r.environment as ApnsEnvironment, updatedAt: r.updatedAt })),
        upsert: (tok: Omit<ActivityToken, 'updatedAt'>, ts: string): void => {
          const a = t.notificationActivityTokens
          this.db.transaction((tx) => {
            const same = tok.kind === 'start'
              ? and(eq(a.deviceId, tok.deviceId), eq(a.kind, 'start'))
              : and(eq(a.deviceId, tok.deviceId), eq(a.kind, 'update'), eq(a.activityId, tok.activityId ?? ''))
            tx.delete(a).where(same).run()
            tx.insert(a).values({ ...tok, updatedAt: ts }).run()
          })
        },
        removeToken: (token: string): void => {
          this.db.delete(t.notificationActivityTokens).where(eq(t.notificationActivityTokens.token, token)).run()
        },
        removeKind: (kind: ActivityToken['kind']): void => {
          this.db.delete(t.notificationActivityTokens).where(eq(t.notificationActivityTokens.kind, kind)).run()
        },
        removeDevice: (deviceId: string): void => {
          this.db.delete(t.notificationActivityTokens).where(eq(t.notificationActivityTokens.deviceId, deviceId)).run()
        },
      },
      feed: {
        add: (item: Omit<FeedItem, 'id'>): FeedItem => rowToFeed(this.db.insert(t.notificationFeed).values(item).returning().get()),
        after: (afterId: number, limit: number): FeedItem[] => this.db.select().from(t.notificationFeed).where(gt(t.notificationFeed.id, afterId))
          .orderBy(asc(t.notificationFeed.id)).limit(limit).all().map(rowToFeed),
        latestId: (): number | null => this.db.select({ id: t.notificationFeed.id }).from(t.notificationFeed).orderBy(desc(t.notificationFeed.id)).limit(1).get()?.id ?? null,
        prune: (keep: number): void => {
          const cut = this.db.select({ id: t.notificationFeed.id }).from(t.notificationFeed).orderBy(desc(t.notificationFeed.id)).limit(1).offset(keep).get()
          if (cut) this.db.delete(t.notificationFeed).where(lte(t.notificationFeed.id, cut.id)).run()
        },
      },
    },
  }

  tankActions = {
    add: (a: Omit<TankAction, 'id' | 'createdAt'>, createdAt: string): TankAction => this.db.insert(t.tankActions).values({ ...a, createdAt }).returning().get(),
    list: (q?: { kind?: TankActionKind, limit?: number }): TankAction[] => {
      const base = this.db.select().from(t.tankActions)
      return (q?.kind ? base.where(eq(t.tankActions.kind, q.kind)) : base).orderBy(desc(t.tankActions.ts), desc(t.tankActions.id)).limit(q?.limit ?? 100).all()
    },
    remove: (id: number): boolean => this.db.delete(t.tankActions).where(eq(t.tankActions.id, id)).run().changes > 0,
  }

  plans = {
    list: (): PlanRow[] => this.db.select().from(t.plans).orderBy(desc(t.plans.updatedAt)).all().map(rowToPlan),
    get: (id: string): PlanRow | null => {
      const r = this.db.select().from(t.plans).where(eq(t.plans.id, id)).get()
      return r ? rowToPlan(r) : null
    },
    save: (p: Omit<PlanRow, 'createdAt' | 'updatedAt' | 'appliedAt' | 'issued'>): PlanRow => {
      const now = new Date().toISOString()
      const values = { id: p.id, name: p.name, model: p.model, mode: p.mode, request: JSON.stringify(p.request), layout: JSON.stringify(p.layout), sowing: JSON.stringify(p.sowing), createdAt: now, updatedAt: now }
      this.db.insert(t.plans).values(values).onConflictDoUpdate({ target: t.plans.id, set: { name: values.name, model: values.model, mode: values.mode, request: values.request, layout: values.layout, sowing: values.sowing, updatedAt: now } }).run()
      return this.plans.get(p.id) as PlanRow
    },
    remove: (id: string): boolean => this.db.delete(t.plans).where(eq(t.plans.id, id)).run().changes > 0,
    markApplied: (id: string, ts: string): PlanRow | null => {
      const r = this.db.update(t.plans).set({ appliedAt: ts }).where(eq(t.plans.id, id)).returning().get()
      return r ? rowToPlan(r) : null
    },
    markIssued: (id: string, key: string): void => {
      const p = this.plans.get(id)
      if (!p || p.issued.includes(key)) return
      this.db.update(t.plans).set({ issued: JSON.stringify([...p.issued, key]) }).where(eq(t.plans.id, id)).run()
    },
  }

  close(): void {
    this.telemetry.flush()
    this.sqlite.close()
  }

  /** The held detail as a column patch, to persist with the alert's next state change. */
  private takeLiveDetail(id: number): { detail?: string } {
    const detail = this.liveDetail.get(id)
    this.liveDetail.delete(id)
    return detail === undefined ? {} : { detail }
  }
}

function rowToSchedule(r: typeof t.schedules.$inferSelect): Schedule {
  return { ...r, spec: JSON.parse(r.spec) as LightSpec | PumpSpec }
}

function rowToCustomPlant({ harvestMinMonths, harvestMaxMonths, ...r }: typeof t.customPlants.$inferSelect): CustomPlant {
  return { ...r, harvestMonths: [harvestMinMonths, harvestMaxMonths] }
}

function rowToPlan(r: typeof t.plans.$inferSelect): PlanRow {
  return { ...r, request: JSON.parse(r.request) as PlanRow['request'], layout: JSON.parse(r.layout) as PlanRow['layout'], sowing: JSON.parse(r.sowing) as PlanRow['sowing'], issued: JSON.parse(r.issued) as string[] }
}

function rowToSaved(r: typeof t.scheduleLibrary.$inferSelect): SavedSchedule {
  return { ...r, cycles: JSON.parse(r.cycles) as SavedCycle[] }
}

function rowToCycle(r: typeof t.growCycles.$inferSelect): GrowCycle {
  return { ...r, issued: JSON.parse(r.issued) as string[], stageStarts: JSON.parse(r.stageStarts) as Record<string, string> }
}

function rowToAnalysis(r: typeof t.analysisResults.$inferSelect): AnalysisRow {
  return { captureId: r.captureId, ts: r.ts, camera: r.camera, analyzer: r.analyzer, version: r.version, source: r.source, slot: r.slot, metric: r.metric, value: r.value, detail: r.detail ? JSON.parse(r.detail) as Record<string, unknown> : null, artifact: r.artifact }
}

function rowToLabel(r: typeof t.podLabels.$inferSelect): PodLabel {
  return {
    captureId: r.captureId, ts: r.ts, camera: r.camera, slot: r.slot, label: r.label, labelledAt: r.labelledAt, plant: r.plant, plantedAt: r.plantedAt,
    source: r.source, suggested: r.suggested, suggestedBy: r.suggestedBy, suggestedConfidence: r.suggestedConfidence,
  }
}

function automationColumns(r: Partial<Omit<AutomationRule, 'id'>>) {
  const out: Partial<typeof t.automations.$inferInsert> = {}
  if (r.name !== undefined) out.name = r.name
  if (r.enabled !== undefined) out.enabled = r.enabled
  if (r.dryRun !== undefined) out.dryRun = r.dryRun
  if (r.priority !== undefined) out.priority = r.priority
  if (r.cooldownMin !== undefined) out.cooldownMin = r.cooldownMin
  if (r.trigger !== undefined) out.trigger = JSON.stringify(r.trigger)
  if (r.conditions !== undefined) out.conditions = JSON.stringify(r.conditions)
  if (r.actions !== undefined) out.actions = JSON.stringify(r.actions)
  return out as typeof t.automations.$inferInsert
}

function rowToAutomation(r: typeof t.automations.$inferSelect): Automation {
  return { ...r, trigger: JSON.parse(r.trigger) as AutomationRule['trigger'], conditions: JSON.parse(r.conditions) as AutomationRule['conditions'], actions: JSON.parse(r.actions) as AutomationRule['actions'] }
}

function rowToBackup(r: typeof t.backups.$inferSelect): BackupRecord {
  return { ...r, destination: r.destination as BackupRecord['destination'] }
}

function notifyChannelColumns(ch: Partial<Omit<NotificationChannel, 'id' | 'createdAt' | 'updatedAt'>>) {
  const out: Partial<typeof t.notificationChannels.$inferInsert> = {}
  if (ch.name !== undefined) out.name = ch.name
  if (ch.kind !== undefined) out.kind = ch.kind as typeof t.notificationChannels.$inferInsert['kind']
  if (ch.enabled !== undefined) out.enabled = ch.enabled
  if (ch.config !== undefined) out.config = JSON.stringify(ch.config)
  if (ch.secrets !== undefined) out.secrets = JSON.stringify(ch.secrets)
  return out as typeof t.notificationChannels.$inferInsert
}

function notifyRuleColumns(rule: Partial<Omit<NotificationRule, 'id' | 'createdAt' | 'updatedAt'>>) {
  const out: Partial<typeof t.notificationRules.$inferInsert> = {}
  if (rule.name !== undefined) out.name = rule.name
  if (rule.enabled !== undefined) out.enabled = rule.enabled
  if (rule.trigger !== undefined) out.trigger = JSON.stringify(rule.trigger)
  if (rule.conditions !== undefined) out.conditions = JSON.stringify(rule.conditions)
  if (rule.channelIds !== undefined) out.channelIds = JSON.stringify(rule.channelIds)
  if (rule.titleTemplate !== undefined) out.titleTemplate = rule.titleTemplate
  if (rule.messageTemplate !== undefined) out.messageTemplate = rule.messageTemplate
  if (rule.priority !== undefined) out.priority = rule.priority
  if (rule.cooldownMin !== undefined) out.cooldownMin = rule.cooldownMin
  if (rule.quietHours !== undefined) out.quietHours = rule.quietHours ? JSON.stringify(rule.quietHours) : null
  if (rule.ignoreQuietHours !== undefined) out.ignoreQuietHours = rule.ignoreQuietHours
  if (rule.repeatWhileTrue !== undefined) out.repeatWhileTrue = rule.repeatWhileTrue
  return out as typeof t.notificationRules.$inferInsert
}

function rowToIosDevice(r: typeof t.notificationIosDevices.$inferSelect): IosDevice {
  return { ...r, environment: r.environment as ApnsEnvironment }
}

function rowToFeed(r: typeof t.notificationFeed.$inferSelect): FeedItem {
  return { ...r, level: r.level as FeedLevel }
}

function rowToNotifyChannel(r: typeof t.notificationChannels.$inferSelect): NotificationChannel {
  return { ...r, config: JSON.parse(r.config) as ChannelConfig, secrets: JSON.parse(r.secrets) as ChannelSecrets }
}

function rowToNotifyRule(r: typeof t.notificationRules.$inferSelect): NotificationRule {
  return {
    ...r,
    trigger: JSON.parse(r.trigger) as NotifyTrigger,
    conditions: JSON.parse(r.conditions) as Condition,
    channelIds: JSON.parse(r.channelIds) as number[],
    priority: r.priority as NotifyPriority,
    quietHours: r.quietHours ? JSON.parse(r.quietHours) as NotificationRule['quietHours'] : null,
  }
}

function rowToPumpRun(r: typeof t.pumpRuns.$inferSelect): PumpRun {
  return {
    id: r.id,
    startedAt: r.startedAt,
    endedAt: r.endedAt ?? null,
    durationS: r.durationS,
    source: r.source as PumpRun['source'],
    scheduleId: r.scheduleId ?? null,
    scheduledDurationS: r.scheduledDurationS ?? null,
    fault: r.fault ?? null,
    level: r.level ?? null,
  }
}
