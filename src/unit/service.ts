/**
 * Setting the unit up as a Gardyn model (ADR-0037). The hardware daemon owns
 * the model and its cameras; core owns what the model means for the garden:
 * how many pods, on how many columns, and the tank.
 *
 * Nothing here runs until the owner picks a model. Picking one asks hald
 * first, so a refusal leaves core untouched, and a tower is never made smaller
 * while a pod it would lose holds something or a nursery seedling waits on it.
 */
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import { CameraName, CameraRotation, UnitModel, type CameraSetup, type SystemInfo } from '../hardware/contract'
import type { Context } from '../server/context'
import { podHolds, podsAwaited, PodsInUse, type DeviceSettings, type Store } from '../store/types'
import { CAMERAS } from '../vision/regions'
import { layoutOf, storeLayout, type UnitLayout } from './layout'
import { MAX_COLUMNS, MAX_PODS, OTHER_NAME, UNIT_PROFILES, unitProfile } from './models'

const Camera = z.object({ name: CameraName, rotate: CameraRotation })

/** What a model stands for, spelled out by whoever picks Other. */
export const OtherSetup = z.object({
  cameras: z.array(Camera).max(2).refine(c => new Set(c.map(x => x.name)).size === c.length, { message: 'a camera can only be named once' }),
  pods: z.number().int().min(1).max(MAX_PODS),
  columns: z.number().int().min(1).max(MAX_COLUMNS),
  tankCapacityL: z.number().positive().max(100),
  waterFullCm: z.number().min(0).max(100),
  waterEmptyCm: z.number().min(0).max(100),
}).refine(o => o.waterFullCm < o.waterEmptyCm, { message: 'the tank is nearer the sensor when full, so its full distance must be the smaller one', path: ['waterFullCm'] })
export type OtherSetup = z.infer<typeof OtherSetup>

export const SetUnitModel = z.object({
  model: UnitModel,
  /** With `other`, and only with it. */
  other: OtherSetup.optional(),
  /** Set the tank to the model's capacity and distances. Off keeps the unit's own, for a tank already calibrated. */
  tank: z.boolean().default(true),
})

const Profile = z.object({
  id: UnitModel,
  name: z.string(),
  verified: z.boolean(),
  pods: z.number(),
  columns: z.number(),
  cameras: z.array(Camera),
  tankCapacityL: z.number(),
  waterFullCm: z.number(),
  waterEmptyCm: z.number(),
})

export const UnitView = z.object({
  /** The models that can be picked, in order; Other is picked by name and has no entry. */
  profiles: z.array(Profile),
  /** hald's word on the model. Null before it has reported, or from a hald too old to have one. */
  model: z.object({ selected: UnitModel.nullable(), suggested: UnitModel.nullable(), suggestedWhy: z.string() }).nullable(),
  /** The cameras hald runs and how far each is turned; null with `model`. */
  cameras: z.array(Camera).nullable(),
  layout: z.object({
    pods: z.number(),
    columns: z.number(),
    cameras: z.array(z.object({ name: CameraName, pods: z.tuple([z.number(), z.number()]).nullable() })),
  }),
  tank: z.object({ capacityL: z.number(), fullCm: z.number(), emptyCm: z.number() }),
  /** Whether the tank's settings are some model's own, so a model's can replace them without losing a calibration. */
  tankIsDefault: z.boolean(),
})
export type UnitView = z.infer<typeof UnitView>

type Tank = Pick<DeviceSettings, 'tankCapacityL' | 'waterFullCm' | 'waterEmptyCm'>

function tankIsDefault(s: Tank): boolean {
  return UNIT_PROFILES.some(p => p.tankCapacityL === s.tankCapacityL && p.waterFullCm === s.waterFullCm && p.waterEmptyCm === s.waterEmptyCm)
}

export function unitView(ctx: Pick<Context, 'hal' | 'store'>): UnitView {
  const unit = ctx.hal.snapshot().system?.unitModel
  const s = ctx.store.settings.get()
  return {
    profiles: UNIT_PROFILES,
    model: unit ? { selected: unit.selected, suggested: unit.suggested, suggestedWhy: unit.suggestedWhy } : null,
    cameras: unit ? unit.cameras : null,
    layout: storeLayout(ctx.store),
    tank: { capacityL: s.tankCapacityL, fullCm: s.waterFullCm, emptyCm: s.waterEmptyCm },
    tankIsDefault: tankIsDefault(s),
  }
}

const sameLayout = (a: UnitLayout, b: UnitLayout) => JSON.stringify(a) === JSON.stringify(b)

/** "pod 18", "pods 18 and 22", "pods 18, 22 and 29". */
function podList(slots: number[]): string {
  const head = slots.slice(0, -1).join(', ')
  return `pod${slots.length === 1 ? '' : 's'} ${head ? `${head} and ` : ''}${slots.at(-1)}`
}

/**
 * Why a tower of `pods` pods can't be set up yet, or null: the pods past it
 * that hold something, or that a seedling in the nursery waits on (its target,
 * or the pod whose harvest it moves after).
 */
function inTheWay(store: Pick<Store, 'pods' | 'nursery'>, name: string, pods: number): string | null {
  const held = store.pods.list().filter(p => p.slot > pods && podHolds(p)).map(p => p.slot)
  if (held.length) return `${name} has ${pods} pods, and ${podList(held)} still hold${held.length === 1 ? 's' : ''} something. Empty ${held.length === 1 ? 'it' : 'them'} on the Grow page first.`
  const awaited = podsAwaited(store.nursery.list(), pods)
  if (awaited.length) return `${name} has ${pods} pods, and a nursery seedling is waiting on ${podList(awaited)}. Point it at another pod first.`
  return null
}

