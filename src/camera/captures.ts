/**
 * Captures — stills from the HAL stored as files (unit) or data URLs (demo),
 * indexed in the Store, pruned to a cap, and served by the server.
 *
 * hald refuses torn frames, which only it can see. This only checks that a
 * whole JPEG arrived, which also covers an older hald or a dropped connection.
 */
import type { HalClient } from '../hardware/types'
import type { Capture, Store } from '../store/types'
import { LinkWatch } from './linkHealth'

export interface BlobSink {
  put(key: string, bytes: Uint8Array): Promise<string>
  get(key: string): Promise<Uint8Array | null>
  remove(key: string): Promise<void>
}

/** In-memory sink for tests and the browser demo. */
export class MemorySink implements BlobSink {
  private readonly m = new Map<string, Uint8Array>()
  async put(key: string, bytes: Uint8Array) {
    this.m.set(key, bytes)
    return key
  }

  async get(key: string) {
    return this.m.get(key) ?? null
  }

  async remove(key: string) {
    this.m.delete(key)
  }
}

export interface CaptureServiceOptions {
  hal: HalClient
  store: Store
  sink: BlobSink
  /** Frames kept per camera (upstream default 720 ≈ 30 days hourly). */
  keep?: number
  now?: () => Date
  /** Minimum plausible JPEG size; smaller means the camera is missing (upstream #144). */
  minBytes?: number
  /** Scores each still after it is stored (ADR-0019); omitted = no analysis. */
  analysis?: { enqueue(c: Capture, bytes: Uint8Array): void, removeArtifacts(captureId: string): Promise<void> }
  /** Every still once it is stored, scheduled or on demand. */
  onStored?: (c: Capture) => void
  /** How long `start` waits for hald to say which cameras the unit has before going by both. */
  systemWaitMs?: number
}

/** SOI at the start and EOI at the end: the whole file arrived. */
export function isWholeJpeg(b: Uint8Array): boolean {
  return b[0] === 0xFF && b[1] === 0xD8 && b.at(-2) === 0xFF && b.at(-1) === 0xD9
}

type Cam = 'upper' | 'lower'

/**
 * Waits before retrying a failed scheduled still, in minutes. A USB hub reset
 * can take a camera away for a minute or two; without these the still is lost
 * until the next interval.
 */
const RETRY_DELAYS_MIN = [2, 5, 15]

/** What a unit has until hald says otherwise, as HomeKit and Home Assistant also assume. */
const BOTH: readonly Cam[] = ['upper', 'lower']

/** Asked for a camera hald doesn't report for this unit. It isn't a failed camera: trying again can't help. */
export class NoSuchCamera extends Error {
  constructor(readonly camera: Cam) {
    super(`this unit has no ${camera} camera`)
  }
}

/** The latest full-size pod-ID still of a camera (#224). Kept apart from the captures. */
export interface PodIdStill {
  camera: Cam
  ts: string
  path: string
  bytes: number
}

/**
 * The newest stored still for `camera`, without taking one. HomeKit and Home
 * Assistant show this rather than waking the camera (ADR 0027).
 */
export async function latestStill(store: Pick<Store, 'captures'>, sink: Pick<BlobSink, 'get'>, camera: Cam): Promise<{ capture: Capture, bytes: Uint8Array } | null> {
  const [capture] = store.captures.list(camera, 1)
  if (!capture) return null
  const bytes = await sink.get(capture.path)
  return bytes ? { capture, bytes } : null
}

export class CaptureService {
  private readonly now: () => Date
  private readonly keep: number
  private readonly minBytes: number
  /** Why each failing camera failed. `camera_missing` covers both, so it only clears once this is empty. */
  private readonly failing = new Map<Cam, string>()
  private readonly link: LinkWatch
  private timer: ReturnType<typeof setInterval> | null = null
  private intervalMin = 0
  /** At most one pending retry per camera. */
  private readonly retries = new Map<Cam, ReturnType<typeof setTimeout>>()
  /** Ends the wait for hald's first report that `start` began, if it is still on. */
  private waiting: (() => void) | null = null
  private readonly podIds = new Map<Cam, PodIdStill>()

  constructor(private readonly o: CaptureServiceOptions) {
    this.now = o.now ?? (() => new Date())
    this.keep = o.keep ?? 720
    this.minBytes = o.minBytes ?? 1024
    this.link = new LinkWatch(o.store.alerts)
    // hald says which cameras the unit has in `system`. This goes by every one
    // it sends, whether or not periodic capture is on, for as long as the service lasts.
    o.hal.subscribe((e) => {
      if (e.type === 'system') this.reconcile()
    })
  }

