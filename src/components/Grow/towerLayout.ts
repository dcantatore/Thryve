/**
 * Where each pod sits on the tower, for the 3D view. A Gardyn Home holds 30
 * pods on three vertical columns of 10; a Studio 16 on two columns of 8.
 * Slots count across then down from the top, so pods 1–15 are the upper half
 * (the upper camera's) and 16–30 the lower, as the analysis assumes. Pods
 * alternate left and right of their column's spine. The real numbering is
 * unverified until Phase 1 (docs/hardware/pin-map.md).
 */

export interface PodPlace {
  slot: number
  column: number
  /** 0 is the top row. */
  row: number
  /** Which side of the column's spine the pod leans out to. */
  side: -1 | 1
  x: number
  y: number
  z: number
}

export interface TowerShape {
  columns: number
  rows: number
  /** Metres, roughly to scale. */
  height: number
  width: number
  /** Top of the base, where the columns start. */
  baseTop: number
  /** Gap between rows. */
  pitch: number
  columnX: number[]
}

/** The columns a tower of this many pods has unless it was set up otherwise: a Home's three, or a Studio's two for 16 or fewer. */
export function defaultColumns(podCount: number): number {
  return podCount > 16 ? 3 : 2
}

/** The tower for `podCount` pods. `columns` is for a unit set up as neither a Home nor a Studio. */
export function towerShape(podCount: number, columns: number = defaultColumns(podCount)): TowerShape {
  const rows = Math.ceil(podCount / columns)
  const baseTop = 0.3
  const pitch = 0.115
  const height = baseTop + 0.12 + rows * pitch
  const spacing = 0.2
  const columnX = Array.from({ length: columns }, (_, c) => (c - (columns - 1) / 2) * spacing)
  return { columns, rows, height, width: spacing * columns + 0.12, baseTop, pitch, columnX }
}

/** Which side of its column's spine a pod in this row leans out to: every column starts on the right and alternates, as Gardyn's light-zone diagrams draw them. */
export const podSide = (row: number): -1 | 1 => (row % 2 === 0 ? 1 : -1)

export function podPlaces(podCount: number, columns?: number): PodPlace[] {
  const shape = towerShape(podCount, columns)
  return Array.from({ length: podCount }, (_, i) => {
    const row = Math.floor(i / shape.columns)
    const column = i % shape.columns
    const side = podSide(row)
    return {
      slot: i + 1,
      column,
      row,
      side,
      x: (shape.columnX[column] ?? 0) + side * 0.035,
      y: shape.height - 0.12 - row * shape.pitch,
      z: 0.06,
    }
  })
}

export type PodStatus = 'empty' | 'seeded' | 'growing' | 'harvest' | 'attention'

/** What each pod status is called, and its colour token, wherever pods are drawn. */
export const STATUS_LABEL: Record<PodStatus, string> = { empty: 'Empty', seeded: 'Seeded', growing: 'Growing', harvest: 'Ready to harvest', attention: 'Needs attention' }
export const STATUS_TOKEN: Record<PodStatus, string> = {
  growing: 'var(--pod-ok)',
  harvest: 'var(--pod-ready)',
  attention: 'var(--pod-attention)',
  seeded: 'var(--text-3)',
  empty: 'var(--pod-empty)',
}

/**
 * What a pod shows as, most urgent first: needing attention, then ready (by
 * status or the harvest outlook), then due soon, else its status.
 */
export type PodShown = 'attention' | 'ready' | 'soon' | 'growing' | 'seeded' | 'empty'
export function podShown(p: { status: PodStatus, harvest?: { state: string } | null }): PodShown {
  if (p.status === 'attention') return 'attention'
  if (p.status === 'empty') return 'empty'
  if (p.status === 'harvest' || p.harvest?.state === 'ready') return 'ready'
  if (p.harvest?.state === 'soon') return 'soon'
  return p.status === 'seeded' ? 'seeded' : 'growing'
}
export const SHOWN_LABEL: Record<PodShown, string> = { attention: 'Needs attention', ready: 'Ready to harvest', soon: 'Harvest soon', growing: 'Growing', seeded: 'Seeded', empty: 'Empty' }
export const SHOWN_TOKEN: Record<PodShown, string> = { attention: STATUS_TOKEN.attention, ready: STATUS_TOKEN.harvest, soon: STATUS_TOKEN.harvest, growing: STATUS_TOKEN.growing, seeded: STATUS_TOKEN.seeded, empty: STATUS_TOKEN.empty }

/** "now", "5 h", "2 d": how long since an ISO time. */
export function heldFor(since: string | null | undefined, now: Date = new Date()): string | null {
  const t = since ? Date.parse(since) : Number.NaN
  if (Number.isNaN(t)) return null
  const h = (now.getTime() - t) / 3_600_000
  return h < 1 ? 'now' : h < 24 ? `${Math.floor(h)} h` : `${Math.floor(h / 24)} d`
}

/** Days a leafy green or herb takes from planting to its first harvest, roughly. */
const DAYS_TO_HARVEST = 35
/** Days from sowing to a seedling's first true leaves, roughly. */
const DAYS_TO_SEEDLING = 14
/** Leaf cover below this is noise, or seedlings too small for the cameras to make out. */
export const GREEN_SEEN = 0.02

/**
 * Plant size in the scene, 0 (nothing) to 1 (full). The analysers' green
 * fraction (0–1) when there is one; otherwise days since planting, so a young
 * pod reads smaller than an old one; otherwise a size by status. A seeded pod
 * takes the cameras' reading only once they see leaves, and grows with its
 * age from a sprout until then.
 */
export function plantScale(status: PodStatus, green: number | null | undefined, ageDays?: number | null): number {
  if (status === 'empty') return 0
  const g = green ?? null
  const age = typeof ageDays === 'number' && Number.isFinite(ageDays) ? ageDays : null
  if (status === 'seeded' && (g === null || !Number.isFinite(g) || g < GREEN_SEEN)) return age === null ? 0.25 : Math.min(0.35, 0.15 + (age / DAYS_TO_SEEDLING) * 0.2)
  if (g !== null && Number.isFinite(g)) return Math.max(0.3, Math.min(1, 0.35 + g * 1.1))
  if (status === 'harvest') return 0.95
  if (age !== null) return Math.max(0.3, Math.min(1, 0.3 + (age / DAYS_TO_HARVEST) * 0.65))
  return 0.55
}

export type PlantForm = 'none' | 'sprout' | 'young' | 'bush' | 'full'

/** The plant's shape by stage: two seed leaves, a few leaves, a bush, a full head ready to cut. */
export function plantForm(status: PodStatus, scale: number): PlantForm {
  if (status === 'empty') return 'none'
  if (status === 'seeded' && scale < 0.4) return 'sprout'
  if (status === 'harvest') return 'full'
  return scale < 0.6 ? 'young' : 'bush'
}

/** The stage a planned pod's plant is drawn at: full grown, so a plan shows what will stand in each pod. */
export const PLANNED_FORM: Exclude<PlantForm, 'none'> = 'full'

export function ageDays(plantedAt: string | null | undefined, now: Date = new Date()): number | null {
  if (!plantedAt) return null
  const t = Date.parse(plantedAt)
  return Number.isNaN(t) ? null : Math.max(0, (now.getTime() - t) / 86_400_000)
}