/** Boxes for another layout are on the wrong pods now: the owner's go with the settings, these are the ones the dot codes measured (#224). */
function dropMeasuredBoxes(store: Pick<Store, 'podCodes'>): void {
  for (const camera of CAMERAS) store.podCodes.setBoxes(camera, [])
}

/**
 * Set the unit up as `model`. In order: check no pod with something in it
 * would go, have hald take the model and swap its cameras, then make the pods,
 * the layout and (when asked) the tank match. Pod boxes placed or measured for
 * another layout are dropped, and HomeKit is republished when the cameras
 * changed, since it builds its accessories once.
 */
export async function setUnitModel(ctx: Context, input: z.infer<typeof SetUnitModel>): Promise<UnitView> {
  const preset = unitProfile(input.model)
  if (preset && input.other) throw new TRPCError({ code: 'BAD_REQUEST', message: `${preset.name} brings its own setup; only ${OTHER_NAME} takes one` })
  const target = preset ?? input.other
  if (!target) throw new TRPCError({ code: 'BAD_REQUEST', message: `${OTHER_NAME} needs its cameras, pods and tank spelled out` })
  const name = preset?.name ?? 'This setup'

  const { store } = ctx
  const blocked = inTheWay(store, name, target.pods)
  if (blocked) throw new TRPCError({ code: 'CONFLICT', message: blocked })

  // Read before hald is asked: its answer arrives after the new `system`, which core's layout may already have followed.
  const before = storeLayout(store)
  const camerasBefore = ctx.hal.snapshot().system?.caps.cameras ?? []
  const rotationBefore = rotations(ctx.hal.snapshot().system?.unitModel?.cameras)
  let verdict
  try {
    verdict = await ctx.hal.setUnitModel(input.model, preset ? undefined : target.cameras)
  }
  catch (e) {
    // It may have taken the model and only the answer went missing: asking again is safe, and finishes core's half.
    throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: `The hardware daemon didn't confirm the model (${(e as Error).message}). Try again.`, cause: e })
  }
  if (!verdict.ok) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: verdict.detail })

  const ts = (ctx.now?.() ?? new Date()).toISOString()
  try {
    store.pods.resize(target.pods, ts)
  }
  catch (e) {
    // A pod was planted, or a seedling aimed at one, while hald was being asked. hald has the model; core's half waits for the pod to be freed.
    if (e instanceof PodsInUse) throw new TRPCError({ code: 'CONFLICT', message: inTheWay(store, name, target.pods) ?? e.message })
    throw e
  }
  const cameras = camerasNow(ctx.hal.snapshot().system) ?? target.cameras.map(c => c.name)
  const unitLayout = { columns: target.columns, cameras }
  // Boxes are placed on the frame as it is saved, so a camera rotated another way moves them too.
  const boxesMoved = !sameLayout(before, layoutOf(target.pods, unitLayout)) || (rotationBefore !== null && rotationBefore !== rotations(target.cameras))
  store.settings.update({
    unitLayout,
    ...(!preset || input.tank ? { tankCapacityL: target.tankCapacityL, waterFullCm: target.waterFullCm, waterEmptyCm: target.waterEmptyCm } : null),
    // Boxes the owner placed for another layout are on the wrong pods now.
    ...(boxesMoved ? { podRegions: null } : null),
  })
  if (boxesMoved) dropMeasuredBoxes(store)
  for (const path of ['settings', 'pods', 'unit', ...(boxesMoved ? ['regions'] : [])]) ctx.events.emit({ kind: 'mutation', path })

  const camerasAfter = ctx.hal.snapshot().system?.caps.cameras ?? []
  if ([...camerasBefore].sort().join() !== [...camerasAfter].sort().join()) {
    // A failure shows under Settings › HomeKit; the model is set either way.
    await ctx.homekit?.rebuild().catch(() => undefined)
  }
  return unitView(ctx)
}

/** "upper:90,lower:0", to tell whether any camera's rotation changed; null when hald reported none. */
function rotations(cameras: CameraSetup[] | undefined): string | null {
  return cameras ? [...cameras].sort((a, b) => a.name.localeCompare(b.name)).map(c => `${c.name}:${c.rotate}`).join() : null
}

function camerasNow(system: SystemInfo | null): CameraSetup['name'][] | null {
  return system?.unitModel ? system.unitModel.cameras.map(c => c.name) : null
}

/**
 * Keep core's layout on the cameras hald runs. The two change together when
 * the model is picked here; this covers a model set on hald by other means
 * (its MQTT topic). A unit whose model was never picked is left alone, and so
 * is one whose hald reports no model.
 */
export function followHal(store: Pick<Store, 'pods' | 'settings' | 'podCodes'>, system: SystemInfo): boolean {
  const layout = store.settings.get().unitLayout
  const unit = system.unitModel
  if (!layout || !unit?.selected) return false
  const cameras = unit.cameras.map(c => c.name)
  if (cameras.join() === layout.cameras.join()) return false
  const before = storeLayout(store)
  const unitLayout = { ...layout, cameras }
  const boxesMoved = !sameLayout(before, layoutOf(before.pods, unitLayout))
  store.settings.update({ unitLayout, ...(boxesMoved ? { podRegions: null } : null) })
  if (boxesMoved) dropMeasuredBoxes(store)
  return true
}
