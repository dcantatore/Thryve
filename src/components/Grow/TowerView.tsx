import { useEffect, useRef, useState, type ReactNode } from 'react'
import type * as RendererModule from './towerRenderer'
import type { Carry, TowerMount } from './towerRenderer'
import type { PodHarvest, PodState, TowerPart, TowerTarget } from './towerScene'
import { TowerWireframe } from './TowerWireframe'
import { PlantThumb, podForm } from './PlantThumb'
import { noteThreeLoaded } from './plantThumbs'
import { heldFor, podShown, SHOWN_LABEL, SHOWN_TOKEN, STATUS_LABEL, STATUS_TOKEN } from './towerLayout'
import { MODEL_NAME, podLight, towerModel, ZONE_COLOR, ZONE_LABEL, ZONE_WHERE, ZONES, type PodLight } from './lightZones'
import { cn } from '@/lib/utils'
import { EyeOff, Info, Scissors, Sun, TriangleAlert, X } from 'lucide-react'

/**
 * Whether the browser has WebGL at all. A real probe would create a throwaway
 * GL context, which can block for seconds; the renderer's own context failing
 * is the real test, and it falls back the same way.
 */
export function hasWebGL(): boolean {
  return typeof window !== 'undefined' && typeof window.WebGLRenderingContext !== 'undefined'
}

let loading: Promise<typeof RendererModule> | null = null
/** Starts fetching the renderer (and three.js) once, without waiting for any data. */
export const loadRenderer = () => (loading ??= import('./towerRenderer').then((m) => {
  noteThreeLoaded()
  return m
}))

/** How far from the viewport the download starts, so a tower scrolled to is nearly there. */
const NEAR_VIEWPORT = '300px'

const LEGEND = (['growing', 'harvest', 'attention', 'seeded'] as const).map(status => ({ status, token: STATUS_TOKEN[status] }))
/** Room the readout needs beside its leader line before it flips to the other side. */
const LABEL_W = 280
/** The right-hand panel's width, and what it takes from the tower's room with its margin. */
const ASIDE_W = 300
const ASIDE_RESERVE = ASIDE_W + 24
const ASIDE_MIN = 900

const ZONES_KEY = 'seedypod.lightZones'
function savedZones(): boolean {
  try {
    return localStorage.getItem(ZONES_KEY) === 'on'
  }
  catch {
    return false
  }
}

const isFlagged = (p: PodState) => !!p.seenEmpty || ['attention', 'ready'].includes(podShown(p))
/** What a pod's flag and callout say when the cameras see it empty. */
const SEEN_EMPTY = 'Cameras see this pod empty'
/** Where a flag sits beside its pod's collar; a picked flagged pod's callout starts here. */
const FLAG_OFFSET = { x: 22, y: -22 }

/** A pod that wants doing something about, pinned to it whether or not it's picked; picked, it's ringed and its callout leads from it. One the cameras see empty gets a quiet grey flag. */
function PodFlag({ pod, at, picked, onSelect }: { pod: PodState, at: { x: number, y: number }, picked: boolean, onSelect: (slot: number) => void }) {
  const shown = podShown(pod)
  const color = pod.seenEmpty ? 'var(--text-3)' : SHOWN_TOKEN[shown]
  const Icon = pod.seenEmpty ? EyeOff : shown === 'ready' ? Scissors : TriangleAlert
  return (
    <button
      type="button"
      aria-label={`Pod ${pod.slot}: ${pod.seenEmpty ? SEEN_EMPTY : SHOWN_LABEL[shown]}`}
      aria-pressed={picked}
      onClick={() => onSelect(pod.slot)}
      className={cn('absolute grid size-5 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full shadow-[var(--shadow-dialog)] ring-2 ring-[var(--surface-app)]', picked ? 'z-[7] outline outline-2 outline-offset-2 outline-[var(--text-1)]' : 'z-[4]')}
      style={{ left: at.x + FLAG_OFFSET.x, top: at.y + FLAG_OFFSET.y, background: color }}
    >
      {shown === 'attention' && !pod.seenEmpty && !picked && <span className="absolute inset-0 rounded-full opacity-60 motion-safe:animate-ping" style={{ background: color }} />}
      <Icon size={11} strokeWidth={2.5} className="relative text-[var(--surface-card)]" />
    </button>
  )
}

