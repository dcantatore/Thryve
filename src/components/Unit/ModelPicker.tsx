import { ChevronDown } from 'lucide-react'
import { useState } from 'react'
import { InlineError } from '@/src/components/ds/core'
import { SegmentedControl, SelectValue, Stepper, Toggle } from '@/src/components/ds/forms'
import type { CameraName, CameraRotation, UnitModel } from '@/src/hardware/contract'
import { displayUnit, fromDisplay, toDisplay, unitSystem } from '@/src/lib/units'
import type { UnitView } from '@/src/unit/service'
import { MAX_COLUMNS, MAX_PODS, OTHER_NAME } from '@/src/unit/models'
import { trpc } from '@/src/utils/trpc'

/** Where to tell the project about a Gardyn the list doesn't have. */
export const MODEL_REQUEST_URL = 'https://github.com/seedypod/core/issues/new?template=gardyn-model.yml'

type Profile = UnitView['profiles'][number]
interface OtherDraft {
  cameras: Array<{ name: CameraName, rotate: CameraRotation }>
  pods: number
  columns: number
  tankCapacityL: number
  waterFullCm: number
  waterEmptyCm: number
}

const CAMERA_ORDER: CameraName[] = ['upper', 'lower']
const ROTATIONS: CameraRotation[] = [0, 90, 180, 270]
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const amount = (value: number, unit: string) => {
  const d = toDisplay(value, unit)
  return `${d.value} ${d.unit}`
}

/** "2 cameras", "1 camera, rotated 90°", "no cameras". */
export function camerasText(cameras: ReadonlyArray<{ rotate: number }>): string {
  if (cameras.length === 0) return 'no cameras'
  const rotated = cameras.filter(c => c.rotate !== 0)
  const angles = [...new Set(rotated.map(c => c.rotate))]
  const how = rotated.length === 0 ? '' : rotated.length === cameras.length && angles.length === 1 ? `, rotated ${angles[0]}°` : `, ${rotated.length} rotated`
  return `${plural(cameras.length, 'camera')}${how}`
}

/** What picking a setup changes, in one line. */
export function setupText(p: Pick<Profile, 'pods' | 'columns' | 'cameras' | 'tankCapacityL' | 'waterFullCm' | 'waterEmptyCm'>, tank: boolean): string {
  return [
    `${plural(p.pods, 'pod')} on ${plural(p.columns, 'column')}`,
    camerasText(p.cameras),
    ...(tank ? [`${amount(p.tankCapacityL, 'L')} tank, ${amount(p.waterFullCm, 'cm')} when full and ${amount(p.waterEmptyCm, 'cm')} when empty`] : []),
  ].join(' · ')
}

/** Models a suggestion can't tell apart from the one it names. */
const LOOKALIKE: Partial<Record<UnitModel, string>> = {
  home_3: 'It can\'t tell a Home 3.0 from a Home 4.0, so check which one you have.',
  studio_2: 'It can\'t tell a Studio 1.0 from a Studio 2.0, so check which one you have.',
}

const stepper = 'border-line bg-field [&>span]:min-w-16 [&>span]:font-medium [&>span]:text-[13px]'
const STEP: Record<string, { metric: number, us: number }> = { cm: { metric: 0.5, us: 0.25 }, L: { metric: 1, us: 0.25 } }
function shown(unit: string, value: number, min: number, max: number) {
  const step = STEP[unit]?.[unitSystem()] ?? 1
  const at = (v: number) => Math.round(toDisplay(v, unit).value / step) * step
  return { value: at(value), min: at(min), max: at(max), step, format: (v: number) => `${v} ${displayUnit(unit)}` }
}
const stored = (v: number, unit: string) => Math.round(fromDisplay(v, unit) * 100) / 100

/**
 * The Gardyn model picker's state (ADR-0037). The list opens on the model the
 * unit is set up as, or the one its hardware suggests when none is yet, and
 * nothing is applied until `apply` is called. `Other` carries its own setup,
 * started from what the unit has now.
 */
