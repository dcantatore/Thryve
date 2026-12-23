import { describe, expect, it, vi } from 'vitest'
import { MqttHalClient, type MqttLike } from '../mqttClient'
import { HalRefused } from '../sim'

class FakeMqtt implements MqttLike {
  connected = false
  published: { topic: string, payload: string, opts?: unknown }[] = []
  subscribed: string[] = []
  private handlers = new Map<string, ((...a: never[]) => void)[]>()
  publish(topic: string, payload: string, opts?: unknown) {
    this.published.push({ topic, payload, opts })
  }

  subscribe(t: string | string[]) {
    this.subscribed.push(...(Array.isArray(t) ? t : [t]))
  }

  on(event: string, cb: (...a: never[]) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb])
  }

  end() {}
  fire(event: string, ...args: unknown[]) {
    for (const h of this.handlers.get(event) ?? []) (h as (...a: unknown[]) => void)(...args)
  }

  msg(topic: string, payload: unknown) {
    this.fire('message', topic, new TextEncoder().encode(typeof payload === 'string' ? payload : JSON.stringify(payload)))
  }
}

const U = 'gardyn-abc'
function make() {
  const mqtt = new FakeMqtt()
  const client = new MqttHalClient({ unitId: U, mqtt, httpBase: 'http://hal.local:3001', commandTimeoutMs: 50, fetchImpl: vi.fn(async () => new Response(new Uint8Array(3000), { status: 200 })) as unknown as typeof fetch })
  return { mqtt, client }
}

