import { describe, expect, it } from 'vitest'
import { createApp } from '../../../server/app'
import { SimHal } from '../../hardware/sim'
import { createEventBus } from '../../lib/eventBus'
import { createCore } from '../../server/bootstrap'
import { openApiDocument } from '../../server/openapi'
import { appRouter } from '../../server/routers/app'
import { createCallerFactory } from '../../server/trpc'
import { MemoryStore } from '../../store/memory'
import { SqliteStore } from '../../store/sqlite'
import type { ActuatorEvent, Store } from '../../store/types'
import { eventsBetween, intervals, MAX_EVENTS, MAX_ROWS, MAX_SPAN_DAYS, mergeSteps, parseEventsQuery, runsFromSamples, type EventsReply } from '../events'

const T0 = Date.parse('2026-12-18T06:00:00.000Z')
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const at = (ms: number) => new Date(T0 + ms).toISOString()
const light = (ms: number, level: number | null): ActuatorEvent => ({ ts: at(ms), actuator: 'light', level })
const pump = (ms: number, level: number | null): ActuatorEvent => ({ ts: at(ms), actuator: 'pump', level })

describe('intervals', () => {
  it('opens at a level, ends at off, and is still going with nothing after', () => {
    expect(intervals('light', [light(0, 0), light(HOUR, 80), light(5 * HOUR, 0), light(20 * HOUR, 100)])).toEqual([
      { kind: 'light', start: at(HOUR), end: at(5 * HOUR), level: 0.8 },
      { kind: 'light', start: at(20 * HOUR), end: null, level: 1 },
    ])
    expect(intervals('light', [])).toEqual([])
    expect(intervals('light', [light(0, 0)])).toEqual([])
  })

  it('ends one event and starts the next at a brightness change', () => {
    expect(intervals('light', [light(0, 30), light(HOUR, 100), light(2 * HOUR, 33.3), light(3 * HOUR, 0)])).toEqual([
      { kind: 'light', start: at(0), end: at(HOUR), level: 0.3 },
      { kind: 'light', start: at(HOUR), end: at(2 * HOUR), level: 1 },
      { kind: 'light', start: at(2 * HOUR), end: at(3 * HOUR), level: 0.333 },
    ])
  })

  it('ends at the row where core stopped knowing, and never stretches across the gap', () => {
    // On, core stops at 2h, back at 9h with the light on again: two events and nothing between.
    expect(intervals('light', [light(0, 80), light(2 * HOUR, null), light(9 * HOUR, 80), light(10 * HOUR, 0)])).toEqual([
      { kind: 'light', start: at(0), end: at(2 * HOUR), level: 0.8 },
      { kind: 'light', start: at(9 * HOUR), end: at(10 * HOUR), level: 0.8 },
    ])
    // A missing "off": the next "on" closes what was open, so one kind's events never overlap.
    expect(intervals('pump', [pump(0, 100), pump(HOUR, 100), pump(HOUR + 5 * MIN, 0)])).toEqual([
      { kind: 'pump', start: at(0), end: at(HOUR) },
      { kind: 'pump', start: at(HOUR), end: at(HOUR + 5 * MIN) },
    ])
    // Ended in the instant it began (a power cut with no telemetry since): no event.
    expect(intervals('light', [light(0, 80), light(0, null)])).toEqual([])
  })

  it('gives the pump no level', () => {
    expect(intervals('pump', [pump(0, 100), pump(5 * MIN, 0)])).toEqual([{ kind: 'pump', start: at(0), end: at(5 * MIN) }])
  })
})

describe('mergeSteps', () => {
  it('joins events that follow without a break at their mean level, and leaves a gap a gap', () => {
    const e = (start: number, end: number | null, level: number) => ({ kind: 'light', start: at(start), end: end === null ? null : at(end), level })
    expect(mergeSteps([e(0, HOUR, 0.2), e(HOUR, 4 * HOUR, 1), e(5 * HOUR, 6 * HOUR, 0.5), e(6 * HOUR, null, 0.9)])).toEqual([
      e(0, 4 * HOUR, 0.8),
      // Still going: its level so far is the part that has an end.
      e(5 * HOUR, null, 0.5),
    ])
    expect(mergeSteps([e(0, null, 0.4)])).toEqual([e(0, null, 0.4)])
    expect(mergeSteps([])).toEqual([])
  })
})

