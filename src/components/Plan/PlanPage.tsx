import { Box, LayoutGrid, Minus, Pencil, Plus, Sprout, TriangleAlert } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { towerModel, ZONE_COLOR } from '@/src/components/Grow/lightZones'
import { PlantThumb, podForm } from '@/src/components/Grow/PlantThumb'
import { thinText } from '@/src/components/Grow/PlantCare'
import { PLANNED_FORM, type PodStatus } from '@/src/components/Grow/towerLayout'
import type { PodState } from '@/src/components/Grow/towerScene'
import { TowerView } from '@/src/components/Grow/TowerView'
import { Button, Card, CardHeader, GhostIcon, SectionLabel } from '@/src/components/ds/core'
import { SegmentedControl, TextField } from '@/src/components/ds/forms'
import { PageHeader } from '@/src/components/ds/layout'
import { useUnitLayout } from '@/src/components/Unit/useUnitLayout'
import { trpc } from '@/src/utils/trpc'
import { CustomPlantDialog, type EditablePlant } from '@/src/components/Plan/CustomPlantDialog'
import { SavedPlans } from '@/src/components/Plan/SavedPlans'
import { Unplaced } from '@/src/components/Plan/Unplaced'
import { PodReview, type MovePair } from '@/src/components/Plan/PodReview'

import { plantFacts } from '@/src/plants/catalog'
import type { PlanOverrides } from '@/src/plants/planner'

type Model = 'home' | 'studio'
type Overrides = PlanOverrides
const DEFAULT_OVERRIDES: Overrides = { allowLightMismatch: true }
const NO_MOVE: MovePair = { from: 0, to: 0 }
type Zone = 'high' | 'medium' | 'low'
type Category = 'fruiting' | 'vegetable' | 'legume' | 'flower' | 'herb' | 'green' | 'lettuce'

/** Gardyn's zone colours (as on the 3D tower), tinted so pod text stays readable in either theme. */
const zoneStyle = (z: Zone) => ({ background: `color-mix(in oklab, ${ZONE_COLOR[z]} 20%, transparent)`, borderColor: `color-mix(in oklab, ${ZONE_COLOR[z]} 65%, transparent)` })
const ZONE_LABEL: Record<Zone, string> = { high: 'High', medium: 'Medium', low: 'Low' }
const CATS: { value: Category | 'all', label: string }[] = [
  { value: 'all', label: 'All' }, { value: 'lettuce', label: 'Lettuce' }, { value: 'green', label: 'Greens' }, { value: 'herb', label: 'Herbs' },
  { value: 'fruiting', label: 'Fruiting' }, { value: 'vegetable', label: 'Veg' }, { value: 'legume', label: 'Beans' }, { value: 'flower', label: 'Flowers' },
]

type View = '3d' | '2d'
export const VIEW_KEY = 'thryve.planView'
const VIEWS: { value: View, label: ReactNode }[] = [
  { value: '3d', label: [<Box key="i" size={14} aria-hidden="true" />, '3D'] },
  { value: '2d', label: [<LayoutGrid key="i" size={14} aria-hidden="true" />, '2D'] },
]

/** The view this browser last picked; the 3D tower until it picks the grid. */
function savedView(): View {
  try {
    return localStorage.getItem(VIEW_KEY) === '2d' ? '2d' : '3d'
  }
  catch {
    return '3d'
  }
}

interface Slot { slot: number, zone: string | null }
interface Assignment { slot: number, plantId: string, plantName: string, reason: string, fallback: number, shift?: 'lower' | 'higher' | null }
interface Planted { slot: number, status: PodStatus, plant: string | null }

/** Outlines a pod placed away from its ideal zone: solid amber below it (less light), dashed above it (more light). */
const SHIFT_OUTLINE = { lower: 'outline outline-1 outline-[var(--status-warn)]', higher: 'outline-dashed outline-1 outline-[var(--accent-light)]' }

/**
 * What the caption says about pods away from their ideal zone, lower and
 * higher apart: "one zone lower" is Gardyn's own fallback; anything further,
 * or higher, is a zone the plan allowed for that plant.
 */
