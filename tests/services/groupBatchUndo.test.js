// 尖峰精簡（2026-11）：團體梯次動作拿掉確認框後的復原——
//   整梯清桌釋出（releaseGroupBatch／undoReleaseGroupBatch）、清桌＋接下一梯（seatNextBatchOnTable／undoSeatNextBatchOnTable）、
//   第二梯接走前梯待清桌的入座（seatGroupBatch 的 displaced／settled 快照）、團體加桌／改派桌位的復原。
// 一律用真的 service（localStorage）。每項至少：①復原把桌＋團單（releasedAt／結團）一起倒回 ②桌被別組佔走 → 安全失敗、不覆蓋。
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

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 10, 1, 11, 30))
  tableService.bulkWrite([mkTable('101'), mkTable('102'), mkTable('103'), mkTable('104'), mkTable('105')])
})
afterEach(() => { vi.useRealTimers() })

const twoBatches = () => {
  const grp = groupService.create({
    date: TODAY, agencyName: '快樂旅行社', counts: { total: 22 },
    batches: [
      { label: '第一梯', timeSlot: '11:30', tableNumbers: ['101', '102'], guests: 12 },
      { label: '第二梯', timeSlot: '13:00', tableNumbers: ['101', '102'], guests: 10 },
    ],
  })
  return { grp, b1: grp.batches[0].id, b2: grp.batches[1].id }
}
const oneBatch = () => {
  const grp = groupService.create({
    date: TODAY, agencyName: '快樂旅行社', counts: { total: 12 },
    batches: [{ label: '第一梯', timeSlot: '11:30', tableNumbers: ['101', '102'], guests: 12 }],
  })
  return { grp, b: grp.batches[0].id }
}

describe('整梯清桌釋出的復原（undoReleaseGroupBatch）', () => {
  it('復原：被清的桌倒回「待清＋原 currentRef」，這一動落的 releasedAt 與自動結團一併倒回', () => {
    const { grp, b } = oneBatch()
    seating.seatGroupBatch(grp.id, b)
    seating.checkoutGroupBatch(grp.id, b)
    const r = seating.releaseGroupBatch(grp.id, b)
    expect(r).toMatchObject({ ok: true, batchReleased: true, groupCompleted: true })
    expect(g(grp.id).status).toBe('completed')
    expect(g(grp.id).batches[0].releasedAt).toBeTruthy()
    const u = seating.undoReleaseGroupBatch(r.snapshot)
    expect(u).toMatchObject({ ok: true, restored: ['101', '102'], failed: [] })
    for (const n of ['101', '102']) expect(t(n)).toMatchObject({ status: 'cleaning', currentBookingId: null, currentRef: { type: 'group', groupId: grp.id, batchId: b } })
    expect(g(grp.id).status).not.toBe('completed')
    expect(g(grp.id).batches[0].releasedAt).toBeFalsy()
  })

  it('★ 其中一桌已被別組坐走 → 那桌進 failed、不搶；其餘照倒，releasedAt 撤掉（本梯又有桌指向它）', () => {
    const { grp, b } = oneBatch()
    seating.seatGroupBatch(grp.id, b)
    seating.checkoutGroupBatch(grp.id, b)
    const r = seating.releaseGroupBatch(grp.id, b)
    const bk = bookingService.create({ name: '王先生', phone: '0912345678', guests: 2, date: TODAY, timeSlot: '12:00', source: 'phone', status: 'confirmed' })
    tableService.seatTable('102', bk.id)   // 102 被下一組坐走
    const u = seating.undoReleaseGroupBatch(r.snapshot)
    expect(u).toMatchObject({ ok: true, restored: ['101'], failed: ['102'] })
    expect(t('101').status).toBe('cleaning')
    expect(t('102')).toMatchObject({ status: 'dining', currentBookingId: bk.id })   // 沒被覆蓋
    expect(g(grp.id).batches[0].releasedAt).toBeFalsy()
  })

  it('★ 全部桌都被佔走 → ok:false、團單什麼都不動（releasedAt 與結團維持）', () => {
    const { grp, b } = oneBatch()
    seating.seatGroupBatch(grp.id, b)
    seating.checkoutGroupBatch(grp.id, b)
    const r = seating.releaseGroupBatch(grp.id, b)
    const bk = bookingService.create({ name: '王先生', phone: '0912345678', guests: 2, date: TODAY, timeSlot: '12:00', source: 'phone', status: 'confirmed' })
    tableService.seatTable('101', bk.id)
    tableService.seatTable('102', bk.id)
    const u = seating.undoReleaseGroupBatch(r.snapshot)
    expect(u.ok).toBe(false)
    expect(u.failed).toEqual(['101', '102'])
    expect(g(grp.id).status).toBe('completed')
    expect(g(grp.id).batches[0].releasedAt).toBeTruthy()
  })

  it('逐桌離席後只釋出了部分桌（另一桌仍在用餐）→ 沒落 releasedAt；復原只倒那一桌，不動團單', () => {
    const { grp, b } = oneBatch()
    seating.seatGroupBatch(grp.id, b)
    seating.checkoutGroupTable('101')
    const r = seating.releaseGroupBatch(grp.id, b)
    expect(r).toMatchObject({ ok: true, cleared: ['101'], batchReleased: false })
    const u = seating.undoReleaseGroupBatch(r.snapshot)
    expect(u).toMatchObject({ ok: true, restored: ['101'] })
    expect(t('101').status).toBe('cleaning')
    expect(t('102').status).toBe('dining')
    expect(g(grp.id).batches[0].releasedAt).toBeFalsy()
  })

  it('團單之後被取消／結團狀態變了 → 不倒', () => {
    const { grp, b } = oneBatch()
    seating.seatGroupBatch(grp.id, b)
    seating.checkoutGroupBatch(grp.id, b)
    const r = seating.releaseGroupBatch(grp.id, b)
    groupService.setStatus(grp.id, 'cancelled')   // 結團後又被改成取消
    const u = seating.undoReleaseGroupBatch(r.snapshot)
    expect(u.ok).toBe(false)
    expect(t('101').status).toBe('vacant')
  })
})

