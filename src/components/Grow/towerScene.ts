/**
 * The tower as three.js objects (after sleepypod's bedModel3D): base and tank,
 * the pod columns, a cup and plant per slot, and the light bars (two on a
 * Home, one on a Studio). An
 * original, stylized model of the Gardyn's form, not its CAD. Rendering, camera
 * and input live in TowerView3D; this module only builds and updates the scene.
 */
import type * as T from 'three'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'
import { podZones, ZONE_COLOR } from './lightZones'
import { buildPlant, createKit } from './plants'
import { PLANNED_FORM, plantForm, plantScale, podPlaces, towerShape, type PlantForm, type PodStatus } from './towerLayout'

export type Three = typeof T

export interface TowerPalette {
  body: string
  trim: string
  cup: string
  leaf: string
  leafDark: string
  /** Leaves of a pod that needs attention: yellowing. */
  leafSick: string
  status: Record<PodStatus, string>
  water: string
  ledOn: string
  ledOff: string
  highlight: string
}

export const DARK_PALETTE: TowerPalette = {
  body: '#2a271f',
  trim: '#3a362d',
  cup: '#1d1b15',
  leaf: '#50c878',
  leafDark: '#2f8f55',
  leafSick: '#b8b04a',
  status: { empty: '#3a362d', seeded: '#5b5548', growing: '#96be8e', harvest: '#e5bf6d', attention: '#e2805e' },
  water: '#8fb4c4',
  ledOn: '#fff1dc',
  ledOff: '#2a271f',
  highlight: '#efe8da',
}

export const LIGHT_PALETTE: TowerPalette = {
  ...DARK_PALETTE,
  body: '#f1ece1',
  trim: '#d3cab6',
  cup: '#e2dbcb',
  status: { empty: '#d3cab6', seeded: '#b3aa96', growing: '#547e4b', harvest: '#a97416', attention: '#ba5530' },
  water: '#3f7489',
  ledOff: '#d3cab6',
  highlight: '#1c1a14',
}

/** Parts of the tower that carry a control on Home; `air` is only an anchor for the readings. */
export type TowerPart = 'light' | 'tank' | 'air'
export type TowerTarget = { kind: 'pod', slot: number } | { kind: 'part', part: TowerPart }

export interface PodState {
  slot: number
  status: PodStatus
  plant: string | null
  /** Latest green fraction from the primary analyser, when there is one. */
  green?: number | null
  /** Days since planting, for the size when there's no measurement. */
  ageDays?: number | null
  /** Growth verdict from the green-area trend. */
  verdict?: 'growing' | 'stalled' | 'declining' | 'unknown'
  /** The last few green fractions, oldest first. */
  recent?: number[]
  notes?: string
  /** When the status last changed. */
  statusSince?: string | null
  /** Harvest outlook (ADR-0022). */
  harvest?: PodHarvest | null
  /** A pod a plan puts a plant in, not yet sown: drawn as the grown plant, so the tower previews the plan. */
  planned?: boolean
  /** The cameras see the pod empty though its record holds a plant: flagged, quietly. */
  seenEmpty?: boolean
}

/** What the core's harvest outlook says about a pod, as the views use it. */
export interface PodHarvest {
  state: 'ready' | 'soon' | 'growing' | 'unknown'
  /** Days from planting, and whether a plant profile or the camera set it. */
  window: { start: number, end: number, source: 'profile' | 'camera' } | null
  cover: number | null
  targetCover: number
  daysToReady: number | null
  daysLeft: number | null
  reason: string
}

export interface TowerState {
  pods: PodState[]
  /** 0–100, or null when the reading is unavailable. */
  waterPct: number | null
  /** 0–100; 0 when the light is off. */
  lightLevel: number
  /** Water flows up the columns while the pump runs. */
  pumpOn?: boolean
  hovered: number | null
  selected: number | null
  /** Colour the collars by light zone instead of status. */
  zones?: boolean
}

