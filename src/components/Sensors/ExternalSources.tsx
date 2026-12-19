import type { inferRouterOutputs } from '@trpc/server'
import { Ban, Copy, KeyRound, Pencil, Plus, Radio } from 'lucide-react'
import { useId, useState } from 'react'
import { cn } from '@/lib/utils'
import { Button, InlineError } from '@/src/components/ds/core'
import { Alert, Modal } from '@/src/components/ds/feedback'
import { TextField } from '@/src/components/ds/forms'
import type { Reading, SensorId } from '@/src/hardware/contract'
import { formatReading, SENSOR_META } from '@/src/lib/sensorMeta'
import { fmtStamp, secondsAgo, timeAgo } from '@/src/lib/timeAgo'
import type { AppRouter } from '@/src/server/routers/app'
import { trpc } from '@/src/utils/trpc'
import { useUnitNow } from './ReadingAge'

export type Source = inferRouterOutputs<AppRouter>['externalSources']['list'][number]

export const EXTERNAL_DOCS = 'https://seedypod.github.io/core/external-sources/'
const LINK = 'underline decoration-line-2 underline-offset-2 hover:text-fg'
const ORDER = Object.keys(SENSOR_META) as SensorId[]
const inOrder = (ids: SensorId[]) => [...ids].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b))
/** As the server takes a name. */
const NAME_MAX = 40

/** Where a source stands: revoked, yet to post, posting, or quiet once its last post is older than its readings stay current. */
export function sourceState(s: Pick<Source, 'revokedAt' | 'lastPostAt' | 'freshS'>, now: number): { kind: 'revoked' | 'never' | 'posting' | 'quiet', text: string } {
  if (s.revokedAt) return { kind: 'revoked', text: `revoked ${timeAgo(s.revokedAt, now)}` }
  if (!s.lastPostAt) return { kind: 'never', text: 'never posted' }
  const at = Date.parse(s.lastPostAt)
  if (now - at < s.freshS * 1000) return { kind: 'posting', text: `posting · ${secondsAgo(at, now)}` }
  return { kind: 'quiet', text: `quiet since ${fmtStamp(s.lastPostAt)}` }
}

