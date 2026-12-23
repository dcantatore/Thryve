import { useMemo } from 'react'
import { viewsOf } from '@/src/unit/layout'
import { unitProfile } from '@/src/unit/models'
import { HOME_VIEWS } from '@/src/vision/regions'
import { trpc } from '@/src/utils/trpc'

/**
 * This unit's tower as its model set it up (ADR-0032): the columns, which pods
 * each camera sees, and whether its cameras sit behind a USB hub.
 *
 * `loading` is true while the first answer is on its way. A page that draws
 * something per camera waits for it, so a Studio doesn't flash a Home's second
 * camera on a slow unit. If no answer comes (an error, or a core without this
 * query) the layout is a Home's, as every page drew it before there were models.
 */
export function useUnitLayout() {
  const q = trpc.unit.get.useQuery(undefined, { staleTime: 60_000 })
  const layout = q.data?.layout
  const views = useMemo(() => (layout ? viewsOf(layout) : HOME_VIEWS), [layout])
  const selected = q.data?.model?.selected ?? null
  // Whether the cameras sit behind a USB hub: a Home's do, and so does every unit's until its model is picked. Other doesn't say.
  const hub = selected ? unitProfile(selected)?.hub ?? null : true
  return { layout, views, columns: layout?.columns, model: q.data?.model ?? null, hub, loading: q.isLoading === true }
}