describe('runsFromSamples', () => {
  it('joins samples a minute apart into a run that ends a sample after its last', () => {
    const t = (min: number) => T0 + min * MIN
    expect(runsFromSamples([t(0), t(1), t(2), t(3), t(4), t(60), t(61), t(200)])).toEqual([
      { kind: 'pump', start: at(0), end: at(5 * MIN) },
      { kind: 'pump', start: at(60 * MIN), end: at(62 * MIN) },
      { kind: 'pump', start: at(200 * MIN), end: at(201 * MIN) },
    ])
    expect(runsFromSamples([])).toEqual([])
    // A late sample (150 s) is the same run; later than that is another.
    expect(runsFromSamples([T0, T0 + 150_000, T0 + 301_000])).toHaveLength(2)
  })
})

describe('parseEventsQuery', () => {
  const from = at(0)
  const to = at(DAY)
  it('takes a window with offsets and the kinds it has', () => {
    expect(parseEventsQuery({ from, to })).toEqual({ from: new Date(from), to: new Date(to), kinds: ['light', 'pump', 'top-up'] })
    expect(parseEventsQuery({ from: '2026-12-18T08:00:00+02:00', to: '2026-12-18T07:00:00Z' })).toMatchObject({ from: new Date(T0) })
    expect(parseEventsQuery({ from, to, kinds: 'pump' })).toMatchObject({ kinds: ['pump'] })
    // In the server's order whatever order they were asked in; unknown ones answer nothing.
    expect(parseEventsQuery({ from, to, kinds: 'top-up,pump, dose,light' })).toMatchObject({ kinds: ['light', 'pump', 'top-up'] })
    expect(parseEventsQuery({ from, to, kinds: 'dose' })).toMatchObject({ kinds: [] })
    // Empty is the same as left out.
    expect(parseEventsQuery({ from, to, kinds: '' })).toMatchObject({ kinds: ['light', 'pump', 'top-up'] })
    expect(parseEventsQuery({ from, to, kinds: ' , ' })).toMatchObject({ kinds: ['light', 'pump', 'top-up'] })
  })

  it('says what is wrong with a window', () => {
    expect(parseEventsQuery({ to })).toMatch(/from and to are required/)
    expect(parseEventsQuery({ from })).toMatch(/from and to are required/)
    expect(parseEventsQuery({ from: '2026-12-18T06:00:00', to })).toMatch(/^from must be an RFC 3339 time with an offset/)
    expect(parseEventsQuery({ from, to: 'tomorrow' })).toMatch(/^to must be an RFC 3339 time with an offset/)
    expect(parseEventsQuery({ from, to: from })).toBe('from must be before to')
    expect(parseEventsQuery({ from: to, to: from })).toBe('from must be before to')
    expect(parseEventsQuery({ from, to: at(MAX_SPAN_DAYS * DAY) })).toMatchObject({ kinds: ['light', 'pump', 'top-up'] })
    expect(parseEventsQuery({ from, to: at(MAX_SPAN_DAYS * DAY + 1000) })).toBe('the window is over 400 days; ask for less')
  })
})

