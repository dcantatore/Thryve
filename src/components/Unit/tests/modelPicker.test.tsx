// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ModelRow } from '@/src/components/Settings/ModelRow'
import { Welcome } from '@/src/components/Welcome/Welcome'
import { setUnitSystem } from '@/src/lib/units'
import { layoutOf } from '@/src/unit/layout'
import { UNIT_PROFILES } from '@/src/unit/models'
import type { UnitView } from '@/src/unit/service'
import { camerasText, MODEL_REQUEST_URL, setupText } from '../ModelPicker'

const { state } = vi.hoisted(() => ({
  state: { unit: undefined as unknown, setModel: [] as unknown[], update: [] as unknown[], fail: null as string | null, invalidated: [] as string[], order: [] as string[] },
}))

vi.mock('@/src/components/Backup/RestorePanel', () => ({ RestorePanel: () => null, RestoreProgress: () => null }))

vi.mock('@/src/utils/trpc', async () => {
  const { useState } = await import('react')
  const invalidate = (name: string) => ({ invalidate: async () => void state.invalidated.push(name) })
  return {
    apiBase: () => '',
    trpc: {
      useUtils: () => ({ unit: invalidate('unit'), settings: invalidate('settings'), grow: invalidate('grow'), vision: invalidate('vision'), system: invalidate('system'), camera: invalidate('camera'), homekit: invalidate('homekit') }),
      unit: {
        get: { useQuery: () => ({ data: state.unit }) },
        setModel: { useMutation: (o?: { onSuccess?: () => unknown }) => {
          const [error, setError] = useState<Error | null>(null)
          return {
            isPending: false,
            error,
            reset: () => setError(null),
            mutateAsync: async (input: unknown) => {
              state.setModel.push(input)
              state.order.push('setModel')
              if (state.fail) {
                const e = new Error(state.fail)
                setError(e)
                throw e
              }
              await o?.onSuccess?.()
            },
          }
        } },
      },
      settings: { update: { useMutation: () => ({ isPending: false, error: null, mutate: (input: unknown) => {
        state.update.push(input)
        state.order.push('update')
      } }) } },
      backup: { restoreInfo: { useQuery: () => ({ data: { available: true, status: null, undo: null } }) } },
    },
  }
})

/** The unit as `unit.get` reports it. */
function unit(o: { selected?: UnitView['model'] extends infer M ? (M extends { selected: infer S } ? S : never) : never, suggested?: string | null, why?: string, pods?: number, tankIsDefault?: boolean, tank?: UnitView['tank'], old?: boolean } = {}): UnitView {
  const pods = o.pods ?? 30
  return {
    profiles: UNIT_PROFILES,
    model: o.old ? null : { selected: o.selected ?? null, suggested: (o.suggested === undefined ? 'studio_2' : o.suggested) as never, suggestedWhy: o.why ?? 'one camera on the Pi\'s own USB port, with no hub' },
    cameras: o.old ? null : [{ name: 'upper', rotate: 90 }],
    layout: layoutOf(pods, null),
    tank: o.tank ?? { capacityL: 19, fullCm: 5, emptyCm: 20 },
    tankIsDefault: o.tankIsDefault ?? true,
  }
}

const select = () => screen.getByLabelText('Gardyn model') as HTMLSelectElement
const options = () => [...select().options].map(o => o.textContent)
const pick = (value: string) => fireEvent.change(select(), { target: { value } })
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const click = async (name: string) => act(async () => void fireEvent.click(button(name)))

beforeEach(() => {
  Object.assign(state, { unit: unit(), setModel: [], update: [], fail: null, invalidated: [], order: [] })
  setUnitSystem('metric')
})
afterEach(cleanup)

describe('what a model sets, in words', () => {
  it('counts the cameras and says how they are rotated', () => {
    expect(camerasText([{ rotate: 0 }, { rotate: 0 }])).toBe('2 cameras')
    expect(camerasText([{ rotate: 90 }])).toBe('1 camera, rotated 90°')
    expect(camerasText([{ rotate: 0 }, { rotate: 180 }])).toBe('2 cameras, 1 rotated')
    expect(camerasText([])).toBe('no cameras')
  })

  it('lists pods, columns, cameras and, when it is to be set, the tank', () => {
    const studio = UNIT_PROFILES.find(p => p.id === 'studio_2')
    if (!studio) throw new Error('no Studio 2.0')
    expect(setupText(studio, true)).toBe('16 pods on 2 columns · 1 camera, rotated 90° · 15 L tank, 5 cm when full and 22.8 cm when empty')
    expect(setupText(studio, false)).toBe('16 pods on 2 columns · 1 camera, rotated 90°')
    setUnitSystem('us')
    expect(setupText(studio, true)).toContain('4 gal tank, 2 in when full and 9 in when empty')
  })
})