describe('MqttHalClient', () => {
  it('subscribes to the contract topics on connect and rebuilds the snapshot from retained messages', () => {
    const { mqtt, client } = make()
    mqtt.fire('connect')
    expect(mqtt.subscribed).toContain(`seedypod/${U}/sensor/+`)
    mqtt.msg(`seedypod/${U}/availability`, 'online')
    mqtt.msg(`seedypod/${U}/system`, { contract: 1, unitId: U, model: 'gardyn 3.0', halVersion: '0.1.0', caps: { sensors: ['air_temp'], actuators: ['light', 'pump'], cameras: ['upper'] }, limits: { pumpMaxRunS: 900, pumpMaxDuty: 30, waterLowCm: 16 } })
    mqtt.msg(`seedypod/${U}/sensor/air_temp`, { ts: '2026-10-31T00:00:00Z', value: 22.5, unit: '°C' })
    mqtt.msg(`seedypod/${U}/alert/water_low`, { kind: 'water_low', active: true, ts: '2026-10-31T00:00:00Z', detail: 'low' })
    const s = client.snapshot()
    expect(s.online).toBe(true)
    expect(s.system?.limits.pumpMaxDuty).toBe(30)
    expect(s.sensors.air_temp?.value).toBe(22.5)
    expect(s.alerts.water_low?.active).toBe(true)
  })

  it('counts each sensor\'s flaky readings and keeps its last good one', () => {
    const { mqtt, client } = make()
    const level = (value: number, quality: string) => mqtt.msg(`seedypod/${U}/sensor/water_level_pct`, { ts: '2026-10-31T00:00:00Z', value, unit: '%', quality })
    level(62, 'good')
    level(10, 'suspect')
    level(12, 'suspect')
    expect(client.snapshot().quality?.water_level_pct).toMatchObject({ flaky: 2, total: 3, lastGood: { value: 62 } })
  })

  it('publishes a command and resolves when hald echoes the new state', async () => {
    const { mqtt, client } = make()
    const p = client.setActuator('light', { on: true, level: 60 })
    expect(mqtt.published.at(-1)).toMatchObject({ topic: `seedypod/${U}/actuator/light/set`, payload: JSON.stringify({ on: true, level: 60 }) })
    mqtt.msg(`seedypod/${U}/actuator/light/state`, { on: true, level: 60, since: '2026-10-31T00:00:00Z', fault: null, remainingS: null })
    await expect(p).resolves.toMatchObject({ on: true, level: 60 })
  })

  it('maps a refused start (state echo with fault, off) to HalRefused and times out otherwise', async () => {
    const { mqtt, client } = make()
    const p = client.setActuator('pump', { on: true })
    mqtt.msg(`seedypod/${U}/actuator/pump/state`, { on: false, level: 0, since: '2026-10-31T00:00:00Z', fault: 'dry-run', remainingS: null })
    await expect(p).rejects.toBeInstanceOf(HalRefused)
    await expect(client.setActuator('pump', { on: false })).rejects.toThrow(/did not acknowledge/)
  })

  it('counts a run\'s seconds left down to now, since hald sends them only when the state changes', () => {
    let now = Date.parse('2026-11-11T00:03:05Z')
    const mqtt = new FakeMqtt()
    const client = new MqttHalClient({ unitId: U, mqtt, httpBase: '', now: () => new Date(now) })
    mqtt.msg(`seedypod/${U}/actuator/pump/state`, { on: true, level: 30, since: '2026-11-11T00:03:05Z', fault: null, remainingS: 900 })
    expect(client.snapshot().actuators.pump?.remainingS).toBe(900)
    // Six minutes on, the unit's API said 900 still.
    now += 6 * 60_000 + 500
    expect(client.snapshot().actuators.pump?.remainingS).toBe(540)
    now += 20 * 60_000
    expect(client.snapshot().actuators.pump?.remainingS).toBe(0)
    mqtt.msg(`seedypod/${U}/actuator/light/state`, { on: true, level: 100, since: '2026-11-11T00:03:05Z', fault: null, remainingS: null })
    expect(client.snapshot().actuators.light?.remainingS).toBeNull()
  })

  it('subscribes immediately when handed an already-connected client (connectAsync)', () => {
    const mqtt = new FakeMqtt()
    mqtt.connected = true
    void new MqttHalClient({ unitId: U, mqtt, httpBase: '' })
    expect(mqtt.subscribed).toContain(`seedypod/${U}/system`)
    mqtt.fire('connect')
    expect(mqtt.subscribed.filter(t => t === `seedypod/${U}/system`)).toHaveLength(2)
  })

  it('round-trips a calibration and ignores retained results nobody asked for', async () => {
    const { mqtt, client } = make()
    mqtt.fire('connect')
    expect(mqtt.subscribed).toContain(`seedypod/${U}/sensor/+/calibration`)
    mqtt.msg(`seedypod/${U}/sensor/ph/calibration`, { ts: '2026-10-30T00:00:00Z', point: 'low', ok: true, points: 2, detail: '' })
    const p = client.calibrate('ph', { point: 'mid', value: 7 })
    expect(mqtt.published.at(-1)).toMatchObject({ topic: `seedypod/${U}/sensor/ph/calibrate`, payload: JSON.stringify({ point: 'mid', value: 7 }) })
    mqtt.msg(`seedypod/${U}/sensor/ph/calibration`, { ts: '2026-10-31T00:00:00Z', point: 'low', ok: true, points: 2, detail: '' })
    mqtt.msg(`seedypod/${U}/sensor/ph/calibration`, { ts: '2026-10-31T00:00:01Z', point: 'mid', ok: true, points: 1, detail: '' })
    await expect(p).resolves.toMatchObject({ ok: true, points: 1 })
    expect(client.snapshot().sensors.ph).toBeUndefined()
    const slow = new MqttHalClient({ unitId: U, mqtt, httpBase: '', calibrationTimeoutMs: 10 })
    await expect(slow.calibrate('ec', { point: 'dry' })).rejects.toThrow(/did not report ec calibration/)
  })

  it('round-trips devices/set by requestId and tracks the retained inventory', async () => {
    const { mqtt, client } = make()
    mqtt.fire('connect')
    expect(mqtt.subscribed).toEqual(expect.arrayContaining([`seedypod/${U}/devices`, `seedypod/${U}/devices/result`]))
    const inv = { sensors: [], addable: [] }
    mqtt.msg(`seedypod/${U}/devices`, inv)
    expect(client.snapshot().devices).toEqual(inv)
    const p = client.addSensor('ezo_ph', 0x63)
    const sent = JSON.parse(mqtt.published.at(-1)?.payload ?? '{}')
    expect(mqtt.published.at(-1)?.topic).toBe(`seedypod/${U}/devices/set`)
    expect(sent).toMatchObject({ op: 'add', kind: 'ezo_ph', addr: 0x63 })
    mqtt.msg(`seedypod/${U}/devices/result`, { requestId: 'someone-else', ok: true, detail: '' })
    mqtt.msg(`seedypod/${U}/devices/result`, { requestId: sent.requestId, ok: false, detail: 'probe failed' })
    await expect(p).resolves.toEqual({ requestId: sent.requestId, ok: false, detail: 'probe failed' })
    const slow = new MqttHalClient({ unitId: U, mqtt, httpBase: '', devicesTimeoutMs: 10 })
    await expect(slow.removeSensor('ezo_ph', 0x63)).rejects.toThrow(/did not answer the remove ezo_ph request/)
  })

  it('sets the unit up as a model by requestId, and has the new system by the time hald answers', async () => {
    const { mqtt, client } = make()
    mqtt.fire('connect')
    expect(mqtt.subscribed).toContain(`seedypod/${U}/unit/model/result`)
    const system = (unitModel: unknown, cameras: string[]) => ({ contract: 1, unitId: U, model: 'gardyn 3.0', halVersion: '0.1.0', caps: { sensors: [], actuators: ['light', 'pump'], cameras }, unitModel, limits: { pumpMaxRunS: 900, pumpMaxDuty: 30, waterLowCm: 16 } })
    mqtt.msg(`seedypod/${U}/system`, system({ selected: null, suggested: 'studio_2', suggestedWhy: 'one camera', cameras: [{ name: 'upper', rotate: 0 }, { name: 'lower', rotate: 0 }] }, ['lower', 'upper']))

    const p = client.setUnitModel('studio_2')
    const sent = JSON.parse(mqtt.published.at(-1)?.payload ?? '{}')
    expect(mqtt.published.at(-1)?.topic).toBe(`seedypod/${U}/unit/model/set`)
    expect(sent).toEqual({ requestId: sent.requestId, model: 'studio_2' })
    // hald publishes the system it now runs, then the result.
    mqtt.msg(`seedypod/${U}/system`, system({ selected: 'studio_2', suggested: 'studio_2', suggestedWhy: 'one camera', cameras: [{ name: 'upper', rotate: 90 }] }, ['upper']))
    mqtt.msg(`seedypod/${U}/unit/model/result`, { requestId: 'someone-else', ok: false, detail: 'not this one' })
    mqtt.msg(`seedypod/${U}/unit/model/result`, { requestId: sent.requestId, ok: true, detail: '' })
    await expect(p).resolves.toEqual({ requestId: sent.requestId, ok: true, detail: '' })
    expect(client.snapshot().system?.caps.cameras).toEqual(['upper'])
    expect(client.snapshot().system?.unitModel?.selected).toBe('studio_2')

    // Other names its cameras; a refusal comes back as hald worded it.
    const other = client.setUnitModel('other', [{ name: 'upper', rotate: 180 }])
    const asked = JSON.parse(mqtt.published.at(-1)?.payload ?? '{}')
    expect(asked).toEqual({ requestId: asked.requestId, model: 'other', cameras: [{ name: 'upper', rotate: 180 }] })
    mqtt.msg(`seedypod/${U}/unit/model/result`, { requestId: asked.requestId, ok: false, detail: 'the upper camera is taking a photo; try again in a moment' })
    await expect(other).resolves.toMatchObject({ ok: false, detail: 'the upper camera is taking a photo; try again in a moment' })
  })

  it('doesn\'t ask an older hald for a model, and gives up on one that never answers', async () => {
    const { mqtt, client } = make()
    mqtt.fire('connect')
    mqtt.msg(`seedypod/${U}/system`, { contract: 1, unitId: U, model: 'gardyn 3.0', halVersion: '0.1.0', caps: { sensors: [], actuators: [], cameras: ['upper'] }, limits: { pumpMaxRunS: 900, pumpMaxDuty: 30, waterLowCm: 16 } })
    const before = mqtt.published.length
    await expect(client.setUnitModel('studio_2')).resolves.toMatchObject({ ok: false, detail: 'this hald can\'t be set up as a model; update it' })
    expect(mqtt.published).toHaveLength(before)

    const quiet = new FakeMqtt()
    const slow = new MqttHalClient({ unitId: U, mqtt: quiet, httpBase: '', devicesTimeoutMs: 10 })
    quiet.fire('connect')
    quiet.msg(`seedypod/${U}/system`, { contract: 1, unitId: U, model: 'gardyn 3.0', halVersion: '0.1.0', caps: { sensors: [], actuators: [], cameras: [] }, unitModel: { selected: null, suggested: null, cameras: [] }, limits: { pumpMaxRunS: 900, pumpMaxDuty: 30, waterLowCm: 16 } })
    await expect(slow.setUnitModel('home_3')).rejects.toThrow(/did not answer the model request/)
  })

  it('passes on why hald refused a still, or the status if it gave no reason', async () => {
    const still = (fetchImpl: () => Promise<Response>) => new MqttHalClient({ unitId: U, mqtt: new FakeMqtt(), httpBase: '', fetchImpl: fetchImpl as unknown as typeof fetch }).captureStill('upper')
    await expect(still(async () => new Response('no good frame in 3 attempts\n', { status: 503 }))).rejects.toThrow(/^no good frame in 3 attempts$/)
    await expect(still(async () => new Response('', { status: 500 }))).rejects.toThrow('HTTP 500')
  })

  it('fetches a full-size pod-ID still without touching the link counts (#224)', async () => {
    const urls: string[] = []
    const answers = [
      new Response(new Uint8Array(3000), { headers: { 'x-seedypod-damaged-frames': '2' } }),
      new Response(new Uint8Array(9000)),
      new Response('no good full-size frame: damaged frame\n', { status: 503 }),
      new Response('', { status: 404 }),
    ]
    const client = new MqttHalClient({ unitId: U, mqtt: new FakeMqtt(), httpBase: 'http://hald', fetchImpl: (async (url: string) => {
      urls.push(url)
      return answers.shift()
    }) as unknown as typeof fetch })
    await client.captureStill('upper')
    expect((await client.captureFull('upper')).byteLength).toBe(9000)
    expect(urls[1]).toBe('http://hald/camera/full/upper.jpg')
    expect(client.damagedFrames('upper')).toBe(2)
    await expect(client.captureFull('lower')).rejects.toThrow(/^no good full-size frame: damaged frame$/)
    await expect(client.captureFull('lower')).rejects.toThrow(/update it/)
  })

  it('picks up what a still says about the link, whether or not it was good', async () => {
    const answers = [
      new Response(new Uint8Array(3000), { headers: { 'x-seedypod-damaged-frames': '2', 'x-seedypod-hub-boots': '8/10' } }),
      new Response('no good frame', { status: 503, headers: { 'x-seedypod-damaged-frames': '1' } }),
    ]
    const client = new MqttHalClient({ unitId: U, mqtt: new FakeMqtt(), httpBase: '', fetchImpl: (async () => answers.shift()) as unknown as typeof fetch })
    expect(client.damagedFrames('upper')).toBe(0)
    expect(client.hubBoots()).toBeNull()
    await client.captureStill('upper')
    expect(client.damagedFrames('upper')).toBe(2)
    expect(client.damagedFrames('lower')).toBe(0)
    expect(client.hubBoots()).toEqual({ missing: 8, total: 10 })
    await expect(client.captureStill('lower')).rejects.toThrow('no good frame')
    expect(client.damagedFrames('lower')).toBe(1)
    expect(client.hubBoots()).toBeNull()
  })

  it('doesn\'t repeat the last still\'s damage when hald can\'t be reached', async () => {
    let up = true
    const client = new MqttHalClient({
      unitId: U,
      mqtt: new FakeMqtt(),
      httpBase: '',
      fetchImpl: (async () => {
        if (!up) throw new Error('fetch failed')
        return new Response(new Uint8Array(3000), { headers: { 'x-seedypod-damaged-frames': '3' } })
      }) as unknown as typeof fetch,
    })
    await client.captureStill('upper')
    expect(client.damagedFrames('upper')).toBe(3)
    up = false
    await expect(client.captureStill('upper')).rejects.toThrow('fetch failed')
    expect(client.damagedFrames('upper')).toBe(0)
  })

  it('acknowledges alerts, fetches stills over HTTP, forwards button events, and drops garbage', async () => {
    const { mqtt, client } = make()
    const events: string[] = []
    client.subscribe(e => events.push(e.type))
    await client.acknowledgeAlert('pump_fault')
    expect(mqtt.published.at(-1)?.topic).toBe(`seedypod/${U}/alert/pump_fault/ack`)
    expect((await client.captureStill('upper')).byteLength).toBe(3000)
    mqtt.msg(`seedypod/${U}/event/button`, { press: 'double' })
    mqtt.msg(`seedypod/${U}/sensor/air_temp`, 'not json')
    mqtt.msg(`seedypod/${U}/alert/water_low`, { kind: 'water_low', active: true, ts: 'not-a-date', detail: '' })
    mqtt.msg(`other/${U}/sensor/air_temp`, { ts: '2026-10-31T00:00:00Z', value: 1, unit: 'x' })
    expect(events).toEqual(['button'])
  })
})