export function useUnitModel() {
  const utils = trpc.useUtils()
  const q = trpc.unit.get.useQuery()
  const set = trpc.unit.setModel.useMutation({
    // Pods, tank settings, cameras, pod boxes and HomeKit's accessories all follow the model.
    onSuccess: () => Promise.all([utils.unit.invalidate(), utils.settings.invalidate(), utils.grow.invalidate(), utils.vision.invalidate(), utils.system.invalidate(), utils.camera.invalidate(), utils.homekit.invalidate()]),
  })
  const unit = q.data
  const [picked, setPicked] = useState<UnitModel | null>(null)
  const [otherDraft, setOther] = useState<OtherDraft | null>(null)
  const [tankChoice, setTank] = useState<boolean | null>(null)
  const current = unit?.model?.selected ?? null
  const suggested = unit?.model?.suggested ?? null
  const pick = picked ?? current ?? suggested
  const profile = unit?.profiles.find(p => p.id === pick) ?? null
  const other: OtherDraft | null = unit
    ? otherDraft ?? {
      cameras: (unit.cameras ?? unit.layout.cameras.map(c => ({ name: c.name, rotate: 0 as const }))).map(c => ({ name: c.name, rotate: c.rotate })),
      pods: unit.layout.pods,
      columns: unit.layout.columns,
      tankCapacityL: unit.tank.capacityL,
      waterFullCm: unit.tank.fullCm,
      waterEmptyCm: unit.tank.emptyCm,
    }
    : null
  // A model's tank values replace the unit's unless those look calibrated by hand.
  const tank = tankChoice ?? unit?.tankIsDefault ?? true
  return {
    unit,
    /** hald can take a model: it has reported, and is new enough to have one. */
    available: !!unit?.model,
    current,
    suggested,
    pick,
    profile,
    other,
    tank,
    setPick: (m: UnitModel) => {
      set.reset()
      setPicked(m)
    },
    setOther,
    setTank,
    pending: set.isPending,
    error: set.error?.message ?? null,
    /** Whether applying would change anything a model sets. */
    isCurrent: pick !== null && pick === current && pick !== 'other' && otherDraft === null,
    apply: async () => {
      if (!pick) return
      await set.mutateAsync(pick === 'other' && other ? { model: 'other', other } : { model: pick, tank })
      setPicked(null)
      setOther(null)
      setTank(null)
    },
  }
}
export type UnitModelPicker = ReturnType<typeof useUnitModel>

