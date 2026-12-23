import { Button } from '@/src/components/ds/core'
import { Row } from '@/src/components/Settings/Section'
import { ModelDetails, ModelSelect, useUnitModel } from '@/src/components/Unit/ModelPicker'
import { unitModelName } from '@/src/unit/models'

/**
 * Settings → Unit: which Gardyn this is (ADR-0037). The list opens on the
 * model the unit is set up as, or the one its hardware suggests, and the
 * button applies it: the cameras, the pods and the tank in one go. It saves
 * by itself, apart from the page's Save.
 */
export function ModelRow({ unsaved = false }: {
  /** The page holds edits that aren't saved. Setting the model reloads the page's settings (the tank's among them), which would drop them. */
  unsaved?: boolean
}) {
  const m = useUnitModel()
  const name = unitModelName(m.current)
  const sub = !m.unit || !m.available
    ? undefined
    : name
      ? `This unit is set up as a ${name === 'Other' ? 'unit of its own' : name}.`
      : 'Not picked yet. Until it is, the unit runs as a Gardyn Home.'
  return (
    <>
      <Row label="Gardyn model" sub={sub}>
        <ModelSelect m={m} />
        <Button size="sm" variant={m.isCurrent ? 'secondary' : 'primary'} disabled={!m.available || m.pick === null || m.pending || unsaved} onClick={() => void m.apply().catch(() => undefined)}>
          {m.pending ? 'Setting up…' : m.isCurrent ? 'Apply again' : 'Use this model'}
        </Button>
      </Row>
      <div className="flex flex-col gap-2.5 pb-3">
        {unsaved && m.available && <p className="text-xs leading-[1.5] text-warn" data-testid="model-unsaved">Save your other changes first. Setting the model reloads this page&apos;s settings, and unsaved changes would be lost.</p>}
        <ModelDetails m={m} />
      </div>
    </>
  )
}
