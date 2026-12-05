import { describe, it, expect, vi } from 'vitest'
import { hasRoomFor, todayUnavailableReason, findFirstAvailableDate } from '../../src/utils/guestAvailability'

const at = hhmm => new Date(`2026-12-05T${hhmm}:00`)
const slots = (...times) => times.map(time => ({ time, remaining: 40 }))

describe('hasRoomFor', () => {
  it('只算沒關閉且剩餘席次夠的時段', () => {
    expect(hasRoomFor([{ time: '18:00', remaining: 40, closed: true }], 2)).toBe(false)
    expect(hasRoomFor([{ time: '18:00', remaining: 3 }], 4)).toBe(false)
    expect(hasRoomFor([{ time: '18:00', remaining: 4 }], 4)).toBe(true)
    expect(hasRoomFor(undefined, 2)).toBe(false)
  })
})

describe('todayUnavailableReason（線上須提前 2 小時，最晚 19:00）', () => {
  it('17:00 整還能訂最晚那班 → full；17:01 起 → cutoff', () => {
    expect(todayUnavailableReason(slots('11:00', '19:00'), { now: at('17:00') })).toBe('full')
    expect(todayUnavailableReason(slots('11:00', '19:00'), { now: at('17:01') })).toBe('cutoff')
    expect(todayUnavailableReason(slots('11:00', '19:00'), { now: at('20:30') })).toBe('cutoff')
  })
  it('沒有任何時段（公休）→ none', () => {
    expect(todayUnavailableReason([], { now: at('18:00') })).toBe('none')
    expect(todayUnavailableReason([{ time: 'bad' }], { now: at('18:00') })).toBe('none')
  })
})

describe('findFirstAvailableDate', () => {
  it('從隔天起找，跳過全關閉／查詢失敗的日子', async () => {
    const fetchAvailability = vi.fn(async date => {
      if (date === '2026-12-06') return { slots: [{ time: '18:00', remaining: 40, closed: true }] }
      if (date === '2026-12-07') throw new Error('network')
      return { slots: slots('18:00') }
    })
    await expect(findFirstAvailableDate({ fromDate: '2026-12-05', guests: 2, fetchAvailability })).resolves.toEqual({ date: '2026-12-08', daysAhead: 3 })
    expect(fetchAvailability.mock.calls.map(([d]) => d)).toEqual(['2026-12-06', '2026-12-07', '2026-12-08'])
  })
  it('超出可預訂範圍就停，找不到回 null', async () => {
    const fetchAvailability = vi.fn(async () => ({ slots: [] }))
    await expect(findFirstAvailableDate({ fromDate: '2026-12-05', guests: 2, fetchAvailability, lastDate: '2026-12-07' })).resolves.toBeNull()
    expect(fetchAvailability).toHaveBeenCalledTimes(2)
  })
})
