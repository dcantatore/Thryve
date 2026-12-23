// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buckets, cameraFailure, CamerasPage, failureHint, wiringHint } from '../CamerasPage'

const { data, capture, restart, invalidate } = vi.hoisted(() => ({
  data: new Map<string, unknown>(),
  capture: { calls: [] as unknown[], fail: new Set<string>() },
  restart: { calls: [] as unknown[], pending: false, last: null as { ok: boolean, detail: string, ts: string } | null },
  invalidate: vi.fn(),
}))

vi.mock('@tanstack/react-router', () => ({ Link: ({ to, hash, children, ...rest }: { to: string, hash?: string, children: unknown }) => <a href={hash ? `${to}#${hash}` : to} {...rest}>{children as string}</a> }))

vi.mock('@/src/utils/trpc', async () => {
  const { useState } = await import('react')
  return {
    apiBase: () => '',
    trpc: {
      useUtils: () => ({ camera: { invalidate }, alerts: { invalidate } }),
      // Unset in these tests: the unit hasn't answered, so the page keeps a Home's layout.
      unit: { get: { useQuery: () => ({ data: data.get('unit'), isLoading: data.get('unitLoading') === true }) } },
      camera: {
        list: { useQuery: (input: { camera: string }) => ({ data: data.get(`frames-${input.camera}`) }) },
        capture: { useMutation: (o?: { onSettled?: () => void }) => {
          const [error, setError] = useState<Error | null>(null)
          const run = (input: { camera: string }) => {
            capture.calls.push(input)
            const e = capture.fail.has(input.camera) ? new Error(`${input.camera} camera returned no usable image`) : null
            setError(e)
            o?.onSettled?.()
            return e
          }
          return {
            isPending: false,
            isError: !!error,
            error,
            submittedAt: Date.parse('2026-11-01T11:00:00Z'),
            mutate: (input: { camera: string }) => void run(input),
            mutateAsync: async (input: { camera: string }) => {
              const e = run(input)
              if (e) throw e
            },
          }
        } },
        restart: { useMutation: () => ({
          isPending: restart.pending,
          data: restart.last,
          mutateAsync: async (input: { camera: string }) => {
            restart.calls.push(input)
            const result = { ok: true, camera: input.camera, detail: `Restarted the ${input.camera} camera (usbdevfs_reset). Give it a few seconds, then capture again.`, ts: '2026-11-19T20:00:00Z' }
            restart.last = result
            return result
          },
        }) },
      },
      settings: { get: { useQuery: () => ({ data: data.get('settings') }) } },
      alerts: { list: { useQuery: () => ({ data: data.get('alerts') }) } },
      // Unset in most tests: hald hasn't reported, so the page shows both cameras.
      system: { info: { useQuery: () => ({ data: data.get('system'), isLoading: data.get('systemLoading') === true }) } },
    },
  }
})

const frame = (camera: 'upper' | 'lower', ts: string) => ({ id: `${camera}-${ts}`, camera, ts, path: `${camera}.jpg`, bytes: 40_000, url: `/api/captures/${camera}-${ts}.jpg` })
/** `unit.get` on a unit set up as a Studio 2.0. */
const STUDIO = { layout: { pods: 16, columns: 2, cameras: [{ name: 'upper', pods: [1, 16] }] }, model: { selected: 'studio_2', suggested: 'studio_2', suggestedWhy: '' } }

