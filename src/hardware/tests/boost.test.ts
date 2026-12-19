import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEventBus } from '../../lib/eventBus'
import { MemoryStore } from '../../store/memory'
import { boostUrl, forOn, PumpBoost, remoteHost } from '../boost'
import type { ActuatorState, PumpRun } from '../contract'

const T0 = Date.parse('2026-12-18T10:00:00.000Z')
const iso = (ms: number) => new Date(T0 + ms).toISOString()

function setup(respond: (n: number, url: string) => Response | Promise<Response> = () => new Response('{}')) {
  const store = new MemoryStore()
  const events = createEventBus()
  let now = T0
  const sent: Array<{ url: string, body: unknown, init: RequestInit }> = []
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(init.body as string), init })
    return respond(sent.length, url)
  })
  const logs: string[] = []
  const changed: string[] = []
  events.subscribe(e => e.kind === 'mutation' && changed.push(e.path))
  const boost = new PumpBoost({ store, events, now: () => new Date(now), fetch: fetch as unknown as typeof globalThis.fetch, log: m => logs.push(m), retryMs: 5 })
  boost.start()
  const source = (name: string, boostAddress: string | null = '192.168.2.19', boostPort: number | null = 80) => {
    const s = store.externalSources.add({ name, tokenHash: name }, iso(0))
    store.externalSources.update(s.id, { boostAddress, boostPort })
    return s.id
  }
  const pump = (on: boolean, remainingS: number | null = null, since = now) => events.emit({ kind: 'hal', event: { type: 'actuator', id: 'pump', state: state(on, remainingS, since) } })
  const ran = (o: Partial<PumpRun> = {}) => events.emit({ kind: 'hal', event: { type: 'pumpRun', run: { startedAt: new Date(now - 300_000).toISOString(), endedAt: new Date(now).toISOString(), everyMs: 1000, samples: [], wetA: null, endedBy: 'deadline', fault: null, levelPct: null, levelCm: null, ...o } } })
  return { store, events, boost, sent, fetch, logs, changed, source, pump, ran, at: (ms: number) => (now = T0 + ms) }
}

const state = (on: boolean, remainingS: number | null, since: number): ActuatorState => ({ on, level: on ? 100 : 0, since: new Date(since).toISOString(), fault: null, remainingS })
const settled = () => new Promise(r => setTimeout(r, 40))

afterEach(() => vi.useRealTimers())

describe('remoteHost', () => {
  it('reads an IPv4 address mapped into IPv6 as that address, and leaves the rest', () => {
    expect(remoteHost('::ffff:192.168.2.19')).toBe('192.168.2.19')
    expect(remoteHost('::FFFF:10.0.0.9')).toBe('10.0.0.9')
    expect(remoteHost('192.168.2.19')).toBe('192.168.2.19')
    expect(remoteHost('fd00::19')).toBe('fd00::19')
    expect(remoteHost('')).toBeNull()
    expect(remoteHost(null)).toBeNull()
    expect(remoteHost(undefined)).toBeNull()
  })
})

describe('boostUrl', () => {
  const s = { revokedAt: null, boostPort: 80, boostAddress: '192.168.2.19' }
  it('is the device\'s own address and port, on the LAN only', () => {
    expect(boostUrl(s)).toBe('http://192.168.2.19:80/api/boost')
    expect(boostUrl({ ...s, boostAddress: '10.1.2.3', boostPort: 8080 })).toBe('http://10.1.2.3:8080/api/boost')
    expect(boostUrl({ ...s, boostAddress: 'fd00::19' })).toBe('http://[fd00::19]:80/api/boost')
    expect(boostUrl({ ...s, boostAddress: '127.0.0.1' })).toBe('http://127.0.0.1:80/api/boost')
    expect(boostUrl({ ...s, boostAddress: '203.0.113.7' })).toBeNull()
    expect(boostUrl({ ...s, boostAddress: '2001:db8::1' })).toBeNull()
    // Nothing that isn't an address becomes part of a URL.
    expect(boostUrl({ ...s, boostAddress: 'fe80::1%eth0' })).toBeNull()
    expect(boostUrl({ ...s, boostAddress: '192.168.2.19/x?' })).toBeNull()
  })
  it('is null for a source that hasn\'t asked, has no address, or is revoked', () => {
    expect(boostUrl({ ...s, boostPort: null })).toBeNull()
    expect(boostUrl({ ...s, boostAddress: null })).toBeNull()
    expect(boostUrl({ ...s, revokedAt: iso(0) })).toBeNull()
  })
})

