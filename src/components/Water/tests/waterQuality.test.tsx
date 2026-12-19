// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { topOffLine, WaterQuality } from '../WaterQuality'

const { data } = vi.hoisted(() => ({ data: new Map<string, unknown>() }))
vi.mock('@/src/utils/trpc', () => ({
  trpc: {
    devices: { list: { useQuery: () => ({ data: data.get('devices') }) } },
    externalSources: { list: { useQuery: () => ({ data: data.get('sources') }) } },
    tank: { topOff: { useQuery: () => ({ data: data.get('topOff') }) } },
  },
}))
vi.mock('@/src/components/Sensors/WaterQualityHistory', () => ({
  WaterQualityHistory: ({ ids, hours }: { ids: string[], hours: number }) => <div data-testid="history">{`${ids.join(',')} over ${hours}h`}</div>,
}))

afterEach(() => {
  cleanup()
  data.clear()
})

const box = (sensors: string[], revokedAt: string | null = null) => ({ revokedAt, sensors })

describe('WaterQuality', () => {
  it('charts what an external source has posted, over a day to begin with', () => {
    data.set('devices', { sensors: [], addable: [] })
    data.set('sources', [box(['ph', 'ec'])])
    render(<WaterQuality />)
    expect(screen.getByRole('heading', { name: 'Water quality' })).toBeTruthy()
    expect(screen.getByTestId('history').textContent).toBe('ph,ec over 24h')
    fireEvent.click(screen.getByRole('tab', { name: '7d' }))
    expect(screen.getByTestId('history').textContent).toBe('ph,ec over 168h')
  })

  it('says a top-off was detected and is settling, then where it settled, and nothing without one', () => {
    data.set('devices', { sensors: [], addable: [] })
    data.set('sources', [box(['ph', 'ec'])])
    const { rerender } = render(<WaterQuality />)
    expect(screen.queryByTestId('top-off')).toBeNull()
    const now = new Date()
    const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 2).toISOString()
    const settledAt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 14).toISOString()
    data.set('topOff', { at, before: 3.07, after: 2.5, settledAt: null })
    rerender(<WaterQuality />)
    expect(screen.getByTestId('top-off').textContent).toBe('Top-off detected, settling. Today 00:02: EC 3.07 → 2.50 mS/cm so far. No trend or alert is taken from pH or EC until the tank has mixed.')
    data.set('topOff', { at, before: 3.07, after: 2.52, settledAt })
    rerender(<WaterQuality />)
    expect(screen.getByTestId('top-off').textContent).toBe('Top-off detected. Today 00:02: EC 3.07 → 2.52 mS/cm, settled by Today 00:14. Trends and averages of pH and EC count from there.')
    expect(topOffLine({ at, before: 1, after: 0.9, settledAt: null }, now)).toMatch(/^Top-off detected, settling\. Today 00:02: EC 1\.00 → 0\.90 mS\/cm so far\./)
  })

  it('keeps the chart of a source that was revoked, and charts only what was posted', () => {
    data.set('devices', { sensors: [], addable: [] })
    data.set('sources', [box(['ec'], '2026-12-18T00:00:00.000Z')])
    render(<WaterQuality />)
    expect(screen.getByTestId('history').textContent).toBe('ec over 24h')
  })

  it('leaves a quantity to the unit\'s own probe once one is fitted and working', () => {
    data.set('devices', { sensors: [{ status: 'ready', ids: ['ph'] }, { status: 'absent', ids: ['ec'] }], addable: [] })
    data.set('sources', [box(['ph', 'ec'])])
    render(<WaterQuality />)
    expect(screen.getByTestId('history').textContent).toBe('ec over 24h')
  })

  it('shows nothing with no source, with none posting pH or EC, or before the devices are known', () => {
    data.set('devices', { sensors: [], addable: [] })
    const { container, rerender } = render(<WaterQuality />)
    expect(container.innerHTML).toBe('')
    data.set('sources', [box(['water_temp'])])
    rerender(<WaterQuality />)
    expect(container.innerHTML).toBe('')
    data.delete('devices')
    data.set('sources', [box(['ph'])])
    rerender(<WaterQuality />)
    expect(container.innerHTML).toBe('')
  })
})
