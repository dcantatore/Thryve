import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEventBus } from '../../lib/eventBus'
import { Recorder } from '../../telemetry/recorder'
import { downsample, MemoryStore } from '../memory'
import { defaultMigrationsFolder, MAX_HELD_QUALITY, MAX_HELD_TELEMETRY, SqliteStore } from '../sqlite'
import type { AnalysisRow, PodLabel, PodLabelValue, Store, TelemetryPoint } from '../types'
import { MAX_LIGHT_RECEIPTS, PodsInUse } from '../types'

const impls: [string, () => Store][] = [
  ['MemoryStore', () => new MemoryStore(30)],
  ['SqliteStore', () => new SqliteStore({ url: ':memory:' })],
]

for (const [name, make] of impls) {
  describe(`${name} conformance`, () => {
    let store: Store
    afterEach(() => store?.close())

    it('settings have defaults and patch', () => {
      store = make()
      expect(store.settings.get().thinningReminderDays).toBe(14)
      const s = store.settings.update({ timezone: 'America/Los_Angeles', waterFullCm: 6 })
      expect(s.timezone).toBe('America/Los_Angeles')
      expect(store.settings.get().waterFullCm).toBe(6)
      // Pod boxes are JSON: they come back as they went in, and null clears them.
      expect(store.settings.get().podRegions).toBeNull()
      const podRegions = { lower: { 16: { x: 0.1, y: 0.2, w: 0.3, h: 0.25 } } }
      expect(store.settings.update({ podRegions }).podRegions).toEqual(podRegions)
      expect(store.settings.get().podRegions).toEqual(podRegions)
      expect(store.settings.update({ podRegions: null }).podRegions).toBeNull()
    })

    it('schedules upsert, list, remove; runs are idempotent by key', () => {
      store = make()
      store.schedules.upsert({ id: 'l1', kind: 'light', name: 'Day', enabled: true, days: 127, spec: { setpoints: [{ minute: 360, level: 0 }, { minute: 420, level: 70 }] } })
      store.schedules.upsert({ id: 'l1', kind: 'light', name: 'Daylight', enabled: true, days: 127, spec: { setpoints: [] } })
      expect(store.schedules.list().map(s => s.name)).toEqual(['Daylight'])
      expect(store.schedules.recordRun({ scheduleId: 'l1', key: 'l1:2026-10-31:420', firedAt: 't', result: 'ok' })).toBe(true)
      expect(store.schedules.recordRun({ scheduleId: 'l1', key: 'l1:2026-10-31:420', firedAt: 't', result: 'ok' })).toBe(false)
      expect(store.schedules.recentRuns()).toHaveLength(1)
      store.schedules.setRunResult('l1:2026-10-31:420', 'refused: water low')
      store.schedules.setRunResult('never-recorded', 'fired')
      expect(store.schedules.recentRuns()).toEqual([{ scheduleId: 'l1', key: 'l1:2026-10-31:420', firedAt: 't', result: 'refused: water low' }])
      expect(store.schedules.remove('l1')).toBe(true)
      expect(store.schedules.list()).toHaveLength(0)
    })

    it('alerts raise once per kind, clear, acknowledge, dismiss', () => {
      store = make()
      const a = store.alerts.raise('water_low', 'low', '2026-01-01T00:00:00Z')
      const b = store.alerts.raise('water_low', 'still low', '2026-01-01T00:01:00Z')
      expect(b.id).toBe(a.id)
      expect(store.alerts.list({ activeOnly: true })).toHaveLength(1)
      expect(store.alerts.list({ activeOnly: true })[0]?.detail).toBe('still low')
      store.alerts.acknowledge(a.id, '2026-01-01T00:02:00Z')
      expect(store.alerts.clear('water_low', '2026-01-01T00:03:00Z')?.active).toBe(false)
      expect(store.alerts.clear('water_low', 'x')).toBeNull()
      const c = store.alerts.raise('reminder_thinning', 'thin', 't')
      store.alerts.dismiss(c.id, 't2')
      expect(store.alerts.list({ activeOnly: true })).toHaveLength(0)
      expect(store.alerts.list()).toHaveLength(2)
    })

    it('a live alert refresh shows at once, and its last value stays in the history', () => {
      store = make()
      const a = store.alerts.raise('water_low', '151.4 cm', 't1')
      const b = store.alerts.raise('water_low', '151.9 cm', 't2', { live: true })
      expect(b).toMatchObject({ id: a.id, detail: '151.9 cm', raisedAt: 't1' })
      expect(store.alerts.list({ activeOnly: true })[0]?.detail).toBe('151.9 cm')
      expect(store.alerts.clear('water_low', 't3')).toMatchObject({ active: false, detail: '151.9 cm' })
      expect(store.alerts.list()[0]?.detail).toBe('151.9 cm')

      const c = store.alerts.raise('over_temp', 'pcb 71.0 °C', 't4')
      store.alerts.raise('over_temp', 'pcb 72.0 °C', 't5', { live: true })
      expect(store.alerts.acknowledge(c.id, 't6')?.detail).toBe('pcb 72.0 °C')
      store.alerts.raise('over_temp', 'pcb 73.0 °C', 't7', { live: true })
      expect(store.alerts.dismiss(c.id, 't8')).toMatchObject({ active: false, detail: 'pcb 73.0 °C' })
      expect(store.alerts.acknowledge(999, 't9')).toBeNull()
      expect(store.alerts.dismiss(999, 't9')).toBeNull()
    })

    it('telemetry reads back before and after a flush, without doubling', () => {
      store = make()
      store.telemetry.add([{ ts: '2026-01-01T00:00:00.000Z', sensor: 'air_temp', value: 20 }, { ts: '2026-01-01T00:00:00.000Z', sensor: 'humidity', value: 50 }])
      const read = () => store.telemetry.range('air_temp', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')
      expect(read()).toEqual([{ ts: '2026-01-01T00:00:00.000Z', sensor: 'air_temp', value: 20 }])
      store.telemetry.flush()
      store.telemetry.flush()
      expect(read()).toHaveLength(1)
    })

    it('grow cycles: start ends the previous one; stages and issued reminders persist', () => {
      store = make()
      expect(store.grow.current()).toBeNull()
      const c1 = store.grow.start('2026-01-01T00:00:00Z', 'first')
      store.grow.setStage('seedling', 't')
      store.grow.markIssued('thinning')
      store.grow.markIssued('thinning')
      expect(store.grow.current()).toMatchObject({ id: c1.id, stage: 'seedling', issued: ['thinning'] })
      const c2 = store.grow.start('2026-03-01T00:00:00Z')
      expect(c2.id).not.toBe(c1.id)
      expect(store.grow.history()).toHaveLength(2)
      expect(store.grow.history().find(c => c.id === c1.id)?.stage).toBe('ended')
      store.grow.end('t')
      expect(store.grow.current()).toBeNull()
    })

    it('grow cycles carry the protocol state (ADR-0030): defaults, patches, a fresh one per cycle', () => {
      store = make()
      expect(store.grow.setProtocol({ shiftDays: 2 })).toBeNull()
      const c = store.grow.start('2026-01-01T00:00:00Z')
      expect(c).toMatchObject({ protocolId: null, shiftDays: 0, holdStageId: null, holdSince: null, thenKind: 'stay', thenScheduleId: null, thenDoneAt: null, stageStarts: {} })
      store.grow.setProtocol({ protocolId: 'greens-herbs', holdStageId: 'young', holdSince: '2026-01-15T00:00:00Z' })
      expect(store.grow.setProtocol({ shiftDays: -3, thenKind: 'schedule', thenScheduleId: 'summer' })).toMatchObject({ protocolId: 'greens-herbs', shiftDays: -3, holdStageId: 'young', thenKind: 'schedule', thenScheduleId: 'summer' })
      store.grow.setProtocol({ holdStageId: null, holdSince: null, thenDoneAt: '2026-01-23T00:00:00Z', stageStarts: { germination: '2026-01-01', seedlings: '2026-01-07' } })
      expect(store.grow.current()).toMatchObject({ id: c.id, shiftDays: -3, holdStageId: null, holdSince: null, thenScheduleId: 'summer', thenDoneAt: '2026-01-23T00:00:00Z', stageStarts: { germination: '2026-01-01', seedlings: '2026-01-07' } })
      // Patching other fields keeps the recorded stage days.
      expect(store.grow.setProtocol({ shiftDays: 0 })?.stageStarts).toEqual({ germination: '2026-01-01', seedlings: '2026-01-07' })
      expect(store.grow.start('2026-03-01T00:00:00Z')).toMatchObject({ protocolId: null, shiftDays: 0, thenKind: 'stay', thenDoneAt: null, stageStarts: {} })
      // The curves Your schedules turned off are kept as a list, and null clears it.
      expect(store.settings.get().libraryLightsOff).toBeNull()
      expect(store.settings.update({ libraryLightsOff: ['gardyn', 'evening'] }).libraryLightsOff).toEqual(['gardyn', 'evening'])
      expect(store.settings.update({ libraryLightsOff: null }).libraryLightsOff).toBeNull()
    })

    it('your schedules (ADR-0030): upsert keeps createdAt and lastUsedAt, list is oldest first', () => {
      store = make()
      const summer = { id: 'summer', name: 'Summer', cycles: [{ minute: 480, durationS: 300, days: 127 }, { minute: 720, durationS: 300, days: 127 }], lightPresetId: null }
      expect(store.scheduleLibrary.upsert(summer, 't1')).toEqual({ ...summer, createdAt: 't1', updatedAt: 't1', lastUsedAt: null })
      store.scheduleLibrary.upsert({ id: 'away', name: 'Away', cycles: [{ minute: 480, durationS: 480, days: 127 }], lightPresetId: 'day-14h' }, 't2')
      store.scheduleLibrary.markUsed('summer', 't3')
      store.scheduleLibrary.markUsed('nope', 't3')
      expect(store.scheduleLibrary.upsert({ ...summer, name: 'Summer 2' }, 't4')).toMatchObject({ name: 'Summer 2', createdAt: 't1', updatedAt: 't4', lastUsedAt: 't3' })
      expect(store.scheduleLibrary.list().map(x => [x.id, x.lightPresetId])).toEqual([['summer', null], ['away', 'day-14h']])
      expect(store.scheduleLibrary.get('away')?.cycles).toEqual([{ minute: 480, durationS: 480, days: 127 }])
      expect(store.scheduleLibrary.get('nope')).toBeNull()
      expect(store.scheduleLibrary.remove('away')).toBe(true)
      expect(store.scheduleLibrary.remove('away')).toBe(false)
      expect(store.scheduleLibrary.list().map(x => x.id)).toEqual(['summer'])
    })

    it('pods: a status change moves statusSince; other edits leave it', () => {
      store = make()
      store.pods.update(3, { status: 'growing' }, '2026-02-01T00:00:00Z')
      expect(store.pods.update(3, { notes: 'pinch tops' }, '2026-02-05T00:00:00Z').statusSince).toBe('2026-02-01T00:00:00Z')
      expect(store.pods.update(3, { status: 'growing' }, '2026-02-06T00:00:00Z').statusSince).toBe('2026-02-01T00:00:00Z')
      const cut = store.pods.update(3, { status: 'harvest', lastHarvestAt: '2026-02-07T00:00:00Z' }, '2026-02-07T00:00:00Z')
      expect(cut).toMatchObject({ statusSince: '2026-02-07T00:00:00Z', lastHarvestAt: '2026-02-07T00:00:00Z' })
    })

    it('plant profiles upsert by case-folded name, list in key order, and remove', () => {
      store = make()
      const p = { harvestMinDays: 21, harvestMaxDays: 35, targetCover: 0.35, notes: '', source: 'agent' as const }
      store.plants.upsert({ name: 'Kale', ...p }, 't1')
      store.plants.upsert({ name: 'Basil', ...p, harvestMinDays: 25 }, 't1')
      const again = store.plants.upsert({ name: ' kale ', ...p, harvestMaxDays: 50, source: 'user' }, 't2')
      expect(again).toMatchObject({ key: 'kale', name: ' kale ', harvestMaxDays: 50, source: 'user', updatedAt: 't2' })
      expect(store.plants.list().map(x => [x.key, x.harvestMaxDays])).toEqual([['basil', 35], ['kale', 50]])
      expect(store.plants.remove('KALE')).toBe(true)
      expect(store.plants.remove('kale')).toBe(false)
      expect(store.plants.list().map(x => x.key)).toEqual(['basil'])
    })

    it('custom plants upsert by id keeping createdAt, list oldest first, and remove', () => {
      store = make()
      const shiso = { id: 'purple-shiso', name: 'Purple Shiso', category: 'herb' as const, zone: 'medium' as const, harvestMonths: [2, 3] as [number, number], careLevel: null, size: 'normal' as const, succession: 'long-greens-herbs' as const, source: 'user' as const }
      expect(store.customPlants.upsert(shiso, 't1')).toEqual({ ...shiso, createdAt: 't1', updatedAt: 't1' })
      store.customPlants.upsert({ ...shiso, id: 'okra', name: 'Okra', category: 'fruiting', zone: 'high', size: 'large', succession: 'fast-fruiting', careLevel: 'expert' }, 't2')
      const again = store.customPlants.upsert({ ...shiso, name: 'Shiso', harvestMonths: [1, 2], source: 'agent' }, 't3')
      expect(again).toMatchObject({ id: 'purple-shiso', name: 'Shiso', harvestMonths: [1, 2], source: 'agent', createdAt: 't1', updatedAt: 't3' })
      expect(store.customPlants.list().map(x => [x.id, x.careLevel])).toEqual([['purple-shiso', null], ['okra', 'expert']])
      expect(store.customPlants.get('okra')).toMatchObject({ size: 'large', zone: 'high' })
      expect(store.customPlants.get('nope')).toBeNull()
      expect(store.customPlants.remove('okra')).toBe(true)
      expect(store.customPlants.remove('okra')).toBe(false)
      expect(store.customPlants.list().map(x => x.id)).toEqual(['purple-shiso'])
    })

    it('pods: 30 slots seeded empty and updatable', () => {
      store = make()
      expect(store.pods.list()).toHaveLength(30)
      const p = store.pods.update(7, { plant: 'Basil', status: 'seeded', plantedAt: '2026-01-01' }, 't')
      expect(p).toMatchObject({ slot: 7, plant: 'Basil', status: 'seeded' })
      expect(() => store.pods.update(31, {}, 't')).toThrow()
    })

    it('pods: a tower made smaller loses its empty pods past the count, and gains empty ones when it grows', () => {
      store = make()
      store.pods.update(7, { plant: 'Basil', status: 'growing' }, '2026-12-01T00:00:00Z')
      const studio = store.pods.resize(16, '2026-12-02T00:00:00Z')
      expect(studio.map(p => p.slot)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1))
      expect(store.pods.list()).toHaveLength(16)
      // A pod it keeps is untouched.
      expect(studio[6]).toMatchObject({ slot: 7, plant: 'Basil', status: 'growing', updatedAt: '2026-12-01T00:00:00Z' })
      expect(() => store.pods.update(17, {}, 't')).toThrow()

      const home = store.pods.resize(30, '2026-12-03T00:00:00Z')
      expect(home).toHaveLength(30)
      expect(home[16]).toMatchObject({ slot: 17, plant: null, status: 'empty', notes: '', statusSince: '2026-12-03T00:00:00Z' })
      expect(home[6]).toMatchObject({ plant: 'Basil', status: 'growing' })
      // The same size again changes nothing.
      expect(store.pods.resize(30, '2026-12-04T00:00:00Z')).toEqual(home)
    })

    it('pods: a tower is not made smaller while a pod it would lose holds something', () => {
      store = make()
      store.pods.update(18, { plant: 'Mint', status: 'growing' }, 't')
      store.pods.update(22, { status: 'seeded' }, 't')
      store.pods.update(29, { notes: 'cracked cup' }, 't')
      store.pods.update(3, { plant: 'Kale', status: 'growing' }, 't')
      const before = store.pods.list()
      let refused: unknown
      try {
        store.pods.resize(16, 't2')
      }
      catch (e) {
        refused = e
      }
      expect(refused).toBeInstanceOf(PodsInUse)
      expect((refused as PodsInUse).slots).toEqual([18, 22, 29])
      expect(store.pods.list()).toEqual(before)
      // Emptied, they go.
      for (const slot of [18, 22]) store.pods.update(slot, { plant: null, status: 'empty' }, 't3')
      store.pods.update(29, { notes: '' }, 't3')
      expect(store.pods.resize(16, 't4')).toHaveLength(16)
      expect(store.pods.list()[2]).toMatchObject({ slot: 3, plant: 'Kale' })
    })

    it('settings: the tower layout is unset until a model is picked, and round-trips', () => {
      store = make()
      expect(store.settings.get().unitLayout).toBeNull()
      store.settings.update({ unitLayout: { columns: 2, cameras: ['upper'] } })
      expect(store.settings.get().unitLayout).toEqual({ columns: 2, cameras: ['upper'] })
      store.settings.update({ unitLayout: null })
      expect(store.settings.get().unitLayout).toBeNull()
    })

    it('captures list newest first and prune keeps N', () => {
      store = make()
      for (let i = 0; i < 5; i++) store.captures.add({ id: `c${i}`, camera: 'upper', ts: `2026-01-0${i + 1}T00:00:00Z`, path: `/x/${i}.jpg`, bytes: 100 })
      store.captures.add({ id: 'low', camera: 'lower', ts: '2026-01-09T00:00:00Z', path: '/x/l.jpg', bytes: 1 })
      expect(store.captures.list('upper')[0]?.id).toBe('c4')
      const dropped = store.captures.prune('upper', 2)
      expect(dropped.map(d => d.id).sort()).toEqual(['c0', 'c1', 'c2'])
      expect(store.captures.list('upper')).toHaveLength(2)
      expect(store.captures.list('lower')).toHaveLength(1)
    })

    it('telemetry thins one sensor in a window to the first row of each bucket', () => {
      store = make()
      const at = (h: number, m: number, s = 0) => `2026-01-01T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.000Z`
      const pts: TelemetryPoint[] = []
      for (let m = 0; m < 60; m++) pts.push({ ts: at(1, m), sensor: 'air_temp', value: m })
      pts.push({ ts: at(1, 0, 30), sensor: 'humidity', value: 50 }, { ts: at(1, 1, 30), sensor: 'humidity', value: 51 })
      pts.push({ ts: at(2, 0), sensor: 'air_temp', value: 99 }, { ts: at(2, 1), sensor: 'air_temp', value: 100 })
      store.telemetry.add(pts)
      store.telemetry.flush()
      expect(store.telemetry.thin(['air_temp'], at(1, 0), at(2, 0), 15)).toBe(56)
      const air = store.telemetry.range('air_temp', at(0, 0), at(3, 0), 1000).map(p => p.value)
      expect(air).toEqual([0, 15, 30, 45, 99, 100])
      expect(store.telemetry.range('humidity', at(0, 0), at(3, 0), 1000)).toHaveLength(2)
      expect(store.telemetry.thin(['air_temp'], at(1, 0), at(2, 0), 15)).toBe(0)
      // Buckets are per sensor: two sensors in the same quarter hour each keep a row.
      store.telemetry.add([{ ts: at(1, 2), sensor: 'ph', value: 6 }])
      store.telemetry.flush()
      expect(store.telemetry.thin(['humidity', 'ph'], at(1, 0), at(2, 0), 15)).toBe(1)
      expect(store.telemetry.range('ph', at(0, 0), at(3, 0), 1000)).toHaveLength(1)
    })

    it('telemetry knows its first row, and that there may be none', () => {
      store = make()
      expect(store.telemetry.oldestTs()).toBeNull()
      store.telemetry.add([{ ts: '2026-01-02T00:00:00.000Z', sensor: 'air_temp', value: 1 }, { ts: '2026-01-03T00:00:00.000Z', sensor: 'air_temp', value: 2 }])
      store.telemetry.flush()
      expect(store.telemetry.oldestTs()).toBe('2026-01-02T00:00:00.000Z')
    })

    it('telemetry range filters by sensor/time and downsamples', () => {
      store = make()
      const pts = Array.from({ length: 1000 }, (_, i) => ({ ts: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), sensor: 'air_temp' as const, value: 20 + (i % 5) }))
      store.telemetry.add(pts)
      store.telemetry.add([{ ts: '2026-01-01T00:30:00.000Z', sensor: 'humidity', value: 50 }])
      const r = store.telemetry.range('air_temp', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 100)
      expect(r).toHaveLength(100)
      expect(r.every(p => p.sensor === 'air_temp')).toBe(true)
    })

    it('removing a capture\'s device scores keeps its remote ones and every other capture\'s', () => {
      store = make()
      const row = (o: Partial<AnalysisRow>): AnalysisRow => ({ captureId: 'a', ts: '2026-01-01T00:00:00Z', camera: 'upper', analyzer: 'green-threshold', version: 1, source: 'device', slot: 1, metric: 'green_fraction', value: 0.1, detail: null, artifact: null, ...o })
      store.analyses.add([row({}), row({ analyzer: 'exg-otsu' }), row({ analyzer: 'leaf-unet', source: 'remote' }), row({ captureId: 'b' })])
      store.analyses.removeDevice('a')
      expect(store.analyses.forCapture('a').map(r => r.analyzer)).toEqual(['leaf-unet'])
      expect(store.analyses.forCapture('b')).toHaveLength(1)
    })

    it('knows each analyser\'s newest version, through new rows and removed ones', () => {
      store = make()
      const row = (o: Partial<AnalysisRow>): AnalysisRow => ({ captureId: 'a', ts: '2026-01-01T00:00:00Z', camera: 'upper', analyzer: 'pod-state', version: 1, source: 'device', slot: 1, metric: 'pod_state', value: 1, detail: null, artifact: null, ...o })
      expect(store.analyses.latestVersion('pod-state')).toBeNull()
      store.analyses.add([row({})])
      expect(store.analyses.latestVersion('pod-state')).toBe(1)
      // Asked once, then kept up as rows arrive: an older version doesn't lower it.
      store.analyses.add([row({ captureId: 'b', version: 3 }), row({ captureId: 'c', version: 2 })])
      expect(store.analyses.latestVersion('pod-state')).toBe(3)
      expect(store.analyses.series({ analyzer: 'pod-state', slot: 1, metric: 'pod_state' }).map(p => p.captureId)).toEqual(['b'])
      store.analyses.removeDevice('b')
      expect(store.analyses.latestVersion('pod-state')).toBe(2)
      expect(store.analyses.latestVersion('green-threshold')).toBeNull()
    })

    it('analysis rows upsert, version per series and stats per analyser', () => {
      store = make()
      const row = (o: Partial<AnalysisRow>): AnalysisRow => ({ captureId: 'a', ts: '2026-01-01T00:00:00Z', camera: 'upper', analyzer: 'green-threshold', version: 1, source: 'device', slot: 1, metric: 'green_fraction', value: 0.1, detail: null, artifact: null, ...o })
      store.analyses.add([
        row({}),
        row({ captureId: 'b', ts: '2026-01-02T00:00:00Z', value: 0.2 }),
        row({ slot: 2, value: 0.5 }),
        row({ analyzer: 'exg-otsu', value: 0.15, detail: { threshold: 140 }, artifact: 'analysis/a/exg-otsu@1/mask.pbm' }),
        row({ analyzer: 'exg-otsu', version: 2, value: 0.17 }),
        row({ analyzer: 'leaf-unet', source: 'remote', value: 0.12 }),
      ])
      // Re-running the same analyser@version on a capture replaces, never duplicates.
      store.analyses.add([row({ value: 0.11 })])
      expect(store.analyses.series({ analyzer: 'green-threshold', slot: 1, metric: 'green_fraction' }).map(p => p.value)).toEqual([0.11, 0.2])
      expect(store.analyses.series({ analyzer: 'exg-otsu', slot: 1, metric: 'green_fraction' }).map(p => p.value)).toEqual([0.17])
      expect(store.analyses.series({ analyzer: 'exg-otsu', version: 1, slot: 1, metric: 'green_fraction' }).map(p => p.value)).toEqual([0.15])
      expect(store.analyses.series({ analyzer: 'nothing', slot: 1, metric: 'green_fraction' })).toEqual([])
      const a = store.analyses.forCapture('a')
      expect(a).toHaveLength(5)
      expect(a.find(r => r.analyzer === 'exg-otsu' && r.version === 1)).toMatchObject({ detail: { threshold: 140 }, artifact: 'analysis/a/exg-otsu@1/mask.pbm' })
      expect(store.analyses.range('2026-01-02T00:00:00Z', '2026-01-03T00:00:00Z').map(r => r.captureId)).toEqual(['b'])
      expect(store.analyses.stats().map(s => [s.analyzer, s.version, s.source, s.rows, s.captures])).toEqual([
        ['exg-otsu', 1, 'device', 1, 1],
        ['exg-otsu', 2, 'device', 1, 1],
        ['green-threshold', 1, 'device', 3, 2],
        ['leaf-unet', 1, 'remote', 1, 1],
      ])
      expect(store.analyses.stats().find(s => s.analyzer === 'green-threshold')).toMatchObject({ firstTs: '2026-01-01T00:00:00Z', lastTs: '2026-01-02T00:00:00Z' })
    })

    it('drops removed-box scores only for the device version just scored, and joins labels on frame and slot', () => {
      store = make()
      const base: AnalysisRow = { captureId: 'a', ts: '2026-01-01T00:00:00Z', camera: 'upper', analyzer: 'green-threshold', version: 2, source: 'device', slot: 1, metric: 'green_fraction', value: 0.1, detail: null, artifact: null }
      store.analyses.add([base, { ...base, version: 1 }, { ...base, slot: 2 }, { ...base, captureId: 'b' }, { ...base, analyzer: 'remote', source: 'remote' }, { ...base, metric: 'leaf_count' }])
      store.podLabels.set({ captureId: base.captureId, camera: base.camera, ts: base.ts, labelledAt: base.ts, slot: 1, label: 'growing', plant: null, plantedAt: null })
      expect(store.analyses.agreementReadings().map(r => [r.analyzer, r.version]).sort()).toEqual([['green-threshold', 1], ['green-threshold', 2], ['remote', 2]])
      store.analyses.add([], { captureId: 'a', runs: [{ analyzer: 'green-threshold', version: 2 }], slots: [1] })
      expect(store.analyses.agreementReadings().map(r => [r.analyzer, r.version]).sort()).toEqual([['green-threshold', 1], ['remote', 2]])
      expect(store.analyses.forCapture('a').map(r => [r.analyzer, r.version, r.slot])).toEqual([['green-threshold', 1, 1], ['green-threshold', 2, 2], ['remote', 2, 1]])
      expect(store.analyses.forCapture('b')).toHaveLength(1)
    })

    it('gets one recent row per requested slot from the latest analyser version', () => {
      store = make()
      const fromTs = '2026-11-20T00:00:00.000Z'
      const row = (patch: Partial<AnalysisRow>): AnalysisRow => ({
        captureId: 'a', ts: fromTs, camera: 'upper', analyzer: 'pod-state', version: 2, source: 'device',
        slot: 1, metric: 'pod_state', value: 0, detail: { state: 'empty' }, artifact: null, ...patch,
      })
      const q = { analyzer: 'pod-state', metric: 'pod_state', slots: [6, 1, 2, 1, 3, 4], fromTs }
      expect(store.analyses.latestBySlot(q)).toEqual([])
      store.analyses.add([
        row({ version: 1, slot: 2, ts: '2026-11-24T00:00:00.000Z' }),
        row({ slot: 1 }),
        row({ slot: 4, ts: '2026-11-19T23:59:59.999Z' }),
        row({ slot: 3, source: 'remote', detail: { state: 'growing', confidence: 0.9 } }),
        row({ slot: 6, metric: 'green_fraction' }),
        row({ analyzer: 'other', version: 10 }),
        // Equal timestamps still choose one deterministic row.
        row({ slot: 1, captureId: 'second', detail: { state: 'sprouted' } }),
      ])
      expect(store.analyses.latestBySlot(q)).toMatchObject([
        { slot: 1, captureId: 'second', version: 2, detail: { state: 'sprouted' } },
        { slot: 3, captureId: 'a', version: 2, source: 'remote', detail: { state: 'growing', confidence: 0.9 } },
      ])
      // Newer versions, even those without this metric yet, replace the previous version.
      store.analyses.add([row({ metric: 'green_fraction', version: 3 })])
      expect(store.analyses.latestBySlot(q)).toEqual([])
      expect(store.analyses.latestBySlot({ ...q, metric: 'green_fraction' })).toMatchObject([{ slot: 1, version: 3 }])
      expect(store.analyses.latestBySlot({ ...q, slots: [] })).toEqual([])
    })

    it('automations round-trip their AST, update in place and keep a pruned run log', () => {
      store = make()
      const rule = { name: 'pH high', enabled: true, dryRun: true, priority: 50, cooldownMin: 30, trigger: { kind: 'tick' as const, everyMin: 5 }, conditions: { kind: 'compare' as const, op: '>' as const, left: { kind: 'signal' as const, signal: 'sensor.ph' }, right: { kind: 'literal' as const, value: 6.5 } }, actions: [{ kind: 'notify' as const, message: 'high' }] }
      const a = store.automations.create(rule, '2026-10-01T00:00:00Z')
      const b = store.automations.create({ ...rule, name: 'other' }, '2026-10-01T00:00:00Z')
      expect(a).toMatchObject({ ...rule, id: a.id, createdAt: '2026-10-01T00:00:00Z' })
      expect(store.automations.update(a.id, { dryRun: false, cooldownMin: null }, '2026-10-02T00:00:00Z')).toMatchObject({ dryRun: false, cooldownMin: null, name: 'pH high', updatedAt: '2026-10-02T00:00:00Z' })
      expect(store.automations.update(999, { name: 'x' }, 't')).toBeNull()
      expect(store.automations.get(999)).toBeNull()
      store.automations.addRun({ automationId: a.id, firedAt: '2026-10-01T00:00:00Z', outcome: 'skipped', detail: { reason: 'condition-false' } })
      store.automations.addRun({ automationId: a.id, firedAt: '2026-10-03T00:00:00Z', outcome: 'fired', detail: { actions: [] } })
      store.automations.addRun({ automationId: b.id, firedAt: '2026-10-03T00:00:00Z', outcome: 'dry_run', detail: {} })
      expect(store.automations.runs({ automationId: a.id }).map(r => r.outcome)).toEqual(['fired', 'skipped'])
      expect(store.automations.runs({ limit: 1 })[0]).toMatchObject({ automationId: b.id })
      expect(store.automations.runs({ automationId: a.id })[1]?.detail).toEqual({ reason: 'condition-false' })
      expect(store.automations.pruneRuns('2026-10-02T00:00:00Z')).toBe(1)
      expect(store.automations.remove(a.id)).toBe(true)
      expect(store.automations.remove(a.id)).toBe(false)
      expect(store.automations.runs()).toHaveLength(1)
      expect(store.automations.list().map(r => r.name)).toEqual(['other'])
      expect(store.settings.get().autopilotEnabled).toBe(true)
      expect(store.settings.get().homekitEnabled).toBe(false)
      expect(store.settings.update({ homekitEnabled: true }).homekitEnabled).toBe(true)
      expect(store.settings.get().notificationsEnabled).toBe(true)
    })

    it('notification channels and rules round-trip, mask stays in the store, and runs prune', () => {
      store = make()
      const ch = store.notifications.channels.create({ name: 'Phone', kind: 'pushover', enabled: true, config: { sound: 'siren' }, secrets: { userKey: 'secret-user', appToken: 'secret-app' } }, '2026-11-16T00:00:00Z')
      expect(ch.secrets).toEqual({ userKey: 'secret-user', appToken: 'secret-app' })
      expect(store.notifications.channels.get(ch.id)?.config).toEqual({ sound: 'siren' })
      expect(store.notifications.channels.update(ch.id, { name: 'Kitchen phone' }, '2026-11-16T01:00:00Z')).toMatchObject({ name: 'Kitchen phone', secrets: { userKey: 'secret-user', appToken: 'secret-app' } })
      const rule = { name: 'Tank low', enabled: false, trigger: { kind: 'threshold' as const, signal: 'sensor.water_level_pct', op: '<' as const, value: 25 }, conditions: { kind: 'and' as const, conditions: [] }, channelIds: [ch.id], titleTemplate: 'Low', messageTemplate: 'Tank', priority: 'high' as const, cooldownMin: 60, quietHours: null, ignoreQuietHours: false, repeatWhileTrue: false }
      const r = store.notifications.rules.create(rule, '2026-11-16T00:00:00Z')
      expect(r).toMatchObject({ ...rule, id: r.id })
      expect(store.notifications.rules.update(r.id, { enabled: true }, '2026-11-16T02:00:00Z')).toMatchObject({ enabled: true, name: 'Tank low' })
      expect(store.notifications.rules.update(999, { name: 'x' }, 't')).toBeNull()
      store.notifications.runs.add({ ruleId: r.id, firedAt: '2026-11-16T00:00:00Z', outcome: 'skipped', detail: { reason: 'cooldown' } })
      store.notifications.runs.add({ ruleId: r.id, firedAt: '2026-11-16T03:00:00Z', outcome: 'sent', detail: {} })
      expect(store.notifications.runs.list({ ruleId: r.id }).map(x => x.outcome)).toEqual(['sent', 'skipped'])
      expect(store.notifications.runs.prune('2026-11-16T01:00:00Z')).toBe(1)
      expect(store.notifications.rules.remove(r.id)).toBe(true)
      expect(store.notifications.runs.list()).toHaveLength(0)
      expect(store.notifications.channels.remove(ch.id)).toBe(true)
      expect(store.settings.update({ notifyQuietStart: '22:00', notifyQuietEnd: '07:00' })).toMatchObject({ notifyQuietStart: '22:00', notifyQuietEnd: '07:00' })
    })

    it('iPhone devices, Live Activity tokens and the feed', () => {
      store = make()
      const ios = store.notifications.ios
      const d = ios.devices.upsert({ deviceId: 'phone-1', name: 'iPhone', token: null, environment: 'sandbox', bundleId: 'com.thryvehydroponics.app' }, '2026-11-16T00:00:00Z')
      expect(d.createdAt).toBe('2026-11-16T00:00:00Z')
      const again = ios.devices.upsert({ deviceId: 'phone-1', name: 'My iPhone', token: 'ab', environment: 'production', bundleId: 'com.thryvehydroponics.app' }, '2026-11-16T01:00:00Z')
      expect(again).toMatchObject({ name: 'My iPhone', token: 'ab', environment: 'production', createdAt: '2026-11-16T00:00:00Z', updatedAt: '2026-11-16T01:00:00Z' })
      ios.devices.setToken('phone-1', null, '2026-11-16T02:00:00Z')
      expect(ios.devices.get('phone-1')?.token).toBeNull()
      expect(ios.devices.list()).toHaveLength(1)

      ios.activityTokens.upsert({ deviceId: 'phone-1', kind: 'start', activityId: null, token: 's1', environment: 'production' }, 't1')
      ios.activityTokens.upsert({ deviceId: 'phone-1', kind: 'start', activityId: null, token: 's2', environment: 'production' }, 't2')
      ios.activityTokens.upsert({ deviceId: 'phone-1', kind: 'update', activityId: 'a1', token: 'u1', environment: 'production' }, 't3')
      ios.activityTokens.upsert({ deviceId: 'phone-1', kind: 'update', activityId: 'a1', token: 'u2', environment: 'production' }, 't4')
      expect(ios.activityTokens.list().map(t => t.token).sort()).toEqual(['s2', 'u2'])
      ios.activityTokens.removeKind('update')
      expect(ios.activityTokens.list().map(t => t.token)).toEqual(['s2'])
      ios.activityTokens.removeToken('s2')
      ios.activityTokens.upsert({ deviceId: 'phone-1', kind: 'start', activityId: null, token: 's3', environment: 'production' }, 't5')
      ios.activityTokens.removeDevice('phone-1')
      expect(ios.activityTokens.list()).toEqual([])
      expect(ios.devices.remove('phone-1')).toBe(true)

      expect(ios.feed.latestId()).toBeNull()
      for (let i = 1; i <= 5; i++) ios.feed.add({ title: `t${i}`, body: 'b', level: 'info', alertId: i === 2 ? 7 : null, createdAt: '2026-11-16T00:00:00Z' })
      expect(ios.feed.latestId()).toBe(5)
      expect(ios.feed.after(2, 2).map(f => f.title)).toEqual(['t3', 't4'])
      expect(ios.feed.after(0, 10)[1]).toMatchObject({ id: 2, alertId: 7, level: 'info' })
      ios.feed.prune(3)
      expect(ios.feed.after(0, 10).map(f => f.id)).toEqual([3, 4, 5])
    })

    it('plans save, update, apply, issue and remove', () => {
      store = make()
      const layout = { model: 'home' as const, assignments: [], unplaced: [], free: [1], zones: [], suggestions: [] }
      const p = store.plans.save({ id: 'p1', name: 'Autumn', model: 'home', mode: 'staggered', request: [{ plantId: 'basil', count: 2 }], layout, sowing: [] })
      expect(p.appliedAt).toBeNull()
      store.plans.save({ ...p, name: 'Autumn greens' })
      expect(store.plans.get('p1')?.name).toBe('Autumn greens')
      expect(store.plans.get('p1')?.createdAt).toBe(p.createdAt)
      expect(store.plans.markApplied('p1', '2026-11-02T00:00:00Z')?.appliedAt).toBe('2026-11-02T00:00:00Z')
      store.plans.markIssued('p1', 'basil:2')
      store.plans.markIssued('p1', 'basil:2')
      expect(store.plans.get('p1')?.issued).toEqual(['basil:2'])
      expect(store.plans.list()).toHaveLength(1)
      expect(store.plans.remove('p1')).toBe(true)
      expect(store.plans.get('p1')).toBeNull()
    })

    it('counters accumulate', () => {
      store = make()
      store.counters.add('light_hours', 1.5, 't')
      expect(store.counters.add('light_hours', 2, 't')).toBe(3.5)
      expect(store.counters.get('nothing')).toBe(0)
    })

    it('backups log newest first and finds the last success per destination', () => {
      store = make()
      expect(store.backups.lastSuccess()).toBeNull()
      store.backups.add({ ts: '2026-10-01T03:00:00Z', destination: 'bucket', name: 'a', bytes: 10, ok: true, detail: '' })
      store.backups.add({ ts: '2026-10-02T03:00:00Z', destination: 'bucket', name: 'b', bytes: 0, ok: false, detail: 'timeout' })
      const d = store.backups.add({ ts: '2026-10-01T12:00:00Z', destination: 'download', name: 'c', bytes: 20, ok: true, detail: '' })
      expect(d.id).toBeGreaterThan(0)
      expect(store.backups.list().map(r => r.name)).toEqual(['b', 'c', 'a'])
      expect(store.backups.list(1)[0]).toMatchObject({ name: 'b', ok: false, detail: 'timeout', destination: 'bucket' })
      expect(store.backups.lastSuccess()?.name).toBe('c')
      expect(store.backups.lastSuccess('bucket')?.name).toBe('a')
    })

    it('flash samples keep order, upsert on ts and prune by age', () => {
      store = make()
      expect(store.flash.last()).toBeNull()
      store.flash.add({ ts: '2026-10-02T00:00:00Z', sectors: 200, bytes: 51200 })
      store.flash.add({ ts: '2026-10-01T00:00:00Z', sectors: 100, bytes: 0 })
      store.flash.add({ ts: '2026-10-02T00:00:00Z', sectors: 300, bytes: 102400 })
      expect(store.flash.last()).toEqual({ ts: '2026-10-02T00:00:00Z', sectors: 300, bytes: 102400 })
      expect(store.flash.since('2026-10-01T00:00:00Z').map(s => s.sectors)).toEqual([100, 300])
      expect(store.flash.prune('2026-10-02T00:00:00Z')).toBe(1)
      expect(store.flash.since('2000-01-01T00:00:00Z')).toHaveLength(1)
    })

    it('tank actions add, list newest first by when they were done, filter by kind, and remove (ADR-0029)', () => {
      store = make()
      const fed = store.tankActions.add({ ts: '2026-11-08T09:00:00.000Z', kind: 'feed', amount: 1, unit: 'tsp', product: 'MaxiGro', note: '', source: 'user' }, '2026-11-08T09:05:00.000Z')
      expect(fed).toEqual({ id: fed.id, ts: '2026-11-08T09:00:00.000Z', kind: 'feed', amount: 1, unit: 'tsp', product: 'MaxiGro', note: '', source: 'user', createdAt: '2026-11-08T09:05:00.000Z' })
      store.tankActions.add({ ts: '2026-11-09T08:00:00.000Z', kind: 'ph_down', amount: 2, unit: 'mL', product: null, note: 'after the feed', source: 'agent' }, '2026-11-09T08:00:00.000Z')
      // Logged later, done earlier: it sorts by when it was done.
      store.tankActions.add({ ts: '2026-11-07T18:00:00.000Z', kind: 'top_off', amount: null, unit: null, product: null, note: '', source: 'user' }, '2026-11-09T10:00:00.000Z')
      expect(store.tankActions.list().map(a => a.kind)).toEqual(['ph_down', 'feed', 'top_off'])
      expect(store.tankActions.list({ kind: 'feed' }).map(a => a.product)).toEqual(['MaxiGro'])
      expect(store.tankActions.list({ limit: 1 }).map(a => a.source)).toEqual(['agent'])
      expect(store.tankActions.remove(fed.id)).toBe(true)
      expect(store.tankActions.remove(fed.id)).toBe(false)
      expect(store.tankActions.list()).toHaveLength(2)
    })

    it('scans analysis data across pages in timestamp and insertion order without including later inserts', () => {
      store = make()
      const base = { ts: '2026-11-01T00:00:00.000Z', camera: 'upper' as const, analyzer: 'green-threshold', version: 1, source: 'device' as const, slot: 1, metric: 'green_fraction', value: 0.35, artifact: null, detail: null }
      store.analyses.add(Array.from({ length: 300 }, (_, i) => ({ ...base, captureId: `a-${i}` })))
      const scan = store.analyses.scan(base.ts, base.ts)[Symbol.iterator]()
      const first = Array.from({ length: 143 }, () => scan.next().value)
      store.analyses.add([{ ...base, captureId: 'late' }])
      for (let p = scan.next(); !p.done; p = scan.next()) first.push(p.value)
      expect(first.map(r => r.captureId)).toEqual(Array.from({ length: 300 }, (_, i) => `a-${i}`))
      expect([...store.analyses.scan(base.ts, base.ts)]).toHaveLength(301)
    })

    it('aggregates dataset metadata inside inclusive bounds, including retained rows of pruned captures', () => {
      store = make()
      const before = '2026-11-01T00:00:00.000Z'
      const from = '2026-11-02T00:00:00.000Z'
      const to = '2026-11-03T00:00:00.000Z'
      store.captures.add({ id: 'before', camera: 'upper', ts: before, path: 'before.jpg', bytes: 500 })
      store.captures.add({ id: 'first', camera: 'lower', ts: from, path: 'first.jpg', bytes: 250 })
      store.captures.add({ id: 'last', camera: 'upper', ts: to, path: 'last.jpg', bytes: 470 })
      const row = { captureId: 'pruned', camera: 'upper' as const, ts: to, analyzer: 'green-threshold', version: 1, source: 'device' as const, slot: 1, metric: 'green_fraction', value: 0.35, artifact: null, detail: null }
      store.analyses.add([row, { ...row, version: 2, source: 'remote' }, { ...row, captureId: 'before', ts: before }])
      const label = { captureId: 'pruned', camera: 'upper' as const, ts: to, slot: 1, label: 'growing' as const, labelledAt: to, plant: null, plantedAt: null }
      store.podLabels.set(label)
      store.podLabels.set({ ...label, label: 'ready' })
      expect(store.captures.totals(from, to)).toEqual({ count: 2, bytes: 720 })
      expect(store.captures.totals(to, to)).toEqual({ count: 1, bytes: 470 })
      expect(store.analyses.count(from, to)).toBe(2)
      expect(store.podLabels.count(from, to)).toBe(1)
      expect(store.captures.totals(to, from)).toEqual({ count: 0, bytes: 0 })
      expect(store.analyses.count(from, from)).toBe(0)
      expect(store.podLabels.count(from, from)).toBe(0)
    })

    it('pod labels upsert per capture and pod, clear, range by capture time and count', () => {
      store = make()
      const at = (captureId: string, ts: string, slot: number, label: PodLabelValue) =>
        store.podLabels.set({ captureId, ts, camera: slot > 15 ? 'lower' : 'upper', slot, label, labelledAt: '2026-11-09T00:00:00.000Z', plant: null, plantedAt: null })
      expect(store.podLabels.counts()).toEqual({ empty: 0, seeded: 0, sprouted: 0, growing: 0, ready: 0, unhealthy: 0 })
      expect(store.podLabels.captures()).toEqual([])
      at('upper-b', '2026-11-02T00:00:00.000Z', 4, 'sprouted')
      at('upper-b', '2026-11-02T00:00:00.000Z', 2, 'empty')
      at('lower-a', '2026-11-01T00:00:00.000Z', 16, 'ready')
      expect(at('upper-b', '2026-11-02T00:00:00.000Z', 4, 'unhealthy').label).toBe('unhealthy')
      expect(store.podLabels.forCapture('upper-b').map(l => [l.slot, l.label])).toEqual([[2, 'empty'], [4, 'unhealthy']])
      expect(store.podLabels.range('2026-11-01T00:00:00.000Z', '2026-11-03T00:00:00.000Z').map(l => `${l.captureId}:${l.slot}`)).toEqual(['lower-a:16', 'upper-b:2', 'upper-b:4'])
      expect(store.podLabels.range('2026-11-02T00:00:00.000Z', '2026-11-03T00:00:00.000Z')).toHaveLength(2)
      expect(store.podLabels.counts()).toEqual({ empty: 1, seeded: 0, sprouted: 0, growing: 0, ready: 1, unhealthy: 1 })
      expect(store.podLabels.captures()).toEqual([
        { captureId: 'upper-b', ts: '2026-11-02T00:00:00.000Z', camera: 'upper', pods: 2 },
        { captureId: 'lower-a', ts: '2026-11-01T00:00:00.000Z', camera: 'lower', pods: 1 },
      ])
      expect(store.podLabels.captures(1)).toHaveLength(1)
      expect(store.podLabels.remove('upper-b', 2)).toBe(true)
      expect(store.podLabels.remove('upper-b', 2)).toBe(false)
      expect(store.podLabels.forCapture('upper-b')).toEqual([{ captureId: 'upper-b', ts: '2026-11-02T00:00:00.000Z', camera: 'upper', slot: 4, label: 'unhealthy', labelledAt: '2026-11-09T00:00:00.000Z', plant: null, plantedAt: null, source: 'picked', suggested: null, suggestedBy: null, suggestedConfidence: null }])
    })

    it('pod labels list one pod\'s newest within a window, oldest first', () => {
      store = make()
      const at = (captureId: string, ts: string, slot: number, label: PodLabelValue) =>
        store.podLabels.set({ captureId, ts, camera: 'upper', slot, label, labelledAt: '2026-11-09T00:00:00.000Z', plant: null, plantedAt: null })
      expect(store.podLabels.forSlot(3, { limit: 10 })).toEqual([])
      at('upper-c', '2026-11-03T00:00:00.000Z', 3, 'sprouted')
      at('upper-a', '2026-11-01T00:00:00.000Z', 3, 'seeded')
      at('upper-b', '2026-11-02T00:00:00.000Z', 3, 'seeded')
      at('upper-b2', '2026-11-02T00:00:00.000Z', 3, 'seeded')
      at('upper-b', '2026-11-02T00:00:00.000Z', 4, 'growing')
      const ids = (q: { from?: string, to?: string, limit: number }) => store.podLabels.forSlot(3, q).map(l => l.captureId)
      expect(ids({ limit: 10 })).toEqual(['upper-a', 'upper-b', 'upper-b2', 'upper-c'])
      expect(ids({ from: '2026-11-02T00:00:00.000Z', limit: 10 })).toEqual(['upper-b', 'upper-b2', 'upper-c'])
      expect(ids({ to: '2026-11-02T00:00:00.000Z', limit: 10 })).toEqual(['upper-a', 'upper-b', 'upper-b2'])
      expect(ids({ from: '2026-11-02T00:00:00.000Z', to: '2026-11-02T00:00:00.000Z', limit: 10 })).toEqual(['upper-b', 'upper-b2'])
      // The newest of them, still oldest first.
      expect(ids({ limit: 2 })).toEqual(['upper-b2', 'upper-c'])
      expect(store.podLabels.forSlot(4, { limit: 10 }).map(l => [l.captureId, l.label, l.source])).toEqual([['upper-b', 'growing', 'picked']])
    })

    it('pod labels keep how they were saved, count by source and find each pod\'s last label (#261)', () => {
      store = make()
      const base = { camera: 'upper' as const, labelledAt: '2026-11-09T00:00:00.000Z', plant: null, plantedAt: null }
      const set = (captureId: string, ts: string, slot: number, label: PodLabelValue, s: Partial<PodLabel> = {}) =>
        store.podLabels.set({ ...base, captureId, ts, slot, label, ...s })
      expect(store.podLabels.bySource()).toEqual([])
      expect(store.podLabels.lastBefore('2026-11-05T00:00:00.000Z')).toEqual([])
      // Saved without a suggestion, a label is picked.
      expect(set('upper-a', '2026-11-01T00:00:00.000Z', 3, 'seeded')).toMatchObject({ source: 'picked', suggested: null, suggestedBy: null, suggestedConfidence: null })
      const model = { source: 'corrected' as const, suggested: 'empty' as const, suggestedBy: 'pod-state@1', suggestedConfidence: 0.91 }
      expect(set('upper-b', '2026-11-02T00:00:00.000Z', 3, 'sprouted', model)).toMatchObject(model)
      set('upper-b', '2026-11-02T00:00:00.000Z', 4, 'growing', { source: 'accepted', suggested: 'growing', suggestedBy: 'carry' })
      set('upper-c', '2026-11-03T00:00:00.000Z', 4, 'growing', { source: 'accepted', suggested: 'growing', suggestedBy: 'carry' })
      set('upper-c', '2026-11-03T00:00:00.000Z', 5, 'ready', { source: 'accepted', suggested: 'ready', suggestedBy: 'pod-state@1', suggestedConfidence: 0.88 })
      expect(store.podLabels.forCapture('upper-c').map(l => [l.slot, l.source, l.suggestedBy, l.suggestedConfidence])).toEqual([[4, 'accepted', 'carry', null], [5, 'accepted', 'pod-state@1', 0.88]])
      expect(store.podLabels.bySource()).toEqual([
        { source: 'accepted', suggestedBy: 'carry', n: 2 },
        { source: 'accepted', suggestedBy: 'pod-state@1', n: 1 },
        { source: 'corrected', suggestedBy: 'pod-state@1', n: 1 },
        { source: 'picked', suggestedBy: null, n: 1 },
      ])
      // Relabelling replaces how it was saved.
      expect(set('upper-b', '2026-11-02T00:00:00.000Z', 3, 'growing')).toMatchObject({ label: 'growing', source: 'picked', suggested: null, suggestedBy: null, suggestedConfidence: null })
      // Only photos before the time count; each pod's newest wins, the first capture by id on a tie.
      expect(store.podLabels.lastBefore('2026-11-03T00:00:00.000Z').map(l => [l.slot, l.captureId, l.label])).toEqual([[3, 'upper-b', 'growing'], [4, 'upper-b', 'growing']])
      set('upper-a2', '2026-11-02T00:00:00.000Z', 4, 'sprouted')
      set('upper-b2', '2026-11-02T00:00:00.000Z', 4, 'ready')
      expect(store.podLabels.lastBefore('2026-11-03T00:00:00.000Z').map(l => [l.slot, l.captureId])).toEqual([[3, 'upper-b'], [4, 'upper-a2']])
      expect(store.podLabels.lastBefore('2026-12-01T00:00:00.000Z').map(l => [l.slot, l.captureId])).toEqual([[3, 'upper-b'], [4, 'upper-c'], [5, 'upper-c']])
      expect(store.podLabels.lastBefore('2026-11-01T00:00:00.000Z')).toEqual([])
    })

    it('pod labels keep the plant from the first labelling, unless it had none', () => {
      store = make()
      const set = (label: PodLabelValue, plant: string | null, plantedAt: string | null) =>
        store.podLabels.set({ captureId: 'upper-a', ts: '2026-11-02T00:00:00.000Z', camera: 'upper', slot: 3, label, labelledAt: '2026-11-09T00:00:00.000Z', plant, plantedAt })
      expect(set('seeded', null, null)).toMatchObject({ label: 'seeded', plant: null, plantedAt: null })
      // A label set before the pod had a plant takes the plant on its next labelling.
      expect(set('sprouted', 'Basil', '2026-10-30')).toMatchObject({ label: 'sprouted', plant: 'Basil', plantedAt: '2026-10-30' })
      // Relabelling after a replant keeps the plant that was in the photo.
      expect(set('growing', 'Kale', '2026-11-08')).toMatchObject({ label: 'growing', plant: 'Basil', plantedAt: '2026-10-30' })
      expect(store.podLabels.forCapture('upper-a')).toMatchObject([{ label: 'growing', plant: 'Basil', plantedAt: '2026-10-30' }])
      expect(store.podLabels.counts()).toMatchObject({ seeded: 0, growing: 1 })
      // Clearing it forgets the snapshot, so a new label takes the pod as it is now.
      expect(store.podLabels.remove('upper-a', 3)).toBe(true)
      expect(set('seeded', 'Kale', '2026-11-08')).toMatchObject({ plant: 'Kale', plantedAt: '2026-11-08' })
      expect(store.podLabels.counts()).toMatchObject({ seeded: 1, growing: 0 })
    })

    it('suggestion dismissals upsert per photo and pod, keep the first time, and never count as labels (#261)', () => {
      store = make()
      const d = (captureId: string, ts: string, slot: number, dismissedAt = '2026-11-09T00:00:00.000Z') => store.dismissals.dismiss({ captureId, ts, slot, dismissedAt })
      expect(store.dismissals.forCapture('lower-b')).toEqual([])
      expect(d('lower-b', '2026-11-02T00:00:00.000Z', 28)).toEqual({ captureId: 'lower-b', ts: '2026-11-02T00:00:00.000Z', slot: 28, dismissedAt: '2026-11-09T00:00:00.000Z' })
      expect(d('lower-b', '2026-11-02T00:00:00.000Z', 28, '2026-11-10T00:00:00.000Z')).toMatchObject({ dismissedAt: '2026-11-09T00:00:00.000Z' })
      d('lower-b', '2026-11-02T00:00:00.000Z', 22)
      d('lower-a', '2026-11-01T00:00:00.000Z', 25)
      expect(store.dismissals.forCapture('lower-b').map(r => r.slot)).toEqual([22, 28])
      expect(store.dismissals.range('2026-11-01T00:00:00.000Z', '2026-11-03T00:00:00.000Z').map(r => `${r.captureId}:${r.slot}`)).toEqual(['lower-a:25', 'lower-b:22', 'lower-b:28'])
      expect(store.dismissals.range('2026-11-02T00:00:00.000Z', '2026-11-03T00:00:00.000Z')).toHaveLength(2)
      expect(store.podLabels.forCapture('lower-b')).toEqual([])
      expect(store.podLabels.counts()).toEqual({ empty: 0, seeded: 0, sprouted: 0, growing: 0, ready: 0, unhealthy: 0 })
      expect(store.podLabels.captures()).toEqual([])
      expect(store.dismissals.restore('lower-b', 28)).toBe(true)
      expect(store.dismissals.restore('lower-b', 28)).toBe(false)
      expect(store.dismissals.forCapture('lower-b')).toEqual([{ captureId: 'lower-b', ts: '2026-11-02T00:00:00.000Z', slot: 22, dismissedAt: '2026-11-09T00:00:00.000Z' }])
    })

    it('pod codes keep only confirmed pairs, and each camera\'s latest reads (#224)', () => {
      store = make()
      expect(store.podCodes.pairs()).toEqual([])
      expect(store.podCodes.pair('oo||')).toBeNull()
      expect(store.podCodes.confirm('oo||', 'Basil', 't1')).toEqual({ code: 'oo||', plant: 'Basil', confirmedAt: 't1' })
      store.podCodes.confirm('o|hh', 'Thyme', 't1')
      // A correction replaces the plant.
      expect(store.podCodes.confirm('oo||', 'Green Bok Choy', 't2')).toEqual({ code: 'oo||', plant: 'Green Bok Choy', confirmedAt: 't2' })
      expect(store.podCodes.pairs().map(p => [p.code, p.plant])).toEqual([['oo||', 'Green Bok Choy'], ['o|hh', 'Thyme']])
      expect(store.podCodes.forget('o|hh')).toBe(true)
      expect(store.podCodes.forget('o|hh')).toBe(false)
      expect(store.podCodes.pair('oo||')?.plant).toBe('Green Bok Choy')

      expect(store.podCodes.reads()).toEqual([])
      store.podCodes.setReads('upper', [
        { slot: 6, camera: 'upper', code: 'oo||', confidence: 1, ts: 'a' },
        { slot: 2, camera: 'upper', code: null, confidence: 0.2, ts: 'a' },
      ])
      store.podCodes.setReads('lower', [{ slot: 16, camera: 'lower', code: 'oooo', confidence: 0.9, ts: 'b' }])
      expect(store.podCodes.reads().map(r => [r.slot, r.code])).toEqual([[2, null], [6, 'oo||'], [16, 'oooo']])
      // A new still replaces only its own camera's reads.
      store.podCodes.setReads('upper', [{ slot: 1, camera: 'upper', code: 'ooh|', confidence: 0.84, ts: 'c' }])
      expect(store.podCodes.reads()).toEqual([
        { slot: 1, camera: 'upper', code: 'ooh|', confidence: 0.84, ts: 'c' },
        { slot: 16, camera: 'lower', code: 'oooo', confidence: 0.9, ts: 'b' },
      ])
      store.podCodes.setReads('lower', [])
      expect(store.podCodes.reads().map(r => r.slot)).toEqual([1])
    })

    it('pod labels list in code-unit order, as SQLite compares text', () => {
      store = make()
      const at = (captureId: string, slot: number) =>
        store.podLabels.set({ captureId, ts: '2026-11-02T00:00:00.000Z', camera: 'upper', slot, label: 'seeded', labelledAt: '2026-11-09T00:00:00.000Z', plant: null, plantedAt: null })
      // 'a' sorts after 'B' by code unit, before it by locale.
      at('upper-B', 1)
      at('upper-a', 1)
      at('upper-a', 2)
      const keys = (ls: PodLabel[]) => ls.map(l => `${l.captureId}:${l.slot}`)
      expect(keys(store.podLabels.list({ limit: 10 }))).toEqual(['upper-a:1', 'upper-a:2', 'upper-B:1'])
      expect(keys(store.podLabels.list({ limit: 10, before: { ts: '2026-11-02T00:00:00.000Z', captureId: 'upper-a', slot: 2 } }))).toEqual(['upper-B:1'])
    })

    it('pod labels list newest photo first, by pod, filtered and paged', () => {
      store = make()
      const at = (captureId: string, ts: string, slot: number, label: PodLabelValue) =>
        store.podLabels.set({ captureId, ts, camera: slot > 15 ? 'lower' : 'upper', slot, label, labelledAt: '2026-11-09T00:00:00.000Z', plant: null, plantedAt: null })
      at('upper-a', '2026-11-01T00:00:00.000Z', 1, 'seeded')
      at('upper-b', '2026-11-02T00:00:00.000Z', 5, 'growing')
      at('upper-b', '2026-11-02T00:00:00.000Z', 2, 'seeded')
      at('lower-b', '2026-11-02T00:00:00.000Z', 16, 'seeded')
      at('lower-c', '2026-11-03T00:00:00.000Z', 20, 'ready')
      const keys = (ls: PodLabel[]) => ls.map(l => `${l.captureId}:${l.slot}`)
      expect(keys(store.podLabels.list({ limit: 10 }))).toEqual(['lower-c:20', 'upper-b:2', 'upper-b:5', 'lower-b:16', 'upper-a:1'])
      expect(keys(store.podLabels.list({ label: 'seeded', limit: 10 }))).toEqual(['upper-b:2', 'lower-b:16', 'upper-a:1'])
      expect(keys(store.podLabels.list({ camera: 'lower', limit: 10 }))).toEqual(['lower-c:20', 'lower-b:16'])
      expect(keys(store.podLabels.list({ label: 'seeded', camera: 'upper', limit: 10 }))).toEqual(['upper-b:2', 'upper-a:1'])
      // Pages pick up after the last row, within a capture, across captures at one time, and across times.
      const first = store.podLabels.list({ limit: 2 })
      expect(keys(first)).toEqual(['lower-c:20', 'upper-b:2'])
      const last = first.at(-1) as PodLabel
      const second = store.podLabels.list({ limit: 2, before: { ts: last.ts, captureId: last.captureId, slot: last.slot } })
      expect(keys(second)).toEqual(['upper-b:5', 'lower-b:16'])
      expect(keys(store.podLabels.list({ limit: 2, before: { ts: '2026-11-02T00:00:00.000Z', captureId: 'lower-b', slot: 16 } }))).toEqual(['upper-a:1'])
      expect(store.podLabels.list({ limit: 2, before: { ts: '2026-11-01T00:00:00.000Z', captureId: 'upper-a', slot: 1 } })).toEqual([])
    })
  })
}

