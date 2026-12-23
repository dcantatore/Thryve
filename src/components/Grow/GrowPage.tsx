import { Link } from '@tanstack/react-router'
import { ArrowLeftRight, Box, Camera, ChevronDown, Info, List, Scissors, Trash2, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { Button, InlineError } from '@/src/components/ds/core'
import { Modal } from '@/src/components/ds/feedback'
import { SegmentedControl, TextField } from '@/src/components/ds/forms'
import { cn } from '@/lib/utils'
import { apiBase, trpc } from '@/src/utils/trpc'
import { LineChart } from '@/src/components/ds/charts'
import { useUnitLayout } from '@/src/components/Unit/useUnitLayout'
import { cameraOf, podRegions, type PodViews, type RegionCalibration } from '@/src/vision/regions'
import { thinCounts } from '@/src/care/chores'
import { makeCatalog, plantFacts } from '@/src/plants/catalog'
import { CATALOG } from './plants/catalog'
import { offZones } from './offZone'
import { PlantCare, thinShort, thinText } from './PlantCare'
import { PlantModel } from './PlantModel'
import { ProtocolCard } from './ProtocolCard'
import { SwapBanner, SwapProgress } from './SwapBanner'
import { PlantThumb, podFill, podForm } from './PlantThumb'
import { ageDays, GREEN_SEEN, heldFor, podPlaces, podShown, podSide, SHOWN_LABEL, SHOWN_TOKEN, towerShape, type PodShown } from './towerLayout'
import type { PodState } from './towerScene'
import { TowerView } from './TowerView'
import { useSwapPods } from './useSwapPods'
import { plantLight, podLight, ZONE_COLOR, ZONE_LABEL, type LightZone, type PodLight } from './lightZones'

type Stage = 'germination' | 'seedling' | 'vegetative' | 'harvest'
type PodStatus = 'empty' | 'seeded' | 'growing' | 'harvest' | 'attention'
const STAGES: { value: Stage, label: string }[] = [{ value: 'germination', label: 'germination' }, { value: 'seedling', label: 'seedling' }, { value: 'vegetative', label: 'vegetative' }, { value: 'harvest', label: 'harvest' }]
const STATUS: { value: PodStatus, label: string }[] = [{ value: 'empty', label: 'Empty' }, { value: 'seeded', label: 'Seeded' }, { value: 'growing', label: 'Growing' }, { value: 'harvest', label: 'Harvest' }, { value: 'attention', label: 'Attention' }]
const TREND: Record<string, string> = { growing: 'Growing', stalled: 'Stalled', declining: 'Shrinking' }
type View = 'pods' | 'tower'
const VIEW_KEY = 'seedypod.growView'
const VIEWS: { value: View, label: ReactNode }[] = [
  { value: 'pods', label: [<List key="i" size={16} aria-hidden="true" />, 'List'] },
  { value: 'tower', label: [<Box key="i" size={16} aria-hidden="true" />, 'Tower'] },
]
const PLANTS = [...new Set(CATALOG.map(e => e.name))].sort()
/** Catalog plants that grow best in `zone`, for an empty pod. */
const suitedTo = (zone: LightZone) => PLANTS.filter(p => plantLight(p)?.zone === zone)

function savedView(): View {
  try {
    return localStorage.getItem(VIEW_KEY) === 'tower' ? 'tower' : 'pods'
  }
  catch {
    return 'pods'
  }
}

export type GrowTab = 'protocol' | 'pods'
const TAB_KEY = 'seedypod.growTab'
const TABS = [{ value: 'protocol', label: 'Protocol' }, { value: 'pods', label: 'Pods' }] as const
export const isGrowTab = (v: unknown): v is GrowTab => TABS.some(t => t.value === v)

function savedTab(): GrowTab {
  try {
    return localStorage.getItem(TAB_KEY) === 'protocol' ? 'protocol' : 'pods'
  }
  catch {
    return 'pods'
  }
}

const pct = (v: number) => `${Math.round(v * 100)}%`
/** Leaf cover, or a dash while the plant is too small for the cameras to read. */
const coverText = (v: number) => (v < GREEN_SEEN ? '—' : pct(v))
/** "12 Oct"; a bare date ("2026-10-12") is read as that day wherever the browser is. */
const shortDate = (iso: string) => new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric', ...(iso.length === 10 ? { timeZone: 'UTC' } : null) })
const towerName = (i: number) => String.fromCharCode(65 + i)

/** The pods down each of the tower's columns, top first, where the 3D tower puts them: A holds 1, 4, 7… on a Home's three. `columns` is for a unit set up as neither a Home nor a Studio. */
function towersOf<T extends { slot: number }>(pods: T[], columns?: number): T[][] {
  if (pods.length === 0) return []
  const places = podPlaces(pods.length, columns)
  const n = towerShape(pods.length, columns).columns
  return Array.from({ length: n }, (_, c) => pods.filter((_, i) => places[i]?.column === c)).filter(t => t.length > 0)
}

/** Which camera sees a pod, and where in its frame: the box the analysers score, calibrated or the default. */
function podCrop(slot: number, views: PodViews, calibration?: RegionCalibration | null) {
  const camera = cameraOf(slot, views)
  const rect = camera ? podRegions(camera, calibration, views)[slot] : undefined
  return camera && rect ? { camera, rect } : null
}

const ROW_CLASS: Record<PodShown, string> = {
  attention: 'bg-surface border-pod-attention/50',
  ready: 'bg-surface border-pod-ready/30',
  soon: 'bg-surface border-line',
  growing: 'bg-surface border-line',
  seeded: 'bg-surface border-line',
  empty: 'bg-transparent border-line/60',
}

interface Draft { slot: number, plant: string, status: PodStatus, notes: string }

/**
 * The cycle over two tabs: its protocol, and the pods (three tower columns of
 * rows, or the 3D tower) with the picked pod down the right; on a phone the
 * panel drops below.
 */
export function GrowPage({ tab: asked, pod }: { tab?: GrowTab, pod?: number } = {}) {
  const utils = trpc.useUtils()
  const grow = trpc.grow.current.useQuery()
  const pods = trpc.grow.pods.useQuery()
  const harvest = trpc.grow.harvest.useQuery()
  const settings = trpc.settings.get.useQuery()
  const { columns } = useUnitLayout()
  // The grow protocol counts from the cycle and picks its track by the pods, so it's read again with them.
  const growChanged = () => {
    void utils.grow.invalidate()
    void utils.protocol.invalidate()
  }
  const start = trpc.grow.start.useMutation({ onSuccess: growChanged })
  const end = trpc.grow.end.useMutation({ onSuccess: growChanged })
  const setStage = trpc.grow.setStage.useMutation({ onSuccess: growChanged })
  const updatePod = trpc.grow.updatePod.useMutation({ onSuccess: growChanged })
  const markHarvested = trpc.grow.markHarvested.useMutation({ onSuccess: growChanged })
  const swapPods = useSwapPods()
  // The two pods of a swap still on its way to the unit.
  const busy = swapPods.isPending && swapPods.variables ? [swapPods.variables.a, swapPods.variables.b] : []
  // The pod whose yCube moved, while the one it swapped with is being picked.
  const [swapping, setSwapping] = useState<number | null>(null)
  const trends = trpc.vision.podTrends.useQuery()
  const sensors = trpc.sensors.latest.useQuery()
  const light = trpc.light.get.useQuery()
  // The unit's own plants, so a custom plant's pod gets its thinning count and light zones too.
  const custom = trpc.planner.catalog.useQuery({ custom: true })
  // `?pod=N` (from Home, the sidebar and search) opens that pod until another is picked.
  const [selected, setSelected] = useState<number | null>(() => {
    const n = Number(new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search).get('pod'))
    return Number.isInteger(n) && n > 0 ? n : null
  })
  // A pod to open, or a tab asked for by link, wins over the last tab used here.
  const [tab, setTab] = useState<GrowTab>(() => asked ?? (selected === null ? savedTab() : 'pods'))
  const chooseTab = (t: GrowTab) => {
    setTab(t)
    try {
      localStorage.setItem(TAB_KEY, t)
    }
    catch {
      // private window: the choice lasts for this visit
    }
  }
  // A link to another tab, or to a pod, while the page is open switches to it.
  const [lastAsked, setLastAsked] = useState({ tab: asked, pod })
  if (asked !== lastAsked.tab || pod !== lastAsked.pod) {
    setLastAsked({ tab: asked, pod })
    if (pod !== undefined && pod !== lastAsked.pod) {
      setSelected(pod)
      setTab('pods')
    }
    else if (asked) setTab(asked)
  }
  const [edited, setDraft] = useState<Draft | null>(null)
  const [name, setName] = useState('')
  const [view, setView] = useState<View>(savedView)
  const [noWebGL, setNoWebGL] = useState(false)
  const chooseView = (v: View) => {
    setView(v)
    try {
      localStorage.setItem(VIEW_KEY, v)
    }
    catch {
      // private window: the choice lasts for this visit
    }
  }
  const all = [...(pods.data ?? [])].sort((a, b) => a.slot - b.slot)
  const trendBySlot = new Map((trends.data ?? []).map(t => [t.slot, t]))
  const outlook = new Map((harvest.data ?? []).map(h => [h.slot, h]))
  const towerPods: PodState[] = all.map((p) => {
    const t = trendBySlot.get(p.slot)
    return { slot: p.slot, status: p.status, plant: p.plant, green: t?.green ?? null, verdict: t?.verdict, recent: t?.recent, notes: p.notes, ageDays: ageDays(p.plantedAt), statusSince: p.statusSince, harvest: outlook.get(p.slot) ?? null }
  })
  const towers = towersOf(towerPods, columns)
  const shownOf = new Map(towerPods.map(p => [p.slot, podShown(p)]))
  const swap = (a: number, b: number) => {
    setSwapping(null)
    if (a === b) return
    swapPods.mutate({ a, b })
    setSelected(b)
    setDraft(null)
  }
  const select = (slot: number) => {
    if (swapping !== null) return swap(swapping, slot)
    setSelected(slot)
    setDraft(null)
  }
  const saved = selected === null ? undefined : all.find(p => p.slot === selected)
  const draft: Draft | null = edited ?? (saved ? { slot: saved.slot, plant: saved.plant ?? '', status: saved.status, notes: saved.notes } : null)
  const dirty = !!draft && !!saved && (draft.plant !== (saved.plant ?? '') || draft.status !== saved.status || draft.notes !== saved.notes)
  const shown: View = noWebGL ? 'pods' : view
  const cycle = grow.data?.cycle
  const length = settings.data?.harvestReminderDays ?? 0
  // While the seedlings are young each planted pod says how many sprouts to keep, so none needs opening to find out.
  const plants = makeCatalog(custom.data?.plants ?? [])
  const toThin = cycle?.stage === 'germination' || cycle?.stage === 'seedling' ? all.filter(p => p.plant && p.status !== 'empty' && p.status !== 'harvest') : []
  const thinBySlot = new Map(toThin.flatMap((p) => {
    const plant = plants.find(p.plant as string)
    return plant ? [[p.slot, plantFacts(plant)] as const] : []
  }))
  const thinLine = toThin.length ? thinCounts(toThin, plants) : ''
  const offZone = offZones(all, plants, columns)
  const count = (s: PodShown) => towerPods.filter(p => shownOf.get(p.slot) === s).length
  const counts = [
    { label: 'growing', n: towerPods.length - count('ready') - count('attention') - count('empty'), token: SHOWN_TOKEN.growing },
    { label: 'ready', n: count('ready'), token: SHOWN_TOKEN.ready },
    { label: 'attention', n: count('attention'), token: SHOWN_TOKEN.attention },
    { label: 'empty', n: count('empty'), token: SHOWN_TOKEN.empty },
  ]

  return (
    <div className="flex flex-col gap-5 min-[900px]:pt-3">
      <div className="flex flex-wrap items-end gap-4">
        <div className="flex min-w-[240px] flex-1 flex-col gap-1">
          <h1 className="text-2xl font-semibold">Grow</h1>
          <div className="text-[13px] text-fg-2">{cycle ? [cycle.notes, `started ${shortDate(cycle.startedAt)}`].filter(Boolean).join(' · ') : 'No active cycle'}</div>
        </div>
        {cycle && <Button onClick={() => end.mutate()}>End cycle</Button>}
      </div>

      <section aria-label="Cycle" className="flex flex-wrap items-center gap-7 rounded-[14px] border border-line bg-surface px-5 py-[18px]">
        {cycle
          ? (
              <>
                <div className="flex items-baseline gap-2">
                  <div className="font-mono text-[28px] font-medium leading-none">{`Day ${grow.data?.day}`}</div>
                  {length > 0 && <div className="font-mono text-xs text-fg-3">{`of ~${length}`}</div>}
                </div>
                {cycle.stage !== 'ended' && <StageBar stage={cycle.stage} onChange={stage => setStage.mutate({ stage })} />}
                <div data-testid="pod-counts" className="flex flex-wrap gap-4 font-mono text-xs text-fg-2">
                  {counts.map(c => (
                    <span key={c.label} className="flex items-center gap-1.5">
                      <span className="size-[7px] rounded-full" style={{ background: c.token }} />
                      {`${c.n} ${c.label}`}
                    </span>
                  ))}
                </div>
              </>
            )
          : (
              <>
                <div className="flex min-w-[240px] flex-1 flex-col gap-1">
                  <div className="text-[15px] font-medium">No active cycle</div>
                  <div className="text-[13px] text-fg-2">Start a cycle to get thinning, root-check and harvest reminders.</div>
                </div>
                <TextField label="Cycle name" mono={false} value={name} onChange={setName} placeholder="e.g. Autumn greens" className="w-56" />
                <Button variant="primary" className="self-end" onClick={() => start.mutate({ notes: name.trim() })}>Start cycle</Button>
              </>
            )}
      </section>

      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line">
        <Tabs value={tab} onChange={chooseTab} />
        {tab === 'pods' && !noWebGL && (
          <SegmentedControl<View>
            ariaLabel="Pod view"
            size="sm"
            className="mb-1.5"
            value={shown}
            options={VIEWS}
            onChange={chooseView}
          />
        )}
      </div>

      {tab === 'protocol' && (
        <div role="tabpanel" id="grow-protocol" aria-labelledby="grow-tab-protocol">
          <ProtocolCard />
        </div>
      )}

      {tab === 'pods' && (
        <div role="tabpanel" id="grow-pods" aria-labelledby="grow-tab-pods" className="flex flex-wrap items-start gap-5">
          <div className="min-w-0 flex-1 basis-[480px]">
            {swapping !== null && <SwapBanner slot={swapping} plant={all.find(p => p.slot === swapping)?.plant} onCancel={() => setSwapping(null)} />}
            {busy.length > 0 && <SwapProgress a={busy[0] as number} b={busy[1] as number} />}
            {thinLine && (
              <p data-testid="thin-counts" className="mb-2.5 flex gap-2 text-[13px] leading-normal text-fg-2">
                <Scissors size={14} className="mt-[3px] shrink-0" aria-hidden="true" />
                {`Thin ${thinLine}.`}
              </p>
            )}
            {swapPods.error && <InlineError>{swapPods.error.message}</InlineError>}
            {shown === 'tower' && (
              <TowerView
                pods={towerPods}
                columns={columns}
                waterPct={sensors.data?.water_level_pct?.value ?? null}
                lightLevel={light.data?.on ? light.data.level : 0}
                selected={selected}
                onSelect={select}
                offZone={slot => offZone.get(slot)?.text}
                onUnavailable={() => setNoWebGL(true)}
              />
            )}
            {noWebGL && <p className="mb-2 text-xs text-fg-3">The 3D tower needs WebGL, which this browser doesn&apos;t offer, so the pods are shown as a list.</p>}
            {shown === 'pods' && (
              <div className="flex select-none flex-col gap-2.5 [-webkit-touch-callout:none] min-[640px]:flex-row" aria-label="Pod list">
                {towers.map((tower, i) => (
                  <div key={towerName(i)} className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <div className="mb-1 px-0.5 font-mono text-[10px] font-medium tracking-[0.1em] text-fg-3">
                      {`TOWER ${towerName(i)} · ${tower.length} ${tower.length === 1 ? 'POD' : 'PODS'}`}
                    </div>
                    {tower.map((p, row) => {
                      const s = shownOf.get(p.slot) ?? 'empty'
                      const cover = p.harvest?.cover ?? p.green ?? null
                      const picked = selected === p.slot
                      const thin = thinBySlot.get(p.slot)
                      const off = offZone.get(p.slot)
                      return (
                        <button
                          key={p.slot}
                          type="button"
                          draggable
                          onDragStart={e => e.dataTransfer.setData('text/plain', String(p.slot))}
                          onDragOver={e => e.preventDefault()}
                          onDrop={(e) => {
                            e.preventDefault()
                            swap(Number(e.dataTransfer.getData('text/plain')), p.slot)
                          }}
                          onClick={() => select(p.slot)}
                          aria-pressed={picked}
                          aria-busy={busy.includes(p.slot) || undefined}
                          aria-label={`${p.slot} ${p.plant ?? 'empty'}`}
                          className={cn('flex min-h-[44px] w-[90%] items-center gap-2.5 rounded-[9px] border px-2.5 py-[9px] text-left transition-colors hover:border-pod-empty', podSide(row) === 1 ? 'self-end' : 'self-start', picked ? 'border-fg-2 bg-active' : ROW_CLASS[s], busy.includes(p.slot) && 'animate-pulse motion-reduce:animate-none')}
                        >
                          <span className="w-4 font-mono text-[10px] text-fg-3">{p.slot}</span>
                          <span className="size-[7px] shrink-0 rounded-full" style={{ background: s === 'empty' ? 'var(--border-2)' : SHOWN_TOKEN[s] }} />
                          <PlantThumb plant={p.plant} stage={podForm(p)} size={32} fill={podFill(p)} />
                          <span className={cn('min-w-0 flex-1 truncate text-[13px]', s === 'empty' ? 'text-pod-empty' : 'text-fg')}>{p.plant ?? (s === 'empty' ? 'Empty · plant' : '')}</span>
                          {off && <span role="img" aria-label={off.text} title={off.text} className="shrink-0 text-fg-2"><Info size={14} aria-hidden="true" /></span>}
                          {thin && <span data-testid="pod-thin" className="shrink-0 font-mono text-[11px] text-fg-2" title={thin.thinEstimated ? `${thinText(thin)}, Gardyn’s rule for its kind` : thinText(thin)}>{thinShort(thin)}</span>}
                          {s !== 'empty' && cover !== null && <span className="font-mono text-[11px] text-fg-3" title={cover < GREEN_SEEN ? 'Too small for the cameras to read yet' : undefined}>{coverText(cover)}</span>}
                        </button>
                      )
                    })}
                  </div>
                ))}
              </div>
            )}
          </div>

          <aside
            aria-label={draft ? `Pod ${draft.slot}` : 'Selected pod'}
            className="flex w-full shrink-0 flex-col gap-4 rounded-[14px] border border-line bg-surface p-[18px] min-[900px]:sticky min-[900px]:top-7 min-[900px]:w-[300px]"
          >
            {draft && saved
              ? (
                  <PodPanel
                    pod={towerPods.find(p => p.slot === draft.slot) ?? { slot: draft.slot, status: saved.status, plant: saved.plant }}
                    tower={towerName(Math.max(0, towers.findIndex(t => t.some(p => p.slot === draft.slot))))}
                    coverPerDay={outlook.get(draft.slot)?.coverPerDay ?? null}
                    light={podLight(towerPods, draft.slot, draft.plant.trim() || null, columns)}
                    plantedAt={saved.plantedAt}
                    draft={draft}
                    dirty={dirty}
                    saving={updatePod.isPending}
                    onChange={setDraft}
                    onClose={() => {
                      setSelected(null)
                      setDraft(null)
                    }}
                    onSave={() => updatePod.mutate({ slot: draft.slot, plant: draft.plant.trim() || null, status: draft.status, notes: draft.notes, plantedAt: draft.status === 'seeded' && saved.status !== 'seeded' ? new Date().toISOString().slice(0, 10) : undefined }, { onSuccess: () => setDraft(null) })}
                    onRevert={() => setDraft(null)}
                    onHarvested={() => markHarvested.mutate({ slot: draft.slot })}
                    onDismiss={() => updatePod.mutate({ slot: draft.slot, status: 'growing' }, { onSuccess: () => setDraft(null) })}
                    onSwap={() => setSwapping(draft.slot)}
                    onEmpty={() => updatePod.mutate({ slot: draft.slot, plant: null, plantedAt: null, status: 'empty', notes: '' }, { onSuccess: () => setDraft(null) })}
                  />
                )
              : (
                  <div className="flex flex-col gap-1">
                    <div className="text-[15px] font-medium">Pods</div>
                    <p className="text-[13px] text-fg-2">{`Click a pod ${shown === 'tower' ? 'on the tower' : 'in the list'} to see and edit it.${shown === 'pods' ? ' Drag one onto another to swap them after moving their yCubes.' : ''}`}</p>
                  </div>
                )}
          </aside>
        </div>
      )}
    </div>
  )
}

