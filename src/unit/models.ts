/**
 * The Gardyn models a unit can be set up as, and what each one stands for.
 * The cameras and their rotation are the hardware daemon's to apply (hald's
 * `unit_cameras` holds the same facts); the pods, the tower's columns and the
 * tank are core's. A model changes no pin, address or safety limit: the stock
 * firmware's own profiles share those across every model listed here.
 *
 * Pods, columns, cameras and tank capacity are Gardyn's published figures
 * (a Home holds 30 yCubes on three columns over a 5 gallon tank, with a camera
 * on each light bar; a Studio 16 on two over 4 gallons, with one camera). The
 * tank distances are measured: a Home's are the long-standing defaults, a
 * Studio's empty reading comes from a Studio 2.0. Its full reading has not
 * been measured yet and stays at the Home's.
 */
import type { CameraSetup, UnitModel } from '../hardware/contract'

export type PresetModel = Exclude<UnitModel, 'other'>

export interface UnitProfile {
  id: PresetModel
  name: string
  /** Whether this project has run on one. The rest go by Gardyn's published specifications. */
  verified: boolean
  pods: number
  columns: number
  cameras: CameraSetup[]
  /** Whether the cameras sit behind a USB hub (a Home) or one plugs straight into the Pi (a Studio). */
  hub: boolean
  tankCapacityL: number
  /** Ranger distance to the water when the tank was just filled, and when the pump would run dry (cm). */
  waterFullCm: number
  waterEmptyCm: number
}

const HOME = {
  pods: 30,
  columns: 3,
  cameras: [{ name: 'upper', rotate: 0 }, { name: 'lower', rotate: 0 }],
  hub: true,
  tankCapacityL: 19,
  waterFullCm: 5,
  waterEmptyCm: 20,
} satisfies Omit<UnitProfile, 'id' | 'name' | 'verified'>

const STUDIO = {
  pods: 16,
  columns: 2,
  cameras: [{ name: 'upper', rotate: 90 }],
  hub: false,
  tankCapacityL: 15,
  waterFullCm: 5,
  waterEmptyCm: 22.8,
} satisfies Omit<UnitProfile, 'id' | 'name' | 'verified'>

/** In the order the picker lists them. */
export const UNIT_PROFILES: UnitProfile[] = [
  { id: 'home_1_2', name: 'Home 1.0 / 2.0', verified: true, ...HOME },
  { id: 'home_3', name: 'Home 3.0', verified: true, ...HOME },
  { id: 'home_4', name: 'Home 4.0', verified: false, ...HOME },
  { id: 'studio_1', name: 'Studio 1.0', verified: false, ...STUDIO },
  { id: 'studio_2', name: 'Studio 2.0', verified: true, ...STUDIO },
]

export const OTHER_NAME = 'Other'

/** The most pods and columns a unit set up as Other can have, and the camera names it can use. */
export const MAX_PODS = 30
export const MAX_COLUMNS = 3

export function unitProfile(model: UnitModel | null | undefined): UnitProfile | null {
  return UNIT_PROFILES.find(p => p.id === model) ?? null
}

export function unitModelName(model: UnitModel | null | undefined): string | null {
  return model === 'other' ? OTHER_NAME : unitProfile(model)?.name ?? null
}
