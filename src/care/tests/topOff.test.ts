import { describe, expect, it } from 'vitest'
import { createAutopilot } from '../../autopilot/instance'
import type { LightArbiter } from '../../control/light'
import type { Reading } from '../../hardware/contract'
import type { HalClient, HalSnapshot } from '../../hardware/types'
import { createEventBus } from '../../lib/eventBus'
import { appRouter } from '../../server/routers/app'
import { createCore } from '../../server/bootstrap'
import { createCallerFactory } from '../../server/trpc'
import { ExternalHal } from '../../hardware/external'
import { ingestReadings } from '../../hardware/readings'
import { SimHal } from '../../hardware/sim'
import { MemoryStore } from '../../store/memory'
import { chores } from '../chores'
import { topOffFloor, topOffNote, TopOffWatch, waterTopOff } from '../topOff'

const T0 = Date.parse('2026-12-18T10:00:00.000Z')
const MIN = 60_000
const iso = (ms: number) => new Date(T0 + ms).toISOString()
const good = (ms: number, value: number, unit = 'mS/cm'): Reading => ({ ts: iso(ms), value, unit, quality: 'good' })

function rig() {
  const store = new MemoryStore()
  const events = createEventBus()
  let now = T0
  const changed: string[] = []
  events.subscribe(e => e.kind === 'mutation' && changed.push(e.path))
  const watch = () => {
    const w = new TopOffWatch({ store, events, now: () => new Date(now) })
    w.start()
    return w
  }
  /** One reading as a source's batch brings it: the sensor's event first, then the stored rows. */
  const read = (ms: number, ec: number, ph?: number, quality: Reading['quality'] = 'good') => {
    now = T0 + ms
    events.emit({ kind: 'hal', event: { type: 'sensor', id: 'ec', reading: { ...good(ms, ec), quality } } })
    store.telemetry.addOnce([{ ts: iso(ms), sensor: 'ec', value: ec }, ...(ph === undefined ? [] : [{ ts: iso(ms), sensor: 'ph' as const, value: ph }])])
  }
  /** A reading a minute over [from, to), all the same. */
  const steady = (from: number, to: number, ec: number, ph?: number) => {
    for (let m = from; m < to; m++) read(m * MIN, ec, ph)
  }
  const log = () => store.tankActions.list().map(a => ({ ts: a.ts, kind: a.kind, source: a.source, note: a.note }))
  return { store, events, changed, watch, read, steady, log, at: (ms: number) => (now = T0 + ms), now: () => new Date(now) }
}

describe('topOffNote', () => {
  it('gives the EC and pH on both sides, and says so while they still move', () => {
    const t = { at: iso(0), before: 3.07, after: 2.5, settledAt: iso(10 * MIN) }
    expect(topOffNote(t, { before: 7.8, after: 7.21 })).toBe('EC 3.07 → 2.50 mS/cm, pH 7.8 → 7.2')
    expect(topOffNote(t, null)).toBe('EC 3.07 → 2.50 mS/cm')
    expect(topOffNote({ ...t, settledAt: null }, { before: 7.8, after: 7.5 })).toBe('EC 3.07 → 2.50 mS/cm, pH 7.8 → 7.5 so far, still settling')
  })
})

