/**
 * Planted pods in a light zone their plant doesn't tolerate, by the planner's
 * own rule (src/plants/planner.ts podFit), so a plant moved by hand into the
 * wrong light is marked wherever its pod is drawn. Only 'outside' counts: a
 * zone the plant tolerates (basil in high light) is fine, and says nothing.
 * It informs and never blocks; pods move freely (#278).
 */
import type { Catalog } from '@/src/plants/catalog'
import { podFit } from '@/src/plants/planner'
import { towerModel, ZONE_LABEL, type LightZone } from './lightZones'

export interface OffZone {
  /** The pod's zone. */
  zone: LightZone
  /** The plant's ideal zone. */
  want: LightZone
  /** "Low light; Tokyo Bekana wants high". */
  text: string
}

/**
 * Each planted pod outside every zone its plant tolerates, by slot; an empty pod or a plant the catalog doesn't know is left out.
 * `columns` is for a tower set up as neither a Home nor a Studio, read against the diagram of the one it is nearer to.
 */
export function offZones(pods: { slot: number, status: string, plant?: string | null }[], catalog: Catalog, columns?: number): Map<number, OffZone> {
  const model = towerModel(pods.length, columns)
  const out = new Map<number, OffZone>()
  for (const pod of pods) {
    const plant = pod.plant && pod.status !== 'empty' ? catalog.find(pod.plant) : undefined
    const at = plant ? podFit(model, pod.slot, plant) : null
    if (plant && at?.fit === 'outside') out.set(pod.slot, { zone: at.zone, want: plant.zone, text: `${ZONE_LABEL[at.zone]}; ${plant.name} wants ${plant.zone}` })
  }
  return out
}
