import { describe, expect, it } from 'vitest'
import type { NurseryPod, Pod } from '../../store/types'
import { getPlant, PLANTS } from '../catalog'
import { forecastPod, nurseryOutlook, ONE_HARVEST, sproutDays, suggestTargets, towerForecast } from '../nursery'

const TODAY = '2026-12-12'

function plant(id: string) {
  const p = getPlant(id)
  if (!p) throw new Error(`no plant ${id}`)
  return p
}

function pod(slot: number, plant: string | null, plantedAt: string | null = null, status: Pod['status'] = plant ? 'growing' : 'empty'): Pod {
  return { slot, plant, plantedAt, status, notes: '', updatedAt: 't', statusSince: 't', lastHarvestAt: null }
}

/** A Home full of basil but for a few pods: medium 4, 9, 10, 15, 16; low 2; high 12. */
function tower(): Pod[] {
  const special: Record<number, Pod> = {
    2: pod(2, null),
    4: pod(4, 'Romaine', '2026-10-20', 'harvest'),
    9: pod(9, 'Butterhead', '2026-12-10'),
    10: pod(10, 'Iceberg', '2026-12-01'),
    12: pod(12, 'Mini Cauliflower', '2026-10-01'),
    15: pod(15, 'Mystery weed', '2026-11-01'),
    16: pod(16, 'Butterhead', null),
  }
  return Array.from({ length: 30 }, (_, i) => special[i + 1] ?? pod(i + 1, 'Basil', '2026-10-01'))
}

function nurseryPod(slot: number, patch: Partial<NurseryPod> = {}): NurseryPod {
  return { slot, plant: null, plantedAt: null, status: 'empty', notes: '', targetSlot: null, trigger: null, triggerSlot: null, triggerDate: null, updatedAt: 't', ...patch }
}

describe('one-harvest crops', () => {
  it('are all catalog plants, and leaf crops stay off the list', () => {
    expect([...ONE_HARVEST].filter(id => !getPlant(id))).toEqual([])
    for (const id of ['red-sorrel', 'basil', 'red-sails-lettuce', 'kale', 'mini-broccoli']) expect(ONE_HARVEST.has(id)).toBe(false)
    expect(PLANTS.filter(p => ONE_HARVEST.has(p.id)).map(p => p.category).sort()).toContain('lettuce')
  })
})

describe('forecastPod', () => {
  it('frees an empty pod today', () => {
    expect(forecastPod(pod(2, null), TODAY)).toMatchObject({ slot: 2, plant: null, basis: 'empty', freeOn: TODAY, freeBy: TODAY })
  })

  it('frees a head crop over its first-harvest window, at 30 days a month', () => {
    expect(forecastPod(pod(9, 'Butterhead', '2026-12-10'), TODAY)).toMatchObject({ plantId: 'butterhead', basis: 'once', freeOn: '2027-01-09', freeBy: '2027-02-08' })
    // A timestamp counts by its date.
    expect(forecastPod(pod(9, 'butterhead', '2026-12-10T22:00:00.000Z'), TODAY).freeOn).toBe('2027-01-09')
  })

  it('never forecasts a date before today: an overdue head or one ready to cut frees now', () => {
    expect(forecastPod(pod(12, 'Mini Cauliflower', '2026-10-01'), TODAY)).toMatchObject({ freeOn: TODAY, freeBy: TODAY })
    expect(forecastPod(pod(4, 'Romaine', '2026-12-01', 'harvest'), TODAY)).toMatchObject({ basis: 'once', freeOn: TODAY, reason: 'Romaine is ready to cut' })
  })

  it('gives no date for crops picked again and again, plants off the catalog, or a head with no sow date', () => {
    expect(forecastPod(pod(5, 'Sage', '2026-10-01'), TODAY)).toMatchObject({ basis: 'repeat', freeOn: null, freeBy: null })
    expect(forecastPod(pod(5, 'Mystery weed', '2026-10-01'), TODAY)).toMatchObject({ basis: 'unknown', plantId: null, reason: 'Mystery weed isn\'t in the catalog' })
    expect(forecastPod(pod(5, 'Butterhead', null), TODAY)).toMatchObject({ basis: 'unknown', plantId: 'butterhead', reason: 'Butterhead has no sow date' })
    expect(forecastPod(pod(5, 'Butterhead', 'soon'), TODAY).basis).toBe('unknown')
  })

  it('covers every pod of the tower', () => {
    expect(towerForecast(tower(), TODAY).filter(f => f.freeOn).map(f => [f.slot, f.freeOn])).toEqual([[2, TODAY], [4, TODAY], [9, '2027-01-09'], [10, '2027-01-30'], [12, TODAY]])
  })
})

