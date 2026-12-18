// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { shading, WaterQualityHistory, type PodEvent } from '../WaterQualityHistory'

const { q } = vi.hoisted(() => ({
  q: {
    history: { data: undefined as Array<{ ts: string, value: number }> | undefined, isLoading: false, error: null as Error | null, calls: [] as unknown[] },
    events: { data: undefined as unknown, error: null as Error | null, calls: [] as unknown[] },
  },
}))
vi.mock('@/src/utils/trpc', () => ({
  trpc: {
    useQueries: (fn: (t: unknown) => unknown[]) => fn({ telemetry: { history: (input: unknown) => input } }).map((input) => {
      q.history.calls.push(input)
      return q.history
    }),
    telemetry: { events: { useQuery: (input: unknown, opts: unknown) => {
      q.events.calls.push([input, opts])
      return q.events
    } } },
  },
}))

const T0 = Date.parse('2026-12-18T00:00:00.000Z')
const HOUR = 3_600_000
const MIN = 60_000
const at = (ms: number) => new Date(T0 + ms).toISOString()
const light = (start: number, end: number | null, level = 1): PodEvent => ({ kind: 'light', start: at(start), end: end === null ? null : at(end), level })
const pump = (start: number, end: number | null): PodEvent => ({ kind: 'pump', start: at(start), end: end === null ? null : at(end) })
const day = (events: PodEvent[], lightSince: string | null = at(-30 * 24 * HOUR)) => ({ from: at(0), to: at(24 * HOUR), events, truncated: false, lightSince })
const isPump = (c: string) => c.includes('bg-chart-water')

beforeEach(() => {
  q.history = { data: Array.from({ length: 25 }, (_, i) => ({ ts: at(i * HOUR), value: 6 + (i % 5) / 10 })), isLoading: false, error: null, calls: [] }
  q.events = { data: day([light(6 * HOUR, 20 * HOUR), pump(8 * HOUR, 8 * HOUR + 5 * MIN)]), error: null, calls: [] }
})
afterEach(cleanup)

describe('shading', () => {
  const from = T0
  const to = T0 + 24 * HOUR
  const spans = (events: PodEvent[], f = from, t = to) => shading(events, f, t, t).map(b => [isPump(b.className) ? 'pump' : 'light', (b.from - T0) / HOUR, (b.to - T0) / HOUR])

  it('clips events to the window, ends one still going at now, and leaves out what is outside', () => {
    expect(spans([light(-2 * HOUR, 4 * HOUR), light(20 * HOUR, null), light(30 * HOUR, 31 * HOUR), light(-5 * HOUR, -4 * HOUR), pump(23 * HOUR, 25 * HOUR)])).toEqual([
      ['light', 0, 4],
      ['light', 20, 24],
      ['pump', 23, 24],
    ])
  })

  it('joins a ramp\'s steps of one look into a band, fainter while dimmed', () => {
    const ramp = [light(6 * HOUR, 6.25 * HOUR, 0.1), light(6.25 * HOUR, 6.5 * HOUR, 0.3), light(6.5 * HOUR, 6.75 * HOUR, 0.5), light(6.75 * HOUR, 7 * HOUR, 0.8), light(7 * HOUR, 20 * HOUR, 1)]
    const bands = shading(ramp, from, to, to)
    expect(bands.map(b => [(b.from - T0) / HOUR, (b.to - T0) / HOUR])).toEqual([[6, 6.5], [6.5, 6.75], [6.75, 20]])
    expect(new Set(bands.map(b => b.className)).size).toBe(3)
  })

  it('on a long window, drops light bands too narrow to see and closes gaps too narrow to see', () => {
    const week = 7 * 24 * HOUR
    // A 15-minute dim step is 0.15% of a week; a 20-second restart gap is nothing.
    const events = [light(6 * HOUR, 6.25 * HOUR, 0.2), light(6.25 * HOUR, 12 * HOUR, 1), light(12 * HOUR + 20_000, 20 * HOUR, 1)]
    expect(spans(events, T0, T0 + week)).toEqual([['light', 6.25, 20]])
    // The same in a day: every part is wide enough to draw, and the gap is still closed.
    expect(spans(events)).toEqual([['light', 6, 6.25], ['light', 6.25, 20]])
  })

  it('keeps every pump run however short, and joins runs too close to tell apart', () => {
    const week = 7 * 24 * HOUR
    const runs = [pump(8 * HOUR, 8 * HOUR + 5 * MIN), pump(8 * HOUR + 15 * MIN, 8 * HOUR + 20 * MIN), pump(20 * HOUR, 20 * HOUR + 5 * MIN)]
    expect(spans(runs, T0, T0 + week).map(s => s[0])).toEqual(['pump', 'pump'])
    expect(spans(runs)).toHaveLength(3)
    // Light first, so the pump's strip is drawn over the light's band.
    expect(spans([pump(HOUR, 2 * HOUR), light(0, 3 * HOUR)]).map(s => s[0])).toEqual(['light', 'pump'])
  })
})