/** The drop-down: every model, the suggested one marked, then Other. */
export function ModelSelect({ m, className }: { m: UnitModelPicker, className?: string }) {
  const options = [
    ...(m.pick === null ? [{ value: '', label: 'Choose your Gardyn…' }] : []),
    ...(m.unit?.profiles ?? []).map(p => ({ value: p.id as string, label: `${p.name}${p.id === m.suggested ? ' (suggested)' : ''}${p.verified ? '' : ' · unverified'}` })),
    { value: 'other', label: OTHER_NAME },
  ]
  return (
    <span className={`relative inline-flex ${className ?? 'w-60'}`}>
      <select
        aria-label="Gardyn model"
        value={m.pick ?? ''}
        disabled={!m.available || m.pending}
        onChange={e => e.target.value && m.setPick(e.target.value as UnitModel)}
        className="w-full cursor-pointer appearance-none rounded-ctl border border-line-2 bg-field py-[9px] pl-3 pr-8 text-[13px] text-fg outline-none focus:border-fg-3 disabled:cursor-default disabled:opacity-45"
      >
        {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      <ChevronDown size={16} className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-fg-2" />
    </span>
  )
}

/** What the picked entry sets, its caveats, Other's own options, and where to ask for a model that isn't listed. */
export function ModelDetails({ m }: { m: UnitModelPicker }) {
  const { unit, pick, profile, other } = m
  if (!unit) return null
  if (!m.available) {
    return <p className="text-xs leading-[1.5] text-fg-3" data-testid="model-unavailable">The model can be picked once the hardware daemon has reported in. If it stays this way, the daemon is older than this app: update it.</p>
  }
  const fewer = (pods: number) => (pods < unit.layout.pods ? `Pods ${pods + 1}–${unit.layout.pods} will be removed. Any that still hold something have to be emptied first.` : null)
  return (
    <div className="flex flex-col gap-2.5 text-xs leading-[1.5] text-fg-2" data-testid="model-details">
      {pick === null && <p>The unit couldn&apos;t tell which Gardyn it is. Pick yours from the list.</p>}
      {profile && (
        <>
          <p data-testid="model-sets">{`Sets ${setupText(profile, m.tank)}.`}</p>
          {profile.id === m.suggested && <p data-testid="model-suggested">{`Suggested because the unit has ${unit.model?.suggestedWhy || 'the parts of one'}. ${LOOKALIKE[profile.id] ?? ''}`.trim()}</p>}
          {!profile.verified && <p data-testid="model-unverified">Unverified: these are Gardyn&apos;s published figures for this model. Nobody has run seedypod on one yet, so check the cameras and the tank after picking it.</p>}
          {fewer(profile.pods) && <p className="text-warn" data-testid="model-fewer">{fewer(profile.pods)}</p>}
          <label className="flex items-center gap-2.5">
            <Toggle on={m.tank} onChange={m.setTank} label="Set the tank to this model's capacity and distances" />
            <span className="flex-1">
              Set the tank to this model&apos;s capacity and distances.
              {!unit.tankIsDefault && ' Your tank settings look calibrated by hand: leave this off to keep them.'}
            </span>
          </label>
        </>
      )}
      {pick === 'other' && other && <OtherFields other={other} onChange={m.setOther} disabled={m.pending} />}
      {pick === 'other' && other && fewer(other.pods) && <p className="text-warn" data-testid="model-fewer">{fewer(other.pods)}</p>}
      {m.error && <InlineError>{m.error}</InlineError>}
      <p className="text-fg-3">
        Don&apos;t see your Gardyn?
        {' '}
        <a href={MODEL_REQUEST_URL} target="_blank" rel="noreferrer" className="text-fg underline-offset-2 hover:underline">Open an issue or a pull request with your unit&apos;s details</a>
        .
      </p>
    </div>
  )
}

function Field({ label, children }: { label: string, children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-[13px] text-fg">{label}</span>
      {children}
    </div>
  )
}

/** Other's own options: the cameras and each one's rotation, the pods and columns, and the tank. */
function OtherFields({ other, onChange, disabled }: { other: OtherDraft, onChange: (o: OtherDraft) => void, disabled: boolean }) {
  const setCount = (n: number) => onChange({ ...other, cameras: CAMERA_ORDER.slice(0, n).map(name => other.cameras.find(c => c.name === name) ?? { name, rotate: 0 }) })
  const setRotate = (name: CameraName, rotate: CameraRotation) => onChange({ ...other, cameras: other.cameras.map(c => (c.name === name ? { ...c, rotate } : c)) })
  return (
    <div className="flex flex-col gap-2.5 rounded-ctl border border-line px-3 py-3" data-testid="model-other">
      <Field label="Cameras">
        <SegmentedControl size="sm" ariaLabel="Cameras" value={String(other.cameras.length)} options={[{ value: '0', label: 'None' }, { value: '1', label: 'One' }, { value: '2', label: 'Two' }].map(o => ({ ...o, disabled }))} onChange={v => setCount(Number(v))} />
      </Field>
      {other.cameras.map(c => (
        <Field key={c.name} label={`${c.name === 'upper' ? 'Upper' : 'Lower'} camera's photos rotated`}>
          <SelectValue label={`${c.name === 'upper' ? 'Upper' : 'Lower'} camera rotation`} disabled={disabled} value={c.rotate} options={ROTATIONS.map(r => ({ value: r, label: r === 0 ? 'Not rotated' : `${r}° clockwise` }))} onChange={r => setRotate(c.name, r)} />
        </Field>
      ))}
      <Field label="Pods">
        <Stepper label="Pods" className={stepper} disabled={disabled} value={other.pods} min={1} max={MAX_PODS} format={v => String(v)} onChange={pods => onChange({ ...other, pods })} />
      </Field>
      <Field label="Columns of pods">
        <SegmentedControl size="sm" ariaLabel="Columns of pods" value={String(other.columns)} options={Array.from({ length: MAX_COLUMNS }, (_, i) => ({ value: String(i + 1), label: String(i + 1), disabled }))} onChange={v => onChange({ ...other, columns: Number(v) })} />
      </Field>
      <Field label="Tank capacity">
        <Stepper label="Tank capacity" className={stepper} disabled={disabled} {...shown('L', other.tankCapacityL, 1, 60)} onChange={v => onChange({ ...other, tankCapacityL: stored(v, 'L') })} />
      </Field>
      <Field label="Distance to the water when full">
        <Stepper label="Full distance" className={stepper} disabled={disabled} {...shown('cm', other.waterFullCm, 1, 30)} onChange={v => onChange({ ...other, waterFullCm: stored(v, 'cm') })} />
      </Field>
      <Field label="Distance to the water when empty">
        <Stepper label="Empty distance" className={stepper} disabled={disabled} {...shown('cm', other.waterEmptyCm, 5, 40)} onChange={v => onChange({ ...other, waterEmptyCm: stored(v, 'cm') })} />
      </Field>
    </div>
  )
}
