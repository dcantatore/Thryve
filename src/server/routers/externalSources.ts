import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import { SensorId } from '../../hardware/contract'
import { boostUrl } from '../../hardware/boost'
import { freshForMs } from '../../hardware/external'
import { hashToken, newSourceToken } from '../../hardware/sourceTokens'
import type { ExternalSource } from '../../store/types'
import type { Context } from '../context'
import { publicProcedure, router } from '../trpc'

const Name = z.string().trim().min(1).max(40)

/** A source as clients see it: never its token, nor the token's hash. */
const Source = z.object({
  id: z.number().int(),
  name: z.string(),
  createdAt: z.string(),
  /** Set once its token stopped working. */
  revokedAt: z.string().nullable(),
  lastPostAt: z.string().nullable(),
  /** The quantities it owns. */
  sensors: z.array(SensorId),
  /** What it says it is, and how often it reads (s); null until it has said. */
  model: z.string().nullable(),
  intervalS: z.number().nullable(),
  /** How long one of its readings stays current (s). */
  freshS: z.number(),
  /** When it says each probe was last calibrated. */
  calibrated: z.partialRecord(SensorId, z.string()),
  /** Where it is told when the pump runs (ADR 0035), as `address:port`, and why the last message didn't arrive; null while it isn't told. */
  boost: z.object({ at: z.string(), problem: z.string().nullable() }).nullable(),
})

function publicView(ctx: Context, { tokenHash, boostPort, boostAddress, ...s }: ExternalSource): z.infer<typeof Source> {
  void tokenHash
  const url = boostUrl({ revokedAt: s.revokedAt, boostPort, boostAddress })
  return { ...s, freshS: freshForMs(s.intervalS) / 1000, boost: url ? { at: url.slice('http://'.length, -'/api/boost'.length), problem: ctx.boost.problem(s.id) } : null }
}

function known(ctx: Context, id: number): ExternalSource {
  const s = ctx.store.externalSources.get(id)
  if (!s) throw new TRPCError({ code: 'NOT_FOUND', message: `no external source ${id}` })
  return s
}

/** Two live sources with one name couldn't be told apart in a refusal ("pH comes from …"). */
function nameFree(ctx: Context, name: string, except?: number): void {
  const taken = ctx.store.externalSources.list().some(s => s.id !== except && !s.revokedAt && s.name.toLowerCase() === name.toLowerCase())
  if (taken) throw new TRPCError({ code: 'CONFLICT', message: `another external source is called ${name}` })
}

/**
 * Devices that post readings to `POST /api/readings` (ADR 0033). Each has its
 * own token, shown once when it is made, so one device can be cut off alone.
 * Making one is a person's decision, like adding a probe: no MCP tool.
 */
export const externalSourcesRouter = router({
  list: publicProcedure
    .meta({ openapi: { method: 'GET', path: '/external-sources', tags: ['sensors'], summary: 'Devices registered to post readings, oldest first, with their last post, quantities and calibration dates' } })
    .output(z.array(Source))
    .query(({ ctx }) => ctx.store.externalSources.list().map(s => publicView(ctx, s))),
  create: publicProcedure
    .meta({ openapi: { method: 'POST', path: '/external-sources', tags: ['sensors'], summary: 'Register a device and get its token', description: 'The token is returned here and never again: core keeps only its hash. The device sends it as `Authorization: Bearer <token>` to `POST /api/readings`.' } })
    .input(z.object({ name: Name }))
    .output(z.object({ source: Source, token: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const token = newSourceToken()
      const tokenHash = await hashToken(token)
      // After the hash, with nothing awaited before the insert: two requests for one name can't both find it free.
      nameFree(ctx, input.name)
      const source = ctx.store.externalSources.add({ name: input.name, tokenHash }, (ctx.now?.() ?? new Date()).toISOString())
      ctx.events.emit({ kind: 'mutation', path: 'externalSources' })
      return { source: publicView(ctx, source), token }
    }),
  rename: publicProcedure
    .meta({ openapi: { method: 'PATCH', path: '/external-sources/{id}', tags: ['sensors'], summary: 'Rename a device' } })
    .input(z.object({ id: z.number().int(), name: Name }))
    .output(Source)
    .mutation(({ ctx, input }) => {
      known(ctx, input.id)
      nameFree(ctx, input.name, input.id)
      const source = ctx.store.externalSources.update(input.id, { name: input.name }) as ExternalSource
      ctx.events.emit({ kind: 'mutation', path: 'externalSources' })
      return publicView(ctx, source)
    }),
  revoke: publicProcedure
    .meta({ openapi: { method: 'DELETE', path: '/external-sources/{id}', tags: ['sensors'], summary: 'Revoke a device\'s token', description: 'Its token stops working, its readings leave the sensors at once and the quantities it owned are free for another source. Its history stays, and so does its row.' } })
    .input(z.object({ id: z.number().int() }))
    .output(Source)
    .mutation(({ ctx, input }) => {
      const was = known(ctx, input.id)
      if (was.revokedAt) return publicView(ctx, was)
      const source = ctx.store.externalSources.update(input.id, { revokedAt: (ctx.now?.() ?? new Date()).toISOString() }) as ExternalSource
      ctx.hal.dropExternal?.(input.id)
      ctx.events.emit({ kind: 'mutation', path: 'externalSources' })
      return publicView(ctx, source)
    }),
})
