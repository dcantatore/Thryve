import { describe, expect, it } from 'vitest'
import type { Reading } from '../../hardware/contract'
import { demoLink } from '../link'

const link = demoLink()({} as never)
function call<T>(type: 'query' | 'mutation', path: string, input?: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    link({ op: { type, path, input } as never, next: (() => undefined) as never }).subscribe({ next: r => resolve((r.result as { data: T }).data), error: reject })
  })
}

describe('demoLink', () => {
  it('reads the tank by the distances in Settings, as a unit does', async () => {
    const before = await call<Record<string, Reading>>('query', 'sensors.latest')
    expect(before.water_level_pct.value).toBeLessThan(100)
    await call('mutation', 'settings.update', { waterFullCm: before.water_distance.value })
    const after = await call<Record<string, Reading>>('query', 'sensors.latest')
    expect(after.water_level_pct.value).toBeGreaterThanOrEqual(99)
  })
})