describe('forOn', () => {
  it('is the run and ten minutes to mix, an hour at most, and 15 minutes for a run of unknown length', () => {
    expect(forOn(300)).toBe(900)
    expect(forOn(0)).toBe(600)
    expect(forOn(59.2)).toBe(660)
    expect(forOn(3000)).toBe(3600)
    expect(forOn(3001)).toBe(3600)
    expect(forOn(null)).toBe(900)
  })
})

describe('PumpBoost', () => {
  it('tells a source when the pump turns on, and again when the run ends', async () => {
    const { sent, source, pump, ran, at } = setup()
    source('box')
    pump(true, 300)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]?.url).toBe('http://192.168.2.19:80/api/boost')
    expect(sent[0]?.body).toEqual({ reason: 'pump', for_s: 900 })
    expect(sent[0]?.init).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'manual' })
    // The run reports itself as it counts down: the end it implies hasn't moved.
    at(10_000)
    pump(true, 290)
    at(120_000)
    pump(true, 180)
    await settled()
    expect(sent).toHaveLength(1)
    at(300_000)
    pump(false)
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[1]?.body).toEqual({ reason: 'pump', for_s: 600 })
    // The run's record follows its off state, and says nothing new.
    ran()
    pump(false)
    await settled()
    expect(sent).toHaveLength(2)
  })

  it('tells of the end from the run\'s record alone, once per run', async () => {
    const { sent, source, pump, ran } = setup()
    source('box')
    // Off with no run told: the state as core found it.
    pump(false)
    await settled()
    expect(sent).toHaveLength(0)
    ran()
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]?.body).toEqual({ reason: 'pump', for_s: 600 })
    ran()
    await settled()
    expect(sent).toHaveLength(1)
  })

  it('tells of an end whose off state never came, and of the next run', async () => {
    const { sent, source, pump, ran, at } = setup()
    source('box')
    pump(true, 60)
    at(60_000)
    ran({ endedBy: 'fault' })
    await vi.waitFor(() => expect(sent.map(s => s.body)).toEqual([{ reason: 'pump', for_s: 660 }, { reason: 'pump', for_s: 600 }]))
    at(70_000)
    pump(true, 120)
    await vi.waitFor(() => expect(sent).toHaveLength(3))
    expect(sent[2]?.body).toEqual({ reason: 'pump', for_s: 720 })
  })

  it('tells again once a run\'s end has moved a minute, and every minute for a run of unknown length', async () => {
    const { sent, source, pump, at } = setup()
    source('box')
    pump(true, 60)
    at(30_000)
    pump(true, 89)
    await settled()
    expect(sent).toHaveLength(1)
    pump(true, 90)
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[1]?.body).toEqual({ reason: 'pump', for_s: 690 })
    pump(false)
    await vi.waitFor(() => expect(sent).toHaveLength(3))
    at(100_000)
    pump(true, null)
    await vi.waitFor(() => expect(sent).toHaveLength(4))
    expect(sent[3]?.body).toEqual({ reason: 'pump', for_s: 900 })
    at(159_000)
    pump(true, null, T0 + 100_000)
    await settled()
    expect(sent).toHaveLength(4)
    at(160_000)
    pump(true, null, T0 + 100_000)
    await vi.waitFor(() => expect(sent).toHaveLength(5))
    expect(sent[4]?.body).toEqual({ reason: 'pump', for_s: 900 })
  })

  it('ignores the broker\'s retained copies: a state on for over an hour, a run that ended over five minutes ago', async () => {
    const { sent, source, pump, ran, at } = setup()
    source('box')
    pump(true, 300, T0 - 3_600_001)
    ran({ endedAt: iso(-300_001) })
    await settled()
    expect(sent).toHaveLength(0)
    // Neither was taken for a run: the off state that follows ends nothing.
    pump(false)
    await settled()
    expect(sent).toHaveLength(0)
    at(1000)
    pump(true, 300, T0 - 3_599_000)
    ran({ startedAt: iso(-600_000), endedAt: iso(-299_000) })
    await vi.waitFor(() => expect(sent).toHaveLength(2))
  })

  it('tells only live sources that asked, at a LAN address', async () => {
    const { store, sent, source, pump } = setup()
    source('box')
    source('second', '10.0.0.7', 8080)
    source('never asked', '192.168.2.20', null)
    source('no address', null, 80)
    source('off the LAN', '203.0.113.7', 80)
    store.externalSources.update(source('revoked', '192.168.2.21', 80), { revokedAt: iso(0) })
    pump(true, 300)
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    await settled()
    expect(sent.map(s => s.url)).toEqual(['http://192.168.2.19:80/api/boost', 'http://10.0.0.7:8080/api/boost'])
  })

  it('tries a device that refuses once more, then says so once and carries on', async () => {
    const { boost, sent, logs, changed, source, pump, at } = setup(n => (n <= 4 ? new Response('no', { status: 503 }) : new Response('{}')))
    const id = source('box')
    pump(true, 300)
    await vi.waitFor(() => expect(boost.problem(id)).toBe('HTTP 503'))
    expect(sent).toHaveLength(2)
    expect(logs).toEqual(['boost: "box" wasn\'t told of the pump: HTTP 503'])
    expect(changed).toEqual(['externalSources'])
    at(300_000)
    pump(false)
    await vi.waitFor(() => expect(sent).toHaveLength(4))
    await settled()
    // The same failure again isn't news.
    expect(logs).toHaveLength(1)
    expect(changed).toHaveLength(1)
    at(400_000)
    pump(true, 60)
    await vi.waitFor(() => expect(boost.problem(id)).toBeNull())
    expect(sent).toHaveLength(5)
    expect(changed).toHaveLength(2)
    expect(logs).toHaveLength(1)
  })

  it('never follows a redirect, and counts one as a failure', async () => {
    const { boost, sent, source, pump } = setup(() => new Response(null, { status: 302, headers: { location: 'http://example.com/' } }))
    const id = source('box')
    pump(true, 300)
    await vi.waitFor(() => expect(boost.problem(id)).toBe('HTTP 302'))
    expect(sent.every(s => s.url === 'http://192.168.2.19:80/api/boost' && s.init.redirect === 'manual')).toBe(true)
  })

  it('survives a device that can\'t be reached or never answers, without holding up the pump\'s events', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    const { boost, sent, logs, source, pump, events } = setup((_, url) => Promise.reject(url.includes('2.19') ? refused : timeout))
    const a = source('box')
    const b = source('slow', '192.168.2.40', 80)
    const after: string[] = []
    events.subscribe(e => e.kind === 'hal' && after.push(e.event.type))
    pump(true, 300)
    // Every listener after it had the event before any request was answered.
    expect(after).toEqual(['actuator'])
    await vi.waitFor(() => expect(boost.problem(b)).toBe('no answer in 3 s'))
    expect(boost.problem(a)).toBe('couldn\'t connect (ECONNREFUSED)')
    expect(sent).toHaveLength(4)
    expect(logs.sort()).toEqual(['boost: "box" wasn\'t told of the pump: couldn\'t connect (ECONNREFUSED)', 'boost: "slow" wasn\'t told of the pump: no answer in 3 s'])
  })

  it('drops a second try once there is newer news, and everything once stopped', async () => {
    const { boost, sent, source, pump, at } = setup(() => new Response('no', { status: 500 }))
    const id = source('box')
    pump(true, 300)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    at(1000)
    pump(false)
    await vi.waitFor(() => expect(boost.problem(id)).toBe('HTTP 500'))
    // On once, then off and its one second try: the first message's second try never went.
    expect(sent.map(s => (s.body as { for_s: number }).for_s)).toEqual([900, 600, 600])
    at(100_000)
    pump(true, 300)
    await vi.waitFor(() => expect(sent).toHaveLength(4))
    boost.stop()
    await settled()
    expect(sent).toHaveLength(4)
    pump(false)
    await settled()
    expect(sent).toHaveLength(4)
    // Starting twice listens once.
    boost.start()
    boost.start()
    at(200_000)
    pump(true, 300)
    await settled()
    // The message and its second try, not two of each.
    expect(sent).toHaveLength(6)
  })
})
