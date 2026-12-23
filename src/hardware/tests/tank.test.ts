import { describe, expect, it, vi } from 'vitest'
import { createEventBus } from '../../lib/eventBus'
import type { PumpRun, Reading } from '../contract'
import { createHal } from '../factory'
import { SimHal } from '../sim'
import { TankHal, tankLevelPct, type TankDistances } from '../tank'
import type { HalClient, HalEvent, HalSnapshot } from '../types'

const TS = '2026-12-19T10:00:00.000Z'
const cm = (value: number, quality: Reading['quality'] = 'good', ts = TS): Reading => ({ ts, value, unit: 'cm', quality })
const pct = (value: number, ts = TS): Reading => ({ ts, value, unit: '%', quality: 'good' })
const RUN: PumpRun = { startedAt: TS, endedAt: TS, everyMs: 100, samples: [], wetA: 0.9, endedBy: 'deadline', fault: null, levelPct: 80, levelCm: 8 }

/** A hardware client that holds what hald last sent, and sends what the test says. */
function hald(snap: Partial<HalSnapshot> = {}) {
  const listeners = new Set<(e: HalEvent) => void>()
  const state: HalSnapshot = { system: null, online: true, sensors: {}, actuators: {}, alerts: {}, devices: null, ...snap }
  const inner = {
    snapshot: () => state,
    subscribe: (l: (e: HalEvent) => void) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    close: vi.fn(async () => {}),
    setActuator: vi.fn(async () => ({ on: true })),
    acknowledgeAlert: vi.fn(async () => {}),
    calibrate: vi.fn(async () => ({ ok: true })),
    addSensor: vi.fn(async () => ({ ok: true })),
    removeSensor: vi.fn(async () => ({ ok: true })),
    setPumpGuard: vi.fn(async () => ({ pumpDryGraceMs: 1000 })),
    setUnitModel: vi.fn(async () => ({ requestId: 'r1', ok: true, detail: '' })),
    captureStill: vi.fn(async () => new Uint8Array([1])),
  } as unknown as HalClient
  const send = (e: HalEvent) => {
    if (e.type === 'sensor') state.sensors[e.id] = e.reading
    for (const l of listeners) l(e)
  }
  return { inner, state, send, listeners }
}

function unit(tank: TankDistances, snap: Partial<HalSnapshot> = {}) {
  const h = hald(snap)
  const settings = { ...tank }
  const bus = createEventBus()
  const hal = new TankHal(h.inner, { tank: () => settings, events: bus })
  const events: HalEvent[] = []
  hal.subscribe(e => events.push(e))
  const save = (patch: Partial<TankDistances>) => {
    Object.assign(settings, patch)
    bus.emit({ kind: 'mutation', path: 'settings' })
  }
  return { ...h, hal, events, bus, save }
}

describe('tankLevelPct', () => {
  it('maps the distances as hald does, clamped', () => {
    const tank = { waterFullCm: 5, waterEmptyCm: 20 }
    expect(tankLevelPct(5, tank)).toBe(100)
    expect(tankLevelPct(20, tank)).toBe(0)
    expect(tankLevelPct(12.5, tank)).toBe(50)
    expect(tankLevelPct(2, tank)).toBe(100)
    expect(tankLevelPct(30, tank)).toBe(0)
  })

  it('reads 0 when full is not above empty', () => {
    expect(tankLevelPct(5, { waterFullCm: 10, waterEmptyCm: 10 })).toBe(0)
    expect(tankLevelPct(5, { waterFullCm: 20, waterEmptyCm: 9 })).toBe(0)
  })
})

