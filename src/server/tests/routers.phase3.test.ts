import { describe, expect, it } from 'vitest'
import { SimHal } from '../../hardware/sim'
import { MemoryStore } from '../../store/memory'
import { createCore } from '../bootstrap'
import { appRouter } from '../routers/app'
import { createCallerFactory } from '../trpc'

function caller(now = new Date('2026-10-31T12:00:00Z'), waterLowCm = 16) {
  const hal = new SimHal({ tickMs: 0, limits: { waterLowCm } })
  const core = createCore({ hal, store: new MemoryStore(), version: 'test', now: () => now })
  return { hal, store: core.ctx.store, c: createCallerFactory(appRouter)(core.ctx), core }
}

describe('phase 3 routers', () => {
  it('settings hide secrets and report their presence', async () => {
    const { c } = caller()
    const s = await c.settings.update({ apiKey: 'secret', mqttPassword: 'pw', timezone: 'Europe/Zurich' })
    expect(s).not.toHaveProperty('apiKey')
    expect(s).toMatchObject({ hasApiKey: true, hasMqttPassword: true, timezone: 'Europe/Zurich' })
  })

  it('schedules validate kind/spec pairing and preview curves', async () => {
    const { c } = caller()
    await expect(c.schedules.upsert({ id: 'x', kind: 'pump', name: 'bad', enabled: true, days: 127, spec: { setpoints: [] } })).rejects.toThrow(/spec does not match kind/)
    await c.schedules.upsert({ id: 'l', kind: 'light', name: 'day', enabled: true, days: 127, spec: { setpoints: [{ minute: 0, level: 0 }, { minute: 720, level: 100 }] } })
    const preview = await c.schedules.previewCurve({ setpoints: [{ minute: 0, level: 0 }, { minute: 720, level: 100 }] })
    expect(preview).toHaveLength(96)
    expect(preview[24]?.level).toBe(50)
    expect((await c.schedules.remove({ id: 'l' })).removed).toBe(true)
  })

  it('removes only unused light curves from the light page, including a disabled Auto curve', async () => {
    const { c } = caller()
    const curve = { kind: 'light' as const, name: 'Day', days: 127, spec: { setpoints: [] } }
    await c.schedules.upsert({ ...curve, id: 'day', enabled: true })
    await c.schedules.upsert({ ...curve, id: 'spare', enabled: false })
    const remove = (id: string) => c.schedules.remove({ id, onlyUnusedLight: true })
    await expect(remove('day')).rejects.toThrow(/Only unused light curves/)

    await c.schedules.setAuto({ on: true })
    expect((await c.schedules.list()).find(s => s.id === 'day')).toMatchObject({ enabled: false, pausedByAuto: true })
    await expect(remove('day')).rejects.toThrow(/Only unused light curves/)
    expect(await remove('spare')).toEqual({ removed: true })

    await c.schedules.setAuto({ on: false })
    expect(await remove('auto')).toEqual({ removed: true })
    expect((await c.schedules.list()).map(s => [s.id, s.enabled])).toEqual([['day', true]])
  })

  it('grow cycle and pods round-trip', async () => {
    const { c } = caller()
    expect((await c.grow.current()).cycle).toBeNull()
    await c.grow.start({ notes: 'test' })
    await c.grow.setStage({ stage: 'seedling' })
    expect((await c.grow.current())).toMatchObject({ day: 0, cycle: { stage: 'seedling' } })
    const pod = await c.grow.updatePod({ slot: 3, plant: 'Basil', status: 'seeded' })
    expect(pod).toMatchObject({ slot: 3, plant: 'Basil' })
    expect((await c.grow.pods()).filter(p => p.status !== 'empty')).toHaveLength(1)
  })

  it('alert acknowledge by id clears a latched HAL fault', async () => {
    const { c, hal, core } = caller(undefined, 8)
    core.recorder.start()
    await c.pump.runOnce({ durationS: 900, level: 30 })
    for (let i = 0; i < 15; i++) hal.tick(60) // the 900 s run drains past the 8 cm threshold and trips the latch
    const active = await c.alerts.list({ activeOnly: true })
    const fault = active.find(a => a.kind === 'pump_fault')
    expect(fault).toBeDefined()
    await c.alerts.acknowledge({ id: fault?.id ?? -1 })
    expect(hal.snapshot().actuators.pump?.fault).toBeNull()
    expect((await c.alerts.list({ activeOnly: true })).find(a => a.kind === 'pump_fault')).toBeUndefined()
  })

  it('camera capture surfaces a missing camera as SERVICE_UNAVAILABLE and lists captures with URLs', async () => {
    const { c, hal } = caller()
    await expect(c.camera.capture({ camera: 'upper' })).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    const still = new Uint8Array(4096)
    still.set([0xFF, 0xD8])
    still.set([0xFF, 0xD9], 4094)
    hal.captureStill = async () => still
    const cap = await c.camera.capture({ camera: 'lower' })
    expect(cap.url).toMatch(/^\/api\/captures\/lower-.*\.jpg$/)
    expect(await c.camera.list({ camera: 'lower', limit: 10 })).toHaveLength(1)
    expect(await c.camera.get({ id: cap.id })).toEqual(cap)
    await expect(c.camera.get({ id: 'pruned' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('answers NOT_FOUND for a camera the unit doesn\'t have, and SERVICE_UNAVAILABLE for one that failed', async () => {
    const { c, hal } = caller()
    const snapshot = hal.snapshot.bind(hal)
    // A unit set up with one camera, as hald reports it.
    hal.snapshot = () => {
      const snap = snapshot()
      return { ...snap, system: snap.system && { ...snap.system, caps: { ...snap.system.caps, cameras: ['upper'] } } }
    }
    // For good: there is no such camera, so trying again can't help.
    await expect(c.camera.capture({ camera: 'lower' })).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'this unit has no lower camera' })
    await expect(c.camera.capturePodId({ camera: 'lower' })).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'this unit has no lower camera' })
    // Its own camera failing is still worth another try.
    await expect(c.camera.capture({ camera: 'upper' })).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
  })

  it('takes a pod-ID still on demand without adding a capture (#224)', async () => {
    const { c, hal } = caller()
    await expect(c.camera.capturePodId({ camera: 'upper' })).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    const still = new Uint8Array(9000)
    still.set([0xFF, 0xD8])
    still.set([0xFF, 0xD9], 8998)
    hal.captureFull = async () => still
    const got = await c.camera.capturePodId({ camera: 'upper' })
    expect(got).toMatchObject({ camera: 'upper', bytes: 9000, url: '/api/camera/upper/podid.jpg' })
    expect(await c.camera.list({ limit: 10 })).toEqual([])
  })

  it('telemetry history and light hours', async () => {
    const { c, store } = caller()
    store.telemetry.add([{ ts: '2026-10-31T11:00:00.000Z', sensor: 'air_temp', value: 21 }])
    expect(await c.telemetry.history({ sensor: 'air_temp', hours: 2, maxPoints: 100 })).toHaveLength(1)
    store.counters.add('light_hours', 2500, 't')
    expect(await c.telemetry.lightHours()).toMatchObject({ hours: 2500, pctUsed: 10 })
  })
})
