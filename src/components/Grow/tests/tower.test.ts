import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { ageDays, defaultColumns, plantForm, plantScale, podPlaces, towerShape } from '../towerLayout'
import { createTower, DARK_PALETTE, LIGHT_PALETTE, type PodState } from '../towerScene'
import { ZONE_COLOR } from '../lightZones'

describe('tower layout', () => {
  it('puts a Home\'s 30 pods on three columns of 10, numbered across then down', () => {
    const places = podPlaces(30)
    expect(towerShape(30)).toMatchObject({ columns: 3, rows: 10 })
    expect(places.map(p => [p.column, p.row]).slice(0, 4)).toEqual([[0, 0], [1, 0], [2, 0], [0, 1]])
    // The upper camera's pods (1–15) are the top five rows.
    expect(places.filter(p => p.row < 5).map(p => p.slot)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1))
    expect(places[0]?.y).toBeGreaterThan(places[29]?.y ?? Infinity)
    expect(new Set(places.map(p => `${p.x.toFixed(3)},${p.y.toFixed(3)}`)).size).toBe(30)
  })

  it('gives a Studio\'s 16 pods two columns of 8', () => {
    expect(towerShape(16)).toMatchObject({ columns: 2, rows: 8 })
  })

  it('takes its columns from the pod count unless the unit was set up with its own', () => {
    expect([defaultColumns(30), defaultColumns(17), defaultColumns(16), defaultColumns(1)]).toEqual([3, 3, 2, 2])
    expect(towerShape(30, 3)).toEqual(towerShape(30))
    expect(towerShape(16, 2)).toEqual(towerShape(16))
    // 20 pods on two columns, 12 on three, 6 on one.
    expect(towerShape(20, 2)).toMatchObject({ columns: 2, rows: 10 })
    expect(towerShape(12, 3)).toMatchObject({ columns: 3, rows: 4 })
    expect(towerShape(6, 1)).toMatchObject({ columns: 1, rows: 6, columnX: [0] })
    const places = podPlaces(20, 2)
    expect(places).toHaveLength(20)
    expect(places.map(p => [p.column, p.row]).slice(0, 3)).toEqual([[0, 0], [1, 0], [0, 1]])
    expect(new Set(places.map(p => `${p.x.toFixed(3)},${p.y.toFixed(3)}`)).size).toBe(20)
  })

  it('alternates pods either side of each column, every column starting on the right as Gardyn draws them', () => {
    const [a, b] = podPlaces(30).filter(p => p.column === 0)
    expect(a?.side).toBe(-(b?.side ?? 0))
    expect(podPlaces(30).filter(p => p.row === 0).map(p => p.side)).toEqual([1, 1, 1])
  })

  it('sizes a plant by its green area, then by age, then by status', () => {
    expect(plantScale('empty', 0.9)).toBe(0)
    expect(plantScale('seeded', 0.9)).toBe(1)
    expect(plantScale('growing', 0)).toBeCloseTo(0.35)
    expect(plantScale('growing', 0.4)).toBeCloseTo(0.79)
    expect(plantScale('attention', 2)).toBe(1)
    expect(plantScale('growing', null, 7)).toBeCloseTo(0.43)
    expect(plantScale('growing', null, 35)).toBeCloseTo(0.95)
    expect(plantScale('growing', null, 90)).toBe(1)
    expect(plantScale('harvest', undefined, 3)).toBe(0.95)
    expect(plantScale('growing', null)).toBe(0.55)
  })

  it('grows a seeded pod with its age until the cameras see its leaves', () => {
    expect(plantScale('seeded', null)).toBe(0.25)
    expect(plantScale('seeded', null, 0)).toBeCloseTo(0.15)
    expect(plantScale('seeded', 0.01, 7)).toBeCloseTo(0.25)
    expect(plantScale('seeded', 0, 14)).toBeCloseTo(0.35)
    expect(plantScale('seeded', null, 40)).toBeCloseTo(0.35)
    // Leaves the cameras can make out: their reading wins.
    expect(plantScale('seeded', 0.1, 2)).toBeCloseTo(0.46)
  })

  it('shapes a plant by stage: seed leaves, a few leaves, a bush, a full head', () => {
    expect(plantForm('empty', 0)).toBe('none')
    expect(plantForm('seeded', 0.25)).toBe('sprout')
    expect(plantForm('seeded', 0.46)).toBe('young')
    expect(plantForm('growing', 0.45)).toBe('young')
    expect(plantForm('attention', 0.8)).toBe('bush')
    expect(plantForm('harvest', 0.95)).toBe('full')
  })

  it('counts days since planting', () => {
    expect(ageDays('2026-10-01', new Date('2026-10-11T00:00:00Z'))).toBe(10)
    expect(ageDays(null)).toBeNull()
    expect(ageDays('not a date')).toBeNull()
  })
})

