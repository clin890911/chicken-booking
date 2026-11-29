// 驗收第 1 輪補強：團體復原的邊界——前梯之後被別次操作收斂就拒絕復原；團體換桌專用復原；梯次入座有沒有復原的預判。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as seating from '../../src/services/seatingService'
import * as tableService from '../../src/services/tableService'
import * as groupService from '../../src/services/groupReservationService'
import * as bookingService from '../../src/services/bookingService'

const TODAY = '2026-11-01'
const mkTable = (number, capacity = 6, over = {}) => ({
  number, capacity, floor: '1F', x: 100, y: 100, w: 80, h: 100,
  isActive: true, outage: null, status: 'vacant', currentBookingId: null, currentRef: null,
  seatedAt: null, mergedWith: null, blockReason: null, updatedAt: null, ...over,
})
const t = (n) => tableService.getByNumber(n)
const g = (id) => groupService.getById(id)
const twoBatch = (nums1 = ['101', '102'], nums2 = ['101', '102']) => {
  const grp = groupService.create({ date: TODAY, agencyName: 'A社', counts: { total: 20 }, batches: [
    { label: '第一梯', timeSlot: '11:30', tableNumbers: nums1, guests: 10 },
    { label: '第二梯', timeSlot: '13:00', tableNumbers: nums2, guests: 10 },
  ] })
  return { grp, b1: grp.batches[0].id, b2: grp.batches[1].id }
}

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 10, 1, 11, 30))
  tableService.bulkWrite(['101', '102', '103', '104', '105', '106'].map(n => mkTable(n)))
})
afterEach(() => { vi.useRealTimers() })

describe('清桌＋接下一梯的復原：前梯之後被別次操作收斂 → 拒絕', () => {
  it('同團：101、102 逐桌接走，第二次才落 b1.releasedAt → 復原第一次被拒、b1 與 101 都不動', () => {
    const { grp, b1, b2 } = twoBatch()
    seating.seatGroupBatch(grp.id, b1); seating.checkoutGroupBatch(grp.id, b1)
    const r1 = seating.seatNextBatchOnTable('101', grp.id, b2)
    seating.seatNextBatchOnTable('102', grp.id, b2)
    expect(g(grp.id).batches[0].releasedAt).toBeTruthy()
    const u = seating.undoSeatNextBatchOnTable(r1.undo)
    expect(u.ok).toBe(false)
    expect(t('101')).toMatchObject({ status: 'dining', currentRef: { batchId: b2 } })
    expect(g(grp.id).batches[0].releasedAt).toBeTruthy()
  })
  it('跨團：A 團唯一一梯被 B 團逐桌接走、第二次讓 A 自動結團 → 復原第一次被拒、不留孤兒待清桌', () => {
    const A = groupService.create({ date: TODAY, agencyName: 'A社', counts: { total: 10 }, batches: [{ label: 'A一梯', timeSlot: '11:30', tableNumbers: ['101', '102'], guests: 10 }] })
    const B = groupService.create({ date: TODAY, agencyName: 'B社', counts: { total: 10 }, batches: [{ label: 'B一梯', timeSlot: '13:00', tableNumbers: ['103', '104'], guests: 10 }] })
    seating.seatGroupBatch(A.id, A.batches[0].id); seating.checkoutGroupBatch(A.id, A.batches[0].id)
    const r1 = seating.seatNextBatchOnTable('101', B.id, B.batches[0].id)
    seating.seatNextBatchOnTable('102', B.id, B.batches[0].id)
    expect(g(A.id).status).toBe('completed')
    expect(seating.undoSeatNextBatchOnTable(r1.undo).ok).toBe(false)
    expect(g(A.id).status).toBe('completed')
    expect(t('101').currentRef.groupId).toBe(B.id)
  })
  it('這一動自己造成的收斂仍可倒回（最後一張待清桌被接走）', () => {
    const { grp, b1, b2 } = twoBatch()
    seating.seatGroupBatch(grp.id, b1); seating.checkoutGroupBatch(grp.id, b1)
    seating.clearGroupTable('102')
    const r = seating.seatNextBatchOnTable('101', grp.id, b2)
    expect(g(grp.id).batches[0].releasedAt).toBeTruthy()
    expect(seating.undoSeatNextBatchOnTable(r.undo).ok).toBe(true)
    expect(g(grp.id).batches[0].releasedAt).toBeFalsy()
  })
})