describe('Settings › Unit › Gardyn model', () => {
  it('lists every model with Other last, the suggested one marked and picked, the unverified ones marked', () => {
    render(<ModelRow />)
    expect(options()).toEqual(['Home 1.0 / 2.0', 'Home 3.0', 'Home 4.0 · unverified', 'Studio 1.0 · unverified', 'Studio 2.0 (suggested)', 'Other'])
    expect(select().value).toBe('studio_2')
    expect(screen.getByText('Not picked yet. Until it is, the unit runs as a Gardyn Home.')).toBeTruthy()
    expect(screen.getByTestId('model-sets').textContent).toBe('Sets 16 pods on 2 columns · 1 camera, rotated 90° · 15 L tank, 5 cm when full and 22.8 cm when empty.')
    expect(screen.getByTestId('model-suggested').textContent).toBe('Suggested because the unit has one camera on the Pi\'s own USB port, with no hub. It can\'t tell a Studio 1.0 from a Studio 2.0, so check which one you have.')
    expect(screen.getByTestId('model-fewer').textContent).toBe('Pods 17–30 will be removed. Any that still hold something have to be emptied first.')
    expect((screen.getByText('Open an issue or a pull request with your unit\'s details') as HTMLAnchorElement).href).toBe(MODEL_REQUEST_URL)
  })

  it('applies nothing until the owner accepts, then sets the model shown', async () => {
    render(<ModelRow />)
    expect(state.setModel).toEqual([])
    await click('Use this model')
    expect(state.setModel).toEqual([{ model: 'studio_2', tank: true }])
    // Everything that follows the model is read again, the settings form included.
    expect(state.invalidated).toEqual(expect.arrayContaining(['unit', 'settings', 'grow', 'vision', 'system', 'camera', 'homekit']))
  })

  it('takes another pick over the suggestion, and says when a model is unverified', async () => {
    render(<ModelRow />)
    pick('home_4')
    expect(screen.getByTestId('model-sets').textContent).toBe('Sets 30 pods on 3 columns · 2 cameras · 19 L tank, 5 cm when full and 20 cm when empty.')
    expect(screen.getByTestId('model-unverified').textContent).toMatch(/^Unverified: these are Gardyn's published figures/)
    expect(screen.queryByTestId('model-suggested')).toBeNull()
    expect(screen.queryByTestId('model-fewer')).toBeNull()
    await click('Use this model')
    expect(state.setModel).toEqual([{ model: 'home_4', tank: true }])
  })

  it('shows the model the unit is set up as, and offers only to apply it again', () => {
    state.unit = unit({ selected: 'studio_2', pods: 16 })
    render(<ModelRow />)
    expect(select().value).toBe('studio_2')
    expect(screen.getByText('This unit is set up as a Studio 2.0.')).toBeTruthy()
    expect(button('Apply again')).toBeTruthy()
    expect(screen.queryByTestId('model-fewer')).toBeNull()
    pick('home_3')
    expect(button('Use this model')).toBeTruthy()
  })

  it('leaves a tank that looks calibrated alone unless asked', async () => {
    state.unit = unit({ tankIsDefault: false, tank: { capacityL: 19, fullCm: 6.5, emptyCm: 21 } })
    render(<ModelRow />)
    const toggle = screen.getByRole('switch', { name: 'Set the tank to this model\'s capacity and distances' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText(/Your tank settings look calibrated by hand: leave this off to keep them\./)).toBeTruthy()
    expect(screen.getByTestId('model-sets').textContent).toBe('Sets 16 pods on 2 columns · 1 camera, rotated 90°.')
    await click('Use this model')
    expect(state.setModel).toEqual([{ model: 'studio_2', tank: false }])
    fireEvent.click(toggle)
    expect(screen.getByTestId('model-sets').textContent).toContain('15 L tank')
    await click('Use this model')
    expect(state.setModel.at(-1)).toEqual({ model: 'studio_2', tank: true })
  })

  it('Other opens its own options, started from what the unit has now', async () => {
    render(<ModelRow />)
    expect(screen.queryByTestId('model-other')).toBeNull()
    pick('other')
    const other = within(screen.getByTestId('model-other'))
    expect(screen.queryByTestId('model-sets')).toBeNull()
    // One camera rotated 90°, 30 pods on three columns, the tank as it is.
    expect((other.getByLabelText('Upper camera rotation') as HTMLSelectElement).value).toBe('90')
    expect(other.queryByLabelText('Lower camera rotation')).toBeNull()
    fireEvent.click(other.getByRole('tab', { name: 'Two' }))
    fireEvent.change(other.getByLabelText('Lower camera rotation'), { target: { value: '180' } })
    fireEvent.click(other.getByRole('button', { name: 'Decrease Pods' }))
    fireEvent.click(other.getByRole('tab', { name: '2' }))
    fireEvent.click(other.getByRole('button', { name: 'Increase Tank capacity' }))
    fireEvent.click(other.getByRole('button', { name: 'Increase Empty distance' }))
    expect(screen.getByTestId('model-fewer').textContent).toMatch(/^Pods 30–30 will be removed/)
    await click('Use this model')
    expect(state.setModel).toEqual([{
      model: 'other',
      other: { cameras: [{ name: 'upper', rotate: 90 }, { name: 'lower', rotate: 180 }], pods: 29, columns: 2, tankCapacityL: 20, waterFullCm: 5, waterEmptyCm: 20.5 },
    }])
  })

  it('Other can have no cameras at all', async () => {
    render(<ModelRow />)
    pick('other')
    fireEvent.click(within(screen.getByTestId('model-other')).getByRole('tab', { name: 'None' }))
    expect(screen.queryByLabelText('Upper camera rotation')).toBeNull()
    await click('Use this model')
    expect((state.setModel[0] as { other: { cameras: unknown[] } }).other.cameras).toEqual([])
  })

  it('waits for the page\'s unsaved changes, which setting the model would drop', async () => {
    render(<ModelRow unsaved />)
    expect(button('Use this model').disabled).toBe(true)
    expect(screen.getByTestId('model-unsaved').textContent).toMatch(/^Save your other changes first\./)
    cleanup()
    render(<ModelRow />)
    expect(button('Use this model').disabled).toBe(false)
    expect(screen.queryByTestId('model-unsaved')).toBeNull()
  })

  it('says why a model was refused, and keeps the pick', async () => {
    state.fail = 'Studio 2.0 has 16 pods, and pods 18 and 22 still hold something. Empty them on the Grow page first.'
    render(<ModelRow />)
    await click('Use this model')
    expect(screen.getByText(state.fail)).toBeTruthy()
    expect(select().value).toBe('studio_2')
    expect(state.invalidated).toEqual([])
    // Picking again clears the old refusal.
    pick('home_3')
    expect(screen.queryByText(state.fail)).toBeNull()
  })

  it('has nothing picked when the unit can\'t tell what it is', () => {
    state.unit = unit({ suggested: null })
    render(<ModelRow />)
    expect(select().value).toBe('')
    expect(options()[0]).toBe('Choose your Gardyn…')
    expect(button('Use this model').disabled).toBe(true)
    expect(screen.getByText('The unit couldn\'t tell which Gardyn it is. Pick yours from the list.')).toBeTruthy()
    pick('home_3')
    expect(button('Use this model').disabled).toBe(false)
    expect(options()).not.toContain('Choose your Gardyn…')
  })

  it('waits for a hardware daemon that hasn\'t reported or is too old to have a model', () => {
    state.unit = unit({ old: true })
    render(<ModelRow />)
    expect(select().disabled).toBe(true)
    expect(button('Use this model').disabled).toBe(true)
    expect(screen.getByTestId('model-unavailable').textContent).toMatch(/once the hardware daemon has reported in/)
    cleanup()
    state.unit = undefined
    render(<ModelRow />)
    expect(select().disabled).toBe(true)
    expect(screen.queryByTestId('model-details')).toBeNull()
  })
})

describe('Welcome › Set up a new garden', () => {
  it('asks which Gardyn this is, with the suggested one picked, and sets it up before the garden starts', async () => {
    render(<Welcome />)
    const model = within(screen.getByTestId('welcome-model'))
    expect(model.getByText('Which Gardyn is this?')).toBeTruthy()
    expect(select().value).toBe('studio_2')
    expect(model.getByTestId('model-suggested')).toBeTruthy()
    expect(state.setModel).toEqual([])
    await click('Set up a new garden')
    expect(state.setModel).toEqual([{ model: 'studio_2', tank: true }])
    expect(state.update).toEqual([{ setupComplete: true }])
    expect(state.order).toEqual(['setModel', 'update'])
  })

  it('sets up the model the owner picked instead', async () => {
    render(<Welcome />)
    pick('home_3')
    await click('Set up a new garden')
    expect(state.setModel).toEqual([{ model: 'home_3', tank: true }])
    expect(state.update).toEqual([{ setupComplete: true }])
  })

  it('doesn\'t start the garden on a model that was refused', async () => {
    state.fail = 'the upper camera is taking a photo; try again in a moment'
    render(<Welcome />)
    await click('Set up a new garden')
    expect(state.update).toEqual([])
    expect(screen.getByText(state.fail)).toBeTruthy()
  })

  it('starts the garden as before when there is no model to pick yet', async () => {
    state.unit = unit({ old: true })
    render(<Welcome />)
    expect(screen.queryByTestId('welcome-model')).toBeNull()
    await click('Set up a new garden')
    expect(state.setModel).toEqual([])
    expect(state.update).toEqual([{ setupComplete: true }])
    cleanup()
    // Nothing could be suggested and nothing was picked: the model waits in Settings.
    Object.assign(state, { unit: unit({ suggested: null }), update: [] })
    render(<Welcome />)
    await click('Set up a new garden')
    expect(state.setModel).toEqual([])
    expect(state.update).toEqual([{ setupComplete: true }])
  })
})
