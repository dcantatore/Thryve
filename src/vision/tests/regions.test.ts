import { describe, expect, it } from 'vitest'
import { cameraOf, cameraSlots, clampRegion, DEFAULT_REGIONS, defaultRegions, HOME_VIEWS, podRegions, REF, REFERENCE_CUPS, toPixels, type Camera, type PodViews } from '../regions'

const inside = (x: number, y: number, r: { x: number, y: number, w: number, h: number }) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h

describe('pod regions (#143)', () => {
  it('numbers each camera\'s pods across then down', () => {
    expect(cameraSlots('upper')).toEqual(Array.from({ length: 15 }, (_, i) => i + 1))
    expect(cameraSlots('lower')).toEqual(Array.from({ length: 15 }, (_, i) => i + 16))
    expect([cameraOf(1), cameraOf(15), cameraOf(16), cameraOf(30), cameraOf(0), cameraOf(31)]).toEqual(['upper', 'upper', 'lower', 'lower', null, null])
  })

  it('puts each cup on the reference stills inside its own box, and in no other box\'s middle', () => {
    for (const camera of ['upper', 'lower'] as Camera[]) {
      const boxes = DEFAULT_REGIONS[camera]
      expect(Object.keys(boxes).map(Number)).toEqual(cameraSlots(camera))
      REFERENCE_CUPS[camera].forEach(([px, py], i) => {
        const slot = cameraSlots(camera)[i] as number
        const [x, y] = [px / REF.width, py / REF.height]
        const own = boxes[slot]
        if (!own) throw new Error(`no box for ${slot}`)
        // Slot 28's cup is below the lower frame; its box sits at the edge, clamped up.
        if (slot !== 28) expect(inside(x, y, own), `${camera} pod ${slot}`).toBe(true)
        expect(inside(x, y, { x: own.x + own.w / 3, y: own.y + own.h / 3, w: own.w / 3, h: own.h / 3 }) || slot === 28).toBe(true)
        for (const [other, r] of Object.entries(boxes)) {
          if (Number(other) === slot) continue
          expect(inside(x, y, { x: r.x + r.w / 3, y: r.y + r.h / 3, w: r.w / 3, h: r.h / 3 }), `${camera} pod ${slot} in ${other}'s middle`).toBe(false)
        }
      })
      for (const r of Object.values(boxes)) {
        expect(r.x >= 0 && r.y >= 0 && r.x + r.w <= 1.00001 && r.y + r.h <= 1.00001).toBe(true)
      }
    }
  })

  it('takes the owner\'s boxes where they moved one and the defaults elsewhere', () => {
    const moved = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }
    const upper = podRegions('upper', { upper: { 4: moved } })
    expect(upper[4]).toEqual(moved)
    expect(upper[5]).toEqual(DEFAULT_REGIONS.upper[5])
    expect(podRegions('lower', { upper: { 4: moved } })).toEqual(DEFAULT_REGIONS.lower)
    expect(podRegions('lower', null)).toEqual(DEFAULT_REGIONS.lower)
  })

  it('leaves out the boxes the owner removed', () => {
    const lower = podRegions('lower', { lower: { 28: null } })
    expect(Object.keys(lower).map(Number)).toEqual(cameraSlots('lower').filter(s => s !== 28))
    expect(lower[27]).toEqual(DEFAULT_REGIONS.lower[27])
  })

  it('keeps boxes inside the frame and scales them to pixels', () => {
    expect(clampRegion({ x: -0.2, y: 0.95, w: 0.3, h: 0.1 })).toEqual({ x: 0, y: 0.9, w: 0.3, h: 0.1 })
    expect(clampRegion({ x: 0.5, y: 0.5, w: 0, h: 2 })).toEqual({ x: 0.5, y: 0, w: 0.01, h: 1 })
    expect(toPixels({ 3: { x: 0.25, y: 0.5, w: 0.5, h: 0.25 } }, 1280, 960)).toEqual({ 3: { x: 320, y: 480, w: 640, h: 240 } })
  })
})