for (const [name, make] of [['MemoryStore', () => new MemoryStore()], ['SqliteStore', () => new SqliteStore({ url: ':memory:' })]] as Array<[string, () => Store]>) {
  describe(`eventsBetween on ${name}`, () => {
    const now = () => new Date(T0 + 2 * DAY)
    const all = (store: Store, from: number, to: number, kinds: Array<'light' | 'pump' | 'top-up'> = ['light', 'pump']) => eventsBetween({ store, now }, { from: new Date(T0 + from), to: new Date(T0 + to), kinds })
    /** A sample a minute of pump current: 1 A through each run, 0 otherwise. */
    const current = (store: Store, from: number, to: number, runs: Array<[number, number]>) => {
      for (let t = from; t < to; t += MIN) store.telemetry.add([{ ts: at(t + 20_000), sensor: 'pump_a', value: runs.some(([a, b]) => t + 20_000 >= a && t + 20_000 < b) ? 1 : 0.01 }])
    }

    it('answers the tank log\'s top-offs as instants, saying which a sensor saw and which someone logged', async () => {
      const store = make()
      const topOff = (ms: number, source: 'user' | 'agent' | 'sensor', kind: 'top_off' | 'refresh' | 'feed' = 'top_off') => store.tankActions.add({ ts: at(ms), kind, amount: null, unit: null, product: null, note: '', source }, at(ms))
      topOff(-MIN, 'user')
      topOff(0, 'sensor')
      topOff(2 * HOUR, 'user')
      topOff(3 * HOUR, 'agent')
      // Other things done to the tank aren't top-offs, and the window's end is outside it.
      topOff(4 * HOUR, 'user', 'refresh')
      topOff(5 * HOUR, 'user', 'feed')
      topOff(DAY, 'sensor')
      store.actuatorEvents.add(pump(2 * HOUR, 100))
      store.actuatorEvents.add(pump(2 * HOUR + 5 * MIN, 0))
      expect(await all(store, 0, DAY, ['pump', 'top-up'])).toEqual({
        from: at(0),
        to: at(DAY),
        kinds: ['pump', 'top-up'],
        events: [
          // One at the window's first instant is in it.
          { kind: 'top-up', start: at(0), end: at(0), label: 'detected' },
          { kind: 'pump', start: at(2 * HOUR), end: at(2 * HOUR + 5 * MIN) },
          { kind: 'top-up', start: at(2 * HOUR), end: at(2 * HOUR), label: 'logged' },
          { kind: 'top-up', start: at(3 * HOUR), end: at(3 * HOUR), label: 'logged' },
        ],
        truncated: false,
      })
      expect((await all(store, DAY, 2 * DAY, ['top-up'])).events).toEqual([{ kind: 'top-up', start: at(DAY), end: at(DAY), label: 'detected' }])
      expect((await all(store, 0, DAY)).events.map(e => e.kind)).toEqual(['pump'])
      expect((await all(store, 0, DAY, ['top-up'])).truncated).toBe(false)
    })

    it('answers events that overlap the window with their own bounds, by start and then kind', async () => {
      const store = make()
      for (const e of [light(-DAY, 0), light(-2 * HOUR, 80), light(4 * HOUR, 0), light(20 * HOUR, 100), pump(-DAY, 0), pump(-2 * HOUR, 100), pump(-2 * HOUR + 5 * MIN, 0), pump(HOUR, 100), pump(HOUR + 5 * MIN, 0), pump(20 * HOUR, 100)]) store.actuatorEvents.add(e)
      // Some stored, some still held.
      store.telemetry.flush()
      store.actuatorEvents.add(pump(20 * HOUR + 5 * MIN, 0))
      const r = await all(store, 0, DAY)
      expect(r).toEqual({
        from: at(0),
        to: at(DAY),
        kinds: ['light', 'pump'],
        events: [
          // Began before the window: not clipped to it.
          { kind: 'light', start: at(-2 * HOUR), end: at(4 * HOUR), level: 0.8 },
          { kind: 'pump', start: at(HOUR), end: at(HOUR + 5 * MIN) },
          // The same start: light before pump.
          { kind: 'light', start: at(20 * HOUR), end: null, level: 1 },
          { kind: 'pump', start: at(20 * HOUR), end: at(20 * HOUR + 5 * MIN) },
        ],
        truncated: false,
      })
      expect((await all(store, 0, DAY, ['pump'])).events.map(e => e.kind)).toEqual(['pump', 'pump'])
      expect(await all(store, 0, DAY, [])).toMatchObject({ kinds: [], events: [] })
      // [from, to): one that ends where the window starts, or starts where it ends, is outside.
      expect((await all(store, 4 * HOUR, 20 * HOUR)).events).toEqual([])
      // An earlier window ends on the row after it, not on "still going".
      expect((await all(store, -3 * HOUR, 0)).events).toEqual([
        { kind: 'light', start: at(-2 * HOUR), end: at(4 * HOUR), level: 0.8 },
        { kind: 'pump', start: at(-2 * HOUR), end: at(-2 * HOUR + 5 * MIN) },
      ])
      store.close()
    })

    it('has no light before its record begins, and reads earlier pump runs from the pump\'s current', async () => {
      const store = make()
      // Two runs sampled before recording began at 12h, the second still under way then; one recorded after.
      current(store, -DAY, 12 * HOUR, [[2 * HOUR, 2 * HOUR + 5 * MIN], [12 * HOUR - 2 * MIN, 12 * HOUR + 3 * MIN]])
      current(store, 12 * HOUR, DAY, [[12 * HOUR, 12 * HOUR + 3 * MIN], [18 * HOUR, 18 * HOUR + 5 * MIN]])
      store.telemetry.flush()
      for (const e of [light(12 * HOUR, 80), pump(12 * HOUR, 100), pump(12 * HOUR + 3 * MIN, 0), pump(18 * HOUR, 100), pump(18 * HOUR + 5 * MIN, 0)]) store.actuatorEvents.add(e)
      const r = await all(store, 0, DAY)
      expect(r.truncated).toBe(false)
      expect(r.events).toEqual([
        // To the minute: the first sample that saw it, to a minute after the last.
        { kind: 'pump', start: at(2 * HOUR + 20_000), end: at(2 * HOUR + 5 * MIN + 20_000) },
        // The sampled run stops where the record takes over.
        { kind: 'pump', start: at(12 * HOUR - 2 * MIN + 20_000), end: at(12 * HOUR) },
        { kind: 'light', start: at(12 * HOUR), end: null, level: 0.8 },
        { kind: 'pump', start: at(12 * HOUR), end: at(12 * HOUR + 3 * MIN) },
        // Recorded: the samples of this run are not read as a second one.
        { kind: 'pump', start: at(18 * HOUR), end: at(18 * HOUR + 5 * MIN) },
      ])
      store.close()
    })

    it('with no record at all, answers pump runs from telemetry and no light', async () => {
      const store = make()
      current(store, 0, 6 * HOUR, [[HOUR, HOUR + 5 * MIN]])
      const r = await all(store, 0, DAY)
      expect(r.events).toEqual([{ kind: 'pump', start: at(HOUR + 20_000), end: at(HOUR + 5 * MIN + 20_000) }])
      expect(r.kinds).toEqual(['light', 'pump'])
      store.close()
    })

    it('reads a long window of telemetry in slices, joining a run that crosses two and stopping where rows were thinned', async () => {
      const store = make()
      const late = () => new Date(T0 + 31 * DAY)
      // A run across the boundary between two 2-day slices of a 30-day window ending at 30 d.
      const boundary = 30 * DAY - 6 * DAY
      for (const [a, b] of [[DAY, DAY + 5 * MIN], [boundary - 2 * MIN, boundary + 3 * MIN], [29 * DAY, 29 * DAY + 5 * MIN]] as Array<[number, number]>) current(store, a - 10 * MIN, b + 10 * MIN, [[a, b]])
      // Older than the 90 days kept a row a minute: not read.
      current(store, -80 * DAY, -80 * DAY + 10 * MIN, [[-80 * DAY, -80 * DAY + 5 * MIN]])
      store.telemetry.flush()
      const r = await eventsBetween({ store, now: late }, { from: new Date(T0), to: new Date(T0 + 30 * DAY), kinds: ['pump'] })
      expect(r.events).toEqual([
        { kind: 'pump', start: at(DAY + 20_000), end: at(DAY + 5 * MIN + 20_000) },
        { kind: 'pump', start: at(boundary - 2 * MIN + 20_000), end: at(boundary + 3 * MIN + 20_000) },
        { kind: 'pump', start: at(29 * DAY + 20_000), end: at(29 * DAY + 5 * MIN + 20_000) },
      ])
      const old = await eventsBetween({ store, now: late }, { from: new Date(T0 - 100 * DAY), to: new Date(T0), kinds: ['pump'] })
      expect(old.events).toEqual([])
      store.close()
    })

    it('drops the oldest past the cap and says so', async () => {
      const store = make()
      // MAX_EVENTS + 5 separate minutes of light, and one from before the window.
      store.actuatorEvents.add(light(-HOUR, 50))
      for (let i = 0; i < MAX_EVENTS + 5; i++) {
        store.actuatorEvents.add(light(i * 2 * MIN, 90))
        store.actuatorEvents.add(light(i * 2 * MIN + MIN, 0))
      }
      store.telemetry.flush()
      const r = await all(store, 0, 5 * DAY, ['light'])
      expect(r.truncated).toBe(true)
      expect(r.events).toHaveLength(MAX_EVENTS)
      expect(r.events[0]).toEqual({ kind: 'light', start: at(5 * 2 * MIN), end: at(5 * 2 * MIN + MIN), level: 0.9 })
      expect(r.events.at(-1)).toEqual({ kind: 'light', start: at((MAX_EVENTS + 4) * 2 * MIN), end: at((MAX_EVENTS + 4) * 2 * MIN + MIN), level: 0.9 })
      // Light and pump together past the cap: still the newest, in order.
      for (let i = 0; i < 20; i++) store.actuatorEvents.add(pump(i * 10 * MIN + (i % 2 ? 5 * MIN : 0), i % 2 ? 0 : 100))
      const both = await all(store, 0, 5 * DAY)
      expect(both.truncated).toBe(true)
      expect(both.events).toHaveLength(MAX_EVENTS)
      expect(both.events.map(e => e.start)).toEqual([...both.events.map(e => e.start)].sort())
      // Under the cap nothing is dropped.
      expect((await all(store, 0, 10 * MIN, ['light'])).truncated).toBe(false)
      store.close()
    })

    it('reads no more than MAX_ROWS of an actuator, and no more than MAX_EVENTS runs from telemetry', async () => {
      const store = make()
      // On and off every two minutes for 30 days: more rows than one reply reads.
      store.actuatorEvents.add(pump(-DAY, 100))
      for (let i = 0; i < 30 * 24 * 30; i++) store.actuatorEvents.add(pump(i * 2 * MIN, i % 2 ? 0 : 100))
      store.telemetry.flush()
      const late = () => new Date(T0 + 31 * DAY)
      const r = await eventsBetween({ store, now: late }, { from: new Date(T0), to: new Date(T0 + 30 * DAY), kinds: ['pump'] })
      expect(r.truncated).toBe(true)
      expect(r.events).toHaveLength(MAX_EVENTS)
      // The newest are kept, and the row from before the window opens nothing.
      expect(r.events.at(-1)).toEqual({ kind: 'pump', start: at((30 * 24 * 30 - 2) * 2 * MIN), end: at((30 * 24 * 30 - 1) * 2 * MIN) })
      expect(MAX_ROWS).toBeLessThan(30 * 24 * 30)

      const sampled = make()
      // A one-minute run every 10 minutes for 15 days, on no record: 2,160 runs.
      for (let i = 0; i < 15 * 144; i++) sampled.telemetry.add([{ ts: at(i * 10 * MIN), sensor: 'pump_a', value: 1 }])
      sampled.telemetry.flush()
      const s = await eventsBetween({ store: sampled, now: late }, { from: new Date(T0), to: new Date(T0 + 30 * DAY), kinds: ['pump'] })
      expect(s.truncated).toBe(true)
      expect(s.events).toHaveLength(MAX_EVENTS)
      expect(s.events.at(-1)).toEqual({ kind: 'pump', start: at((15 * 144 - 1) * 10 * MIN), end: at((15 * 144 - 1) * 10 * MIN + MIN) })
      store.close()
      sampled.close()
    })

    it('over the cap, merges the light\'s brightness steps before it drops anything', async () => {
      const store = make()
      // 60 days of a light that steps up through 20 levels, holds, and steps down: 41 events a day.
      for (let day = 0; day < 60; day++) {
        for (let i = 1; i <= 20; i++) store.actuatorEvents.add(light(day * DAY + i * MIN, i * 5))
        for (let i = 19; i >= 0; i--) store.actuatorEvents.add(light(day * DAY + 10 * HOUR + (20 - i) * MIN, i * 5))
        store.actuatorEvents.add(pump(day * DAY + HOUR, 100))
        store.actuatorEvents.add(pump(day * DAY + HOUR + 5 * MIN, 0))
      }
      store.telemetry.flush()
      // A window that fits is answered step by step.
      const week = await all(store, 0, 7 * DAY)
      expect(week.events.filter(e => e.kind === 'light')).toHaveLength(7 * 39)
      expect(week.events[0]).toEqual({ kind: 'light', start: at(MIN), end: at(2 * MIN), level: 0.05 })
      // 60 days is 2,460: each day's light becomes one event, and nothing is dropped.
      const r = await all(store, 0, 60 * DAY)
      expect(r.truncated).toBe(false)
      expect(r.events).toHaveLength(120)
      expect(r.events[0]).toEqual({ kind: 'light', start: at(MIN), end: at(10 * HOUR + 20 * MIN), level: 0.969 })
      expect(r.events[1]).toEqual({ kind: 'pump', start: at(HOUR), end: at(HOUR + 5 * MIN) })
      store.close()
    })
  })
}