/** Where a pod's off-zone mark sits beside its collar, across from its flag. */
const MARK_OFFSET = { x: -22, y: -22 }

/** A planted pod in a light zone its plant doesn't tolerate: a quiet mark that says so on hover. It only informs; the pod still picks, drags and swaps as any other. */
function ZoneMark({ slot, text, at }: { slot: number, text: string, at: { x: number, y: number } }) {
  return (
    <span
      role="img"
      aria-label={`Pod ${slot}: ${text}`}
      title={text}
      className="absolute z-[4] grid size-[18px] -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-surface text-fg-2 shadow-[var(--shadow-dialog)] ring-1 ring-line-2"
      style={{ left: at.x + MARK_OFFSET.x, top: at.y + MARK_OFFSET.y }}
    >
      <Info size={12} strokeWidth={2} aria-hidden="true" />
    </span>
  )
}

/**
 * Where a pod sits in its grow (layout 1b): seeded at the left, grown so far
 * up to the harvest window, the window shaded, a tick for today. A window the
 * camera estimated reads "~".
 */
export function HarvestTimeline({ window: w, age }: { window: NonNullable<PodHarvest['window']>, age: number }) {
  const max = Math.max(w.end, age, 1)
  const x = (d: number) => `${(Math.max(0, Math.min(d, max)) / max) * 100}%`
  const about = w.source === 'camera' ? '~' : ''
  return (
    <div className="flex w-full flex-col gap-[7px]" role="img" aria-label={`Day ${Math.floor(age)}; harvest window ${about}${Math.round(w.start)}–${Math.round(w.end)} days`}>
      <div className="relative h-1.5 rounded-[3px] bg-line">
        <div className="absolute inset-y-0 left-0 rounded-l-[3px]" style={{ width: x(w.start), background: 'color-mix(in oklab, var(--pod-ok) 50%, transparent)' }} />
        <div className="absolute inset-y-0 rounded-r-[3px]" style={{ left: x(w.start), width: `calc(${x(w.end)} - ${x(w.start)})`, background: 'color-mix(in oklab, var(--pod-ready) 35%, transparent)' }} />
        <div data-testid="timeline-today" className="absolute -top-1 h-3.5 w-0.5 -translate-x-1/2 rounded-[1px] bg-fg" style={{ left: x(age) }} />
      </div>
      <div className="relative h-3 whitespace-nowrap font-mono text-[10px] text-fg-3">
        <span className="absolute left-0">seeded</span>
        <span className="absolute -translate-x-1/2" style={{ left: x(w.start) }}>{`${about}${Math.round(w.start)} d`}</span>
        <span className="absolute -translate-x-full" style={{ left: x(w.end) }}>{`${about}${Math.round(w.end)} d`}</span>
      </div>
    </div>
  )
}

const pct = (v: number) => `${Math.round(v * 100)}%`

/**
 * A pod's card, pinned to it by a leader line (sleepypod's bed callouts), in
 * the Pod Card board's layout 1b. Hovered, it names the pod and its state with
 * how long it has held, and offers the click to pin it. Pinned (the picked
 * pod), it adds where the pod sits in its grow, the state's reason as one
 * sentence, and `action`; `onClose` unpins it. The plant name is neutral and
 * the state carries the colour. It sits outward from the tower, on whichever
 * side has room, clear of the `reserve` pixels a panel covers. `hint` replaces
 * the hovered card's offer of a click.
 */
