/**
 * A Pi has no RTC, so after a power cut the clock restarts from the last saved
 * time until NTP answers, and core now starts before Wi-Fi. A pump slot that falls
 * in the wait is skipped, not delayed. A unit that stays offline never syncs, so the
 * wait is short: losing one slot beats never running. Node-only; the browser demo
 * has no such clock.
 */
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { uptime } from 'node:os'

const GRACE_S = 180
/** systemd-timesyncd creates this once it has synchronised. */
const SYNCED = '/run/systemd/timesync/synchronized'

export function nodeClockTrusted(deps: { synced?: () => boolean, uptimeS?: () => number } = {}): boolean {
  return (deps.uptimeS ?? uptime)() >= GRACE_S || (deps.synced ?? (() => existsSync(SYNCED)))()
}

/**
 * Whether the clock has been set by a time server since boot. No uptime makes
 * this true: it is for judging a time another device stamped (ADR 0033), where
 * a clock that is hours behind calls every reading "in the future". Where it
 * can't be told (no systemd-timesyncd: a dev machine, another time daemon) the
 * clock is taken to be right.
 */
export function nodeClockSynced(exists: (path: string) => boolean = existsSync): boolean {
  return !exists(dirname(SYNCED)) || exists(SYNCED)
}