describe('tower scene', () => {
  const pods: PodState[] = Array.from({ length: 30 }, (_, i) => ({
    slot: i + 1,
    status: i < 6 ? 'harvest' : i === 8 ? 'attention' : i >= 24 ? 'empty' : 'growing',
    plant: i >= 24 ? null : 'Basil',
    green: i < 24 ? 0.4 : null,
  }))
  const state = { pods, waterPct: 50, lightLevel: 85, hovered: null, selected: null }
  const podGroup = (tower: ReturnType<typeof createTower>, slot: number) =>
    tower.root.children.find(o => o instanceof THREE.Group && o.userData.slot === slot) as THREE.Group
  const collarColor = (tower: ReturnType<typeof createTower>, slot: number) =>
    `#${((podGroup(tower, slot).children[1] as THREE.Mesh).material as THREE.MeshStandardMaterial).color.getHexString()}`

  it('builds a tower set up with its own columns', () => {
    const tower = createTower(THREE, 20, DARK_PALETTE, 2)
    expect(tower.shape).toMatchObject({ columns: 2, rows: 10 })
    expect(new Set(tower.pickables.map(o => tower.slotOf(o)).filter(s => s !== null)).size).toBe(20)
    tower.dispose()
  })

  it('builds a cup and plant per slot, every pickable naming its slot', () => {
    const tower = createTower(THREE, 30)
    const slots = new Set(tower.pickables.map(o => tower.slotOf(o)).filter(s => s !== null))
    expect(slots.size).toBe(30)
    expect(tower.slotOf(null)).toBeNull()
    expect(tower.slotOf(tower.root)).toBeNull()
    tower.dispose()
  })

  it('gives a Home a light bar either side and a Studio a single one, in front of the gap between its columns', () => {
    const bars = (tower: ReturnType<typeof createTower>) => tower.root.children.filter(o => o.name === 'light-bar')
    const home = createTower(THREE, 30)
    expect(bars(home).map(b => Math.sign(b.position.x))).toEqual([-1, 1])
    // Each one's LEDs face in, towards the plants.
    expect(bars(home).map(b => Math.sign(b.rotation.y))).toEqual([-1, 1])
    home.dispose()

    const studio = createTower(THREE, 16)
    expect(bars(studio)).toHaveLength(1)
    const [bar] = bars(studio)
    expect([bar?.position.x, bar?.rotation.y]).toEqual([0, 0])
    // In front of the columns, its LEDs on the side that faces them.
    expect(bar?.position.z).toBeGreaterThan(0.06)
    expect(bar?.children[0]?.position.z).toBeLessThan(0)
    // The one bar still lights with the level, and is still the light to click.
    studio.update({ pods: [], waterPct: 50, lightLevel: 80, hovered: null, selected: null })
    expect(((bar?.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial).emissiveIntensity).toBeGreaterThan(0)
    expect(studio.targetOf(bar)).toEqual({ kind: 'part', part: 'light' })
    studio.dispose()

    // A tower set up with its own columns goes by them: two columns, one bar.
    const custom = createTower(THREE, 20, DARK_PALETTE, 2)
    expect(bars(custom)).toHaveLength(1)
    custom.dispose()
  })

  it('makes the light bars and the tank clickable', () => {
    const tower = createTower(THREE, 30)
    const parts = new Set(tower.pickables.map(o => tower.targetOf(o)).filter(t => t?.kind === 'part').map(t => t?.kind === 'part' && t.part))
    expect([...parts].sort()).toEqual(['light', 'tank'])
    expect(tower.targetOf(tower.pickables.find(o => tower.slotOf(o) === 3))).toEqual({ kind: 'pod', slot: 3 })
    expect(tower.targetOf(tower.root)).toBeNull()
    tower.dispose()
  })

  it('colours collars by status, hides empty pods\' plants, and highlights the selected pod', () => {
    const tower = createTower(THREE, 30)
    tower.update(state)
    expect(collarColor(tower, 1)).toBe(DARK_PALETTE.status.harvest)
    expect(collarColor(tower, 9)).toBe(DARK_PALETTE.status.attention)
    expect(collarColor(tower, 12)).toBe(DARK_PALETTE.status.growing)
    expect(podGroup(tower, 30).children[2]?.visible).toBe(false)
    // Each stage's model is built to size; a measured plant scales a little around it.
    expect(podGroup(tower, 12).children[2]?.scale.x).toBeCloseTo(plantScale('growing', 0.4) / 0.75)
    expect(podGroup(tower, 12).children[2]?.userData.form).toBe('bush')
    tower.update({ ...state, pods: [{ slot: 3, status: 'seeded', plant: 'Dill' }] })
    expect(podGroup(tower, 3).children[2]?.userData.form).toBe('sprout')
    expect(podGroup(tower, 3).children[2]?.visible).toBe(true)
    // A planned pod previews its plant grown, at the stage's own size.
    tower.update({ ...state, pods: [{ slot: 3, status: 'seeded', plant: 'Dill', planned: true }] })
    expect(podGroup(tower, 3).children[2]?.userData.form).toBe('full')
    expect(podGroup(tower, 3).children[2]?.scale.x).toBeCloseTo(1)
    tower.update(state)
    tower.update({ ...state, selected: 12 })
    expect(collarColor(tower, 12)).toBe(DARK_PALETTE.highlight)
    tower.dispose()
  })

  it('colours collars by light zone when asked, keeping the highlight on the picked pod', () => {
    const tower = createTower(THREE, 30)
    tower.update({ ...state, zones: true })
    expect(collarColor(tower, 1)).toBe(ZONE_COLOR.low)
    expect(collarColor(tower, 4)).toBe(ZONE_COLOR.medium)
    expect(collarColor(tower, 14)).toBe(ZONE_COLOR.high)
    tower.update({ ...state, zones: true, selected: 14 })
    expect(collarColor(tower, 14)).toBe(DARK_PALETTE.highlight)
    tower.update(state)
    expect(collarColor(tower, 1)).toBe(DARK_PALETTE.status.harvest)
    tower.dispose()
  })

  it('grows each crop\'s own model, rebuilds it when the crop or stage changes, and yellows a sick one', () => {
    const tower = createTower(THREE, 30)
    const at = (slot: number, plant: string, status: 'seeded' | 'growing' | 'harvest' | 'attention') => ({ ...state, pods: [{ slot, status, plant, green: 0.5 }] })
    const model = (slot: number) => podGroup(tower, slot).children[2]?.children[0] as THREE.Group
    const meshes = (o: THREE.Object3D) => {
      const out: THREE.Mesh[] = []
      o.traverse(m => m instanceof THREE.Mesh && out.push(m))
      return out
    }
    tower.update(at(5, 'Cherry Tomato', 'harvest'))
    const tomato = model(5)
    expect(meshes(tomato).some(m => m.userData.role === 'fruit')).toBe(true)
    // Every mesh of the model picks its pod, and leaves the pickables when it's replaced.
    expect(meshes(tomato).every(m => tower.pickables.includes(m) && tower.slotOf(m) === 5)).toBe(true)
    tower.update(at(5, 'Cherry Tomato', 'harvest'))
    expect(model(5)).toBe(tomato)
    tower.update(at(5, 'Basil', 'harvest'))
    expect(model(5)).not.toBe(tomato)
    expect(meshes(tomato).some(m => tower.pickables.includes(m))).toBe(false)
    const leaves = () => meshes(model(5)).filter(m => m.userData.role === 'leaf')
    const sick = () => leaves().filter(m => (m.material as THREE.MeshStandardMaterial).color.getHexString() === DARK_PALETTE.leafSick.slice(1)).length
    expect(sick()).toBe(0)
    tower.update(at(5, 'Basil', 'attention'))
    expect(sick()).toBe(Math.ceil(leaves().length / 2))
    tower.update(at(5, 'Basil', 'harvest'))
    expect(sick()).toBe(0)
    tower.update({ ...state, pods: [] })
    expect(model(5)).toBeUndefined()
    tower.dispose()
  })

  it('fills the tank window to the water level and lights the bars to the light level', () => {
    const tower = createTower(THREE, 30)
    const water = tower.root.getObjectByName('water') as THREE.Mesh
    tower.update(state)
    const half = water.scale.y
    tower.update({ ...state, waterPct: 100, lightLevel: 0 })
    // The level eases towards a change rather than jumping.
    expect(tower.tick(0.05)).toBe(true)
    expect(water.scale.y).toBeGreaterThan(half)
    expect(water.scale.y).toBeLessThan(half * 2)
    while (tower.tick(0.1));
    expect(water.scale.y).toBeCloseTo(half * 2)
    const leds: THREE.MeshStandardMaterial[] = []
    tower.root.traverse(o => o instanceof THREE.Mesh && o.material instanceof THREE.MeshStandardMaterial && o.material.emissiveIntensity >= 0 && o.parent?.type === 'Mesh' && leds.push(o.material))
    expect(leds.length).toBe(2)
    expect(leds.every(m => m.emissiveIntensity === 0)).toBe(true)
    tower.update({ ...state, waterPct: null, lightLevel: 85 })
    // The light fades up rather than snapping on.
    expect(tower.tick(0.1)).toBe(true)
    expect(leds[0]?.emissiveIntensity).toBeGreaterThan(0)
    expect(leds[0]?.emissiveIntensity).toBeLessThan(0.85 * 2.2 / 2)
    expect(tower.light()).toBeLessThan(0.85)
    while (tower.tick(0.1));
    expect(water.visible).toBe(false)
    expect(tower.light()).toBeCloseTo(0.85)
    expect(leds[0]?.emissiveIntensity).toBeGreaterThan(1)
    tower.dispose()
  })

  it('jumps to each target and stills the flow under prefers-reduced-motion, still showing the pump runs', () => {
    const tower = createTower(THREE, 30)
    const water = tower.root.getObjectByName('water') as THREE.Mesh
    const flow = tower.root.getObjectByName('flow') as THREE.Mesh
    const mat = flow.material as THREE.MeshBasicMaterial
    tower.update(state)
    const half = water.scale.y
    tower.update({ ...state, waterPct: 100, lightLevel: 85, pumpOn: true })
    const offset = mat.map?.offset.y
    tower.tick(0.05, true)
    expect(water.scale.y).toBeCloseTo(half * 2)
    expect(tower.light()).toBeCloseTo(0.85)
    expect(mat.opacity).toBeCloseTo(0.45)
    expect(mat.map?.offset.y).toBe(offset)
    expect(tower.tick(0.05, true)).toBe(false)
    tower.dispose()
  })

  it('runs water up the columns while the pump runs, and settles when it stops', () => {
    const tower = createTower(THREE, 30)
    const flows: THREE.Mesh[] = []
    tower.root.traverse(o => o.name === 'flow' && flows.push(o as THREE.Mesh))
    expect(flows).toHaveLength(3)
    const mat = flows[0]?.material as THREE.MeshBasicMaterial
    tower.update(state)
    expect(tower.tick(0.1)).toBe(false)
    expect(mat.opacity).toBe(0)
    tower.update({ ...state, pumpOn: true })
    const offset = mat.map?.offset.y ?? 0
    for (let i = 0; i < 40; i++) expect(tower.tick(0.1)).toBe(true)
    // A faint shimmer, not a bright stripe.
    expect(mat.opacity).toBeGreaterThan(0.4)
    expect(mat.opacity).toBeLessThanOrEqual(0.5)
    expect(mat.map?.offset.y).toBeLessThan(offset)
    tower.update({ ...state, pumpOn: false })
    let frames = 0
    while (tower.tick(0.1)) frames++
    expect(frames).toBeGreaterThan(0)
    expect(mat.opacity).toBe(0)
    tower.dispose()
  })

  it('recolours for the light theme', () => {
    const tower = createTower(THREE, 30)
    tower.update(state)
    tower.recolor(LIGHT_PALETTE)
    expect(collarColor(tower, 1)).toBe(LIGHT_PALETTE.status.harvest)
    tower.dispose()
  })
})
