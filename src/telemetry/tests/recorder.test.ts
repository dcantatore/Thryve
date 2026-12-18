import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEventBus } from '../../lib/eventBus'
import { MemoryStore } from '../../store/memory'
import { LEVEL_SETTLE_MS, LIGHT_HOURS_KEY, Recorder } from '../recorder'

describe('Recorder', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('downsamples telemetry per sensor', () => {
    const store = new MemoryStore()
    let t = 0
    const r = new Recorder({ store, events: createEventBus(), sampleIntervalS: 60, now: () => new Date(t) })
    for (let i = 0; i < 10; i++) {
      t = i * 10_000
      r.onHal({ type: 'sensor', id: 'air_temp', reading: { ts: new Date(t).toISOString(), value: 20 + i, unit: '°C', quality: 'good' } })
    }
    expect(store.telemetry.range('air_temp', '1970-01-01T00:00:00.000Z', '1970-01-02T00:00:00.000Z')).toHaveLength(2)
  })

  it('mirrors HAL alerts and actuator faults into the store', () => {
    const store = new MemoryStore()
    const r = new Recorder({ store, events: createEventBus() })
    r.onHal({ type: 'alert', alert: { kind: 'water_low', active: true, ts: 't', detail: 'low' } })
    r.onHal({ type: 'actuator', id: 'pump', state: { on: false, level: 0, since: 't', fault: 'dry-run', remainingS: null } })
    expect(store.alerts.list({ activeOnly: true }).map(a => a.kind).sort()).toEqual(['pump_fault', 'water_low'])
    r.onHal({ type: 'alert', alert: { kind: 'water_low', active: false, ts: 't2', detail: '' } })
    r.onHal({ type: 'actuator', id: 'pump', state: { on: false, level: 0, since: 't', fault: null, remainingS: null } })
    expect(store.alerts.list({ activeOnly: true })).toHaveLength(0)
    r.onHal({ type: 'availability', online: false })
    expect(store.alerts.list({ activeOnly: true })[0]?.kind).toBe('hal_offline')
  })

  it('hands HAL alert details over as live, so a changing reading never touches the row', () => {
    const store = new MemoryStore()
    const raise = vi.spyOn(store.alerts, 'raise')
    const r = new Recorder({ store, events: createEventBus() })
    r.onHal({ type: 'alert', alert: { kind: 'water_low', active: true, ts: 't', detail: 'water distance 151.4 cm' } })
    expect(raise).toHaveBeenCalledWith('water_low', 'water distance 151.4 cm', 't', { live: true })
  })

  it('flushes telemetry on the interval from settings, and stops when stopped', () => {
    vi.useFakeTimers()
    const store = new MemoryStore()
    const events = createEventBus()
    const flush = vi.spyOn(store.telemetry, 'flush')
    const r = new Recorder({ store, events })
    r.start()
    flush.mockClear()
    vi.advanceTimersByTime(4 * 60_000)
    expect(flush).not.toHaveBeenCalled()
    vi.advanceTimersByTime(60_000)
    expect(flush).toHaveBeenCalledTimes(1)
    r.stop()
    vi.advanceTimersByTime(60 * 60_000)
    expect(flush).toHaveBeenCalledTimes(1)
  })

  it('picks up a changed flush interval, flushing first so nothing waits longer than it should', () => {
    vi.useFakeTimers()
    const store = new MemoryStore()
    const events = createEventBus()
    const flush = vi.spyOn(store.telemetry, 'flush')
    const r = new Recorder({ store, events })
    r.start()
    flush.mockClear()
    events.emit({ kind: 'mutation', path: 'alerts' })
    events.emit({ kind: 'schedule', action: 'changed', id: 'x' })
    expect(flush).not.toHaveBeenCalled()
    store.settings.update({ telemetryFlushMin: 1 })
    events.emit({ kind: 'mutation', path: 'settings' })
    expect(flush).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(60_000)
    expect(flush).toHaveBeenCalledTimes(2)
    r.stop()
  })

  it('leaves doser faults to the HAL dose_fault alert', () => {
    const store = new MemoryStore()
    const r = new Recorder({ store, events: createEventBus() })
    r.onHal({ type: 'actuator', id: 'dose_1', state: { on: false, level: 0, since: 't', fault: 'lockout', remainingS: null } })
    r.onHal({ type: 'alert', alert: { kind: 'dose_fault', active: true, ts: 't', detail: 'dose_1: lockout' } })
    expect(store.alerts.list({ activeOnly: true }).map(a => a.kind)).toEqual(['dose_fault'])
  })

  it('accumulates light hours across on/off', () => {
    const store = new MemoryStore()
    let t = 0
    const r = new Recorder({ store, events: createEventBus(), now: () => new Date(t) })
    r.onHal({ type: 'actuator', id: 'light', state: { on: true, level: 50, since: 't', fault: null, remainingS: null } })
    t = 2 * 3_600_000
    r.onHal({ type: 'actuator', id: 'light', state: { on: false, level: 0, since: 't', fault: null, remainingS: null } })
    expect(store.counters.get(LIGHT_HOURS_KEY)).toBe(2)
    r.onHal({ type: 'actuator', id: 'light', state: { on: true, level: 50, since: 't', fault: null, remainingS: null } })
    t = 3 * 3_600_000
    r.stop()
    expect(store.counters.get(LIGHT_HOURS_KEY)).toBe(3)
  })

  describe('the light\'s and pump\'s changes (ADR 0034)', () => {
    const T0 = Date.parse('2026-12-18T06:00:00.000Z')
    const MIN = 60_000
    const at = (ms: number) => new Date(T0 + ms).toISOString()
    function recording(store = new MemoryStore()) {
      let t = T0
      const r = new Recorder({ store, events: createEventBus(), now: () => new Date(t) })
      const state = (level: number) => ({ on: level > 0, level, since: 't', fault: null, remainingS: null })
      const light = (ms: number, level: number) => {
        t = T0 + ms
        r.onHal({ type: 'actuator', id: 'light', state: state(level) })
      }
      const pump = (ms: number, on: boolean) => {
        t = T0 + ms
        r.onHal({ type: 'actuator', id: 'pump', state: { ...state(on ? 100 : 0), remainingS: on ? 300 : null } })
      }
      const rows = (actuator: 'light' | 'pump') => store.actuatorEvents.range(actuator, at(-86_400_000), at(86_400_000), 1000).map(e => [e.ts, e.level])
      return { store, r, light, pump, rows, set: (ms: number) => (t = T0 + ms) }
    }

    it('records each turn on and off once, however often hald repeats the state', () => {
      const u = recording()
      // The first state seen is recorded even when it is off: the record begins there.
      u.light(0, 0)
      u.pump(0, false)
      u.light(MIN, 80)
      u.light(2 * MIN, 80)
      u.pump(3 * MIN, true)
      u.pump(4 * MIN, true)
      u.pump(8 * MIN, false)
      u.pump(9 * MIN, false)
      u.light(10 * MIN, 0)
      expect(u.rows('light')).toEqual([[at(0), 0], [at(MIN), 80], [at(10 * MIN), 0]])
      expect(u.rows('pump')).toEqual([[at(0), 0], [at(3 * MIN), 100], [at(8 * MIN), 0]])
    })

    it('records a ramp every 5 points, not every step, and its last step once it has held', () => {
      const u = recording()
      u.light(0, 0)
      for (let i = 1; i <= 33; i++) u.light(i * MIN, i * 3)
      u.light(34 * MIN, 100)
      // 0, then on at 3, then each time it is 5 from the last row: 9, 15, … 99.
      expect(u.rows('light').map(r => r[1])).toEqual([0, 3, 9, 15, 21, 27, 33, 39, 45, 51, 57, 63, 69, 75, 81, 87, 93, 99])
      // 100 is one point from 99: nothing until it has held for five minutes, then a row at the time it began.
      u.set(34 * MIN + LEVEL_SETTLE_MS - 1)
      u.r.flush()
      expect(u.rows('light')).toHaveLength(18)
      u.set(34 * MIN + LEVEL_SETTLE_MS)
      u.r.flush()
      expect(u.rows('light').at(-1)).toEqual([at(34 * MIN), 100])
      u.r.flush()
      expect(u.rows('light')).toHaveLength(19)
    })

    it('forgets a small change that went back before it settled', () => {
      const u = recording()
      u.light(0, 50)
      u.light(MIN, 52)
      u.light(2 * MIN, 50)
      u.set(30 * MIN)
      u.r.flush()
      expect(u.rows('light')).toEqual([[at(0), 50]])
    })

    it('ends what is on where hald goes offline, and records it again only when it is seen on', () => {
      const u = recording()
      u.light(0, 80)
      u.pump(0, false)
      u.set(10 * MIN)
      u.r.onHal({ type: 'availability', online: false })
      expect(u.rows('light')).toEqual([[at(0), 80], [at(10 * MIN), null]])
      // Nothing was on, so nothing ends.
      expect(u.rows('pump')).toEqual([[at(0), 0]])
      u.r.onHal({ type: 'availability', online: true })
      // Off after a gap is what the record already shows.
      u.light(12 * MIN, 0)
      expect(u.rows('light')).toHaveLength(2)
      u.light(15 * MIN, 80)
      expect(u.rows('light').at(-1)).toEqual([at(15 * MIN), 80])
      // Offline twice ends it once.
      u.set(20 * MIN)
      u.r.onHal({ type: 'availability', online: false })
      u.r.onHal({ type: 'availability', online: false })
      expect(u.rows('light')).toHaveLength(4)
    })

    it('ends what is on when it stops, with a small change still waiting written first', () => {
      const u = recording()
      u.r.start()
      u.light(0, 80)
      u.light(MIN, 82)
      u.pump(2 * MIN, true)
      u.set(3 * MIN)
      u.r.stop()
      expect(u.rows('light')).toEqual([[at(0), 80], [at(MIN), 82], [at(3 * MIN), null]])
      expect(u.rows('pump')).toEqual([[at(2 * MIN), 100], [at(3 * MIN), null]])
      // A recorder that never started watched nothing, and ends nothing.
      const idle = recording()
      idle.light(0, 80)
      idle.r.stop()
      expect(idle.rows('light')).toEqual([[at(0), 80]])
    })

    it('after a power cut, ends what was on at the last telemetry that reached the card', () => {
      const store = new MemoryStore()
      store.actuatorEvents.add({ ts: at(0), actuator: 'light', level: 80 })
      store.actuatorEvents.add({ ts: at(0), actuator: 'pump', level: 0 })
      // A source's reading dated ahead of the unit's clock (ADR 0033) says nothing about when core last ran.
      store.telemetry.add([{ ts: at(40 * MIN), sensor: 'air_temp', value: 20 }, { ts: at(44 * MIN), sensor: 'ph', value: 6 }])
      const u = recording(store)
      u.set(180 * MIN)
      u.r.start()
      expect(u.rows('light')).toEqual([[at(0), 80], [at(40 * MIN), null]])
      expect(u.rows('pump')).toEqual([[at(0), 0]])
      // The light is seen on again when hald reports it, not from the cut.
      u.light(181 * MIN, 80)
      expect(u.rows('light').at(-1)).toEqual([at(181 * MIN), 80])
      u.r.stop()
    })

    it('with no telemetry since, ends it at its own row; a record that already ended is left alone', () => {
      const store = new MemoryStore()
      store.actuatorEvents.add({ ts: at(0), actuator: 'light', level: 80 })
      store.actuatorEvents.add({ ts: at(0), actuator: 'pump', level: 100 })
      store.actuatorEvents.add({ ts: at(MIN), actuator: 'pump', level: null })
      store.telemetry.add([{ ts: at(-MIN), sensor: 'air_temp', value: 20 }])
      const u = recording(store)
      u.set(60 * MIN)
      u.r.start()
      expect(u.rows('light')).toEqual([[at(0), 80], [at(0), null]])
      expect(u.rows('pump')).toEqual([[at(0), 100], [at(MIN), null]])
      u.r.stop()
    })
  })
})
