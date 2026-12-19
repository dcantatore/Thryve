import { describe, expect, it } from 'vitest'
import { baselineOf, lastTopOff, median, settledAt, stepAt, type Point } from '../topOff'

const T0 = Date.parse('2026-12-18T10:00:00.000Z')
const MIN = 60_000
const iso = (ms: number) => new Date(T0 + ms).toISOString()
/** Readings `everyMs` apart from `fromMs`, one per value. */
const series = (values: number[], everyMs = MIN, fromMs = 0): Point[] => values.map((value, i) => ({ ts: iso(fromMs + i * everyMs), value }))
const flat = (value: number, n: number) => Array.from({ length: n }, () => value)
const last = (points: Point[], now = Date.parse(points.at(-1)?.ts ?? ''), calibratedAt?: string | null) => lastTopOff(points, { now, calibratedAt })

describe('median', () => {
  it('is the middle value, or the mean of the middle two', () => {
    expect(median([3])).toBe(3)
    expect(median([3, 1, 2])).toBe(2)
    expect(median([4, 1, 3, 2])).toBe(2.5)
    expect(median([10, 9, 2, 1])).toBe(5.5)
  })
})

describe('baselineOf', () => {
  it('is the five newest readings at least 90 s and at most 20 minutes older', () => {
    const pts = series([1, 2, 3, 4, 5, 6, 7, 8, 9])
    // The one a minute older is too new.
    expect(baselineOf(pts, 8).map(p => p.value)).toEqual([7, 6, 5, 4, 3])
    expect(baselineOf(pts, 2).map(p => p.value)).toEqual([1])
    expect(baselineOf(pts, 1)).toEqual([])
    expect(baselineOf(pts, 0)).toEqual([])
  })
  it('takes a reading exactly 90 s or exactly 20 minutes older, and none beyond', () => {
    const pts: Point[] = [{ ts: iso(-20 * MIN - 1), value: 9 }, { ts: iso(-20 * MIN), value: 1 }, { ts: iso(-90_000), value: 2 }, { ts: iso(-89_999), value: 3 }, { ts: iso(0), value: 4 }]
    expect(baselineOf(pts, 4).map(p => p.value)).toEqual([2, 1])
  })
  it('is empty after a silence of over 20 minutes', () => {
    expect(baselineOf([...series(flat(3, 5)), { ts: iso(30 * MIN), value: 2 }], 5)).toEqual([])
  })
})

describe('stepAt', () => {
  it('sees the tank topped off in one reading: 3.07 to 2.50 mS/cm', () => {
    const pts = series([3.07, 3.06, 3.07, 3.08, 3.07, 3.07, 2.5])
    expect(stepAt(pts, 6)).toBe(3.07)
    expect(stepAt(pts, 5)).toBeNull()
  })
  it('needs a fall of 8 % of the baseline', () => {
    expect(stepAt(series([...flat(3, 6), 2.77]), 6)).toBeNull()
    expect(stepAt(series([...flat(3, 6), 2.76]), 6)).toBe(3)
    // Exactly 8 %.
    expect(stepAt(series([...flat(2.5, 6), 2.3]), 6)).toBe(2.5)
  })
  it('needs a fall of 0.1 mS/cm where 8 % is less', () => {
    expect(stepAt(series([...flat(0.5, 6), 0.41]), 6)).toBeNull()
    expect(stepAt(series([...flat(0.5, 6), 0.4]), 6)).toBe(0.5)
    expect(stepAt(series([...flat(0.5, 6), 0.39]), 6)).toBe(0.5)
  })
  it('is never a rise', () => {
    expect(stepAt(series([...flat(2.5, 6), 3.07]), 6)).toBeNull()
  })
  it('is not a probe lifted out of the water', () => {
    expect(stepAt(series([...flat(3, 6), 0]), 6)).toBeNull()
    expect(stepAt(series([...flat(3, 6), 0.049]), 6)).toBeNull()
    expect(stepAt(series([...flat(3, 6), 0.05]), 6)).toBe(3)
  })
  it('measures from the median, so one odd reading before it changes nothing', () => {
    expect(stepAt(series([3, 3, 9, 3, 3, 3, 2.5]), 6)).toBe(3)
    expect(stepAt(series([3, 3, 0.1, 3, 3, 3, 2.9]), 6)).toBeNull()
  })
  it('has nothing to measure from without an earlier reading', () => {
    expect(stepAt(series([2.5]), 0)).toBeNull()
    expect(stepAt(series([3, 2.5]), 1)).toBeNull()
    expect(stepAt(series([3, 2.5], 90_000), 1)).toBe(3)
  })
  it('leaves a step across a calibration to the calibration', () => {
    const pts = series([...flat(3, 6), 2.5])
    expect(stepAt(pts, 6, iso(5.5 * MIN))).toBeNull()
    // Some of what it is measured from was read before it.
    expect(stepAt(pts, 6, iso(2.5 * MIN))).toBeNull()
    // Calibrated before every reading it is measured from, or never.
    expect(stepAt(pts, 6, iso(0))).toBe(3)
    expect(stepAt(pts, 6, iso(-86_400_000))).toBe(3)
    expect(stepAt(pts, 6, null)).toBe(3)
  })
})

