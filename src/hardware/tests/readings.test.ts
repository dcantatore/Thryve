import { serve } from '@hono/node-server'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, textUpTo } from '../../../server/app'
import { liveSignals } from '../../autopilot/signals'
import { trusted } from '../../care/chores'
import { createEventBus, type CoreEvent } from '../../lib/eventBus'
import { createCore } from '../../server/bootstrap'
import { openApiDocument } from '../../server/openapi'
import { appRouter } from '../../server/routers/app'
import { createCallerFactory } from '../../server/trpc'
import { MemoryStore } from '../../store/memory'
import { SqliteStore } from '../../store/sqlite'
import type { Store } from '../../store/types'
import { ExternalHal } from '../external'
import { canonical, FUTURE_SLACK_MS, HISTORY_MS, ingestReadings, MAX_BODY_BYTES, MAX_READINGS } from '../readings'
import { SimHal } from '../sim'
import type { HalClient } from '../types'

const T0 = Date.parse('2026-12-17T10:00:00.000Z')
const MIN = 60_000
const at = (ms: number) => new Date(T0 + ms).toISOString()
const FROM = at(-200 * 86_400_000)
const TO = at(86_400_000)

interface Outcome { current: number, history: number, refused: Array<{ index: number, reason: string }> }

function unit(o: { store?: Store, bare?: boolean, clockTrusted?: () => boolean, clockSynced?: () => boolean } = {}) {
  const store = o.store ?? new MemoryStore()
  const events = createEventBus()
  const sim = new SimHal({ tickMs: 0 })
  const hal: HalClient = o.bare ? sim : new ExternalHal(sim, { events })
  const core = createCore({ hal, store, events, version: 'test', clockTrusted: o.clockTrusted, clockSynced: o.clockSynced })
  const { app } = createApp({ ctx: core.ctx })
  const c = createCallerFactory(appRouter)(core.ctx)
  const seen: CoreEvent[] = []
  events.subscribe(e => seen.push(e))
  // A device on the LAN: not loopback, so an API key would apply to it anywhere else.
  const post = (token: string | null, body: unknown, headers: Record<string, string> = {}) => app.request('/api/readings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.9', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const send = async (token: string, readings: unknown[], extra: Record<string, unknown> = {}) => {
    const r = await post(token, { readings, ...extra })
    expect(r.status).toBe(200)
    return await r.json() as Outcome
  }
  const source = async (name = 'pH box') => {
    const made = await c.externalSources.create({ name })
    return { id: made.source.id, token: made.token }
  }
  const history = (sensor: 'ph' | 'ec' | 'water_temp') => store.telemetry.range(sensor, FROM, TO, 5000).map(p => [p.ts, p.value])
  const posted = (path: string) => seen.filter(e => e.kind === 'mutation' && e.path === path).length
  const live = () => seen.filter(e => e.kind === 'hal' && e.event.type === 'sensor').map(e => (e as { event: { id: string, reading: { value: number } } }).event).map(e => [e.id, e.reading.value])
  return { store, sim, hal, core, app, c, seen, post, send, source, history, posted, live }
}

/** A post that is authenticated at once and whose body arrives when `send` is called. */
function slowPost(app: { request: (r: Request) => Response | Promise<Response> }, token: string, body: unknown) {
  let send = () => {}
  let begun = () => {}
  const reading = new Promise<void>(resolve => (begun = resolve))
  const stream = new ReadableStream<Uint8Array>({
    start: (c) => {
      send = () => {
        c.enqueue(new TextEncoder().encode(JSON.stringify(body)))
        c.close()
      }
    },
    // Asked for only once the handler reads the body: the token has been checked by then.
    pull: () => begun(),
  }, { highWaterMark: 0 })
  const answer = Promise.resolve(app.request(new Request('http://unit.local/api/readings', { method: 'POST', headers: { 'content-type': 'application/json', 'authorization': `Bearer ${token}` }, body: stream, duplex: 'half' } as RequestInit)))
  return { reading, send, answer }
}

const ph = (ms: number, value = 6.12) => ({ sensor: 'ph', value, unit: 'pH', ts: at(ms) })
const ec = (ms: number, value = 1.42) => ({ sensor: 'ec', value, unit: 'mS/cm', ts: at(ms) })

describe('POST /api/readings', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('takes what the sensors box sends, and the readings join the unit\'s sensors', async () => {
    const u = unit()
    const { id, token } = await u.source()
    u.seen.length = 0
    const r = await u.post(token, {
      source: { model: 'seedypod-sensors 0.1.0', interval_s: 60 },
      readings: [
        { sensor: 'ph', value: 6.12, unit: 'pH', ts: '2026-12-17T10:00:00Z' },
        { sensor: 'ec', value: 1.42, unit: 'mS/cm', ts: '2026-12-17T09:59:59.123456789Z' },
        { sensor: 'water_temp', value: 21.5, unit: '°C', ts: '2026-12-17T11:00:00+01:00' },
      ],
      calibrated: { ph: '2026-12-15T09:00:00Z', ec: '2026-12-15T09:10:00Z' },
    })
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toMatch(/^application\/json/)
    expect(await r.json()).toEqual({ current: 3, history: 0, refused: [] })

    const sensors = await u.c.sensors.latest()
    expect(sensors.ph).toEqual({ ts: at(0), value: 6.12, unit: 'pH', quality: 'good' })
    expect(sensors.ec).toEqual({ ts: '2026-12-17T09:59:59.123Z', value: 1.42, unit: 'mS/cm', quality: 'good' })
    expect(sensors.water_temp).toEqual({ ts: at(0), value: 21.5, unit: '°C', quality: 'good' })
    expect(await u.c.sensors.read({ id: 'ph' })).toMatchObject({ value: 6.12 })
    expect((await u.c.system.info()).system?.caps.sensors).toEqual(expect.arrayContaining(['air_temp', 'ph', 'ec', 'water_temp']))
    // Each is one live value on the bus, and one row of history under its own time.
    expect(u.live()).toEqual([['ph', 6.12], ['ec', 1.42], ['water_temp', 21.5]])
    expect(u.history('ph')).toEqual([[at(0), 6.12]])
    expect(u.history('ec')).toEqual([['2026-12-17T09:59:59.123Z', 1.42]])
    expect(u.history('water_temp')).toEqual([[at(0), 21.5]])

    expect(await u.c.externalSources.list()).toEqual([{ id, name: 'pH box', createdAt: at(0), revokedAt: null, lastPostAt: at(0), sensors: ['ph', 'ec', 'water_temp'], model: 'seedypod-sensors 0.1.0', intervalS: 60, freshS: 180, calibrated: { ph: '2026-12-15T09:00:00Z', ec: '2026-12-15T09:10:00Z' }, boost: null }])
    expect(u.posted('externalSources')).toBe(1)
    // The next post changes nothing about the source but when it last posted: no one is told to refetch.
    vi.setSystemTime(T0 + MIN)
    expect(await u.send(token, [ph(MIN, 6.2)], { source: { model: 'seedypod-sensors 0.1.0', interval_s: 60 }, calibrated: { ph: '2026-12-15T09:00:00Z' } })).toEqual({ current: 1, history: 0, refused: [] })
    expect(u.posted('externalSources')).toBe(1)
    expect((await u.c.externalSources.list())[0]).toMatchObject({ lastPostAt: at(MIN), calibrated: { ph: '2026-12-15T09:00:00Z', ec: '2026-12-15T09:10:00Z' } })
    // A recalibration is news, and replaces only that probe's date.
    await u.send(token, [], { calibrated: { ph: '2026-12-17T10:00:30Z' } })
    expect(u.posted('externalSources')).toBe(2)
    expect((await u.c.externalSources.list())[0]?.calibrated).toEqual({ ph: '2026-12-17T10:00:30Z', ec: '2026-12-15T09:10:00Z' })
  })

  it('answers 401 for a missing, unknown or revoked token, and stores nothing', async () => {
    const u = unit()
    const { id, token } = await u.source()
    const body = { readings: [ph(0)] }
    for (const r of [await u.post(null, body), await u.post('spsrc_nope', body), await u.post(token.slice(0, -1), body), await u.post(`${token}0`, body), await u.post(null, body, { authorization: `Basic ${token}` }), await u.post(null, body, { authorization: 'Bearer ' })]) {
      expect(r.status).toBe(401)
      expect(await r.json()).toEqual({ error: 'unauthorized' })
    }
    // The stored hash is not a token.
    expect((await u.post(u.store.externalSources.get(id)?.tokenHash ?? '', body)).status).toBe(401)
    expect(u.history('ph')).toEqual([])
    expect(u.store.externalSources.get(id)?.lastPostAt).toBeNull()
    // The scheme's case doesn't matter, as for the API key.
    expect((await u.post(null, body, { authorization: `bearer ${token}` })).status).toBe(200)
    await u.c.externalSources.revoke({ id })
    expect((await u.post(token, body)).status).toBe(401)
  })

  it('refuses a post whose source was revoked while its body was on the way', async () => {
    const u = unit()
    const { id, token } = await u.source()
    const late = slowPost(u.app, token, { readings: [ph(0)] })
    await late.reading
    await u.c.externalSources.revoke({ id })
    late.send()
    const r = await late.answer
    expect(r.status).toBe(401)
    expect(await r.json()).toEqual({ error: 'unauthorized' })
    expect((await u.c.sensors.latest()).ph).toBeUndefined()
    expect(u.history('ph')).toEqual([])
    expect(u.store.externalSources.get(id)).toMatchObject({ sensors: [], lastPostAt: null })
    // A source that isn't there is answered the same way.
    expect(ingestReadings(u.core.ctx, 99, { readings: [ph(0)] })).toBe('revoked')
  })

  it('keeps what two posts from one source came to own while both bodies were on the way', async () => {
    const u = unit()
    const { id, token } = await u.source()
    const a = slowPost(u.app, token, { source: { model: 'box 1', interval_s: 30 }, readings: [ph(0)], calibrated: { ph: at(-MIN) } })
    const b = slowPost(u.app, token, { readings: [ec(0)], calibrated: { ec: at(-2 * MIN) } })
    await Promise.all([a.reading, b.reading])
    a.send()
    expect(await (await a.answer).json()).toEqual({ current: 1, history: 0, refused: [] })
    b.send()
    expect(await (await b.answer).json()).toEqual({ current: 1, history: 0, refused: [] })
    // The second post saw the source before the first changed it, and still adds to it.
    expect(u.store.externalSources.get(id)).toMatchObject({ sensors: ['ph', 'ec'], model: 'box 1', intervalS: 30, calibrated: { ph: at(-MIN), ec: at(-2 * MIN) } })
    const { token: other } = await u.source('Other')
    expect((await u.send(other, [ph(1000), ec(1000)])).refused).toEqual([
      { index: 0, reason: 'ph comes from "pH box": one source per quantity' },
      { index: 1, reason: 'ec comes from "pH box": one source per quantity' },
    ])
  })

  it('uses the source\'s token even when an API key guards the rest of the API', async () => {
    const u = unit()
    const { token } = await u.source()
    u.store.settings.update({ apiKey: 'api' })
    expect((await u.post(token, { readings: [ph(0)] })).status).toBe(200)
    // The API key is not a source, and a source's token is not the API key.
    expect((await u.post('api', { readings: [ph(0)] })).status).toBe(401)
    expect((await u.app.request('/api/external-sources', { headers: { 'x-forwarded-for': '10.0.0.9', 'authorization': `Bearer ${token}` } })).status).toBe(401)
    expect((await u.app.request('/api/external-sources', { headers: { 'x-forwarded-for': '10.0.0.9', 'x-api-key': 'api' } })).status).toBe(200)
  })

  it('asks for the batch again while the unit\'s clock isn\'t set, rather than refuse readings the device would drop', async () => {
    let trustedClock = false
    const u = unit({ clockTrusted: () => trustedClock })
    const { token } = await u.source()
    const r = await u.post(token, { readings: [ph(0)] })
    expect(r.status).toBe(503)
    expect(await r.json()).toEqual({ error: 'the unit\'s clock isn\'t set yet; send these again' })
    expect(u.history('ph')).toEqual([])
    // Who is asking still comes first.
    expect((await u.post('spsrc_nope', { readings: [ph(0)] })).status).toBe(401)
    trustedClock = true
    expect((await u.post(token, { readings: [ph(0)] })).status).toBe(200)
  })

  it('asks again for readings ahead of a clock no time server has set, and refuses them for good only once one has', async () => {
    // Three minutes after a power cut the scheduler trusts the clock so an offline unit still waters; it may be hours behind.
    let synced = false
    const u = unit({ clockTrusted: () => true, clockSynced: () => synced })
    const { id, token } = await u.source()
    const batch = { readings: [ph(-3_600_000, 5.9), ph(0, 6.0), ph(FUTURE_SLACK_MS + 1, 6.1), ph(2 * 3_600_000, 6.2), { sensor: 'orp', value: 1, unit: 'mV', ts: at(0) }] }
    const r = await u.post(token, batch)
    // A 2xx would have the device drop the two readings its own, correct clock stamped.
    expect(r.status).toBe(503)
    expect(await r.json()).toEqual({ error: 'the unit\'s clock hasn\'t been set by a time server and some of these readings are ahead of it; send them again' })
    // What isn't ahead is kept, as history: with the clocks apart, none of it can be called current.
    expect(u.history('ph')).toEqual([[at(-3_600_000), 5.9], [at(0), 6.0]])
    expect((await u.c.sensors.latest()).ph).toBeUndefined()
    expect(u.live()).toEqual([])
    expect(u.store.externalSources.get(id)).toMatchObject({ sensors: ['ph'], lastPostAt: at(0) })
    // The time server answers: the clock moves, and the same batch is taken whole and stored once.
    synced = true
    vi.setSystemTime(T0 + 2 * 3_600_000)
    const again = await u.post(token, batch)
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual({ current: 1, history: 3, refused: [{ index: 4, reason: 'sensor "orp" isn\'t taken: send ph, ec, water_temp' }] })
    expect(u.history('ph')).toEqual([[at(-3_600_000), 5.9], [at(0), 6.0], [at(FUTURE_SLACK_MS + 1), 6.1], [at(2 * 3_600_000), 6.2]])
    expect((await u.c.sensors.latest()).ph?.value).toBe(6.2)
    // With the clock set, a reading ahead of it is the device's mistake.
    expect(await u.send(token, [ph(3 * 3_600_000)])).toEqual({ current: 0, history: 0, refused: [{ index: 0, reason: 'ts is more than 5 minutes ahead of the unit\'s clock' }] })
  })

  it('takes readings on a unit that never reaches a time server, as long as none is ahead of its clock', async () => {
    const u = unit({ clockTrusted: () => true, clockSynced: () => false })
    const { token } = await u.source()
    expect(await u.send(token, [ph(-3_600_000, 5.9), ph(FUTURE_SLACK_MS, 6.0)])).toEqual({ current: 1, history: 1, refused: [] })
    expect((await u.c.sensors.latest()).ph?.value).toBe(6)
  })

  it('answers 400 only for a body that is wrong as a whole', async () => {
    const u = unit()
    const { token } = await u.source()
    const bad = async (body: unknown) => {
      const r = await u.post(token, body)
      expect(r.status).toBe(400)
      return await r.json() as { error: string, issues?: unknown[] }
    }
    expect(await bad('{"readings": [')).toEqual({ error: 'invalid batch: the body isn\'t JSON' })
    expect(await bad('')).toEqual({ error: 'invalid batch: the body isn\'t JSON' })
    expect(await bad([ph(0)])).toMatchObject({ error: 'invalid batch', issues: [expect.anything()] })
    expect((await bad({})).error).toBe('invalid batch')
    expect((await bad({ readings: ph(0) })).error).toBe('invalid batch')
    expect((await bad({ readings: [], source: 'seedypod-sensors' })).error).toBe('invalid batch')
    expect((await bad({ readings: [], source: { interval_s: '60' } })).error).toBe('invalid batch')
    expect((await bad({ readings: [], source: { model: 'x'.repeat(121) } })).error).toBe('invalid batch')
    for (const boost_port of [0, 65536, 80.5, '80']) expect((await bad({ readings: [], source: { boost_port } })).error).toBe('invalid batch')
    expect((await bad({ readings: [], calibrated: { ph: 'last week' } })).error).toBe('invalid batch')
    expect((await bad({ readings: [], calibrated: { ph: '2026-12-15T09:00:00' } })).error).toBe('invalid batch')
    // Nothing of a refused body is kept, not even its good readings.
    expect((await bad({ readings: [ph(0)], calibrated: 7 })).error).toBe('invalid batch')
    expect(u.history('ph')).toEqual([])
    // Metadata it doesn't know is ignored; no readings at all is an empty answer.
    expect(await u.send(token, [], { source: { model: 'x'.repeat(120), firmware: 2 }, calibrated: { orp: 'never' }, note: 'hi' })).toEqual({ current: 0, history: 0, refused: [] })
  })

  it('remembers where a source asked to be told of pump runs, and forgets once a batch stops asking', async () => {
    const u = unit()
    const { id, token } = await u.source()
    const from = (remoteAddress: string | undefined, source?: Record<string, unknown>) => u.app.request('/api/readings', { method: 'POST', headers: { 'content-type': 'application/json', 'authorization': `Bearer ${token}` }, body: JSON.stringify({ readings: [], source }) }, { incoming: { socket: { remoteAddress } } })
    const stored = () => {
      const s = u.store.externalSources.get(id)
      return [s?.boostAddress, s?.boostPort]
    }
    const told = async () => (await u.c.externalSources.list())[0]?.boost
    expect(stored()).toEqual([null, null])
    // An IPv4 address the socket reports mapped into IPv6 is that IPv4 address.
    expect((await from('::ffff:192.168.2.19', { boost_port: 80 })).status).toBe(200)
    expect(stored()).toEqual(['192.168.2.19', 80])
    expect(await told()).toEqual({ at: '192.168.2.19:80', problem: null })
    expect(u.posted('externalSources')).toBe(2)
    // The same again changes nothing; a new address or port is taken from the newest batch.
    await from('192.168.2.19', { boost_port: 80 })
    expect(u.posted('externalSources')).toBe(2)
    await from('192.168.2.40', { boost_port: 8080, model: 'box' })
    expect(stored()).toEqual(['192.168.2.40', 8080])
    await from('fd00::19', { boost_port: 8080 })
    expect(await told()).toEqual({ at: '[fd00::19]:8080', problem: null })
    // An address off the LAN is kept as what the device said, and never told.
    await from('203.0.113.7', { boost_port: 80 })
    expect(stored()).toEqual(['203.0.113.7', 80])
    expect(await told()).toBeNull()
    // No address to be had: the port alone tells nobody.
    await from(undefined, { boost_port: 80 })
    expect(stored()).toEqual([null, 80])
    expect(await told()).toBeNull()
    await from('192.168.2.19', { boost_port: 80 })
    // A batch that says nothing of it, with or without `source`, stops it.
    await from('192.168.2.19', { model: 'box' })
    expect(stored()).toEqual([null, null])
    await from('192.168.2.19', { boost_port: 80 })
    await from('192.168.2.19')
    expect(stored()).toEqual([null, null])
    // A forwarded-for header is the sender's word, not where the batch came from.
    await u.post(token, { readings: [], source: { boost_port: 80 } })
    expect(stored()).toEqual([null, 80])
  })

  it('tells a device that posted over the real server at the address its socket had, when the pump runs', async () => {
    const u = unit()
    const { id, token } = await u.source()
    const got: Array<{ url: string | undefined, type: string | undefined, body: unknown }> = []
    const device = createServer((req, res) => {
      let text = ''
      req.on('data', (d: Buffer) => (text += d.toString()))
      req.on('end', () => {
        got.push({ url: req.url, type: req.headers['content-type'], body: JSON.parse(text) })
        res.end('{}')
      })
    }).listen(0, '127.0.0.1')
    const server = serve({ fetch: u.app.fetch, port: 0, hostname: '127.0.0.1' })
    try {
      await new Promise(r => server.once('listening', r))
      const boost_port = (device.address() as AddressInfo).port
      const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/readings`, { method: 'POST', headers: { 'content-type': 'application/json', 'authorization': `Bearer ${token}` }, body: JSON.stringify({ readings: [], source: { boost_port } }) })
      expect(r.status).toBe(200)
      expect(u.store.externalSources.get(id)).toMatchObject({ boostAddress: '127.0.0.1', boostPort: boost_port })
      u.core.ctx.boost.start()
      await u.sim.setActuator('pump', { on: true, durationS: 120 })
      await vi.waitFor(() => expect(got).toEqual([{ url: '/api/boost', type: 'application/json', body: { reason: 'pump', for_s: 720 } }]))
    }
    finally {
      u.core.ctx.boost.stop()
      server.close()
      device.close()
    }
  })

  it('answers 413 over 1,000 readings or 1 MB, by the header or by what actually arrives', async () => {
    const u = unit()
    const { token } = await u.source()
    expect(MAX_READINGS).toBe(1000)
    expect(MAX_BODY_BYTES).toBe(1_000_000)
    const many = (n: number) => Array.from({ length: n }, (_, i) => ph(-i * 1000, 6))
    expect(await u.send(token, many(1000))).toMatchObject({ current: 1, history: 999, refused: [] })
    const over = await u.post(token, { readings: many(1001) })
    expect(over.status).toBe(413)
    expect(await over.json()).toEqual({ error: 'batch over 1000 readings; post fewer per request' })

    const claimed = await u.post(token, '{}', { 'content-length': '1000001' })
    expect(claimed.status).toBe(413)
    expect(await claimed.json()).toEqual({ error: 'batch over 1 MB; post fewer readings per request' })
    expect((await u.post(token, { readings: [] }, { 'content-length': '1000000' })).status).toBe(200)
    // No length given, or a wrong one: the body is still cut off at the limit.
    const pad = (bytes: number) => `{"readings":[],"note":"${'x'.repeat(bytes - 25)}"}`
    expect(pad(MAX_BODY_BYTES)).toHaveLength(MAX_BODY_BYTES)
    expect((await u.post(token, pad(MAX_BODY_BYTES))).status).toBe(200)
    expect((await u.post(token, pad(MAX_BODY_BYTES + 1))).status).toBe(413)
    expect((await u.post(token, pad(MAX_BODY_BYTES + 1), { 'content-length': '10' })).status).toBe(413)
    // An unknown token learns nothing about the limits.
    expect((await u.post('spsrc_nope', '{}', { 'content-length': '1000001' })).status).toBe(401)
  })

  it('refuses a bad reading by its index and reason, and takes the rest', async () => {
    const u = unit()
    const { token } = await u.source()
    const out = await u.send(token, [
      ph(0),
      { sensor: 'orp', value: 300, unit: 'mV', ts: at(0) },
      { sensor: 'ph', value: 6.1, unit: 'ph', ts: at(0) },
      { sensor: 'ec', value: 1400, unit: 'ppm', ts: at(0) },
      { sensor: 'water_temp', value: 294, unit: 'K', ts: at(0) },
      { sensor: 'ph', value: '6.1', unit: 'pH', ts: at(0) },
      { sensor: 'ph', value: null, unit: 'pH', ts: at(0) },
      { sensor: 'ph', value: 6.1, unit: 'pH' },
      { sensor: 'ph', value: 6.1, unit: 'pH', ts: '2026-12-17T10:00:00' },
      { sensor: 'ph', value: 6.1, unit: 'pH', ts: T0 },
      { sensor: 'ph', value: 14.01, unit: 'pH', ts: at(0) },
      { sensor: 'ph', value: -0.01, unit: 'pH', ts: at(0) },
      { sensor: 'ec', value: -1, unit: 'µS/cm', ts: at(0) },
      'ph 6.1',
      null,
      [ph(0)],
      { value: 6.1, unit: 'pH', ts: at(0) },
      { sensor: 'ph', value: 6.1, ts: at(0) },
      { sensor: 'air_temp', value: 22, unit: '°C', ts: at(0) },
      ec(0),
    ])
    expect(out.current).toBe(2)
    expect(out.history).toBe(0)
    expect(out.refused).toEqual([
      { index: 1, reason: 'sensor "orp" isn\'t taken: send ph, ec, water_temp' },
      { index: 2, reason: 'unit "ph" isn\'t one for ph: send pH' },
      { index: 3, reason: 'unit "ppm" isn\'t one for ec: send mS/cm or µS/cm' },
      { index: 4, reason: 'unit "K" isn\'t one for water_temp: send °C or °F' },
      { index: 5, reason: 'value must be a number' },
      { index: 6, reason: 'value must be a number' },
      { index: 7, reason: 'ts must be an ISO 8601 time with an offset, like 2026-12-17T10:00:00Z' },
      { index: 8, reason: 'ts must be an ISO 8601 time with an offset, like 2026-12-17T10:00:00Z' },
      { index: 9, reason: 'ts must be an ISO 8601 time with an offset, like 2026-12-17T10:00:00Z' },
      { index: 10, reason: 'a pH is between 0 and 14' },
      { index: 11, reason: 'a pH is between 0 and 14' },
      { index: 12, reason: 'an EC can\'t be negative' },
      { index: 13, reason: 'not a reading: send { sensor, value, unit, ts }' },
      { index: 14, reason: 'not a reading: send { sensor, value, unit, ts }' },
      { index: 15, reason: 'not a reading: send { sensor, value, unit, ts }' },
      { index: 16, reason: 'sensor undefined isn\'t taken: send ph, ec, water_temp' },
      { index: 17, reason: 'unit undefined isn\'t one for ph: send pH' },
      { index: 18, reason: 'sensor "air_temp" isn\'t taken: send ph, ec, water_temp' },
    ])
    expect(u.history('ph')).toEqual([[at(0), 6.12]])
    expect(u.history('ec')).toEqual([[at(0), 1.42]])
    // The ends of the pH scale and a dry EC probe are readings.
    expect(await u.send(token, [ph(1, 0), ph(2, 14), ec(1, 0)])).toMatchObject({ refused: [] })
    // A value JSON can only write as an overflow is not a number.
    const r = await u.post(token, `{"readings":[{"sensor":"ec","value":1e999,"unit":"mS/cm","ts":"${at(3)}"}]}`)
    expect(await r.json()).toEqual({ current: 0, history: 0, refused: [{ index: 0, reason: 'value must be a number' }] })
  })

  it('stores canonical units: µS/cm becomes mS/cm and °F becomes °C', async () => {
    const u = unit()
    const { token } = await u.source()
    expect(await u.send(token, [
      { sensor: 'ec', value: 1420, unit: 'µS/cm', ts: at(-2000) },
      { sensor: 'ec', value: 1421.4, unit: 'μS/cm', ts: at(-1000) },
      { sensor: 'ec', value: 1.5, unit: 'mS/cm', ts: at(0) },
      { sensor: 'water_temp', value: 70.7, unit: '°F', ts: at(-1000) },
      { sensor: 'water_temp', value: 32, unit: '°F', ts: at(0) },
    ])).toEqual({ current: 2, history: 3, refused: [] })
    expect(u.history('ec')).toEqual([[at(-2000), 1.42], [at(-1000), 1.421], [at(0), 1.5]])
    expect(u.history('water_temp')).toEqual([[at(-1000), 21.5], [at(0), 0]])
    expect((await u.c.sensors.latest()).water_temp).toEqual({ ts: at(0), value: 0, unit: '°C', quality: 'good' })
    expect((await u.c.sensors.latest()).ec).toEqual({ ts: at(0), value: 1.5, unit: 'mS/cm', quality: 'good' })
    expect(canonical({ sensor: 'water_temp', value: 98.6, unit: '°F', ts: at(0) })).toEqual({ sensor: 'water_temp', reading: { ts: at(0), value: 37, unit: '°C', quality: 'good' } })
    expect(canonical({ sensor: 'water_temp', value: -40, unit: '°F', ts: at(0) })).toMatchObject({ reading: { value: -40 } })
    expect(canonical({ sensor: 'ec', value: 1, unit: 'µS/cm', ts: at(0) })).toMatchObject({ reading: { value: 0.001, unit: 'mS/cm' } })
  })

  it('rounds a converted temperature to the two decimals the unit\'s own readings have', async () => {
    const u = unit()
    const { token } = await u.source()
    expect(await u.send(token, [
      { sensor: 'water_temp', value: 70.5, unit: '°F', ts: at(-2000) },
      { sensor: 'water_temp', value: 31.995, unit: '°F', ts: at(-1000) },
      { sensor: 'water_temp', value: 21.3891, unit: '°C', ts: at(0) },
    ])).toEqual({ current: 1, history: 2, refused: [] })
    // 21.389 and a negative zero before; what a device sends in °C is its own business.
    expect(u.history('water_temp')).toEqual([[at(-2000), 21.39], [at(-1000), 0], [at(0), 21.3891]])
    expect(Object.is(u.history('water_temp')[1]?.[1], 0)).toBe(true)
  })

  it('refuses a value that overflows when converted, and an EC below zero by however little', async () => {
    const u = unit()
    const { token } = await u.source()
    expect(await u.send(token, [
      { sensor: 'water_temp', value: 1e308, unit: '°F', ts: at(0) },
      { sensor: 'ec', value: -0.1, unit: 'µS/cm', ts: at(0) },
      { sensor: 'ec', value: -0.0001, unit: 'mS/cm', ts: at(0) },
      { sensor: 'ec', value: 0, unit: 'µS/cm', ts: at(0) },
    ])).toEqual({ current: 1, history: 0, refused: [
      { index: 0, reason: 'value is too large in °F' },
      { index: 1, reason: 'an EC can\'t be negative' },
      { index: 2, reason: 'an EC can\'t be negative' },
    ] })
    expect(u.history('water_temp')).toEqual([])
    expect(u.history('ec')).toEqual([[at(0), 0]])
  })

  it('refuses a sensor or unit nested deeper than the stack, or longer than a line, without failing the batch', async () => {
    const u = unit()
    const { token } = await u.source()
    const deep = `${'['.repeat(10_000)}${']'.repeat(10_000)}`
    const r = await u.post(token, `{"readings":[{"sensor":${deep},"value":6.1,"unit":"pH","ts":"${at(0)}"},{"sensor":"ph","value":6.1,"unit":${deep},"ts":"${at(0)}"},{"sensor":{"a":1},"value":6.1,"unit":"pH","ts":"${at(0)}"},{"sensor":"${'x'.repeat(500)}","value":6.1,"unit":"pH","ts":"${at(0)}"},{"sensor":7,"value":6.1,"unit":"pH","ts":"${at(0)}"},${JSON.stringify(ph(0))}]}`)
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ current: 1, history: 0, refused: [
      { index: 0, reason: 'sensor an array isn\'t taken: send ph, ec, water_temp' },
      { index: 1, reason: 'unit an array isn\'t one for ph: send pH' },
      { index: 2, reason: 'sensor an object isn\'t taken: send ph, ec, water_temp' },
      { index: 3, reason: `sensor "${'x'.repeat(40)}…" isn't taken: send ph, ec, water_temp` },
      { index: 4, reason: 'sensor 7 isn\'t taken: send ph, ec, water_temp' },
    ] })
  })

  it('takes a time up to 5 minutes ahead and 90 days back, to the millisecond', async () => {
    const u = unit()
    const { token } = await u.source()
    expect(FUTURE_SLACK_MS).toBe(5 * MIN)
    expect(HISTORY_MS).toBe(90 * 86_400_000)
    const out = await u.send(token, [ph(FUTURE_SLACK_MS + 1), ph(FUTURE_SLACK_MS), ph(-HISTORY_MS), ph(-HISTORY_MS - 1)])
    expect(out).toEqual({ current: 1, history: 1, refused: [
      { index: 0, reason: 'ts is more than 5 minutes ahead of the unit\'s clock' },
      { index: 3, reason: 'older than the 90 days of history the unit takes' },
    ] })
    expect(u.history('ph').map(([ts]) => ts)).toEqual([at(-HISTORY_MS), at(FUTURE_SLACK_MS)])
    expect((await u.c.sensors.latest()).ph?.ts).toBe(at(FUTURE_SLACK_MS))
    // A refused reading claims nothing for its source.
    const { token: other } = await u.source('Other')
    expect(await u.send(other, [ec(FUTURE_SLACK_MS + 1)])).toMatchObject({ current: 0, history: 0 })
    expect(await u.send(token, [ec(0)])).toEqual({ current: 1, history: 0, refused: [] })
  })

  it('takes a reading as current only while it is younger than three intervals, at most 15 minutes', async () => {
    const u = unit()
    const { token } = await u.source()
    // No interval given: 60 s, so 3 minutes.
    expect(await u.send(token, [ph(-3 * MIN)])).toEqual({ current: 0, history: 1, refused: [] })
    expect((await u.c.sensors.latest()).ph).toBeUndefined()
    expect(await u.send(token, [ph(-3 * MIN + 1)])).toEqual({ current: 1, history: 0, refused: [] })
    vi.advanceTimersByTime(1)
    expect((await u.c.sensors.latest()).ph).toBeUndefined()
    // The device's interval moves the limit, and is remembered for a post that doesn't say it.
    vi.setSystemTime(T0)
    expect(await u.send(token, [ph(-30_000 + 1, 6.3)], { source: { interval_s: 10 } })).toMatchObject({ current: 1 })
    expect(await u.send(token, [ec(-30_000)])).toMatchObject({ current: 0, history: 1 })
    expect((await u.c.externalSources.list())[0]).toMatchObject({ intervalS: 10, freshS: 30 })
    // An interval of nothing, or less, is not one: the last good one stands.
    await u.send(token, [], { source: { interval_s: 0 } })
    await u.send(token, [], { source: { interval_s: -60 } })
    expect((await u.c.externalSources.list())[0]?.intervalS).toBe(10)
    // However slow the device, 15 minutes is the most.
    expect(await u.send(token, [ec(-15 * MIN + 1), { sensor: 'water_temp', value: 20, unit: '°C', ts: at(-15 * MIN) }], { source: { interval_s: 3600 } })).toEqual({ current: 1, history: 1, refused: [] })
    vi.advanceTimersByTime(1)
    expect((await u.c.sensors.latest()).ec).toBeUndefined()
    expect(u.history('ec')).toHaveLength(2)
  })

  it('stores a backlog as history under its own times, and shows only the newest reading as live', async () => {
    const u = unit()
    const { token } = await u.source()
    const flush = vi.spyOn(u.store.telemetry, 'flush')
    // Out of order, as a device catching up after an outage might send them.
    const out = await u.send(token, [ph(-2 * 3_600_000, 5.8), ph(0, 6.2), ph(-3_600_000, 6.0), ec(-3_600_000, 1.1), ph(-MIN, 6.1)])
    expect(out).toEqual({ current: 1, history: 4, refused: [] })
    expect(u.history('ph')).toEqual([[at(-2 * 3_600_000), 5.8], [at(-3_600_000), 6.0], [at(-MIN), 6.1], [at(0), 6.2]])
    expect(u.history('ec')).toEqual([[at(-3_600_000), 1.1]])
    // Home Assistant, HomeKit and Autopilot hang off these events: the old values never reach them.
    expect(u.live()).toEqual([['ph', 6.2]])
    expect((await u.c.sensors.latest()).ph?.value).toBe(6.2)
    expect((await u.c.sensors.latest()).ec).toBeUndefined()
    expect(u.core.ctx.hal.snapshot().system?.caps.sensors).not.toContain('ec')
    // A backlog goes to the card at once; a live reading waits for the recorder's flush.
    expect(flush).toHaveBeenCalledTimes(1)
    vi.setSystemTime(T0 + MIN)
    await u.send(token, [ph(MIN, 6.3), ph(MIN - 30_000, 6.25)])
    expect(flush).toHaveBeenCalledTimes(1)
    // A reading that arrives late, behind the current one, is history too.
    expect(await u.send(token, [ph(30_000, 6.22)])).toEqual({ current: 0, history: 1, refused: [] })
    expect((await u.c.sensors.latest()).ph?.value).toBe(6.3)
    expect(u.live()).toEqual([['ph', 6.2], ['ph', 6.3]])
  })

  it('stores a batch sent twice once, with or without the recorder', async () => {
    const u = unit()
    const { token } = await u.source()
    const batch = [ph(-3_600_000, 6.0), ph(0, 6.2), ph(0, 6.2), ec(0)]
    expect(await u.send(token, batch)).toEqual({ current: 2, history: 2, refused: [] })
    expect(await u.send(token, batch)).toEqual({ current: 2, history: 2, refused: [] })
    expect(u.history('ph')).toEqual([[at(-3_600_000), 6.0], [at(0), 6.2]])
    expect(u.history('ec')).toEqual([[at(0), 1.42]])
    expect(u.live()).toEqual([['ph', 6.2], ['ec', 1.42]])

    // The recorder writes a live reading when its own minute is up, and skips it otherwise; either way there is one row.
    u.core.recorder.start()
    try {
      for (const ms of [MIN, 2 * MIN - 50, 3 * MIN]) {
        vi.setSystemTime(T0 + ms)
        await u.send(token, [ph(ms, 6.3)])
        await u.send(token, [ph(ms, 6.3)])
      }
      expect(u.history('ph').map(([ts]) => ts)).toEqual([at(-3_600_000), at(0), at(MIN), at(2 * MIN - 50), at(3 * MIN)])
    }
    finally {
      u.core.recorder.stop()
    }
  })

  it('gives each quantity to the first source that posts it, until that source is revoked', async () => {
    const u = unit()
    const box = await u.source('pH box')
    const esp = await u.source('ESPHome')
    expect(await u.send(box.token, [ph(0, 6.1)])).toMatchObject({ current: 1 })
    expect(await u.send(esp.token, [ph(0, 7.7), ec(0), ph(-3_600_000, 7.7)])).toEqual({ current: 1, history: 0, refused: [
      { index: 0, reason: 'ph comes from "pH box": one source per quantity' },
      { index: 2, reason: 'ph comes from "pH box": one source per quantity' },
    ] })
    expect(await u.send(box.token, [ec(0, 9)])).toEqual({ current: 0, history: 0, refused: [{ index: 0, reason: 'ec comes from "ESPHome": one source per quantity' }] })
    expect((await u.c.sensors.latest()).ph?.value).toBe(6.1)
    expect(u.history('ph')).toEqual([[at(0), 6.1]])
    expect((await u.c.externalSources.list()).map(s => s.sensors)).toEqual([['ph'], ['ec']])

    // Revoked: its token is dead, its pH leaves at once, and pH is free for the next source to post it.
    await u.c.externalSources.revoke({ id: box.id })
    expect((await u.post(box.token, { readings: [ph(0)] })).status).toBe(401)
    expect((await u.c.sensors.latest()).ph).toBeUndefined()
    expect((await u.c.sensors.latest()).ec?.value).toBe(1.42)
    expect(await u.send(esp.token, [ph(1000, 7.7)])).toEqual({ current: 1, history: 0, refused: [] })
    expect((await u.c.externalSources.list()).map(s => [s.name, s.sensors, s.revokedAt !== null])).toEqual([['pH box', ['ph'], true], ['ESPHome', ['ec', 'ph'], false]])
    // A new source for the old device starts with nothing: ESPHome has pH now.
    const again = await u.source('pH box')
    expect(await u.send(again.token, [ph(2000)])).toMatchObject({ current: 0, refused: [{ index: 0, reason: 'ph comes from "ESPHome": one source per quantity' }] })
  })

  it('refuses a quantity the unit reads itself, and claims nothing for it', async () => {
    const u = unit()
    const { id, token } = await u.source()
    await u.sim.addSensor('ezo_ph', 0x63)
    expect(await u.send(token, [ph(0, 9.9), ph(-3_600_000, 9.9), ec(0)])).toEqual({ current: 1, history: 0, refused: [
      { index: 0, reason: 'the unit has its own ph probe, which wins' },
      { index: 1, reason: 'the unit has its own ph probe, which wins' },
    ] })
    expect((await u.c.sensors.latest()).ph?.value).toBe(6.1)
    expect(u.history('ph')).toEqual([])
    expect(u.store.externalSources.get(id)?.sensors).toEqual(['ec'])
  })

  it('refuses to calibrate a posted sensor: that is done on the device', async () => {
    const u = unit()
    const { token } = await u.source()
    await u.send(token, [ph(0)])
    await expect(u.c.sensors.calibrate({ id: 'ph', point: 'mid', value: 7 })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: 'calibrate it on the device' })
    const r = await u.app.request('/api/sensors/ph/calibrate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ point: 'mid', value: 7 }) })
    expect(r.status).toBe(412)
    expect(await r.json()).toMatchObject({ message: 'calibrate it on the device' })
  })

  it('feeds Autopilot and the care advice only while the reading is current', async () => {
    const u = unit()
    const { token } = await u.source()
    await u.send(token, [ph(0), ec(0)])
    const signals = () => liveSignals(u.core.ctx.hal.snapshot(), u.store, new Date(), [])
    expect(signals()).toMatchObject({ 'sensor.ph': 6.12, 'sensor.ec': 1.42 })
    expect(trusted(u.core.ctx.hal.snapshot(), 'ec', new Date())).toMatchObject({ reading: { value: 1.42 }, why: null })
    vi.advanceTimersByTime(3 * MIN)
    // Gone, not held at its last value: a rule reads it as unknown and does nothing.
    expect(signals()).not.toHaveProperty('sensor.ph')
    expect(signals()).not.toHaveProperty('sensor.ec')
    expect(trusted(u.core.ctx.hal.snapshot(), 'ec', new Date())).toEqual({ reading: null, why: 'no EC probe' })
    // One notice per sensor that left.
    expect(u.posted('sensors')).toBe(2)
    expect(u.history('ph')).toEqual([[at(0), 6.12]])
  })

  it('asks for a backlog again when the card refused it, and stores it once when the card is back', async () => {
    const root = mkdtempSync(join(tmpdir(), 'readings-'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const url = join(root, 'core.db')
      const u = unit({ store: new SqliteStore({ url }) })
      const card = new Database(url)
      const rows = () => (card.prepare('SELECT ts, value FROM telemetry WHERE sensor = \'ph\' ORDER BY ts').all() as Array<{ ts: string, value: number }>).map(r => [r.ts, r.value])
      const { token } = await u.source()
      card.exec(`CREATE TRIGGER card_failed BEFORE INSERT ON telemetry BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`)
      const backlog = { readings: [ph(-2 * 3_600_000, 5.8), ph(-3_600_000, 6.0), ph(0, 6.2)] }
      // The device moves past whatever a 2xx answers for, so history that isn't on the card is not acknowledged.
      const r = await u.post(token, backlog)
      expect(r.status).toBe(503)
      expect(await r.json()).toEqual({ error: 'the unit couldn\'t store these readings; send them again' })
      expect(rows()).toEqual([])
      // The newest reading is the sensor's all the same, and the device's retry changes nothing.
      expect((await u.c.sensors.latest()).ph?.value).toBe(6.2)
      expect((await u.post(token, backlog)).status).toBe(503)
      expect(u.live()).toEqual([['ph', 6.2]])
      // A live reading is held like the unit's own, for the recorder's next flush (ADR 0021).
      vi.setSystemTime(T0 + MIN)
      expect(await u.send(token, [ph(MIN, 6.3)])).toEqual({ current: 1, history: 0, refused: [] })

      card.exec('DROP TRIGGER card_failed')
      expect(await u.send(token, backlog.readings)).toEqual({ current: 0, history: 3, refused: [] })
      expect(rows()).toEqual([[at(-2 * 3_600_000), 5.8], [at(-3_600_000), 6.0], [at(0), 6.2], [at(MIN), 6.3]])
      card.close()
      await u.core.stop()
    }
    finally {
      warn.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps sources and what they own across a restart; their readings come back with the next post', async () => {
    const root = mkdtempSync(join(tmpdir(), 'readings-'))
    try {
      const url = join(root, 'core.db')
      const first = unit({ store: new SqliteStore({ url }) })
      const box = await first.source('pH box')
      const esp = await first.source('ESPHome')
      await first.send(box.token, [ph(0, 6.1)], { source: { model: 'seedypod-sensors 0.1.0', interval_s: 120 } })
      await first.core.stop()

      vi.setSystemTime(T0 + MIN)
      const u = unit({ store: new SqliteStore({ url }) })
      // Still fresh by its time, but nothing current is kept across a restart.
      expect((await u.c.sensors.latest()).ph).toBeUndefined()
      expect(u.history('ph')).toEqual([[at(0), 6.1]])
      expect(await u.c.externalSources.list()).toMatchObject([{ name: 'pH box', sensors: ['ph'], model: 'seedypod-sensors 0.1.0', intervalS: 120, freshS: 360, lastPostAt: at(0) }, { name: 'ESPHome', sensors: [] }])
      expect(await u.send(esp.token, [ph(MIN, 7.7)])).toMatchObject({ current: 0, refused: [{ index: 0, reason: 'ph comes from "pH box": one source per quantity' }] })
      // The same token, the stored interval, and the same reading again: current, and stored once.
      expect(await u.send(box.token, [ph(0, 6.1), ph(MIN, 6.2)])).toEqual({ current: 1, history: 1, refused: [] })
      expect((await u.c.sensors.latest()).ph?.value).toBe(6.2)
      expect(u.history('ph')).toEqual([[at(0), 6.1], [at(MIN), 6.2]])
      vi.advanceTimersByTime(6 * MIN - 1)
      expect((await u.c.sensors.latest()).ph?.value).toBe(6.2)
      vi.advanceTimersByTime(1)
      expect((await u.c.sensors.latest()).ph).toBeUndefined()
      await u.core.stop()
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('stores history only on a core whose hardware client takes no external readings', async () => {
    const u = unit({ bare: true })
    const { token } = await u.source()
    expect(await u.send(token, [ph(0), ph(-MIN, 6)])).toEqual({ current: 0, history: 2, refused: [] })
    expect((await u.c.sensors.latest()).ph).toBeUndefined()
    expect(u.history('ph')).toHaveLength(2)
  })
})

describe('the OpenAPI document', () => {
  it('lists the sources and the endpoint their devices post to', () => {
    const doc = openApiDocument('http://localhost:3000/api')
    expect(Object.keys(doc.paths ?? {})).toEqual(expect.arrayContaining(['/external-sources', '/external-sources/{id}', '/readings']))
    expect(Object.keys(doc.paths?.['/external-sources'] ?? {}).sort()).toEqual(['get', 'post'])
    expect(Object.keys(doc.paths?.['/external-sources/{id}'] ?? {}).sort()).toEqual(['delete', 'patch'])
    // Still there after the hand-written path was added.
    expect(doc.paths?.['/sensors']).toBeDefined()
    expect(doc.components?.securitySchemes).toMatchObject({ Authorization: { type: 'http' }, SourceToken: { type: 'http', scheme: 'bearer' } })
    expect(doc.components?.schemas).toBeDefined()
    const post = doc.paths?.['/readings']?.post
    expect(post).toMatchObject({ operationId: 'readings-post', tags: ['sensors'], security: [{ SourceToken: [] }], requestBody: { required: true } })
    expect(Object.keys(post?.responses ?? {})).toEqual(['200', '400', '401', '413', '503'])
    const body = (post?.requestBody as { content: Record<string, { schema: Record<string, unknown> }> }).content['application/json']?.schema
    expect(body).not.toHaveProperty('$schema')
    expect(body).toMatchObject({ type: 'object', required: ['readings'], properties: { readings: { type: 'array', maxItems: 1000, items: { required: ['sensor', 'value', 'unit', 'ts'], properties: { sensor: { enum: ['ph', 'ec', 'water_temp'] } } } }, source: { properties: { interval_s: { type: 'number' }, model: { type: 'string' }, boost_port: { type: 'integer', minimum: 1, maximum: 65535 } } }, calibrated: { properties: { ph: { type: 'string' } } } } })
    expect(post?.responses?.['200']).toMatchObject({ content: { 'application/json': { schema: { required: ['current', 'history', 'refused'], properties: { refused: { items: { required: ['index', 'reason'] } } } } } } })
    expect(post?.responses?.['401']).toMatchObject({ content: { 'application/json': { schema: { required: ['error'] } } } })
  })
})

describe('textUpTo', () => {
  const chunks = (...parts: Uint8Array[]) => new Request('http://x', { method: 'POST', body: new ReadableStream({ start: c => (parts.forEach(p => c.enqueue(p)), c.close()) }), duplex: 'half' } as RequestInit)
  const bytes = (s: string) => new TextEncoder().encode(s)

  it('reads a body of any number of pieces, with characters split across them', async () => {
    expect(await textUpTo(new Request('http://x', { method: 'POST' }), 10)).toBe('')
    const deg = bytes('21 °C')
    expect(await textUpTo(chunks(deg.slice(0, 4), deg.slice(4)), 100)).toBe('21 °C')
    expect(await textUpTo(chunks(bytes('ab'), bytes('cd')), 4)).toBe('abcd')
  })

  it('stops at the limit and reads no further', async () => {
    let pulled = 0
    const endless = new Request('http://x', { method: 'POST', body: new ReadableStream({ pull: c => void (pulled++, c.enqueue(bytes('xxxx'))) }, { highWaterMark: 0 }), duplex: 'half' } as RequestInit)
    expect(await textUpTo(endless, 10)).toBeNull()
    expect(pulled).toBe(3)
    expect(await textUpTo(chunks(bytes('ab'), bytes('cde')), 4)).toBeNull()
  })
})