describe('the dry-run guard', () => {
  const system = (limits: Record<string, unknown>) => ({ contract: 1, unitId: U, model: 'gardyn 3.0', halVersion: '0.1.0', caps: { sensors: ['pump_a'], actuators: ['light', 'pump'], cameras: [] }, limits: { pumpMaxRunS: 900, pumpMaxDuty: 30, waterLowCm: 16, ...limits } })
  const graceOnly = { pumpDryGuard: 'both', pumpDryGraceMs: 1000, pumpDryGraceMinMs: 300, pumpDryGraceMaxMs: 5000 }
  const guarded = { ...graceOnly, pumpDryGuardAsked: 'both', pumpDryGuardApp: true, pumpDryCurrentA: null, pumpDryCurrentMinA: 0.3, pumpDryCurrentMaxA: 3, waterLowMinCm: 8, waterLowMaxCm: 19, waterLowHoldMs: 0, waterLowHoldMinMs: 0, waterLowHoldMaxMs: 60_000 }

  it('asks hald for a change and resolves with the limits it republishes', async () => {
    const { mqtt, client } = make()
    mqtt.msg(`seedypod/${U}/system`, system(guarded))
    const p = client.setPumpGuard({ dryGraceMs: 10_000, dryCurrentA: 0.8, dryGuard: 'current', waterLowCm: 15, waterLowHoldMs: 5000 })
    expect(mqtt.published.at(-1)).toMatchObject({ topic: `seedypod/${U}/pump/guard/set`, opts: { qos: 1 } })
    expect(JSON.parse(mqtt.published.at(-1)?.payload ?? '{}')).toEqual({ dryGraceMs: 10_000, dryCurrentA: 0.8, dryGuard: 'current', waterLowCm: 15, waterLowHoldMs: 5000 })
    // hald holds it to its bounds; core takes what hald reports.
    mqtt.msg(`seedypod/${U}/system`, system({ ...guarded, pumpDryGraceMs: 5000, pumpDryGuard: 'current', pumpDryCurrentA: 0.8 }))
    await expect(p).resolves.toMatchObject({ pumpDryGraceMs: 5000, pumpDryGuard: 'current', pumpDryCurrentA: 0.8 })
    expect(client.snapshot().system?.limits.pumpDryGraceMs).toBe(5000)
  })

  it('refuses what an older hald can\'t take, and times out on one that never answers', async () => {
    const { mqtt, client } = make()
    await expect(client.setPumpGuard({ dryGraceMs: 1000 })).rejects.toBeInstanceOf(HalRefused)
    mqtt.msg(`seedypod/${U}/system`, system({}))
    await expect(client.setPumpGuard({ dryGraceMs: 1000 })).rejects.toThrow(/grace; update it/)
    // A hald with the grace but not the rest takes only the grace.
    mqtt.msg(`seedypod/${U}/system`, system(graceOnly))
    await expect(client.setPumpGuard({ dryCurrentA: 0.8 })).rejects.toThrow(/cutoff or guard; update it/)
    await expect(client.setPumpGuard({ dryGuard: 'current' })).rejects.toThrow(/cutoff or guard; update it/)
    expect(mqtt.published).toHaveLength(0)
    mqtt.msg(`seedypod/${U}/system`, system({ ...guarded, waterLowHoldMs: undefined }))
    await expect(client.setPumpGuard({ waterLowCm: 15 })).rejects.toThrow(/tank-level cutoff; update it/)
    mqtt.msg(`seedypod/${U}/system`, system({ ...guarded, pumpDryGuardApp: false }))
    await expect(client.setPumpGuard({ dryGuard: 'level' })).rejects.toThrow(/locked in hal.toml/)
    expect(mqtt.published).toHaveLength(0)
    const late = client.setPumpGuard({ dryGraceMs: 1000 })
    // Some other publish in between isn't the answer.
    mqtt.msg(`seedypod/${U}/availability`, 'online')
    await expect(late).rejects.toThrow(/did not report the dry-run guard within 50 ms/)
    expect(() => client.setPumpGuard({ dryGraceMs: -1 })).toThrow()
    expect(() => client.setPumpGuard({})).toThrow()
    expect(Object.keys(JSON.parse(mqtt.published.at(-1)?.payload ?? '{}'))).toEqual(['dryGraceMs'])
  })

  it('keeps the last run hald recorded, and tells subscribers', () => {
    const { mqtt, client } = make()
    const seen: string[] = []
    client.subscribe(e => seen.push(e.type))
    const run = { startedAt: '2026-11-16T16:00:00Z', endedAt: '2026-11-16T16:10:00Z', everyMs: 100, samples: [[0, 0, 12.5], [100, 0.2, 12.4]], wetA: 0.93, endedBy: 'deadline', fault: null, levelPct: 60, levelCm: 11 }
    mqtt.msg(`seedypod/${U}/pump/run`, run)
    expect(client.snapshot().lastRun).toEqual(run)
    expect(seen).toEqual(['pumpRun'])
  })
})
