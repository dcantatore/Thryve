import { useMemo } from 'react'
import { viewsOf } from '@/src/unit/layout'
import { HOME_VIEWS } from '@/src/vision/regions'
import { trpc } from '@/src/utils/trpc'

/**
 * This unit's tower as its model set it up (ADR-0037): the columns, and which
 * pods each camera sees.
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
  return { layout, views, columns: layout?.columns, model: q.data?.model ?? null, loading: q.isLoading === true }
}
