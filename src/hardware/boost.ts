/**
 * Tells external sources when the pump runs (ADR 0035), so a device that
 * asked can read faster while a watering stirs the tank. A source asks with
 * `source.boost_port` in its readings batch, and is told at the address that
 * batch came from: `POST http://<address>:<port>/api/boost` with
 * `{ reason: 'pump', for_s }`. It is a hint: sent off the pump's path, tried
 * twice at most, and nothing waits for the answer.
 */
import type { EventBus } from '../lib/eventBus'
import { urlProblem } from '../notify/targets'
import type { ExternalSource, Store } from '../store/types'
import type { ActuatorState, PumpRun } from './contract'

/** How long a device keeps reading fast after a run, for the tank to mix (s). */
export const MIX_S = 600
/** What a run of unknown length is taken to be, mixing included (s). */
export const UNKNOWN_RUN_S = 900
/** The longest a device is asked to read fast for (s). */
export const MAX_FOR_S = 3600
const TIMEOUT_MS = 3000
const RETRY_MS = 1000
/** A run already told is told again once the end it implies has moved this far. */
const RETELL_MS = 60_000
/** A pump state that turned on longer ago than this is the broker's retained copy: no run lasts that long. */
const STALE_ON_MS = MAX_FOR_S * 1000
/** A pump run that ended longer ago than this is the broker's retained copy, not a new run. */
const STALE_RUN_MS = 5 * 60_000

/** The address a request came from as a URL takes it: an IPv4 address mapped into IPv6 is that IPv4 address. */
export function remoteHost(address: string | null | undefined): string | null {
  if (!address) return null
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)
  return mapped ? mapped[1] : address
}

/** Where a source is told, or null: it hasn't asked, it is revoked, or its address isn't on the LAN. */
export function boostUrl(s: Pick<ExternalSource, 'revokedAt' | 'boostPort' | 'boostAddress'>): string | null {
  // A socket's address is digits, dots and colons; anything else would be read as more of the URL.
  if (s.revokedAt || !s.boostPort || !s.boostAddress || !/^[0-9a-f:.]+$/i.test(s.boostAddress)) return null
  const url = `http://${s.boostAddress.includes(':') ? `[${s.boostAddress}]` : s.boostAddress}:${s.boostPort}/api/boost`
  return urlProblem(url) ? null : url
}

/** How long to read fast for when the pump turns on: the run, then the mix. */
export function forOn(remainingS: number | null): number {
  return remainingS === null ? UNKNOWN_RUN_S : Math.min(MAX_FOR_S, Math.ceil(remainingS) + MIX_S)
}

export interface PumpBoostOptions {
  store: Store
  events: EventBus
  now?: () => Date
  fetch?: typeof fetch
  log?: (m: string) => void
  /** Wait before the second try (ms). */
  retryMs?: number
}

export class PumpBoost {
  /** The run in progress, by the time its boost was last said to end; null while the pump is off. */
  private toldUntil: number | null = null
  private offToldAt: number | null = null
  private lastRunStart: string | null = null
  /** Bumped per source with each message, so a retry never lands after a newer one. */
  private seq = new Map<number, number>()
  /** Why the last message to a source failed, by source id; absent once one arrived. */
  private problems = new Map<number, string>()
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private unsub: (() => void) | null = null

  constructor(private o: PumpBoostOptions) {}

  private now(): number {
    return (this.o.now?.() ?? new Date()).getTime()
  }

  start(): void {
    this.unsub ??= this.o.events.subscribe((e) => {
      if (e.kind === 'hal' && e.event.type === 'actuator' && e.event.id === 'pump') this.pump(e.event.state)
      if (e.kind === 'hal' && e.event.type === 'pumpRun') this.pumpRun(e.event.run)
    })
  }

  stop(): void {
    this.unsub?.()
    this.unsub = null
    this.toldUntil = null
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
  }

  /** Why the last message to this source didn't arrive, or null. */
  problem(sourceId: number): string | null {
    return this.problems.get(sourceId) ?? null
  }

  private pump(state: ActuatorState): void {
    const now = this.now()
    if (!state.on) {
      // Off with no run told is the state as core found it, not a run ending.
      if (this.toldUntil !== null) this.ended(now)
      return
    }
    if (now - Date.parse(state.since) > STALE_ON_MS) return
    const forS = forOn(state.remainingS)
    const until = now + forS * 1000
    // The same run reports itself as it counts down: only a changed end is news.
    if (this.toldUntil !== null && Math.abs(until - this.toldUntil) < RETELL_MS) return
    this.toldUntil = until
    this.tell(forS)
  }

  private pumpRun(run: PumpRun): void {
    const now = this.now()
    if (run.startedAt === this.lastRunStart || now - Date.parse(run.endedAt) > STALE_RUN_MS) return
    this.lastRunStart = run.startedAt
    // The pump's own off state came first and was told already.
    if (this.toldUntil === null && this.offToldAt !== null && now - this.offToldAt < RETELL_MS) return
    this.ended(now)
  }

  private ended(now: number): void {
    this.toldUntil = null
    this.offToldAt = now
    this.tell(MIX_S)
  }

  private tell(forS: number): void {
    const body = JSON.stringify({ reason: 'pump', for_s: forS })
    for (const s of this.o.store.externalSources.list()) {
      const url = boostUrl(s)
      if (!url) continue
      const seq = (this.seq.get(s.id) ?? 0) + 1
      this.seq.set(s.id, seq)
      void this.send(s, url, body, seq, false)
    }
  }

  private async send(s: ExternalSource, url: string, body: string, seq: number, again: boolean): Promise<void> {
    let problem: string | null = null
    try {
      // A redirect is never followed: the address the device posted from is the only one told.
      const res = await (this.o.fetch ?? fetch)(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (!res.ok) problem = `HTTP ${res.status}`
    }
    catch (err) {
      problem = failure(err)
    }
    if (this.seq.get(s.id) !== seq || !this.unsub) return
    if (problem && !again) {
      const t = setTimeout(() => {
        this.timers.delete(t)
        if (this.seq.get(s.id) === seq) void this.send(s, url, body, seq, true)
      }, this.o.retryMs ?? RETRY_MS)
      this.timers.add(t)
      return
    }
    const was = this.problem(s.id)
    if (problem === was) return
    if (problem) {
      this.problems.set(s.id, problem)
      this.o.log?.(`boost: "${s.name}" wasn't told of the pump: ${problem}`)
    }
    else {
      this.problems.delete(s.id)
    }
    this.o.events.emit({ kind: 'mutation', path: 'externalSources' })
  }
}

function failure(err: unknown): string {
  const e = err as Error & { cause?: { code?: string } }
  if (e.name === 'TimeoutError') return `no answer in ${TIMEOUT_MS / 1000} s`
  return e.cause?.code ? `couldn't connect (${e.cause.code})` : e.message
}
