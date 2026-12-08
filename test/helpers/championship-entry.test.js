import { describe, it, expect } from 'vitest'
import { entryInstantOf, weekCountsFrom } from '../../src/helpers/championship-entry.js'

const ENTRY = new Date('2026-03-04T15:30:00.000Z')
const ONE_MS = 1

describe('entryInstantOf', () => {
  it('should return the participant createdAt when the challenge has no startScheduledAt', () => {
    const result = entryInstantOf({ createdAt: ENTRY }, { startScheduledAt: null })

    expect(result).toBe(ENTRY)
  })

  it('should return the participant createdAt when startScheduledAt is earlier than the entry', () => {
    const earlierStart = new Date(ENTRY.getTime() - ONE_MS)

    const result = entryInstantOf({ createdAt: ENTRY }, { startScheduledAt: earlierStart })

    expect(result).toBe(ENTRY)
  })

  it('should return startScheduledAt when it is later than the entry', () => {
    const laterStart = new Date(ENTRY.getTime() + ONE_MS)

    const result = entryInstantOf({ createdAt: ENTRY }, { startScheduledAt: laterStart })

    expect(result).toBe(laterStart)
  })

  it('should return the entry instant when startScheduledAt equals createdAt', () => {
    const sameStart = new Date(ENTRY.getTime())

    const result = entryInstantOf({ createdAt: ENTRY }, { startScheduledAt: sameStart })

    expect(result.getTime()).toBe(ENTRY.getTime())
  })
})

describe('weekCountsFrom', () => {
  it('should not count a week that starts 1 ms before the entry instant', () => {
    const weekStart = new Date(ENTRY.getTime() - ONE_MS)

    expect(weekCountsFrom(weekStart, ENTRY)).toBe(false)
  })

  it('should count a week that starts exactly at the entry instant', () => {
    const weekStart = new Date(ENTRY.getTime())

    expect(weekCountsFrom(weekStart, ENTRY)).toBe(true)
  })

  it('should count a week that starts 1 ms after the entry instant', () => {
    const weekStart = new Date(ENTRY.getTime() + ONE_MS)

    expect(weekCountsFrom(weekStart, ENTRY)).toBe(true)
  })
})
