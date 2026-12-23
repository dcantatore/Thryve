import { router } from '../trpc'
import { lightRouter, pumpRouter } from './actuators'
import { alertsRouter } from './alerts'
import { automationsRouter } from './automations'
import { backupRouter } from './backup'
import { cameraRouter } from './camera'
import { careRouter } from './care'
import { datasetsRouter } from './datasets'
import { modelsRouter } from './models'
import { devicesRouter } from './devices'
import { eventsRouter } from './events'
import { externalSourcesRouter } from './externalSources'
import { growRouter } from './grow'
import { homekitRouter } from './homekit'
import { networkRouter } from './network'
import { notificationsRouter } from './notifications'
import { nurseryRouter } from './nursery'
import { plannerRouter } from './planner'
import { plantsRouter } from './plants'
import { protocolRouter } from './protocol'
import { schedulesRouter } from './schedules'
import { sensorsRouter } from './sensors'
import { settingsRouter } from './settings'
import { storageRouter } from './storage'
import { systemRouter } from './system'
import { tankRouter } from './tank'
import { telemetryRouter } from './telemetry'
import { unitRouter } from './unit'
import { updateRouter } from './update'
import { visionRouter } from './vision'

export const appRouter = router({
  system: systemRouter,
  unit: unitRouter,
  settings: settingsRouter,
  network: networkRouter,
  sensors: sensorsRouter,
  devices: devicesRouter,
  externalSources: externalSourcesRouter,
  telemetry: telemetryRouter,
  light: lightRouter,
  pump: pumpRouter,
  schedules: schedulesRouter,
  automations: automationsRouter,
  grow: growRouter,
  protocol: protocolRouter,
  care: careRouter,
  tank: tankRouter,
  plants: plantsRouter,
  planner: plannerRouter,
  nursery: nurseryRouter,
  camera: cameraRouter,
  vision: visionRouter,
  datasets: datasetsRouter,
  models: modelsRouter,
  storage: storageRouter,
  backup: backupRouter,
  update: updateRouter,
  homekit: homekitRouter,
  notifications: notificationsRouter,
  alerts: alertsRouter,
  events: eventsRouter,
})

export type AppRouter = typeof appRouter