describe('TopOffWatch', () => {
  it('logs a top-off the EC shows as one a sensor saw, then rewrites it with where the tank settled', () => {
    const u = rig()
    u.watch()
    u.steady(0, 6, 3.07, 7.8)
    expect(u.log()).toEqual([])
    u.read(6 * MIN, 2.5, 7.2)
    expect(u.log()).toEqual([{ ts: iso(6 * MIN), kind: 'top_off', source: 'sensor', note: 'EC 3.07 → 2.50 mS/cm so far, still settling' }])
    expect(u.changed).toEqual(['tank'])
    // The tank mixes for a while: nothing more is logged, and nothing is announced.
    u.steady(7, 16, 2.52, 7.25)
    expect(u.log()).toHaveLength(1)
    expect(u.changed).toEqual(['tank'])
    const first = u.store.tankActions.list()[0]
    u.read(16 * MIN, 2.52, 7.25)
    expect(u.log()).toEqual([{ ts: iso(6 * MIN), kind: 'top_off', source: 'sensor', note: 'EC 3.07 → 2.52 mS/cm, pH 7.8 → 7.3' }])
    // The same entry as far as its times go: done then, logged then.
    expect(u.store.tankActions.list()[0]).toMatchObject({ ts: first?.ts, createdAt: first?.createdAt, amount: null, unit: null, product: null })
    expect(u.changed).toEqual(['tank', 'tank'])
    u.steady(17, 40, 2.52, 7.25)
    expect(u.log()).toHaveLength(1)
    expect(u.changed).toEqual(['tank', 'tank'])
  })

  it('logs nothing for drift, a suspect reading or another sensor', () => {
    const u = rig()
    u.watch()
    for (let m = 0; m < 120; m++) u.read(m * MIN, 3 - m * 0.003)
    u.steady(120, 126, 2.64)
    u.read(126 * MIN, 2.1, undefined, 'suspect')
    u.at(127 * MIN)
    u.events.emit({ kind: 'hal', event: { type: 'sensor', id: 'ph', reading: good(127 * MIN, 2.1, 'pH') } })
    expect(u.log()).toEqual([])
    expect(u.changed).toEqual([])
  })

  it('adds nothing when a person logged a top-off or a refresh within half an hour, and still says the tank changed', () => {
    for (const kind of ['top_off', 'refresh'] as const) {
      const u = rig()
      u.watch()
      u.store.tankActions.add({ ts: iso(-24 * MIN), kind, amount: 3, unit: 'L', product: null, note: '', source: 'user' }, iso(-24 * MIN))
      u.steady(0, 6, 3.07)
      u.read(6 * MIN, 2.5)
      expect(u.log()).toEqual([{ ts: iso(-24 * MIN), kind, source: 'user', note: '' }])
      expect(u.changed).toEqual(['tank'])
      u.steady(7, 18, 2.5)
      expect(u.log()).toHaveLength(1)
      // Settled: the screens that held a trend back take it up again.
      expect(u.changed).toEqual(['tank', 'tank'])
    }
  })

  it('adds one beside a top-off a person logged longer ago, or something else they logged', () => {
    const u = rig()
    u.watch()
    u.store.tankActions.add({ ts: iso(-24 * MIN - 1), kind: 'top_off', amount: null, unit: null, product: null, note: '', source: 'user' }, iso(-25 * MIN))
    u.store.tankActions.add({ ts: iso(5 * MIN), kind: 'feed', amount: null, unit: null, product: null, note: '', source: 'user' }, iso(5 * MIN))
    u.steady(0, 6, 3.07)
    u.read(6 * MIN, 2.5)
    expect(u.log().map(a => [a.kind, a.source])).toEqual([['top_off', 'sensor'], ['feed', 'user'], ['top_off', 'user']])
  })

  it('leaves it removed once a person removed it, while it settles and after', () => {
    const u = rig()
    u.watch()
    u.steady(0, 6, 3.07)
    u.read(6 * MIN, 2.5)
    u.store.tankActions.remove(u.store.tankActions.list()[0]?.id ?? 0)
    u.steady(7, 30, 2.5)
    expect(u.log()).toEqual([])
  })

  it('picks a settling top-off up again after a restart without logging it twice, and still rewrites it', () => {
    const u = rig()
    const first = u.watch()
    u.steady(0, 6, 3.07)
    u.read(6 * MIN, 2.5)
    u.read(7 * MIN, 2.4)
    first.stop()
    u.changed.length = 0
    const second = u.watch()
    u.read(8 * MIN, 2.4)
    expect(u.log()).toHaveLength(1)
    // It is news to this one that the tank is settling.
    expect(u.changed).toEqual(['tank'])
    u.steady(9, 20, 2.4)
    expect(u.log()).toEqual([{ ts: iso(6 * MIN), kind: 'top_off', source: 'sensor', note: 'EC 3.07 → 2.40 mS/cm' }])
    // One that had settled before a restart is rewritten by the first reading after it.
    second.stop()
    const row = u.store.tankActions.list()[0]
    u.store.tankActions.remove(row?.id ?? 0)
    u.store.tankActions.add({ ts: iso(6 * MIN), kind: 'top_off', amount: null, unit: null, product: null, note: 'EC 3.07 → 2.50 mS/cm so far, still settling', source: 'sensor' }, iso(6 * MIN))
    u.changed.length = 0
    u.watch()
    u.read(20 * MIN, 2.4)
    expect(u.log()).toEqual([{ ts: iso(6 * MIN), kind: 'top_off', source: 'sensor', note: 'EC 3.07 → 2.40 mS/cm' }])
    expect(u.changed).toEqual(['tank'])
  })

  it('logs the next top-off after a source went quiet through the last one\'s settling', () => {
    const u = rig()
    u.watch()
    u.steady(0, 6, 3.07)
    u.read(6 * MIN, 2.5)
    // Three hours of nothing, then readings again and another pour.
    u.steady(186, 192, 2.5)
    u.read(192 * MIN, 2.1)
    expect(u.log().map(a => [a.ts, a.source])).toEqual([[iso(192 * MIN), 'sensor'], [iso(6 * MIN), 'sensor']])
  })

  it('starts once and stops listening', () => {
    const u = rig()
    const w = u.watch()
    w.start()
    u.steady(0, 6, 3.07)
    u.read(6 * MIN, 2.5)
    expect(u.changed).toEqual(['tank'])
    w.stop()
    w.stop()
    u.steady(7, 20, 2.5)
    expect(u.changed).toEqual(['tank'])
    expect(u.log()[0]?.note).toBe('EC 3.07 → 2.50 mS/cm so far, still settling')
  })

  it('holds Care\'s chores while the tank settles: a top-off that\'s due no more, and no feed off a reading still mixing', () => {
    const u = rig()
    u.watch()
    u.store.pods.update(1, { plant: 'Arugula', status: 'growing', plantedAt: iso(-20 * 86_400_000) }, iso(-20 * 86_400_000))
    u.steady(0, 6, 1.3)
    u.read(6 * MIN, 1.1)
    u.steady(7, 16, 1.12)
    const snap = (ms: number): HalSnapshot => ({ online: true, system: null, sensors: { ec: good(ms, 1.1), water_level_pct: good(ms, 40, '%') }, actuators: {}, alerts: {}, devices: null })
    const chore = (id: string) => chores(u.store, snap(15 * MIN), u.now()).find(c => c.id === id)
    // The detected top-off counts as one logged: the level gets its hour to catch up.
    expect(chore('top_off')).toMatchObject({ state: 'ok', lastDoneAt: iso(6 * MIN), reason: 'Tank at 40%, but a top-off was logged 9 min ago: waiting for the reading to settle.' })
    expect(chore('feed')).toMatchObject({ state: 'ok', dueAt: null, reason: 'EC 1.1 mS/cm, below the 1.2–2.0 mS/cm for leafy greens, but a top-off was detected 9 min ago: waiting for the reading to settle.' })
    // Mixed, and still low: now it is a feed that's due.
    u.read(16 * MIN, 1.12)
    expect(chores(u.store, snap(16 * MIN), u.now()).find(c => c.id === 'feed')).toMatchObject({ state: 'due' })
  })
})

