import { describe, expect, it } from 'vitest'
import { TREND_BAND, trendOf } from '../trend'

const at = (minutes: number, value: number) => ({ ts: new Date(Date.UTC(2026, 11, 18, 12, minutes)).toISOString(), value })

describe('trendOf', () => {
  it('goes by the first and last reading, and calls a change inside the band steady', () => {
    expect(trendOf([at(0, 7.6), at(30, 7.9), at(50, 7.7)], TREND_BAND.ph)).toBe('rising')
    expect(trendOf([at(0, 3.2), at(50, 3.08)], TREND_BAND.ec)).toBe('falling')
    expect(trendOf([at(0, 7.7), at(50, 7.74)], TREND_BAND.ph)).toBe('steady')
  })

  it('says nothing on under fifteen minutes of readings, on none, or for a quantity with no band', () => {
    expect(trendOf([at(0, 7.0), at(14, 7.8)], TREND_BAND.ph)).toBeNull()
    expect(trendOf([at(0, 7.0), at(15, 7.8)], TREND_BAND.ph)).toBe('rising')
    expect(trendOf([], TREND_BAND.ph)).toBeNull()
    expect(trendOf(undefined, TREND_BAND.ph)).toBeNull()
    expect(trendOf([at(0, 1), at(50, 9)], TREND_BAND.air_temp)).toBeNull()
  })
})