describe('WaterQualityHistory', () => {
  it('charts each quantity with the light and pump shaded behind it, and a legend for the shading', () => {
    render(<WaterQualityHistory ids={['ph', 'ec']} hours={24} />)
    expect(screen.getByRole('region', { name: 'Water quality over time' })).toBeTruthy()
    expect(screen.getByRole('img', { name: 'pH, with the light\'s hours shaded and pump runs marked' })).toBeTruthy()
    expect(screen.getByRole('img', { name: 'EC, with the light\'s hours shaded and pump runs marked' })).toBeTruthy()
    expect(screen.getByText('EC · mS/cm')).toBeTruthy()
    expect(screen.getByLabelText('Shading').textContent).toBe('Light onPump running')
    // A light band and a pump strip on each of the two charts.
    const spans = screen.getAllByTestId('chart-span')
    expect(spans).toHaveLength(4)
    expect(spans.map(s => isPump(s.className))).toEqual([false, true, false, true])
    expect(spans[0]?.style.left).toBe('25%')
    expect(Number.parseFloat(spans[0]?.style.width ?? '')).toBeCloseTo(58.33, 1)
    // The tiles' own requests, so each history is fetched once; the events follow the same range.
    expect(q.history.calls).toEqual([{ sensor: 'ph', hours: 24, maxPoints: 144 }, { sensor: 'ec', hours: 24, maxPoints: 144 }])
    expect(q.events.calls.at(-1)).toEqual([{ hours: 24 }, { refetchInterval: 60_000 }])
    expect(screen.queryByTestId('quality-note')).toBeNull()
  })

  it('with no light recorded yet, shades the pump only and says the light\'s times will come', () => {
    q.events.data = day([pump(8 * HOUR, 8 * HOUR + 5 * MIN)], null)
    render(<WaterQualityHistory ids={['ph']} hours={24} />)
    expect(screen.getByLabelText('Shading').textContent).toBe('Pump running')
    expect(screen.getAllByTestId('chart-span').map(s => isPump(s.className))).toEqual([true])
    expect(screen.getByTestId('quality-note').textContent).toBe('Light times will show here once the unit has recorded some.')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('img', { name: 'pH, with pump runs marked' })).toBeTruthy()
  })

  it('says from when the light is on record when that is inside the window', () => {
    q.events.data = day([light(18 * HOUR, 20 * HOUR)], at(18 * HOUR))
    render(<WaterQualityHistory ids={['ph']} hours={24} />)
    expect(screen.getByTestId('quality-note').textContent).toMatch(/^Light times are recorded from /)
    expect(screen.getByLabelText('Shading').textContent).toBe('Light on')
  })

  it('with nothing to shade, shows the lines with no legend and no note', () => {
    q.events.data = day([])
    render(<WaterQualityHistory ids={['ph']} hours={24} />)
    expect(screen.getByRole('img', { name: 'pH' })).toBeTruthy()
    expect(screen.queryByLabelText('Shading')).toBeNull()
    expect(screen.queryByTestId('chart-span')).toBeNull()
    expect(screen.queryByTestId('quality-note')).toBeNull()
  })

  it('still charts the readings when the events can\'t be loaded, or haven\'t been yet', () => {
    q.events = { data: undefined, error: new Error('fetch failed'), calls: [] }
    const a = render(<WaterQualityHistory ids={['ph']} hours={24} />)
    expect(screen.getByRole('img', { name: 'pH' })).toBeTruthy()
    expect(screen.getByTestId('quality-note').textContent).toBe('Couldn\'t load the light and pump times, so the charts are unshaded.')
    a.unmount()
    q.events = { data: undefined, error: null, calls: [] }
    render(<WaterQualityHistory ids={['ph']} hours={24} />)
    expect(screen.getByRole('img', { name: 'pH' })).toBeTruthy()
    expect(screen.queryByTestId('quality-note')).toBeNull()
  })

  it('has loading, error and empty states for the readings, and day labels on a week', () => {
    q.history = { ...q.history, data: undefined, isLoading: true }
    const a = render(<WaterQualityHistory ids={['ph']} hours={24} />)
    expect(screen.queryByRole('img')).toBeNull()
    a.unmount()
    q.history = { ...q.history, isLoading: false, error: new Error('timeout') }
    const b = render(<WaterQualityHistory ids={['ph']} hours={24} />)
    expect(screen.getByText('Couldn\'t load the pH history: timeout')).toBeTruthy()
    b.unmount()
    q.history = { ...q.history, data: [], error: null }
    const c = render(<WaterQualityHistory ids={['ec']} hours={168} />)
    expect(screen.getByText('No EC recorded in this window.')).toBeTruthy()
    expect(q.history.calls.at(-1)).toEqual({ sensor: 'ec', hours: 168, maxPoints: 336 })
    c.unmount()
  })
})
