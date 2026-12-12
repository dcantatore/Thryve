/**
 * Nursery staging: yCubes sprout in a separate tray on plain water while the
 * tower runs full-strength food, then move into a tower pod as one frees,
 * keeping their sow date.
 *
 * When a tower pod frees, from the catalog alone:
 *  - an empty pod is free now;
 *  - a crop grown for one harvest (`ONE_HARVEST`: a head or bulb cut at the
 *    base) frees at its first harvest: its sow date plus the catalog's
 *    first-harvest window, at 30 days a month as the sowing planner counts,
 *    from the window's start (`freeOn`) to its end (`freeBy`); one marked
 *    ready to harvest frees now;
 *  - anything picked again and again has no date: it frees when it bolts or
 *    is pulled, which only the grower knows, so a nursery pod waiting on it
 *    takes a date trigger.
 * A seedling can move once it has sprouted: its sow date plus the late end of
 * its sprouting window. It moves on the later of that and the free date, and
 * should be sown by the free date less that window.
 *
 * Pure and deterministic; no clock, no I/O.
 */
import { towerModel } from '../components/Grow/lightZones'
import type { NurseryPod, Pod } from '../store/types'
import { BUILTIN, type Catalog, type Plant, sproutWindow, type Zone } from './catalog'
import { type Fit, podFit } from './planner'

/**
 * Crops grown for one harvest: heading lettuces, bok choy, cabbage,
 * cauliflower, kohlrabi and radicchio. Gardyn's care notes have each cut at
 * the base once the head or bulb matures (cauliflower never grows a second
 * head); leaf lettuces, greens and herbs are picked again and again.
 */
export const ONE_HARVEST: ReadonlySet<string> = new Set([
  'butterhead', 'buttercrunch', 'cardinale', 'endive-lettuce', 'green-salanova', 'iceberg', 'monte-carlo', 'muir-lettuce', 'red-romaine', 'romaine',
  'green-bok-choy', 'purple-bok-choy', 'green-cabbage', 'mini-cauliflower', 'purple-kohlrabi', 'white-kohlrabi', 'radicchio',
])

/** A zone step costs as much as two weeks' wait when picking a tower pod for a seedling. */
const ZONE_STEP_DAYS = 14
const DAY = 86_400_000

/** empty: free now; once: frees at its one harvest; repeat: picked again and again, no date; unknown: no plant or sow date to go on. */
export type FreeBasis = 'empty' | 'once' | 'repeat' | 'unknown'

/** When a tower pod is expected to free. */
export interface FreeForecast {
  slot: number
  plant: string | null
  plantId: string | null
  basis: FreeBasis
  /** YYYY-MM-DD, never before today; null when there's no date to give. */
  freeOn: string | null
  /** The end of the harvest window for a one-harvest crop; else as `freeOn`. */
  freeBy: string | null
  reason: string
}

/** A tower pod a staged plant could go to. */
export interface TargetSuggestion {
  slot: number
  zone: Zone
  fit: Exclude<Fit, 'outside'>
  /** What the pod holds now. */
  plant: string | null
  freeOn: string
  /** When the seedling can move: the later of the free date and its sprouting. */
  moveOn: string
  /** Sow by this day for it to be up when the pod frees. */
  startBy: string
  reason: string
}

/** A nursery pod with its plan worked out. */
export interface NurseryOutlook extends NurseryPod {
  plantId: string | null
  /** When it can move: sown (or today, if only planned) plus the late end of its sprouting window. */
  readyOn: string | null
  /** When its tower pod frees: the trigger date, else the forecast for the trigger's or the target's pod. */
  freeOn: string | null
  freeBasis: FreeBasis | 'date' | null
  moveOn: string | null
  startBy: string | null
  /** How the plant sits in its target pod's light zone; null with no target. */
  target: { zone: Zone, fit: Fit } | null
  /** Tower pods to aim it at, best first; only when it has no target. */
  suggestions: TargetSuggestion[]
  reason: string
}

const dateOf = (s: string | null): string | null => (s && /^\d{4}-\d{2}-\d{2}/.test(s) && !Number.isNaN(Date.parse(s.slice(0, 10))) ? s.slice(0, 10) : null)
const addDays = (d: string, n: number): string => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10)
const daysBetween = (a: string, b: string): number => Math.round((Date.parse(b) - Date.parse(a)) / DAY)
const later = (a: string, b: string): string => (a > b ? a : b)

/** Days from sowing until it's up: the late end of its sprouting window, 0 for a plant with none (bare-root strawberries arrive rooted). */
export function sproutDays(plant: Pick<Plant, 'id' | 'category'>): number {
  return sproutWindow(plant)?.days[1] ?? 0
}

