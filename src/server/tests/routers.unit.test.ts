import { describe, expect, it, vi } from 'vitest'
import { SimHal } from '../../hardware/sim'
import type { HomeKitControl, HomeKitStatus } from '../../homekit/types'
import { createEventBus, type CoreEvent } from '../../lib/eventBus'
import { MemoryStore } from '../../store/memory'
import { createCore } from '../bootstrap'
import { openApiDocument } from '../openapi'
import { appRouter } from '../routers/app'
import { createCallerFactory } from '../trpc'

const HK: HomeKitStatus = { enabled: true, running: true, transitioning: false, setupCode: null, setupURI: null, qrSvg: null, pairedControllers: 1, error: null }

function setup(o: { hal?: SimHal, homekit?: Partial<HomeKitControl> } = {}) {
  const hal = o.hal ?? new SimHal({ tickMs: 0 })
  const store = new MemoryStore()
  const events = createEventBus()
  const seen: CoreEvent[] = []
  events.subscribe(e => seen.push(e))
  const rebuild = vi.fn(async () => HK)
  const homekit = { status: async () => HK, setEnabled: async () => HK, resetPairing: async () => HK, rebuild, seedProbe: () => ({ resolved: 'random' as const, sources: [], identity: null }), debug: () => ({ until: null }), attach: vi.fn(), shutdown: vi.fn(async () => undefined), ...o.homekit }
  const core = createCore({ hal, store, events, version: 'test', homekit, now: () => new Date('2026-12-23T10:00:00Z') })
  const mutations = () => seen.flatMap(e => (e.kind === 'mutation' ? [e.path] : []))
  return { c: createCallerFactory(appRouter)(core.ctx), hal, store, rebuild, mutations, seen }
}

const OTHER = { cameras: [{ name: 'upper' as const, rotate: 180 as const }], pods: 12, columns: 2, tankCapacityL: 10, waterFullCm: 4, waterEmptyCm: 18 }

