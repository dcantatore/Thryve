/**
 * Top-offs seen in the EC readings (ADR 0036). `waterTopOff` is the newest one
 * the stored readings show, for the screens and Autopilot; `TopOffWatch` puts
 * each in the tank log as it happens, so chores and the log count it like one
 * a person logged. The rule itself is `src/lib/topOff.ts`.
 */
import type { Reading } from '../hardware/contract'
import type { EventBus } from '../lib/eventBus'
import { BASELINE_GAP_MS, BASELINE_POINTS, BASELINE_SPAN_MS, lastTopOff, median, SETTLE_MAX_MS, type Point, type TopOff } from '../lib/topOff'
import type { Store, TankAction } from '../store/types'

/** A top-off or refresh logged this close to a detected one is the same water. */
export const SAME_TOP_OFF_MS = 30 * 60_000
/** Readings before a window that a step at its start is measured from, and that a top-off before it settles in. */
const LEAD_MS = BASELINE_SPAN_MS + SETTLE_MAX_MS
/** A reading every 10 s for a day and more: never thinned, or a step would be averaged away. */
const MAX_POINTS = 20_000
/** What the watch looks back over: enough to see one settle. */
const WATCH_MS = SETTLE_MAX_MS + SAME_TOP_OFF_MS

const iso = (ms: number) => new Date(ms).toISOString()

/** When the EC probe was last calibrated, by the source that owns EC; null for the unit's own probe, which doesn't say. */
function ecCalibratedAt(store: Store): string | null {
  return store.externalSources.list().find(s => !s.revokedAt && s.sensors.includes('ec'))?.calibrated.ec ?? null
}

/**
 * The newest top-off in the last `windowMs` of EC readings, or null. `newest`
 * is a reading not stored yet.
 */
export function waterTopOff(store: Store, now: Date, windowMs: number, newest?: Point): TopOff | null {
  const points: Point[] = store.telemetry.range('ec', iso(now.getTime() - windowMs - LEAD_MS), now.toISOString(), MAX_POINTS)
  if (newest && newest.ts > (points.at(-1)?.ts ?? '')) points.push(newest)
  const found = lastTopOff(points, { now: now.getTime(), calibratedAt: ecCalibratedAt(store) })
  // One that settled before the window began no longer bears on it.
  return found && (found.settledAt === null || Date.parse(found.settledAt) > now.getTime() - windowMs) ? found : null
}

/**
 * Since when a window over pH or EC may be read: null while a top-off settles
 * (no average means anything yet), the time it settled when the window reaches
 * back across it, and undefined when nothing bears on it.
 */
export function topOffFloor(store: Store, now: Date, windowMs: number): number | null | undefined {
  const found = waterTopOff(store, now, windowMs)
  if (!found) return undefined
  return found.settledAt === null ? null : Date.parse(found.settledAt)
}

const fixed = (v: number, places: number) => v.toFixed(places)

/** "EC 3.07 → 2.50 mS/cm, pH 7.8 → 7.2": what the tank log says of a detected top-off. */
export function topOffNote(t: TopOff, ph: { before: number, after: number } | null): string {
  const parts = [`EC ${fixed(t.before, 2)} → ${fixed(t.after, 2)} mS/cm`]
  if (ph) parts.push(`pH ${fixed(ph.before, 1)} → ${fixed(ph.after, 1)}`)
  return `${parts.join(', ')}${t.settledAt === null ? ' so far, still settling' : ''}`
}

export interface TopOffWatchOptions {
  store: Store
  events: EventBus
  now?: () => Date
}

export class TopOffWatch {
  /** The top-off now settling, by when it was seen. */
  private open: string | null = null
  private unsub: (() => void) | null = null

  constructor(private o: TopOffWatchOptions) {}

  start(): void {
    this.unsub ??= this.o.events.subscribe((e) => {
      if (e.kind === 'hal' && e.event.type === 'sensor' && e.event.id === 'ec') this.read(e.event.reading)
    })
  }

  stop(): void {
    this.unsub?.()
    this.unsub = null
  }

  private read(reading: Reading): void {
    // A stale or suspect reading is no reading (ADR-0029).
    if (reading.quality !== 'good') return
    const { store } = this.o
    const now = this.o.now?.() ?? new Date()
    const found = waterTopOff(store, now, WATCH_MS, { ts: reading.ts, value: reading.value })
    if (!found) {
      this.open = null
      return
    }
    const near = store.tankActions.list({ limit: 50 }).filter(a => (a.kind === 'top_off' || a.kind === 'refresh') && Math.abs(Date.parse(a.ts) - Date.parse(found.at)) <= SAME_TOP_OFF_MS)
    const mine = near.find(a => a.source === 'sensor')
    const note = topOffNote(found, this.ph(found))
    if (found.settledAt === null) {
      if (this.open !== null) return
      this.open = found.at
      // Seen as it happened, and nobody has logged it: one found in older readings was logged then, or removed since.
      if (found.at === reading.ts && near.length === 0) this.log(found.at, note, now)
      this.o.events.emit({ kind: 'mutation', path: 'tank' })
      return
    }
    const wasOpen = this.open !== null
    this.open = null
    // Its row said where the EC stood when it was seen: now it says where it settled.
    if (mine && mine.note !== note) {
      store.tankActions.remove(mine.id)
      this.log(mine.ts, note, new Date(mine.createdAt))
    }
    if (wasOpen || (mine && mine.note !== note)) this.o.events.emit({ kind: 'mutation', path: 'tank' })
  }

  private log(ts: string, note: string, createdAt: Date): TankAction {
    return this.o.store.tankActions.add({ ts, kind: 'top_off', amount: null, unit: null, product: null, note, source: 'sensor' }, createdAt.toISOString())
  }

  /** The pH before the top-off, as the EC's baseline is taken, and the newest up to where it settled; null with no pH on both sides. */
  private ph(t: TopOff): { before: number, after: number } | null {
    const at = Date.parse(t.at)
    const points = this.o.store.telemetry.range('ph', iso(at - BASELINE_SPAN_MS), t.settledAt ?? iso(at + SETTLE_MAX_MS), MAX_POINTS)
    const before = points.filter(p => Date.parse(p.ts) <= at - BASELINE_GAP_MS).slice(-BASELINE_POINTS)
    const after = points.findLast(p => p.ts >= t.at)
    return before.length && after ? { before: median(before.map(p => p.value)), after: after.value } : null
  }
}