/** When one tower pod is expected to free (see the file comment). */
export function forecastPod(pod: Pick<Pod, 'slot' | 'plant' | 'plantedAt' | 'status'>, today: string, catalog: Catalog = BUILTIN): FreeForecast {
  const base = { slot: pod.slot, plant: pod.plant, plantId: null, freeOn: null, freeBy: null }
  if (pod.status === 'empty' || !pod.plant) return { ...base, plant: null, basis: 'empty', freeOn: today, freeBy: today, reason: 'empty now' }
  const plant = catalog.find(pod.plant)
  if (!plant) return { ...base, basis: 'unknown', reason: `${pod.plant} isn't in the catalog` }
  const known = { ...base, plantId: plant.id }
  if (!ONE_HARVEST.has(plant.id)) return { ...known, basis: 'repeat', reason: `${plant.name} is picked again and again; it frees when it bolts or is pulled` }
  if (pod.status === 'harvest') return { ...known, basis: 'once', freeOn: today, freeBy: today, reason: `${plant.name} is ready to cut` }
  const sown = dateOf(pod.plantedAt)
  if (!sown) return { ...known, basis: 'unknown', reason: `${plant.name} has no sow date` }
  const freeOn = later(addDays(sown, plant.harvestMonths[0] * 30), today)
  const freeBy = later(addDays(sown, plant.harvestMonths[1] * 30), today)
  return { ...known, basis: 'once', freeOn, freeBy, reason: `${plant.name} is cut once, ${plant.harvestMonths[0]}–${plant.harvestMonths[1]} months from sowing` }
}

export function towerForecast(pods: readonly Pod[], today: string, catalog: Catalog = BUILTIN): FreeForecast[] {
  return pods.map(p => forecastPod(p, today, catalog))
}

/**
 * Tower pods a seedling of `plant` could go to: those with a free date, not
 * `taken` by another nursery pod, in a zone it suits. Each zone step it sits
 * from its ideal costs as much as two weeks' wait for its move day, so a
 * better-lit pod freeing a little later still comes first.
 */
export function suggestTargets(plant: Plant, opts: { pods: readonly Pod[], forecasts: readonly FreeForecast[], taken: ReadonlySet<number>, readyOn: string, limit?: number }): TargetSuggestion[] {
  const model = towerModel(opts.pods.length)
  const sprout = sproutDays(plant)
  const out: Array<{ s: TargetSuggestion, score: number }> = []
  for (const f of opts.forecasts) {
    if (!f.freeOn || opts.taken.has(f.slot)) continue
    const at = podFit(model, f.slot, plant)
    if (!at || at.fit === 'outside') continue
    const cost = at.fit === 'ideal' ? 0 : plant.tolerates.find(t => t.zone === at.zone)?.cost ?? 0
    const moveOn = later(f.freeOn, opts.readyOn)
    const where = `${at.zone} light, ${at.fit === 'ideal' ? 'its ideal zone' : 'ok here'}`
    const when = f.basis === 'empty' ? 'empty now' : `frees about ${f.freeOn} when its ${f.plant} is cut`
    const s = { slot: f.slot, zone: at.zone, fit: at.fit, plant: f.plant, freeOn: f.freeOn, moveOn, startBy: addDays(f.freeOn, -sprout), reason: `pod ${f.slot} (${where}) ${when}` }
    out.push({ s, score: cost * ZONE_STEP_DAYS + daysBetween(opts.readyOn, moveOn) })
  }
  return out.sort((a, b) => a.score - b.score || a.s.slot - b.s.slot).slice(0, opts.limit ?? 3).map(o => o.s)
}

/** Each nursery pod with when it can move, when its tower pod frees, and (with no target) where it could go; plus the tower's forecast. */
export function nurseryOutlook(nursery: readonly NurseryPod[], pods: readonly Pod[], today: string, catalog: Catalog = BUILTIN): { nursery: NurseryOutlook[], tower: FreeForecast[] } {
  const tower = towerForecast(pods, today, catalog)
  const bySlot = new Map(tower.map(f => [f.slot, f]))
  const model = towerModel(pods.length)
  const out = nursery.map((n): NurseryOutlook => {
    const none = { ...n, plantId: null, readyOn: null, freeOn: null, freeBasis: null, moveOn: null, startBy: null, target: null, suggestions: [] }
    if (n.status === 'empty' || !n.plant) return { ...none, reason: 'empty' }
    const plant = catalog.find(n.plant)
    const sprout = plant ? sproutDays(plant) : 0
    const sown = dateOf(n.plantedAt)
    const up = addDays(sown ?? today, sprout)
    const readyOn = n.status === 'sprouted' && up > today ? today : up
    let free: { on: string | null, basis: FreeBasis | 'date' | null, why: string } = { on: null, basis: null, why: 'no tower pod yet' }
    if (n.trigger === 'date' && n.triggerDate) free = { on: later(n.triggerDate, today), basis: 'date', why: `set to move on ${n.triggerDate}` }
    else {
      const watch = n.trigger === 'harvest' ? n.triggerSlot ?? n.targetSlot : n.targetSlot
      const f = watch !== null ? bySlot.get(watch) : undefined
      if (f) free = { on: f.freeOn, basis: f.basis, why: `pod ${f.slot}: ${f.reason}` }
      else if (watch !== null) free = { on: null, basis: null, why: `no tower pod ${watch}` }
    }
    const at = plant && n.targetSlot !== null ? podFit(model, n.targetSlot, plant) : null
    const taken = new Set(nursery.filter(o => o.slot !== n.slot && o.targetSlot !== null).map(o => o.targetSlot as number))
    const suggestions = plant && n.targetSlot === null ? suggestTargets(plant, { pods, forecasts: tower, taken, readyOn }) : []
    return {
      ...n,
      plantId: plant?.id ?? null,
      readyOn,
      freeOn: free.on,
      freeBasis: free.basis,
      moveOn: free.on ? later(free.on, readyOn) : null,
      startBy: free.on ? addDays(free.on, -sprout) : null,
      target: at,
      suggestions,
      reason: plant ? free.why : `${n.plant} isn't in the catalog; ${free.why}`,
    }
  })
  return { nursery: out, tower }
}