describe('settledAt', () => {
  const at = iso(0)
  it('is the first reading 10 minutes on whose last 10 minutes are steady', () => {
    const pts = series([2.5, ...flat(2.5, 12)])
    expect(settledAt(pts, at, T0 + 12 * MIN)).toBe(iso(10 * MIN))
    expect(settledAt(pts.slice(0, 10), at, T0 + 9 * MIN)).toBeNull()
  })
  it('waits while the tank still moves, by 2 % of the median or 0.03 mS/cm', () => {
    // Mixing for six minutes: settled once the last reading over 2 % from the rest (2.75, at 3 minutes) is 10 minutes old.
    const mixing = series([2.5, 2.6, 2.7, 2.75, 2.8, 2.82, 2.83, ...flat(2.83, 14)])
    expect(settledAt(mixing, at, T0 + 20 * MIN)).toBe(iso(13 * MIN))
    expect(settledAt(mixing.slice(0, 13), at, T0 + 12 * MIN)).toBeNull()
    // A span of exactly 2 % is not yet under it.
    expect(settledAt(series([2.5, ...flat(2.5, 9), 2.55, 2.5]), at, T0 + 11 * MIN)).toBeNull()
    expect(settledAt(series([2.5, ...flat(2.5, 9), 2.549, 2.5]), at, T0 + 11 * MIN)).toBe(iso(10 * MIN))
    // Weak water: 0.03 mS/cm is more than 2 %.
    expect(settledAt(series([0.4, ...flat(0.4, 9), 0.429]), at, T0 + 10 * MIN)).toBe(iso(10 * MIN))
    expect(settledAt(series([0.4, ...flat(0.4, 9), 0.431]), at, T0 + 10 * MIN)).toBeNull()
  })
  it('gives up after 45 minutes and calls it settled then', () => {
    const restless = series(Array.from({ length: 50 }, (_, i) => (i % 2 ? 2.5 : 2.7)))
    expect(settledAt(restless, at, T0 + 44 * MIN)).toBeNull()
    expect(settledAt(restless, at, T0 + 45 * MIN)).toBe(iso(45 * MIN))
    expect(settledAt(restless, at, T0 + 3 * 60 * MIN)).toBe(iso(45 * MIN))
  })
  it('doesn\'t call one reading, or none, steady', () => {
    const quiet: Point[] = [{ ts: iso(0), value: 2.5 }, { ts: iso(15 * MIN), value: 2.5 }]
    expect(settledAt(quiet, at, T0 + 15 * MIN)).toBeNull()
    expect(settledAt([...quiet, { ts: iso(16 * MIN), value: 2.5 }], at, T0 + 16 * MIN)).toBe(iso(16 * MIN))
    expect(settledAt([{ ts: iso(0), value: 2.5 }], at, T0 + 30 * MIN)).toBeNull()
    expect(settledAt([{ ts: iso(0), value: 2.5 }], at, T0 + 45 * MIN)).toBe(iso(45 * MIN))
  })
})

