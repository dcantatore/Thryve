import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import { SimHal } from '../../hardware/sim'
import { createEventBus } from '../../lib/eventBus'
import { createMcpServer } from '../../mcp/server'
import { MemoryStore } from '../../store/memory'
import { createCore } from '../bootstrap'
import { appRouter } from '../routers/app'
import { createCallerFactory } from '../trpc'

function rig() {
  const store = new MemoryStore(30)
  store.settings.update({ timezone: 'America/Los_Angeles' })
  const events = createEventBus()
  const paths: string[] = []
  events.subscribe((e) => {
    if (e.kind === 'mutation') paths.push(e.path)
  })
  // 18:00 UTC on the 12th is still the 12th in Los Angeles.
  const core = createCore({ hal: new SimHal({ tickMs: 0 }), store, events, version: 'test', now: () => new Date('2026-12-12T18:00:00Z') })
  return { store, core, paths, c: createCallerFactory(appRouter)(core.ctx) }
}

const nurseryPod = (store: MemoryStore, slot: number) => store.nursery.list().find(p => p.slot === slot)
const towerPod = (store: MemoryStore, slot: number) => store.pods.list().find(p => p.slot === slot)

describe('nursery.stage', () => {
  it('stages into the first empty pod, sown today, under the catalog\'s name, with suggestions until it has a target', async () => {
    const { c, paths } = rig()
    await c.grow.updatePod({ slot: 9, plant: 'Butterhead', plantedAt: '2026-12-10', status: 'growing' })
    const s = await c.nursery.stage({ plant: 'sage' })
    expect(s).toMatchObject({ slot: 1, plant: 'Sage', plantedAt: '2026-12-12', status: 'seeded', plantId: 'sage', readyOn: '2027-01-02', targetSlot: null })
    expect(s.suggestions[0]).toMatchObject({ slot: 4, zone: 'medium', fit: 'ideal', freeOn: '2026-12-12' })
    expect(paths).toContain('nursery')
    expect((await c.nursery.stage({ plant: 'Mystery weed', plantedAt: null })).plant).toBe('Mystery weed')
    expect((await c.nursery.list()).nursery.find(n => n.slot === 2)).toMatchObject({ status: 'planned', plantedAt: null })
  })

  it('aims at a tower pod with a trigger, and forecasts the move', async () => {
    const { c } = rig()
    await c.grow.updatePod({ slot: 9, plant: 'Butterhead', plantedAt: '2026-12-10', status: 'growing' })
    const s = await c.nursery.stage({ plant: 'Red Sorrel', slot: 3, plantedAt: '2026-12-01', status: 'sprouted', targetSlot: 9, trigger: 'harvest' })
    expect(s).toMatchObject({ slot: 3, freeOn: '2027-01-09', freeBasis: 'once', moveOn: '2027-01-09', startBy: '2026-12-26', target: { zone: 'medium', fit: 'ideal' }, suggestions: [] })
    const list = await c.nursery.list()
    expect(list.tower.find(f => f.slot === 9)).toMatchObject({ basis: 'once', freeOn: '2027-01-09', freeBy: '2027-02-08' })
  })

  it('refuses a full slot, a full tray, a pod off the tower, an unwatched trigger and a sow date ahead', async () => {
    const { c } = rig()
    await c.nursery.stage({ plant: 'Sage', slot: 2 })
    await expect(c.nursery.stage({ plant: 'Basil', slot: 2 })).rejects.toMatchObject({ code: 'CONFLICT', message: 'nursery pod 2 holds Sage; use update to change it' })
    await expect(c.nursery.stage({ plant: 'Basil', targetSlot: 31 })).rejects.toThrow(/there is no pod 31/)
    await expect(c.nursery.stage({ plant: 'Basil', trigger: 'date' })).rejects.toThrow(/needs triggerDate/)
    await expect(c.nursery.stage({ plant: 'Basil', trigger: 'harvest' })).rejects.toThrow(/needs triggerSlot or targetSlot/)
    await expect(c.nursery.stage({ plant: 'Basil', plantedAt: '2026-12-13' })).rejects.toThrow(/after today \(2026-12-12\)/)
    await expect(c.nursery.stage({ plant: 'Basil', plantedAt: '2026-02-30' })).rejects.toThrow(/not a real date/)
    for (let i = 0; i < 9; i++) await c.nursery.stage({ plant: 'Basil' })
    await expect(c.nursery.stage({ plant: 'Basil' })).rejects.toMatchObject({ code: 'CONFLICT', message: 'the nursery\'s 10 pods are full; transplant or clear one first' })
  })
})