describe('unit router', () => {
  it('before a model is picked: nothing chosen, hald\'s suggestion, and a Home\'s layout', async () => {
    const { c } = setup()
    const u = await c.unit.get()
    expect(u.model).toEqual({ selected: null, suggested: 'home_3', suggestedWhy: 'simulated hardware' })
    expect(u.cameras).toEqual([{ name: 'upper', rotate: 0 }, { name: 'lower', rotate: 0 }])
    expect(u.layout).toEqual({ pods: 30, columns: 3, cameras: [{ name: 'upper', pods: [1, 15] }, { name: 'lower', pods: [16, 30] }] })
    expect(u.tank).toEqual({ capacityL: 19, fullCm: 5, emptyCm: 20 })
    expect(u.tankIsDefault).toBe(true)
    expect(u.profiles.map(p => p.id)).toEqual(['home_1_2', 'home_3', 'home_4', 'studio_1', 'studio_2'])
  })

  it('a hald too old to have a model reports none, and refuses one without touching core', async () => {
    const { c, store, mutations } = setup({ hal: new SimHal({ tickMs: 0, noUnitModel: true }) })
    expect((await c.unit.get()).model).toBeNull()
    expect((await c.unit.get()).cameras).toBeNull()
    await expect(c.unit.setModel({ model: 'studio_2' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: 'this hald can\'t be set up as a model; update it' })
    expect(store.pods.list()).toHaveLength(30)
    expect(store.settings.get().unitLayout).toBeNull()
    expect(mutations()).toEqual([])
  })

  it('picking a Studio sets its camera, its 16 pods on two columns and its tank in one go', async () => {
    const { c, hal, store, mutations } = setup()
    store.pods.update(4, { plant: 'Basil', status: 'growing' }, '2026-12-01T00:00:00Z')
    const u = await c.unit.setModel({ model: 'studio_2' })
    // hald: one camera, turned on its side.
    expect(hal.snapshot().system?.unitModel).toMatchObject({ selected: 'studio_2', cameras: [{ name: 'upper', rotate: 90 }] })
    expect(hal.snapshot().system?.caps.cameras).toEqual(['upper'])
    // core: the pods, the layout and the tank.
    expect(u.model?.selected).toBe('studio_2')
    expect(u.cameras).toEqual([{ name: 'upper', rotate: 90 }])
    expect(u.layout).toEqual({ pods: 16, columns: 2, cameras: [{ name: 'upper', pods: [1, 16] }] })
    expect(u.tank).toEqual({ capacityL: 15, fullCm: 5, emptyCm: 22.8 })
    expect(store.pods.list().map(p => p.slot)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1))
    expect(store.pods.list()[3]).toMatchObject({ slot: 4, plant: 'Basil', status: 'growing' })
    expect(store.settings.get()).toMatchObject({ unitLayout: { columns: 2, cameras: ['upper'] }, tankCapacityL: 15, waterFullCm: 5, waterEmptyCm: 22.8 })
    expect(mutations()).toEqual(expect.arrayContaining(['settings', 'pods', 'unit', 'regions']))
    expect(await c.unit.get()).toEqual(u)
    // The pages that read the pods see 16.
    expect(await c.grow.pods()).toHaveLength(16)
  })

  it('never makes the tower smaller while a pod it would lose holds something', async () => {
    const { c, hal, store, mutations } = setup()
    store.pods.update(18, { plant: 'Mint', status: 'growing' }, 't')
    store.pods.update(22, { status: 'seeded' }, 't')
    store.pods.update(29, { notes: 'cracked cup' }, 't')
    await expect(c.unit.setModel({ model: 'studio_2' })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Studio 2.0 has 16 pods, and pods 18, 22 and 29 still hold something. Empty them on the Grow page first.',
    })
    // Refused before hald was asked: nothing anywhere has changed.
    expect(hal.snapshot().system?.unitModel?.selected).toBeNull()
    expect(hal.snapshot().system?.caps.cameras).toEqual(['upper', 'lower'])
    expect(store.pods.list()).toHaveLength(30)
    expect(store.settings.get()).toMatchObject({ unitLayout: null, tankCapacityL: 19 })
    expect(mutations()).toEqual([])

    store.pods.update(18, { plant: null, status: 'empty' }, 't')
    store.pods.update(22, { status: 'empty' }, 't')
    await expect(c.unit.setModel({ model: 'studio_2' })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('pod 29 still holds something. Empty it on') })
    store.pods.update(29, { notes: '' }, 't')
    expect((await c.unit.setModel({ model: 'studio_2' })).layout.pods).toBe(16)
  })

  it('never makes the tower smaller while a nursery seedling waits on a pod it would lose', async () => {
    const { c, hal, store, mutations } = setup()
    store.nursery.update(2, { plant: 'Sage', status: 'seeded', targetSlot: 22, trigger: 'harvest', triggerSlot: 25 }, 't')
    await expect(c.unit.setModel({ model: 'studio_2' })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Studio 2.0 has 16 pods, and a nursery seedling is waiting on pods 22 and 25. Point it at another pod first.',
    })
    // Refused before hald was asked, and the seedling's plan is as it was.
    expect(hal.snapshot().system?.unitModel?.selected).toBeNull()
    expect(store.pods.list()).toHaveLength(30)
    expect(store.nursery.list()[1]).toMatchObject({ plant: 'Sage', targetSlot: 22, triggerSlot: 25 })
    expect(mutations()).toEqual([])

    store.nursery.update(2, { targetSlot: 9, triggerSlot: null }, 't')
    expect((await c.unit.setModel({ model: 'studio_2' })).layout.pods).toBe(16)
    expect(store.nursery.list()[1]).toMatchObject({ plant: 'Sage', targetSlot: 9 })
  })

  it('a refusal from hald leaves core as it was', async () => {
    const { c, hal, store, mutations } = setup()
    vi.spyOn(hal, 'setUnitModel').mockResolvedValueOnce({ requestId: 'r', ok: false, detail: 'the upper camera is taking a photo; try again in a moment' })
    await expect(c.unit.setModel({ model: 'studio_2' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: 'the upper camera is taking a photo; try again in a moment' })
    vi.spyOn(hal, 'setUnitModel').mockRejectedValueOnce(new Error('hald did not answer the model request within 10000 ms'))
    await expect(c.unit.setModel({ model: 'studio_2' })).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: 'The hardware daemon didn\'t confirm the model (hald did not answer the model request within 10000 ms). Try again.' })
    expect(store.pods.list()).toHaveLength(30)
    expect(store.settings.get().unitLayout).toBeNull()
    expect(mutations()).toEqual([])
  })

  it('a pod planted while hald was being asked is still never dropped: the answer is the same refusal', async () => {
    const { c, hal, store } = setup()
    const ask = hal.setUnitModel.bind(hal)
    vi.spyOn(hal, 'setUnitModel').mockImplementationOnce(async (model, cameras) => {
      const verdict = await ask(model, cameras)
      store.pods.update(20, { plant: 'Basil', status: 'seeded' }, 't')
      return verdict
    })
    await expect(c.unit.setModel({ model: 'studio_2' })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('pod 20 still holds something') })
    expect(store.pods.list()).toHaveLength(30)
    expect(store.pods.list()[19]).toMatchObject({ slot: 20, plant: 'Basil' })
    // hald has the model by now; emptying the pod and asking again finishes core's half.
    expect(hal.snapshot().system?.unitModel?.selected).toBe('studio_2')
    store.pods.update(20, { plant: null, status: 'empty' }, 't')
    expect((await c.unit.setModel({ model: 'studio_2' })).layout.pods).toBe(16)
  })

  it('a camera rotated another way moves the pod boxes too, though it sees the same pods', async () => {
    const { c, store, mutations } = setup()
    const other = { cameras: [{ name: 'upper' as const, rotate: 0 as const }], pods: 12, columns: 2, tankCapacityL: 10, waterFullCm: 4, waterEmptyCm: 18 }
    await c.unit.setModel({ model: 'other', other })
    const boxes = { upper: { 3: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } } }
    store.settings.update({ podRegions: boxes })
    // Nothing about the cameras changes: the boxes stay.
    await c.unit.setModel({ model: 'other', other: { ...other, tankCapacityL: 11 } })
    expect(store.settings.get().podRegions).toEqual(boxes)
    const before = mutations().length
    await c.unit.setModel({ model: 'other', other: { ...other, cameras: [{ name: 'upper', rotate: 90 }] } })
    expect(store.settings.get().podRegions).toBeNull()
    expect(mutations().slice(before)).toContain('regions')
  })

  it('going back to a Home gives the tower its 30 pods and second camera again', async () => {
    const { c, store } = setup()
    await c.unit.setModel({ model: 'studio_2' })
    const u = await c.unit.setModel({ model: 'home_3' })
    expect(u.layout).toEqual({ pods: 30, columns: 3, cameras: [{ name: 'upper', pods: [1, 15] }, { name: 'lower', pods: [16, 30] }] })
    expect(u.tank).toEqual({ capacityL: 19, fullCm: 5, emptyCm: 20 })
    expect(store.pods.list()).toHaveLength(30)
    expect(store.pods.list()[16]).toMatchObject({ slot: 17, status: 'empty', plant: null, statusSince: '2026-12-23T10:00:00.000Z' })
  })

  it('a tank the owner calibrated is kept when they ask, and the view says it looks calibrated', async () => {
    const { c, store } = setup()
    store.settings.update({ waterFullCm: 6.5, waterEmptyCm: 21, tankCapacityL: 19 })
    expect((await c.unit.get()).tankIsDefault).toBe(false)
    const kept = await c.unit.setModel({ model: 'home_3', tank: false })
    expect(kept.tank).toEqual({ capacityL: 19, fullCm: 6.5, emptyCm: 21 })
    expect(kept.model?.selected).toBe('home_3')
    // Asked for, the model's own values replace them.
    const reset = await c.unit.setModel({ model: 'home_3' })
    expect(reset.tank).toEqual({ capacityL: 19, fullCm: 5, emptyCm: 20 })
    expect(reset.tankIsDefault).toBe(true)
  })

  it('keeps pod boxes the owner placed while the layout stays the same, and drops them when it changes', async () => {
    const { c, store, mutations } = setup()
    const boxes = { upper: { 3: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } } }
    store.settings.update({ podRegions: boxes })
    // A Home picked on a Home: same pods, same cameras, so the boxes still fit.
    await c.unit.setModel({ model: 'home_3' })
    expect(store.settings.get().podRegions).toEqual(boxes)
    expect(mutations()).not.toContain('regions')
    await c.unit.setModel({ model: 'home_4' })
    expect(store.settings.get().podRegions).toEqual(boxes)
    // A Studio's one camera sees other pods in another frame.
    await c.unit.setModel({ model: 'studio_2' })
    expect(store.settings.get().podRegions).toBeNull()
    expect(mutations()).toContain('regions')
  })

  it('keeps the boxes the dot codes measured while the layout stays the same, and drops them when it changes', async () => {
    const { c, store } = setup()
    const measured = [{ slot: 3, camera: 'upper' as const, x: 0.1, y: 0.1, w: 0.2, h: 0.2, reads: 2, ts: '2026-12-20T03:00:00Z' }, { slot: 20, camera: 'lower' as const, x: 0.3, y: 0.3, w: 0.2, h: 0.2, reads: 3, ts: '2026-12-20T03:00:00Z' }]
    store.podCodes.setBoxes('upper', measured.slice(0, 1))
    store.podCodes.setBoxes('lower', measured.slice(1))
    await c.unit.setModel({ model: 'home_3' })
    expect(store.podCodes.boxes()).toEqual(measured)
    // Measured on a Home's two frames: neither says where a Studio's pods are.
    await c.unit.setModel({ model: 'studio_2' })
    expect(store.podCodes.boxes()).toEqual([])
    expect((await c.vision.regions())[0]?.suggested).toEqual([])
  })

  it('drops the pod boxes, and says so, when only the cameras change', async () => {
    const { c, store, mutations } = setup()
    await c.unit.setModel({ model: 'home_3' })
    store.settings.update({ podRegions: { upper: { 3: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } } } })
    const before = mutations().length
    // The same 30 pods on three columns, now seen by one camera: it sees all of them, so its boxes no longer fit.
    await c.unit.setModel({ model: 'other', other: { cameras: [{ name: 'upper', rotate: 0 }], pods: 30, columns: 3, tankCapacityL: 19, waterFullCm: 5, waterEmptyCm: 20 } })
    expect(store.settings.get().podRegions).toBeNull()
    expect(store.settings.get().unitLayout).toEqual({ columns: 3, cameras: ['upper'] })
    expect(mutations().slice(before)).toContain('regions')
  })

  it('other takes its cameras, pods, columns and tank as entered', async () => {
    const { c, hal, store } = setup()
    const u = await c.unit.setModel({ model: 'other', other: OTHER })
    expect(hal.snapshot().system?.unitModel).toMatchObject({ selected: 'other', cameras: [{ name: 'upper', rotate: 180 }] })
    expect(u.layout).toEqual({ pods: 12, columns: 2, cameras: [{ name: 'upper', pods: [1, 12] }] })
    expect(u.tank).toEqual({ capacityL: 10, fullCm: 4, emptyCm: 18 })
    expect(store.pods.list()).toHaveLength(12)
    // Its tank is what was entered even with `tank` off: there is no model's default to fall back on.
    const again = await c.unit.setModel({ model: 'other', other: { ...OTHER, tankCapacityL: 11 }, tank: false })
    expect(again.tank.capacityL).toBe(11)

    // Two cameras share the rows; none at all is allowed too.
    const two = await c.unit.setModel({ model: 'other', other: { ...OTHER, pods: 20, cameras: [{ name: 'lower', rotate: 0 }, { name: 'upper', rotate: 90 }] } })
    expect(two.layout.cameras).toEqual([{ name: 'upper', pods: [1, 10] }, { name: 'lower', pods: [11, 20] }])
    expect(two.cameras).toEqual([{ name: 'upper', rotate: 90 }, { name: 'lower', rotate: 0 }])
    const none = await c.unit.setModel({ model: 'other', other: { ...OTHER, cameras: [] } })
    expect(none.layout.cameras).toEqual([])
    expect(hal.snapshot().system?.caps.cameras).toEqual([])
  })

  it('refuses a setup that makes no sense, before anything is asked of hald', async () => {
    const { c, hal } = setup()
    const asked = vi.spyOn(hal, 'setUnitModel')
    await expect(c.unit.setModel({ model: 'other' })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Other needs its cameras, pods and tank spelled out' })
    await expect(c.unit.setModel({ model: 'studio_2', other: OTHER })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Studio 2.0 brings its own setup; only Other takes one' })
    for (const bad of [
      { ...OTHER, pods: 0 },
      { ...OTHER, pods: 31 },
      { ...OTHER, columns: 4 },
      { ...OTHER, columns: 0 },
      { ...OTHER, waterFullCm: 20, waterEmptyCm: 5 },
      { ...OTHER, cameras: [{ name: 'upper' as const, rotate: 0 as const }, { name: 'upper' as const, rotate: 90 as const }] },
      { ...OTHER, cameras: [{ name: 'upper' as const, rotate: 45 as 90 }] },
    ]) await expect(c.unit.setModel({ model: 'other', other: bad }), JSON.stringify(bad)).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(asked).not.toHaveBeenCalled()
  })

  it('republishes HomeKit when the cameras changed, and only then', async () => {
    const { c, rebuild } = setup()
    await c.unit.setModel({ model: 'home_3' })
    await c.unit.setModel({ model: 'home_4' })
    expect(rebuild).not.toHaveBeenCalled()
    await c.unit.setModel({ model: 'studio_2' })
    expect(rebuild).toHaveBeenCalledTimes(1)
    await c.unit.setModel({ model: 'studio_1' })
    expect(rebuild).toHaveBeenCalledTimes(1)
  })

  it('a HomeKit bridge that fails to come back doesn\'t undo the model', async () => {
    const { c, store } = setup({ homekit: { rebuild: vi.fn(() => Promise.reject(new Error('port in use'))) } })
    const u = await c.unit.setModel({ model: 'studio_2' })
    expect(u.model?.selected).toBe('studio_2')
    expect(store.pods.list()).toHaveLength(16)
  })

  it('follows a model set on hald by other means, once the owner has picked one here', async () => {
    const { c, hal, store, mutations } = setup()
    // Never picked here: hald's cameras changing leaves core's Home layout alone.
    await hal.setUnitModel('studio_2')
    expect(store.settings.get().unitLayout).toBeNull()
    expect((await c.unit.get()).layout.cameras.map(v => v.name)).toEqual(['upper', 'lower'])

    await c.unit.setModel({ model: 'home_3' })
    const before = mutations().length
    await hal.setUnitModel('other', [{ name: 'lower', rotate: 0 }])
    expect(store.settings.get().unitLayout).toEqual({ columns: 3, cameras: ['lower'] })
    expect((await c.unit.get()).layout.cameras).toEqual([{ name: 'lower', pods: [1, 30] }])
    expect(mutations().slice(before)).toContain('unit')
  })

  it('is in the REST API', () => {
    const paths = openApiDocument('http://localhost:3000/api').paths ?? {}
    expect(Object.keys(paths['/unit'] ?? {})).toEqual(['get'])
    expect(Object.keys(paths['/unit/model'] ?? {})).toEqual(['post'])
  })
})