/** The size each stage's model is built at, on plantScale's 0–1; a measured plant scales a little either side of it. */
const STAGE_SCALE: Record<Exclude<PlantForm, 'none'>, number> = { sprout: 0.25, young: 0.45, bush: 0.75, full: 0.95 }

/** Builds the tower for `podCount` slots, on `columns` when it isn't a Home's or a Studio's. Every pickable mesh carries `userData.slot`. */
export function createTower(THREE: Three, podCount: number, palette: TowerPalette = DARK_PALETTE, columns?: number) {
  const shape = towerShape(podCount, columns)
  const places = podPlaces(podCount, columns)
  const zoneOf = podZones(podCount, columns)
  const root = new THREE.Group()
  root.name = 'tower'
  const geometries: T.BufferGeometry[] = []
  const materials: T.Material[] = []
  const geo = <G extends T.BufferGeometry>(g: G) => (geometries.push(g), g)
  const mat = (o: T.MeshStandardMaterialParameters) => {
    const m = new THREE.MeshStandardMaterial({ roughness: 0.7, metalness: 0.05, ...o })
    materials.push(m)
    return m
  }

  // Base: the reservoir, with a window that shows the water level.
  const baseDepth = 0.34
  const baseWidth = shape.width + 0.14
  const bodyMat = mat({ color: palette.body })
  const trimMat = mat({ color: palette.trim, roughness: 0.5 })
  const base = new THREE.Mesh(geo(new RoundedBoxGeometry(baseWidth, shape.baseTop, baseDepth, 4, 0.03)), bodyMat)
  base.position.y = shape.baseTop / 2
  base.castShadow = true
  base.receiveShadow = true
  root.add(base)
  const lid = new THREE.Mesh(geo(new RoundedBoxGeometry(baseWidth + 0.01, 0.02, baseDepth + 0.01, 2, 0.008)), trimMat)
  lid.position.y = shape.baseTop
  root.add(lid)
  const windowHeight = shape.baseTop * 0.62
  const windowMat = mat({ color: palette.cup, roughness: 0.3 })
  const tankWindow = new THREE.Mesh(geo(new THREE.PlaneGeometry(0.05, windowHeight)), windowMat)
  tankWindow.position.set(baseWidth / 2 - 0.07, shape.baseTop * 0.5, baseDepth / 2 + 0.001)
  root.add(tankWindow)
  const waterMat = mat({ color: palette.water, roughness: 0.2, emissive: palette.water, emissiveIntensity: 0.25 })
  const water = new THREE.Mesh(geo(new THREE.PlaneGeometry(0.04, 1)), waterMat)
  water.name = 'water'
  water.position.set(tankWindow.position.x, 0, baseDepth / 2 + 0.002)
  root.add(water)

  // The columns the pods hang on, each with a channel the water climbs while the pump runs.
  const columnHeight = shape.height - shape.baseTop
  // One soft swell per repeat, so the channel shimmers rather than strobes.
  const stripes = new Uint8Array(32 * 4)
  for (let i = 0; i < 32; i++) stripes.set([255, 255, 255, Math.round(120 + 135 * (0.5 + 0.5 * Math.sin((i / 32) * Math.PI * 2)))], i * 4)
  const flowTex = new THREE.DataTexture(stripes, 1, 32)
  flowTex.wrapT = THREE.RepeatWrapping
  flowTex.repeat.set(1, columnHeight * 1.5)
  flowTex.magFilter = THREE.LinearFilter
  flowTex.needsUpdate = true
  const flowMat = new THREE.MeshBasicMaterial({ color: palette.water, map: flowTex, transparent: true, opacity: 0, depthWrite: false })
  materials.push(flowMat)
  const flowGeo = geo(new THREE.CylinderGeometry(0.008, 0.008, columnHeight, 10, 1, true))
  for (const x of shape.columnX) {
    const column = new THREE.Mesh(geo(new RoundedBoxGeometry(0.045, columnHeight, 0.06, 3, 0.015)), bodyMat)
    column.position.set(x, shape.baseTop + columnHeight / 2, 0)
    column.castShadow = true
    root.add(column)
    const flow = new THREE.Mesh(flowGeo, flowMat)
    flow.name = 'flow'
    flow.position.set(x, shape.baseTop + columnHeight / 2, 0.038)
    flow.renderOrder = 2
    root.add(flow)
    const cap = new THREE.Mesh(geo(new THREE.CylinderGeometry(0.03, 0.03, 0.02, 20)), trimMat)
    cap.position.set(x, shape.height + 0.01, 0)
    root.add(cap)
  }

  // Pods: a tilted cup with a status collar, and the plant in it: a model of the crop at its stage (plants/).
  const cupGeo = geo(new THREE.CylinderGeometry(0.03, 0.022, 0.05, 20, 1, true))
  const collarGeo = geo(new THREE.TorusGeometry(0.03, 0.006, 8, 24))
  const cupMat = mat({ color: palette.cup, side: THREE.DoubleSide })
  const leafSickMat = mat({ color: palette.leafSick, roughness: 0.85, flatShading: true })
  const kit = createKit(THREE)
  const pods = new Map<number, { group: T.Group, collar: T.Mesh, collarMat: T.MeshStandardMaterial, plant: T.Group, built: string, sick: boolean }>()
  const pickables: T.Object3D[] = []
  for (const p of places) {
    const group = new THREE.Group()
    group.position.set(p.x, p.y, p.z)
    // Lean out from the spine and towards the viewer, as the cups do on the bars.
    group.rotation.set(0.35, 0, -p.side * 0.35)
    const cup = new THREE.Mesh(cupGeo, cupMat)
    const collarMat = mat({ color: palette.status.empty, roughness: 0.4 })
    const collar = new THREE.Mesh(collarGeo, collarMat)
    collar.rotation.x = Math.PI / 2
    collar.position.y = 0.025
    const plant = new THREE.Group()
    plant.position.y = 0.022
    group.add(cup, collar, plant)
    group.traverse((o) => {
      o.userData.slot = p.slot
    })
    root.add(group)
    pickables.push(cup, collar)
    pods.set(p.slot, { group, collar, collarMat, plant, built: '', sick: false })
  }

  for (const m of [base, lid, tankWindow, water]) m.userData.part = 'tank'

  // Light bars on stalks, their LEDs facing the plants. A Home has one either side, angled in.
  // A Studio has a single bar, standing in front of the gap between its two columns and facing them.
  const ledMats: T.MeshStandardMaterial[] = []
  const barHeight = columnHeight * 0.92
  const bars = shape.columns >= 3
    ? [-1, 1].map(side => ({ x: side * (baseWidth / 2 + 0.02), inset: -side * 0.01, turn: side * 0.5, led: { x: -side * 0.0151, z: 0, turn: -side * Math.PI / 2 } }))
    : [{ x: 0, inset: 0, turn: 0, led: { x: 0, z: -0.0151, turn: Math.PI } }]
  for (const bar of bars) {
    const stalk = new THREE.Mesh(geo(new THREE.CylinderGeometry(0.008, 0.008, shape.height + 0.06, 12)), trimMat)
    stalk.position.set(bar.x, (shape.height + 0.06) / 2, 0.16)
    root.add(stalk)
    const housing = new THREE.Mesh(geo(new RoundedBoxGeometry(0.03, barHeight, 0.03, 2, 0.01)), bodyMat)
    housing.name = 'light-bar'
    housing.position.set(bar.x + bar.inset, shape.baseTop + 0.04 + barHeight / 2, 0.16)
    housing.rotation.y = bar.turn
    housing.castShadow = true
    root.add(housing)
    const ledMat = mat({ color: palette.ledOff, emissive: palette.ledOn, emissiveIntensity: 0 })
    ledMats.push(ledMat)
    const led = new THREE.Mesh(geo(new THREE.PlaneGeometry(0.016, barHeight * 0.96)), ledMat)
    led.position.set(bar.led.x, 0, bar.led.z)
    led.rotation.y = bar.led.turn
    housing.add(led)
    for (const m of [stalk, housing, led]) m.userData.part = 'light'
  }
  // What the bars cast on the plants; it follows the light's level.
  const growLight = new THREE.PointLight(palette.ledOn, 0, 1.6, 1.5)
  growLight.position.set(0, shape.baseTop + columnHeight / 2, 0.45)
  root.add(growLight)

  const parts: T.Object3D[] = []
  root.traverse((o) => {
    if (o.userData.part) parts.push(o)
  })
  pickables.push(...parts)

  let current: TowerState | null = null
  let colors = palette
  // Animated: the tank eases to its level; the water channels fade in and flow while the pump runs.
  let waterShown: number | null = null
  let waterTarget = 0
  let pumpOn = false
  // The light fades between levels the way a dimmed LED driver ramps, rather than snapping.
  let lightShown: number | null = null
  let lightTarget = 0

  function setWater(level: number) {
    water.visible = level > 0.001
    water.scale.y = Math.max(0.001, windowHeight * 0.96 * level)
    water.position.y = tankWindow.position.y - windowHeight * 0.48 + water.scale.y / 2
  }

  const ledOn = new THREE.Color()
  function setLight(level: number) {
    ledOn.set(colors.ledOn)
    for (const m of ledMats) {
      m.emissiveIntensity = level * 2.2
      m.color.set(colors.ledOff).lerp(ledOn, Math.min(1, level * 4))
    }
    growLight.intensity = level * 1.6
  }

  /** Rebuilds a pod's plant when its crop or stage changes; the kit's geometry and materials are shared, so nothing is freed. */
  function grow(slot: number, pod: NonNullable<ReturnType<typeof pods.get>>, plant: string | null, form: PlantForm, sick: boolean) {
    const key = `${plant ?? ''}|${form}`
    if (key !== pod.built) {
      for (const old of pod.plant.children.splice(0)) {
        old.traverse((o) => {
          const i = pickables.indexOf(o)
          if (i >= 0) pickables.splice(i, 1)
        })
      }
      if (form !== 'none') {
        const model = buildPlant(kit, plant, form, slot)
        model.traverse((o) => {
          o.userData.slot = slot
          if ((o as T.Mesh).isMesh) {
            const m = o as T.Mesh
            m.userData.own = m.material
            m.castShadow = true
            pickables.push(m)
          }
        })
        pod.plant.add(model)
      }
      pod.built = key
      pod.sick = false
    }
    if (sick !== pod.sick) {
      // A plant that needs attention yellows: every other leaf turns.
      let i = 0
      pod.plant.traverse((o) => {
        if (o.userData.role !== 'leaf') return
        ;(o as T.Mesh).material = sick && i++ % 2 === 0 ? leafSickMat : o.userData.own as T.Material
      })
      pod.sick = sick
    }
  }

  function paint(state: TowerState) {
    const bySlot = new Map(state.pods.map(p => [p.slot, p]))
    for (const [slot, pod] of pods) {
      const s = bySlot.get(slot)
      const status = s?.status ?? 'empty'
      // A planned pod shows its plant grown, at the stage's own size.
      const scale = s?.planned ? STAGE_SCALE[PLANNED_FORM] : plantScale(status, s?.green, s?.ageDays)
      const form = s?.planned ? PLANNED_FORM : plantForm(status, scale)
      grow(slot, pod, s?.plant ?? null, form, status === 'attention')
      pod.plant.userData.form = form
      pod.plant.visible = form !== 'none'
      // Each stage's model is built to size; a measured plant grows a little either side of it.
      pod.plant.scale.setScalar(form === 'none' ? 1 : Math.max(0.8, Math.min(1.2, scale / STAGE_SCALE[form])))
      const focus = state.selected === slot || state.hovered === slot
      const zone = state.zones ? zoneOf.get(slot) : undefined
      const tint = zone ? ZONE_COLOR[zone] : colors.status[status]
      pod.collarMat.color.set(focus ? colors.highlight : tint)
      pod.collarMat.emissive.set(tint)
      pod.collarMat.emissiveIntensity = focus ? 0.9 : zone ? 0.35 : status === 'attention' ? 0.5 : 0.15
      pod.collar.scale.setScalar(focus ? 1.25 : 1)
    }
    waterTarget = state.waterPct === null ? 0 : Math.max(0, Math.min(100, state.waterPct)) / 100
    if (waterShown === null) {
      waterShown = waterTarget
      setWater(waterTarget)
    }
    pumpOn = !!state.pumpOn
    lightTarget = Math.max(0, Math.min(100, state.lightLevel)) / 100
    if (lightShown === null) lightShown = lightTarget
    setLight(lightShown)
  }

  return {
    root,
    shape,
    pickables,
    /** Where a pod's collar sits in world space, for pinning a callout to it; false for no such slot. */
    podAnchor(slot: number, target: T.Vector3): boolean {
      const pod = pods.get(slot)
      if (!pod) return false
      pod.collar.getWorldPosition(target)
      return true
    },
    /** Slot under a ray hit, or null. */
    slotOf(object: T.Object3D | null | undefined): number | null {
      const s = object?.userData.slot
      return typeof s === 'number' ? s : null
    },
    /** What a ray hit: a pod, a part with a control, or nothing. */
    targetOf(object: T.Object3D | null | undefined): TowerTarget | null {
      const slot = object?.userData.slot
      if (typeof slot === 'number') return { kind: 'pod', slot }
      const part = object?.userData.part as TowerPart | undefined
      return part ? { kind: 'part', part } : null
    },
    update(state: TowerState) {
      current = state
      paint(state)
    },
    /** Advances the animations by `dt` seconds; true while anything is still moving. `calm` jumps to each target and stills the pump's flow, for prefers-reduced-motion. */
    /** 0–1: the light level as drawn right now, mid-fade included. */
    light: () => lightShown ?? lightTarget,
    tick(dt: number, calm = false): boolean {
      let moving = false
      const ease = (rate: number) => (calm ? 1 : Math.min(1, dt * rate))
      const shown = waterShown ?? waterTarget
      if (Math.abs(shown - waterTarget) > 0.002) {
        waterShown = shown + (waterTarget - shown) * ease(3)
        moving = true
      }
      else waterShown = waterTarget
      setWater(waterShown)
      const light = lightShown ?? lightTarget
      if (Math.abs(light - lightTarget) > 0.003) {
        lightShown = light + (lightTarget - light) * ease(2.5)
        moving = true
      }
      else lightShown = lightTarget
      setLight(lightShown)
      const flowTarget = pumpOn ? 0.45 : 0
      if (Math.abs(flowMat.opacity - flowTarget) > 0.01) {
        flowMat.opacity += (flowTarget - flowMat.opacity) * ease(1.5)
        moving = true
      }
      else flowMat.opacity = flowTarget
      if (pumpOn && !calm) {
        flowTex.offset.y -= dt * 0.3
        moving = true
      }
      return moving
    },
    recolor(next: TowerPalette) {
      colors = next
      bodyMat.color.set(next.body)
      trimMat.color.set(next.trim)
      cupMat.color.set(next.cup)
      windowMat.color.set(next.cup)
      leafSickMat.color.set(next.leafSick)
      waterMat.color.set(next.water)
      waterMat.emissive.set(next.water)
      flowMat.color.set(next.water)
      for (const m of ledMats) m.emissive.set(next.ledOn)
      if (current) paint(current)
    },
    dispose() {
      kit.dispose()
      flowTex.dispose()
      for (const g of geometries) g.dispose()
      for (const m of materials) m.dispose()
    },
  }
}

export type Tower = ReturnType<typeof createTower>