  /**
   * The cameras hald reports for this unit (`caps.cameras`): both on a Home,
   * one on a unit configured with one, such as a Studio. Both until hald has
   * reported, so a two-camera unit never sees a difference.
   */
  private cameras(): readonly Cam[] {
    return this.o.hal.snapshot().system?.caps.cameras ?? BOTH
  }

  /** Refuses a camera the unit doesn't have before hald is asked. There is no camera to have failed, so nothing is alerted on. */
  private mustHave(camera: Cam): void {
    if (!this.cameras().includes(camera)) throw new NoSuchCamera(camera)
  }

  /** What this capture says about the link. `good` is a frame hald was happy with. */
  private noteLink(camera: Cam, good: boolean, ts: string): void {
    this.link.record(camera, this.o.hal.damagedFrames?.(camera) ?? 0, good, ts)
    this.link.recordBoots(this.o.hal.hubBoots?.() ?? null, ts)
  }

  private fail(camera: Cam, detail: string, ts: string): void {
    this.failing.set(camera, detail)
    this.report(ts)
  }

  private recovered(camera: Cam, ts: string): void {
    this.failing.delete(camera)
    this.report(ts)
  }

  /**
   * Lets go of the failure of a camera hald no longer reports. Nothing could
   * clear it, so it would hold `camera_missing` up for good. A camera that is
   * still reported keeps its failure, and with nothing to let go of the alert
   * is left alone: hald raises and clears it too.
   */
  private reconcile(): void {
    const cameras = this.cameras()
    if ([...this.failing.keys()].some(cam => !cameras.includes(cam))) this.report(this.now().toISOString())
  }

  private report(ts: string): void {
    // Only a camera the unit has can be failing. This also catches a still
    // that failed just after hald stopped reporting its camera.
    const cameras = this.cameras()
    for (const cam of [...this.failing.keys()]) {
      if (!cameras.includes(cam)) this.failing.delete(cam)
    }
    const detail = [...this.failing.values()].join('; ')
    if (!detail) this.o.store.alerts.clear('camera_missing', ts)
    else {
      // hald can clear this shared alert between captures. Check the store,
      // so an unchanged capture failure is reported again after that happens.
      const active = this.o.store.alerts.list({ activeOnly: true }).find(a => a.kind === 'camera_missing')
      if (active?.detail !== detail) this.o.store.alerts.raise('camera_missing', detail, ts)
    }
  }

  async capture(camera: Cam): Promise<Capture> {
    this.mustHave(camera)
    let bytes: Uint8Array
    try {
      bytes = await this.o.hal.captureStill(camera)
    }
    catch (e) {
      const detail = `${camera} camera failed: ${(e as Error).message}`
      const failedAt = this.now().toISOString()
      this.fail(camera, detail, failedAt)
      this.noteLink(camera, false, failedAt)
      throw new Error(detail)
    }
    const ts = this.now().toISOString()
    this.noteLink(camera, true, ts)
    if (bytes.byteLength < this.minBytes) {
      this.fail(camera, `${camera} camera returned ${bytes.byteLength} bytes`, ts)
      throw new Error(`${camera} camera returned no usable image`)
    }
    if (!isWholeJpeg(bytes)) {
      this.fail(camera, `${camera} camera sent an incomplete JPEG`, ts)
      throw new Error(`${camera} camera returned no usable image`)
    }
    this.recovered(camera, ts)
    this.cancelRetry(camera)
    const id = `${camera}-${ts.replace(/[:.]/g, '-')}`
    const path = await this.o.sink.put(`${id}.jpg`, bytes)
    const row: Capture = { id, camera, ts, path, bytes: bytes.byteLength }
    this.o.store.captures.add(row)
    this.o.analysis?.enqueue(row, bytes)
    this.o.onStored?.(row)
    for (const dropped of this.o.store.captures.prune(camera, this.keep)) {
      await this.o.sink.remove(dropped.path)
      await this.o.analysis?.removeArtifacts(dropped.id)
    }
    return row
  }