describe('第二梯整梯入座的復原：前梯之後被別次操作收斂 → 拒絕', () => {
  it('b1 還有 103：b2 接走 101/102 後清 103 讓 b1 收斂 → 復原 b2 被拒、桌不動', () => {
    const { grp, b1, b2 } = twoBatch(['101', '102', '103'], ['101', '102'])
    seating.seatGroupBatch(grp.id, b1); seating.checkoutGroupBatch(grp.id, b1)
    const s = seating.seatGroupBatch(grp.id, b2)
    expect(s.undo.settled).toEqual([])
    expect(seating.clearGroupTable('103').batchReleased).toBe(true)
    expect(seating.undoSeatGroupBatch(s.undo).ok).toBe(false)
    expect(t('101')).toMatchObject({ status: 'dining', currentRef: { batchId: b2 } })
    expect(g(grp.id).batches[0].releasedAt).toBeTruthy()
  })
})

describe('團體換桌專用復原 undoMoveGroupTable', () => {
  it('兩梯共用圈桌：第一梯 101→105 後復原成功（不被「已圈給第二梯」擋）、圈桌與入座時間倒回', () => {
    const { grp, b1 } = twoBatch()
    seating.seatGroupBatch(grp.id, b1)
    const seatedAt = t('101').seatedAt
    expect(seating.moveGroupTable('101', '105', { groupId: grp.id, batchId: b1 }).ok).toBe(true)
    const u = seating.undoMoveGroupTable({ groupId: grp.id, batchId: b1, from: '101', to: '105' })
    expect(u.ok).toBe(true)
    expect(t('101')).toMatchObject({ status: 'dining', seatedAt, currentRef: { groupId: grp.id, batchId: b1 } })
    expect(t('105')).toMatchObject({ status: 'vacant', currentRef: null })
    expect(g(grp.id).batches[0].tableNumbers).toEqual(['101', '102'])
  })
  it('換桌當下原桌就有的預配＝原狀，復原照樣倒回；換桌之後才出現的預配／別團圈桌 → 拒絕', () => {
    const { grp, b1 } = twoBatch()
    seating.seatGroupBatch(grp.id, b1)
    const pre = bookingService.create({ name: '原有預配', phone: '0912345678', guests: 2, date: TODAY, timeSlot: '11:30', source: 'phone', status: 'confirmed', assignedTableId: '101' })
    const r = seating.moveGroupTable('101', '105', { groupId: grp.id, batchId: b1 })
    expect(r.undo.claims.bookings).toEqual([String(pre.id)])
    expect(seating.undoMoveGroupTable(r.undo).ok).toBe(true)
  })
  it('★ 換桌之後原桌才被排了時段重疊的預配 → 拒絕、不壓到那組', () => {
    const { grp, b1 } = twoBatch()
    seating.seatGroupBatch(grp.id, b1)
    const r = seating.moveGroupTable('101', '105', { groupId: grp.id, batchId: b1 })
    bookingService.create({ name: '新預配', phone: '0912345678', guests: 2, date: TODAY, timeSlot: '11:30', source: 'phone', status: 'confirmed', assignedTableId: '101' })
    const u = seating.undoMoveGroupTable(r.undo)
    expect(u.ok).toBe(false)
    expect(t('105').status).toBe('dining')
    expect(g(grp.id).batches[0].tableNumbers).toEqual(['105', '102'])
  })
  it('★ 換桌之後原桌被別團圈走（未釋出梯次）→ 拒絕', () => {
    const { grp, b1 } = twoBatch()
    seating.seatGroupBatch(grp.id, b1)
    const r = seating.moveGroupTable('101', '105', { groupId: grp.id, batchId: b1 })
    groupService.create({ date: TODAY, agencyName: 'B社', counts: { total: 6 }, batches: [{ label: 'B一梯', timeSlot: '13:00', tableNumbers: ['101'], guests: 6 }] })
    expect(seating.undoMoveGroupTable(r.undo).ok).toBe(false)
    expect(t('105').status).toBe('dining')
  })
  it('★ 原桌已被別組坐走 → 不搶、圈桌不動', () => {
    const { grp, b1 } = twoBatch()
    seating.seatGroupBatch(grp.id, b1)
    seating.moveGroupTable('101', '105', { groupId: grp.id, batchId: b1 })
    const bk = bookingService.create({ name: '散客', phone: '0912345678', guests: 2, date: TODAY, timeSlot: '11:30', source: 'phone', status: 'confirmed' })
    tableService.seatTable('101', bk.id)
    const u = seating.undoMoveGroupTable({ groupId: grp.id, batchId: b1, from: '101', to: '105' })
    expect(u.ok).toBe(false)
    expect(t('101')).toMatchObject({ status: 'dining', currentBookingId: bk.id })
    expect(g(grp.id).batches[0].tableNumbers).toEqual(['105', '102'])
  })
  it('★ 換過去的桌已離席 → 不動', () => {
    const { grp, b1 } = twoBatch()
    seating.seatGroupBatch(grp.id, b1)
    seating.moveGroupTable('101', '105', { groupId: grp.id, batchId: b1 })
    seating.checkoutGroupTable('105')
    expect(seating.undoMoveGroupTable({ groupId: grp.id, batchId: b1, from: '101', to: '105' }).ok).toBe(false)
    expect(t('105').status).toBe('cleaning')
  })
})

