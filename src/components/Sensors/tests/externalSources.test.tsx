// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fmtStamp } from '@/src/lib/timeAgo'
import { calibratedOn, EXTERNAL_DOCS, ExternalSources, type Source, sourceState } from '../ExternalSources'

const NOW = Date.parse('2026-12-18T12:00:00Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()

// As in sensors.test.tsx: the hooks' shape only. Each test sets what a mutation returns and whether it failed.
const { mutations, mutationError, invalidate, pending, reset, answer, useMutation } = vi.hoisted(() => {
  const mutations = { create: vi.fn(), rename: vi.fn(), revoke: vi.fn() }
  const mutationError = { current: null as (Error & { data?: { code: string } }) | null }
  const pending = { current: false }
  const invalidate = vi.fn()
  const reset = vi.fn()
  /** The unit's answer to a mutation that returned nothing when it was made: it arrives later. */
  const answer: Partial<Record<keyof typeof mutations, (r: unknown) => void>> = {}
  const useMutation = (name: keyof typeof mutations) => (opts?: { onSuccess?: (r: never) => void }) => {
    answer[name] = r => opts?.onSuccess?.(r as never)
    return {
      isPending: pending.current,
      error: mutationError.current,
      reset: () => reset(name),
      mutate: (input: unknown) => {
        const r = mutations[name](input) as never
        if (r !== undefined) opts?.onSuccess?.(r)
      },
    }
  }
  return { mutations, mutationError, invalidate, pending, reset, answer, useMutation }
})

vi.mock('@/src/utils/trpc', () => ({
  trpc: {
    useUtils: () => ({ externalSources: { invalidate }, sensors: { invalidate } }),
    // The unit's clock and this browser's agree.
    system: { healthcheck: { useQuery: () => ({ data: undefined, dataUpdatedAt: 0 }) } },
    externalSources: { create: { useMutation: useMutation('create') }, rename: { useMutation: useMutation('rename') }, revoke: { useMutation: useMutation('revoke') } },
  },
}))

const TOKEN = `spsrc_${'ab12'.repeat(10)}`
const base: Source = { id: 1, name: 'Tank probe', createdAt: ago(86_400_000), revokedAt: null, lastPostAt: null, sensors: [], model: null, intervalS: null, freshS: 180, calibrated: {}, boost: null }
const posting: Source = { ...base, lastPostAt: ago(8_000), sensors: ['ec', 'ph'], model: 'seedypod-sensors 0.1', intervalS: 60, calibrated: { ec: '2025-11-02T09:10:00Z', ph: '2026-12-15T09:00:00Z' } }
const quiet: Source = { ...base, id: 2, name: 'Greenhouse', lastPostAt: ago(3_600_000), sensors: ['water_temp'] }
const revoked: Source = { ...posting, id: 3, name: 'Old probe', revokedAt: ago(3 * 86_400_000) }
const copy = vi.fn((text: string) => (text ? Promise.resolve() : Promise.reject(new Error('denied'))))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  mutationError.current = null
  pending.current = false
  for (const m of Object.values(mutations)) m.mockReset()
  invalidate.mockReset()
  reset.mockReset()
  copy.mockClear()
  vi.stubGlobal('navigator', { clipboard: { writeText: copy } })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const dialog = () => screen.getByRole('dialog')
const nameField = () => within(dialog()).getByRole('textbox') as HTMLInputElement
const submit = () => fireEvent.submit(dialog().querySelector('form') as HTMLFormElement)

describe('sourceState', () => {
  it('is revoked before anything else, however lately it posted', () => {
    expect(sourceState(revoked, NOW)).toEqual({ kind: 'revoked', text: 'revoked 3 d ago' })
  })
  it('says a source hasn\'t posted yet', () => {
    expect(sourceState(base, NOW)).toEqual({ kind: 'never', text: 'never posted' })
  })
  it('is posting while its last post is younger than its readings stay current, and quiet from then', () => {
    expect(sourceState(posting, NOW)).toEqual({ kind: 'posting', text: 'posting · 8s ago' })
    expect(sourceState({ ...base, lastPostAt: ago(179_000) }, NOW).kind).toBe('posting')
    const at = ago(180_000)
    expect(sourceState({ ...base, lastPostAt: at }, NOW)).toEqual({ kind: 'quiet', text: `quiet since ${fmtStamp(at)}` })
    // A slower source gets longer.
    expect(sourceState({ ...base, lastPostAt: at, freshS: 900 }, NOW).kind).toBe('posting')
  })
})

describe('calibratedOn', () => {
  it('gives the day, with the year only when it isn\'t this one', () => {
    expect(calibratedOn('2026-12-15T09:00:00Z', NOW)).not.toContain('2026')
    expect(calibratedOn('2026-12-15T09:00:00Z', NOW)).toContain('15')
    expect(calibratedOn('2025-11-02T09:10:00Z', NOW)).toContain('2025')
  })
})

describe('ExternalSources', () => {
  it('explains what a source is and points at the docs when there is none', () => {
    render(<ExternalSources sources={[]} current={{}} />)
    expect(screen.getByText(/An external source is a device off the unit/)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'How a device posts readings' }).getAttribute('href')).toBe(EXTERNAL_DOCS)
    expect(screen.getByRole('button', { name: 'Add source' })).toBeTruthy()
  })

  it('waits for the list before offering anything, and says when it can\'t be loaded', () => {
    render(<ExternalSources sources={undefined} current={{}} error="fetch failed" />)
    expect(screen.getByText('Couldn\'t load the external sources: fetch failed')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add source' })).toBeNull()
    expect(screen.queryByText(/An external source is/)).toBeNull()
  })

  it('says where a source is told of pump runs, and when the last message didn\'t arrive', () => {
    render(<ExternalSources sources={[{ ...posting, boost: { at: '192.168.2.19:80', problem: null } }, { ...quiet, boost: { at: '192.168.2.40:8080', problem: 'no answer in 3 s' } }]} current={{}} />)
    expect(within(screen.getByTestId('source-1')).getByText('Told when the pump runs, at 192.168.2.19:80')).toBeTruthy()
    expect(within(screen.getByTestId('source-2')).getByText('Told when the pump runs, at 192.168.2.40:8080 · last time it didn\'t answer: no answer in 3 s')).toBeTruthy()
  })

  it('lists each source with its state, what it provides, its model and its calibration days', () => {
    render(<ExternalSources sources={[posting, quiet, { ...base, id: 4, name: 'New box' }]} current={{ ph: { ts: ago(8_000), value: 6.12, unit: 'pH', quality: 'good' } }} />)
    const row = within(screen.getByTestId('source-1'))
    expect(row.getByText('Tank probe')).toBeTruthy()
    expect(row.getByText('seedypod-sensors 0.1 · every 60 s')).toBeTruthy()
    // In the contract's order, with the reading for those on screen from it.
    expect(row.getByText('pH 6.12 · EC')).toBeTruthy()
    expect(row.getByText(`Calibrated: pH ${calibratedOn('2026-12-15T09:00:00Z', NOW)} · EC ${calibratedOn('2025-11-02T09:10:00Z', NOW)}`)).toBeTruthy()
    expect(row.getByText('posting · 8s ago').className).toContain('text-pod-ok')
    expect(row.queryByText(/Told when the pump runs/)).toBeNull()
    const second = within(screen.getByTestId('source-2'))
    expect(second.getByText('Water temp')).toBeTruthy()
    expect(second.getByText(/^quiet since /).className).toContain('text-pod-attention')
    expect(second.queryByText(/Calibrated/)).toBeNull()
    expect(within(screen.getByTestId('source-4')).getByText('never posted').className).toContain('text-fg-3')
    expect(screen.queryByText(/An external source is/)).toBeNull()
    expect(screen.getByText(/these probes are calibrated on their device/)).toBeTruthy()
  })

  it('says when a source posts but none of its readings were taken', () => {
    render(<ExternalSources sources={[{ ...base, lastPostAt: ago(5_000) }]} current={{}} />)
    expect(screen.getByText('No reading taken from it yet')).toBeTruthy()
  })

  it('keeps revoked sources apart, without their actions or readings', () => {
    render(<ExternalSources sources={[revoked]} current={{ ph: { ts: ago(1_000), value: 6.5, unit: 'pH', quality: 'good' } }} />)
    // None live: the explanation still shows.
    expect(screen.getByText(/An external source is/)).toBeTruthy()
    expect(screen.getByText('Revoked (1)')).toBeTruthy()
    const row = within(screen.getByTestId('source-3'))
    expect(row.getByText('revoked 3 d ago')).toBeTruthy()
    expect(row.getByText('pH · EC')).toBeTruthy()
    expect(row.queryByRole('button')).toBeNull()
  })

  it('adds a source and shows its token once, with the address to post to', () => {
    mutations.create.mockReturnValue({ source: { ...base, name: 'Tank probe' }, token: TOKEN })
    render(<ExternalSources sources={[]} current={{}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add source' }))
    const add = within(dialog()).getByRole('button', { name: 'Add and show token' }) as HTMLButtonElement
    expect(within(dialog()).getByRole('link', { name: 'How external sources work' }).getAttribute('href')).toBe(`${EXTERNAL_DOCS}#how-it-works`)
    expect(add.disabled).toBe(true)
    fireEvent.change(nameField(), { target: { value: '   ' } })
    submit()
    expect(mutations.create).not.toHaveBeenCalled()
    fireEvent.change(nameField(), { target: { value: '  Tank probe ' } })
    expect(add.disabled).toBe(false)
    expect(add.getAttribute('form')).toBe((dialog().querySelector('form') as HTMLFormElement).id)
    submit()
    expect(mutations.create).toHaveBeenCalledWith({ name: 'Tank probe' })
    expect(invalidate).toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Token for Tank probe' })).toBeTruthy()
    expect(screen.getByTestId('source-token').textContent).toBe(TOKEN)
    expect(screen.getByTestId('source-url').textContent).toBe(`${window.location.origin}/api/readings`)
    expect(screen.getByText('The token is shown only now.')).toBeTruthy()
  })

  it('asks before closing a token that wasn\'t copied, and closes one that was', async () => {
    mutations.create.mockReturnValue({ source: base, token: TOKEN })
    render(<ExternalSources sources={[]} current={{}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add source' }))
    fireEvent.change(nameField(), { target: { value: 'Tank probe' } })
    submit()
    // Escape, the X and Done all ask first.
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByText(/Saved the token\? It can't be shown again/)).toBeTruthy()
    expect(within(dialog()).queryByRole('button', { name: 'Done' })).toBeNull()
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Back' }))
    expect(screen.queryByText(/Saved the token/)).toBeNull()
    expect(screen.getByTestId('source-token').textContent).toBe(TOKEN)
    // Copying the address isn't copying the token.
    const [copyUrl, copyToken] = within(dialog()).getAllByRole('button', { name: 'Copy' }) as [HTMLElement, HTMLElement]
    // The clipboard answers a tick later.
    await act(async () => fireEvent.click(copyUrl))
    expect(within(dialog()).getAllByRole('button', { name: 'Copied' })).toHaveLength(1)
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Done' }))
    expect(screen.getByText(/Saved the token/)).toBeTruthy()
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Back' }))
    await act(async () => fireEvent.click(copyToken))
    expect(copy).toHaveBeenLastCalledWith(TOKEN)
    expect(within(dialog()).getAllByRole('button', { name: 'Copied' })).toHaveLength(2)
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Done' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('takes a selection copied by hand as copied, and closes on the say-so without it', () => {
    // Over plain http the browser offers no clipboard, so there is no Copy button.
    vi.stubGlobal('navigator', {})
    mutations.create.mockReturnValue({ source: base, token: TOKEN })
    render(<ExternalSources sources={[]} current={{}} />)
    const open = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add source' }))
      fireEvent.change(nameField(), { target: { value: 'Tank probe' } })
      submit()
    }
    open()
    expect(within(dialog()).queryByRole('button', { name: 'Copy' })).toBeNull()
    fireEvent.copy(screen.getByTestId('source-url'))
    // The X asks; the warning's own Close closes.
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Close' }))
    fireEvent.click(within(dialog()).getAllByRole('button', { name: 'Close' }).at(-1) as HTMLElement)
    expect(screen.queryByRole('dialog')).toBeNull()
    open()
    fireEvent.copy(screen.getByTestId('source-token'))
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Done' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('leaves the button as it was when the browser refuses the copy', async () => {
    mutations.create.mockReturnValue({ source: base, token: '' })
    render(<ExternalSources sources={[]} current={{}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add source' }))
    fireEvent.change(nameField(), { target: { value: 'Tank probe' } })
    submit()
    await act(async () => fireEvent.click(within(dialog()).getAllByRole('button', { name: 'Copy' })[1] as HTMLElement))
    expect(within(dialog()).getAllByRole('button', { name: 'Copy' })).toHaveLength(2)
  })

  it('shows a name another source has at the field, and other refusals as they come', () => {
    mutationError.current = Object.assign(new Error('another external source is called Tank probe'), { data: { code: 'CONFLICT' } })
    render(<ExternalSources sources={[posting]} current={{}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add source' }))
    fireEvent.change(nameField(), { target: { value: 'tank probe ' } })
    expect(screen.getByText('Another source is already called tank probe. Pick a different name.')).toBeTruthy()
    expect(nameField().getAttribute('aria-invalid')).toBe('true')
    expect(screen.queryByText(/What the device is/)).toBeNull()
    cleanup()
    mutationError.current = new Error('Failed to fetch')
    render(<ExternalSources sources={[posting]} current={{}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add source' }))
    expect(screen.getByText('Failed to fetch')).toBeTruthy()
  })

  it('says it is working while a source is being made', () => {
    pending.current = true
    render(<ExternalSources sources={[posting]} current={{}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add source' }))
    fireEvent.change(nameField(), { target: { value: 'Another' } })
    expect((within(dialog()).getByRole('button', { name: 'Adding…' }) as HTMLButtonElement).disabled).toBe(true)
    submit()
    expect(mutations.create).not.toHaveBeenCalled()
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows the token of a source whose dialog was closed while it was being made', () => {
    const { rerender } = render(<ExternalSources sources={[]} current={{}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add source' }))
    fireEvent.change(nameField(), { target: { value: 'Tank probe' } })
    submit()
    expect(mutations.create).toHaveBeenCalledWith({ name: 'Tank probe' })
    pending.current = true
    rerender(<ExternalSources sources={[]} current={{}} />)
    // Escape, the backdrop and Cancel all close it; the unit makes the source all the same.
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => answer.create?.({ source: { ...base, name: 'Tank probe' }, token: TOKEN }))
    expect(screen.getByRole('dialog', { name: 'Token for Tank probe' })).toBeTruthy()
    expect(screen.getByTestId('source-token').textContent).toBe(TOKEN)
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(invalidate).toHaveBeenCalled()
  })

  it('makes one source at a time: a name changed while one is on its way doesn\'t free the button', () => {
    pending.current = true
    render(<ExternalSources sources={[posting]} current={{}} />)
    // Opening the dialog again leaves the request that is on its way alone.
    fireEvent.click(screen.getByRole('button', { name: 'Add source' }))
    fireEvent.change(nameField(), { target: { value: 'Another' } })
    fireEvent.change(nameField(), { target: { value: 'Another one' } })
    expect(reset).not.toHaveBeenCalled()
    expect((within(dialog()).getByRole('button', { name: 'Adding…' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(within(screen.getByTestId('source-1')).getByRole('button', { name: 'Rename' }))
    fireEvent.change(nameField(), { target: { value: 'Reservoir' } })
    expect(reset).not.toHaveBeenCalled()
    expect((within(dialog()).getByRole('button', { name: 'Saving…' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('clears a refusal when the name changes, and what the last try left when the dialog opens again', () => {
    render(<ExternalSources sources={[posting]} current={{}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add source' }))
    expect(reset.mock.calls).toEqual([['create']])
    fireEvent.change(nameField(), { target: { value: 'Another' } })
    expect(reset.mock.calls).toEqual([['create']])
    cleanup()
    reset.mockReset()
    mutationError.current = Object.assign(new Error('another external source is called Greenhouse'), { data: { code: 'CONFLICT' } })
    render(<ExternalSources sources={[posting]} current={{}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add source' }))
    fireEvent.change(nameField(), { target: { value: 'Greenhouse 2' } })
    expect(reset.mock.calls).toEqual([['create'], ['create']])
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(within(screen.getByTestId('source-1')).getByRole('button', { name: 'Rename' }))
    fireEvent.change(nameField(), { target: { value: 'Greenhouse 3' } })
    expect(reset.mock.calls).toEqual([['create'], ['create'], ['rename']])
  })

  it('renames a source, once the name has changed', () => {
    mutations.rename.mockReturnValue({ ...posting, name: 'Reservoir probe' })
    render(<ExternalSources sources={[posting]} current={{}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    expect(screen.getByRole('dialog', { name: 'Rename Tank probe' })).toBeTruthy()
    expect(nameField().value).toBe('Tank probe')
    const save = within(dialog()).getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    submit()
    fireEvent.change(nameField(), { target: { value: '' } })
    expect(save.disabled).toBe(true)
    fireEvent.change(nameField(), { target: { value: ' Reservoir probe ' } })
    submit()
    expect(mutations.rename).toHaveBeenCalledTimes(1)
    expect(mutations.rename).toHaveBeenCalledWith({ id: 1, name: 'Reservoir probe' })
    expect(invalidate).toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows a refused rename at the field and keeps the dialog', () => {
    mutationError.current = Object.assign(new Error('another external source is called Greenhouse'), { data: { code: 'CONFLICT' } })
    pending.current = true
    render(<ExternalSources sources={[posting, quiet]} current={{}} />)
    fireEvent.click(within(screen.getByTestId('source-1')).getByRole('button', { name: 'Rename' }))
    fireEvent.change(nameField(), { target: { value: 'Greenhouse' } })
    expect(screen.getByText('Another source is already called Greenhouse. Pick a different name.')).toBeTruthy()
    expect((within(dialog()).getByRole('button', { name: 'Saving…' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('revokes a source only after saying what that does', () => {
    mutations.revoke.mockReturnValue({ ...posting, revokedAt: ago(0) })
    render(<ExternalSources sources={[posting]} current={{}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))
    expect(screen.getByRole('dialog', { name: 'Revoke Tank probe?' })).toBeTruthy()
    expect(screen.getByText(/Its readings stop counting at once, and the device is refused \(401\) from its next post\. Past history is kept\./)).toBeTruthy()
    expect(mutations.revoke).not.toHaveBeenCalled()
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mutations.revoke).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Revoke' }))
    expect(mutations.revoke).toHaveBeenCalledWith({ id: 1 })
    // The sources and the sensors it took with it.
    expect(invalidate).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows why a revoke failed and waits while one runs', () => {
    mutationError.current = new Error('no external source 1')
    pending.current = true
    render(<ExternalSources sources={[posting]} current={{}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))
    expect(screen.getByText('no external source 1')).toBeTruthy()
    expect((within(dialog()).getByRole('button', { name: 'Revoking…' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