describe('waterTopOff', () => {
  it('is the newest top-off the stored readings show, with a reading not stored yet', () => {
    const u = rig()
    u.steady(0, 6, 3.07)
    expect(waterTopOff(u.store, new Date(T0 + 6 * MIN), 60 * MIN)).toBeNull()
    expect(waterTopOff(u.store, new Date(T0 + 6 * MIN), 60 * MIN, { ts: iso(6 * MIN), value: 2.5 })).toEqual({ at: iso(6 * MIN), before: 3.07, after: 2.5, settledAt: null })
    // One already stored isn't counted twice.
    expect(waterTopOff(u.store, new Date(T0 + 6 * MIN), 60 * MIN, { ts: iso(5 * MIN), value: 3.07 })).toBeNull()
    u.steady(6, 20, 2.5)
    expect(waterTopOff(u.store, new Date(T0 + 20 * MIN), 60 * MIN)).toEqual({ at: iso(6 * MIN), before: 3.07, after: 2.5, settledAt: iso(16 * MIN) })
  })

  it('stops reporting one that settled before the window began', () => {
    const u = rig()
    u.steady(0, 6, 3.07)
    u.steady(6, 100, 2.5)
    expect(waterTopOff(u.store, new Date(T0 + 76 * MIN - 1), 60 * MIN)?.settledAt).toBe(iso(16 * MIN))
    expect(waterTopOff(u.store, new Date(T0 + 76 * MIN), 60 * MIN)).toBeNull()
    // A longer window still reaches across it.
    expect(waterTopOff(u.store, new Date(T0 + 99 * MIN), 24 * 60 * MIN)?.settledAt).toBe(iso(16 * MIN))
  })

  it('leaves a step to the calibration the source that owns EC reported, and to no other source\'s', () => {
    const u = rig()
    u.steady(0, 6, 3.07)
    u.steady(6, 20, 2.5)
    const box = u.store.externalSources.add({ name: 'box', tokenHash: 'a' }, iso(0))
    const other = u.store.externalSources.add({ name: 'old box', tokenHash: 'b' }, iso(0))
    u.store.externalSources.update(other.id, { sensors: ['ec'], calibrated: { ec: iso(5.5 * MIN) }, revokedAt: iso(0) })
    u.store.externalSources.update(box.id, { sensors: ['ph'], calibrated: { ph: iso(5.5 * MIN) } })
    expect(waterTopOff(u.store, new Date(T0 + 20 * MIN), 60 * MIN)).not.toBeNull()
    u.store.externalSources.update(box.id, { sensors: ['ph', 'ec'], calibrated: { ec: iso(5.5 * MIN) } })
    expect(waterTopOff(u.store, new Date(T0 + 20 * MIN), 60 * MIN)).toBeNull()
  })
})

