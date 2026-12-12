import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import { Zone } from '../../plants/catalog'
import { catalogFor } from '../../plants/custom'
import { nurseryOutlook } from '../../plants/nursery'
import { localTime } from '../../scheduler/time'
import { NURSERY_PODS, type NurseryPod, type Store } from '../../store/types'
import type { Context } from '../context'
import { publicProcedure, router } from '../trpc'
import { PodOut, realDate } from './grow'

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date, YYYY-MM-DD').refine(realDate, 'is not a real date')
const Status = z.enum(['empty', 'planned', 'seeded', 'sprouted'])
const Trigger = z.enum(['harvest', 'date'])
const NurserySlot = z.number().int().min(1).max(NURSERY_PODS)
const TowerSlot = z.number().int().min(1).max(60)
const Fit = z.enum(['ideal', 'ok', 'outside'])
const Basis = z.enum(['empty', 'once', 'repeat', 'unknown'])

const NurseryPodOut = z.object({
  slot: z.number(), plant: z.string().nullable(), plantedAt: z.string().nullable(), status: Status, notes: z.string(),
  targetSlot: z.number().nullable(), trigger: Trigger.nullable(), triggerSlot: z.number().nullable(), triggerDate: z.string().nullable(), updatedAt: z.string(),
})
const Forecast = z.object({ slot: z.number(), plant: z.string().nullable(), plantId: z.string().nullable(), basis: Basis, freeOn: z.string().nullable(), freeBy: z.string().nullable(), reason: z.string() })
const Suggestion = z.object({ slot: z.number(), zone: Zone, fit: z.enum(['ideal', 'ok']), plant: z.string().nullable(), freeOn: z.string(), moveOn: z.string(), startBy: z.string(), reason: z.string() })
const Outlook = NurseryPodOut.extend({
  plantId: z.string().nullable(), readyOn: z.string().nullable(), freeOn: z.string().nullable(), freeBasis: z.union([Basis, z.literal('date')]).nullable(),
  moveOn: z.string().nullable(), startBy: z.string().nullable(), target: z.object({ zone: Zone, fit: Fit }).nullable(), suggestions: z.array(Suggestion), reason: z.string(),
})
const Fields = z.object({
  plant: z.string().trim().min(1).max(80),
  /** Null: planned, not sown yet. */
  plantedAt: Day.nullable(),
  status: Status,
  notes: z.string().max(500),
  targetSlot: TowerSlot.nullable(),
  trigger: Trigger.nullable(),
  triggerSlot: TowerSlot.nullable(),
  triggerDate: Day.nullable(),
})

const EMPTY = { plant: null, plantedAt: null, status: 'empty', notes: '', targetSlot: null, trigger: null, triggerSlot: null, triggerDate: null } as const

/** The fields given, so a spread leaves the rest as they were. */
const defined = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>

const now = (ctx: Context) => (ctx.now ?? (() => new Date()))()
const today = (ctx: Context) => localTime(now(ctx), ctx.store.settings.get().timezone).date

function outlook(ctx: Context) {
  return nurseryOutlook(ctx.store.nursery.list(), ctx.store.pods.list(), today(ctx), catalogFor(ctx.store))
}

/** Refuse a staging the forecast couldn't follow: a pod off the tower, a trigger with nothing to watch, or a sow date ahead of today. */
function check(store: Store, row: Omit<NurseryPod, 'slot' | 'updatedAt'>, day: string) {
  const pods = store.pods.list().length
  const bad = (message: string) => new TRPCError({ code: 'BAD_REQUEST', message })
  for (const s of [row.targetSlot, row.triggerSlot]) if (s !== null && s > pods) throw bad(`the tower has pods 1–${pods}; there is no pod ${s}`)
  if (row.trigger === 'date' && !row.triggerDate) throw bad('a date trigger needs triggerDate')
  if (row.trigger === 'harvest' && row.triggerSlot === null && row.targetSlot === null) throw bad('a harvest trigger needs triggerSlot or targetSlot')
  if (row.plantedAt && row.plantedAt > day) throw bad(`plantedAt ${row.plantedAt} is after today (${day}); stage it as planned (plantedAt null) instead`)
}

/** A plant's catalog name when the catalog knows it, else as given. */
function plantName(ctx: Context, plant: string) {
  return catalogFor(ctx.store).find(plant)?.name ?? plant
}

function changed(ctx: Context) {
  ctx.events.emit({ kind: 'mutation', path: 'nursery' })
}