describe('canUndoSeatGroupBatch：梯次入座有沒有復原', () => {
  it('整梯都是空桌 → 有；接走前梯團體待清桌 → 有', () => {
    const { grp, b1, b2 } = twoBatch()
    expect(seating.canUndoSeatGroupBatch(grp.id, b1)).toBe(true)
    seating.seatGroupBatch(grp.id, b1); seating.checkoutGroupBatch(grp.id, b1)
    expect(seating.canUndoSeatGroupBatch(grp.id, b2)).toBe(true)
  })
  it('★ 接走散客待清桌 → 沒有（UI 退回確認框）', () => {
    const { grp, b1 } = twoBatch()
    const bk = bookingService.create({ name: '散客', phone: '0912345678', guests: 2, date: TODAY, timeSlot: '11:00', source: 'phone', status: 'arrived' })
    tableService.seatTable('101', bk.id); tableService.checkoutTable('101')
    expect(seating.canUndoSeatGroupBatch(grp.id, b1)).toBe(false)
  })
  it('★ 本梯有桌早已坐著（重按）→ 沒有', () => {
    const { grp, b1 } = twoBatch()
    seating.seatGroupBatch(grp.id, b1)
    expect(seating.canUndoSeatGroupBatch(grp.id, b1)).toBe(false)
  })
})

describe('canUndoSeatGroupBatch 改派預演（swap）', () => {
  it('★ 改派後的整梯入座會接走散客待清桌 → 沒有復原；換成空桌 → 有', () => {
    const { grp, b1 } = twoBatch(['101', '102'], ['103'])
    const bk = bookingService.create({ name: '散客', phone: '0912345678', guests: 2, date: TODAY, timeSlot: '11:00', source: 'phone', status: 'arrived' })
    tableService.seatTable('103', bk.id); tableService.checkoutTable('103')
    const other = bookingService.create({ name: '佔桌', phone: '0912345678', guests: 2, date: TODAY, timeSlot: '11:00', source: 'phone', status: 'arrived' })
    tableService.seatTable('101', other.id)   // 101 被佔
    expect(seating.canUndoSeatGroupBatch(grp.id, b1, { from: '101', to: '103' })).toBe(false)
    expect(seating.canUndoSeatGroupBatch(grp.id, b1, { from: '101', to: '104' })).toBe(true)
  })
})