describe('清桌＋接下一梯入座的復原（undoSeatNextBatchOnTable）', () => {
  const setup = () => {
    const { grp, b1, b2 } = twoBatches()
    seating.seatGroupBatch(grp.id, b1)
    seating.checkoutGroupBatch(grp.id, b1)   // 101、102 待清（第一梯）
    return { grp, b1, b2 }
  }

  it('復原：桌回「待清＋第一梯 currentRef」；第一梯因此落的 releasedAt 不在（還有 102 指向它）', () => {
    const { grp, b1, b2 } = setup()
    const r = seating.seatNextBatchOnTable('101', grp.id, b2)
    expect(r.ok).toBe(true)
    expect(r.undo).toBeTruthy()
    expect(t('101')).toMatchObject({ status: 'dining', currentRef: { groupId: grp.id, batchId: b2 } })
    const u = seating.undoSeatNextBatchOnTable(r.undo)
    expect(u).toEqual({ ok: true, tableNumber: '101' })
    expect(t('101')).toMatchObject({ status: 'cleaning', currentBookingId: null, seatedAt: null, currentRef: { type: 'group', groupId: grp.id, batchId: b1 } })
  })

  it('接走的是第一梯最後一張待清桌 → 第一梯落 releasedAt；復原連 releasedAt 一起倒回', () => {
    const { grp, b1, b2 } = setup()
    seating.clearGroupTable('102')   // 第一梯只剩 101 待清
    const r = seating.seatNextBatchOnTable('101', grp.id, b2)
    expect(r.prevBatchReleased).toBe(true)
    expect(g(grp.id).batches[0].releasedAt).toBeTruthy()
    const u = seating.undoSeatNextBatchOnTable(r.undo)
    expect(u.ok).toBe(true)
    expect(g(grp.id).batches[0].releasedAt).toBeFalsy()
    expect(t('101').currentRef.batchId).toBe(b1)
  })

  it('★ 第二梯這桌已離席（不再是用餐中）→ 安全失敗、桌不動', () => {
    const { grp, b2 } = setup()
    const r = seating.seatNextBatchOnTable('101', grp.id, b2)
    seating.checkoutGroupTable('101')
    const u = seating.undoSeatNextBatchOnTable(r.undo)
    expect(u.ok).toBe(false)
    expect(u.error).toContain('101')
    expect(t('101').status).toBe('cleaning')
    expect(t('101').currentRef.batchId).toBe(b2)
  })

  it('★ 這桌被散客坐走 → 安全失敗、不清別人的桌', () => {
    const { grp, b2 } = setup()
    const r = seating.seatNextBatchOnTable('101', grp.id, b2)
    const bk = bookingService.create({ name: '王先生', phone: '0912345678', guests: 2, date: TODAY, timeSlot: '12:00', source: 'phone', status: 'confirmed' })
    tableService.seatTable('101', bk.id)
    const u = seating.undoSeatNextBatchOnTable(r.undo)
    expect(u.ok).toBe(false)
    expect(t('101')).toMatchObject({ status: 'dining', currentBookingId: bk.id })
  })

  it('接走的不是團體待清桌（空桌）→ 不給 undo（不給假的復原鈕）', () => {
    const { grp, b1, b2 } = twoBatches()
    seating.seatGroupBatch(grp.id, b1)
    seating.checkoutGroupBatch(grp.id, b1)
    seating.clearGroupTable('101')   // 101 已清成空桌
    const r = seating.seatNextBatchOnTable('101', grp.id, b2)
    expect(r.ok).toBe(true)
    expect(r.undo).toBeUndefined()
  })
})

