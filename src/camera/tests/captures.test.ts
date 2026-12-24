import { afterEach, describe, expect, it, vi } from 'vitest'
import { SimHal } from '../../hardware/sim'
import type { HalEvent } from '../../hardware/types'
import { MemoryStore } from '../../store/memory'
import { CaptureService, isWholeJpeg, latestStill, MemorySink, NoSuchCamera } from '../captures'

/** A frame with both markers, as hald sends. */
function frame(len = 2048) {
  const b = new Uint8Array(len)
  b.set([0xFF, 0xD8])
  b.set([0xFF, 0xD9], len - 2)
  return b
}

/** A service over a HAL whose cameras give what `still` says. */
function rig(still: (camera: 'upper' | 'lower') => Uint8Array | Error) {
  const store = new MemoryStore()
  const hal = new SimHal({ tickMs: 0 })
  hal.captureStill = async (camera) => {
    const got = still(camera)
    if (got instanceof Error) throw got
    return got
  }
  const enqueued: string[] = []
  const analysis = { enqueue: (c: { id: string }) => void enqueued.push(c.id), removeArtifacts: async () => undefined }
  const svc = new CaptureService({ hal, store, sink: new MemorySink(), minBytes: 1024, analysis })
  const detail = () => store.alerts.list({ activeOnly: true }).find(a => a.kind === 'camera_missing')?.detail
  return { store, svc, enqueued, detail }
}

/**
 * A rig whose hald reports `has()` as its cameras (`null`: it hasn't reported yet), and which notes every still it is asked for.
 * `reports()` is hald publishing its `system` message, as it does when it starts.
 */
function unit(has: () => Array<'upper' | 'lower'> | null, still: (camera: 'upper' | 'lower') => Uint8Array | Error = () => frame()) {
  const store = new MemoryStore()
  const hal = new SimHal({ tickMs: 0 })
  const asked: string[] = []
  const snapshot = hal.snapshot.bind(hal)
  hal.snapshot = () => {
    const snap = snapshot()
    const cameras = has()
    return { ...snap, system: cameras && snap.system ? { ...snap.system, caps: { ...snap.system.caps, cameras } } : null }
  }
  const listeners = new Set<(e: HalEvent) => void>()
  const subscribe = hal.subscribe.bind(hal)
  hal.subscribe = (l) => {
    listeners.add(l)
    const off = subscribe(l)
    return () => {
      listeners.delete(l)
      off()
    }
  }
  const reports = () => {
    const system = hal.snapshot().system
    if (system) for (const l of [...listeners]) l({ type: 'system', system })
  }
  hal.captureStill = async (camera) => {
    asked.push(camera)
    const got = still(camera)
    if (got instanceof Error) throw got
    return got
  }
  const svc = new CaptureService({ hal, store, sink: new MemorySink(), minBytes: 1024 })
  const detail = () => store.alerts.list({ activeOnly: true }).find(a => a.kind === 'camera_missing')?.detail
  return { store, hal, svc, asked, detail, reports }
}

describe('isWholeJpeg', () => {
  it('wants both markers', () => {
    expect(isWholeJpeg(frame())).toBe(true)
    expect(isWholeJpeg(frame().subarray(0, 2000))).toBe(false)
    expect(isWholeJpeg(frame().subarray(2))).toBe(false)
    expect(isWholeJpeg(new Uint8Array(2048))).toBe(false)
    expect(isWholeJpeg(new Uint8Array())).toBe(false)
  })
})