describe('topOffFloor', () => {
  it('holds a window while the tank settles, then starts it where it settled, and leaves it alone otherwise', () => {
    const u = rig()
    u.steady(0, 6, 3.07)
    expect(topOffFloor(u.store, new Date(T0 + 5 * MIN), 60 * MIN)).toBeUndefined()
    u.steady(6, 100, 2.5)
    expect(topOffFloor(u.store, new Date(T0 + 6 * MIN), 60 * MIN)).toBeNull()
    expect(topOffFloor(u.store, new Date(T0 + 15 * MIN), 60 * MIN)).toBeNull()
    expect(topOffFloor(u.store, new Date(T0 + 16 * MIN), 60 * MIN)).toBe(T0 + 16 * MIN)
    expect(topOffFloor(u.store, new Date(T0 + 75 * MIN), 60 * MIN)).toBe(T0 + 16 * MIN)
    expect(topOffFloor(u.store, new Date(T0 + 76 * MIN), 60 * MIN)).toBeUndefined()
  })
})

describe('Autopilot through a top-off', () => {
  function pilot() {
    const u = rig()
    const sensors: HalSnapshot['sensors'] = {}
    const hal = { snapshot: (): HalSnapshot => ({ online: true, system: null, sensors, actuators: {}, alerts: {}, devices: null }) } as unknown as HalClient
    const light = { setLeases: async () => {} } as unknown as LightArbiter
    const engine = createAutopilot({ hal, store: u.store, events: u.events, light, now: u.now })
    const lit = (value: number) => ({ kind: 'literal' as const, value })
    const under = (signal: string, lastMin: number, limit: number) => ({ kind: 'compare' as const, op: '<' as const, left: { kind: 'window' as const, fn: 'avg' as const, signal, lastMin }, right: lit(limit) })
    const rule = (name: string, signal: string, limit: number) => u.store.automations.create({ name, enabled: true, dryRun: false, priority: 50, cooldownMin: null, trigger: { kind: 'tick', everyMin: 1 }, conditions: { kind: 'and', conditions: [under(signal, 60, limit)] }, actions: [{ kind: 'notify', message: 'low' }] }, iso(0))
    /** A minute's readings, then the engine's tick. */
    const minute = async (m: number, ec: number) => {
      u.read(m * MIN, ec)
      sensors.ec = good(m * MIN, ec)
      sensors.air_temp = good(m * MIN, 20, '°C')
      await engine.tick()
    }
    const last = (id: number) => u.store.automations.runs({ automationId: id, limit: 1 })[0]
    const notices = () => u.store.alerts.list({ activeOnly: true }).map(a => a.kind)
    return { ...u, rule, minute, last, notices }
  }

  it('holds an hour\'s average of EC while the tank settles, then averages only what was read since', async () => {
    const u = pilot()
    const ec = u.rule('EC below 1.2', 'sensor.ec', 1.2)
    const air = u.rule('Air below 25', 'sensor.air_temp', 25)
    for (let m = 0; m < 60; m++) await u.minute(m, 1.21)
    expect(u.last(ec.id)).toMatchObject({ outcome: 'skipped', detail: { reason: 'condition-false' } })
    // Plain water at the probe: 1.0 for five minutes, which alone would pull the hour's average under 1.2.
    for (let m = 60; m < 65; m++) await u.minute(m, 1.0)
    expect(u.last(ec.id)).toMatchObject({ outcome: 'skipped', detail: { reason: 'condition-unknown' } })
    // Another signal's average is read as ever.
    expect(u.last(air.id)).toMatchObject({ outcome: 'fired' })
    for (let m = 65; m < 74; m++) await u.minute(m, 1.25)
    expect(u.last(ec.id)).toMatchObject({ outcome: 'skipped', detail: { reason: 'condition-unknown' } })
    // Mixed: steady at 1.25 for ten minutes. The average is of the new tank only, and it isn't low.
    for (let m = 74; m < 90; m++) await u.minute(m, 1.25)
    expect(u.last(ec.id)).toMatchObject({ outcome: 'skipped', detail: { reason: 'condition-false' } })
    expect(u.notices()).toEqual([`autopilot_${air.id}`])
  })

  it('fires on what the tank reads once it has settled low', async () => {
    const u = pilot()
    const ec = u.rule('EC below 1.2', 'sensor.ec', 1.2)
    for (let m = 0; m < 60; m++) await u.minute(m, 1.5)
    for (let m = 60; m < 70; m++) await u.minute(m, 1.1)
    // Still settling: the hour's average is far above 1.2, and isn't read either way.
    expect(u.last(ec.id)).toMatchObject({ detail: { reason: 'condition-unknown' } })
    for (let m = 70; m < 73; m++) await u.minute(m, 1.1)
    expect(u.last(ec.id)).toMatchObject({ outcome: 'fired' })
    expect(u.notices()).toEqual([`autopilot_${ec.id}`])
  })
})