describe('suggestTargets', () => {
  const sage = plant('sage')
  const forecasts = towerForecast(tower(), TODAY)

  it('weighs light zone against the wait: a zone step is worth two weeks', () => {
    // Sage (medium; tolerates low at 1, high at 2), sown 12-10, is up by 12-31.
    const s = suggestTargets(sage, { pods: tower(), forecasts, taken: new Set(), readyOn: '2026-12-31', limit: 5 })
    expect(s.map(x => [x.slot, x.zone, x.fit, x.moveOn])).toEqual([
      [4, 'medium', 'ideal', '2026-12-31'],
      [9, 'medium', 'ideal', '2027-01-09'],
      [2, 'low', 'ok', '2026-12-31'],
      [12, 'high', 'ok', '2026-12-31'],
      [10, 'medium', 'ideal', '2027-01-30'],
    ])
    expect(s[1]).toMatchObject({ plant: 'Butterhead', freeOn: '2027-01-09', startBy: '2026-12-19', reason: 'pod 9 (medium light, its ideal zone) frees about 2027-01-09 when its Butterhead is cut' })
    expect(s[2]?.reason).toBe('pod 2 (low light, ok here) empty now')
  })

  it('skips pods taken by another nursery pod and zones the plant does not suit, and keeps three by default', () => {
    expect(suggestTargets(sage, { pods: tower(), forecasts, taken: new Set([4]), readyOn: '2026-12-31' }).map(x => x.slot)).toEqual([9, 2, 12])
    // Red sorrel is a leafy green: never into high light.
    expect(suggestTargets(plant('red-sorrel'), { pods: tower(), forecasts, taken: new Set(), readyOn: TODAY, limit: 9 }).map(x => x.slot)).not.toContain(12)
  })
})

describe('sproutDays', () => {
  it('is the late end of the sprouting window, and nothing for a category with none', () => {
    expect(sproutDays(plant('sage'))).toBe(21)
    expect(sproutDays({ id: 'x', category: 'nope' as never })).toBe(0)
  })
})

describe('nurseryOutlook', () => {
  const nursery = [
    nurseryPod(1, { plant: 'Sage', plantedAt: '2026-12-10', status: 'seeded' }),
    nurseryPod(2, { plant: 'Red Sorrel', plantedAt: '2026-12-01', status: 'sprouted', targetSlot: 9 }),
    nurseryPod(3, { plant: 'Tarragon', status: 'planned', targetSlot: 5, trigger: 'date', triggerDate: '2027-02-01' }),
    nurseryPod(4, { plant: 'Chives', plantedAt: '2026-12-05', status: 'seeded', targetSlot: 7, trigger: 'harvest', triggerSlot: 10 }),
    nurseryPod(5, { plant: 'Unobtainium', plantedAt: '2026-12-05', status: 'seeded', targetSlot: 3 }),
    nurseryPod(6, { plant: 'Basil', plantedAt: '2026-12-05', status: 'seeded', targetSlot: 45 }),
    nurseryPod(7),
  ]
  const { nursery: out, tower: forecast } = nurseryOutlook(nursery, tower(), TODAY)
  const at = (slot: number) => {
    const n = out.find(x => x.slot === slot)
    if (!n) throw new Error(`no nursery pod ${slot}`)
    return n
  }

  it('returns the tower forecast too', () => {
    expect(forecast).toHaveLength(30)
  })

  it('suggests pods for a seedling with no target, leaving those other nursery pods aim at', () => {
    expect(at(1)).toMatchObject({ plantId: 'sage', readyOn: '2026-12-31', freeOn: null, moveOn: null, startBy: null, target: null, reason: 'no tower pod yet' })
    // Pod 9 is red sorrel's target.
    expect(at(1).suggestions.map(s => s.slot)).toEqual([4, 2, 12])
  })

  it('moves a sprouted seedling when its target frees, and says when it should have been sown', () => {
    expect(at(2)).toMatchObject({ readyOn: TODAY, freeOn: '2027-01-09', freeBasis: 'once', moveOn: '2027-01-09', startBy: '2026-12-26', target: { zone: 'medium', fit: 'ideal' }, suggestions: [] })
  })

  it('takes a date trigger over the forecast, counting a planned plant from today', () => {
    expect(at(3)).toMatchObject({ readyOn: '2026-12-26', freeOn: '2027-02-01', freeBasis: 'date', moveOn: '2027-02-01', startBy: '2027-01-18', reason: 'set to move on 2027-02-01' })
  })

  it('waits on another pod\'s harvest when told to, and flags a target outside the plant\'s zones', () => {
    expect(at(4)).toMatchObject({ freeOn: '2027-01-30', freeBasis: 'once', target: { zone: 'high', fit: 'outside' } })
  })

  it('still reads a plant off the catalog, and a target that is not on the tower', () => {
    expect(at(5)).toMatchObject({ plantId: null, target: null, freeOn: null, freeBasis: 'repeat', suggestions: [] })
    expect(at(5).reason).toMatch(/^Unobtainium isn't in the catalog; pod 3: Basil is picked again and again/)
    expect(at(6)).toMatchObject({ freeOn: null, reason: 'no tower pod 45' })
    expect(at(7)).toMatchObject({ reason: 'empty', readyOn: null, suggestions: [] })
  })
})
