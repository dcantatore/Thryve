import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createEventBus, type CoreEvent } from '../../lib/eventBus'
import type { Reading, SystemInfo } from '../contract'
import { CALIBRATE_ON_DEVICE, DEFAULT_INTERVAL_S, ExternalHal, freshForMs, MAX_FRESH_MS } from '../external'
import { createHal } from '../factory'
import { SimHal } from '../sim'
import type { HalClient, HalEvent, HalSnapshot } from '../types'

const T0 = Date.parse('2026-12-17T10:00:00.000Z')
const MIN = 60_000
const at = (ms: number) => new Date(T0 + ms).toISOString()
const ph = (ms: number, value = 6.1): Reading => ({ ts: at(ms), value, unit: 'pH', quality: 'good' })

function unit() {
  const sim = new SimHal({ tickMs: 0 })
  const bus = createEventBus()
  const hal = new ExternalHal(sim, { events: bus })
  const events: HalEvent[] = []
  const mutations: CoreEvent[] = []
  hal.subscribe(e => events.push(e))
  bus.subscribe(e => mutations.push(e))
  const caps = () => events.filter(e => e.type === 'system').map(e => (e as { system: SystemInfo }).system.caps.sensors.filter(id => id === 'ph' || id === 'ec'))
  return { sim, hal, events, mutations, caps }
}

describe('freshForMs', () => {
  it('is three intervals, 60 s when the source gives none, and never over 15 minutes', () => {
    expect(DEFAULT_INTERVAL_S).toBe(60)
    expect(freshForMs(undefined)).toBe(3 * MIN)
    expect(freshForMs(null)).toBe(3 * MIN)
    expect(freshForMs(0)).toBe(3 * MIN)
    expect(freshForMs(-5)).toBe(3 * MIN)
    expect(freshForMs(10)).toBe(30_000)
    expect(freshForMs(300)).toBe(MAX_FRESH_MS)
    expect(freshForMs(299)).toBe(897_000)
    expect(freshForMs(3600)).toBe(15 * MIN)
  })
})

