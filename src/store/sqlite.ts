import Database from 'better-sqlite3'
import { and, asc, desc, eq, gt, gte, inArray, lt, lte, notInArray, or, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SensorId } from '../hardware/contract'
import type { AutomationRule } from '../autopilot/types'
import * as t from '../db/schema'
import { downsample, pointKey, windowed } from './memory'
import type { ActuatorEvent, AlertRow, Automation, AutomationRun, AnalysisPoint, AnalysisRow, AnalyzerStats, BackupRecord, Capture, CustomPlant, DeviceSettings, ExternalSource, FlashSample, GrowCycle, GrowProtocolState, GrowStage, LightSpec, NurseryPod, PlanRow, PlantProfile, Pod, PodBoxRead, PodCodePair, PodCodeRead, PodLabel, PodLabelCursor, PodLabelInput, PodLabelSource, PodLabelValue, PumpSpec, RecordedActuator, SavedCycle, SavedSchedule, Schedule, ScheduleRun, Store, SuggestionDismissal, TankAction, TankActionKind, TelemetryPoint } from './types'
import { DEFAULT_SETTINGS, LAST_POST_WRITE_MS, NURSERY_PODS, POD_LABELS, podHolds, podsAwaited, PodsInUse, profileKey } from './types'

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
/** How many times `telemetry.addOnce` looks up in one query. */
const ONCE_SLICE = 500