describe('pod regions on a unit that isn\'t a Home', () => {
  const STUDIO: PodViews = { columns: 2, pods: { upper: [1, 16] } }

  it('a Home\'s views are the default everywhere, with the boxes measured on one', () => {
    expect(cameraSlots('upper', HOME_VIEWS)).toEqual(cameraSlots('upper'))
    expect(defaultRegions('upper')).toBe(DEFAULT_REGIONS.upper)
    expect(defaultRegions('lower', HOME_VIEWS)).toBe(DEFAULT_REGIONS.lower)
    expect(podRegions('lower', null, HOME_VIEWS)).toEqual(podRegions('lower'))
  })

  it('a Studio\'s one camera sees all 16 pods and its lower camera none', () => {
    expect(cameraSlots('upper', STUDIO)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1))
    expect(cameraSlots('lower', STUDIO)).toEqual([])
    expect([cameraOf(1, STUDIO), cameraOf(16, STUDIO), cameraOf(17, STUDIO), cameraOf(0, STUDIO)]).toEqual(['upper', 'upper', null, null])
    expect(podRegions('lower', null, STUDIO)).toEqual({})
    expect(defaultRegions('lower', STUDIO)).toEqual({})
  })

  it('lays unmeasured pods out on a grid of the tower\'s columns, across then down, apart and inside the frame', () => {
    const boxes = defaultRegions('upper', STUDIO)
    expect(Object.keys(boxes).map(Number)).toEqual(cameraSlots('upper', STUDIO))
    const centre = (slot: number) => {
      const r = boxes[slot]
      if (!r) throw new Error(`no box for ${slot}`)
      return [r.x + r.w / 2, r.y + r.h / 2] as const
    }
    // Two columns: odd slots on the left, even on the right, a row apart every two.
    expect(centre(1)[0]).toBeCloseTo(0.25)
    expect(centre(2)[0]).toBeCloseTo(0.75)
    expect(centre(1)[1]).toBeCloseTo(centre(2)[1])
    expect(centre(3)[1]).toBeGreaterThan(centre(1)[1])
    expect(centre(16)).toEqual([expect.closeTo(0.75), expect.closeTo(15 / 16)])
    const all = Object.values(boxes)
    for (const r of all) {
      expect(r.x >= 0 && r.y >= 0 && r.x + r.w <= 1 && r.y + r.h <= 1).toBe(true)
      expect(all.filter(o => o !== r).every(o => o.x >= r.x + r.w || r.x >= o.x + o.w || o.y >= r.y + r.h || r.y >= o.y + o.h)).toBe(true)
    }
    // Not a Home's boxes: nothing was measured on this frame.
    expect(boxes[1]).not.toEqual(DEFAULT_REGIONS.upper[1])
  })

  it('a Home seen by one camera, or on other columns, has no measured boxes to borrow', () => {
    const one: PodViews = { columns: 3, pods: { upper: [1, 30] } }
    expect(Object.keys(defaultRegions('upper', one))).toHaveLength(30)
    expect(defaultRegions('upper', one)[1]).not.toEqual(DEFAULT_REGIONS.upper[1])
    expect(defaultRegions('upper', { columns: 2, pods: HOME_VIEWS.pods })[1]).not.toEqual(DEFAULT_REGIONS.upper[1])
  })

  it('keeps the owner\'s boxes and removals on the pods the camera sees, and ignores any for pods it doesn\'t', () => {
    const own = { upper: { 16: { x: 0.1, y: 0.2, w: 0.3, h: 0.25 }, 2: null, 22: { x: 0, y: 0, w: 0.1, h: 0.1 } } }
    const boxes = podRegions('upper', own, STUDIO)
    expect(boxes[16]).toEqual({ x: 0.1, y: 0.2, w: 0.3, h: 0.25 })
    expect(boxes[2]).toBeUndefined()
    expect(boxes[22]).toBeUndefined()
    expect(boxes[1]).toEqual(defaultRegions('upper', STUDIO)[1])
    expect(Object.keys(boxes)).toHaveLength(15)
  })
})
