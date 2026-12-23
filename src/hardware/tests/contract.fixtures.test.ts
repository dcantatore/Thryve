import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { ActuatorCommand, ActuatorState, Alert, ButtonEvent, CalibrationCommand, CalibrationResult, DeviceCommand, DeviceInventory, DeviceKindInfo, DeviceResult, PumpGuardCommand, Reading, SystemInfo, UnitModelCommand, UnitModelResult } from '../contract'

const dir = join(__dirname, '../../../hal/contract/fixtures')
const schemas = { system: SystemInfo, system_without_board: SystemInfo, actuator_state: ActuatorState, reading: Reading, alert: Alert, alert_dose_fault: Alert, command: ActuatorCommand, calibration_command: CalibrationCommand, calibration_result: CalibrationResult, device_inventory: DeviceInventory, device_kinds: z.array(DeviceKindInfo), device_command: DeviceCommand, device_result: DeviceResult, button_event: ButtonEvent, pump_guard_command: PumpGuardCommand, system_unit_unchosen: SystemInfo, unit_model_command: UnitModelCommand, unit_model_result: UnitModelResult } as const

describe('the system limits', () => {
  it('carry the brown-out guard, and an older hald\'s carry none', () => {
    const read = (name: string) => SystemInfo.parse(JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8'))).limits
    const l = read('system')
    expect([l.pumpMaxDuty, l.pumpBrownoutV, l.pumpBrownoutMs, l.pumpBrownoutPi]).toEqual([100, 10.8, 300, true])
    const old = read('system_without_board')
    expect([old.pumpBrownoutV, old.pumpBrownoutMs, old.pumpBrownoutPi]).toEqual([undefined, undefined, undefined])
  })
})

describe('the unit model', () => {
  const read = (name: string) => SystemInfo.parse(JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8')))
  it('is the one the owner chose, with the cameras it stands for', () => {
    expect(read('system').unitModel).toEqual({
      selected: 'home_3',
      suggested: 'home_3',
      suggestedWhy: 'a DHT20 air sensor and cameras behind the USB hub',
      cameras: [{ name: 'upper', rotate: 0 }, { name: 'lower', rotate: 0 }],
    })
  })
  it('is only suggested until the owner chooses', () => {
    const unit = read('system_unit_unchosen').unitModel
    expect([unit?.selected, unit?.suggested]).toEqual([null, 'studio_2'])
    expect(unit?.cameras).toEqual([{ name: 'upper', rotate: 90 }])
  })
  it('is absent from an older hald', () => {
    expect(read('system_without_board').unitModel).toBeUndefined()
  })
  it('is refused when it names a model, a camera or a turn there isn\'t', () => {
    const ok = { requestId: 'r', model: 'other', cameras: [{ name: 'upper', rotate: 90 }] }
    expect(UnitModelCommand.safeParse(ok).success).toBe(true)
    expect(UnitModelCommand.safeParse({ requestId: 'r', model: 'studio_2' }).success).toBe(true)
    for (const bad of [
      { ...ok, model: 'home_9' },
      { ...ok, cameras: [{ name: 'side', rotate: 0 }] },
      { ...ok, cameras: [{ name: 'upper', rotate: 45 }] },
      { ...ok, pods: 16 },
    ]) expect(UnitModelCommand.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
  })
})

describe('HAL contract fixtures parse on the TS side', () => {
  for (const file of readdirSync(dir)) {
    const name = file.replace(/\.json$/, '') as keyof typeof schemas
    it(`${file}`, () => {
      const schema = schemas[name]
      expect(schema, `no schema registered for fixture ${file}`).toBeDefined()
      const parsed = schema.safeParse(JSON.parse(readFileSync(join(dir, file), 'utf8')))
      expect(parsed.success, JSON.stringify(parsed.success ? null : parsed.error.issues)).toBe(true)
    })
  }
})
