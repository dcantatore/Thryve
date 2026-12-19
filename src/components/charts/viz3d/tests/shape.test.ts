import { describe, expect, it } from 'vitest'
import { binRange, DAY_POINTS, DAY_TICKS, dayIndexAfter, interpAt, lightData, normalise, ownRange, podsData, resampleArray, RIDGE_POINTS, sensorsData, tankData, todayData } from '../shape'

const NaN_ = Number.NaN

describe('resampling and ranges', () => {
  it('resamples linearly and keeps gaps', () => {
    expect(resampleArray([0, 10], 3)).toEqual([0, 5, 10])
    expect(resampleArray([], 2)).toEqual([NaN_, NaN_])
    expect(resampleArray([4], 3)).toEqual([4, 4, 4])
    expect(resampleArray([1, 2, 3], 0)).toEqual([])
    expect(resampleArray([1, 2], 1)).toEqual([1])
    // Next to a gap, a point takes its nearer neighbour; half way, the later one.
    expect(resampleArray([0, NaN_, 10], 5)).toEqual([0, NaN_, NaN_, 10, 10])
    expect(resampleArray([0, NaN_], 4)).toEqual([0, 0, NaN_, NaN_])
    expect(resampleArray([NaN_, 4], 3)).toEqual([NaN_, 4, 4])
  })

  it('bins points onto a fixed window, averaging, bridging short gaps and leaving long ones', () => {
    const pts = [{ x: 0, y: 2 }, { x: 0.2, y: 4 }, { x: 10, y: 10 }, { x: 99, y: 1 }]
    const out = binRange(pts, 0, 10, 11, 2)
    expect(out[0]).toBe(3)
    expect(out[10]).toBe(10)
    expect(out[5]).toBeNaN()
    expect(binRange([{ x: 0, y: 0 }, { x: 3, y: 3 }], 0, 10, 11, 2)).toEqual([0, 1, 2, 3, NaN_, NaN_, NaN_, NaN_, NaN_, NaN_, NaN_])
    expect(binRange([{ x: 5, y: Number.POSITIVE_INFINITY }, { x: NaN_, y: 1 }], 0, 10, 3)).toEqual([NaN_, NaN_, NaN_])
    expect(binRange([{ x: 5, y: 7 }], 0, 10, 1)).toEqual([7])
  })

  it('normalises into 0..1, clamped, a flat range to the middle', () => {
    expect(normalise([0, 5, 10, 20, NaN_], 0, 10)).toEqual([0, 0.5, 1, 1, NaN_])
    expect(normalise([3], 3, 3)).toEqual([0.5])
  })

  it('pads a series\' own range and gives a flat one room', () => {
    expect(ownRange([0, 10])).toEqual([-1, 11])
    expect(ownRange([4, 4])).toEqual([3, 5])
    expect(ownRange([NaN_])).toEqual([0, 1])
  })

  it('reads minute samples between neighbours and nothing outside them', () => {
    const s = [{ minute: 0, value: 0 }, { minute: 60, value: 60 }, { minute: 60, value: 80 }]
    expect(interpAt(s, 30)).toBe(30)
    expect(interpAt(s, 60)).toBe(60)
    expect(interpAt(s, 61)).toBeNaN()
    expect(interpAt([], 1)).toBeNaN()
    expect(interpAt([{ minute: 5, value: 1 }], 5)).toBe(1)
  })

  it('finds the first sample after now', () => {
    expect(dayIndexAfter(0)).toBe(1)
    expect(dayIndexAfter(720)).toBe(49)
    expect(dayIndexAfter(1440)).toBe(DAY_POINTS)
  })
})

describe('todayData', () => {
  const day = todayData({
    nowMin: 720,
    light: { past: [{ minute: 0, value: 0 }, { minute: 360, value: 100 }, { minute: 720, value: 40 }], future: [{ minute: 720, value: 100 }, { minute: 1440, value: 0 }] },
    tank: [{ minute: 0, value: 50 }, { minute: 700, value: 40 }],
    tankRange: [20, 60],
    air: [{ minute: 600, value: 22 }],
    airRange: [20, 28],
  })

  it('has the light solid to now at the level now, and its plan after, dimmed', () => {
    const light = day.lanes[0]
    expect(light?.values[0]).toBe(0)
    expect(light?.values[24]).toBe(1)
    expect(light?.values[48]).toBeCloseTo(0.4)
    expect(light?.values[49]).toBeCloseTo((100 - (735 - 720) / 720 * 100) / 100)
    expect(light?.dimFrom).toBe(49)
    expect(light?.sub).toBe('0–100%')
  })

  it('has the tank and air up to now in their ranges, and nothing after', () => {
    const [, water, air] = day.lanes
    expect(water?.values[0]).toBeCloseTo(0.75)
    expect(water?.values[47]).toBeCloseTo(0.5)
    expect(water?.values[60]).toBeNaN()
    expect(water?.sub).toBe('tank 20–60%')
    expect(air?.values[40]).toBeCloseTo(0.25)
    expect(air?.sub).toBe('20–28°C')
  })

  it('has now and the day\'s hours, and no events: those are a flat strip under the chart', () => {
    expect(day).not.toHaveProperty('events')
    expect(day.now).toBe(0.5)
    expect(day.ticks).toBe(DAY_TICKS)
  })
})