describe('CaptureService', () => {
  it('rejects implausibly small images and raises camera_missing', async () => {
    const store = new MemoryStore()
    const hal = new SimHal({ tickMs: 0 }) // returns a 4-byte stub
    const svc = new CaptureService({ hal, store, sink: new MemorySink(), minBytes: 1024 })
    await expect(svc.capture('upper')).rejects.toThrow(/no usable image/)
    expect(store.alerts.list({ activeOnly: true })[0]?.kind).toBe('camera_missing')
  })

  it('latest is the newest stored still per camera, without capturing, and every stored still is announced', async () => {
    const store = new MemoryStore()
    const hal = new SimHal({ tickMs: 0 })
    const take = vi.fn(async () => frame())
    hal.captureStill = take
    let t = 0
    const stored: string[] = []
    const sink = new MemorySink()
    const svc = new CaptureService({ hal, store, sink, minBytes: 1024, now: () => new Date(t), onStored: c => void stored.push(c.id) })
    expect(await svc.latest('upper')).toBeNull()
    await svc.capture('upper')
    t = 1000
    const newest = await svc.capture('upper')
    await svc.capture('lower')
    take.mockClear()
    const got = await svc.latest('upper')
    expect(got?.capture.id).toBe(newest.id)
    expect(got?.bytes.byteLength).toBe(2048)
    expect(take).not.toHaveBeenCalled()
    expect(stored).toHaveLength(3)
    expect(stored[1]).toBe(newest.id)
    await sink.remove(newest.path)
    expect(await latestStill(store, sink, 'upper')).toBeNull()
  })

  it('stores, serves and prunes captures', async () => {
    const store = new MemoryStore()
    const hal = new SimHal({ tickMs: 0 })
    hal.captureStill = async () => frame()
    let t = 0
    const svc = new CaptureService({ hal, store, sink: new MemorySink(), minBytes: 1024, keep: 2, now: () => new Date(t) })
    for (let i = 0; i < 3; i++) {
      t = i * 1000
      await svc.capture('lower')
    }
    expect(store.captures.list('lower')).toHaveLength(2)
    const latest = store.captures.list('lower')[0]
    const got = await svc.bytes(latest?.id ?? '')
    expect(got?.bytes.byteLength).toBe(2048)
    expect(await svc.bytes('nope')).toBeNull()
  })

  it('stores and analyses nothing from a truncated frame, and says so', async () => {
    const { store, svc, enqueued, detail } = rig(() => frame().subarray(0, 1500))
    await expect(svc.capture('upper')).rejects.toThrow(/no usable image/)
    expect(store.captures.list('upper')).toHaveLength(0)
    expect(enqueued).toEqual([])
    expect(detail()).toBe('upper camera sent an incomplete JPEG')
  })

  it('stores and analyses nothing when hald refuses the frame, and passes on why', async () => {
    const { store, svc, enqueued, detail } = rig(() => new Error('no good frame in 3 attempts: damaged frame'))
    await expect(svc.capture('upper')).rejects.toThrow('upper camera failed: no good frame')
    expect(store.captures.list('upper')).toHaveLength(0)
    expect(enqueued).toEqual([])
    expect(detail()).toBe('upper camera failed: no good frame in 3 attempts: damaged frame')
  })

  it('keeps taking the good camera, and its stills don\'t clear the bad camera\'s alert', async () => {
    const { store, svc, enqueued, detail } = rig(c => (c === 'upper' ? new Error('torn') : frame()))
    await svc.captureAll()
    expect(store.captures.list('lower')).toHaveLength(1)
    expect(store.captures.list('upper')).toHaveLength(0)
    expect(enqueued).toHaveLength(1)
    expect(detail()).toBe('upper camera failed: torn')
    await svc.capture('lower')
    expect(detail()).toBe('upper camera failed: torn')
  })

  it('leaves the alert alone while one camera stays failing, as a unit with a dead link can for months', async () => {
    const { store, svc, enqueued, detail } = rig(c => (c === 'upper' ? new Error('no good frame: damaged frame') : frame()))
    await svc.captureAll()
    const raise = vi.spyOn(store.alerts, 'raise')
    const clear = vi.spyOn(store.alerts, 'clear')
    for (let i = 0; i < 5; i++) await svc.captureAll()
    expect(raise).not.toHaveBeenCalled()
    expect(clear).not.toHaveBeenCalled()
    expect(detail()).toBe('upper camera failed: no good frame: damaged frame')
    // The good camera keeps being stored and analysed all the while.
    expect(store.captures.list('lower').length).toBeGreaterThan(0)
    expect(enqueued).toHaveLength(6)
  })

  it('raises a persistent capture failure again after hald clears the shared alert', async () => {
    const { store, svc, detail } = rig(c => (c === 'upper' ? new Error('torn') : frame()))
    await svc.captureAll()
    store.alerts.clear('camera_missing', new Date().toISOString())
    expect(detail()).toBeUndefined()
    await svc.captureAll()
    expect(detail()).toBe('upper camera failed: torn')
  })

  it('feeds what hald says about the link into the connection notice, on good stills and refused ones', async () => {
    const store = new MemoryStore()
    let damaged = 2
    let fails = false
    const hal = Object.assign(new SimHal({ tickMs: 0 }), { damagedFrames: () => damaged, hubBoots: () => ({ missing: 8, total: 10 }) })
    hal.captureStill = async () => {
      if (fails) throw new Error('no good frame: damaged frame')
      return frame()
    }
    const svc = new CaptureService({ hal, store, sink: new MemorySink(), minBytes: 1024 })
    const kinds = () => store.alerts.list({ activeOnly: true }).map(a => a.kind).sort()
    await svc.capture('upper')
    expect(kinds()).toEqual(['camera_hub_flaky'])
    fails = true
    await expect(svc.capture('upper')).rejects.toThrow('damaged frame')
    expect(kinds()).toEqual(['camera_hub_flaky', 'camera_link_upper', 'camera_missing'])
    fails = false
    damaged = 0
    await svc.capture('upper')
    expect(kinds()).toEqual(['camera_hub_flaky', 'camera_link_upper'])
  })

  it('names both cameras when both fail, and clears only once both have recovered', async () => {
    let bad: Array<'upper' | 'lower'> = ['upper', 'lower']
    const { svc, detail } = rig(c => (bad.includes(c) ? new Error('torn') : frame()))
    await svc.captureAll()
    expect(detail()).toBe('upper camera failed: torn; lower camera failed: torn')
    bad = ['lower']
    await svc.capture('upper')
    expect(detail()).toBe('lower camera failed: torn')
    bad = []
    await svc.capture('lower')
    expect(detail()).toBeUndefined()
  })

  it('takes both cameras, upper first, on a two-camera unit and before hald has reported', async () => {
    for (const has of [['upper', 'lower'], ['lower', 'upper'], null] as const) {
      const { store, svc, asked, detail } = unit(() => (has ? [...has] : null))
      await svc.captureAll()
      expect(asked).toEqual(['upper', 'lower'])
      expect(store.captures.list('upper')).toHaveLength(1)
      expect(store.captures.list('lower')).toHaveLength(1)
      expect(detail()).toBeUndefined()
    }
  })

  it('takes only the camera a one-camera unit has, and raises nothing for the one it lacks', async () => {
    const { store, svc, asked, detail } = unit(() => ['upper'])
    const raise = vi.spyOn(store.alerts, 'raise')
    for (let i = 0; i < 3; i++) await svc.captureAll()
    expect(asked).toEqual(['upper', 'upper', 'upper'])
    expect(store.captures.list('upper')).toHaveLength(3)
    expect(store.captures.list('lower')).toHaveLength(0)
    // Asking for the missing one by name is refused before hald is troubled, and is no alert.
    await expect(svc.capture('lower')).rejects.toThrow('this unit has no lower camera')
    // Said as its own kind of error, so the API can tell it from a camera that failed.
    await expect(svc.capture('lower')).rejects.toBeInstanceOf(NoSuchCamera)
    expect(asked).toHaveLength(3)
    expect(raise).not.toHaveBeenCalled()
    expect(detail()).toBeUndefined()
  })

  it('still alerts when a one-camera unit\'s own camera fails', async () => {
    const { svc, asked, detail } = unit(() => ['upper'], () => new Error('torn'))
    await svc.captureAll()
    expect(asked).toEqual(['upper'])
    expect(detail()).toBe('upper camera failed: torn')
  })

  it('lets go of a failure once hald stops reporting that camera, so the alert can clear', async () => {
    let has: Array<'upper' | 'lower'> = ['upper', 'lower']
    const { svc, asked, detail } = unit(() => has, c => (c === 'lower' ? new Error('not present') : frame()))
    await svc.captureAll()
    expect(detail()).toBe('lower camera failed: not present')
    // The unit is set up as a one-camera unit: nothing will ever recover `lower`.
    has = ['upper']
    await svc.captureAll()
    expect(asked).toEqual(['upper', 'lower', 'upper'])
    expect(detail()).toBeUndefined()
  })

  it('clears the alert for a camera hald stops reporting with periodic capture off, when hald says so or at the next still', async () => {
    for (const told of [true, false]) {
      let has: Array<'upper' | 'lower'> = ['upper', 'lower']
      const { svc, detail, reports } = unit(() => has, c => (c === 'lower' ? new Error('not present') : frame()))
      // On demand only: `start` is never called, so no timer comes round to notice.
      await expect(svc.capture('lower')).rejects.toThrow('not present')
      expect(detail()).toBe('lower camera failed: not present')
      // The unit is set up as a one-camera unit.
      has = ['upper']
      if (told) {
        reports()
        expect(detail()).toBeUndefined()
      }
      await svc.capture('upper')
      expect(detail()).toBeUndefined()
    }
  })

  it('keeps the failure of a camera hald still reports, and leaves the alert alone when a report changes nothing', async () => {
    let has: Array<'upper' | 'lower'> = ['upper', 'lower']
    const { store, svc, detail, reports } = unit(() => has, () => new Error('torn'))
    await svc.captureAll()
    expect(detail()).toBe('upper camera failed: torn; lower camera failed: torn')
    const raise = vi.spyOn(store.alerts, 'raise')
    const clear = vi.spyOn(store.alerts, 'clear')
    // hald reports again with both cameras, as it does whenever it restarts.
    reports()
    expect(detail()).toBe('upper camera failed: torn; lower camera failed: torn')
    has = ['upper']
    reports()
    expect(detail()).toBe('upper camera failed: torn')
    expect(raise).toHaveBeenCalledTimes(1)
    reports()
    expect(raise).toHaveBeenCalledTimes(1)
    expect(clear).not.toHaveBeenCalled()
    // With nothing failing, a report doesn't clear an alert hald itself may have raised.
    const quiet = unit(() => ['upper'])
    quiet.store.alerts.raise('camera_missing', 'upper camera: not present', '2026-12-02T10:00:00.000Z')
    quiet.reports()
    expect(quiet.detail()).toBe('upper camera: not present')
  })

  it('raises nothing for a still that fails just after hald stopped reporting its camera', async () => {
    let has: Array<'upper' | 'lower'> = ['upper', 'lower']
    const u = unit(() => has, () => {
      // hald restarts as a one-camera unit while the still is being taken.
      has = ['upper']
      u.reports()
      return new Error('connection reset')
    })
    const raise = vi.spyOn(u.store.alerts, 'raise')
    await expect(u.svc.capture('lower')).rejects.toThrow('connection reset')
    expect(raise).not.toHaveBeenCalled()
    expect(u.detail()).toBeUndefined()
  })

  it('refuses a pod-ID still of a camera the unit lacks before hald is asked, and takes its own camera\'s', async () => {
    const { hal, svc, detail } = unit(() => ['upper'])
    const full = vi.fn(async () => frame(8192))
    hal.captureFull = full
    await expect(svc.capturePodId('lower')).rejects.toBeInstanceOf(NoSuchCamera)
    expect(full).not.toHaveBeenCalled()
    expect(await svc.podId('lower')).toBeNull()
    expect(detail()).toBeUndefined()
    expect((await svc.capturePodId('upper')).still).toMatchObject({ camera: 'upper', bytes: 8192 })
    expect(full).toHaveBeenCalledTimes(1)
  })

  it('takes a full-size pod-ID still beside the regular stills, never as one of them (#224)', async () => {
    const store = new MemoryStore()
    const hal = new SimHal({ tickMs: 0 })
    const regular = vi.fn(async () => frame())
    hal.captureStill = regular
    hal.captureFull = async () => frame(8192)
    const enqueued: string[] = []
    const stored: string[] = []
    const analysis = { enqueue: (c: { id: string }) => void enqueued.push(c.id), removeArtifacts: async () => undefined }
    const sink = new MemorySink()
    const svc = new CaptureService({ hal, store, sink, minBytes: 1024, analysis, now: () => new Date(5000), onStored: c => void stored.push(c.id) })
    expect(await svc.podId('upper')).toBeNull()
    const { still, bytes } = await svc.capturePodId('upper')
    expect(still).toEqual({ camera: 'upper', ts: new Date(5000).toISOString(), path: 'podid/upper.jpg', bytes: 8192 })
    expect(bytes.byteLength).toBe(8192)
    expect((await svc.podId('upper'))?.bytes.byteLength).toBe(8192)
    expect(await svc.podId('lower')).toBeNull()
    // Not a capture: nothing listed, scored, announced or taken at the regular size.
    expect(store.captures.list('upper', 10)).toEqual([])
    expect(enqueued).toEqual([])
    expect(stored).toEqual([])
    expect(regular).not.toHaveBeenCalled()
    // The regular still is as it was.
    const c = await svc.capture('upper')
    expect(c.bytes).toBe(2048)
    expect(store.captures.list('upper', 10)).toHaveLength(1)
  })

  it('a failed pod-ID still raises no alert and keeps the last good one', async () => {
    const store = new MemoryStore()
    const hal = new SimHal({ tickMs: 0 })
    let next: Uint8Array | Error = frame(4096)
    hal.captureFull = async () => {
      if (next instanceof Error) throw next
      return next
    }
    const svc = new CaptureService({ hal, store, sink: new MemorySink(), minBytes: 1024 })
    await svc.capturePodId('lower')
    next = new Error('no good full-size frame: damaged frame')
    await expect(svc.capturePodId('lower')).rejects.toThrow('damaged frame')
    next = frame(4096).subarray(0, 3000)
    await expect(svc.capturePodId('lower')).rejects.toThrow(/no usable full-size image/)
    expect(store.alerts.list({ activeOnly: true })).toEqual([])
    expect((await svc.podId('lower'))?.bytes.byteLength).toBe(4096)
  })

  it('says so when the hardware has no full-size stills', async () => {
    const hal = new SimHal({ tickMs: 0 })
    ;(hal as { captureFull?: unknown }).captureFull = undefined
    const svc = new CaptureService({ hal, store: new MemoryStore(), sink: new MemorySink() })
    await expect(svc.capturePodId('upper')).rejects.toThrow(/no full-size stills/)
  })
})

