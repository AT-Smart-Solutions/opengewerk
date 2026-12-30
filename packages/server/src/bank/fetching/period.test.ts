import type { IsoDate } from '@opengewerk/domain'
import { describe, expect, it } from 'vitest'

import { todayInGermany } from '../../today.js'
import { fetchFrom } from './period.js'

const day = (text: string) => text as IsoDate
const asked = (change: Partial<Parameters<typeof fetchFrom>[0]> = {}) =>
  fetchFrom({
    startDay: day('2026-12-01'),
    lastSuccess: null,
    today: day('2026-12-29'),
    maxDays: null,
    ...change,
  })

describe('the day a fetch begins with', () => {
  it('is the start day at first, today included', () => {
    expect(asked()).toEqual({ from: '2026-12-01', gap: false })
    expect(asked({ startDay: day('2026-12-29') })).toEqual({ from: '2026-12-29', gap: false })
  })

  it('is no day where the start is still to come', () => {
    expect(asked({ startDay: day('2026-12-30') })).toBeNull()
  })

  it('is ten days before the last success, but never before the start day', () => {
    expect(asked({ lastSuccess: day('2026-12-28') })).toEqual({ from: '2026-12-18', gap: false })
    expect(asked({ lastSuccess: day('2026-12-05') })).toEqual({ from: '2026-12-01', gap: false })
  })

  it('is as far back as the bank lets anybody ask, and says that days are missing', () => {
    // 390 days before the 29th of December 2026.
    expect(asked({ startDay: day('2025-01-01'), maxDays: 390 })).toEqual({
      from: '2025-12-04',
      gap: true,
    })
    expect(asked({ startDay: day('2025-12-04'), maxDays: 390 })).toEqual({
      from: '2025-12-04',
      gap: false,
    })
  })

  it('leaves no gap where the last success lies within what the bank gives', () => {
    const since = { startDay: day('2026-01-01'), maxDays: 30 }

    expect(asked({ ...since, lastSuccess: day('2026-11-29') })).toEqual({
      from: '2026-11-29',
      gap: false,
    })
    expect(asked({ ...since, lastSuccess: day('2026-11-28') })).toEqual({
      from: '2026-11-29',
      gap: true,
    })
  })

  it('counts the days of Germany, half an hour after midnight in summer and in winter', () => {
    const at = (moment: string) => {
      const today = todayInGermany(new Date(moment))

      return fetchFrom({ startDay: today, lastSuccess: null, today, maxDays: null })?.from
    }

    // Still the day before by the clock of the server.
    expect(at('2026-07-14T22:30:00Z')).toBe('2026-07-15')
    expect(at('2026-12-28T23:30:00Z')).toBe('2026-12-29')
  })
})