export function PodCallout({ pod, at: collar, width, height, reserve = 0, pinned = true, onClose, action, now, light, thin, hint = 'Click to pin' }: { pod: PodState, at: { x: number, y: number }, width: number, height: number, reserve?: number, pinned?: boolean, onClose?: () => void, action?: ReactNode, now?: Date, light?: PodLight | null, thin?: string, hint?: string }) {
  const shown = podShown(pod)
  const color = SHOWN_TOKEN[shown]
  const flagged = isFlagged(pod)
  // A flagged pod's line leads from its flag, which marks it already; any other gets a ring on its collar.
  const at = flagged ? { x: collar.x + FLAG_OFFSET.x, y: collar.y + FLAG_OFFSET.y } : collar
  const room = (side: number) => (side > 0 ? width - reserve - at.x : at.x) - 124
  let side = at.x > (width - reserve) / 2 ? 1 : -1
  if (room(side) < LABEL_W && room(-side) > room(side)) side = -side
  const up = at.y > 140 ? -1 : 1
  // A long arm, so the card clears the neighbouring pods.
  const elbow = { x: at.x + side * 36, y: Math.min(height - 220, at.y + up * 48) }
  const end = { x: elbow.x + side * 88, y: elbow.y }
  const h = pod.harvest ?? null
  const age = typeof pod.ageDays === 'number' ? pod.ageDays : null
  const cover = h?.cover ?? (typeof pod.green === 'number' ? pod.green : null)
  const coverNote = cover === null || !h ? '' : `Leaf cover ${pct(cover)}, ${cover >= h.targetCover ? 'above' : 'behind'} the ${pct(h.targetCover)} target.`
  const note = pod.notes ? (/[.!?]$/.test(pod.notes.trim()) ? pod.notes.trim() : `${pod.notes.trim()}.`) : 'Marked for attention on Grow.'
  const sentence = pod.seenEmpty ? `${SEEN_EMPTY}.` : shown === 'attention' ? [note, coverNote].filter(Boolean).join(' ') : h?.reason || coverNote
  const timeline = h?.window && age !== null && shown !== 'empty' ? h.window : null
  // A pod still growing says when it's due; any other, how long it has been as it is.
  const due = (shown === 'growing' || shown === 'soon') && typeof h?.daysToReady === 'number' && h.daysToReady > 0 ? `harvest in ~${Math.max(1, Math.round(h.daysToReady))} d` : null
  const timing = due ?? (shown === 'empty' ? null : heldFor(pod.statusSince, now))
  const details = pinned && (timeline || sentence || action || light?.advice)
  return (
    <>
      <svg className="pointer-events-none absolute inset-0 z-[5] size-full" aria-hidden="true">
        <polyline points={`${at.x},${at.y} ${elbow.x},${elbow.y} ${end.x},${end.y}`} fill="none" stroke="var(--text-3)" strokeWidth={1} />
        {!flagged && (
          <>
            <circle cx={at.x} cy={at.y} r={10} fill="none" stroke="var(--text-1)" strokeWidth={1.5} />
            <circle cx={at.x} cy={at.y} r={3} fill="var(--text-1)" />
          </>
        )}
      </svg>
      <div
        data-testid="pod-callout"
        data-state={pinned ? 'pinned' : 'hover'}
        role="group"
        aria-label={`Pod ${pod.slot}`}
        className="absolute z-[6] flex w-[272px] flex-col gap-3 rounded-xl border border-line bg-surface/95 px-4 py-3.5 shadow-[0_12px_32px_rgba(0,0,0,.4)] backdrop-blur-md"
        style={side > 0 ? { top: end.y - 22, left: end.x } : { top: end.y - 22, right: width - end.x }}
      >
        <div className="flex items-start gap-2">
          <PlantThumb plant={pod.plant} stage={podForm(pod)} size={40} className="self-center" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="font-mono text-[11px] uppercase tracking-[.06em] text-fg-3">{`Pod ${pod.slot}`}</div>
            <div className="truncate text-[18px] font-medium text-fg">{pod.plant ?? 'Empty'}</div>
          </div>
          {pinned && onClose && (
            <button type="button" aria-label={`Close pod ${pod.slot}`} onClick={onClose} className="p-0.5 text-fg-3 hover:text-fg">
              <X size={16} strokeWidth={1.75} />
            </button>
          )}
        </div>
        <div className="flex items-center gap-2 text-[13px]">
          <span className="flex items-center gap-2 font-medium" style={{ color }}>
            <span className="size-[7px] rounded-full" style={{ background: color }} />
            {pod.planned ? 'Planned' : SHOWN_LABEL[shown]}
          </span>
          {timing && <span className="font-mono text-[11px] text-fg-3">{`· ${timing}`}</span>}
        </div>
        {light && (
          <div data-testid="callout-zone" className="flex items-center gap-2 text-xs text-fg-2">
            <span className="size-[7px] rounded-full" style={{ background: ZONE_COLOR[light.zone] }} />
            {ZONE_LABEL[light.zone]}
          </div>
        )}
        {thin && (
          <div data-testid="callout-thin" className="flex items-center gap-2 text-xs text-fg-2">
            <Scissors size={12} className="-mx-[2.5px] shrink-0" aria-hidden="true" />
            {thin}
          </div>
        )}
        {details && (
          <div className="flex flex-col gap-3 border-t border-line pt-3">
            {timeline && age !== null && <HarvestTimeline window={timeline} age={age} />}
            {sentence && <p className="text-[13px] leading-normal text-pretty text-fg-2">{sentence}</p>}
            {light?.advice && <p className="text-[13px] leading-normal text-pretty text-fg-2">{light.advice}</p>}
            {action && <div className="flex gap-2">{action}</div>}
          </div>
        )}
        {!pinned && <div className="font-mono text-[10px] text-fg-3">{hint}</div>}
      </div>
    </>
  )
}

