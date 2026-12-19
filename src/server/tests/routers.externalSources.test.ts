import { describe, expect, it, vi } from 'vitest'
import { ExternalHal } from '../../hardware/external'
import { SimHal } from '../../hardware/sim'
import { hashToken, newSourceToken } from '../../hardware/sourceTokens'
import { createEventBus } from '../../lib/eventBus'
import { MemoryStore } from '../../store/memory'
import { createCore } from '../bootstrap'
import { appRouter } from '../routers/app'
import { createCallerFactory } from '../trpc'

function unit(now = () => new Date('2026-12-17T10:00:00.000Z')) {
  const store = new MemoryStore()
  const events = createEventBus()
  const hal = new ExternalHal(new SimHal({ tickMs: 0 }), { events, now })
  const core = createCore({ hal, store, events, version: 'test', now })
  const seen: string[] = []
  core.ctx.events.subscribe(e => e.kind === 'mutation' && seen.push(e.path))
  return { store, hal, seen, c: createCallerFactory(appRouter)(core.ctx) }
}

describe('source tokens', () => {
  it('are 160 random bits in hex behind a prefix that says what they are', () => {
    expect(newSourceToken(n => new Uint8Array(n).fill(0xab))).toBe(`spsrc_${'ab'.repeat(20)}`)
    expect(newSourceToken(() => new Uint8Array([0, 1, 15, 16, 255]))).toBe('spsrc_00010f10ff')
    const a = newSourceToken()
    expect(a).toMatch(/^spsrc_[0-9a-f]{40}$/)
    expect(newSourceToken()).not.toBe(a)
  })

  it('are stored as their SHA-256', async () => {
    expect(await hashToken('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(await hashToken('abd')).not.toBe(await hashToken('abc'))
  })
})

describe('externalSources router', () => {
  it('makes a source and shows its token once: afterwards only the hash exists', async () => {
    const { c, store, seen } = unit()
    expect(await c.externalSources.list()).toEqual([])
    const made = await c.externalSources.create({ name: '  pH box ' })
    expect(made.token).toMatch(/^spsrc_[0-9a-f]{40}$/)
    expect(made.source).toEqual({ id: made.source.id, name: 'pH box', createdAt: '2026-12-17T10:00:00.000Z', revokedAt: null, lastPostAt: null, sensors: [], model: null, intervalS: null, freshS: 180, calibrated: {}, boost: null })
    expect(seen).toEqual(['externalSources'])
    const stored = store.externalSources.get(made.source.id)
    expect(stored?.tokenHash).toBe(await hashToken(made.token))
    expect(JSON.stringify(store.externalSources.list())).not.toContain(made.token)
    // Nothing a client can ask for carries the token or its hash again.
    const listed = JSON.stringify([await c.externalSources.list(), await c.externalSources.rename({ id: made.source.id, name: 'Tank box' }), await c.externalSources.revoke({ id: made.source.id }), await c.settings.get()])
    expect(listed).not.toContain(made.token)
    expect(listed).not.toContain(stored?.tokenHash)
    expect(listed).not.toContain('tokenHash')
    // Each source has its own.
    expect((await c.externalSources.create({ name: 'Other' })).token).not.toBe(made.token)
  })

  it('gives a name asked for twice at once to one source only', async () => {
    const { c } = unit()
    const made = await Promise.allSettled([c.externalSources.create({ name: 'Tank' }), c.externalSources.create({ name: 'tank' })])
    expect(made.map(m => m.status)).toEqual(['fulfilled', 'rejected'])
    expect((made[1] as PromiseRejectedResult).reason).toMatchObject({ code: 'CONFLICT', message: 'another external source is called tank' })
    expect((await c.externalSources.list()).map(s => s.name)).toEqual(['Tank'])
  })

  it('wants a name of 1 to 40 characters that no other live source has', async () => {
    const { c } = unit()
    await expect(c.externalSources.create({ name: '   ' })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(c.externalSources.create({ name: 'x'.repeat(41) })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    const box = (await c.externalSources.create({ name: 'x'.repeat(40) })).source
    const esp = (await c.externalSources.create({ name: 'ESPHome' })).source
    await expect(c.externalSources.create({ name: 'esphome' })).rejects.toMatchObject({ code: 'CONFLICT', message: 'another external source is called esphome' })
    await expect(c.externalSources.rename({ id: box.id, name: 'ESPHOME' })).rejects.toMatchObject({ code: 'CONFLICT' })
    // Its own name in another case is a rename, not a clash.
    expect((await c.externalSources.rename({ id: esp.id, name: 'esphome' })).name).toBe('esphome')
    await expect(c.externalSources.rename({ id: 99, name: 'x' })).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'no external source 99' })
    // A revoked source's name is free again.
    await c.externalSources.revoke({ id: esp.id })
    expect((await c.externalSources.create({ name: 'esphome' })).source.name).toBe('esphome')
    expect((await c.externalSources.list()).map(s => [s.name, s.revokedAt !== null])).toEqual([['x'.repeat(40), false], ['esphome', true], ['esphome', false]])
  })

  it('renames without touching anything else, and says it changed', async () => {
    const { c, store, seen } = unit()
    const { source } = await c.externalSources.create({ name: 'pH box' })
    store.externalSources.update(source.id, { sensors: ['ph'], intervalS: 600, model: 'seedypod-sensors 0.1.0', calibrated: { ph: '2026-12-15T09:00:00.000Z' } })
    store.externalSources.posted(source.id, '2026-12-17T09:59:00.000Z')
    seen.length = 0
    expect(await c.externalSources.rename({ id: source.id, name: 'Tank box' })).toEqual({ id: source.id, name: 'Tank box', createdAt: '2026-12-17T10:00:00.000Z', revokedAt: null, lastPostAt: '2026-12-17T09:59:00.000Z', sensors: ['ph'], model: 'seedypod-sensors 0.1.0', intervalS: 600, freshS: 900, calibrated: { ph: '2026-12-15T09:00:00.000Z' }, boost: null })
    expect(seen).toEqual(['externalSources'])
  })

  it('revokes once: the readings leave, the row and what it owned stay on record', async () => {
    let now = Date.parse('2026-12-17T10:00:00.000Z')
    const { c, hal, store, seen } = unit(() => new Date(now))
    const { source } = await c.externalSources.create({ name: 'pH box' })
    store.externalSources.update(source.id, { sensors: ['ph'] })
    hal.offerExternal(source.id, 'ph', { ts: new Date(now).toISOString(), value: 6.1, unit: 'pH', quality: 'good' }, 180_000)
    expect((await c.sensors.latest()).ph?.value).toBe(6.1)
    const drop = vi.spyOn(hal, 'dropExternal')
    seen.length = 0
    now += 60_000
    const revoked = await c.externalSources.revoke({ id: source.id })
    expect(revoked).toMatchObject({ id: source.id, revokedAt: '2026-12-17T10:01:00.000Z', sensors: ['ph'] })
    expect(drop).toHaveBeenCalledWith(source.id)
    expect((await c.sensors.latest()).ph).toBeUndefined()
    expect(seen).toEqual(['sensors', 'externalSources'])
    // Again is no change: the first time stands, and nothing is announced.
    now += 60_000
    expect(await c.externalSources.revoke({ id: source.id })).toEqual(revoked)
    expect(drop).toHaveBeenCalledTimes(1)
    expect(seen).toEqual(['sensors', 'externalSources'])
    await expect(c.externalSources.revoke({ id: 99 })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('revokes on a core whose hardware client takes no external readings', async () => {
    const store = new MemoryStore()
    const c = createCallerFactory(appRouter)(createCore({ hal: new SimHal({ tickMs: 0 }), store, version: 'test' }).ctx)
    const { source } = await c.externalSources.create({ name: 'pH box' })
    expect((await c.externalSources.revoke({ id: source.id })).revokedAt).not.toBeNull()
  })
})