describe('TankHal', () => {
  it('reads the tank full at the distance marked full in Settings (hald said 92 %)', () => {
    const { hal } = unit({ waterFullCm: 6, waterEmptyCm: 20 }, { sensors: { water_distance: cm(6.14, 'suspect'), water_level_pct: pct(92.4, '2026-12-19T10:00:01.000Z') } })
    const level = hal.snapshot().sensors.water_level_pct
    expect(level?.value).toBeCloseTo(99, 5)
    // The distance reading's time and quality.
    expect(level).toMatchObject({ ts: TS, unit: '%', quality: 'suspect' })
    expect(hal.snapshot().sensors.water_distance).toEqual(cm(6.14, 'suspect'))
    expect(new TankHal(hald({ sensors: { water_distance: cm(6.14), water_level_pct: pct(92.4) } }).inner, { tank: () => ({ waterFullCm: 9, waterEmptyCm: 20 }) }).snapshot().sensors.water_level_pct?.value).toBe(100)
  })

  it('leaves the snapshot alone without both readings', () => {
    const only = unit({ waterFullCm: 9, waterEmptyCm: 20 }, { sensors: { water_level_pct: pct(92.4) } })
    expect(only.hal.snapshot()).toBe(only.state)
    const none = unit({ waterFullCm: 9, waterEmptyCm: 20 }, { sensors: { water_distance: cm(6) } })
    expect(none.hal.snapshot().sensors.water_level_pct).toBeUndefined()
  })

  it('sends each level by Settings, and everything else as it came', () => {
    const { hal, send, events } = unit({ waterFullCm: 10, waterEmptyCm: 20 })
    send({ type: 'sensor', id: 'water_distance', reading: cm(15) })
    send({ type: 'sensor', id: 'water_level_pct', reading: pct(33.3, '2026-12-19T10:00:01.000Z') })
    send({ type: 'sensor', id: 'air_temp', reading: { ts: TS, value: 22, unit: '°C', quality: 'good' } })
    send({ type: 'availability', online: true })
    expect(events).toEqual([
      { type: 'sensor', id: 'water_distance', reading: cm(15) },
      { type: 'sensor', id: 'water_level_pct', reading: pct(50) },
      { type: 'sensor', id: 'air_temp', reading: { ts: TS, value: 22, unit: '°C', quality: 'good' } },
      { type: 'availability', online: true },
    ])
    expect(hal.snapshot().sensors.water_level_pct).toEqual(pct(50))
  })

  it('passes hald\'s level on when there is no distance to go by', () => {
    const { send, events } = unit({ waterFullCm: 10, waterEmptyCm: 20 })
    send({ type: 'sensor', id: 'water_level_pct', reading: pct(33.3) })
    expect(events).toEqual([{ type: 'sensor', id: 'water_level_pct', reading: pct(33.3) }])
  })

  it('sends the level again when the distances change, and only then', () => {
    const { hal, events, save, bus } = unit({ waterFullCm: 5, waterEmptyCm: 20 }, { sensors: { water_distance: cm(8), water_level_pct: pct(80) } })
    expect(hal.snapshot().sensors.water_level_pct?.value).toBe(80)
    save({ waterFullCm: 8 })
    expect(events).toEqual([{ type: 'sensor', id: 'water_level_pct', reading: pct(100) }])
    save({ waterEmptyCm: 23 })
    expect(events.at(-1)).toEqual({ type: 'sensor', id: 'water_level_pct', reading: pct(100) })
    expect(events).toHaveLength(2)
    // Another setting saved, and another mutation: nothing to say.
    save({})
    bus.emit({ kind: 'mutation', path: 'sensors' })
    bus.emit({ kind: 'hal', event: { type: 'availability', online: true } })
    expect(events).toHaveLength(2)
  })

  it('has nothing to send for new distances before a level has been read', () => {
    const { events, save } = unit({ waterFullCm: 5, waterEmptyCm: 20 })
    save({ waterFullCm: 8 })
    expect(events).toEqual([])
  })

  it('goes by the last good distance for the last good level', () => {
    const quality = { water_distance: { flaky: 1, total: 4, lastGood: cm(8) }, water_level_pct: { flaky: 1, total: 4, lastGood: pct(80) }, air_temp: { flaky: 0, total: 4, lastGood: null } }
    const { hal, state } = unit({ waterFullCm: 8, waterEmptyCm: 20 }, { quality })
    expect(hal.snapshot().quality).toEqual({ ...quality, water_level_pct: { flaky: 1, total: 4, lastGood: pct(100) } })
    state.quality = { water_level_pct: { flaky: 4, total: 4, lastGood: null } }
    expect(hal.snapshot().quality).toEqual(state.quality)
    state.quality = { water_distance: { flaky: 0, total: 4, lastGood: cm(8) } }
    expect(hal.snapshot().quality).toEqual(state.quality)
  })

  it('reads the level a pump run ended at by Settings too', () => {
    const { hal, send, events, state } = unit({ waterFullCm: 8, waterEmptyCm: 20 }, { lastRun: RUN })
    expect(hal.snapshot().lastRun).toEqual({ ...RUN, levelPct: 100 })
    send({ type: 'pumpRun', run: { ...RUN, levelCm: 14 } })
    expect(events).toEqual([{ type: 'pumpRun', run: { ...RUN, levelCm: 14, levelPct: 50 } }])
    // No tank reading at the end of the run: none here either.
    send({ type: 'pumpRun', run: { ...RUN, levelCm: null } })
    send({ type: 'pumpRun', run: { ...RUN, levelPct: null } })
    expect(events.slice(1)).toEqual([{ type: 'pumpRun', run: { ...RUN, levelCm: null } }, { type: 'pumpRun', run: { ...RUN, levelPct: null } }])
    state.lastRun = null
    expect(hal.snapshot().lastRun).toBeNull()
  })

  it('hands every command to the hardware client', async () => {
    const { hal, inner } = unit({ waterFullCm: 5, waterEmptyCm: 20 })
    await hal.setActuator('light', { level: 40 })
    expect(inner.setActuator).toHaveBeenCalledWith('light', { level: 40 })
    await hal.acknowledgeAlert('pump_fault')
    expect(inner.acknowledgeAlert).toHaveBeenCalledWith('pump_fault')
    await hal.calibrate('ph', { point: 'mid', value: 7 })
    expect(inner.calibrate).toHaveBeenCalledWith('ph', { point: 'mid', value: 7 })
    await hal.addSensor('ezo_ph', 99)
    expect(inner.addSensor).toHaveBeenCalledWith('ezo_ph', 99)
    await hal.removeSensor('ezo_ph', 99)
    expect(inner.removeSensor).toHaveBeenCalledWith('ezo_ph', 99)
    expect(await hal.setPumpGuard({ dryGraceMs: 1000 })).toEqual({ pumpDryGraceMs: 1000 })
    expect(await hal.setUnitModel('other', [{ name: 'upper', rotate: 90 }])).toEqual({ requestId: 'r1', ok: true, detail: '' })
    expect(inner.setUnitModel).toHaveBeenCalledWith('other', [{ name: 'upper', rotate: 90 }])
    expect(await hal.captureStill('upper')).toEqual(new Uint8Array([1]))
    // Only what the hardware client has.
    expect(hal.captureFull).toBeUndefined()
    expect(hal.damagedFrames).toBeUndefined()
    expect(hal.hubBoots).toBeUndefined()
  })

  it('stops listening when closed', async () => {
    const { hal, inner, listeners, send, events, save } = unit({ waterFullCm: 5, waterEmptyCm: 20 }, { sensors: { water_distance: cm(8), water_level_pct: pct(80) } })
    const off = hal.subscribe(() => events.push({ type: 'availability', online: false }))
    off()
    await hal.close()
    expect(inner.close).toHaveBeenCalled()
    expect(listeners.size).toBe(0)
    send({ type: 'availability', online: true })
    save({ waterFullCm: 8 })
    expect(events).toEqual([])
  })

  it('works without an event bus', async () => {
    const h = hald({ sensors: { water_distance: cm(12.5), water_level_pct: pct(1) } })
    const hal = new TankHal(h.inner, { tank: () => ({ waterFullCm: 5, waterEmptyCm: 20 }) })
    expect(hal.snapshot().sensors.water_level_pct?.value).toBe(50)
    await hal.close()
  })

  it('wraps the simulator: its level follows Settings, its stills and full frames pass through', async () => {
    const sim = new SimHal({ tickMs: 0, seedRun: true })
    const settings = { waterFullCm: 5, waterEmptyCm: 20 }
    const bus = createEventBus()
    const hal = new TankHal(sim, { tank: () => settings, events: bus })
    const events: HalEvent[] = []
    hal.subscribe(e => events.push(e))
    const distance = sim.snapshot().sensors.water_distance?.value ?? Number.NaN
    expect(Math.round(hal.snapshot().sensors.water_level_pct?.value ?? Number.NaN)).toBe(sim.snapshot().sensors.water_level_pct?.value)
    expect(Math.round(hal.snapshot().lastRun?.levelPct ?? Number.NaN)).toBe(sim.snapshot().lastRun?.levelPct)
    settings.waterFullCm = distance
    bus.emit({ kind: 'mutation', path: 'settings' })
    expect(events).toMatchObject([{ type: 'sensor', id: 'water_level_pct', reading: { value: 100 } }])
    expect(await hal.captureFull?.('lower')).toEqual(await sim.captureFull('lower'))
    await hal.close()
    const counting = hald()
    Object.assign(counting.inner, { damagedFrames: () => 2, hubBoots: () => ({ missing: 1, total: 3 }) })
    const counted = new TankHal(counting.inner, { tank: () => settings })
    expect(counted.damagedFrames?.('upper')).toBe(2)
    expect(counted.hubBoots?.()).toEqual({ missing: 1, total: 3 })
  })
})

describe('createHal with Settings', () => {
  it('reads the tank by the distances it is given', async () => {
    vi.stubEnv('HAL_MQTT_URL', '')
    const settings = { waterFullCm: 5, waterEmptyCm: 20 }
    const events = createEventBus()
    const hal = await createHal({ events, tank: () => settings })
    try {
      const distance = hal.snapshot().sensors.water_distance?.value ?? Number.NaN
      settings.waterFullCm = distance
      events.emit({ kind: 'mutation', path: 'settings' })
      expect(hal.snapshot().sensors.water_level_pct?.value).toBe(100)
      expect(hal.offerExternal?.(1, 'ph', { ts: new Date().toISOString(), value: 6, unit: 'pH', quality: 'good' }, 1000)).toBe(true)
    }
    finally {
      await hal.close()
      vi.unstubAllEnvs()
    }
  })
})