describe('SqliteStore on disk', () => {
  it('keeps bounded light history and the attempt result across a reopen', () => {
    const root = mkdtempSync(join(tmpdir(), 'thryve-receipts-'))
    const url = join(root, 'thryve.db')
    try {
      const first = new SqliteStore({ url })
      const at = '2026-11-26T16:00:00.000Z'
      try {
        for (let i = 0; i <= MAX_LIGHT_RECEIPTS; i++) {
          first.diagnostics.recordLight({ at: new Date(Date.parse(at) + i * 60_000).toISOString(), target: 70, reported: 70, source: 'schedule', fault: null, outcome: 'matched' })
        }
        first.diagnostics.recordAttempt({ runKey: 'am:2026-11-26:960', attempt: 1, at, result: 'refused', reason: 'water low', requestedS: 15, reportedStart: null })
      }
      finally { first.close() }
      const second = new SqliteStore({ url })
      try {
        const lights = second.diagnostics.lights(MAX_LIGHT_RECEIPTS + 1)
        expect(lights).toHaveLength(MAX_LIGHT_RECEIPTS)
        expect(lights.at(-1)?.at).toBe('2026-11-26T16:01:00.000Z')
        expect(second.diagnostics.attempts(['am:2026-11-26:960'])).toMatchObject([{ attempt: 1, result: 'refused', reason: 'water low' }])
      }
      finally { second.close() }
    }
    finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('keeps a tower set up with fewer pods that size across a restart', () => {
    const root = mkdtempSync(join(tmpdir(), 'thryve-pods-'))
    const url = join(root, 'thryve.db')
    try {
      const first = new SqliteStore({ url })
      try {
        expect(first.pods.list()).toHaveLength(30)
        first.pods.update(4, { plant: 'Basil', status: 'growing' }, '2026-12-01T00:00:00Z')
        first.pods.resize(16, '2026-12-02T00:00:00Z')
        first.settings.update({ unitLayout: { columns: 2, cameras: ['upper'] } })
      }
      finally { first.close() }
      const second = new SqliteStore({ url })
      try {
        expect(second.pods.list()).toHaveLength(16)
        expect(second.pods.list()[3]).toMatchObject({ slot: 4, plant: 'Basil' })
        expect(second.settings.get().unitLayout).toEqual({ columns: 2, cameras: ['upper'] })
      }
      finally { second.close() }
    }
    finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('refreshes cached settings after an update and keeps returned JSON fields isolated', () => {
    const store = new SqliteStore({ url: ':memory:' })
    try {
      const input = { lower: { 16: { x: 0.1, y: 0.2, w: 0.3, h: 0.25 } } }
      const returned = store.settings.update({ pumpPower: 77, libraryLightsOff: ['one'], autoLightsOff: ['two'], podRegions: input })
      returned.pumpPower = 2
      returned.libraryLightsOff?.push('not saved')
      returned.autoLightsOff?.push('not saved')
      const box = returned.podRegions?.lower?.[16]
      if (box) box.x = 0.7
      expect(store.settings.get()).toMatchObject({ pumpPower: 77, libraryLightsOff: ['one'], autoLightsOff: ['two'], podRegions: input })
      expect(store.settings.update({ apiKey: 'rotated', pumpPower: 64 })).toMatchObject({ apiKey: 'rotated', pumpPower: 64 })
    }
    finally {
      store.close()
    }
  })

  it('filters and pages alert history on SQLite without losing current live detail or tie order', () => {
    const store = new SqliteStore({ url: ':memory:' })
    const current = '2026-11-02T00:00:00.000Z'
    try {
      store.alerts.raise('job1', 'old', '2026-11-01T00:00:00.000Z')
      store.alerts.clear('job1', current)
      const a = store.alerts.raise('job1', 'on disk', current)
      const b = store.alerts.raise('job2', 'second', current)
      store.alerts.raise('job1', 'live detail', current, { live: true })
      expect(store.alerts.list({ since: current, limit: 1 })).toMatchObject([{ id: a.id, detail: 'live detail' }])
      expect(store.alerts.list({ since: current, limit: 1, offset: 1 })).toMatchObject([{ id: b.id }])
      expect(store.alerts.list({ activeOnly: true, kind: 'job1' })).toMatchObject([{ id: a.id, detail: 'live detail' }])
    }
    finally {
      store.close()
    }
  })

  it('migrates pod_growth into analysis_results as green-threshold@1', () => {
    const root = mkdtempSync(join(tmpdir(), 'store-'))
    const url = join(root, 'core.db')
    try {
      // Bring a database up to the last schema that had pod_growth, with history in it.
      const old = mkdtempSync(join(tmpdir(), 'migrations-'))
      const src = defaultMigrationsFolder()
      cpSync(src, old, { recursive: true })
      const journal = JSON.parse(readFileSync(join(old, 'meta/_journal.json'), 'utf8')) as { entries: Array<{ tag: string }> }
      journal.entries = journal.entries.slice(0, 2)
      writeFileSync(join(old, 'meta/_journal.json'), JSON.stringify(journal))
      const db = new Database(url)
      migrate(drizzle(db), { migrationsFolder: old })
      db.prepare('INSERT INTO captures (id, camera, ts, path, bytes) VALUES (?, ?, ?, ?, ?)').run('lower-1', 'lower', '2026-01-01T00:00:00Z', 'x', 1)
      db.prepare('INSERT INTO pod_growth (ts, slot, green, captureId) VALUES (?, ?, ?, ?)').run('2026-01-01T00:00:00Z', 16, 0.4, 'lower-1')
      db.prepare('INSERT INTO pod_growth (ts, slot, green, captureId) VALUES (?, ?, ?, ?)').run('2026-01-01T00:00:00Z', 3, 0.2, 'pruned-long-ago')
      db.close()
      rmSync(old, { recursive: true, force: true })

      const store = new SqliteStore({ url })
      expect(store.analyses.forCapture('lower-1')).toMatchObject([{ analyzer: 'green-threshold', version: 1, source: 'device', camera: 'lower', slot: 16, metric: 'green_fraction', value: 0.4 }])
      // A capture pruned before the migration still lands on the camera its slot implies.
      expect(store.analyses.forCapture('pruned-long-ago')).toMatchObject([{ camera: 'upper', slot: 3 }])
      expect(store.settings.get().primaryAnalyzer).toBe('green-threshold')
      store.close()
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('adds the plant snapshot to labels made before it, empty', () => {
    const root = mkdtempSync(join(tmpdir(), 'store-'))
    try {
      // A database at migration 0016, with a label in it.
      const url = join(root, 'old.db')
      const journal = JSON.parse(readFileSync(join(defaultMigrationsFolder(), 'meta/_journal.json'), 'utf8')) as { entries: { tag: string }[] }
      const old = join(root, 'migrations-0016')
      cpSync(defaultMigrationsFolder(), old, { recursive: true })
      writeFileSync(join(old, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.filter(e => e.tag < '0017') }))
      const db = new Database(url)
      migrate(drizzle(db), { migrationsFolder: old })
      db.prepare('INSERT INTO pod_labels (captureId, ts, camera, slot, label, labelledAt) VALUES (?, ?, ?, ?, ?, ?)').run('upper-1', '2026-11-01T00:00:00.000Z', 'upper', 2, 'growing', '2026-11-09T00:00:00.000Z')
      db.close()
      const store = new SqliteStore({ url })
      expect(store.podLabels.forCapture('upper-1')).toEqual([{ captureId: 'upper-1', ts: '2026-11-01T00:00:00.000Z', camera: 'upper', slot: 2, label: 'growing', labelledAt: '2026-11-09T00:00:00.000Z', plant: null, plantedAt: null, source: 'picked', suggested: null, suggestedBy: null, suggestedConfidence: null }])
      // Relabelling it fills the snapshot in.
      store.podLabels.set({ captureId: 'upper-1', ts: '2026-11-01T00:00:00.000Z', camera: 'upper', slot: 2, label: 'seeded', labelledAt: '2026-11-10T00:00:00.000Z', plant: 'Basil', plantedAt: '2026-10-31' })
      expect(store.podLabels.forCapture('upper-1')).toMatchObject([{ label: 'seeded', plant: 'Basil', plantedAt: '2026-10-31' }])
      store.close()
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reads labels made before suggestions as picked, with no suggestion (#261)', () => {
    const root = mkdtempSync(join(tmpdir(), 'store-'))
    try {
      // A database at migration 0021, with a label in it.
      const url = join(root, 'old.db')
      const journal = JSON.parse(readFileSync(join(defaultMigrationsFolder(), 'meta/_journal.json'), 'utf8')) as { entries: { tag: string }[] }
      const old = join(root, 'migrations-0021')
      cpSync(defaultMigrationsFolder(), old, { recursive: true })
      writeFileSync(join(old, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.filter(e => e.tag < '0022') }))
      const db = new Database(url)
      migrate(drizzle(db), { migrationsFolder: old })
      db.prepare('INSERT INTO pod_labels (captureId, ts, camera, slot, label, labelledAt, plant, plantedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('upper-1', '2026-11-01T00:00:00.000Z', 'upper', 2, 'growing', '2026-11-09T00:00:00.000Z', 'Basil', '2026-10-20')
      db.close()
      const store = new SqliteStore({ url })
      expect(store.podLabels.forCapture('upper-1')).toEqual([{ captureId: 'upper-1', ts: '2026-11-01T00:00:00.000Z', camera: 'upper', slot: 2, label: 'growing', labelledAt: '2026-11-09T00:00:00.000Z', plant: 'Basil', plantedAt: '2026-10-20', source: 'picked', suggested: null, suggestedBy: null, suggestedConfidence: null }])
      expect(store.podLabels.bySource()).toEqual([{ source: 'picked', suggestedBy: null, n: 1 }])
      store.close()
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('adds suggestion dismissals to a database at 0023, leaving its labels alone (#261)', () => {
    const root = mkdtempSync(join(tmpdir(), 'store-'))
    try {
      const url = join(root, 'old.db')
      const journal = JSON.parse(readFileSync(join(defaultMigrationsFolder(), 'meta/_journal.json'), 'utf8')) as { entries: { tag: string }[] }
      const old = join(root, 'migrations-0023')
      cpSync(defaultMigrationsFolder(), old, { recursive: true })
      writeFileSync(join(old, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.filter(e => e.tag < '0024') }))
      const db = new Database(url)
      migrate(drizzle(db), { migrationsFolder: old })
      expect(db.prepare('SELECT name FROM sqlite_master WHERE name = ?').get('suggestion_dismissals')).toBeUndefined()
      db.prepare('INSERT INTO pod_labels (captureId, ts, camera, slot, label, labelledAt, source) VALUES (?, ?, ?, ?, ?, ?, ?)').run('lower-1', '2026-11-01T00:00:00.000Z', 'lower', 22, 'seeded', '2026-11-09T00:00:00.000Z', 'accepted')
      db.close()
      const store = new SqliteStore({ url })
      expect(store.dismissals.forCapture('lower-1')).toEqual([])
      store.dismissals.dismiss({ captureId: 'lower-1', ts: '2026-11-01T00:00:00.000Z', slot: 28, dismissedAt: '2026-11-10T00:00:00.000Z' })
      expect(store.dismissals.forCapture('lower-1').map(d => d.slot)).toEqual([28])
      expect(store.podLabels.forCapture('lower-1')).toMatchObject([{ slot: 22, label: 'seeded', source: 'accepted' }])
      store.close()
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('starts a new database on Welcome, but migrates an existing one as set up', () => {
    const root = mkdtempSync(join(tmpdir(), 'store-'))
    try {
      const fresh = new SqliteStore({ url: join(root, 'fresh.db') })
      expect(fresh.settings.get().setupComplete).toBe(false)
      fresh.close()
      // A database from before migration 0007, with its settings row.
      const url = join(root, 'old.db')
      const journal = JSON.parse(readFileSync(join(defaultMigrationsFolder(), 'meta/_journal.json'), 'utf8')) as { entries: { tag: string }[] }
      const old = join(root, 'migrations-0006')
      cpSync(defaultMigrationsFolder(), old, { recursive: true })
      writeFileSync(join(old, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.filter(e => e.tag < '0007') }))
      const db = new Database(url)
      migrate(drizzle(db), { migrationsFolder: old })
      db.prepare('INSERT INTO device_settings (id, updatedAt) VALUES (1, ?)').run('2026-10-01T00:00:00Z')
      db.close()
      const after = new SqliteStore({ url })
      expect(after.settings.get().setupComplete).toBe(true)
      after.close()
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('backs up to a single-file copy that counts as set up', async () => {
    const root = mkdtempSync(join(tmpdir(), 'store-'))
    try {
      const store = new SqliteStore({ url: join(root, 'live.db') })
      store.settings.update({ unitName: 'Kitchen' })
      await store.backupTo(join(root, 'copy.db'))
      store.close()
      expect(existsSync(join(root, 'copy.db-wal'))).toBe(false)
      const copy = new SqliteStore({ url: join(root, 'copy.db') })
      expect(copy.settings.get()).toMatchObject({ unitName: 'Kitchen', setupComplete: true })
      copy.close()
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('carries the tank action log in a backup (ADR-0029)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'store-'))
    try {
      const store = new SqliteStore({ url: join(root, 'live.db') })
      store.tankActions.add({ ts: '2026-11-09T08:00:00.000Z', kind: 'refresh', amount: 19, unit: 'L', product: null, note: 'baking soda wipe', source: 'user' }, '2026-11-09T08:00:00.000Z')
      await store.backupTo(join(root, 'copy.db'))
      store.close()
      const copy = new SqliteStore({ url: join(root, 'copy.db') })
      expect(copy.tankActions.list()).toMatchObject([{ kind: 'refresh', amount: 19, unit: 'L', note: 'baking soda wipe' }])
      copy.close()
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('gives grow cycles from before migration 0018 the protocol defaults', () => {
    const root = mkdtempSync(join(tmpdir(), 'store-'))
    try {
      const url = join(root, 'old.db')
      const journal = JSON.parse(readFileSync(join(defaultMigrationsFolder(), 'meta/_journal.json'), 'utf8')) as { entries: { tag: string }[] }
      const old = join(root, 'migrations-0017')
      cpSync(defaultMigrationsFolder(), old, { recursive: true })
      writeFileSync(join(old, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.filter(e => e.tag < '0018') }))
      const db = new Database(url)
      migrate(drizzle(db), { migrationsFolder: old })
      db.prepare('INSERT INTO grow_cycles (id, startedAt) VALUES (?, ?)').run('cycle-1', '2026-11-01T00:00:00.000Z')
      db.close()
      const store = new SqliteStore({ url })
      expect(store.grow.current()).toMatchObject({ id: 'cycle-1', protocolId: null, shiftDays: 0, holdStageId: null, thenKind: 'stay', thenScheduleId: null, thenDoneAt: null, stageStarts: {} })
      expect(store.settings.get().libraryLightsOff).toBeNull()
      expect(store.scheduleLibrary.list()).toEqual([])
      store.close()
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('carries custom catalog plants in a backup (#130)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'store-'))
    try {
      const store = new SqliteStore({ url: join(root, 'live.db') })
      store.customPlants.upsert({ id: 'okra', name: 'Okra', category: 'fruiting', zone: 'high', harvestMonths: [2, 3], careLevel: null, size: 'large', succession: 'fast-fruiting', source: 'user' }, 't1')
      await store.backupTo(join(root, 'copy.db'))
      store.close()
      const copy = new SqliteStore({ url: join(root, 'copy.db') })
      expect(copy.customPlants.list()).toMatchObject([{ id: 'okra', name: 'Okra', harvestMonths: [2, 3], size: 'large' }])
      copy.close()
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  describe('card writes (ADR-0021)', () => {
    const FRAME = 4096 + 24
    const point = (i: number): TelemetryPoint => ({ ts: new Date(i * 60_000).toISOString(), sensor: 'air_temp', value: i })
    const from = new Date(0).toISOString()
    const to = new Date(1e13).toISOString()

    /** A store on a real file, plus a second connection that sees only what reached the database. */
    function onDisk(test: (o: { url: string, root: string, store: SqliteStore, card: Database.Database, walBytes: () => number }) => Promise<void> | void) {
      return async () => {
        const root = mkdtempSync(join(tmpdir(), 'store-'))
        const url = join(root, 'core.db')
        const store = new SqliteStore({ url })
        const card = new Database(url)
        try {
          await test({ url, root, store, card, walBytes: () => statSync(`${url}-wal`).size })
        }
        finally {
          card.close()
          rmSync(root, { recursive: true, force: true })
          vi.restoreAllMocks()
        }
      }
    }
    const stored = (card: Database.Database) => (card.prepare('SELECT count(*) AS n FROM telemetry').get() as { n: number }).n
    const failWrites = (card: Database.Database) => card.exec(`CREATE TRIGGER card_failed BEFORE INSERT ON telemetry BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`)

    it('keeps a live alert detail off the card until the alert changes state', onDisk(({ store, card, walBytes }) => {
      const a = store.alerts.raise('water_low', '151.4 cm', 't1')
      const row = () => card.prepare('SELECT detail, acknowledgedAt FROM alerts WHERE id = ?').get(a.id)
      const before = walBytes()
      for (let i = 0; i < 20; i++) store.alerts.raise('water_low', `15${i} cm`, 't2', { live: true })
      expect(walBytes()).toBe(before)
      expect(row()).toEqual({ detail: '151.4 cm', acknowledgedAt: null })

      store.alerts.acknowledge(a.id, 't3')
      expect(row()).toEqual({ detail: '1519 cm', acknowledgedAt: 't3' })
      store.alerts.raise('water_low', '160 cm', 't4', { live: true })
      store.alerts.clear('water_low', 't5')
      expect(row()).toEqual({ detail: '160 cm', acknowledgedAt: 't3' })
      store.close()
    }))

    it('writes the raise itself at once, so a power cut keeps the alert', onDisk(({ store, card }) => {
      store.alerts.raise('water_low', '151.4 cm', 't1', { live: true })
      expect(card.prepare('SELECT kind, detail, active FROM alerts').all()).toEqual([{ kind: 'water_low', detail: '151.4 cm', active: 1 }])
      store.close()
    }))

    it('shows the detail on the row after a restart, until hald sends a new one', onDisk(({ url, store }) => {
      store.alerts.raise('water_low', '151.4 cm', 't1')
      store.alerts.raise('water_low', '155.0 cm', 't2', { live: true })
      store.close()
      const after = new SqliteStore({ url })
      expect(after.alerts.list({ activeOnly: true })[0]?.detail).toBe('151.4 cm')
      after.alerts.raise('water_low', '156.0 cm', 't3', { live: true })
      expect(after.alerts.list({ activeOnly: true })).toMatchObject([{ detail: '156.0 cm', raisedAt: 't1' }])
      after.close()
    }))

    it('writes a plain refresh through, replacing any live detail', onDisk(({ store, card }) => {
      store.alerts.raise('camera_missing', 'upper: no frame', 't1')
      store.alerts.raise('camera_missing', 'upper: timeout', 't2', { live: true })
      store.alerts.raise('camera_missing', 'lower camera returned 0 bytes', 't3')
      expect(card.prepare('SELECT detail FROM alerts').get()).toEqual({ detail: 'lower camera returned 0 bytes' })
      expect(store.alerts.list({ activeOnly: true })[0]?.detail).toBe('lower camera returned 0 bytes')
      store.close()
    }))

    it('holds telemetry off the card, and serves it without a write', onDisk(({ store, card, walBytes }) => {
      const before = walBytes()
      store.telemetry.add([point(1), point(2)])
      expect(store.telemetry.range('air_temp', from, to)).toHaveLength(2)
      expect(stored(card)).toBe(0)
      expect(walBytes()).toBe(before)
      store.telemetry.flush()
      expect(stored(card)).toBe(2)
      store.close()
    }))

    it('merges held rows with stored ones in time order, inside the window', onDisk(({ store }) => {
      store.telemetry.add([point(3)])
      store.telemetry.flush()
      store.telemetry.add([point(1), point(5), { ...point(2), sensor: 'humidity' }])
      expect(store.telemetry.range('air_temp', from, to).map(p => p.value)).toEqual([1, 3, 5])
      expect(store.telemetry.range('air_temp', point(2).ts, point(4).ts).map(p => p.value)).toEqual([3])
      expect(store.telemetry.range('air_temp', from, to, 2)).toHaveLength(2)
      store.close()
    }))

    it('returns the same exact stride samples with or without held rows, including equal timestamps', onDisk(({ store }) => {
      store.telemetry.add(Array.from({ length: 527 }, (_, i) => ({ ...point(i % 175), value: i })))
      store.telemetry.flush()
      for (const limit of [1, 3, 51, 500]) expect(store.telemetry.range('air_temp', from, to, limit)).toEqual(downsample(store.telemetry.range('air_temp', from, to, -1), limit))
      store.telemetry.add([{ ...point(3), value: -3 }, { ...point(3), value: -4 }, point(900), { ...point(4), sensor: 'humidity' }])
      const full = store.telemetry.range('air_temp', from, to, -1)
      expect(store.telemetry.count('air_temp', from, to)).toBe(full.length)
      for (const limit of [0, 1, 2, 3, 7, 150, 500]) expect(store.telemetry.range('air_temp', from, to, limit)).toEqual(downsample(full, limit))
      store.close()
    }))

    it('samples an appended buffer without changing the stride, even at the last stored timestamp', onDisk(({ store, card }) => {
      store.telemetry.add([point(1), point(3), { ...point(3), value: 30 }])
      store.telemetry.flush()
      store.telemetry.add([point(9), { ...point(3), value: -1 }, { ...point(3), value: -2 }, point(5), { ...point(2), sensor: 'humidity', value: -3 }])
      const full = store.telemetry.range('air_temp', from, to, -1)
      expect(full.map(p => p.value)).toEqual([1, 3, 30, -1, -2, 5, 9])
      for (const limit of [1, 2, 3, 4, 5, 6]) expect(store.telemetry.range('air_temp', from, to, limit)).toEqual(downsample(full, limit))
      const held = [point(5), point(9)]
      expect(store.telemetry.range('air_temp', point(4).ts, to, 1)).toEqual(downsample(held, 1))
      expect(stored(card)).toBe(3)
      store.close()
    }))

    it('pages duplicate timestamps, with no repeat when buffered points flush mid-export', onDisk(({ store }) => {
      store.telemetry.add(Array.from({ length: 600 }, (_, i) => ({ ...point(3), value: i })))
      store.telemetry.flush()
      store.telemetry.add([point(0), { ...point(3), value: -3 }, point(7)])
      const expected = store.telemetry.range('air_temp', from, to, -1)
      const scan = store.telemetry.scan('air_temp', from, to)[Symbol.iterator]()
      const read = Array.from({ length: 270 }, () => scan.next().value)
      store.telemetry.flush()
      store.telemetry.add([point(11)])
      store.telemetry.flush()
      for (let next = scan.next(); !next.done; next = scan.next()) read.push(next.value)
      expect(read).toEqual(expected)
      store.close()
    }))

    it('aggregates held and stored quality, with stale samples still in the denominator', onDisk(({ store }) => {
      const sample = { sensor: 'water_level_pct', ts: point(5).ts, quality: 'good' as const }
      store.sensorQuality.add([sample, { ...sample, quality: 'stale' }])
      store.telemetry.flush()
      store.sensorQuality.add([{ ...sample, quality: 'suspect' }, { ...sample, sensor: 'water_distance' }, { ...sample, ts: point(7).ts }])
      expect(store.sensorQuality.counts(sample.sensor, point(4).ts, sample.ts)).toEqual({ samples: 3, good: 1, suspect: 1 })
      expect(store.sensorQuality.trustedShare(sample.sensor, sample.ts, 3600)).toEqual({ trustedPct: 33.3, samples: 3, trusted: 1, hours: 1 })
      expect(store.sensorQuality.trustedShare(sample.sensor, point(1).ts, 3600).trustedPct).toBeNull()
      store.close()
    }))

    it('caps quality retries and rolls back telemetry when the quality half of a flush fails', onDisk(({ store, card }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      card.exec('CREATE TRIGGER quality_failed BEFORE INSERT ON sensor_quality BEGIN SELECT RAISE(ABORT, \'I/O error\'); END')
      store.telemetry.add([point(42)])
      const sample = { sensor: 'water_level_pct', ts: point(3).ts, quality: 'suspect' as const }
      store.sensorQuality.add([{ ...sample, quality: 'good' }, ...Array.from({ length: MAX_HELD_QUALITY }, () => sample)])
      store.sensorQuality.add([sample])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(stored(card)).toBe(0)
      expect(store.sensorQuality.counts(sample.sensor, from, to)).toEqual({ samples: MAX_HELD_QUALITY, good: 0, suspect: MAX_HELD_QUALITY })
      card.exec('DROP TRIGGER quality_failed')
      store.telemetry.flush()
      expect(stored(card)).toBe(1)
      expect(card.prepare('SELECT count(*) AS n FROM sensor_quality').get()).toEqual({ n: MAX_HELD_QUALITY })
      store.close()
    }))

    it('flushes on close', onDisk(({ url, store }) => {
      store.telemetry.add([point(1)])
      store.close()
      const card = new Database(url)
      expect(stored(card)).toBe(1)
      card.close()
    }))

    it('flushes before a backup, so the copy has the latest rows', onDisk(async ({ root, store }) => {
      store.telemetry.add([point(1)])
      const dest = join(root, 'copy.db')
      await store.backupTo(dest)
      const copy = new Database(dest)
      expect(stored(copy)).toBe(1)
      copy.close()
      store.close()
    }))

    it('refuses a backup that would leave held rows out, until they reach the card', onDisk(async ({ root, store, card }) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      failWrites(card)
      store.telemetry.add([point(1), point(2)])
      const dest = join(root, 'copy.db')
      await expect(store.backupTo(dest)).rejects.toThrow('the card refused 2 telemetry rows')
      expect(existsSync(dest)).toBe(false)
      card.exec('DROP TRIGGER card_failed')
      await store.backupTo(dest)
      const copy = new Database(dest)
      expect(stored(copy)).toBe(2)
      copy.close()
      store.close()
    }))

    it('defers a buffered flush promptly under a competing SQLite write lock', onDisk(({ store, card }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      store.telemetry.add([point(1)])
      card.exec('BEGIN IMMEDIATE')
      try {
        const start = performance.now()
        store.telemetry.flush()
        expect(performance.now() - start).toBeLessThan(2000)
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('database is locked'))
        expect(stored(card)).toBe(0)
        expect(store.telemetry.range('air_temp', from, to)).toEqual([point(1)])
      }
      finally {
        card.exec('ROLLBACK')
      }
      store.telemetry.flush()
      expect(stored(card)).toBe(1)
      store.close()
    }))

    it('keeps rows through a failed write and lands them on the next one', onDisk(({ store, card }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      failWrites(card)
      store.telemetry.add([point(1)])
      expect(() => store.telemetry.flush()).not.toThrow()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('holding 1 rows'))
      expect(store.telemetry.range('air_temp', from, to)).toHaveLength(1)
      card.exec('DROP TRIGGER card_failed')
      store.telemetry.flush()
      expect(stored(card)).toBe(1)
      expect(store.telemetry.range('air_temp', from, to)).toHaveLength(1)
      store.close()
    }))

    it('still closes when the last flush fails', onDisk(({ store, card }) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      failWrites(card)
      store.telemetry.add([point(1)])
      expect(() => store.close()).not.toThrow()
    }))

    it('drops the oldest rows once a failing card has filled the buffer', onDisk(({ store, card }) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      failWrites(card)
      store.telemetry.add(Array.from({ length: MAX_HELD_TELEMETRY + 10 }, (_, i) => point(i)))
      store.telemetry.add([point(MAX_HELD_TELEMETRY + 10)])
      const rows = store.telemetry.range('air_temp', from, to, Number.MAX_SAFE_INTEGER)
      expect(rows).toHaveLength(MAX_HELD_TELEMETRY)
      expect(rows[0]?.value).toBe(11)
      expect(rows.at(-1)?.value).toBe(MAX_HELD_TELEMETRY + 10)
      store.close()
    }))

    it('tries a full buffer once, then leaves retries to the timer until a flush lands', onDisk(({ store, card }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const fill = () => store.telemetry.add(Array.from({ length: MAX_HELD_TELEMETRY }, (_, i) => point(i)))
      failWrites(card)
      fill()
      expect(warn).toHaveBeenCalledTimes(1)
      for (let i = 0; i < 20; i++) store.telemetry.add([point(MAX_HELD_TELEMETRY + i)])
      expect(warn).toHaveBeenCalledTimes(1)
      const held = store.telemetry.range('air_temp', from, to, Number.MAX_SAFE_INTEGER)
      expect(held).toHaveLength(MAX_HELD_TELEMETRY)
      expect(held.at(-1)?.value).toBe(MAX_HELD_TELEMETRY + 19)

      // The timer's flush isn't gated, and a failure leaves the gate shut.
      store.telemetry.flush()
      expect(warn).toHaveBeenCalledTimes(2)
      store.telemetry.add([point(MAX_HELD_TELEMETRY + 20)])
      expect(warn).toHaveBeenCalledTimes(2)

      card.exec('DROP TRIGGER card_failed')
      store.telemetry.flush()
      expect(stored(card)).toBe(MAX_HELD_TELEMETRY)

      // A flush that lands opens the gate, so a full buffer writes itself again.
      fill()
      expect(stored(card)).toBe(2 * MAX_HELD_TELEMETRY)
      failWrites(card)
      fill()
      expect(warn).toHaveBeenCalledTimes(3)
      card.exec('DROP TRIGGER card_failed')
      store.close()
    }))

    it('writes a full buffer straight away on a healthy card', onDisk(({ store, card }) => {
      store.telemetry.add(Array.from({ length: MAX_HELD_TELEMETRY }, (_, i) => point(i)))
      expect(stored(card)).toBe(MAX_HELD_TELEMETRY)
      store.close()
    }))

    it('stays inside the wear budget for an hour with an alert firing', onDisk(({ store, walBytes }) => {
      const sensors = ['air_temp', 'humidity', 'pcb_temp', 'water_distance', 'water_level_pct', 'pump_v', 'pump_a', 'pump_w'] as const
      const events = createEventBus()
      let t = Date.parse('2026-11-01T00:00:00Z')
      const r = new Recorder({ store, events, now: () => new Date(t) })
      r.onHal({ type: 'alert', alert: { kind: 'water_low', active: true, ts: new Date(t).toISOString(), detail: 'water distance 150.0 cm ≥ 16.0 cm' } })
      const start = walBytes()
      for (let tick = 1; tick <= 360; tick++) {
        t += 10_000
        const ts = new Date(t).toISOString()
        for (const id of sensors) r.onHal({ type: 'sensor', id, reading: { ts, value: tick, unit: 'x', quality: 'good' } })
        r.onHal({ type: 'alert', alert: { kind: 'water_low', active: true, ts, detail: `water distance ${150 + tick / 10} cm ≥ 16.0 cm` } })
        if (tick % 30 === 0) store.telemetry.flush()
      }
      // Measured before batching: about 1,850 frames an hour. Row-by-row inserts or a detail written per reading blow this.
      expect((walBytes() - start) / FRAME).toBeLessThan(300)
      store.close()
    }))
  })

  it('creates a missing data directory on first boot', () => {
    const root = mkdtempSync(join(tmpdir(), 'store-'))
    const url = join(root, 'data', 'nested', 'core.db')
    try {
      const store = new SqliteStore({ url })
      expect(existsSync(url)).toBe(true)
      expect(store.settings.get().thinningReminderDays).toBe(14)
      store.close()
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
