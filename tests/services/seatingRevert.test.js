// 按錯「到了」／「取消訂位」、8 秒復原過了之後的出口（2026-12-26 前台實走）
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as seating from '../../src/services/seatingService'
import * as tables from '../../src/services/tableService'
import * as bookings from '../../src/services/bookingService'
import { INITIAL_TABLES } from '../../src/data/tables'
import { restoreCancelledNotes } from '../../src/utils/bookingActions'

const TODAY = '2026-12-26'
const at = (h, m) => new Date(2026, 11, 26, h, m)
const mk = (over = {}) => bookings.create({ name: '王小姐', phone: '0911222333', guests: 4, date: TODAY, timeSlot: '12:00', status: 'confirmed', source: 'phone', ...over })
const T = (n) => tables.getByNumber(n)

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(at(12, 5)); tables.bulkWrite(INITIAL_TABLES.map(t => ({ ...t, status: 'vacant' }))) })
afterEach(() => { vi.useRealTimers() })
const seat = (b, n = '105') => { seating.assignBookingToTable(b.id, n); expect(seating.seatBooking(b.id).ok).toBe(true) }

describe('其實還沒到（revertArrival）', () => {
  it('接近時段：訂位回待到、清掉報到時間，桌保留給這組；可再倒回用餐中、入座時間不變', () => {
    const b = mk(); seat(b)
    const seatedAt = T('105').seatedAt
    vi.setSystemTime(at(12, 20))
    const r = seating.revertArrival(b.id)
    expect(r).toMatchObject({ ok: true, held: true, tableNumbers: ['105'] })
    expect(bookings.getById(b.id)).toMatchObject({ status: 'confirmed', assignedTableId: '105' })
    expect(bookings.getById(b.id).actualArrivalTime).toBeFalsy()
    expect(T('105')).toMatchObject({ status: 'reserved', currentBookingId: b.id })
    expect(seating.undoRevertArrival(r.undo).ok).toBe(true)
    expect(bookings.getById(b.id).status).toBe('arrived')
    expect(T('105')).toMatchObject({ status: 'dining', currentBookingId: b.id, seatedAt })
  })
  it('離時段還早：桌回空桌、只留預配（不憑空鎖桌）', () => {
    const b = mk({ timeSlot: '18:00' }); seat(b)
    expect(seating.revertArrival(b.id)).toMatchObject({ ok: true, held: false })
    expect(T('105')).toMatchObject({ status: 'vacant', currentBookingId: null })
    expect(bookings.getById(b.id).assignedTableId).toBe('105')
  })
  it('併桌整組一起', () => {
    const b = mk({ guests: 8 }); bookings.assignTables(b.id, ['105', '106'])
    ;['105', '106'].forEach(n => tables.setStatus(n, 'dining', { currentBookingId: b.id, seatedAt: at(12, 0).toISOString() }))
    bookings.setStatus(b.id, 'arrived')
    expect(seating.revertArrival(b.id).tableNumbers).toEqual(['105', '106'])
    expect(bookings.getById(b.id)).toMatchObject({ assignedTableId: '105', extraTableIds: ['106'] })
    expect([T('105').status, T('106').status]).toEqual(['reserved', 'reserved'])
  })
  it('桌已被別組接手：不碰那張桌、也不留孤兒桌號', () => {
    const b = mk(); seat(b)
    tables.setStatus('105', 'dining', { currentBookingId: 'OTHER' })
    expect(seating.revertArrival(b.id)).toMatchObject({ ok: true, tableNumbers: [] })
    expect(T('105').currentBookingId).toBe('OTHER')
    expect(bookings.getById(b.id).assignedTableId).toBeFalsy()
  })
  it('復原前桌被別組坐走 → 整組不動、安全失敗', () => {
    const b = mk({ timeSlot: '18:00' }); seat(b)
    const r = seating.revertArrival(b.id)
    tables.setStatus('105', 'dining', { currentBookingId: 'OTHER' })
    expect(seating.undoRevertArrival(r.undo)).toMatchObject({ ok: false, code: 'table-occupied' })
    expect(T('105').currentBookingId).toBe('OTHER')
    expect(bookings.getById(b.id).status).toBe('confirmed')
  })
  it('現場直接帶位、候位入座、非用餐中、別天：不適用', () => {
    const ok = { status: 'arrived', date: TODAY, actualArrivalTime: 'x' }
    expect(seating.canRevertArrival(ok)).toBe(true)
    for (const bad of [{ actualArrivalTime: null }, { createdBy: 'waitlist' }, { waitlistCommandId: 'c' }, { status: 'completed' }, { date: '2026-12-25' }]) {
      expect(seating.canRevertArrival({ ...ok, ...bad })).toBe(false)
    }
  })
})

describe('恢復已取消的訂位（restoreCancelledBooking）', () => {
  it('回待到、未配桌；原本那張桌已給別組也不受影響', () => {
    const b = mk(); seating.assignBookingToTable(b.id, '105')
    seating.cancelBooking(b.id)
    tables.setStatus('105', 'dining', { currentBookingId: 'OTHER' })
    expect(seating.restoreCancelledBooking(b.id).ok).toBe(true)
    expect(bookings.getById(b.id).status).toBe('confirmed')
    expect(bookings.getById(b.id).assignedTableId).toBeFalsy()
    expect(T('105').currentBookingId).toBe('OTHER')
  })
  it('過去日期、未取消、候位或入座復原自動取消的不能恢復', () => {
    const ok = { status: 'cancelled', date: TODAY }
    expect(seating.canRestoreCancelled(ok)).toBe(true)
    for (const bad of [{ date: '2026-12-25' }, { status: 'confirmed' }, { createdBy: 'waitlist' }, { autoFlag: 'walkin-undo' }]) {
      expect(seating.canRestoreCancelled({ ...ok, ...bad })).toBe(false)
    }
  })
  it('確認框：一定提醒打電話；客人自己取消、同電話重複、席位不足、公休才各多一行', () => {
    const settings = { openTime: '11:00', closeTime: '21:00', slotInterval: 30 }
    const ts = [{ number: '1', capacity: 4, isActive: true, status: 'vacant' }]
    const b = { id: 'A', date: '2026-12-28', timeSlot: '12:00', guests: 4, phone: '0911-222-333', status: 'cancelled' }
    expect(restoreCancelledNotes(b, { tables: ts, settings })).toEqual(['桌位要重新指派；系統不會通知客人，請打電話告知。'])
    const all = restoreCancelledNotes({ ...b, cancellationReason: { source: 'guest', reason: '改期' } }, {
      tables: ts, settings, bookings: [{ id: 'B', date: b.date, timeSlot: '12:00', guests: 2, phone: '0911222333', status: 'confirmed' }],
    }).join('\n')
    expect(all).toContain('客人自己取消'); expect(all).toContain('已有另一筆 12:00 2 位'); expect(all).toContain('只剩 2 位')
  })
})