/** A calibration day as the device gave it: `15 Dec`, with the year once it isn't this one. */
export function calibratedOn(iso: string, now: number): string {
  const d = new Date(iso)
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(d.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' }) })
}

/**
 * Sensors → External sources (ADR 0033): devices off the unit that post pH,
 * EC or water temperature to `POST /api/readings`, each with its own token.
 * `current` holds the readings that are on screen from a source right now.
 */
export function ExternalSources({ sources, current, error }: { sources: Source[] | undefined, current: Partial<Record<SensorId, Reading>>, error?: string }) {
  const [adding, setAdding] = useState(false)
  const [renaming, setRenaming] = useState<Source | null>(null)
  const [revoking, setRevoking] = useState<Source | null>(null)
  const utils = trpc.useUtils()
  const [made, setMade] = useState<{ name: string, token: string } | null>(null)
  // Here, not in the dialog that asks for the name: that one can be closed while the unit answers, and the token it answers with is shown once.
  const create = trpc.externalSources.create.useMutation({
    onSuccess: (r) => {
      void utils.externalSources.invalidate()
      setAdding(false)
      setMade({ name: r.source.name, token: r.token })
    },
  })
  const add = () => {
    // What the last try left, unless it is still on its way.
    if (!create.isPending) create.reset()
    setAdding(true)
  }
  const live = (sources ?? []).filter(s => !s.revokedAt)
  const revoked = (sources ?? []).filter(s => s.revokedAt)
  const row = (s: Source) => <SourceRow key={s.id} source={s} current={current} onRename={() => setRenaming(s)} onRevoke={() => setRevoking(s)} />
  return (
    <section id="external-sources" className="flex scroll-mt-7 flex-col gap-2.5" aria-label="External sources">
      <div className="flex items-center gap-3">
        <h2 className="flex-1 font-mono text-[11px] font-medium uppercase tracking-[0.1em] text-fg-3">External sources</h2>
        {sources && <Button size="sm" icon={Plus} onClick={add}>Add source</Button>}
      </div>
      {error && <InlineError>{`Couldn't load the external sources: ${error}`}</InlineError>}
      {sources && live.length === 0 && (
        <div className="rounded-[14px] border border-dashed border-line-2 px-5 py-4 text-[13px] leading-normal text-fg-2 text-pretty">
          {'An external source is a device off the unit that sends it pH, EC or water temperature over your network: the seedypod sensors box, an ESPHome probe, a Home Assistant automation. Add one to get the token it posts with. '}
          <a href={EXTERNAL_DOCS} target="_blank" rel="noopener noreferrer" className={LINK}>How a device posts readings</a>
          .
        </div>
      )}
      {live.length > 0 && <div className="flex flex-col overflow-hidden rounded-[14px] border border-line bg-surface">{live.map(row)}</div>}
      {revoked.length > 0 && (
        <details className="text-xs text-fg-3">
          <summary className="cursor-pointer">{`Revoked (${revoked.length})`}</summary>
          <div className="mt-2 flex flex-col overflow-hidden rounded-[14px] border border-line bg-surface">{revoked.map(row)}</div>
        </details>
      )}
      {live.length > 0 && (
        <p className="text-xs leading-normal text-fg-3 text-pretty">
          {'A source\'s reading counts while it is fresh: three of its intervals, at most 15 minutes. The unit\'s own probe wins a quantity, and these probes are calibrated on their device. '}
          <a href={EXTERNAL_DOCS} target="_blank" rel="noopener noreferrer" className={LINK}>How a device posts readings</a>
          .
        </p>
      )}

      {adding && <AddSourceModal create={create} onClose={() => setAdding(false)} />}
      {made && <TokenModal name={made.name} token={made.token} onClose={() => setMade(null)} />}
      {renaming && <RenameModal source={renaming} onClose={() => setRenaming(null)} />}
      {revoking && <RevokeModal source={revoking} onClose={() => setRevoking(null)} />}
    </section>
  )
}

function SourceRow({ source: s, current, onRename, onRevoke }: { source: Source, current: Partial<Record<SensorId, Reading>>, onRename: () => void, onRevoke: () => void }) {
  const now = useUnitNow()
  const state = sourceState(s, now)
  const about = [s.model, s.intervalS ? `every ${s.intervalS} s` : null].filter(Boolean).join(' · ')
  const calibrated = inOrder(Object.keys(s.calibrated) as SensorId[])
  return (
    <div className="flex flex-wrap items-center gap-4 border-b border-grid px-5 py-3.5 last:border-b-0" data-testid={`source-${s.id}`}>
      <Radio size={16} className="shrink-0 text-fg-3" />
      <div className="flex min-w-[200px] flex-1 flex-col gap-0.5">
        <span className={cn('break-words text-sm', s.revokedAt && 'text-fg-2')}>{s.name}</span>
        {about && <span className="font-mono text-[11px] text-fg-3">{about}</span>}
        {calibrated.length > 0 && (
          <span className="text-xs text-fg-2">
            {`Calibrated: ${calibrated.map(id => `${SENSOR_META[id].label} ${calibratedOn(s.calibrated[id] as string, now)}`).join(' · ')}`}
          </span>
        )}
        {s.boost && (
          <span className="text-xs text-fg-2">
            {`Told when the pump runs, at ${s.boost.at}${s.boost.problem ? ` · last time it didn't answer: ${s.boost.problem}` : ''}`}
          </span>
        )}
      </div>
      {s.sensors.length > 0 && (
        <span className="min-w-[200px] font-mono text-xs text-fg-2">
          {inOrder(s.sensors).map(id => (!s.revokedAt && current[id] ? `${SENSOR_META[id].label} ${formatReading(current[id])}` : SENSOR_META[id].label)).join(' · ')}
        </span>
      )}
      {!s.revokedAt && s.lastPostAt && s.sensors.length === 0 && <span className="min-w-[200px] text-xs text-fg-2">No reading taken from it yet</span>}
      {!s.revokedAt && (
        <span className="flex gap-2">
          <Button size="sm" icon={Pencil} onClick={onRename}>Rename</Button>
          <Button size="sm" variant="danger" icon={Ban} onClick={onRevoke}>Revoke</Button>
        </span>
      )}
      <span className={cn('flex items-center gap-1.5 text-xs', state.kind === 'posting' ? 'text-pod-ok' : state.kind === 'quiet' ? 'text-pod-attention' : 'text-fg-3')}>
        {(state.kind === 'posting' || state.kind === 'quiet') && <span className={cn('size-1.5 rounded-full', state.kind === 'posting' ? 'bg-pod-ok' : 'bg-pod-attention')} />}
        {state.text}
      </span>
    </div>
  )
}

/** What a refused name says at its field: the server's reason, in the app's words when another source has the name. */
function nameError(error: { message: string, data?: { code?: string } | null } | null, name: string): string | null {
  if (!error) return null
  return error.data?.code === 'CONFLICT' ? `Another source is already called ${name.trim()}. Pick a different name.` : error.message
}

function NameField({ form, value, onChange, error, onSubmit }: { form: string, value: string, onChange: (v: string) => void, error: string | null, onSubmit: () => void }) {
  return (
    <form
      id={form}
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        onSubmit()
      }}
    >
      <TextField label="Name" mono={false} autoFocus maxLength={NAME_MAX} value={value} onChange={onChange} placeholder="Tank probe" aria-invalid={!!error} hint={error ? undefined : 'What the device is, so you can tell it from another.'} />
      {error && <InlineError>{error}</InlineError>}
    </form>
  )
}

