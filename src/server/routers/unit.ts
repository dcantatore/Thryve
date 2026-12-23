import { setUnitModel, SetUnitModel, UnitView, unitView } from '../../unit/service'
import { publicProcedure, router } from '../trpc'

/**
 * The Gardyn model this unit is set up as (ADR-0037): hald keeps the model and
 * its cameras, core the pods, the tower's columns and the tank.
 */
export const unitRouter = router({
  get: publicProcedure
    .meta({ openapi: { method: 'GET', path: '/unit', tags: ['unit'], summary: 'The Gardyn model this unit is set up as, the one its hardware looks like, the models that can be picked, and the layout in effect: pods, columns and which pods each camera sees' } })
    .output(UnitView)
    .query(({ ctx }) => unitView(ctx)),
  setModel: publicProcedure
    .meta({ openapi: { method: 'POST', path: '/unit/model', tags: ['unit'], summary: 'Set the unit up as a Gardyn model: its cameras and their rotation, its pods and columns, and its tank', description: 'A preset model brings its own setup; `other` takes one in `other`. `tank` false keeps the tank settings the unit has. Refused (409) while a pod the smaller tower would lose holds something, and (412) when the hardware daemon refuses the model, as it does while a camera is taking a photo. Nothing changes on a refusal.' } })
    .input(SetUnitModel)
    .output(UnitView)
    .mutation(({ ctx, input }) => setUnitModel(ctx, input)),
})