describe('GET /api/events', () => {
  function unit(o: { clockTrusted?: () => boolean } = {}) {
    const store = new MemoryStore()
    const events = createEventBus()
    const hal = new SimHal({ tickMs: 0 })
    const core = createCore({ hal, store, events, version: 'test', now: () => new Date(T0 + DAY), clockTrusted: o.clockTrusted })
    const { app } = createApp({ ctx: core.ctx })
    const c = createCallerFactory(appRouter)(core.ctx)
    const get = (token: string | null, query: string, headers: Record<string, string> = {}) => app.request(`/api/events${query}`, { headers: { 'x-forwarded-for': '10.0.0.9', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } })
    const window = `?from=${encodeURIComponent(at(0))}&to=${encodeURIComponent(at(DAY))}`
    return { store, core, app, c, get, window }
  }
  const seeded = async () => {
    const u = unit()
    const { token, source } = await u.c.externalSources.create({ name: 'pH box' })
    for (const e of [light(-HOUR, 80), light(2 * HOUR, null), light(3 * HOUR, 80), light(8 * HOUR, 100), pump(HOUR, 100), pump(HOUR + 5 * MIN, 0), pump(8 * HOUR, 100), pump(8 * HOUR + 5 * MIN, 0)]) u.store.actuatorEvents.add(e)
    return { ...u, token, id: source.id }
  }

  it('answers the contract\'s shape to a source\'s token', async () => {
    const u = await seeded()
    const r = await u.get(u.token, u.window)
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toMatch(/application\/json/)
    expect(await r.json()).toEqual({
      from: at(0),
      to: at(DAY),
      kinds: ['light', 'pump', 'top-up'],
      events: [
        // Ended where core stopped knowing at 2h; seen on again at 3h.
        { kind: 'light', start: at(-HOUR), end: at(2 * HOUR), level: 0.8 },
        { kind: 'pump', start: at(HOUR), end: at(HOUR + 5 * MIN) },
        { kind: 'light', start: at(3 * HOUR), end: at(8 * HOUR), level: 0.8 },
        { kind: 'light', start: at(8 * HOUR), end: null, level: 1 },
        { kind: 'pump', start: at(8 * HOUR), end: at(8 * HOUR + 5 * MIN) },
      ],
      truncated: false,
    })
    await u.core.stop()
  })

  it('filters by kinds, and takes an unknown kind as nothing', async () => {
    const u = await seeded()
    const pumps = await (await u.get(u.token, `${u.window}&kinds=pump`)).json() as EventsReply
    expect(pumps.kinds).toEqual(['pump'])
    expect(pumps.events.map(e => e.kind)).toEqual(['pump', 'pump'])
    const mixed = await (await u.get(u.token, `${u.window}&kinds=dose,light`)).json() as EventsReply
    expect(mixed.kinds).toEqual(['light'])
    expect(mixed.events).toHaveLength(3)
    u.store.tankActions.add({ ts: at(6 * HOUR), kind: 'top_off', amount: null, unit: null, product: null, note: 'EC 3.07 → 2.50 mS/cm', source: 'sensor' }, at(6 * HOUR))
    const topUps = await (await u.get(u.token, `${u.window}&kinds=top-up`)).json() as EventsReply
    expect(topUps).toMatchObject({ kinds: ['top-up'], events: [{ kind: 'top-up', start: at(6 * HOUR), end: at(6 * HOUR), label: 'detected' }] })
    const unknown = await u.get(u.token, `${u.window}&kinds=dose,drain`)
    expect(unknown.status).toBe(200)
    expect(await unknown.json()).toEqual({ from: at(0), to: at(DAY), kinds: [], events: [], truncated: false })
    await u.core.stop()
  })

  it('refuses a missing, unknown or revoked token, an API key, and a token in the query', async () => {
    const u = await seeded()
    u.store.settings.update({ apiKey: 'api' })
    for (const r of [await u.get(null, u.window), await u.get('spsrc_nope', u.window), await u.get(null, u.window, { 'x-api-key': 'api' }), await u.get(null, `${u.window}&token=${u.token}`)]) {
      expect(r.status).toBe(401)
      expect(await r.json()).toEqual({ error: 'unauthorized' })
    }
    // The source's token is enough where an API key is set: it is this route's own.
    expect((await u.get(u.token, u.window)).status).toBe(200)
    await u.c.externalSources.revoke({ id: u.id })
    expect((await u.get(u.token, u.window)).status).toBe(401)
    await u.core.stop()
  })

  it('answers 400 for a bad window, after checking the token', async () => {
    const u = await seeded()
    const q = (from: string, to: string) => `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`
    for (const [query, error] of [
      ['', /from and to are required/],
      [`?from=${encodeURIComponent(at(0))}`, /from and to are required/],
      [q('yesterday', at(DAY)), /from must be an RFC 3339 time/],
      [q(at(0), '2026-12-19T06:00:00'), /to must be an RFC 3339 time/],
      [q(at(DAY), at(0)), /from must be before to/],
      [q(at(0), at(401 * DAY)), /over 400 days/],
    ] as Array<[string, RegExp]>) {
      const r = await u.get(u.token, query)
      expect(r.status).toBe(400)
      expect((await r.json() as { error: string }).error).toMatch(error)
    }
    expect((await u.get(null, '')).status).toBe(401)
    expect((await u.get(u.token, q(at(0), at(400 * DAY)))).status).toBe(200)
    await u.core.stop()
  })

  it('answers 503 while the unit\'s clock isn\'t set, and sends no CORS headers', async () => {
    let trusted = false
    const u = unit({ clockTrusted: () => trusted })
    const { token } = await u.c.externalSources.create({ name: 'pH box' })
    const early = await u.get(token, u.window)
    expect(early.status).toBe(503)
    expect((await early.json() as { error: string }).error).toMatch(/clock isn't set yet/)
    // The token is still checked first.
    expect((await u.get('spsrc_nope', u.window)).status).toBe(401)
    trusted = true
    const ok = await u.get(token, u.window, { origin: 'http://evil.example' })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('access-control-allow-origin')).toBeNull()
    await u.core.stop()
  })

  it('serves core\'s own charts the same intervals over tRPC, with when the light\'s record begins', async () => {
    const u = await seeded()
    const r = await u.c.telemetry.events({ hours: 24 })
    expect(r).toMatchObject({ from: at(0), to: at(DAY), truncated: false, lightSince: at(-HOUR) })
    expect(r.events).toEqual((await (await u.get(u.token, u.window)).json() as EventsReply).events)
    const fresh = unit()
    expect(await fresh.c.telemetry.events({ hours: 6 })).toMatchObject({ events: [], lightSince: null })
    await u.core.stop()
    await fresh.core.stop()
  })
})

describe('the OpenAPI document', () => {
  it('lists GET /events with its query, answers and the source token', () => {
    const doc = openApiDocument('http://localhost:3000/api')
    const get = doc.paths?.['/events']?.get
    expect(get).toMatchObject({ operationId: 'events-get', tags: ['sensors'], security: [{ SourceToken: [] }] })
    expect(get?.parameters).toMatchObject([{ name: 'from', in: 'query', required: true, schema: { type: 'string', format: 'date-time' } }, { name: 'to', in: 'query', required: true }, { name: 'kinds', in: 'query', required: false, schema: { type: 'string' } }])
    expect(Object.keys(get?.responses ?? {})).toEqual(['200', '400', '401', '503'])
    expect(get?.responses?.['200']).toMatchObject({ content: { 'application/json': { schema: { required: ['from', 'to', 'kinds', 'events', 'truncated'], properties: { events: { items: { required: ['kind', 'start', 'end'], properties: { end: { type: ['string', 'null'] }, level: { type: 'number', minimum: 0, maximum: 1 } } } } } } } } })
    // The route beside it is still there.
    expect(doc.paths?.['/readings']?.post).toBeDefined()
  })
})