describe('a top-off posted by an external source', () => {
  it('is logged from the readings as the source posts them: EC 3.07 to 2.50 and pH 7.8 to 7.2 in one batch', () => {
    let now = T0
    const store = new MemoryStore()
    const events = createEventBus()
    const hal = new ExternalHal(new SimHal({ tickMs: 0 }), { events, now: () => new Date(now) })
    const core = createCore({ hal, store, events, version: 'test', now: () => new Date(now) })
    new TopOffWatch({ store, events, now: () => new Date(now) }).start()
    const box = store.externalSources.add({ name: 'box', tokenHash: 'a' }, iso(0))
    const post = (m: number, ec: number, ph: number) => {
      now = T0 + m * MIN
      expect(ingestReadings(core.ctx, box.id, { source: { interval_s: 60 }, readings: [{ sensor: 'ph', value: ph, unit: 'pH', ts: iso(m * MIN) }, { sensor: 'ec', value: ec, unit: 'mS/cm', ts: iso(m * MIN) }] })).toMatchObject({ current: 2, refused: [] })
    }
    for (let m = 0; m < 6; m++) post(m, 3.07, 7.8)
    post(6, 2.5, 7.2)
    expect(store.tankActions.list()).toMatchObject([{ ts: iso(6 * MIN), kind: 'top_off', source: 'sensor', note: 'EC 3.07 → 2.50 mS/cm so far, still settling' }])
    for (let m = 7; m <= 16; m++) post(m, 2.5, 7.2)
    expect(store.tankActions.list()).toMatchObject([{ ts: iso(6 * MIN), kind: 'top_off', source: 'sensor', note: 'EC 3.07 → 2.50 mS/cm, pH 7.8 → 7.2' }])
  })
})