/** Protocol and Pods, as underlined tabs over the page, as on Analysis. */
function Tabs({ value, onChange }: { value: GrowTab, onChange: (t: GrowTab) => void }) {
  return (
    <div role="tablist" aria-label="Grow sections" className="flex gap-[22px] text-sm">
      {TABS.map(t => (
        <button
          key={t.value}
          type="button"
          role="tab"
          id={`grow-tab-${t.value}`}
          aria-selected={value === t.value}
          aria-controls={`grow-${t.value}`}
          className={cn('-mb-px cursor-pointer border-0 border-b-2 bg-transparent px-0 pb-2 pt-0', value === t.value ? 'border-fg text-fg' : 'border-transparent text-fg-3 hover:text-fg')}
          onClick={() => onChange(t.value)}
        >
          {t.label}
        </button>
      ))}
    </div>
  )
}

/** The cycle's stages left to right, filled up to today's; today's label picks the stage. */
function StageBar({ stage, onChange }: { stage: string, onChange: (stage: Stage) => void }) {
  const at = STAGES.findIndex(s => s.value === stage)
  return (
    <div className="flex min-w-[240px] flex-1 flex-col gap-1.5">
      <div className="flex h-1.5 gap-[3px]">
        {STAGES.map((s, i) => <div key={s.value} className={cn('flex-1 rounded-[3px]', i <= at ? 'bg-meter' : 'bg-line')} />)}
      </div>
      <div className="flex font-mono text-[10px] text-fg-3">
        {STAGES.map((s, i) => i === at
          ? (
              <span key={s.value} className="relative flex flex-1 items-center">
                <select
                  aria-label="Stage"
                  value={s.value}
                  onChange={e => onChange(e.target.value as Stage)}
                  className="cursor-pointer appearance-none bg-transparent pr-3 font-mono text-[10px] text-fg outline-none [field-sizing:content]"
                >
                  {STAGES.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
                <ChevronDown size={10} className="pointer-events-none -ml-2.5 text-fg" />
              </span>
            )
          : <span key={s.value} className="flex-1">{s.label}</span>)}
      </div>
    </div>
  )
}

/** The latest still from the camera that sees `slot`, cut to that pod's crop. */
function PodCrop({ slot }: { slot: number }) {
  const regions = trpc.vision.regions.useQuery()
  const { views } = useUnitLayout()
  const camera = cameraOf(slot, views)
  const own = regions.data?.find(r => r.camera === camera)
  const crop = podCrop(slot, views, camera && own ? { [camera]: Object.fromEntries(own.regions.map(({ slot: s, x, y, w, h }) => [s, { x, y, w, h }])) } : null)
  const list = trpc.camera.list.useQuery({ camera: crop?.camera ?? 'upper', limit: 1 }, { enabled: crop !== null })
  const [aspect, setAspect] = useState<number | null>(null)
  if (!crop) return null
  const frame = list.data?.[0]
  const src = frame ? (frame.path.startsWith('data:') ? frame.path : `${apiBase()}${frame.url}`) : null
  const { rect } = crop
  const ago = heldFor(frame?.ts)
  return (
    <div className="relative overflow-hidden rounded-[10px] bg-app" style={{ aspectRatio: aspect ?? 2 }} data-aspect={aspect ?? undefined}>
      {src
        ? (
            <img
              src={src}
              alt={`Pod ${slot} on the ${crop.camera} camera`}
              className="absolute left-0 top-0 max-w-none"
              style={{ width: `${100 / rect.w}%`, transform: `translate(-${rect.x * 100}%, -${rect.y * 100}%)` }}
              onLoad={(e) => {
                // The drawn size, not the natural one: an SVG still without a width reports 300×150.
                const { offsetWidth: w, offsetHeight: h } = e.currentTarget
                if (w > 0 && h > 0) setAspect((rect.w * w) / (rect.h * h))
              }}
            />
          )
        : <div className="flex h-full items-center justify-center font-mono text-[11px] text-pod-empty">{`no photo yet · ${crop.camera} camera`}</div>}
      {src && <span className="absolute bottom-1.5 left-2 rounded bg-app/70 px-1.5 py-0.5 font-mono text-[10px] text-fg-3">{`${crop.camera} camera${ago ? ` · ${ago === 'now' ? 'just now' : `${ago} ago`}` : ''}`}</span>}
    </div>
  )
}

function Row({ label, children, last }: { label: string, children: ReactNode, last?: boolean }) {
  return (
    <div className={cn('flex items-center justify-between gap-3 py-2.5 text-[13px]', !last && 'border-b border-line/70')}>
      <span className="shrink-0 text-fg-2">{label}</span>
      {children}
    </div>
  )
}

const INLINE = 'min-w-0 flex-1 bg-transparent text-right text-fg outline-none placeholder:text-fg-3'

function PodPanel({ pod, tower, coverPerDay, light, plantedAt, draft, dirty, saving, onChange, onClose, onSave, onRevert, onHarvested, onDismiss, onSwap, onEmpty }: {
  pod: PodState
  tower: string
  /** Leaf cover gained a day, from the harvest outlook. */
  coverPerDay: number | null
  /** The pod's light zone, and advice when the plant in the draft would suit another. */
  light: PodLight | null
  plantedAt: string | null
  draft: Draft
  dirty: boolean
  saving: boolean
  onChange: (d: Draft) => void
  onClose: () => void
  onSave: () => void
  onRevert: () => void
  onHarvested: () => void
  onDismiss: () => void
  /** Start picking the pod to swap this one with. */
  onSwap: () => void
  /** Clear the pod: no plant, sow date or notes. */
  onEmpty: () => void
}) {
  const shown = podShown(pod)
  const [emptying, setEmptying] = useState(false)
  const form = podForm(pod)
  const h = pod.harvest ?? null
  const cover = h?.cover ?? pod.green ?? null
  const since = heldFor(pod.statusSince)
  const note = pod.notes?.trim()
  const reason = shown === 'attention' ? note || 'Marked for attention on Grow.' : h?.reason ?? ''
  const recent = pod.recent ?? []
  const perDay = typeof coverPerDay === 'number' ? `${coverPerDay >= 0 ? '+' : '−'}${Math.abs(coverPerDay * 100).toFixed(1)}% a day` : null
  const verdict = pod.verdict ? TREND[pod.verdict] : undefined
  const trend = verdict ? `${verdict}${perDay ? `, ${perDay}` : ''}.` : perDay ? `${perDay} over the recent photos.` : 'Not enough photos yet for a trend.'
  const harvestWindow = h?.window ? `day ${h.window.source === 'camera' ? '~' : ''}${Math.round(h.window.start)}–${Math.round(h.window.end)}` : '—'
  return (
    <>
      <div className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="font-mono text-[11px] tracking-[0.06em] text-fg-3">{`POD ${pod.slot} · TOWER ${tower}`}</div>
          <div className="truncate text-[19px] font-medium">{pod.plant ?? 'Empty'}</div>
        </div>
        <button type="button" aria-label="Close" onClick={onClose} className="cursor-pointer text-fg-3 hover:text-fg"><X size={16} /></button>
      </div>

      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2 text-sm font-medium" style={{ color: shown === 'empty' ? 'var(--text-2)' : SHOWN_TOKEN[shown] }}>
          <span className="size-[7px] rounded-full" style={{ background: SHOWN_TOKEN[shown] }} />
          {SHOWN_LABEL[shown]}
          {since && shown !== 'empty' && <span className="font-mono text-[11px] font-normal text-fg-3">{`· ${since}`}</span>}
        </div>
        {reason && <p className="text-[13px] leading-normal text-fg-2">{reason}</p>}
      </div>

      {form !== 'none' && <PlantModel key={`${pod.slot}|${pod.plant ?? ''}|${form}`} plant={pod.plant} today={form} seed={pod.slot} />}

      {pod.status !== 'empty' && <PodCrop slot={pod.slot} />}

      {pod.status !== 'empty' && (
        <div className="flex flex-col gap-2">
          <div className="flex justify-between font-mono text-[10px] font-medium tracking-[0.1em] text-fg-3">
            <span>LEAF COVER</span>
            <span className="text-fg" title={cover !== null && cover < GREEN_SEEN ? 'Too small for the cameras to read yet' : undefined}>{cover === null ? '—' : coverText(cover)}</span>
          </div>
          {recent.length > 1 && <LineChart series={[{ data: recent, color: 'var(--pod-ok)', width: 1.5 }]} height={40} />}
          <div className="text-xs text-fg-3">{trend}</div>
        </div>
      )}

      <div className="flex flex-col border-t border-line">
        <Row label="Plant">
          <span className="flex min-w-0 flex-1 items-center gap-1">
            <input aria-label="Plant" list="grow-plants" value={draft.plant} onChange={e => onChange({ ...draft, plant: e.target.value })} placeholder="Pick a plant" className={INLINE} />
            <ChevronDown size={16} className="pointer-events-none shrink-0 text-fg-2" />
            <datalist id="grow-plants">{PLANTS.map(p => <option key={p} value={p} />)}</datalist>
          </span>
        </Row>
        <Row label="Status">
          <span className="flex items-center gap-1">
            <select aria-label="Status" value={draft.status} onChange={e => onChange({ ...draft, status: e.target.value as PodStatus })} className="cursor-pointer appearance-none bg-transparent text-right text-fg outline-none [field-sizing:content]">
              {STATUS.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
            <ChevronDown size={16} className="pointer-events-none shrink-0 text-fg-2" />
          </span>
        </Row>
        <Row label="Notes">
          <input aria-label="Notes" value={draft.notes} onChange={e => onChange({ ...draft, notes: e.target.value })} placeholder="Add a note" className={INLINE} />
        </Row>
        {light && (
          <Row label="Light zone">
            <span className="flex items-center gap-2">
              <span className="size-[7px] rounded-full" style={{ background: ZONE_COLOR[light.zone] }} />
              {ZONE_LABEL[light.zone]}
            </span>
          </Row>
        )}
        {light && !draft.plant.trim() && <p data-testid="placement-advice" className="border-b border-line/70 py-2.5 text-xs leading-normal text-fg-2">{`Suits this pod: ${suitedTo(light.zone).slice(0, 6).join(', ')}.`}</p>}
        {light?.advice && <p data-testid="placement-advice" className="border-b border-line/70 py-2.5 text-xs leading-normal text-fg-2">{light.advice}</p>}
        <Row label="Seeded"><span className="font-mono">{plantedAt ? shortDate(plantedAt) : '—'}</span></Row>
        <Row label="Harvest window" last><span className="font-mono">{harvestWindow}</span></Row>
      </div>

      {pod.plant && pod.status !== 'empty' && <PlantCare plant={pod.plant} />}

      {dirty
        ? (
            <div className="flex gap-2">
              <Button variant="primary" full disabled={saving} onClick={onSave}>Save</Button>
              <Button onClick={onRevert}>Revert</Button>
            </div>
          )
        : (
            <div className="flex gap-2">
              <Link to="/cameras" className="flex flex-1 items-center justify-center gap-1.5 rounded-ctl border border-line-2 p-[9px] text-[13px] text-fg hover:bg-active">
                <Camera size={16} />
                Photos
              </Link>
              {shown === 'ready' && <Button onClick={onHarvested}>Mark harvested</Button>}
              {shown === 'attention' && <Button className="text-fg-2" onClick={onDismiss}>Dismiss</Button>}
              <Button icon={ArrowLeftRight} onClick={onSwap} title="After moving its yCube to another pod">Swap</Button>
            </div>
          )}
      {!dirty && (pod.plant || pod.status !== 'empty') && (
        <button type="button" onClick={() => setEmptying(true)} className="flex cursor-pointer items-center gap-1.5 self-start bg-transparent text-[12px] text-fg-3 hover:text-fg">
          <Trash2 size={14} aria-hidden="true" />
          Empty pod
        </button>
      )}
      <Modal
        open={emptying}
        onClose={() => setEmptying(false)}
        title={`Empty pod ${pod.slot}?`}
        icon={Trash2}
        footer={(
          <div className="flex gap-2">
            <Button
              variant="primary"
              onClick={() => {
                onEmpty()
                setEmptying(false)
              }}
            >
              Empty pod
            </Button>
            <Button onClick={() => setEmptying(false)}>Cancel</Button>
          </div>
        )}
      >
        <p className="text-[13px] text-fg-2">{`This clears ${pod.plant ?? 'the pod'}, its sow date and notes. Camera history stays with the pod's position.`}</p>
      </Modal>
    </>
  )
}
