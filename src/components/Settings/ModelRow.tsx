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
export function ModelRow() {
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
        <Button size="sm" variant={m.isCurrent ? 'secondary' : 'primary'} disabled={!m.available || m.pick === null || m.pending} onClick={() => void m.apply().catch(() => undefined)}>
          {m.pending ? 'Setting up…' : m.isCurrent ? 'Apply again' : 'Use this model'}
        </Button>
      </Row>
      <div className="pb-3"><ModelDetails m={m} /></div>
    </>
  )
}