const alert = (detail: string, raisedAt = '2026-11-01T08:00:00Z', active = true) => ({ id: 1, kind: 'camera_missing', active, detail, raisedAt, clearedAt: null, acknowledgedAt: null, dismissedAt: null })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'))
  data.clear()
  capture.calls = []
  capture.fail.clear()
  restart.calls = []
  restart.pending = false
  restart.last = null
  invalidate.mockReset()
  // Newest first, as the API returns them.
  data.set('frames-upper', [frame('upper', '2026-11-01T10:00:00Z'), frame('upper', '2026-11-01T09:00:00Z'), frame('upper', '2026-10-28T09:00:00Z')])
  data.set('frames-lower', [frame('lower', '2026-11-01T07:00:00Z')])
  data.set('settings', { captureIntervalMin: 60 })
  data.set('alerts', [alert('lower camera returned 4 bytes')])
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('CamerasPage', () => {
  it('sums the last two days of frames under the timelapse interval', () => {
    render(<CamerasPage />)
    expect(screen.getByText('Timelapse every 60 min · 3 frames in the last 2 days')).toBeTruthy()
    cleanup()
    data.set('settings', { captureIntervalMin: 0 })
    data.set('frames-lower', [])
    render(<CamerasPage />)
    expect(screen.getByText('Timelapse off · 2 frames in the last 2 days')).toBeTruthy()
  })

  it('shows the latest frame and scrubs back through older ones', () => {
    render(<CamerasPage />)
    const upper = within(screen.getByTestId('camera-upper'))
    expect(upper.getByAltText('upper camera at 2026-11-01T10:00:00Z')).toBeTruthy()
    expect(upper.getByText(/2 h ago/)).toBeTruthy()
    expect(upper.getByText('drag to scrub')).toBeTruthy()
    fireEvent.change(upper.getByLabelText('Upper timelapse position'), { target: { value: '0' } })
    expect(upper.getByAltText('upper camera at 2026-10-28T09:00:00Z')).toBeTruthy()
    expect(upper.queryByTestId('failed-capture')).toBeNull()
  })

  it('replaces a failing camera\'s frame with why, and retries it', () => {
    render(<CamerasPage />)
    const lower = within(screen.getByTestId('camera-lower'))
    expect(lower.getByText('Lower camera is offline')).toBeTruthy()
    expect(lower.getByText('Last capture returned 4 bytes. Check its cable at the USB hub, then capture again or restart the camera.')).toBeTruthy()
    expect(lower.getByText(/offline · Last seen 5 h ago/)).toBeTruthy()
    expect(lower.getByText('latest capture failed')).toBeTruthy()
    expect(lower.getByTestId('failed-capture')).toBeTruthy()
    expect(lower.queryByRole('img')).toBeNull()
    fireEvent.click(lower.getByText('Retry'))
    expect(capture.calls).toEqual([{ camera: 'lower' }])
    expect(invalidate).toHaveBeenCalled()
  })

  it('captures both cameras in turn, carrying on past a failure', async () => {
    capture.fail.add('upper')
    data.set('alerts', [])
    render(<CamerasPage />)
    fireEvent.click(screen.getByText('Capture both'))
    await vi.waitFor(() => expect(capture.calls).toEqual([{ camera: 'upper' }, { camera: 'lower' }]))
    const upper = within(screen.getByTestId('camera-upper'))
    expect(upper.getByText('Last capture failed: upper camera returned no usable image. Check its cable at the USB hub, then capture again or restart the camera.')).toBeTruthy()
    expect(upper.getByText('Retry')).toBeTruthy()
  })

  it('shows both cameras when hald reports both, exactly as before it has reported', async () => {
    data.set('system', { system: { caps: { cameras: ['upper', 'lower'] } } })
    data.set('alerts', [])
    render(<CamerasPage />)
    expect(screen.getByTestId('camera-upper')).toBeTruthy()
    expect(screen.getByTestId('camera-lower')).toBeTruthy()
    expect(screen.getByText('Timelapse every 60 min · 3 frames in the last 2 days')).toBeTruthy()
    fireEvent.click(screen.getByText('Capture both'))
    await vi.waitFor(() => expect(capture.calls).toEqual([{ camera: 'upper' }, { camera: 'lower' }]))
  })

  it('shows only the camera a one-camera unit has, and captures only that one', async () => {
    data.set('system', { system: { caps: { cameras: ['upper'] } } })
    data.set('alerts', [])
    render(<CamerasPage />)
    expect(screen.getByTestId('camera-upper')).toBeTruthy()
    expect(screen.queryByTestId('camera-lower')).toBeNull()
    // The missing camera's old frames aren't counted either.
    expect(screen.getByText('Timelapse every 60 min · 2 frames in the last 2 days')).toBeTruthy()
    expect(screen.queryByText('Capture both')).toBeNull()
    fireEvent.click(screen.getByText('Capture'))
    await vi.waitFor(() => expect(capture.calls).toEqual([{ camera: 'upper' }]))
  })

  it('labels each camera with the pods it sees: a Home\'s halves, or all of a Studio\'s 16', () => {
    data.set('alerts', [])
    render(<CamerasPage />)
    expect(within(screen.getByTestId('camera-upper')).getByText('Upper · pods 1–15')).toBeTruthy()
    expect(within(screen.getByTestId('camera-lower')).getByText('Lower · pods 16–30')).toBeTruthy()
    cleanup()
    data.set('system', { system: { caps: { cameras: ['upper'] } } })
    data.set('unit', STUDIO)
    render(<CamerasPage />)
    expect(within(screen.getByTestId('camera-upper')).getByText('Upper · pods 1–16')).toBeTruthy()
  })

  it('on a Studio, points at the Pi for a camera\'s cable: it has no USB hub', () => {
    data.set('system', { system: { caps: { cameras: ['upper'] } } })
    data.set('unit', STUDIO)
    data.set('alerts', [alert('upper camera returned 4 bytes', '2026-11-01T11:00:00Z')])
    render(<CamerasPage />)
    const upper = within(screen.getByTestId('camera-upper'))
    expect(upper.getByText('Last capture returned 4 bytes. Check its cable at the Pi, then capture again or restart the camera.')).toBeTruthy()
    fireEvent.click(upper.getByText('Restart camera'))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText(/The camera is a USB module plugged straight into the Pi, not a second Raspberry Pi\./)).toBeTruthy()
    expect(dialog.queryByText(/hub/)).toBeNull()
  })

  it('shows no camera, and doesn\'t say there are none, while the unit\'s first answers are on their way', () => {
    data.set('alerts', [])
    // A slow unit: the layout, then what hald reports, arrive after the page has drawn.
    for (const waiting of ['unitLoading', 'systemLoading']) {
      data.set(waiting, true)
      render(<CamerasPage />)
      expect(screen.queryByTestId('camera-upper')).toBeNull()
      expect(screen.queryByTestId('camera-lower')).toBeNull()
      expect(screen.queryByTestId('no-cameras')).toBeNull()
      expect(screen.getByText('Capture').closest('button')?.disabled).toBe(true)
      cleanup()
      data.delete(waiting)
    }
    // Answered: a Studio's one camera, with no second one having flashed by.
    data.set('system', { system: { caps: { cameras: ['upper'] } } })
    data.set('unit', STUDIO)
    render(<CamerasPage />)
    expect(screen.getByTestId('camera-upper')).toBeTruthy()
    expect(screen.queryByTestId('camera-lower')).toBeNull()
  })

  it('says so when the unit has no cameras, and only then', () => {
    data.set('alerts', [])
    render(<CamerasPage />)
    // hald hasn't reported: both cameras, and nothing about there being none.
    expect(screen.queryByTestId('no-cameras')).toBeNull()
    cleanup()
    data.set('system', { system: { caps: { cameras: ['upper'] } } })
    render(<CamerasPage />)
    expect(screen.queryByTestId('no-cameras')).toBeNull()
    cleanup()
    data.set('system', { system: { caps: { cameras: [] } } })
    render(<CamerasPage />)
    const none = within(screen.getByTestId('no-cameras'))
    expect(none.getByText('No cameras on this unit')).toBeTruthy()
    expect(none.getByText(/Pick your Gardyn model under/)).toBeTruthy()
    expect(screen.queryByTestId('camera-upper')).toBeNull()
    expect(screen.queryByTestId('camera-lower')).toBeNull()
    // Nothing to capture, and old frames aren't counted.
    expect(screen.getByText('Capture').closest('button')?.disabled).toBe(true)
    expect(screen.getByText('Timelapse every 60 min · 0 frames in the last 2 days')).toBeTruthy()
    fireEvent.click(screen.getByText('Capture'))
    expect(capture.calls).toEqual([])
  })

  it('shows a still taller than it is wide whole, and fills the frame with any other as before', () => {
    data.set('alerts', [])
    render(<CamerasPage />)
    const upper = within(screen.getByTestId('camera-upper'))
    const still = upper.getByAltText<HTMLImageElement>('upper camera at 2026-11-01T10:00:00Z')
    const loads = (width: number, height: number) => {
      Object.defineProperty(still, 'naturalWidth', { value: width, configurable: true })
      Object.defineProperty(still, 'naturalHeight', { value: height, configurable: true })
      fireEvent.load(still)
    }
    // Before it has loaded, and for the stock 4:3 still, nothing changes.
    expect(still.className).toContain('object-cover')
    loads(1280, 960)
    expect(still.className).toContain('object-cover')
    expect(still.className).not.toContain('object-contain')
    // `rotate = 90` gives 960x1280: cropping that to the 4:3 frame would lose nearly half of it.
    loads(960, 1280)
    expect(still.className).toContain('object-contain')
    expect(still.className).not.toContain('object-cover')
    // Enlarged, it fits the window's height instead of its width.
    fireEvent.click(upper.getByLabelText('Enlarge'))
    const large = screen.getAllByAltText<HTMLImageElement>('upper camera at 2026-11-01T10:00:00Z').find(i => i !== still)
    expect(large?.className).toContain('max-h-[80vh]')
    expect(large?.className).not.toContain('w-full')
    // The lower camera, which never loaded an upright still, is left alone.
    expect(within(screen.getByTestId('camera-lower')).getByAltText('lower camera at 2026-11-01T07:00:00Z').className).toContain('object-cover')
  })

  it('plays a camera\'s timelapse at the chosen speed', async () => {
    const fetch = vi.fn(async () => new Response(new Uint8Array(2000), { headers: { 'content-type': 'image/jpeg' } }))
    vi.stubGlobal('fetch', fetch)
    let n = 0
    URL.createObjectURL = vi.fn(() => `blob:test/${n++}`)
    URL.revokeObjectURL = vi.fn()
    try {
      render(<CamerasPage />)
      const upper = within(screen.getByTestId('camera-upper'))
      expect(upper.getByText('3 / 3')).toBeTruthy()
      fireEvent.click(upper.getByLabelText('Upper playback speed'))
      expect(upper.getByText('10 fps')).toBeTruthy()
      fireEvent.click(upper.getByLabelText('Play upper timelapse'))
      expect(upper.getByText('Pause')).toBeTruthy()
      await waitFor(() => expect(upper.getByText('1 / 3')).toBeTruthy())
      expect((upper.getByAltText('upper camera at 2026-10-28T09:00:00Z') as HTMLImageElement).src).toMatch(/^blob:test\//)
      await waitFor(() => expect(upper.getByText('3 / 3')).toBeTruthy())
      await waitFor(() => expect(upper.getByLabelText('Play upper timelapse')).toBeTruthy())
      expect(fetch).toHaveBeenCalledTimes(3)
      // One frame is nothing to play.
      expect(within(screen.getByTestId('camera-lower')).queryByLabelText('Play lower timelapse')).toBeNull()
    }
    finally {
      vi.unstubAllGlobals()
    }
  })

  it('enlarges the frame and links to Analysis and the capture settings', () => {
    data.set('frames-lower', [])
    render(<CamerasPage />)
    expect(screen.getByText('Open Analysis →').getAttribute('href')).toBe('/analysis')
    expect(screen.getByText('Capture settings →').getAttribute('href')).toBe('/settings#cameras')
    expect(within(screen.getByTestId('camera-lower')).getAllByText('No frames yet').length).toBeGreaterThan(0)
    fireEvent.click(within(screen.getByTestId('camera-upper')).getByLabelText('Enlarge'))
    expect(screen.getByRole('dialog')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Close'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

it('confirms Restart camera and then calls the mutation', async () => {
  render(<CamerasPage />)
  const upper = within(screen.getByTestId('camera-upper'))
  fireEvent.click(upper.getByTestId('restart-upper'))
  const dialog = screen.getByRole('dialog')
  expect(dialog.textContent).toMatch(/does not reboot the Pi/)
  expect(dialog.textContent).toMatch(/not a second Raspberry Pi/)
  fireEvent.click(within(dialog).getByRole('button', { name: 'Restart camera' }))
  await waitFor(() => expect(restart.calls).toEqual([{ camera: 'upper' }]))
  expect(screen.queryByRole('dialog')).toBeNull()
})

describe('cameraFailure', () => {
  const latest = frame('lower', '2026-11-01T07:00:00Z')
  it('takes the alert that names this camera', () => {
    expect(cameraFailure('lower', latest, [alert('lower camera returned 4 bytes')], null)).toEqual({ ts: '2026-11-01T08:00:00Z', message: 'lower camera returned 4 bytes' })
    expect(cameraFailure('upper', latest, [alert('lower camera returned 4 bytes')], null)).toBeNull()
    expect(cameraFailure('lower', latest, [alert('lower camera returned 4 bytes', '2026-11-01T08:00:00Z', false)], null)).toBeNull()
    // Both cameras failing share the one alert, and hald's wording has a colon.
    expect(cameraFailure('lower', latest, [alert('upper camera: torn; lower camera: gone')], null)?.message).toBe('upper camera: torn; lower camera: gone')
  })
  it('clears once a newer frame lands', () => {
    expect(cameraFailure('lower', frame('lower', '2026-11-01T09:00:00Z'), [alert('lower camera returned 4 bytes')], null)).toBeNull()
  })
  it('uses this session\'s failure, keeping the alert\'s wording when there is one', () => {
    const local = { ts: '2026-11-01T11:00:00Z', message: 'lower camera returned no usable image' }
    expect(cameraFailure('lower', latest, [], local)).toEqual(local)
    expect(cameraFailure('lower', latest, [alert('lower camera returned 4 bytes')], local)).toEqual({ ts: local.ts, message: 'lower camera returned 4 bytes' })
    expect(cameraFailure('lower', undefined, [], local)).toEqual(local)
  })
})

describe('the cameras\' wiring', () => {
  it('is a hub on a Home, the Pi on a Studio, and left unsaid when the model doesn\'t tell', () => {
    expect(failureHint('hald timed out', true)).toBe(failureHint('hald timed out'))
    expect(failureHint('lower camera returned 4 bytes', false)).toBe('Last capture returned 4 bytes. Check its cable at the Pi, then capture again or restart the camera.')
    expect(failureHint('hald timed out', null)).toBe('Last capture failed: hald timed out. Check its USB cable, then capture again or restart the camera.')
    expect(wiringHint(true)).toBe('Both cameras are USB modules on a small hub, not a second Raspberry Pi. If the hub itself is missing, reseat the cable between the Pi and the hub, then restart the unit.')
    expect(wiringHint(false)).toMatch(/plugged straight into the Pi/)
    expect(wiringHint(null)).not.toMatch(/hub|Both/)
  })
})

describe('failureHint', () => {
  it('names the byte count when the camera sent a stub', () => {
    expect(failureHint('lower camera returned 4 bytes')).toBe('Last capture returned 4 bytes. Check its cable at the USB hub, then capture again or restart the camera.')
    expect(failureHint('hald timed out')).toBe('Last capture failed: hald timed out. Check its cable at the USB hub, then capture again or restart the camera.')
  })
})

describe('buckets', () => {
  it('keeps one bar per frame up to the cap, then groups', () => {
    expect(buckets(3)).toEqual([[0, 0], [1, 1], [2, 2]])
    expect(buckets(0)).toEqual([])
    const grouped = buckets(200, 48)
    expect(grouped).toHaveLength(48)
    expect(grouped[0]?.[0]).toBe(0)
    expect(grouped.at(-1)?.[1]).toBe(199)
  })
})
