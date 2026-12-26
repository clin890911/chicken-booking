// 帶位不選人數直接入座（店主 2026-12-26）：人數先以桌子席數計（線上名額照扣）、標記 guestsUnknown，補填後清掉。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as seating from '../../src/services/seatingService'
import * as tableService from '../../src/services/tableService'
import * as bookingService from '../../src/services/bookingService'
import * as customerService from '../../src/services/customerService'
import { buildBookingUpsertData } from '../../functions/lib/dataProjection.js'
import { guestsLabel, knownGuests } from '../../src/utils/partySplit'
import { computeStoreStats } from '../../src/utils/opsAlerts'
import { buildBookingsCSV } from '../../src/utils/exportData'

const NOW = new Date('2026-06-15T12:00:00')
const mkTable = (number, capacity) => ({
  number, capacity, floor: '1F', x: 100, y: 100, w: 80, h: 75, isActive: true, outage: null,
  status: 'vacant', currentBookingId: null, currentRef: null, seatedAt: null, mergedWith: null, blockReason: null, updatedAt: null,
})
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(NOW)
  tableService.bulkWrite([mkTable('103', 6), mkTable('107', 4), mkTable('110', 6)])
})
afterEach(() => { vi.useRealTimers() })
const seat = (over = {}) => seating.walkInSeat('103', { guests: 0, guestsUnknown: true, ...over }).booking
const get = (id) => bookingService.getById(id)

describe('不選人數入座', () => {
  it('單桌：記 6 席＋未填；併桌：記合計席數', () => {
    expect(seat()).toMatchObject({ guests: 6, guestsUnknown: true, status: 'arrived' })
    expect(seating.walkInSeatMulti(['107', '110'], { guests: 0, guestsUnknown: true }).booking).toMatchObject({ guests: 10, guestsUnknown: true })
  })
  it('有選人數：不寫 guestsUnknown（舊形狀不變）', () => {
    const b = seat({ guests: 3, guestsUnknown: false })
    expect(b.guests).toBe(3)
    expect('guestsUnknown' in b).toBe(false)
  })
  it('補填人數（即使剛好等於席數）→ 標記清成 false；只改備註 → 維持未填', () => {
    const b = seat()
    bookingService.updateByStaff(b.id, { notes: { text: 'x' } })
    expect(get(b.id).guestsUnknown).toBe(true)
    bookingService.updateByStaff(b.id, { guests: 6, guestsUnknown: false })
    expect(get(b.id)).toMatchObject({ guests: 6, guestsUnknown: false })
  })
  it('只送 guests 的路徑（到店改人數）也會清掉標記', () => {
    const b = seat()
    bookingService.updateByStaff(b.id, { guests: 2 })
    expect(get(b.id)).toMatchObject({ guests: 2, guestsUnknown: false })
  })
  it('6 人桌換到 4 人桌不被暫記席數擋；席數跟著新桌，復原回 6', () => {
    const b = seat()
    const snap = seating.seatedMoveSnapshot(b.id)
    expect(seating.replaceSeatedBookingTables(b.id, ['107'], { now: NOW }).ok).toBe(true)
    expect(get(b.id)).toMatchObject({ assignedTableId: '107', guests: 4, guestsUnknown: true })
    expect(seating.undoSeatedMove(snap, ['107']).ok).toBe(true)
    expect(get(b.id)).toMatchObject({ assignedTableId: '103', guests: 6, guestsUnknown: true })
  })
  it('在席統計：席數照算，並回報未填組數（畫面寫「約 N 人」）；補填後歸零', () => {
    const b = seat()
    const stats = () => computeStoreStats({ tables: tableService.listAll(), bookings: bookingService.listAll(), today: '2026-06-15' })
    expect(stats()).toMatchObject({ dining: 1, occSeats: 6, occUnknown: 1 })
    bookingService.updateByStaff(b.id, { guests: 2 })
    expect(stats()).toMatchObject({ occSeats: 2, occUnknown: 0 })
  })
  it('雲端寫入保留標記（true／false 都過）', () => {
    expect(buildBookingUpsertData(seat(), null)).toMatchObject({ guests: 6, guestsUnknown: true })
    expect(buildBookingUpsertData({ id: 'a', guests: 2, guestsUnknown: false }, { id: 'a' }).guestsUnknown).toBe(false)
  })
  it('顧客檔不累計暫記席數；顯示與 CSV 註明未填', () => {
    const b = seat({ phone: '0912345678', name: '王先生', notes: '靠窗' })
    expect(customerService.getByPhone('0912345678').totalGuests).toBe(0)
    expect(guestsLabel(b)).toBe('人數未填')
    expect(knownGuests(b)).toBe(0)
    expect(buildBookingsCSV([b], {})).toContain('[人數未填，以席數計] 靠窗')
  })
})