describe('整梯入座接走前梯待清桌的復原（seatGroupBatch displaced／settled）', () => {
  it('第二梯整梯入座接走第一梯兩張待清桌 → 復原後兩桌回「第一梯待清」、第一梯 releasedAt 與結團倒回', () => {
    const { grp, b1, b2 } = twoBatches()
    seating.seatGroupBatch(grp.id, b1)
    seating.checkoutGroupBatch(grp.id, b1)
    const r = seating.seatGroupBatch(grp.id, b2)
    expect(r.ok).toBe(true)
    expect(r.undo.displaced.map(d => d.tableNumber)).toEqual(['101', '102'])
    expect(g(grp.id).batches[0].releasedAt).toBeTruthy()   // 第一梯的桌都被接走 → 落 releasedAt
    const u = seating.undoSeatGroupBatch(r.undo)
    expect(u.ok).toBe(true)
    for (const n of ['101', '102']) expect(t(n)).toMatchObject({ status: 'cleaning', currentBookingId: null, currentRef: { groupId: grp.id, batchId: b1 } })
    expect(g(grp.id).batches[0].releasedAt).toBeFalsy()
    expect(g(grp.id).status).toBe('arrived')
  })

  it('★ 其中一桌第二梯已離席 → 整梯不動（不留半套）', () => {
    const { grp, b1, b2 } = twoBatches()
    seating.seatGroupBatch(grp.id, b1)
    seating.checkoutGroupBatch(grp.id, b1)
    const r = seating.seatGroupBatch(grp.id, b2)
    seating.checkoutGroupTable('102')
    const u = seating.undoSeatGroupBatch(r.undo)
    expect(u.ok).toBe(false)
    expect(t('101').status).toBe('dining')
    expect(g(grp.id).batches[0].releasedAt).toBeTruthy()
  })

  it('前梯的 releasedAt 之後被別人撤掉 → 復原不動（避免與別次操作打架）', () => {
    const { grp, b1, b2 } = twoBatches()
    seating.seatGroupBatch(grp.id, b1)
    seating.checkoutGroupBatch(grp.id, b1)
    const r = seating.seatGroupBatch(grp.id, b2)
    groupService.clearBatchReleased(grp.id, b1)
    const u = seating.undoSeatGroupBatch(r.undo)
    expect(u.ok).toBe(false)
    expect(t('101').currentRef.batchId).toBe(b2)
  })
})

