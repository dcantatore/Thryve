/**
 * The tower as this unit is set up: how many pods, on how many columns, and
 * which pods each camera sees. Core's half of the unit's model (ADR-0037): the
 * pods are the pod table, the columns and cameras are `settings.unitLayout`,
 * written when the owner picks a model.
 *
 * Until they pick one nothing changes: a Home's layout, with the upper camera
 * on pods 1–15 and the lower on 16–30, whatever the pod table holds.
 */
import { defaultColumns } from '../components/Grow/towerLayout'
import type { CameraName } from '../hardware/contract'
import type { Store, UnitLayoutSetting } from '../store/types'
import { CAMERAS, HOME_VIEWS, type PodViews } from '../vision/regions'

export interface CameraView {
  name: CameraName
  /** The first and last pod it sees; null when the other camera sees them all. */
  pods: [number, number] | null
}

export interface UnitLayout {
  pods: number
  columns: number
  cameras: CameraView[]
}

/**
 * Share `pods` between the cameras. One camera sees them all. With two, the
 * upper one takes the top half of the rows, as on a Home (its five of ten rows
 * are pods 1–15), and the lower one the rest.
 */
export function cameraViews(pods: number, columns: number, cameras: CameraName[]): CameraView[] {
  const names = CAMERAS.filter(c => cameras.includes(c))
  if (names.length < 2) return names.map(name => ({ name, pods: pods > 0 ? [1, pods] : null }))
  const rows = Math.ceil(pods / Math.max(1, columns))
  const upperLast = Math.min(pods, Math.ceil(rows / 2) * Math.max(1, columns))
  return [
    { name: 'upper', pods: upperLast > 0 ? [1, upperLast] : null },
    { name: 'lower', pods: upperLast < pods ? [upperLast + 1, pods] : null },
  ]
}

/** The layout for this many pods and what the owner set up; `setting` null is a unit whose model was never picked. */
export function layoutOf(pods: number, setting: UnitLayoutSetting | null): UnitLayout {
  if (!setting) {
    return { pods, columns: defaultColumns(pods), cameras: CAMERAS.map(name => ({ name, pods: HOME_VIEWS.pods[name] ?? null })) }
  }
  return { pods, columns: setting.columns, cameras: cameraViews(pods, setting.columns, setting.cameras) }
}

/** The layout as the analysers and the pod boxes take it. */
export function viewsOf(layout: UnitLayout): PodViews {
  const pods: PodViews['pods'] = {}
  for (const c of layout.cameras) if (c.pods) pods[c.name] = c.pods
  return { columns: layout.columns, pods }
}

export function storeLayout(store: Pick<Store, 'pods' | 'settings'>): UnitLayout {
  return layoutOf(store.pods.list().length, store.settings.get().unitLayout)
}

/** Which pods each of this unit's cameras sees. */
export function storeViews(store: Pick<Store, 'pods' | 'settings'>): PodViews {
  return viewsOf(storeLayout(store))
}

/** "pods 1–15", "pod 1", or "no pods" for a camera that sees none. */
export function podsLabel(pods: [number, number] | null | undefined): string {
  if (!pods) return 'no pods'
  return pods[0] === pods[1] ? `pod ${pods[0]}` : `pods ${pods[0]}–${pods[1]}`
}