describe('nursery.update', () => {
  it('changes a pod field by field, swapping a trigger drops the other\'s slot or date, and plant null clears it', async () => {
    const { c, store } = rig()
    await c.nursery.stage({ plant: 'Tarragon', targetSlot: 5, trigger: 'harvest', triggerSlot: 6 })
    expect(await c.nursery.update({ slot: 1, status: 'sprouted', notes: 'two up' })).toMatchObject({ status: 'sprouted', notes: 'two up', trigger: 'harvest', triggerSlot: 6 })
    expect(await c.nursery.update({ slot: 1, trigger: 'date', triggerDate: '2027-02-01' })).toMatchObject({ trigger: 'date', triggerSlot: null, triggerDate: '2027-02-01', freeOn: '2027-02-01', freeBasis: 'date' })
    expect(await c.nursery.update({ slot: 1, trigger: null })).toMatchObject({ trigger: null, triggerDate: null, targetSlot: 5 })
    expect(await c.nursery.update({ slot: 1, plant: 'chives' })).toMatchObject({ plant: 'Chives', plantId: 'chives' })
    await c.nursery.update({ slot: 1, plant: null })
    expect(nurseryPod(store, 1)).toMatchObject({ plant: null, status: 'empty', targetSlot: null, notes: '' })
    await c.nursery.stage({ plant: 'Basil' })
    await c.nursery.update({ slot: 1, status: 'empty' })
    expect(nurseryPod(store, 1)?.plant).toBeNull()
  })

  it('refuses to edit an empty pod, or a change the forecast couldn\'t follow', async () => {
    const { c } = rig()
    await expect(c.nursery.update({ slot: 4, notes: 'x' })).rejects.toThrow(/nursery pod 4 is empty; stage a plant in it first/)
    await c.nursery.stage({ plant: 'Basil' })
    await expect(c.nursery.update({ slot: 1, trigger: 'date' })).rejects.toThrow(/needs triggerDate/)
  })
})

describe('nursery.transplant', () => {
  it('moves the seedling into its target with its nursery sow date, clears the nursery pod and frees the target for others', async () => {
    const { c, store, paths } = rig()
    await c.nursery.stage({ plant: 'Sage', plantedAt: '2026-11-20', status: 'sprouted', targetSlot: 9, notes: 'strongest of three' })
    await c.nursery.stage({ plant: 'Basil', targetSlot: 9 })
    await c.nursery.stage({ plant: 'Mint', targetSlot: 2 })
    const out = await c.nursery.transplant({ slot: 1 })
    expect(out.tower).toMatchObject({ slot: 9, plant: 'Sage', plantedAt: '2026-11-20', status: 'growing', notes: 'from nursery pod 1; strongest of three', lastHarvestAt: null })
    expect(out.nursery).toMatchObject({ slot: 1, plant: null, status: 'empty' })
    expect(nurseryPod(store, 2)).toMatchObject({ plant: 'Basil', targetSlot: null })
    expect(nurseryPod(store, 3)).toMatchObject({ plant: 'Mint', targetSlot: 2 })
    expect(paths).toEqual(expect.arrayContaining(['pods', 'nursery']))
  })

  it('takes another tower pod when told, as seeded if it hasn\'t come up', async () => {
    const { c, store } = rig()
    await c.nursery.stage({ plant: 'Chives', plantedAt: '2026-12-05' })
    await c.nursery.transplant({ slot: 1, towerSlot: 3 })
    expect(towerPod(store, 3)).toMatchObject({ plant: 'Chives', plantedAt: '2026-12-05', status: 'seeded', notes: 'from nursery pod 1' })
  })

  it('refuses an empty or unsown seedling, no target, and an occupied pod unless replace', async () => {
    const { c, store } = rig()
    await expect(c.nursery.transplant({ slot: 1 })).rejects.toThrow(/nursery pod 1 is empty/)
    await c.nursery.stage({ plant: 'Sage', plantedAt: null })
    await expect(c.nursery.transplant({ slot: 1, towerSlot: 3 })).rejects.toThrow(/Sage in nursery pod 1 isn't sown yet/)
    await c.nursery.stage({ plant: 'Basil' })
    await expect(c.nursery.transplant({ slot: 2 })).rejects.toThrow(/has no target; give towerSlot/)
    await c.grow.updatePod({ slot: 4, plant: 'Romaine', plantedAt: '2026-10-01', status: 'harvest' })
    await expect(c.nursery.transplant({ slot: 2, towerSlot: 4 })).rejects.toMatchObject({ code: 'CONFLICT', message: 'pod 4 still holds Romaine; empty it once it is cut, or pass replace' })
    await c.nursery.transplant({ slot: 2, towerSlot: 4, replace: true })
    expect(towerPod(store, 4)).toMatchObject({ plant: 'Basil', status: 'seeded' })
  })

  it('refuses a tower pod a Studio does not have', async () => {
    const store = new MemoryStore(16)
    const core = createCore({ hal: new SimHal({ tickMs: 0 }), store, version: 'test', now: () => new Date('2026-12-12T18:00:00Z') })
    const c = createCallerFactory(appRouter)(core.ctx)
    await c.nursery.stage({ plant: 'Basil' })
    await expect(c.nursery.transplant({ slot: 1, towerSlot: 20 })).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'no pod 20' })
  })
})