/**
 * The tower in 3D (three.js, loaded on demand), filling the viewport's height.
 * Drag to turn it, ⌘/Ctrl-scroll to zoom, double-click to reset; click a pod to
 * pick it, or the light bars or tank to open their control (`onPart`). Hovering
 * names what's under the pointer and previews a pod's callout. The picked pod's
 * callout is pinned to it, with `podAction` under its readout, until `onClose`.
 * `controls` sits along the top left, `status` along the top right; the legend
 * (unless `legend` is false) and the hint along the bottom.
 * `aside` is a panel down the right on a wide view, with the tower moved over
 * to centre in the rest. The light-zone toggle by the legend colours the pods
 * by how much light they get, for placing plants; `zones` fixes that on or
 * off and drops the toggle. Calls `onUnavailable` without WebGL.
 * With `onSwap`, a drag that starts on a pod carries it instead of turning the
 * tower, the pod under it ringed with its callout, and letting go over another
 * pod swaps them. `offZone` marks each planted pod its plant's light doesn't
 * suit, saying why on hover.
 */
export function TowerView({ pods, columns, waterPct, lightLevel, pumpOn = false, selected = null, onSelect, onClose, onPart, onSwap, partLabels, controls, status, podAction, aside, legend = true, zones: fixedZones, thin, offZone, onUnavailable }: {
  pods: PodState[]
  /** The tower's columns when the unit was set up as neither a Home nor a Studio; unset, by its pod count. */
  columns?: number
  waterPct: number | null
  lightLevel: number
  pumpOn?: boolean
  selected?: number | null
  onSelect: (slot: number) => void
  /** Unpins the picked pod's callout; without it the callout has no close button. */
  onClose?: () => void
  onPart?: (part: TowerPart) => void
  /** A pod carried onto another; without it a drag from a pod turns the tower. */
  onSwap?: (from: number, to: number) => void
  /** What hovering a part says, e.g. "Grow light · 77%". */
  partLabels?: Partial<Record<TowerPart, string>>
  controls?: ReactNode
  status?: ReactNode
  podAction?: ReactNode
  aside?: ReactNode
  legend?: boolean
  /** Colour by light zone (true) or status (false) throughout, with no toggle. */
  zones?: boolean
  /** How many sprouts to keep in a pod ("Keep 3 sprouts"), for its callout. */
  thin?: (slot: number) => string | undefined
  /** Why a pod sits outside the light zones its plant tolerates ("Low light; Tokyo Bekana wants high"), for its mark. */
  offZone?: (slot: number) => string | undefined
  onUnavailable: () => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const mount = useRef<TowerMount | null>(null)
  const [hover, setHover] = useState<TowerTarget | null>(null)
  const [ready, setReady] = useState(false)
  const [anchors, setAnchors] = useState<{ width: number, height: number, at: Map<number, { x: number, y: number }> } | null>(null)
  // The pods with something pinned to them: the picked one, and any to harvest or seeing to.
  const pinned = useRef<number[]>([])
  const anchorKey = useRef('')
  const latest = useRef({ onSelect, onPart, onSwap, onUnavailable, hasAside: aside != null })
  useEffect(() => {
    latest.current = { onSelect, onPart, onSwap, onUnavailable, hasAside: aside != null }
  }, [onSelect, onPart, onSwap, onUnavailable, aside])
  // A Home's 30 until the pods arrive, so the download and the data load at the same time.
  const podCount = pods.length || 30
  const [preloaded, setPreloaded] = useState<Promise<typeof RendererModule | null> | null>(null)
  const [carry, setCarry] = useState<Carry | null>(null)
  // While a pod is carried, the pod it would land on stands in for the hovered one.
  const hovered = carry ? carry.over : hover?.kind === 'pod' ? hover.slot : null
  const [chosenZones, setZones] = useState(savedZones)
  const zones = fixedZones ?? chosenZones
  const toggleZones = () => {
    setZones(!chosenZones)
    try {
      localStorage.setItem(ZONES_KEY, chosenZones ? 'off' : 'on')
    }
    catch {
      // private window: the choice lasts for this visit
    }
  }
  const model = towerModel(podCount, columns)

  // The wireframe stands in until the tower comes near the viewport; three.js is the page's biggest download.
  useEffect(() => {
    const el = host.current
    if (!el || !hasWebGL()) return
    const load = () => setPreloaded(loadRenderer().catch(() => null))
    if (typeof IntersectionObserver === 'undefined') return load()
    const near = new IntersectionObserver((seen) => {
      if (seen.some(e => e.isIntersecting)) {
        near.disconnect()
        load()
      }
    }, { rootMargin: NEAR_VIEWPORT })
    near.observe(el)
    return () => near.disconnect()
  }, [])

  useEffect(() => {
    if (!hasWebGL()) {
      latest.current.onUnavailable()
      return
    }
    const el = host.current
    if (!el || !preloaded) return
    let alive = true
    void preloaded.then((mod) => {
      if (!alive) return
      if (!mod) throw new Error('the 3D view failed to load')
      const { mountTower } = mod
      mount.current = mountTower(el, {
        podCount,
        columns,
        onHover: setHover,
        onSelect: (t) => {
          if (t.kind === 'pod') latest.current.onSelect(t.slot)
          else latest.current.onPart?.(t.part)
        },
        carryPods: () => latest.current.onSwap != null,
        onCarry: setCarry,
        onDrop: (from, to) => latest.current.onSwap?.(from, to),
        onReady: () => setReady(true),
        onFail: () => latest.current.onUnavailable(),
        reserveRight: w => (latest.current.hasAside && w >= ASIDE_MIN ? ASIDE_RESERVE : 0),
        // Follow the pinned pods as the tower turns; whole pixels, so a still frame doesn't re-render.
        onRender: () => {
          const at = new Map<number, { x: number, y: number }>()
          for (const slot of pinned.current) {
            const a = mount.current?.anchor(slot)
            if (a) at.set(slot, { x: Math.round(a.x), y: Math.round(a.y) })
          }
          const key = `${el.clientWidth}x${el.clientHeight}:${[...at].map(([k, v]) => `${k}@${v.x},${v.y}`).join(';')}`
          if (key === anchorKey.current) return
          anchorKey.current = key
          setAnchors({ width: el.clientWidth, height: el.clientHeight, at })
        },
      })
    }).catch(() => latest.current.onUnavailable())
    return () => {
      alive = false
      mount.current?.dispose()
      mount.current = null
    }
  }, [podCount, columns, preloaded])

  const marked = pods.flatMap((p) => {
    const text = offZone?.(p.slot)
    return text ? [{ slot: p.slot, text }] : []
  })
  // By value: callers pass a fresh `offZone` each render.
  const markedKey = marked.map(m => m.slot).join()
  useEffect(() => {
    const isMarked = new Set(markedKey.split(',').map(Number))
    pinned.current = pods.filter(p => p.slot === selected || p.slot === hovered || isFlagged(p) || isMarked.has(p.slot)).map(p => p.slot)
    mount.current?.update({ pods, waterPct, lightLevel, pumpOn, hovered, selected, zones })
  }, [pods, waterPct, lightLevel, pumpOn, hovered, selected, zones, markedKey, ready])

  // The picked pod has its callout, so hovering it adds nothing.
  // Hovering a pod previews its callout, in place of the picked one's until the pointer moves off.
  const shown = carry ? hovered : hovered ?? selected
  const shownPod = shown === null ? null : pods.find(p => p.slot === shown)
  const carried = carry ? pods.find(p => p.slot === carry.from) : undefined
  const shownAt = shownPod ? anchors?.at.get(shownPod.slot) : undefined
  const partLabel = hover?.kind === 'part' && onPart ? partLabels?.[hover.part] : undefined
  return (
    <div ref={host} data-testid="tower-3d" className="@container relative h-[calc(100dvh-2.5rem)] min-h-[520px] w-full overflow-hidden rounded-xl border border-line bg-surface max-[900px]:h-[70dvh] max-[900px]:min-h-[440px]">
      <TowerWireframe pods={pods} podCount={podCount} columns={columns} fading={ready} />
      {!ready && <span className="sr-only" aria-live="polite">Loading the tower…</span>}
      {controls && <div className="absolute left-3 top-3 z-10 flex flex-wrap items-start gap-2">{controls}</div>}
      {ready && anchors && pods.filter(isFlagged).map((p) => {
        const at = anchors.at.get(p.slot)
        return at && <PodFlag key={p.slot} pod={p} at={at} picked={p.slot === selected} onSelect={onSelect} />
      })}
      {ready && anchors && marked.map((m) => {
        const at = anchors.at.get(m.slot)
        return at && <ZoneMark key={m.slot} slot={m.slot} text={m.text} at={at} />
      })}
      {shownPod && ready && shownAt && anchors && <PodCallout pod={shownPod} at={shownAt} width={anchors.width} height={anchors.height} reserve={aside != null && anchors.width >= ASIDE_MIN ? ASIDE_RESERVE : 0} pinned={!carry && shownPod.slot === selected} onClose={onClose} action={shownPod.slot === selected ? podAction : undefined} light={zones ? podLight(pods, shownPod.slot, undefined, columns) : null} thin={thin?.(shownPod.slot)} hint={carry ? `Drop to swap with pod ${carry.from}` : undefined} />}
      {aside != null && <div className="absolute bottom-10 right-3 top-16 z-10 hidden flex-col @min-[900px]:flex" style={{ width: ASIDE_W }}>{aside}</div>}
      <div className="pointer-events-none absolute right-3 top-3 z-10 flex flex-col items-end gap-2">
        {status && <div className="pointer-events-auto flex flex-wrap items-start justify-end gap-2">{status}</div>}
        {carry && (
          <div className="flex items-center gap-2 rounded-ctl border border-line-2 bg-surface/95 px-3 py-2 text-sm shadow-[var(--shadow-dialog)]" role="status">
            {carried?.plant && <PlantThumb plant={carried.plant} stage={podForm(carried)} size={24} />}
            <div>
              <div>{`Moving pod ${carry.from}${carried?.plant ? ` · ${carried.plant}` : ''}`}</div>
              <div className="text-xs text-fg-2">{carry.over === null ? 'Drop on another pod to swap' : `Drop to swap with pod ${carry.over}`}</div>
            </div>
          </div>
        )}
        {partLabel && (
          <div className="rounded-ctl border border-line-2 bg-surface/95 px-3 py-2 text-sm shadow-[var(--shadow-dialog)]" role="status">
            <div>{partLabel}</div>
            <div className="text-xs text-fg-2">Click to adjust</div>
          </div>
        )}
      </div>
      <div className="pointer-events-none absolute inset-x-[22px] bottom-4 z-10 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg-2">
        {fixedZones === undefined && (
          <button
            type="button"
            aria-pressed={zones}
            onClick={toggleZones}
            className={cn('pointer-events-auto flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px]', zones ? 'border-fg-2 bg-active text-fg' : 'border-line-2 bg-surface/80 text-fg-2 hover:text-fg')}
          >
            <Sun size={12} aria-hidden="true" />
            Light zones
          </button>
        )}
        {zones && (
          <span data-testid="zone-legend" className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-fg-3">{MODEL_NAME[model]}</span>
            {ZONES.map(z => (
              <span key={z} className="flex items-center gap-1.5" title={ZONE_WHERE[model][z]}>
                <span className="size-2.5 rounded-full" style={{ background: ZONE_COLOR[z] }} />
                {`${ZONE_LABEL[z]} · ${ZONE_WHERE[model][z]}`}
              </span>
            ))}
          </span>
        )}
        {!zones && legend && LEGEND.map(l => (
          <span key={l.status} className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-full" style={{ background: l.token }} />
            {STATUS_LABEL[l.status]}
          </span>
        ))}
        <span className="ml-auto font-mono text-fg-3 max-[600px]:hidden">{onSwap ? 'Click a pod · drag one onto another to swap · drag around it to turn · ⌘-scroll to zoom' : 'Click a pod · drag to turn · ⌘-scroll to zoom'}</span>
      </div>
    </div>
  )
}
