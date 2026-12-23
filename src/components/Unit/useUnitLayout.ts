import { useMemo } from 'react'
import { viewsOf } from '@/src/unit/layout'
import { HOME_VIEWS } from '@/src/vision/regions'
import { trpc } from '@/src/utils/trpc'

/**
 * This unit's tower as its model set it up (ADR-0037): the columns, which pods
 * each camera sees, and how far each camera's photos are turned. A Home's
 * until the unit has answered, as every page drew it before there were models.
 */
export function useUnitLayout() {
  const q = trpc.unit.get.useQuery(undefined, { staleTime: 60_000 })
  const layout = q.data?.layout
  const views = useMemo(() => (layout ? viewsOf(layout) : HOME_VIEWS), [layout])
  return { layout, views, columns: layout?.columns, model: q.data?.model ?? null }
}