export function shiftNotes(assignments: Assignment[], view: '2d' | '3d'): string {
  const lower = assignments.filter(a => a.shift === 'lower')
  const higher = assignments.some(a => a.shift === 'higher')
  const lowerText = lower.every(a => a.fallback === 1) ? 'one zone lower than ideal — Gardyn’s rule when the ideal zone is full' : 'lower than ideal — Gardyn’s rule when the ideal zone is full, or zones allowed for them'
  const higherText = 'higher than ideal, in more light, in a zone allowed for them'
  if (view === '2d') {
    return [
      lower.length ? ` Outlined pods sit ${lowerText}.` : '',
      higher ? ` Dashed outlines sit ${higherText}.` : '',
    ].join('')
  }
  return [
    lower.length ? ` Some sit ${lowerText}.` : '',
    higher ? ` Some sit ${higherText}.` : '',
  ].join('')
}

/**
 * Pins for every planned pod where it sits, with the plant at `from` moved to
 * `to` and whatever was planned there moved back to `from`, so the layout
 * keeps the swap.
 */
export function swapPins(assignments: readonly Assignment[], from: number, to: number): { slot: number, plantId: string }[] {
  return assignments.map(a => ({ slot: a.slot === from ? to : a.slot === to ? from : a.slot, plantId: a.plantId }))
}

/**
 * The flat grid of slots, tinted by zone: each planned or planted plant pictured and named (planted ones italic), pods away from their ideal zone outlined.
 * A planned plant drags onto another pod, or is tapped and then the other pod, to swap them; a planted pod stays put.
 */