export const nurseryRouter = router({
  list: publicProcedure
    .meta({ openapi: { method: 'GET', path: '/nursery', tags: ['nursery'], summary: 'The sprouting tray: each pod\'s plant, sow date and target tower pod, when it can move, when its tower pod frees, and where an untargeted one could go; plus when each tower pod is expected to free' } })
    .output(z.object({ nursery: z.array(Outlook), tower: z.array(Forecast) }))
    .query(({ ctx }) => outlook(ctx)),

  stage: publicProcedure
    .meta({ openapi: { method: 'POST', path: '/nursery/stage', tags: ['nursery'], summary: 'Put a plant in a nursery pod (the first empty one unless slot is given), sown today unless plantedAt says otherwise (null: planned, not sown yet), optionally aimed at a tower pod with a trigger' } })
    .input(Fields.partial().required({ plant: true }).extend({ slot: NurserySlot.optional(), status: Status.exclude(['empty']).optional() }))
    .output(Outlook)
    .mutation(({ ctx, input }) => {
      const { slot, ...fields } = input
      const pods = ctx.store.nursery.list()
      const at = slot !== undefined ? pods.find(p => p.slot === slot) : pods.find(p => p.status === 'empty')
      if (!at) throw new TRPCError({ code: 'CONFLICT', message: `the nursery's ${NURSERY_PODS} pods are full; transplant or clear one first` })
      if (at.status !== 'empty') throw new TRPCError({ code: 'CONFLICT', message: `nursery pod ${at.slot} holds ${at.plant}; use update to change it` })
      const day = today(ctx)
      const plantedAt = fields.plantedAt === undefined ? day : fields.plantedAt
      const row = {
        ...EMPTY,
        ...defined(fields),
        plant: plantName(ctx, fields.plant),
        plantedAt,
        status: fields.status ?? (plantedAt ? 'seeded' : 'planned'),
        notes: fields.notes ?? '',
      }
      check(ctx.store, row, day)
      ctx.store.nursery.update(at.slot, row, now(ctx).toISOString())
      changed(ctx)
      return outlook(ctx).nursery.find(n => n.slot === at.slot) as z.infer<typeof Outlook>
    }),

  update: publicProcedure
    .meta({ openapi: { method: 'PATCH', path: '/nursery/{slot}', tags: ['nursery'], summary: 'Change a nursery pod: plant, sow date, status (sprouted once it is up), notes, target tower pod and trigger; plant null or status empty clears it' } })
    .input(Fields.extend({ plant: Fields.shape.plant.nullable() }).partial().extend({ slot: NurserySlot }))
    .output(Outlook)
    .mutation(({ ctx, input }) => {
      const { slot, ...patch } = input
      const cur = ctx.store.nursery.list().find(p => p.slot === slot) as NurseryPod
      const ts = now(ctx).toISOString()
      if (patch.plant === null || patch.status === 'empty') ctx.store.nursery.update(slot, EMPTY, ts)
      else {
        const row = { ...cur, ...defined(patch), plant: patch.plant ? plantName(ctx, patch.plant) : cur.plant }
        if (!row.plant) throw new TRPCError({ code: 'BAD_REQUEST', message: `nursery pod ${slot} is empty; stage a plant in it first` })
        // A different trigger drops the other's slot or date unless given too.
        if (patch.trigger !== undefined && patch.trigger !== 'harvest' && patch.triggerSlot === undefined) row.triggerSlot = null
        if (patch.trigger !== undefined && patch.trigger !== 'date' && patch.triggerDate === undefined) row.triggerDate = null
        check(ctx.store, row, today(ctx))
        ctx.store.nursery.update(slot, Object.fromEntries(Object.keys(EMPTY).map(k => [k, row[k as keyof typeof EMPTY]])), ts)
      }
      changed(ctx)
      return outlook(ctx).nursery.find(n => n.slot === slot) as z.infer<typeof Outlook>
    }),

  transplant: publicProcedure
    .meta({ openapi: { method: 'POST', path: '/nursery/{slot}/transplant', tags: ['nursery'], summary: 'Move a nursery seedling into a tower pod (its target unless towerSlot is given) after the yCube has been moved: the tower pod takes its plant and nursery sow date, and the nursery pod is cleared; an occupied tower pod needs replace' } })
    .input(z.object({ slot: NurserySlot, towerSlot: TowerSlot.optional(), replace: z.boolean().default(false) }))
    .output(z.object({ tower: PodOut, nursery: NurseryPodOut }))
    .mutation(({ ctx, input }) => {
      const n = ctx.store.nursery.list().find(p => p.slot === input.slot) as NurseryPod
      if (n.status === 'empty' || !n.plant) throw new TRPCError({ code: 'BAD_REQUEST', message: `nursery pod ${n.slot} is empty` })
      if (n.status === 'planned') throw new TRPCError({ code: 'BAD_REQUEST', message: `${n.plant} in nursery pod ${n.slot} isn't sown yet` })
      const to = input.towerSlot ?? n.targetSlot
      if (to === null) throw new TRPCError({ code: 'BAD_REQUEST', message: `nursery pod ${n.slot} has no target; give towerSlot` })
      const dest = ctx.store.pods.list().find(p => p.slot === to)
      if (!dest) throw new TRPCError({ code: 'NOT_FOUND', message: `no pod ${to}` })
      if (dest.status !== 'empty' && !input.replace) throw new TRPCError({ code: 'CONFLICT', message: `pod ${to} still holds ${dest.plant ?? 'a plant'}; empty it once it is cut, or pass replace` })
      const ts = now(ctx).toISOString()
      const notes = [`from nursery pod ${n.slot}`, n.notes].filter(Boolean).join('; ')
      const tower = ctx.store.pods.update(to, { plant: n.plant, plantedAt: n.plantedAt, status: n.status === 'sprouted' ? 'growing' : 'seeded', notes, lastHarvestAt: null }, ts)
      const cleared = ctx.store.nursery.update(n.slot, EMPTY, ts)
      // Other seedlings aimed at that pod lost it: they get suggestions again.
      for (const o of ctx.store.nursery.list()) {
        if (o.targetSlot === to) ctx.store.nursery.update(o.slot, { targetSlot: null, trigger: null, triggerSlot: null, triggerDate: null }, ts)
      }
      ctx.events.emit({ kind: 'mutation', path: 'pods' })
      changed(ctx)
      return { tower, nursery: cleared }
    }),
})