function AddSourceModal({ create, onClose }: { create: ReturnType<typeof trpc.externalSources.create.useMutation>, onClose: () => void }) {
  const form = useId()
  const [name, setName] = useState('')
  const ready = name.trim().length > 0 && !create.isPending
  return (
    <Modal
      open
      onClose={onClose}
      title="Add external source"
      icon={Plus}
      footer={(
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form={form} disabled={!ready}>{create.isPending ? 'Adding…' : 'Add and show token'}</Button>
        </div>
      )}
    >
      <p className="text-sm text-fg-2 text-pretty">Name the device. You get a token for it next, shown once, which it sends with every post.</p>
      <p className="text-xs text-fg-3 text-pretty">
        {'You then put the unit\'s address and the token into the device. It posts pH, EC or water temperature by itself from there, and they show here as sensors. '}
        <a href={`${EXTERNAL_DOCS}#how-it-works`} target="_blank" rel="noopener noreferrer" className={LINK}>How external sources work</a>
        .
      </p>
      <NameField
        form={form}
        value={name}
        onChange={(v) => {
          setName(v)
          // Only a refusal is cleared: resetting a request on its way would let a second one start, and its token replace the first.
          if (create.error) create.reset()
        }}
        error={nameError(create.error, name)}
        onSubmit={() => ready && create.mutate({ name: name.trim() })}
      />
    </Modal>
  )
}

/** A value to hand to the device: selectable whole, with Copy where the browser allows it (not over plain http). */
function Handover({ label, value, testId, onCopied }: { label: string, value: string, testId: string, onCopied?: () => void }) {
  const [copied, setCopied] = useState(false)
  const done = () => {
    setCopied(true)
    onCopied?.()
  }
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs text-fg-2">{label}</span>
      <div className="flex flex-wrap items-center gap-2 rounded-[10px] bg-field px-3.5 py-2.5">
        <code className="min-w-0 flex-1 select-all break-all font-mono text-xs text-fg" data-testid={testId} onCopy={() => onCopied?.()}>{value}</code>
        {typeof navigator !== 'undefined' && navigator.clipboard && (
          <Button icon={Copy} className="px-3 py-[7px]" onClick={() => void navigator.clipboard.writeText(value).then(done, () => {})}>{copied ? 'Copied' : 'Copy'}</Button>
        )}
      </div>
    </div>
  )
}