function PlanGrid({ cols, slots, bySlot, planted, onSwap, inspect, source, picking, canDestination }: {
  cols: number
  slots: Slot[]
  bySlot: Map<number, Assignment>
  planted: Map<number, Planted>
  onSwap: (from: number, to: number) => void
  inspect: (slot: number) => void
  source: number
  picking: boolean
  canDestination: (slot: number) => boolean
}) {
  const [picked, setPicked] = useState<number | null>(null)
  const open = (slot: number) => !planted.has(slot)
  const swap = (from: number, to: number) => {
    setPicked(null)
    if (from !== to && bySlot.has(from) && open(to)) onSwap(from, to)
  }
  return (
    <div data-testid="plan-grid" className="mt-3 grid gap-1.5" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
      {slots.map((s) => {
        const a = bySlot.get(s.slot)
        const ex = planted.get(s.slot)
        const z = (s.zone ?? 'medium') as Zone
        const plant = a?.plantName ?? ex?.plant ?? null
        const enabled = picking ? canDestination(s.slot) : picked === null ? !!(a || ex) : s.slot === picked || open(s.slot)
        return (
          <div
            key={s.slot}
            data-slot={s.slot}
            role="button"
            tabIndex={enabled ? 0 : -1}
            aria-disabled={!enabled || undefined}
            aria-pressed={(picking ? source : picked) === s.slot}
            aria-label={`Pod ${s.slot}${plant ? `, ${plant}` : ''}`}
            draggable={!picking && !!a}
            onDragStart={(e) => {
              if (!picking && a) e.dataTransfer.setData('text/plain', String(s.slot))
              else e.preventDefault()
            }}
            onDragOver={(e) => {
              if (!picking && open(s.slot)) e.preventDefault()
            }}
            onDrop={(e) => {
              e.preventDefault()
              if (!picking) swap(Number(e.dataTransfer.getData('text/plain')), s.slot)
            }}
            onClick={() => {
              if (!enabled) return
              if (picking) inspect(s.slot)
              else if (picked !== null) swap(picked, s.slot)
              else if (a) setPicked(s.slot)
              else inspect(s.slot)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                e.currentTarget.click()
              }
            }}
            className={cn(
              'flex min-h-[58px] flex-col justify-center gap-0.5 rounded-[var(--radius-ctl)] border px-2 py-1',
              a?.shift ? SHIFT_OUTLINE[a.shift] : '',
              enabled && (a && !picking ? 'cursor-grab select-none' : 'cursor-pointer'),
              (picking ? source : picked) === s.slot && 'ring-2 ring-fg',
            )}
            style={zoneStyle(z)}
            title={a?.reason ?? ex?.plant ?? `${ZONE_LABEL[z]} light`}
          >
            <div className="flex items-center justify-between font-mono text-[10px] text-fg-3">
              <span>{s.slot}</span>
              <span>{z === 'medium' ? 'med' : z}</span>
            </div>
            {plant && (
              <div className="flex min-w-0 items-center gap-1.5">
                <PlantThumb plant={plant} stage={a ? PLANNED_FORM : podForm(ex ?? { status: 'empty' })} size={24} />
                <span className={cn('min-w-0 truncate text-[12px] leading-tight', a ? 'text-fg' : 'text-fg-2 italic')}>{plant}</span>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

/**
 * The same slots on the 3D tower, collars coloured by zone. A planned pod shows
 * its plant grown, with why it sits there in its callout; a planted one keeps
 * its own state.
 */
export function planPods(slots: Slot[], bySlot: Map<number, Assignment>, planted: Map<number, Planted>): PodState[] {
  return slots.map((s): PodState => {
    const a = bySlot.get(s.slot)
    if (a) return { slot: s.slot, status: 'seeded', plant: a.plantName, planned: true, harvest: { state: 'unknown', window: null, cover: null, targetCover: 0, daysToReady: null, daysLeft: null, reason: `Planned: ${a.reason}.` } }
    return planted.get(s.slot) ?? { slot: s.slot, status: 'empty', plant: null }
  })
}

export function PlanPage({ catalogPlant }: { catalogPlant?: string } = {}) {
  const utils = trpc.useUtils()
  // The page opens on the Gardyn this unit is set up as; the switch still plans for the other one.
  const { layout: unitLayout, loading: unitLoading } = useUnitLayout()
  const [chosen, setModel] = useState<Model | null>(null)
  const model: Model = chosen ?? (unitLayout ? towerModel(unitLayout.pods, unitLayout.columns) : 'home')
  const [savedFilter, setFilter] = useState<{ plant: string | undefined, q: string, cat: Category | 'all' }>({ plant: catalogPlant, q: catalogPlant ?? '', cat: 'all' })
  // A new deep link changes the catalog filter without remounting a draft plan.
  const filter = savedFilter.plant === catalogPlant ? savedFilter : { plant: catalogPlant, q: catalogPlant ?? '', cat: 'all' as const }
  const { q, cat } = filter
  const setQ = (q: string) => setFilter({ ...filter, q })
  const setCat = (cat: Category | 'all') => setFilter({ ...filter, cat })
  const [picks, setPicks] = useState<Record<string, number>>({})
  const [name, setName] = useState('My plan')
  const [mode, setMode] = useState<'staggered' | 'batch'>('staggered')
  const [editing, setEditing] = useState<EditablePlant | 'new' | null>(null)
  // A saved plan loaded for editing: saving updates it, with its own start date and overrides, so it lays out and sows as saved.
  const [opened, setOpened] = useState<{ id: string, start: string | null, overrides?: Overrides } | null>(null)
  const [view, setView] = useState<View>(savedView)
  const [noWebGL, setNoWebGL] = useState(false)
  const [selected, setSelected] = useState<number | null>(null)
  const [movePair, setMovePair] = useState(NO_MOVE)
  const [pickingDestination, setPickingDestination] = useState(false)
  const chooseView = (v: View) => {
    setView(v)
    try {
      localStorage.setItem(VIEW_KEY, v)
    }
    catch {
      // private window: the choice lasts for this visit
    }
  }

  // The tower waits for the unit's answer, so a Studio isn't laid out as a Home first.
  const zones = trpc.planner.zones.useQuery({ model }, { enabled: !unitLoading })
  // Every plant, custom ones included, so saved plans can name theirs.
  const everything = trpc.planner.catalog.useQuery({})
  const term = q.trim().toLowerCase()
  const filteredPlants = (everything.data?.plants ?? []).filter(p =>
    (cat === 'all' || p.category === cat) && (!term || p.name.toLowerCase().includes(term) || p.id.includes(term)),
  )
  const request = useMemo(() => Object.entries(picks).filter(([, n]) => n > 0).map(([plantId, count]) => ({ plantId, count })), [picks])
  // Swaps on the grid pin pods; until a plan is saved or another opened they live here.
  const [edited, setEdited] = useState<Overrides | undefined>(undefined)
  const overrides = edited ?? opened?.overrides ?? DEFAULT_OVERRIDES
  const start = opened?.start ?? undefined
  const layout = trpc.planner.layout.useQuery({ model, plants: request, respectExisting: true, overrides }, { enabled: !unitLoading })
  const sowing = trpc.planner.sowing.useQuery({ plants: request, mode, ...(start && { start }) }, { enabled: request.length > 0 })
  const pods = trpc.grow.pods.useQuery()
  const plans = trpc.planner.plans.useQuery()
  const save = trpc.planner.savePlan.useMutation({ onSuccess: () => utils.planner.plans.invalidate() })
  const apply = trpc.planner.applyPlan.useMutation({
    onSuccess: () => {
      void utils.planner.invalidate()
      void utils.grow.invalidate()
    },
  })
  const remove = trpc.planner.removePlan.useMutation({ onSuccess: () => utils.planner.plans.invalidate() })

  const total = request.reduce((s, r) => s + r.count, 0)
  // Pods the plan leaves empty: neither planted now nor planned.
  const empty = layout.data?.free.length ?? (zones.data ? zones.data.slots.length - (pods.data ?? []).filter(p => p.status !== 'empty' && p.slot <= zones.data.slots.length).length : 0)
  const lightWarnings = (layout.data?.assignments ?? []).filter(a => a.fallback > 0 && a.shift)
  const bySlot = new Map((layout.data?.assignments ?? []).map(a => [a.slot, a]))
  // A replant lays out the whole tower, so nothing planted now holds a pod.
  const planted = new Map(overrides?.replant ? [] : (pods.data ?? []).filter(p => p.status !== 'empty').map(p => [p.slot, { slot: p.slot, status: p.status, plant: p.plant }]))
  const normalizePlant = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '')
  const thinning = (slot: number) => {
    const plannedId = bySlot.get(slot)?.plantId
    const name = planted.get(slot)?.plant
    const match = plannedId
      ? everything.data?.plants.find(p => p.id === plannedId)
      : name && everything.data?.plants.find(p => normalizePlant(p.name) === normalizePlant(name) || p.id === name)
    return match ? thinText(plantFacts(match)) : undefined
  }
  const readyForMoves = !!pods.data && (request.length === 0 || !!layout.data)
  const picking = pickingDestination && !overrides.replant && planted.has(movePair.from)
  const canDestination = (slot: number) => readyForMoves && slot !== movePair.from && !bySlot.has(slot) && !!pods.data?.some(p => p.slot === slot)
  const choosePair = (pair: MovePair) => {
    setMovePair(pair)
    setPickingDestination(false)
  }
  const inspectSlot = (slot: number) => {
    if (picking) {
      if (canDestination(slot)) {
        choosePair({ from: movePair.from, to: slot })
        document.getElementById('planted-pods')?.scrollIntoView?.({ block: 'nearest' })
      }
    }
    else {
      setSelected(slot)
      if (planted.has(slot)) choosePair({ from: slot, to: 0 })
    }
  }
  const swap = (from: number, to: number) => setEdited({ ...overrides, pins: swapPins(layout.data?.assignments ?? [], from, to) })
  const bump = (id: string, d: number) => {
    const count = Math.max(0, (picks[id] ?? 0) + d)
    setPicks(p => ({ ...p, [id]: count }))
    // A pin adds a pod of its own, so fewer of a plant drops its pins past the new count.
    if (d < 0 && overrides?.pins?.some(p => p.plantId === id)) {
      let kept = 0
      setEdited({ ...overrides, pins: overrides.pins.filter(p => p.plantId !== id || kept++ < count) })
    }
  }
  const shown: View = noWebGL ? '2d' : view

  return (
    <div className="mx-auto flex max-w-[1100px] flex-col gap-4">
      <PageHeader
        title="Plan"
        right={(
          <div className="flex flex-wrap gap-2">
            {!noWebGL && <SegmentedControl<View> size="sm" ariaLabel="Plan view" value={shown} onChange={chooseView} options={VIEWS} />}
            {!unitLoading && (
              <SegmentedControl<Model>
                size="sm"
                value={model}
                onChange={(m) => {
                  setModel(m)
                  setSelected(null)
                  choosePair(NO_MOVE)
                  setEdited(undefined)
                }}
                options={[{ value: 'home', label: 'Home · 30' }, { value: 'studio', label: 'Studio · 16' }]}
              />
            )}
          </div>
        )}
      />

      <div className="grid gap-4 min-[900px]:grid-cols-[1fr_360px]">
        <Card id="plan-layout" className="scroll-mt-4">
          <CardHeader
            title="Layout"
            subtitle={`${total} planned · ${empty} empty · zones from Gardyn’s light map`}
            icon={LayoutGrid}
            right={(
              <div className="flex gap-2 text-[11px]">
                {(['high', 'medium', 'low'] as Zone[]).map(z => (
                  <span key={z} className="rounded-[var(--radius-tag)] border px-1.5 py-0.5" style={zoneStyle(z)}>
                    {ZONE_LABEL[z]}
                    {' '}
                    {zones.data?.counts[z]}
                  </span>
                ))}
              </div>
            )}
          />
          {picking && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-fg-2">
              <p role="status">{`Choose a destination for pod ${movePair.from}. Planned slots are reserved.`}</p>
              <Button size="sm" onClick={() => setPickingDestination(false)}>Cancel picking</Button>
            </div>
          )}
          {zones.data && shown === '2d' && (
            <PlanGrid key={`${model}:${picking}`} cols={zones.data.cols} slots={zones.data.slots} bySlot={bySlot} planted={planted} onSwap={swap} inspect={inspectSlot} picking={picking} source={movePair.from} canDestination={canDestination} />
          )}
          {zones.data && shown === '3d' && (
            <div className="mt-3">
              <TowerView
                pods={planPods(zones.data.slots, bySlot, planted)}
                waterPct={null}
                // Lit, so the zones read, whatever the light is doing now.
                lightLevel={100}
                zones
                thinning={thinning}
                selected={selected}
                onSelect={inspectSlot}
                onClose={() => setSelected(null)}
                onUnavailable={() => setNoWebGL(true)}
              />
            </div>
          )}
          {noWebGL && <p className="mt-2 text-xs text-fg-3">The 3D tower needs WebGL, which this browser doesn&apos;t offer, so the plan is shown as a grid.</p>}
          {lightWarnings.length > 0 && (
            <div className="mt-3 text-xs text-fg-2">
              <p className="flex items-center gap-2 font-medium text-fg">
                <TriangleAlert size={15} aria-hidden="true" className="text-pod-attention" />
                Light placement warnings
              </p>
              <ul className="mt-1 list-disc pl-5">
                {lightWarnings.map(a => (
                  <li key={a.slot}>{`Pod ${a.slot}: ${a.plantName} is in ${a.slotZone} light (prefers ${a.wantZone}).`}</li>
                ))}
              </ul>
            </div>
          )}
          <Unplaced unplaced={layout.data?.unplaced ?? []} suggestions={layout.data?.suggestions ?? []} />
          <p className="mt-2 text-[12px] text-fg-3">
            {shown === '2d'
              ? `Drag a plant onto another pod, or tap one then the other, to swap them. Italic = already planted.${shiftNotes(layout.data?.assignments ?? [], '2d')}`
              : `Planned pods show their plant grown, ringed by light zone; click one for why it sits there.${shiftNotes(layout.data?.assignments ?? [], '3d')}`}
          </p>
          {!picking && planted.size > 0 && (
            <p className="text-xs text-fg-3">
              {planted.has(movePair.from)
                ? <a className="text-fg underline" href="#planted-pods">{`Review move for pod ${movePair.from}`}</a>
                : 'Select a planted pod to review a physical move. Moving a planned plant only changes the draft.'}
            </p>
          )}
        </Card>

        <Card id="plant-catalog" className="scroll-mt-4">
          <CardHeader title="Plants" subtitle="Gardyn catalog and yours · zone, first harvest" icon={Sprout} right={<Button size="sm" icon={Plus} onClick={() => setEditing('new')}>Add plant</Button>} />
          <TextField className="mt-3" mono={false} value={q} onChange={setQ} placeholder="Search basil, kale, pepper…" aria-label="Search plants" />
          <div className="mt-2 flex flex-wrap gap-1">
            {CATS.map(c => <button key={c.value} type="button" onClick={() => setCat(c.value)} className={cn('rounded-full border px-2 py-0.5 text-[11px]', cat === c.value ? 'border-fg-2 text-fg' : 'border-line text-fg-3')}>{c.label}</button>)}
          </div>
          <div className="mt-2 max-h-[420px] overflow-y-auto">
            {filteredPlants.map(p => (
              <div key={p.id} className="flex items-center gap-2 border-b border-line py-1.5 last:border-0">
                <span className="h-2.5 w-2.5 shrink-0 rounded-full border" style={{ background: ZONE_COLOR[p.zone], borderColor: ZONE_COLOR[p.zone] }} title={`${ZONE_LABEL[p.zone]} light`} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px]">
                    {p.name}
                    {p.custom ? <span className="ml-1 text-[10px] text-fg-3">(yours)</span> : !p.inStore && <span className="ml-1 text-[10px] text-fg-3">(guide only)</span>}
                  </div>
                  <div className="text-[11px] text-fg-3">{`${p.harvestMonths[0]}–${p.harvestMonths[1]} mo${p.harvestEstimated ? '*' : ''} · ${p.careLevel ?? '—'}`}</div>
                </div>
                {p.custom && <GhostIcon icon={Pencil} label={`Edit ${p.name}`} onClick={() => setEditing(p)} />}
                <GhostIcon icon={Minus} label={`Remove ${p.name}`} onClick={() => bump(p.id, -1)} disabled={!picks[p.id]} />
                <span className="w-4 text-center font-mono text-[12px]">{picks[p.id] ?? 0}</span>
                <GhostIcon icon={Plus} label={`Add ${p.name}`} onClick={() => bump(p.id, 1)} />
              </div>
            ))}
          </div>
          {everything.data && filteredPlants.length === 0 && <p className="mt-2 text-[13px] text-fg-3">No plants match those filters.</p>}
          <p className="mt-2 text-[11px] text-fg-3">* harvest window estimated from the category; Gardyn doesn’t list one.</p>
        </Card>
      </div>

      {zones.data && (
        <PodReview
          key={`${model}:${opened?.id ?? 'draft'}`}
          pods={pods.data ?? []}
          slots={zones.data.slots}
          plants={everything.data?.plants ?? []}
          reserved={new Set(bySlot.keys())}
          overrides={overrides}
          pair={movePair}
          picking={picking}
          ready={readyForMoves}
          onPair={choosePair}
          onPick={overrides.replant
            ? undefined
            : () => {
                setPickingDestination(!picking)
                if (!picking) {
                  setSelected(null)
                  document.getElementById('plan-layout')?.scrollIntoView?.({ block: 'start' })
                }
              }}
        />
      )}

      {request.length > 0 && (
        <>
          <SectionLabel right={<SegmentedControl size="sm" value={mode} onChange={setMode} options={[{ value: 'staggered', label: 'Staggered' }, { value: 'batch', label: 'All now' }]} />}>Sowing schedule</SectionLabel>
          <Card>
            {(sowing.data ?? []).map((w, i) => (
              // All-now mode gives every pod of a plant the same wave and date, so the index keeps keys unique.
              <div key={`${w.plantId}-${i}`} className="flex items-center justify-between border-b border-line py-1.5 text-[13px] last:border-0">
                <span>
                  {w.plantName}
                  {w.wave > 1 && <span className="ml-1 text-fg-3">{`wave ${w.wave}`}</span>}
                </span>
                <span className="font-mono text-[12px] text-fg-2">{`sow ${w.sowOn} → harvest ${w.firstHarvestFrom} – ${w.firstHarvestTo}${w.harvestEstimated ? '*' : ''}`}</span>
              </div>
            ))}
            <p className="mt-2 text-[11px] text-fg-3">Staggered follows Gardyn’s succession guidance: start the next yCube once the previous one is harvest-ready, plus 1–2 weeks (fast greens), 2–4 (long greens & herbs), 3–6 (beans, peas, cucumbers) or 6–10 (tomatoes, peppers, eggplant, strawberries).</p>
          </Card>
          <div className="flex flex-wrap items-end gap-2">
            <TextField label="Plan name" mono={false} value={name} onChange={setName} className="min-w-[220px]" />
            <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate({ id: opened?.id ?? `plan-${Date.now().toString(36)}`, name, model, mode, plants: request, ...(start && { start }), overrides })}>{opened ? 'Update plan' : 'Save plan'}</Button>
            <Button
              onClick={() => {
                setPicks({})
                choosePair(NO_MOVE)
                setOpened(null)
                setEdited(undefined)
              }}
            >
              Clear
            </Button>
          </div>
        </>
      )}

      <SectionLabel>Saved plans</SectionLabel>
      <SavedPlans
        plans={plans.data ?? []}
        catalog={everything.data?.plants ?? []}
        editing={opened?.id ?? null}
        onOpen={(p) => {
          setModel(p.model === 'studio' ? 'studio' : 'home')
          setPicks(Object.fromEntries(p.request.map(r => [r.plantId, r.count])))
          setMode(p.mode)
          setName(p.name)
          setOpened({ id: p.id, start: p.start, overrides: { ...DEFAULT_OVERRIDES, ...p.layout.overrides } })
          setEdited(undefined)
          setSelected(null)
          choosePair(NO_MOVE)
          document.getElementById('plan-layout')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
        }}
        onApply={id => apply.mutate({ id })}
        onRemove={id => remove.mutate({ id })}
      />
      <CustomPlantDialog open={editing !== null} plant={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />
      {apply.data && (
        <p className="text-[12px] text-fg-2">{`Applied: ${apply.data.seeded.length} pods seeded${apply.data.scheduled.length ? `, ${apply.data.scheduled.length} scheduled` : ''}.`}</p>
      )}
    </div>
  )
}