describe('tankData', () => {
  const marks = { full: 'full · 2 in', now: 'now · 5.1 in', cutoff: null, empty: 'empty · 7.9 in' }

  it('normalises the level, places top-ups along it and carries the cutoff and the scale\'s words', () => {
    const t = tankData({ levels: [80, 60, 90, 70, NaN_], topUps: [2, 9], cutoffPct: 25, currentPct: 41.6, ticks: [], marks })
    expect(t.levels.slice(0, 4)).toEqual([0.8, 0.6, 0.9, 0.7])
    expect(t.topUps).toEqual([0.5])
    expect(t.cutoff).toBe(0.25)
    expect(t.current).toBeCloseTo(0.416)
    expect(t.marks).toBe(marks)
    expect(t.pumping).toBe(false)
    expect(t.runFrom).toBeNull()
    expect(t.runs).toEqual([])
    expect(t.upcoming).toEqual([])
  })

  it('keeps the runs inside the window and the ones still to come today', () => {
    const t = tankData({ levels: [1, 2], topUps: [], cutoffPct: null, currentPct: null, ticks: [], marks, runs: [-0.1, 0.2, 1, 1.2], upcoming: [0, 0.4, 1.5] })
    expect(t.runs).toEqual([0.2, 1])
    expect(t.upcoming).toEqual([0.4])
  })

  it('marks where a run began only while the pump runs, inside the window', () => {
    expect(tankData({ levels: [1, 2], topUps: [], cutoffPct: null, currentPct: null, ticks: [], marks, pumping: true, runFrom: 1.4 })).toMatchObject({ pumping: true, runFrom: 1 })
    expect(tankData({ levels: [1, 2], topUps: [], cutoffPct: null, currentPct: null, ticks: [], marks, pumping: true, runFrom: -1 }).runFrom).toBe(0)
    expect(tankData({ levels: [1, 2], topUps: [], cutoffPct: null, currentPct: null, ticks: [], marks, pumping: false, runFrom: 0.5 }).runFrom).toBeNull()
  })

  it('falls back to the last level for now, and to none', () => {
    expect(tankData({ levels: [10, 30], topUps: [], cutoffPct: null, currentPct: null, ticks: [], marks })).toMatchObject({ current: 0.3, cutoff: null })
    expect(tankData({ levels: [], topUps: [], cutoffPct: null, currentPct: null, ticks: [], marks }).current).toBeNull()
    expect(tankData({ levels: [5], topUps: [0], cutoffPct: null, currentPct: 120, ticks: [], marks })).toMatchObject({ current: 1, topUps: [0] })
  })

  it('puts pH on a scale of its target and a margin either side, and says where it stands', () => {
    const target = { min: 5.5, max: 6.5 }
    const base = { levels: [1, 2], topUps: [], cutoffPct: null, currentPct: null, ticks: [], marks }
    expect(tankData(base).ph).toBeNull()
    expect(tankData({ ...base, ph: null }).ph).toBeNull()
    const above = tankData({ ...base, ph: { values: [4, 6, NaN_, 12.5, 0.3], current: 7.689, target } }).ph
    // 4 to 8: a reading past either end sits on the edge.
    expect(above?.values).toEqual([0, 0.5, NaN_, 1, 0])
    expect(above?.band).toEqual([0.375, 0.625])
    expect(above).toMatchObject({ label: 'pH 7.69 · above 5.5–6.5', short: 'pH 7.69', off: true })
    expect(tankData({ ...base, ph: { values: [6], current: 5.2, target } }).ph).toMatchObject({ label: 'pH 5.20 · below 5.5–6.5', off: true })
    expect(tankData({ ...base, ph: { values: [6], current: 6.5, target } }).ph).toMatchObject({ label: 'pH 6.50 · target 5.5–6.5', off: false })
    // No reading now: the newest one charted stands in; with none at all there's no lane.
    expect(tankData({ ...base, ph: { values: [6.1, NaN_], current: null, target } }).ph?.short).toBe('pH 6.10')
    expect(tankData({ ...base, ph: { values: [NaN_], current: null, target } }).ph).toBeNull()
  })
})