const ACTUATOR_EVENT = { ts: t.actuatorEvents.ts, actuator: t.actuatorEvents.actuator, level: t.actuatorEvents.level }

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
  /** Rows waiting for the next flush (ADR-0021). */
  private heldTelemetry: TelemetryPoint[] = []
  /** The light's and pump's changes waiting for the same flush (ADR 0034). */
  private heldActuator: ActuatorEvent[] = []
  /** A full buffer's own flush failed: new samples leave retrying to the timer until a flush lands. */
  private capFlushFailed = false
  /** Newest detail of active alerts whose rows still hold an older one, by alert id. */
  private readonly liveDetail = new Map<number, string>()
  /** Each analyser's newest version with rows, once read: a series asks per pod, and the scan for it takes seconds on the unit. */
  private readonly latestVersions = new Map<string, number | null>()
  /** External sources' last posts their rows don't hold yet, by source id (ADR-0021). */
  private readonly heldPosts = new Map<number, string>()

  constructor(opts: SqliteStoreOptions) {
    // better-sqlite3 creates the file but not its directory; a fresh install has no ./data yet.
    if (opts.url !== ':memory:') mkdirSync(dirname(resolve(opts.url)), { recursive: true })
    this.sqlite = new Database(opts.url)
    this.sqlite.pragma('journal_mode = WAL')
    this.sqlite.pragma('busy_timeout = 5000')
    this.db = drizzle(this.sqlite, { schema: t })
    migrate(this.db, { migrationsFolder: opts.migrationsFolder ?? defaultMigrationsFolder() })
    this.seed(opts.podCount ?? 30)
  }

  private seed(podCount: number) {
    const now = new Date().toISOString()
    this.db.insert(t.deviceSettings).values({ id: 1, ...DEFAULT_SETTINGS, updatedAt: now }).onConflictDoNothing().run()
    // Only a card with no pods yet: a tower set up with fewer (a Studio's 16) must not grow back at the next start.
    if (!this.db.select({ n: sql<number>`count(*)` }).from(t.pods).get()?.n) {
      for (let slot = 1; slot <= podCount; slot++) {
        this.db.insert(t.pods).values({ slot, status: 'empty', notes: '', updatedAt: now, statusSince: now }).onConflictDoNothing().run()
      }
    }
    for (let slot = 1; slot <= NURSERY_PODS; slot++) {
      this.db.insert(t.nurseryPods).values({ slot, updatedAt: now }).onConflictDoNothing().run()
    }
  }

  settings = {
    get: (): DeviceSettings => {
      const row = this.db.select().from(t.deviceSettings).where(eq(t.deviceSettings.id, 1)).get()
      if (!row) throw new Error('device_settings row missing')
      const rest: DeviceSettings & { id?: number } = { ...row }
      delete rest.id
      return rest
    },
    update: (patch: Partial<Omit<DeviceSettings, 'updatedAt'>>): DeviceSettings => {
      this.db.update(t.deviceSettings).set({ ...patch, updatedAt: new Date().toISOString() }).where(eq(t.deviceSettings.id, 1)).run()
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
    list: (opts?: { activeOnly?: boolean }): AlertRow[] => {
      const q = this.db.select().from(t.alerts)
      const rows = opts?.activeOnly ? q.where(eq(t.alerts.active, true)).all() : q.all()
      return rows.map(r => ({ ...r, detail: this.liveDetail.get(r.id) ?? r.detail })).sort((a, b) => b.raisedAt.localeCompare(a.raisedAt))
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

  pods = {
    list: (): Pod[] => this.db.select().from(t.pods).orderBy(asc(t.pods.slot)).all(),
    update: (slot: number, patch: Partial<Omit<Pod, 'slot' | 'updatedAt' | 'statusSince'>>, ts: string): Pod => {
      const prev = this.db.select().from(t.pods).where(eq(t.pods.slot, slot)).get()
      if (!prev) throw new Error(`no pod ${slot}`)
      const moved = patch.status !== undefined && patch.status !== prev.status
      const r = this.db.update(t.pods).set({ ...patch, updatedAt: ts, ...(moved ? { statusSince: ts } : {}) }).where(eq(t.pods.slot, slot)).returning().get()
      if (!r) throw new Error(`no pod ${slot}`)
      return r
    },
    resize: (count: number, ts: string): Pod[] => this.sqlite.transaction(() => {
      const held = this.pods.list().filter(p => p.slot > count && podHolds(p)).map(p => p.slot)
      const awaited = podsAwaited(this.nursery.list(), count)
      if (held.length || awaited.length) throw new PodsInUse(held, awaited)
      this.db.delete(t.pods).where(gt(t.pods.slot, count)).run()
      for (let slot = 1; slot <= count; slot++) {
        this.db.insert(t.pods).values({ slot, status: 'empty', notes: '', updatedAt: ts, statusSince: ts }).onConflictDoNothing().run()
      }
      return this.pods.list()
    })(),
  }

  nursery = {
    list: (): NurseryPod[] => this.db.select().from(t.nurseryPods).orderBy(asc(t.nurseryPods.slot)).all(),
    update: (slot: number, patch: Partial<Omit<NurseryPod, 'slot' | 'updatedAt'>>, ts: string): NurseryPod => {
      const r = this.db.update(t.nurseryPods).set({ ...patch, updatedAt: ts }).where(eq(t.nurseryPods.slot, slot)).returning().get()
      if (!r) throw new Error(`no nursery pod ${slot}`)
      return r
    },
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
      const cols = { name: p.name, category: p.category, zone: p.zone, harvestMinMonths: p.harvestMonths[0], harvestMaxMonths: p.harvestMonths[1], careLevel: p.careLevel, size: p.size, succession: p.succession, tolerates: p.tolerates ? JSON.stringify(p.tolerates) : null, source: p.source, updatedAt: ts }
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

  captures = {
    add: (c: Capture): void => {
      this.db.insert(t.captures).values(c).run()
    },
    list: (camera?: 'upper' | 'lower', limit = 100): Capture[] => {
      const q = this.db.select().from(t.captures)
      const rows = camera ? q.where(eq(t.captures.camera, camera)).orderBy(desc(t.captures.ts)).limit(limit).all() : q.orderBy(desc(t.captures.ts)).limit(limit).all()
      return rows
    },
    get: (id: string): Capture | null => this.db.select().from(t.captures).where(eq(t.captures.id, id)).get() ?? null,
    prune: (camera: 'upper' | 'lower', keep: number): Capture[] => {
      const rows = this.db.select().from(t.captures).where(eq(t.captures.camera, camera)).orderBy(desc(t.captures.ts)).all()
      const drop = rows.slice(keep)
      for (const d of drop) this.db.delete(t.captures).where(eq(t.captures.id, d.id)).run()
      return drop
    },
  }

  telemetry = {
    add: (pts: TelemetryPoint[]): void => {
      this.heldTelemetry.push(...pts)
      if (this.heldTelemetry.length < MAX_HELD_TELEMETRY) return
      if (!this.capFlushFailed) {
        this.telemetry.flush()
        this.capFlushFailed = this.heldTelemetry.length > 0
      }
      // A card that refuses writes must not grow memory: the oldest rows go first.
      this.heldTelemetry.splice(0, this.heldTelemetry.length - MAX_HELD_TELEMETRY)
    },
    range: (sensor: SensorId, fromTs: string, toTs: string, maxPoints = 500): TelemetryPoint[] => {
      const rows = this.db.select({ ts: t.telemetry.ts, sensor: t.telemetry.sensor, value: t.telemetry.value }).from(t.telemetry)
        .where(and(eq(t.telemetry.sensor, sensor), gte(t.telemetry.ts, fromTs), lte(t.telemetry.ts, toTs))).orderBy(asc(t.telemetry.ts)).all() as TelemetryPoint[]
      // Merged rather than flushed, so a chart polling every minute costs no write.
      const held = this.heldTelemetry.filter(p => p.sensor === sensor && p.ts >= fromTs && p.ts <= toTs)
      return downsample(held.length ? [...rows, ...held].sort((a, b) => a.ts.localeCompare(b.ts)) : rows, maxPoints)
    },
    addOnce: (pts: TelemetryPoint[]): number => {
      const seen = new Set(this.heldTelemetry.map(pointKey))
      for (const sensor of new Set(pts.map(p => p.sensor))) {
        const times = pts.filter(p => p.sensor === sensor).map(p => p.ts)
        // In slices: a full batch is 1,000 times, and each is a bound variable.
        for (let i = 0; i < times.length; i += ONCE_SLICE) {
          const stored = this.db.select({ ts: t.telemetry.ts }).from(t.telemetry).where(and(eq(t.telemetry.sensor, sensor), inArray(t.telemetry.ts, times.slice(i, i + ONCE_SLICE)))).all()
          for (const r of stored) seen.add(pointKey({ sensor, ts: r.ts, value: 0 }))
        }
      }
      const fresh = pts.filter(p => !seen.has(pointKey(p)) && seen.add(pointKey(p)))
      this.telemetry.add(fresh)
      return fresh.length
    },
    flush: (): boolean => {
      if (this.heldTelemetry.length === 0 && this.heldActuator.length === 0) return true
      try {
        // One transaction: the light's and pump's changes land on pages this write dirties anyway.
        this.sqlite.transaction(() => {
          if (this.heldTelemetry.length) this.db.insert(t.telemetry).values(this.heldTelemetry).run()
          if (this.heldActuator.length) this.db.insert(t.actuatorEvents).values(this.heldActuator).run()
        })()
        this.heldTelemetry = []
        this.heldActuator = []
        this.capFlushFailed = false
        return true
      }
      catch (e) {
        console.warn(`telemetry flush failed, holding ${this.heldTelemetry.length} rows: ${(e as Error).message}`)
        return false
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
    oldestTs: (): string | null => {
      // By time, not by row: a source's backlog (ADR 0033) is older than rows stored before it. Per sensor, for the index.
      const firsts = SensorId.options.map(sensor => this.db.select({ ts: sql<string | null>`min(${t.telemetry.ts})` }).from(t.telemetry).where(eq(t.telemetry.sensor, sensor)).get()?.ts).filter(ts => !!ts) as string[]
      return firsts.length ? firsts.reduce((a, b) => (a < b ? a : b)) : null
    },
    newestStoredTs: (sensors: readonly SensorId[]): string | null => {
      // Per sensor, for the index, as `oldestTs` reads.
      const lasts = sensors.map(sensor => this.db.select({ ts: sql<string | null>`max(${t.telemetry.ts})` }).from(t.telemetry).where(eq(t.telemetry.sensor, sensor)).get()?.ts).filter(ts => !!ts) as string[]
      return lasts.length ? lasts.reduce((a, b) => (a > b ? a : b)) : null
    },
    above: (sensor: SensorId, fromTs: string, toTs: string, min: number): string[] => {
      const rows = this.db.select({ ts: t.telemetry.ts }).from(t.telemetry)
        .where(and(eq(t.telemetry.sensor, sensor), gte(t.telemetry.ts, fromTs), lt(t.telemetry.ts, toTs), gte(t.telemetry.value, min))).orderBy(asc(t.telemetry.ts)).all().map(r => r.ts)
      const held = this.heldTelemetry.filter(p => p.sensor === sensor && p.ts >= fromTs && p.ts < toTs && p.value >= min).map(p => p.ts)
      return held.length ? [...rows, ...held].sort() : rows
    },
  }

  actuatorEvents = {
    add: (e: ActuatorEvent): void => {
      this.heldActuator.push(e)
      // As telemetry: a card that refuses writes must not grow memory.
      this.heldActuator.splice(0, this.heldActuator.length - MAX_HELD_TELEMETRY)
    },
    last: (actuator: RecordedActuator): ActuatorEvent | null =>
      this.heldActuator.findLast(e => e.actuator === actuator)
      ?? this.db.select(ACTUATOR_EVENT).from(t.actuatorEvents).where(eq(t.actuatorEvents.actuator, actuator)).orderBy(desc(t.actuatorEvents.ts), desc(t.actuatorEvents.id)).limit(1).get()
      ?? null,
    firstTs: (actuator: RecordedActuator): string | null =>
      this.db.select({ ts: t.actuatorEvents.ts }).from(t.actuatorEvents).where(eq(t.actuatorEvents.actuator, actuator)).orderBy(asc(t.actuatorEvents.ts)).limit(1).get()?.ts
      ?? this.heldActuator.find(e => e.actuator === actuator)?.ts
      ?? null,
    range: (actuator: RecordedActuator, fromTs: string, toTs: string, limit: number): ActuatorEvent[] => {
      const of = eq(t.actuatorEvents.actuator, actuator)
      // Each of the three reads the (actuator, ts) index from one end, so none scans.
      const before = this.db.select(ACTUATOR_EVENT).from(t.actuatorEvents).where(and(of, lt(t.actuatorEvents.ts, fromTs))).orderBy(desc(t.actuatorEvents.ts), desc(t.actuatorEvents.id)).limit(1).all()
      const inside = this.db.select(ACTUATOR_EVENT).from(t.actuatorEvents).where(and(of, gte(t.actuatorEvents.ts, fromTs), lt(t.actuatorEvents.ts, toTs))).orderBy(desc(t.actuatorEvents.ts), desc(t.actuatorEvents.id)).limit(limit).all().reverse()
      const after = this.db.select(ACTUATOR_EVENT).from(t.actuatorEvents).where(and(of, gte(t.actuatorEvents.ts, toTs))).orderBy(asc(t.actuatorEvents.ts), asc(t.actuatorEvents.id)).limit(1).all()
      const held = this.heldActuator.filter(e => e.actuator === actuator)
      // Held rows are newer than every stored one, so the stored three are already in place around them.
      return held.length ? windowed([...before, ...inside, ...after, ...held], fromTs, toTs, limit) : [...before, ...inside, ...after]
    },
  }

  externalSources = {
    list: (): ExternalSource[] => this.db.select().from(t.externalSources).orderBy(asc(t.externalSources.id)).all().map(r => this.rowToSource(r)),
    get: (id: number): ExternalSource | null => {
      const r = this.db.select().from(t.externalSources).where(eq(t.externalSources.id, id)).get()
      return r ? this.rowToSource(r) : null
    },
    add: (s: { name: string, tokenHash: string }, ts: string): ExternalSource =>
      this.rowToSource(this.db.insert(t.externalSources).values({ ...s, createdAt: ts }).returning().get()),
    update: (id: number, patch: Partial<Pick<ExternalSource, 'name' | 'revokedAt' | 'sensors' | 'model' | 'intervalS' | 'calibrated' | 'boostPort' | 'boostAddress'>>): ExternalSource | null => {
      const { sensors, calibrated, ...rest } = patch
      const held = this.heldPosts.get(id)
      const r = this.db.update(t.externalSources).set({ ...rest, ...(sensors && { sensors: JSON.stringify(sensors) }), ...(calibrated && { calibrated: JSON.stringify(calibrated) }), ...(held && { lastPostAt: held }) })
        .where(eq(t.externalSources.id, id)).returning().get()
      if (!r) return null
      this.heldPosts.delete(id)
      return this.rowToSource(r)
    },
    posted: (id: number, ts: string): void => {
      const r = this.db.select({ lastPostAt: t.externalSources.lastPostAt }).from(t.externalSources).where(eq(t.externalSources.id, id)).get()
      if (!r) return
      if (r.lastPostAt && Date.parse(ts) - Date.parse(r.lastPostAt) < LAST_POST_WRITE_MS) {
        this.heldPosts.set(id, ts)
        return
      }
      this.db.update(t.externalSources).set({ lastPostAt: ts }).where(eq(t.externalSources.id, id)).run()
      this.heldPosts.delete(id)
    },
  }

  private rowToSource(r: typeof t.externalSources.$inferSelect): ExternalSource {
    return { ...r, lastPostAt: this.heldPosts.get(r.id) ?? r.lastPostAt, sensors: JSON.parse(r.sensors) as SensorId[], calibrated: JSON.parse(r.calibrated) as ExternalSource['calibrated'] }
  }

  /** Writes the last posts still held, so a clean stop loses none. */
  private flushPosts(): void {
    for (const [id, lastPostAt] of this.heldPosts) this.db.update(t.externalSources).set({ lastPostAt }).where(eq(t.externalSources.id, id)).run()
    this.heldPosts.clear()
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
    add: (rows: AnalysisRow[]): void => {
      if (rows.length === 0) return
      this.sqlite.transaction(() => {
        for (const r of rows) {
          const values = { ...r, detail: r.detail ? JSON.stringify(r.detail) : null }
          this.db.insert(t.analysisResults).values(values).onConflictDoUpdate({
            target: [t.analysisResults.captureId, t.analysisResults.analyzer, t.analysisResults.version, t.analysisResults.slot, t.analysisResults.metric],
            set: { value: values.value, detail: values.detail, artifact: values.artifact, source: values.source, ts: values.ts, camera: values.camera },
          }).run()
        }
      })()
      for (const r of rows) {
        const v = this.latestVersions.get(r.analyzer)
        if (v !== undefined) this.latestVersions.set(r.analyzer, Math.max(v ?? r.version, r.version))
      }
    },
    latestVersion: (analyzer: string): number | null => {
      const known = this.latestVersions.get(analyzer)
      if (known !== undefined) return known
      const a = t.analysisResults
      const v = this.db.select({ v: sql<number | null>`max(${a.version})` }).from(a).where(eq(a.analyzer, analyzer)).get()?.v ?? null
      this.latestVersions.set(analyzer, v)
      return v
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
    removeDevice: (captureId: string): void => {
      this.db.delete(t.analysisResults).where(and(eq(t.analysisResults.captureId, captureId), eq(t.analysisResults.source, 'device'))).run()
      this.latestVersions.clear()
    },
    range: (fromTs: string, toTs: string): AnalysisRow[] =>
      this.db.select().from(t.analysisResults).where(and(gte(t.analysisResults.ts, fromTs), lte(t.analysisResults.ts, toTs)))
        .orderBy(asc(t.analysisResults.ts), asc(t.analysisResults.id)).all().map(rowToAnalysis),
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
    boxes: (): PodBoxRead[] => this.db.select().from(t.podBoxReads).orderBy(asc(t.podBoxReads.slot)).all(),
    setBoxes: (camera: 'upper' | 'lower', boxes: PodBoxRead[]): void => {
      this.db.transaction((tx) => {
        tx.delete(t.podBoxReads).where(eq(t.podBoxReads.camera, camera)).run()
        if (boxes.length) tx.insert(t.podBoxReads).values(boxes.map(b => ({ ...b, camera }))).onConflictDoUpdate({ target: t.podBoxReads.slot, set: { camera, x: sql`excluded.x`, y: sql`excluded.y`, w: sql`excluded.w`, h: sql`excluded.h`, reads: sql`excluded.reads`, ts: sql`excluded.ts` } }).run()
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
    try {
      this.flushPosts()
    }
    catch (e) {
      console.warn(`last posts of ${this.heldPosts.size} external sources not written: ${(e as Error).message}`)
    }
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

function rowToCustomPlant({ harvestMinMonths, harvestMaxMonths, tolerates, ...r }: typeof t.customPlants.$inferSelect): CustomPlant {
  return { ...r, harvestMonths: [harvestMinMonths, harvestMaxMonths], tolerates: tolerates ? JSON.parse(tolerates) as CustomPlant['tolerates'] : null }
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