describe('applying plans with the nursery', () => {
  it('keeps the nursery sow date on the tower pods a plan seeds, and refuses a date ahead', async () => {
    const { c, store } = rig()
    await c.planner.savePlan({ id: 'p', name: 'Herbs', model: 'home', mode: 'batch', plants: [{ plantId: 'sage', count: 1 }] })
    await expect(c.planner.applyPlan({ id: 'p', sownOn: '2026-12-13' })).rejects.toThrow(/sownOn 2026-12-13 is after today/)
    const r = await c.planner.applyPlan({ id: 'p', sownOn: '2026-11-25' })
    expect(towerPod(store, r.seeded[0] as number)).toMatchObject({ plant: 'Sage', plantedAt: '2026-11-25', status: 'seeded' })
  })

  it('writes a nursery plan onto the nursery\'s pods, around what is already there, and leaves the tower alone', async () => {
    const { c, store } = rig()
    await c.nursery.stage({ plant: 'Mint' })
    await c.grow.updatePod({ slot: 2, plant: 'Basil', status: 'growing' })
    await c.planner.savePlan({ id: 'n', name: 'Tray', model: 'nursery', mode: 'staggered', plants: [{ plantId: 'butterhead', count: 2 }], start: '2026-12-12' })
    const plan = await c.planner.plan({ id: 'n' })
    expect(plan.layout.assignments.map(a => a.slot)).toEqual([2, 3])
    const r = await c.planner.applyPlan({ id: 'n', sownOn: '2026-12-10' })
    expect(r.seeded).toEqual([2])
    expect(r.scheduled).toEqual([{ slot: 3, plantName: 'Butterhead', sowOn: plan.sowing[1]?.sowOn }])
    expect(nurseryPod(store, 2)).toMatchObject({ plant: 'Butterhead', plantedAt: '2026-12-10', status: 'seeded' })
    expect(nurseryPod(store, 3)).toMatchObject({ plant: 'Butterhead', plantedAt: null, status: 'planned' })
    expect(towerPod(store, 2)?.plant).toBe('Basil')
    expect(store.grow.current()).toBeNull()
    expect(await c.planner.bestSpots({ model: 'nursery', plantId: 'basil', limit: 2 })).toEqual([expect.objectContaining({ slot: 4 }), expect.objectContaining({ slot: 5 })])
  })
})

describe('nursery over MCP', () => {
  it('stages, lists, updates and transplants', async () => {
    const { core, store } = rig()
    const [a, b] = InMemoryTransport.createLinkedPair()
    await createMcpServer(core.ctx).connect(a)
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(b)
    const call = async <T>(name: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name, arguments: args }) as { isError?: boolean, content: Array<{ text: string }> }
      if (r.isError) throw new Error(r.content[0]?.text)
      return JSON.parse(r.content[0]?.text ?? '') as T
    }
    store.pods.update(9, { plant: 'Butterhead', plantedAt: '2026-12-10', status: 'growing' }, 't')
    expect(await call('stage_nursery', { plant: 'Sage', planted_at: '2026-12-01', target_slot: 9, trigger: 'harvest', trigger_slot: 9 })).toMatchObject({ slot: 1, freeOn: '2027-01-09' })
    expect(await call('stage_nursery', { plant: 'Tarragon', slot: 5, planted_at: null, status: 'planned', trigger: 'date', trigger_date: '2027-01-20', target_slot: 6, notes: 'when the basil goes' })).toMatchObject({ slot: 5, startBy: '2027-01-06' })
    const list = await call<{ nursery: Array<{ slot: number, plant: string | null }>, tower: unknown[] }>('list_nursery')
    expect(list.nursery.filter(n => n.plant).map(n => n.slot)).toEqual([1, 5])
    expect(list.tower).toHaveLength(30)
    expect(await call('update_nursery', { slot: 1, status: 'sprouted', target_slot: null, trigger: null, trigger_slot: null, trigger_date: null, planted_at: '2026-12-02', notes: 'up' })).toMatchObject({ status: 'sprouted', targetSlot: null, plantedAt: '2026-12-02' })
    await call('update_nursery', { slot: 5, plant: null })
    store.pods.update(9, { plant: null, plantedAt: null, status: 'empty' }, 't')
    expect(await call('transplant', { nursery_slot: 1, tower_slot: 9 })).toMatchObject({ tower: { slot: 9, plant: 'Sage', plantedAt: '2026-12-02', status: 'growing' } })
    await call('stage_nursery', { plant: 'Basil' })
    store.pods.update(10, { plant: 'Mint', status: 'growing' }, 't')
    await expect(call('transplant', { nursery_slot: 1, tower_slot: 10 })).rejects.toThrow(/pod 10 still holds Mint/)
    await call('transplant', { nursery_slot: 1, tower_slot: 10, replace: true })
    await call('save_plan', { id: 'p', name: 'p', model: 'home', plants: [{ plantId: 'chives', count: 1 }] })
    expect(await call('apply_plan', { id: 'p', sown_on: '2026-12-01' })).toMatchObject({ seeded: [expect.any(Number)] })
    await client.close()
  })
})
