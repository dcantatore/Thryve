/**
 * Renders the tower into a host element (after sleepypod's BedView3D): soft
 * studio lighting, the tower standing in a room, render on demand, and an
 * orbit you drag. Loaded with `import()` so three.js stays in its own chunk,
 * served by the unit itself (no CDN: many units sit on LANs without internet).
 */
import * as THREE from 'three'
import { pointerHit, TAP_SLOP } from '@/src/components/charts/viz3d/pick'
import { createRoom } from './towerRoom'
import { createTower, DARK_PALETTE, LIGHT_PALETTE, type TowerState, type TowerTarget } from './towerScene'

export interface TowerMountOptions {
  podCount: number
  /** The tower's columns when it was set up as neither a Home nor a Studio. */
  columns?: number
  onHover: (target: TowerTarget | null) => void
  onSelect: (target: TowerTarget) => void
  onReady: () => void
  onFail: () => void
  /** After every frame, so an overlay pinned to the tower can follow it. */
  onRender?: () => void
  /** Pixels on the right that a panel covers at this width; the tower centres in what's left. */
  reserveRight?: (width: number) => number
  /** Whether a drag that starts on a pod carries it onto another rather than turning the tower. */
  carryPods?: () => boolean
  /** While a pod is carried: it, and the pod under the pointer if any; null once it's let go. */
  onCarry?: (carry: Carry | null) => void
  /** A carried pod let go over another. */
  onDrop?: (from: number, to: number) => void
}

export interface Carry { from: number, over: number | null }

const deg = Math.PI / 180
export const VIEW = {
  azimuth: -18 * deg,
  elevation: 9 * deg,
  // Far enough for headroom above the tower and a strip of floor in front of it.
  distance: 3.9,
  maxAzimuth: 70 * deg,
  minElevation: -5 * deg,
  maxElevation: 40 * deg,
  minDistance: 1.6,
  maxDistance: 5,
}

/** How far a pod moves before it lifts, so a shaky tap still picks it. */
const CARRY_SLOP = 8

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
const isLight = () => document.documentElement.dataset.theme === 'light'
const reducedMotion = () => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches

