import { describe, expect, it } from 'vitest'
import { MemoryStore } from '../../store/memory'
import { cameraSlots, cameraOf, HOME_VIEWS } from '../../vision/regions'
import { cameraViews, layoutOf, podsLabel, storeLayout, storeViews, viewsOf } from '../layout'
import { UNIT_PROFILES, unitModelName, unitProfile } from '../models'

describe('the tower layout', () => {
  it('is a Home\'s until a model is picked, whatever the pod table holds', () => {
    expect(layoutOf(30, null)).toEqual({ pods: 30, columns: 3, cameras: [{ name: 'upper', pods: [1, 15] }, { name: 'lower', pods: [16, 30] }] })
    expect(viewsOf(layoutOf(30, null))).toEqual(HOME_VIEWS)
    // A store seeded with fewer pods still reads as before: two columns, the cameras a Home's.
    expect(layoutOf(16, null)).toMatchObject({ pods: 16, columns: 2, cameras: [{ name: 'upper', pods: [1, 15] }, { name: 'lower', pods: [16, 30] }] })
    expect(storeLayout(new MemoryStore())).toEqual(layoutOf(30, null))
  })

  it('a Home set up as a Home changes nothing', () => {
    const home = unitProfile('home_3')
    expect(layoutOf(30, { columns: 3, cameras: ['upper', 'lower'] })).toEqual(layoutOf(30, null))
    expect(home && layoutOf(home.pods, { columns: home.columns, cameras: home.cameras.map(c => c.name) })).toEqual(layoutOf(30, null))
  })

  it('a Studio\'s one camera sees all 16 pods on two columns', () => {
    const studio = layoutOf(16, { columns: 2, cameras: ['upper'] })
    expect(studio).toEqual({ pods: 16, columns: 2, cameras: [{ name: 'upper', pods: [1, 16] }] })
    const views = viewsOf(studio)
    expect(cameraSlots('upper', views)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1))
    expect(cameraSlots('lower', views)).toEqual([])
    expect(cameraOf(16, views)).toBe('upper')
    expect(cameraOf(17, views)).toBeNull()
  })

  it('two cameras share the rows, the upper one taking the top half', () => {
    expect(cameraViews(30, 3, ['upper', 'lower'])).toEqual([{ name: 'upper', pods: [1, 15] }, { name: 'lower', pods: [16, 30] }])
    // 20 pods on two columns: ten rows, five each.
    expect(cameraViews(20, 2, ['lower', 'upper'])).toEqual([{ name: 'upper', pods: [1, 10] }, { name: 'lower', pods: [11, 20] }])
    // An odd row goes to the upper camera.
    expect(cameraViews(9, 3, ['upper', 'lower'])).toEqual([{ name: 'upper', pods: [1, 6] }, { name: 'lower', pods: [7, 9] }])
    // One row: nothing is left for the lower camera.
    expect(cameraViews(3, 3, ['upper', 'lower'])).toEqual([{ name: 'upper', pods: [1, 3] }, { name: 'lower', pods: null }])
  })

  it('one camera sees every pod, whichever it is, and none sees none', () => {
    expect(cameraViews(30, 3, ['lower'])).toEqual([{ name: 'lower', pods: [1, 30] }])
    expect(cameraViews(12, 2, [])).toEqual([])
    expect(viewsOf(layoutOf(12, { columns: 2, cameras: [] }))).toEqual({ columns: 2, pods: {} })
  })

  it('reads the pods and the setting from the store', () => {
    const store = new MemoryStore()
    store.pods.resize(16, '2026-12-01T00:00:00Z')
    store.settings.update({ unitLayout: { columns: 2, cameras: ['upper'] } })
    expect(storeLayout(store)).toEqual({ pods: 16, columns: 2, cameras: [{ name: 'upper', pods: [1, 16] }] })
    expect(storeViews(store)).toEqual({ columns: 2, pods: { upper: [1, 16] } })
  })

  it('names the pods a camera sees', () => {
    expect([podsLabel([1, 15]), podsLabel([16, 30]), podsLabel([1, 16]), podsLabel([4, 4]), podsLabel(null), podsLabel(undefined)])
      .toEqual(['pods 1–15', 'pods 16–30', 'pods 1–16', 'pod 4', 'no pods', 'no pods'])
  })
})

describe('the Gardyn models', () => {
  const by = (id: string) => UNIT_PROFILES.find(p => p.id === id)
  it('are listed oldest Home first, then the Studios', () => {
    expect(UNIT_PROFILES.map(p => [p.id, p.name])).toEqual([
      ['home_1_2', 'Home 1.0 / 2.0'], ['home_3', 'Home 3.0'], ['home_4', 'Home 4.0'], ['studio_1', 'Studio 1.0'], ['studio_2', 'Studio 2.0'],
    ])
    expect([unitModelName('studio_2'), unitModelName('other'), unitModelName(null)]).toEqual(['Studio 2.0', 'Other', null])
    expect(unitProfile('other')).toBeNull()
  })

  it('a Home has 30 pods on three columns, two cameras and a 19 L tank', () => {
    for (const id of ['home_1_2', 'home_3', 'home_4']) {
      expect(by(id)).toMatchObject({ pods: 30, columns: 3, cameras: [{ name: 'upper', rotate: 0 }, { name: 'lower', rotate: 0 }], tankCapacityL: 19, waterFullCm: 5, waterEmptyCm: 20 })
    }
  })

  it('a Studio has 16 pods on two columns, one camera on its side and a 15 L tank that reads 22.8 cm empty', () => {
    for (const id of ['studio_1', 'studio_2']) {
      expect(by(id)).toMatchObject({ pods: 16, columns: 2, cameras: [{ name: 'upper', rotate: 90 }], tankCapacityL: 15, waterFullCm: 5, waterEmptyCm: 22.8 })
    }
  })

  it('only the models this project has run on are marked verified', () => {
    expect(UNIT_PROFILES.filter(p => !p.verified).map(p => p.id)).toEqual(['home_4', 'studio_1'])
  })
})