describe('tank.topOff and the log', () => {
  function unit() {
    let now = T0
    const store = new MemoryStore()
    const core = createCore({ hal: new SimHal({ tickMs: 0 }), store, events: createEventBus(), version: 'test', now: () => new Date(now) })
    const c = createCallerFactory(appRouter)(core.ctx)
    const steady = (from: number, to: number, ec: number) => store.telemetry.add(Array.from({ length: to - from }, (_, i) => ({ ts: iso((from + i) * MIN), sensor: 'ec' as const, value: ec })))
    return { store, c, steady, at: (ms: number) => (now = T0 + ms) }
  }

  it('answers the top-off the readings show while it bears on the last hour, and null otherwise', async () => {
    const u = unit()
    u.steady(0, 6, 3.07)
    u.at(5 * MIN)
    expect(await u.c.tank.topOff()).toBeNull()
    u.steady(6, 100, 2.5)
    u.at(8 * MIN)
    expect(await u.c.tank.topOff()).toEqual({ at: iso(6 * MIN), before: 3.07, after: 2.5, settledAt: null })
    u.at(30 * MIN)
    expect(await u.c.tank.topOff()).toEqual({ at: iso(6 * MIN), before: 3.07, after: 2.5, settledAt: iso(16 * MIN) })
    u.at(76 * MIN)
    expect(await u.c.tank.topOff()).toBeNull()
  })

  it('replaces a detected top-off with the one a person logs within half an hour of it, as a top-off or a refresh', async () => {
    const u = unit()
    const detected = (ms: number) => u.store.tankActions.add({ ts: iso(ms), kind: 'top_off', amount: null, unit: null, product: null, note: 'EC 3.07 → 2.50 mS/cm', source: 'sensor' }, iso(ms))
    detected(-90 * MIN)
    detected(-30 * MIN)
    detected(-5 * MIN)
    u.store.tankActions.add({ ts: iso(-4 * MIN), kind: 'top_off', amount: null, unit: null, product: null, note: '', source: 'user' }, iso(-4 * MIN))
    await u.c.tank.logAction({ kind: 'top_off', amount: 3, unit: 'L' })
    // The two within half an hour of now are the pour being logged; the older one and another person's entry stay.
    expect((await u.c.tank.actions({})).map(a => [a.ts, a.source])).toEqual([[iso(0), 'user'], [iso(-4 * MIN), 'user'], [iso(-90 * MIN), 'sensor']])
    detected(-10 * MIN)
    await u.c.tank.logAction({ kind: 'feed', amount: 1, unit: 'tsp' })
    expect((await u.c.tank.actions({ kind: 'top_off' })).map(a => a.source)).toEqual(['user', 'user', 'sensor', 'sensor'])
    await u.c.tank.logAction({ kind: 'refresh', ts: iso(-20 * MIN) })
    expect((await u.c.tank.actions({ kind: 'top_off' })).map(a => [a.ts, a.source])).toEqual([[iso(0), 'user'], [iso(-4 * MIN), 'user'], [iso(-90 * MIN), 'sensor']])
  })
})