export function mountTower(host: HTMLElement, o: TowerMountOptions) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' })
  const canvas = renderer.domElement
  canvas.setAttribute('aria-hidden', 'true')
  canvas.style.display = 'block'
  canvas.style.width = '100%'
  canvas.style.height = '100%'
  canvas.style.touchAction = 'pan-y'
  canvas.style.opacity = '0'
  if (!reducedMotion()) canvas.style.transition = 'opacity 450ms ease-out'
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  renderer.toneMapping = THREE.NeutralToneMapping
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = THREE.PCFSoftShadowMap

  const scene = new THREE.Scene()
  const tower = createTower(THREE, o.podCount, isLight() ? LIGHT_PALETTE : DARK_PALETTE, o.columns)
  scene.add(tower.root)
  const lookY = tower.shape.height * 0.5
  const room = createRoom(THREE, scene, renderer, isLight(), tower.shape.height)
  const hemi = new THREE.HemisphereLight('#fbf7f0', '#55555c', 1.8)
  scene.add(hemi)
  const key = new THREE.DirectionalLight('#fff6ea', 2.2)
  key.position.set(1.5, 3, 2.2)
  key.castShadow = true
  key.shadow.mapSize.set(1024, 1024)
  Object.assign(key.shadow.camera, { left: -1.5, right: 1.5, top: 2.2, bottom: -0.5, near: 0.5, far: 8 })
  key.shadow.camera.updateProjectionMatrix()
  key.shadow.bias = -0.0005
  scene.add(key)
  const fill = new THREE.DirectionalLight('#dfe8ff', 0.6)
  fill.position.set(-2, 1.5, 1)
  scene.add(fill)

  const camera = new THREE.PerspectiveCamera(32, 1, 0.05, 20)
  const view = { azimuth: VIEW.azimuth, elevation: VIEW.elevation, distance: VIEW.distance }
  const place = () => {
    const ground = view.distance * Math.cos(view.elevation)
    camera.position.set(ground * Math.sin(view.azimuth), lookY + view.distance * Math.sin(view.elevation), ground * Math.cos(view.azimuth))
    camera.lookAt(0, lookY, 0)
    room.follow(view.azimuth)
  }
  place()

  let frame = 0
  let ready = false
  let last = 0
  // Compile every shader off the main thread where the browser can (KHR_parallel_shader_compile),
  // so the first frame doesn't freeze the page; the wireframe shows meanwhile.
  let compiled = false
  void (renderer.compileAsync?.(scene, camera) ?? Promise.resolve()).catch(() => undefined).then(() => {
    compiled = true
    requestRender()
  })
  const render = (time: number) => {
    frame = 0
    if (document.hidden || !compiled) return
    const dt = last ? Math.min(0.1, (time - last) / 1000) : 0
    const moving = tower.tick(dt, reducedMotion())
    room.setLight(tower.light())
    renderer.render(scene, camera)
    o.onRender?.()
    if (!ready) {
      ready = true
      host.dataset.ready = 'true'
      canvas.style.opacity = '1'
      o.onReady()
    }
    // Keep drawing while the tank eases to its level or the pump runs.
    last = moving ? time : 0
    if (moving) requestRender()
  }
  const requestRender = () => {
    if (!frame) frame = requestAnimationFrame(render)
  }

  const size = { width: 0, height: 0 }
  const resize = () => {
    const { width, height } = host.getBoundingClientRect()
    if (!width || !height) return
    Object.assign(size, { width, height })
    renderer.setSize(width, height, false)
    camera.aspect = width / height
    const reserved = o.reserveRight?.(width) ?? 0
    // Slide the view rather than the camera, so the tower keeps its angle and only moves over.
    if (reserved > 0) camera.setViewOffset(width, height, reserved / 2, 0, width, height)
    else camera.clearViewOffset()
    camera.updateProjectionMatrix()
    requestRender()
  }
  const observer = new ResizeObserver(resize)
  observer.observe(host)

  // Picking: hover highlights a pod, a click that didn't drag selects it; a drag from a pod may carry it.
  const ray = new THREE.Raycaster()
  const pick = (e: PointerEvent | MouseEvent): TowerTarget | null => tower.targetOf(pointerHit(ray, camera, canvas, e, tower.pickables))
  const same = (a: TowerTarget | null, b: TowerTarget | null) => JSON.stringify(a) === JSON.stringify(b)
  let drag: { x: number, y: number, moved: boolean, pod: number | null, over: number | null } | null = null
  let hovered: TowerTarget | null = null
  const hover = (target: TowerTarget | null) => {
    if (same(target, hovered)) return
    hovered = target
    canvas.style.cursor = target === null ? 'grab' : 'pointer'
    o.onHover(target)
  }
  const onDown = (e: PointerEvent) => {
    const at = o.carryPods?.() ? pick(e) : null
    drag = { x: e.clientX, y: e.clientY, moved: false, pod: at?.kind === 'pod' ? at.slot : null, over: null }
    canvas.setPointerCapture?.(e.pointerId)
  }
  const onMove = (e: PointerEvent) => {
    if (drag && (e.buttons & 1 || e.pointerType === 'touch')) {
      const dx = e.clientX - drag.x
      const dy = e.clientY - drag.y
      if (drag.pod !== null) {
        if (!drag.moved && Math.abs(dx) + Math.abs(dy) <= CARRY_SLOP) return
        const lifted = !drag.moved
        drag.moved = true
        canvas.style.cursor = 'grabbing'
        const t = pick(e)
        const over = t?.kind === 'pod' && t.slot !== drag.pod ? t.slot : null
        if (lifted || over !== drag.over) {
          drag.over = over
          o.onCarry?.({ from: drag.pod, over })
        }
        return
      }
      if (Math.abs(dx) + Math.abs(dy) > TAP_SLOP) drag.moved = true
      if (drag.moved) {
        view.azimuth = clamp(view.azimuth - dx * 0.008, -VIEW.maxAzimuth, VIEW.maxAzimuth)
        view.elevation = clamp(view.elevation + dy * 0.005, VIEW.minElevation, VIEW.maxElevation)
        drag.x = e.clientX
        drag.y = e.clientY
        place()
        requestRender()
      }
      return
    }
    hover(pick(e))
  }
  const onUp = (e: PointerEvent) => {
    if (drag?.pod != null && drag.moved) {
      const { pod, over } = drag
      drag = null
      o.onCarry?.(null)
      if (over !== null) o.onDrop?.(pod, over)
      hover(pick(e))
      canvas.style.cursor = hovered === null ? 'grab' : 'pointer'
      return
    }
    if (drag && !drag.moved) {
      const target = pick(e)
      if (target) o.onSelect(target)
    }
    drag = null
  }
  const onCancel = () => {
    if (drag?.pod != null && drag.moved) o.onCarry?.(null)
    drag = null
  }
  // A carried pod holds the page still on touch, where a vertical drag would otherwise scroll it.
  const onTouch = (e: TouchEvent) => {
    if (drag?.pod != null) e.preventDefault()
  }
  const onLeave = () => {
    if (hovered !== null) {
      hovered = null
      o.onHover(null)
    }
  }
  // ⌘/Ctrl + wheel (and trackpad pinch) zooms; a plain wheel scrolls the page.
  const onWheel = (e: WheelEvent) => {
    if (!e.ctrlKey && !e.metaKey) return
    e.preventDefault()
    view.distance = clamp(view.distance * Math.exp(e.deltaY * 0.002), VIEW.minDistance, VIEW.maxDistance)
    place()
    requestRender()
  }
  const onDouble = () => {
    Object.assign(view, { azimuth: VIEW.azimuth, elevation: VIEW.elevation, distance: VIEW.distance })
    place()
    requestRender()
  }
  const lost = (e: Event) => {
    e.preventDefault()
    o.onFail()
  }
  const visibility = () => {
    if (!document.hidden) requestRender()
  }
  canvas.addEventListener('pointerdown', onDown)
  canvas.addEventListener('pointermove', onMove)
  canvas.addEventListener('pointerup', onUp)
  canvas.addEventListener('pointercancel', onCancel)
  canvas.addEventListener('touchstart', onTouch, { passive: false })
  canvas.addEventListener('touchmove', onTouch, { passive: false })
  canvas.addEventListener('pointerleave', onLeave)
  canvas.addEventListener('wheel', onWheel, { passive: false })
  canvas.addEventListener('dblclick', onDouble)
  canvas.addEventListener('webglcontextlost', lost)
  document.addEventListener('visibilitychange', visibility)
  const theme = new MutationObserver(() => {
    const light = isLight()
    tower.recolor(light ? LIGHT_PALETTE : DARK_PALETTE)
    room.recolor(light)
    requestRender()
  })
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  canvas.style.cursor = 'grab'
  const anchorAt = new THREE.Vector3()
  host.appendChild(canvas)
  resize()

  return {
    /** For tests: the scene and camera, to aim the pointer at a pod or part. */
    scene,
    camera,
    update(state: TowerState) {
      tower.update(state)
      requestRender()
    },
    /** Where a pod sits on the host, in pixels from its top left; null when it's off screen or there's no such slot. */
    anchor(slot: number): { x: number, y: number } | null {
      if (!tower.podAnchor(slot, anchorAt)) return null
      camera.updateMatrixWorld()
      anchorAt.project(camera)
      if (anchorAt.z > 1 || Math.abs(anchorAt.x) > 1 || Math.abs(anchorAt.y) > 1) return null
      return { x: (anchorAt.x + 1) / 2 * size.width, y: (1 - anchorAt.y) / 2 * size.height }
    },
    dispose() {
      cancelAnimationFrame(frame)
      observer.disconnect()
      theme.disconnect()
      document.removeEventListener('visibilitychange', visibility)
      canvas.removeEventListener('webglcontextlost', lost)
      tower.dispose()
      room.dispose()
      renderer.dispose()
      canvas.remove()
      delete host.dataset.ready
    },
  }
}

export type TowerMount = ReturnType<typeof mountTower>