describe('ExternalHal', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('is the hardware client until a source posts', async () => {
    const { sim, hal, events } = unit()
    expect(hal.snapshot()).toEqual(sim.snapshot())
    sim.tick(1)
    expect(events.filter(e => e.type === 'sensor')).toHaveLength(8)
    expect(await hal.setActuator('light', { level: 40 })).toMatchObject({ on: true, level: 40 })
    expect(events.at(-1)).toMatchObject({ type: 'actuator', id: 'light' })
    sim.pressButton('single')
    expect(events.at(-1)).toEqual({ type: 'button', press: 'single' })
    expect(await hal.captureStill('upper')).toEqual(await sim.captureStill('upper'))
    expect(await hal.captureFull?.('lower')).toEqual(await sim.captureFull('lower'))
    expect((await hal.setPumpGuard({ dryGraceMs: 1000 })).pumpDryGraceMs).toBe(1000)
    // A model set here is set on the unit, and its cameras are the ones read back.
    expect(await hal.setUnitModel('studio_2')).toMatchObject({ ok: true })
    expect(hal.snapshot().system?.unitModel?.selected).toBe('studio_2')
    expect(hal.snapshot().system?.caps.cameras).toEqual(['upper'])
    expect(await hal.setUnitModel('home_3')).toMatchObject({ ok: true })
    // An unsubscribed listener hears no more.
    const late: HalEvent[] = []
    const off = hal.subscribe(e => late.push(e))
    off()
    sim.pressButton('double')
    expect(late).toEqual([])
    expect(events.at(-1)).toEqual({ type: 'button', press: 'double' })
    const ack = vi.spyOn(sim, 'acknowledgeAlert')
    await hal.acknowledgeAlert('water_low')
    expect(ack).toHaveBeenCalledWith('water_low')
  })

  it('has only the optional reads the hardware client has', () => {
    const bare = { snapshot: () => ({ system: null, online: false, sensors: {}, actuators: {}, alerts: {}, devices: null }), subscribe: () => () => undefined } as unknown as HalClient
    const none = new ExternalHal(bare)
    expect(none.captureFull).toBeUndefined()
    expect(none.damagedFrames).toBeUndefined()
    expect(none.hubBoots).toBeUndefined()
    const all = new ExternalHal({ ...bare, damagedFrames: () => 3, hubBoots: () => ({ missing: 1, total: 4 }) } as unknown as HalClient)
    expect(all.damagedFrames?.('upper')).toBe(3)
    expect(all.hubBoots?.()).toEqual({ missing: 1, total: 4 })
  })

  it('adds a posted reading to the sensors and the caps, and says so', () => {
    const { hal, events, caps, mutations } = unit()
    expect(hal.offerExternal(1, 'ph', ph(0), 3 * MIN)).toBe(true)
    const snap = hal.snapshot()
    expect(snap.sensors.ph).toEqual(ph(0))
    expect(snap.sensors.air_temp).toBeDefined()
    expect(snap.system?.caps.sensors).toEqual(['air_temp', 'humidity', 'pcb_temp', 'water_distance', 'water_level_pct', 'pump_v', 'pump_a', 'pump_w', 'ph'])
    // The caps first, so a client that draws by them has the sensor when its reading lands.
    expect(events.map(e => e.type)).toEqual(['system', 'sensor'])
    expect(events[1]).toEqual({ type: 'sensor', id: 'ph', reading: ph(0) })
    expect(caps()).toEqual([['ph']])
    // A newer reading is news; the caps haven't changed.
    expect(hal.offerExternal(1, 'ph', ph(MIN, 6.2), 3 * MIN)).toBe(true)
    expect(events.map(e => e.type)).toEqual(['system', 'sensor', 'sensor'])
    expect(hal.snapshot().sensors.ph?.value).toBe(6.2)
    expect(mutations).toEqual([])
  })

  it('takes a reading sent twice as current once, and an older one as history', () => {
    const { hal, events } = unit()
    hal.offerExternal(1, 'ph', ph(0), 3 * MIN)
    expect(hal.offerExternal(1, 'ph', ph(0), 3 * MIN)).toBe(true)
    expect(events.filter(e => e.type === 'sensor')).toHaveLength(1)
    expect(hal.offerExternal(1, 'ph', ph(-1000, 5), 3 * MIN)).toBe(false)
    expect(hal.snapshot().sensors.ph?.value).toBe(6.1)
    // The same time from another source is that source's reading, not a repeat.
    expect(hal.offerExternal(2, 'ph', ph(0, 7), 3 * MIN)).toBe(true)
    expect(hal.snapshot().sensors.ph?.value).toBe(7)
    expect(events.filter(e => e.type === 'sensor')).toHaveLength(2)
  })

  it('keeps a reading current until it is three intervals old, to the millisecond, then the sensor leaves', () => {
    const { hal, events, caps, mutations } = unit()
    hal.offerExternal(1, 'ph', ph(0), 3 * MIN)
    vi.advanceTimersByTime(3 * MIN - 1)
    expect(hal.snapshot().sensors.ph).toEqual(ph(0))
    expect(mutations).toEqual([])
    vi.advanceTimersByTime(1)
    expect(hal.snapshot().sensors.ph).toBeUndefined()
    expect(hal.snapshot().system?.caps.sensors).not.toContain('ph')
    expect(caps()).toEqual([['ph'], []])
    expect(events.at(-1)?.type).toBe('system')
    expect(mutations).toEqual([{ kind: 'mutation', path: 'sensors' }])
    // It comes back with the next post, as a new sensor.
    hal.offerExternal(1, 'ph', ph(3 * MIN), 3 * MIN)
    expect(caps()).toEqual([['ph'], [], ['ph']])
  })

  it('counts freshness from the reading\'s own time, and refuses one that arrives stale', () => {
    const { hal, events } = unit()
    expect(hal.offerExternal(1, 'ph', ph(-3 * MIN), 3 * MIN)).toBe(false)
    expect(hal.offerExternal(1, 'ph', ph(-3 * MIN + 1), 3 * MIN)).toBe(true)
    expect(events.map(e => e.type)).toEqual(['system', 'sensor'])
    vi.advanceTimersByTime(1)
    expect(hal.snapshot().sensors.ph).toBeUndefined()
    // One a little ahead of the unit's clock lasts that much longer.
    hal.offerExternal(1, 'ec', { ts: at(MIN), value: 1.4, unit: 'mS/cm', quality: 'good' }, 3 * MIN)
    vi.advanceTimersByTime(4 * MIN - 2)
    expect(hal.snapshot().sensors.ec?.value).toBe(1.4)
    vi.advanceTimersByTime(1)
    expect(hal.snapshot().sensors.ec).toBeUndefined()
  })

  it('restarts the clock with each newer reading, and each sensor has its own', () => {
    const { hal, caps } = unit()
    hal.offerExternal(1, 'ph', ph(0), 3 * MIN)
    hal.offerExternal(1, 'ec', { ts: at(0), value: 1.4, unit: 'mS/cm', quality: 'good' }, 3 * MIN)
    vi.advanceTimersByTime(2 * MIN)
    hal.offerExternal(1, 'ph', ph(2 * MIN), 3 * MIN)
    vi.advanceTimersByTime(MIN)
    expect(hal.snapshot().sensors.ph).toBeDefined()
    expect(hal.snapshot().sensors.ec).toBeUndefined()
    expect(caps().at(-1)).toEqual(['ph'])
    vi.advanceTimersByTime(2 * MIN)
    expect(hal.snapshot().sensors.ph).toBeUndefined()
  })

  it('never shows a stale reading, even before its timer runs', () => {
    let now = T0
    const hal = new ExternalHal(new SimHal({ tickMs: 0 }), { now: () => new Date(now) })
    hal.offerExternal(1, 'ph', ph(0), 3 * MIN)
    now = T0 + 3 * MIN - 1
    expect(hal.snapshot().sensors.ph).toBeDefined()
    now = T0 + 3 * MIN
    expect(hal.snapshot().sensors.ph).toBeUndefined()
    expect(hal.snapshot().system?.caps.sensors).not.toContain('ph')
    // With no bus to tell, the timer still takes the sensor out of the caps.
    const events: HalEvent[] = []
    hal.subscribe(e => events.push(e))
    vi.advanceTimersByTime(3 * MIN)
    expect(events.map(e => e.type)).toEqual(['system'])
  })

  it('keeps a repeated reading for as long as its latest post says, and says nothing new', () => {
    const { hal, events } = unit()
    hal.offerExternal(1, 'ph', ph(0), 3 * MIN)
    events.length = 0
    // The same reading again, from a source that now reads every five minutes.
    expect(hal.offerExternal(1, 'ph', ph(0), 15 * MIN)).toBe(true)
    expect(events).toEqual([])
    vi.advanceTimersByTime(15 * MIN - 1)
    expect(hal.snapshot().sensors.ph).toEqual(ph(0))
    expect(events).toEqual([])
    vi.advanceTimersByTime(1)
    expect(hal.snapshot().sensors.ph).toBeUndefined()
    expect(events.map(e => e.type)).toEqual(['system'])
    // And for less long.
    hal.offerExternal(1, 'ph', ph(15 * MIN), 15 * MIN)
    hal.offerExternal(1, 'ph', ph(15 * MIN), MIN)
    vi.advanceTimersByTime(MIN)
    expect(hal.snapshot().sensors.ph).toBeUndefined()
  })

  it('announces a sensor that comes back after its time but before its timer ran', async () => {
    let now = T0
    const sim = new SimHal({ tickMs: 0 })
    const hal = new ExternalHal(sim, { now: () => new Date(now) })
    const events: HalEvent[] = []
    hal.subscribe(e => events.push(e))
    const caps = () => events.filter(e => e.type === 'system').map(e => (e as { system: SystemInfo }).system.caps.sensors.filter(id => id === 'ph' || id === 'ec'))
    hal.offerExternal(1, 'ph', ph(0), 3 * MIN)
    hal.offerExternal(1, 'ec', { ts: at(0), value: 1.4, unit: 'mS/cm', quality: 'good' }, 3 * MIN)
    expect(caps()).toEqual([['ph'], ['ph', 'ec']])
    // The clock is past both; no timer has run.
    now = T0 + 3 * MIN
    expect(hal.snapshot().system?.caps.sensors).not.toContain('ph')
    // What hald reports meanwhile carries neither.
    await hal.setPumpGuard({ dryGraceMs: 1000 })
    expect(caps().at(-1)).toEqual([])
    // A client that saw the sensor gone is told it is back.
    events.length = 0
    expect(hal.offerExternal(1, 'ph', ph(3 * MIN, 6.4), 3 * MIN)).toBe(true)
    expect(events.map(e => e.type)).toEqual(['system', 'sensor'])
    expect(caps()).toEqual([['ph']])
    // The reading that ran out doesn't count as the current one: an older but fresh one from a slower source is taken.
    expect(hal.offerExternal(2, 'ec', { ts: at(-MIN), value: 1.1, unit: 'mS/cm', quality: 'good' }, 15 * MIN)).toBe(true)
    expect(hal.snapshot().sensors.ec?.value).toBe(1.1)
    // The old timers were cleared with their readings: only the new ones run.
    events.length = 0
    now = T0 + 6 * MIN
    vi.advanceTimersByTime(3 * MIN)
    expect(caps()).toEqual([['ec']])
  })

  it('lets the unit\'s own probe win: no offer is taken, and a probe added later takes over', async () => {
    const { hal, events, mutations } = unit()
    hal.offerExternal(1, 'ph', ph(0, 9.9), 3 * MIN)
    hal.offerExternal(1, 'ec', { ts: at(0), value: 1.4, unit: 'mS/cm', quality: 'good' }, 3 * MIN)
    expect(hal.hasOwn('ph')).toBe(false)
    expect(hal.hasOwn('air_temp')).toBe(true)
    events.length = 0
    expect((await hal.addSensor('ezo_ph', 0x63)).ok).toBe(true)
    expect(hal.hasOwn('ph')).toBe(true)
    // hald's own caps event carries the probe's pH once, and the source's EC still.
    const system = events.find(e => e.type === 'system') as { system: SystemInfo }
    expect(system.system.caps.sensors.filter(id => id === 'ph' || id === 'ec')).toEqual(['ph', 'ec'])
    expect(hal.snapshot().sensors.ph?.value).toBe(6.1)
    expect(hal.snapshot().system?.caps.sensors.filter(id => id === 'ph')).toHaveLength(1)
    expect(hal.offerExternal(1, 'ph', ph(1000, 9.9), 3 * MIN)).toBe(false)
    expect(hal.snapshot().sensors.ph?.value).toBe(6.1)
    // The source's timer is gone with its reading: nothing leaves when it would have run out.
    vi.advanceTimersByTime(3 * MIN)
    expect(hal.snapshot().sensors.ph?.value).toBe(6.1)
    expect(hal.snapshot().sensors.ec).toBeUndefined()
    expect(mutations).toHaveLength(1)
    expect((await hal.removeSensor('ezo_ph', 0x63)).ok).toBe(true)
    expect(hal.hasOwn('ph')).toBe(false)
  })

  it('goes by the unit\'s readings while hald hasn\'t reported its sensors', () => {
    const snap: HalSnapshot = { system: null, online: false, sensors: { ph: ph(0, 5.5) }, actuators: {}, alerts: {}, devices: null }
    const listeners: Array<(e: HalEvent) => void> = []
    const inner = { snapshot: () => snap, subscribe: (l: (e: HalEvent) => void) => (listeners.push(l), () => undefined), close: async () => undefined } as unknown as HalClient
    const hal = new ExternalHal(inner)
    const events: HalEvent[] = []
    hal.subscribe(e => events.push(e))
    expect(hal.hasOwn('ph')).toBe(true)
    expect(hal.hasOwn('ec')).toBe(false)
    expect(hal.offerExternal(1, 'ph', ph(0), 3 * MIN)).toBe(false)
    // Without a system there are no caps to send: the reading is the only news.
    expect(hal.offerExternal(1, 'ec', { ts: at(0), value: 1.4, unit: 'mS/cm', quality: 'good' }, 3 * MIN)).toBe(true)
    expect(events.map(e => e.type)).toEqual(['sensor'])
    expect(hal.snapshot()).toMatchObject({ system: null, sensors: { ph: { value: 5.5 }, ec: { value: 1.4 } } })
    // When hald reports, its caps go out with the source's sensor added.
    const system = new SimHal({ tickMs: 0 }).snapshot().system as SystemInfo
    listeners[0]?.({ type: 'system', system })
    expect((events.at(-1) as { system: SystemInfo }).system.caps.sensors).toEqual([...system.caps.sensors, 'ec'])
    // And when the sensor leaves while hald still hasn't, there are none to send.
    const before = events.length
    const quiet = new ExternalHal(inner)
    quiet.subscribe(e => events.push(e))
    quiet.offerExternal(1, 'ec', { ts: at(0), value: 1.4, unit: 'mS/cm', quality: 'good' }, 3 * MIN)
    vi.advanceTimersByTime(3 * MIN)
    expect(events.slice(before).map(e => e.type)).toEqual(['sensor'])
    expect(quiet.snapshot().sensors.ec).toBeUndefined()
  })

  it('drops a revoked source\'s readings at once, and only its own', () => {
    const { hal, caps, mutations } = unit()
    hal.offerExternal(1, 'ph', ph(0), 3 * MIN)
    hal.offerExternal(2, 'ec', { ts: at(0), value: 1.4, unit: 'mS/cm', quality: 'good' }, 3 * MIN)
    hal.dropExternal(1)
    expect(hal.snapshot().sensors.ph).toBeUndefined()
    expect(hal.snapshot().sensors.ec).toBeDefined()
    expect(caps().at(-1)).toEqual(['ec'])
    expect(mutations).toEqual([{ kind: 'mutation', path: 'sensors' }])
    // Nothing of its to drop is no news, and its timer doesn't fire later.
    hal.dropExternal(1)
    hal.dropExternal(9)
    expect(mutations).toHaveLength(1)
    vi.advanceTimersByTime(3 * MIN - 1)
    expect(mutations).toHaveLength(1)
  })

  it('refuses to calibrate a source\'s sensor, and passes the unit\'s own on', async () => {
    const { hal } = unit()
    // Before any source has posted it, the unit answers: it has no such probe.
    expect(await hal.calibrate('ph', { point: 'mid', value: 7 })).toMatchObject({ ok: false, detail: 'no ph sensor configured' })
    hal.offerExternal(1, 'ph', ph(0), 3 * MIN)
    expect(await hal.calibrate('ph', { point: 'mid', value: 7 })).toEqual({ ts: at(0), point: 'mid', ok: false, points: null, detail: CALIBRATE_ON_DEVICE })
    expect(CALIBRATE_ON_DEVICE).toBe('calibrate it on the device')
    // Still the device's once its reading has gone stale.
    vi.advanceTimersByTime(3 * MIN)
    expect((await hal.calibrate('ph', { point: 'clear' })).detail).toBe(CALIBRATE_ON_DEVICE)
    // A probe fitted to the unit is the unit's to calibrate.
    await hal.addSensor('ezo_ph', 0x63)
    expect(await hal.calibrate('ph', { point: 'mid', value: 7 })).toMatchObject({ ok: true, points: 1 })
  })

  it('stops its timers and the hardware client when closed', async () => {
    const { sim, hal, events, mutations } = unit()
    const closed = vi.spyOn(sim, 'close')
    hal.offerExternal(1, 'ph', ph(0), 3 * MIN)
    await hal.close()
    expect(closed).toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    events.length = 0
    sim.tick(1)
    vi.advanceTimersByTime(3 * MIN)
    expect(events).toEqual([])
    expect(mutations).toEqual([])
  })
})

describe('createHal', () => {
  it('wraps the simulator so it takes external readings', async () => {
    vi.stubEnv('HAL_MQTT_URL', '')
    const hal = await createHal({ events: createEventBus() })
    try {
      expect(hal).toBeInstanceOf(ExternalHal)
      expect(hal.snapshot().system?.unitId).toBe('sim-0001')
      expect(hal.offerExternal?.(1, 'ph', { ts: new Date().toISOString(), value: 6, unit: 'pH', quality: 'good' }, 1000)).toBe(true)
    }
    finally {
      await hal.close()
      vi.unstubAllEnvs()
    }
  })
})