describe('CaptureService schedule', () => {
  const T0 = new Date('2026-12-02T10:00:00.000Z')
  const MIN = 60_000
  afterEach(() => vi.useRealTimers())

  /** A running-clock rig whose cameras fail while `bad` names them; `taken` counts tries. */
  function scheduled(opts: { lastStillAgoMin?: number } = {}) {
    vi.useFakeTimers({ now: T0 })
    const bad = new Set<'upper' | 'lower'>()
    const taken = { upper: 0, lower: 0 }
    const r = rig((c) => {
      taken[c]++
      return bad.has(c) ? new Error('No such device') : frame()
    })
    if (opts.lastStillAgoMin !== undefined) {
      const ts = new Date(T0.getTime() - opts.lastStillAgoMin * MIN).toISOString()
      for (const camera of ['upper', 'lower'] as const) r.store.captures.add({ id: `${camera}-old`, camera, ts, path: `${camera}-old.jpg`, bytes: 2048 })
    }
    return { ...r, bad, taken }
  }

  it('retries a failed camera on its own and stores the still at the time it was taken', async () => {
    const { svc, store, bad, taken, detail } = scheduled({ lastStillAgoMin: 5 })
    svc.start(60)
    bad.add('upper')
    await vi.advanceTimersByTimeAsync(60 * MIN)
    expect(taken).toEqual({ upper: 1, lower: 1 })
    expect(detail()).toBe('upper camera failed: No such device')
    bad.clear()
    await vi.advanceTimersByTimeAsync(2 * MIN)
    expect(taken).toEqual({ upper: 2, lower: 1 })
    expect(store.captures.list('upper', 1)[0]?.ts).toBe(new Date(T0.getTime() + 62 * MIN).toISOString())
    expect(detail()).toBeUndefined()
    // Nothing more until the next slot.
    await vi.advanceTimersByTimeAsync(57 * MIN)
    expect(taken).toEqual({ upper: 2, lower: 1 })
    svc.stop()
  })

  it('backs off 2, 5 then 15 minutes, and stops before the next scheduled still', async () => {
    const { svc, bad, taken } = scheduled({ lastStillAgoMin: 0 })
    bad.add('lower')
    svc.start(60)
    await vi.advanceTimersByTimeAsync(60 * MIN)
    expect(taken.lower).toBe(1)
    let elapsed = 0
    for (const m of [2, 7, 22]) {
      await vi.advanceTimersByTimeAsync((m - elapsed) * MIN - 1)
      const before = taken.lower
      await vi.advanceTimersByTimeAsync(1)
      expect(taken.lower).toBe(before + 1)
      elapsed = m
    }
    await vi.advanceTimersByTimeAsync((60 - elapsed) * MIN - 1)
    expect(taken.lower).toBe(4)
    expect(taken.upper).toBe(1)
    svc.stop()
  })

  it('drops the retries that would reach the next slot on a short interval', async () => {
    const { svc, bad, taken } = scheduled({ lastStillAgoMin: 0 })
    bad.add('upper')
    svc.start(10)
    await vi.advanceTimersByTimeAsync(10 * MIN)
    expect(taken.upper).toBe(1)
    // +2 and +7 fit in ten minutes; +22 doesn't.
    await vi.advanceTimersByTimeAsync(10 * MIN - 1)
    expect(taken.upper).toBe(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(taken.upper).toBe(4)
    svc.stop()
  })

  it('keeps one pending retry per camera, and an on-demand still cancels it', async () => {
    const { svc, bad, taken } = scheduled({ lastStillAgoMin: 0 })
    bad.add('upper')
    svc.start(60)
    await vi.advanceTimersByTimeAsync(60 * MIN)
    // Another run and a manual try before the retry: still only one retry.
    await svc.captureAll()
    await expect(svc.capture('upper')).rejects.toThrow('No such device')
    expect(vi.getTimerCount()).toBe(2)
    expect(taken.upper).toBe(3)
    await vi.advanceTimersByTimeAsync(2 * MIN)
    expect(taken.upper).toBe(4)
    bad.clear()
    await svc.capture('upper')
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(58 * MIN - 1)
    expect(taken.upper).toBe(5)
    svc.stop()
  })

  it('takes a still on start when the newest is due, then keeps the cadence', async () => {
    const { svc, taken, store } = scheduled({ lastStillAgoMin: 90 })
    svc.start(60)
    await vi.advanceTimersByTimeAsync(0)
    expect(taken).toEqual({ upper: 1, lower: 1 })
    await vi.advanceTimersByTimeAsync(60 * MIN - 1)
    expect(taken).toEqual({ upper: 1, lower: 1 })
    await vi.advanceTimersByTimeAsync(1)
    expect(taken).toEqual({ upper: 2, lower: 2 })
    expect(store.captures.list('upper')).toHaveLength(3)
    svc.stop()
  })

  it('takes one on start when there is no still yet, and waits when the newest is fresh', async () => {
    const empty = scheduled()
    empty.svc.start(60)
    await vi.advanceTimersByTimeAsync(0)
    expect(empty.taken).toEqual({ upper: 1, lower: 1 })
    empty.svc.stop()
    vi.useRealTimers()
    const fresh = scheduled({ lastStillAgoMin: 30 })
    fresh.svc.start(60)
    await vi.advanceTimersByTimeAsync(60 * MIN - 1)
    expect(fresh.taken).toEqual({ upper: 0, lower: 0 })
    await vi.advanceTimersByTimeAsync(1)
    expect(fresh.taken).toEqual({ upper: 1, lower: 1 })
    fresh.svc.stop()
  })

  it('keeps the cadence when started again at the same interval, and restarts it when the interval changes', async () => {
    const { svc, taken } = scheduled({ lastStillAgoMin: 0 })
    svc.start(60)
    await vi.advanceTimersByTimeAsync(30 * MIN)
    svc.start(60)
    await vi.advanceTimersByTimeAsync(30 * MIN)
    expect(taken).toEqual({ upper: 1, lower: 1 })
    svc.start(20)
    await vi.advanceTimersByTimeAsync(20 * MIN - 1)
    expect(taken).toEqual({ upper: 1, lower: 1 })
    await vi.advanceTimersByTimeAsync(1)
    expect(taken).toEqual({ upper: 2, lower: 2 })
    svc.start(0)
    await vi.advanceTimersByTimeAsync(120 * MIN)
    expect(taken).toEqual({ upper: 2, lower: 2 })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('goes by the cameras the unit has when deciding whether a still is due on start', async () => {
    const seeded = (agoMin: number) => {
      vi.useFakeTimers({ now: T0 })
      const u = unit(() => ['upper'])
      // There is no still for `lower`, and there never will be.
      u.store.captures.add({ id: 'upper-old', camera: 'upper', ts: new Date(T0.getTime() - agoMin * MIN).toISOString(), path: 'upper-old.jpg', bytes: 2048 })
      return u
    }
    const fresh = seeded(30)
    fresh.svc.start(60)
    await vi.advanceTimersByTimeAsync(60 * MIN - 1)
    expect(fresh.asked).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(fresh.asked).toEqual(['upper'])
    fresh.svc.stop()
    vi.useRealTimers()
    const due = seeded(90)
    due.svc.start(60)
    await vi.advanceTimersByTimeAsync(0)
    expect(due.asked).toEqual(['upper'])
    due.svc.stop()
  })

  it('waits for hald to say which cameras the unit has before deciding whether a still is due on start', async () => {
    const starting = (upperAgoMin: number) => {
      vi.useFakeTimers({ now: T0 })
      let has: Array<'upper' | 'lower'> | null = null
      const u = unit(() => has)
      u.store.captures.add({ id: 'upper-old', camera: 'upper', ts: new Date(T0.getTime() - upperAgoMin * MIN).toISOString(), path: 'upper-old.jpg', bytes: 2048 })
      // Core is up before hald's retained `system` message arrives.
      u.svc.start(60)
      return { ...u, hears: (cameras: Array<'upper' | 'lower'>) => {
        has = cameras
        u.reports()
      } }
    }
    // A one-camera unit with a fresh still: going by both cameras, `lower` would look overdue.
    const fresh = starting(30)
    await vi.advanceTimersByTimeAsync(0)
    expect(fresh.asked).toEqual([])
    fresh.hears(['upper'])
    // The wait for an unresponsive hald ended with the report.
    expect(vi.getTimerCount()).toBe(1)
    // The check is made once, on start: hald reporting again later, when the still has aged, takes nothing early.
    await vi.advanceTimersByTimeAsync(45 * MIN)
    fresh.hears(['upper'])
    await vi.advanceTimersByTimeAsync(15 * MIN - 1)
    expect(fresh.asked).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(fresh.asked).toEqual(['upper'])
    fresh.svc.stop()
    vi.useRealTimers()
    // A still that is due is taken as soon as hald reports, and only of the camera the unit has.
    const due = starting(90)
    await vi.advanceTimersByTimeAsync(1000)
    expect(due.asked).toEqual([])
    due.hears(['upper'])
    await vi.advanceTimersByTimeAsync(0)
    expect(due.asked).toEqual(['upper'])
    await vi.advanceTimersByTimeAsync(30_000)
    expect(due.asked).toEqual(['upper'])
    due.svc.stop()
  })

  it('goes by both cameras on start when hald hasn\'t reported in ten seconds', async () => {
    vi.useFakeTimers({ now: T0 })
    let has: Array<'upper' | 'lower'> | null = null
    const { svc, store, asked, reports } = unit(() => has)
    store.captures.add({ id: 'upper-old', camera: 'upper', ts: new Date(T0.getTime() - 30 * MIN).toISOString(), path: 'upper-old.jpg', bytes: 2048 })
    svc.start(60)
    await vi.advanceTimersByTimeAsync(10_000 - 1)
    expect(asked).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    // As before this wait existed: no still of `lower` on record, so both are taken.
    expect(asked).toEqual(['upper', 'lower'])
    expect(vi.getTimerCount()).toBe(1)
    // The wait is over: a report that comes after it starts nothing.
    has = ['upper', 'lower']
    reports()
    await vi.advanceTimersByTimeAsync(0)
    expect(asked).toEqual(['upper', 'lower'])
    svc.stop()
  })

  it('gives up the wait for hald when stopped, and keeps one wait when started again', async () => {
    const waiting = () => {
      vi.useFakeTimers({ now: T0 })
      let has: Array<'upper' | 'lower'> | null = null
      const u = unit(() => has)
      return { ...u, hears: () => {
        has = ['upper']
        u.reports()
      } }
    }
    const stopped = waiting()
    stopped.svc.start(60)
    stopped.svc.stop()
    expect(vi.getTimerCount()).toBe(0)
    stopped.hears()
    await vi.advanceTimersByTimeAsync(60 * MIN)
    expect(stopped.asked).toEqual([])
    vi.useRealTimers()
    const again = waiting()
    again.svc.start(60)
    again.svc.start(30)
    expect(vi.getTimerCount()).toBe(2)
    again.hears()
    await vi.advanceTimersByTimeAsync(0)
    // No still on record, so one is due: taken once, not once per start.
    expect(again.asked).toEqual(['upper'])
    again.svc.stop()
  })

  it('stops retrying a camera once hald no longer reports it', async () => {
    vi.useFakeTimers({ now: T0 })
    let has: Array<'upper' | 'lower'> = ['upper', 'lower']
    const { svc, store, asked, detail } = unit(() => has, c => (c === 'lower' ? new Error('No such device') : frame()))
    for (const camera of ['upper', 'lower'] as const) store.captures.add({ id: `${camera}-old`, camera, ts: T0.toISOString(), path: `${camera}-old.jpg`, bytes: 2048 })
    svc.start(60)
    await vi.advanceTimersByTimeAsync(60 * MIN)
    expect(asked).toEqual(['upper', 'lower'])
    expect(vi.getTimerCount()).toBe(2)
    // The unit is set up as a one-camera unit before the retry comes round.
    has = ['upper']
    await vi.advanceTimersByTimeAsync(2 * MIN)
    // Refused without asking hald, and not queued again.
    expect(asked).toEqual(['upper', 'lower'])
    expect(vi.getTimerCount()).toBe(1)
    // The next scheduled run lets go of the old failure.
    await vi.advanceTimersByTimeAsync(58 * MIN)
    expect(asked).toEqual(['upper', 'lower', 'upper'])
    expect(detail()).toBeUndefined()
    expect(vi.getTimerCount()).toBe(1)
    svc.stop()
  })

  it('stops retrying once stopped', async () => {
    const { svc, bad, taken } = scheduled({ lastStillAgoMin: 0 })
    bad.add('upper')
    svc.start(60)
    await vi.advanceTimersByTimeAsync(60 * MIN)
    svc.stop()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60 * MIN)
    expect(taken.upper).toBe(1)
  })
})
