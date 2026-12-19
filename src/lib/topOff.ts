/**
 * Recognising a top-off from the EC readings (ADR 0036): plain water poured
 * into the tank drops the EC in a step, where drift moves it slowly. The
 * sensors box judges by the same rule, so the unit and the box agree on what
 * was a top-off and when the tank had mixed again.
 */

export interface Point { ts: string, value: number }

export interface TopOff {
  /** The reading that showed it. */
  at: string
  /** The EC before it (mS/cm): the baseline the step was measured from. */
  before: number
  /** The EC after it: the newest reading while it settles, then the one it settled at. */
  after: number
  /** When the tank had mixed again; null while it is still settling. */
  settledAt: string | null
}

/** The baseline is the median of up to this many readings before the newest… */
export const BASELINE_POINTS = 5
/** …that are at least this much older than it, so a pour under way isn't its own baseline… */
export const BASELINE_GAP_MS = 90_000
/** …and at most this much older. */
export const BASELINE_SPAN_MS = 20 * 60_000
/** A top-off is a fall of this share of the baseline, and of at least this much (mS/cm). */
export const STEP_FRACTION = 0.08
export const STEP_MIN = 0.1
/** A probe lifted out of the water reads about 0: under this (mS/cm) it isn't in the tank. */
export const IN_WATER_MIN = 0.05
/** The tank is settled once this long has passed and the readings of that long span little… */
export const SETTLE_MS = 10 * 60_000
/** …this share of their median, or this much (mS/cm) if that is more… */
export const SETTLE_FRACTION = 0.02
export const SETTLE_MIN = 0.03
/** …and is called settled after this long whatever they read. */
export const SETTLE_MAX_MS = 45 * 60_000
/** Readings are decimals held in binary: 0.5 − 0.4 comes out a hair under 0.1. */
const EPSILON = 1e-9

export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 ? s[mid] as number : ((s[mid - 1] as number) + (s[mid] as number)) / 2
}

/** The readings a step at `points[i]` is measured from (`points` oldest first): none when there is nothing old enough and recent enough. */
export function baselineOf(points: readonly Point[], i: number): Point[] {
  const at = Date.parse((points[i] as Point).ts)
  const out: Point[] = []
  for (let j = i - 1; j >= 0 && out.length < BASELINE_POINTS; j--) {
    const age = at - Date.parse((points[j] as Point).ts)
    if (age > BASELINE_SPAN_MS) break
    if (age >= BASELINE_GAP_MS) out.push(points[j] as Point)
  }
  return out
}

/**
 * The baseline `points[i]` fell from if it shows a top-off, else null.
 * `calibratedAt` is when the EC probe was last calibrated: a step from
 * readings taken before a calibration is the calibration.
 */
export function stepAt(points: readonly Point[], i: number, calibratedAt?: string | null): number | null {
  const p = points[i] as Point
  if (p.value < IN_WATER_MIN) return null
  const base = baselineOf(points, i)
  if (base.length === 0) return null
  if (calibratedAt && base.some(b => Date.parse(b.ts) < Date.parse(calibratedAt))) return null
  const before = median(base.map(b => b.value))
  return before - p.value + EPSILON >= Math.max(STEP_FRACTION * before, STEP_MIN) ? before : null
}

/**
 * When the tank had mixed again after a top-off seen at `at`: the first reading
 * 10 minutes or more after it whose last 10 minutes of readings span little
 * enough, or 45 minutes after it. Null while neither has come by `now`.
 */
export function settledAt(points: readonly Point[], at: string, now: number): string | null {
  const start = Date.parse(at)
  for (let i = 0; i < points.length; i++) {
    const t = Date.parse((points[i] as Point).ts)
    if (t < start + SETTLE_MS) continue
    if (t >= start + SETTLE_MAX_MS) break
    const recent: number[] = []
    for (let j = i; j >= 0 && t - Date.parse((points[j] as Point).ts) < SETTLE_MS; j--) recent.push((points[j] as Point).value)
    // One reading spans nothing, and says nothing of whether the tank is still moving.
    if (recent.length >= 2 && Math.max(...recent) - Math.min(...recent) + EPSILON < Math.max(SETTLE_FRACTION * median(recent), SETTLE_MIN)) return (points[i] as Point).ts
  }
  return now >= start + SETTLE_MAX_MS ? new Date(start + SETTLE_MAX_MS).toISOString() : null
}

/**
 * The newest top-off in `points` (EC, oldest first), or null. While one
 * settles the readings after it aren't looked at for another: a pour seen
 * reading by reading is one top-off.
 */
export function lastTopOff(points: readonly Point[], o: { now: number, calibratedAt?: string | null }): TopOff | null {
  let found: TopOff | null = null
  let clear = Number.NEGATIVE_INFINITY
  for (let i = 0; i < points.length; i++) {
    const p = points[i] as Point
    if (Date.parse(p.ts) <= clear) continue
    const before = stepAt(points, i, o.calibratedAt)
    if (before === null) continue
    const settled = settledAt(points, p.ts, o.now)
    const last = settled === null ? points.at(-1) : points.findLast(q => q.ts <= settled)
    found = { at: p.ts, before, after: (last ?? p).value, settledAt: settled }
    if (settled === null) break
    clear = Date.parse(settled)
  }
  return found
}