describe('lightData', () => {
  const planned = Array.from({ length: 97 }, (_, i) => (i >= 24 && i < 84 ? 100 : 0))

  it('follows the plan up to now and ends at the level now', () => {
    const l = lightData({ planned, nowMin: 720, level: 80, hold: null })
    expect(l.actual[30]).toBe(1)
    expect(l.actual[48]).toBe(0.8)
    expect(l.actual[49]).toBeNaN()
    expect(l.planned[49]).toBe(1)
    expect(l.hold).toBeNull()
    expect(l.now).toBe(0.5)
    expect(l.nowLevel).toBe(0.8)
    expect(l.nowTime).toBe('12:00')
    expect(l.boost).toBe(0.95)
  })

  it('holds at the level now from the hold\'s start, and drops a hold that has ended', () => {
    const l = lightData({ planned, nowMin: 720, level: 30, hold: { fromMin: 600, untilMin: 2000 } })
    expect(l.hold).toEqual({ from: 600 / 1440, until: 1 })
    expect(l.actual[39]).toBe(1)
    expect(l.actual[40]).toBe(0.3)
    expect(lightData({ planned, nowMin: 720, level: 30, hold: { fromMin: 600, untilMin: 500 } }).hold).toBeNull()
    expect(lightData({ planned: [0, 100], nowMin: 0, level: 0, hold: null }).planned).toHaveLength(97)
  })
})

describe('podsData', () => {
  it('puts each pod in its tower column as the tower does: slots across the columns, then down', () => {
    const pods = Array.from({ length: 30 }, (_, i) => ({ slot: 30 - i, empty: (30 - i) === 7, cover: (30 - i) === 5 ? null : (30 - i) === 6 ? 1.4 : (30 - i) / 100 }))
    const d = podsData(pods)
    expect(d.towers.map(t => t.label)).toEqual(['Tower 1', 'Tower 2', 'Tower 3'])
    expect(d.towers.map(t => t.pods.length)).toEqual([10, 10, 10])
    // Column A is slots 1, 4, 7, …, 28, top to bottom.
    expect(d.towers[0]?.pods.slice(0, 4)).toEqual([0.01, 0.04, null, 0.1])
    expect(d.towers[1]?.pods[0]).toBe(0.02)
    expect(d.towers[1]?.pods[1]).toBeNull()
    expect(d.towers[2]?.pods[1]).toBe(1)
    expect(d.towers[2]?.pods[9]).toBe(0.3)
    // Each pod keeps its slot, for picking it on the chart.
    expect(d.towers[0]?.slots).toEqual([1, 4, 7, 10, 13, 16, 19, 22, 25, 28])
    expect(d.towers[2]?.slots.at(-1)).toBe(30)
  })

  it('makes a Studio\'s 16 pods two columns of 8, and holes for missing slots', () => {
    const studio = podsData(Array.from({ length: 16 }, (_, i) => ({ slot: i + 1, empty: false, cover: 0.5 })))
    expect(studio.towers.map(t => [t.label, t.pods.length])).toEqual([['Tower 1', 8], ['Tower 2', 8]])
    expect(podsData([]).towers).toEqual([])
    // Slot 9 of 9 sits in column A's fifth row; the slots not listed are empty.
    const gap = podsData([{ slot: 1, empty: false, cover: 0.2 }, { slot: 9, empty: false, cover: 0.3 }])
    expect(gap.towers.map(t => t.pods)).toEqual([[0.2, null, null, null, 0.3], [null, null, null, null]])
  })
})

describe('sensorsData', () => {
  it('bins each history over the window in its own range, grouping pump and water quality', () => {
    const from = Date.parse('2026-11-10T00:00:00Z')
    const to = from + 3_600_000
    const at = (min: number) => new Date(from + min * 60_000).toISOString()
    const d = sensorsData([
      { key: 'air_temp', label: 'Air', group: 'environment', current: '22 °C', samples: [{ ts: at(0), value: 20 }, { ts: at(60), value: 24 }] },
      { key: 'ph', label: 'pH', group: 'water-quality', current: '6', samples: [] },
      { key: 'pump_w', label: 'Pump power', group: 'power', current: '0 W', samples: [{ ts: at(30), value: 5 }] },
    ], from, to, [])
    const air = d.series[0]
    expect(air?.values).toHaveLength(RIDGE_POINTS)
    // 20–24 padded by a tenth each side: 19.6–24.4.
    expect(air?.values[0]).toBeCloseTo(0.4 / 4.8)
    expect(air?.values.at(-1)).toBeCloseTo(4.4 / 4.8)
    expect(d.series.map(s => s.group)).toEqual(['environment', 'water', 'pump'])
    expect(d.series[1]?.values.every(Number.isNaN)).toBe(true)
    expect(d.series[2]?.values.filter(Number.isFinite)).toEqual([0.5])
    expect(d.series[2]?.current).toBe('0 W')
  })
})