  /**
   * A full-size still for reading the pods' dot codes (#224). It is not a
   * capture: it isn't listed, scored, pruned with them or counted by the link
   * watch, and a failure raises no alert. Only the latest per camera is kept,
   * overwritten each time. A camera the unit doesn't have is refused as it is
   * for a regular still.
   */
  async capturePodId(camera: Cam): Promise<{ still: PodIdStill, bytes: Uint8Array }> {
    this.mustHave(camera)
    if (!this.o.hal.captureFull) throw new Error('this hardware has no full-size stills')
    const bytes = await this.o.hal.captureFull(camera)
    if (bytes.byteLength < this.minBytes || !isWholeJpeg(bytes)) throw new Error(`${camera} camera returned no usable full-size image`)
    const ts = this.now().toISOString()
    const path = await this.o.sink.put(`podid/${camera}.jpg`, bytes)
    const still: PodIdStill = { camera, ts, path, bytes: bytes.byteLength }
    this.podIds.set(camera, still)
    return { still, bytes }
  }

  /** The latest pod-ID still of `camera` taken since core started, if any. */
  async podId(camera: Cam): Promise<{ still: PodIdStill, bytes: Uint8Array } | null> {
    const still = this.podIds.get(camera)
    if (!still) return null
    const bytes = await this.o.sink.get(still.path)
    return bytes ? { still, bytes } : null
  }

  async bytes(id: string): Promise<{ capture: Capture, bytes: Uint8Array } | null> {
    const capture = this.o.store.captures.get(id)
    if (!capture) return null
    const bytes = await this.o.sink.get(capture.path)
    return bytes ? { capture, bytes } : null
  }

  latest(camera: Cam): Promise<{ capture: Capture, bytes: Uint8Array } | null> {
    return latestStill(this.o.store, this.o.sink, camera)
  }

  /**
   * Periodic captures of every camera the unit has. Already running at
   * `intervalMin`, this leaves the cadence alone, so saving other settings
   * doesn't push the next still back. Starting takes one right away when a
   * camera's newest still is already due, so a restart doesn't cost one.
   */
  start(intervalMin: number): void {
    if (this.timer && intervalMin === this.intervalMin) return
    this.stop()
    if (intervalMin <= 0) return
    this.intervalMin = intervalMin
    this.timer = setInterval(() => void this.captureAll(), intervalMin * 60_000)
    this.onceCamerasKnown(() => {
      const due = this.now().getTime() - intervalMin * 60_000
      // A camera the unit lacks has no still to go by, and would look due for good.
      const stale = this.cameras().some((cam) => {
        const [last] = this.o.store.captures.list(cam, 1)
        return !last || Date.parse(last.ts) <= due
      })
      if (stale) void this.captureAll()
    })
  }

  /**
   * Runs `then` once hald has said which cameras the unit has: at once when it
   * already has, else on its first report. Core can start before hald's
   * retained `system` message arrives, and going by both cameras until then
   * would take a one-camera unit's missing camera for overdue. A hald that
   * hasn't reported within `systemWaitMs` isn't waited for: `then` runs on
   * both cameras, as it would have.
   */
  private onceCamerasKnown(then: () => void): void {
    if (this.o.hal.snapshot().system) return then()
    const done = () => {
      this.waiting?.()
      then()
    }
    const timer = setTimeout(done, this.o.systemWaitMs ?? 10_000)
    const unsubscribe = this.o.hal.subscribe((e) => {
      if (e.type === 'system') done()
    })
    this.waiting = () => {
      clearTimeout(timer)
      unsubscribe()
      this.waiting = null
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.waiting?.()
    for (const cam of [...this.retries.keys()]) this.cancelRetry(cam)
  }

  /** Every camera the unit has, now. While running, a camera that fails is retried on its own. */
  async captureAll(): Promise<void> {
    const cameras = this.cameras()
    // Upper first, as always, whatever order hald lists them in.
    for (const cam of BOTH) {
      if (cameras.includes(cam)) await this.capture(cam).catch(() => this.retry(cam, 0, 0))
    }
  }

  /**
   * Tries `camera` again after the `attempt`th delay. Gives up once the delays
   * would reach the next scheduled still, which tries again anyway. Counted
   * in timer time rather than by the clock, which can jump at boot. A camera
   * the unit doesn't have was refused, not failed, so it isn't tried again.
   */
  private retry(camera: Cam, attempt: number, waitedMin: number): void {
    this.cancelRetry(camera)
    const delay = RETRY_DELAYS_MIN[attempt]
    if (!this.timer || delay === undefined || waitedMin + delay >= this.intervalMin) return
    if (!this.cameras().includes(camera)) return
    this.retries.set(camera, setTimeout(() => {
      this.retries.delete(camera)
      void this.capture(camera).catch(() => this.retry(camera, attempt + 1, waitedMin + delay))
    }, delay * 60_000))
  }

  private cancelRetry(camera: Cam): void {
    clearTimeout(this.retries.get(camera))
    this.retries.delete(camera)
  }
}
