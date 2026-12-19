import { describe, expect, it } from 'vitest'
import { nodeClockSynced, nodeClockTrusted } from '../clock'

describe('nodeClockTrusted', () => {
  it('waits just after boot, until NTP answers', () => {
    expect(nodeClockTrusted({ uptimeS: () => 60, synced: () => false })).toBe(false)
    expect(nodeClockTrusted({ uptimeS: () => 60, synced: () => true })).toBe(true)
  })

  it('gives up waiting after 3 minutes, so an offline unit still runs its schedules', () => {
    expect(nodeClockTrusted({ uptimeS: () => 180, synced: () => false })).toBe(true)
  })

  it('reads the real uptime and sync flag by default', () => {
    expect(nodeClockTrusted()).toBeTypeOf('boolean')
  })
})

describe('nodeClockSynced', () => {
  const RUN = '/run/systemd/timesync'

  it('is false until systemd-timesyncd has synchronised, however long the unit has been up', () => {
    expect(nodeClockSynced(path => path === RUN)).toBe(false)
    expect(nodeClockSynced(path => path === RUN || path === `${RUN}/synchronized`)).toBe(true)
  })

  it('takes the clock to be right where there is no systemd-timesyncd to ask', () => {
    expect(nodeClockSynced(() => false)).toBe(true)
    expect(nodeClockSynced()).toBeTypeOf('boolean')
  })
})