describe('團體加桌／改派桌位的復原', () => {
  it('加桌復原：桌回空桌、從梯次圈桌拿掉', () => {
    const { grp, b } = oneBatch()
    seating.seatGroupBatch(grp.id, b)
    const r = seating.addGroupBatchTable(grp.id, b, '103')
    expect(r.ok).toBe(true)
    expect(g(grp.id).batches[0].tableNumbers).toContain('103')
    const u = seating.undoAddGroupBatchTable(grp.id, b, '103')
    expect(u).toEqual({ ok: true, tableNumber: '103' })
    expect(t('103')).toMatchObject({ status: 'vacant', currentRef: null })
    expect(g(grp.id).batches[0].tableNumbers).toEqual(['101', '102'])
  })

  it('★ 加桌後那桌已離席 → 不撤', () => {
    const { grp, b } = oneBatch()
    seating.seatGroupBatch(grp.id, b)
    seating.addGroupBatchTable(grp.id, b, '103')
    seating.checkoutGroupTable('103')
    const u = seating.undoAddGroupBatchTable(grp.id, b, '103')
    expect(u.ok).toBe(false)
    expect(t('103').status).toBe('cleaning')
    expect(g(grp.id).batches[0].tableNumbers).toContain('103')
  })

  it('改派＋整梯入座復原：入座倒回、圈桌換回原桌', () => {
    const { grp, b } = oneBatch()
    tableService.seatTable('102', bookingService.create({ name: '王先生', phone: '0912345678', guests: 2, date: TODAY, timeSlot: '12:00', source: 'phone', status: 'confirmed' }).id)   // 102 被佔
    const r = seating.reseatGroupBatchTable(grp.id, b, '102', '103')
    expect(r).toMatchObject({ ok: true, seated: true })
    expect(g(grp.id).batches[0].tableNumbers).toEqual(['101', '103'])
    const u = seating.undoReseatGroupBatchTable(r.undo)
    expect(u.ok).toBe(true)
    expect(g(grp.id).batches[0].tableNumbers).toEqual(['101', '102'])
    for (const n of ['101', '103']) expect(t(n)).toMatchObject({ status: 'vacant', currentRef: null })
    expect(t('102').status).toBe('dining')   // 別組的桌沒動
  })

  it('★ 改派入座後新桌已離席 → 整個不動（圈桌維持改派後）', () => {
    const { grp, b } = oneBatch()
    tableService.seatTable('102', bookingService.create({ name: '王先生', phone: '0912345678', guests: 2, date: TODAY, timeSlot: '12:00', source: 'phone', status: 'confirmed' }).id)
    const r = seating.reseatGroupBatchTable(grp.id, b, '102', '103')
    seating.checkoutGroupTable('103')
    const u = seating.undoReseatGroupBatchTable(r.undo)
    expect(u.ok).toBe(false)
    expect(g(grp.id).batches[0].tableNumbers).toEqual(['101', '103'])
  })

  it('只落了圈桌改派（另一桌仍被佔、沒入座）：復原換回圈桌；新桌若已被用就不動', () => {
    const { grp, b } = oneBatch()
    const bk = bookingService.create({ name: '王先生', phone: '0912345678', guests: 2, date: TODAY, timeSlot: '12:00', source: 'phone', status: 'confirmed' })
    tableService.seatTable('101', bk.id)
    tableService.seatTable('102', bk.id)
    const r = seating.reseatGroupBatchTable(grp.id, b, '102', '103')
    expect(r).toMatchObject({ ok: true, seated: false })
    expect(r.undo.seatUndo).toBeNull()
    const u = seating.undoReseatGroupBatchTable(r.undo)
    expect(u.ok).toBe(true)
    expect(g(grp.id).batches[0].tableNumbers).toEqual(['101', '102'])
    // 再改派一次後，103 被別組坐走 → 復原不動
    const r2 = seating.reseatGroupBatchTable(grp.id, b, '102', '103')
    tableService.seatTable('103', bk.id)
    const u2 = seating.undoReseatGroupBatchTable(r2.undo)
    expect(u2.ok).toBe(false)
    expect(g(grp.id).batches[0].tableNumbers).toEqual(['101', '103'])
  })
})