/** The one time a source's token is on screen. Closing before it was copied asks first: core keeps only its hash. */
function TokenModal({ name, token, onClose }: { name: string, token: string, onClose: () => void }) {
  const [copied, setCopied] = useState(false)
  const [asking, setAsking] = useState(false)
  const close = () => (copied ? onClose() : setAsking(true))
  return (
    <Modal
      open
      onClose={close}
      title={`Token for ${name}`}
      icon={KeyRound}
      footer={asking
        ? undefined
        : (
            <div className="flex justify-end gap-2">
              <Button variant="primary" onClick={close}>Done</Button>
            </div>
          )}
    >
      <p className="text-sm text-fg-2 text-pretty">
        Give the device this address and token.
        {' '}
        <strong className="font-medium text-fg">The token is shown only now.</strong>
        {' '}
        The unit keeps no copy it can show you, so save it before you close this.
      </p>
      <Handover label="Post readings to" value={`${window.location.origin}/api/readings`} testId="source-url" />
      <Handover label="Token, sent as Authorization: Bearer" value={token} testId="source-token" onCopied={() => setCopied(true)} />
      <p className="text-xs text-fg-3 text-pretty">
        {'Anyone on your network with the token can post as this source. '}
        <a href={`${EXTERNAL_DOCS}#post-readings`} target="_blank" rel="noopener noreferrer" className={LINK}>What to send</a>
        .
      </p>
      {asking && (
        <Alert
          tone="warn"
          action={(
            <div className="flex gap-2">
              <Button size="sm" variant="primary" onClick={onClose}>Close</Button>
              <Button size="sm" onClick={() => setAsking(false)}>Back</Button>
            </div>
          )}
        >
          Saved the token? It can&apos;t be shown again: without it, revoke this source and add another.
        </Alert>
      )}
    </Modal>
  )
}

function RenameModal({ source, onClose }: { source: Source, onClose: () => void }) {
  const utils = trpc.useUtils()
  const form = useId()
  const [name, setName] = useState(source.name)
  const rename = trpc.externalSources.rename.useMutation({
    onSuccess: () => {
      void utils.externalSources.invalidate()
      onClose()
    },
  })
  const ready = name.trim().length > 0 && name.trim() !== source.name && !rename.isPending
  return (
    <Modal
      open
      onClose={onClose}
      title={`Rename ${source.name}`}
      icon={Pencil}
      footer={(
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form={form} disabled={!ready}>{rename.isPending ? 'Saving…' : 'Save'}</Button>
        </div>
      )}
    >
      <NameField
        form={form}
        value={name}
        onChange={(v) => {
          setName(v)
          if (rename.error) rename.reset()
        }}
        error={nameError(rename.error, name)}
        onSubmit={() => ready && rename.mutate({ id: source.id, name: name.trim() })}
      />
      <p className="text-xs text-fg-3 text-pretty">The device keeps its token and goes on posting.</p>
    </Modal>
  )
}

function RevokeModal({ source, onClose }: { source: Source, onClose: () => void }) {
  const utils = trpc.useUtils()
  const revoke = trpc.externalSources.revoke.useMutation({
    onSuccess: () => {
      void utils.externalSources.invalidate()
      void utils.sensors.invalidate()
      onClose()
    },
  })
  return (
    <Modal
      open
      onClose={onClose}
      title={`Revoke ${source.name}?`}
      icon={Ban}
      footer={(
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="danger" disabled={revoke.isPending} onClick={() => revoke.mutate({ id: source.id })}>{revoke.isPending ? 'Revoking…' : 'Revoke'}</Button>
        </div>
      )}
    >
      <p className="text-sm text-fg-2 text-pretty">Its readings stop counting at once, and the device is refused (401) from its next post. Past history is kept. A revoked token can&apos;t be brought back: to use the device again, add a source and give it the new token.</p>
      {revoke.error && <InlineError>{revoke.error.message}</InlineError>}
    </Modal>
  )
}