describe('lastTopOff', () => {
  it('finds the step, and says it is settling until the tank has mixed', () => {
    const before = series([3.07, 3.06, 3.07, 3.08, 3.07, 3.07])
    const step = [...before, ...series([2.5, 2.52, 2.51], MIN, 6 * MIN)]
    expect(last(step)).toEqual({ at: iso(6 * MIN), before: 3.07, after: 2.51, settledAt: null })
    const settled = [...before, ...series([2.5, 2.52, ...flat(2.51, 12)], MIN, 6 * MIN)]
    expect(last(settled)).toEqual({ at: iso(6 * MIN), before: 3.07, after: 2.51, settledAt: iso(16 * MIN) })
  })
  it('never calls slow drift a top-off', () => {
    // 0.6 mS/cm down over four hours, a reading a minute.
    expect(last(series(Array.from({ length: 240 }, (_, i) => 3 - i * 0.0025)))).toBeNull()
  })
  it('never calls a pump run\'s wobble of about 1 % a top-off', () => {
    expect(last(series([...flat(3, 10), 2.97, 3.03, 2.98, 3.02, 2.97, 3.01, ...flat(3, 10)]))).toBeNull()
  })
  it('never calls a probe out of the water, or its return, a top-off', () => {
    expect(last(series([...flat(3, 10), 0, 0, 0.01, 0, 0, 3, 3, 3, ...flat(3, 10)]))).toBeNull()
  })
  it('never calls a calibration a top-off', () => {
    const pts = series([...flat(3, 10), ...flat(2.5, 20)])
    expect(last(pts, undefined, iso(9.5 * MIN))).toBeNull()
    expect(last(pts)?.at).toBe(iso(10 * MIN))
  })
  it('sees a gradual pour, read every 10 s, as one top-off from where it began', () => {
    // 3.07 to 2.50 over three minutes, then mixed.
    const pour = Array.from({ length: 18 }, (_, i) => Math.round((3.07 - (i + 1) * (0.57 / 18)) * 1000) / 1000)
    const pts = [...series(flat(3.07, 60), 10_000), ...series([...pour, ...flat(2.5, 90)], 10_000, 600_000)]
    const found = last(pts)
    // The first reading 8 % under what the tank read before the pour.
    expect(found?.before).toBe(3.07)
    expect(found?.at).toBe(iso(600_000 + 7 * 10_000))
    expect(pts.find(p => p.ts === found?.at)?.value).toBeLessThanOrEqual(3.07 * 0.92)
    expect(found?.after).toBe(2.5)
    // Settled once the pour's last reading over 2 % from where it ended (2.563, its 16th) is 10 minutes old.
    expect(found?.settledAt).toBe(iso(600_000 + 15 * 10_000 + 10 * MIN))
    // Mid-pour it is already one, and still settling.
    expect(last(pts.slice(0, 60 + 12))).toMatchObject({ at: found?.at, settledAt: null })
  })
  it('measures a second top-off from where the first settled', () => {
    const pts = series([...flat(3, 6), ...flat(2.5, 30), ...flat(2.1, 3)])
    expect(last(pts)).toEqual({ at: iso(36 * MIN), before: 2.5, after: 2.1, settledAt: null })
    expect(last(pts.slice(0, 30))).toEqual({ at: iso(6 * MIN), before: 3, after: 2.5, settledAt: iso(16 * MIN) })
  })
  it('gives up on a tank that never steadies after 45 minutes, and reads on from there', () => {
    const restless = Array.from({ length: 60 }, (_, i) => (i % 2 ? 2.4 : 2.6))
    const pts = series([...flat(3, 6), ...restless])
    expect(last(pts.slice(0, 40))).toMatchObject({ at: iso(6 * MIN), settledAt: null })
    expect(last(pts)).toMatchObject({ at: iso(6 * MIN), before: 3, settledAt: iso(51 * MIN) })
    // With nothing read since, the clock alone settles it.
    expect(last(pts.slice(0, 8), T0 + 51 * MIN)).toMatchObject({ settledAt: iso(51 * MIN), after: 2.4 })
  })
  it('is null with nothing to read', () => {
    expect(last([], T0)).toBeNull()
    expect(last(series([3]))).toBeNull()
  })
})
