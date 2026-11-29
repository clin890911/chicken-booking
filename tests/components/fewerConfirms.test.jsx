// 尖峰精簡（2026-11）：離席／直接釋出／團體梯次入座／整梯離席／整梯清桌釋出／清桌＋接下一梯 不再跳確認框，
// 按下立刻執行、toast 帶復原。confirm 一律回 false（若還有人去問確認，動作就不會執行 → 測試會紅）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { todayStr } from '../../src/utils/timeSlots'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const ctx = {}
const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), action: vi.fn() }
const confirmFn = vi.fn(async () => false)
vi.mock('../../src/contexts/BookingContext', () => ({ useBooking: () => ctx }))
vi.mock('../../src/contexts/AuthContext', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, useAuth: () => ({ can: () => true }) }
})
vi.mock('../../src/components/ui/Toast', () => ({ useToast: () => toast, useConfirm: () => confirmFn }))
vi.mock('../../src/contexts/HandoffContext', () => ({ useHandoff: () => ({ canWrite: false }) }))

const BookingCard = (await import('../../src/components/booking/BookingCard')).default
const GroupTodayCard = (await import('../../src/components/admin/ops/GroupTodayCard')).default
const GroupTableSection = (await import('../../src/components/admin/floormap/GroupTableSection')).default

let container, root
const mount = (el) => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => { root.render(el) })
}
const click = async (text, exact = false) => {
  const b = [...container.querySelectorAll('button')].find(x => exact ? x.textContent.trim() === text : x.textContent.includes(text))
  expect(b, text).toBeTruthy()
  await act(async () => { b.click() })
}
beforeEach(() => { vi.clearAllMocks() })
afterEach(() => { act(() => root?.unmount()); container?.remove() })

describe('今日訂位卡：客人已離席／直接釋出', () => {
  const booking = { id: 'B1', name: '余先生', phone: '0933111222', guests: 2, date: todayStr(), timeSlot: '11:00', status: 'arrived', source: 'walkin', assignedTableId: '105', extraTableIds: [], notes: {} }
  const undoSnap = { bookingId: 'B1', prevStatus: 'arrived', tables: [{ number: '105', seatedAt: null }] }
  const setup = () => {
    Object.assign(ctx, {
      tables: [{ number: '105', capacity: 4, floor: '1F', isActive: true, status: 'dining', currentBookingId: 'B1', seatedAt: new Date().toISOString() }],
      bookings: [booking], groupReservations: [], settings: {},
      checkoutBooking: vi.fn(() => ({ ok: true, undo: undoSnap })),
      finalizeBooking: vi.fn(() => ({ ok: true, undo: undoSnap })),
      undoCheckoutBooking: vi.fn(() => ({ ok: true, tableNumbers: ['105'] })),
      cancelBooking: vi.fn(), undoCancelBooking: vi.fn(), seatBooking: vi.fn(), setStatus: vi.fn(), clearBookingPreassign: vi.fn(),
      findReserveCandidates: vi.fn(() => ({ kind: 'hold', tables: [] })),
    })
    mount(<BookingCard booking={booking} onAssign={() => {}} onMove={() => {}} />)
    act(() => { container.querySelector('summary')?.click() })
  }

  it('客人已離席：不問確認、立刻離席，toast 帶「↩ 復原離席」→ 走 undoCheckoutBooking', async () => {
    setup()
    await click('客人已離席')
    expect(confirmFn).not.toHaveBeenCalled()
    expect(ctx.checkoutBooking).toHaveBeenCalledWith('B1')
    const [, action, opts] = toast.action.mock.calls.at(-1)
    expect(action.label).toBe('↩ 復原離席')
    expect(opts.duration).toBe(8000)
    action.onClick()
    expect(ctx.undoCheckoutBooking).toHaveBeenCalledWith(undoSnap)
  })

  it('直接釋出：不問確認、立刻釋出，toast 帶「↩ 復原釋出」→ 走 undoCheckoutBooking；桌被佔走時 toast.error、不拋錯', async () => {
    setup()
    await click('直接釋出')
    expect(confirmFn).not.toHaveBeenCalled()
    expect(ctx.finalizeBooking).toHaveBeenCalledWith('B1')
    const [, action] = toast.action.mock.calls.at(-1)
    expect(action.label).toBe('↩ 復原釋出')
    ctx.undoCheckoutBooking.mockReturnValueOnce({ ok: false, error: '105 已被下一組使用（用餐中），未復原' })
    expect(() => action.onClick()).not.toThrow()
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('105'))
  })
})

describe('團體梯次動作（今日團體卡）', () => {
  const batch = { id: 'BT1', label: '第一梯', timeSlot: '12:30', guests: 20, tableNumbers: ['105'] }
  const group = { id: 'G1', agencyName: '某旅行社', guideName: '導', status: 'arrived', counts: { total: 20 }, batches: [batch] }
  const tbl = (status) => ({ number: '105', capacity: 6, floor: '1F', isActive: true, status, currentBookingId: null, currentRef: status === 'vacant' ? null : { type: 'group', groupId: 'G1', batchId: 'BT1' } })

  it('梯次入座：不問確認，立刻 seatGroupBatch', async () => {
    Object.assign(ctx, { tables: [tbl('vacant')], groupBatchSeatUndoable: vi.fn(() => true), seatGroupBatch: vi.fn(() => ({ ok: true, tableNumbers: ['105'] })), undoSeatGroupBatch: vi.fn() })
    mount(<GroupTodayCard group={{ ...group, status: 'confirmed' }} />)
    await click('梯次入座')
    expect(confirmFn).not.toHaveBeenCalled()
    expect(ctx.seatGroupBatch).toHaveBeenCalledWith('G1', 'BT1')
  })

  it('★ 梯次入座沒有復原（接走散客待清桌）→ 退回確認框：確認回 false 就不入座', async () => {
    Object.assign(ctx, { tables: [tbl('vacant')], groupBatchSeatUndoable: vi.fn(() => false), seatGroupBatch: vi.fn(() => ({ ok: true, tableNumbers: ['105'] })), undoSeatGroupBatch: vi.fn() })
    mount(<GroupTodayCard group={{ ...group, status: 'confirmed' }} />)
    await click('梯次入座')
    expect(confirmFn).toHaveBeenCalledTimes(1)
    expect(ctx.seatGroupBatch).not.toHaveBeenCalled()
  })

  it('梯次離席：不問確認，立刻 checkoutGroupBatch', async () => {
    Object.assign(ctx, { tables: [tbl('dining')], checkoutGroupBatch: vi.fn(() => ({ ok: true, snapshot: { groupId: 'G1', batchId: 'BT1', tables: [] } })), undoGroupCheckout: vi.fn() })
    mount(<GroupTodayCard group={group} />)
    await click('梯次離席')
    expect(confirmFn).not.toHaveBeenCalled()
    expect(ctx.checkoutGroupBatch).toHaveBeenCalledWith('G1', 'BT1')
  })

  it('整梯清桌釋出：不問確認、toast 帶「↩ 復原清桌」→ undoReleaseGroupBatch；桌被佔走只說明、不拋錯', async () => {
    const snapshot = { groupId: 'G1', batchId: 'BT1', tables: [{ tableNumber: '105', ref: { type: 'group', groupId: 'G1', batchId: 'BT1' } }] }
    Object.assign(ctx, {
      tables: [tbl('cleaning')],
      releaseGroupBatch: vi.fn(() => ({ ok: true, cleared: ['105'], snapshot })),
      undoReleaseGroupBatch: vi.fn(() => ({ ok: true, restored: [], failed: ['105'] })),
    })
    mount(<GroupTodayCard group={group} />)
    await click('整梯清桌釋出')
    expect(confirmFn).not.toHaveBeenCalled()
    expect(ctx.releaseGroupBatch).toHaveBeenCalledWith('G1', 'BT1')
    const [, action] = toast.action.mock.calls.at(-1)
    expect(action.label).toBe('↩ 復原清桌')
    expect(() => action.onClick()).not.toThrow()
    expect(ctx.undoReleaseGroupBatch).toHaveBeenCalledWith(snapshot)
    expect(toast.info).toHaveBeenCalledWith(expect.stringContaining('105'))
  })

  it('整梯清桌釋出連按兩次復原：第二次不重打、不誤報', async () => {
    const snapshot = { groupId: 'G1', batchId: 'BT1', tables: [] }
    Object.assign(ctx, { tables: [tbl('cleaning')], releaseGroupBatch: vi.fn(() => ({ ok: true, cleared: ['105'], snapshot })), undoReleaseGroupBatch: vi.fn(() => ({ ok: true, restored: ['105'], failed: [] })) })
    mount(<GroupTodayCard group={group} />)
    await click('整梯清桌釋出')
    const [, action] = toast.action.mock.calls.at(-1)
    action.onClick(); action.onClick()
    expect(ctx.undoReleaseGroupBatch).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('整團完成仍然先問確認（沒有復原，不在這次範圍）', async () => {
    Object.assign(ctx, { tables: [tbl('dining')], finalizeGroup: vi.fn(() => ({ ok: true })), checkoutGroupBatch: vi.fn() })
    mount(<GroupTodayCard group={group} />)
    await click('整團完成')
    expect(confirmFn).toHaveBeenCalledTimes(1)
    expect(ctx.finalizeGroup).not.toHaveBeenCalled()   // confirm 回 false → 不執行
  })
})

describe('團體桌抽屜 GroupTableSection', () => {
  const batch = { id: 'BT1', label: '第一梯', timeSlot: '12:30', guests: 20, tableNumbers: ['105', '106'] }
  const nextB = { id: 'BT2', label: '第二梯', timeSlot: '13:30', guests: 10, tableNumbers: ['105'] }
  const g = { id: 'G1', agencyName: '某旅行社', guideName: '導', status: 'arrived', counts: { total: 30 }, batches: [batch, nextB] }
  const perms = { table: true, group: true, walkIn: true }
  const ref = { type: 'group', groupId: 'G1', batchId: 'BT1' }
  const mk = (n, status) => ({ number: n, capacity: 6, floor: '1F', isActive: true, status, currentBookingId: null, currentRef: status === 'vacant' ? null : ref })

  it('整梯離席：不問確認', async () => {
    const table = mk('105', 'dining')
    Object.assign(ctx, { tables: [table, mk('106', 'dining')], checkoutGroupBatch: vi.fn(() => ({ ok: true, snapshot: {} })), undoGroupCheckout: vi.fn() })
    mount(<GroupTableSection table={table} groupRef={g} groupBatch={batch} perms={perms} onClose={() => {}} />)
    await click('整梯離席')
    expect(confirmFn).not.toHaveBeenCalled()
    expect(ctx.checkoutGroupBatch).toHaveBeenCalledWith('G1', 'BT1')
  })

  it('清桌＋接下一梯：不問確認、toast 帶「↩ 復原接梯」→ undoSeatNextBatchOnTable；桌已離席時 toast.error', async () => {
    const table = mk('105', 'cleaning')
    const undo = { tableNumber: '105', groupId: 'G1', batchId: 'BT2' }
    Object.assign(ctx, {
      tables: [table, mk('106', 'dining')],
      seatNextBatchOnTable: vi.fn(() => ({ ok: true, prevBatchReleased: false, undo })),
      undoSeatNextBatchOnTable: vi.fn(() => ({ ok: false, error: '105 已離席、換桌或被別組使用，未復原' })),
    })
    mount(<GroupTableSection table={table} groupRef={g} groupBatch={batch} perms={perms} onClose={() => {}} />)
    await click('清桌完成＋')
    expect(confirmFn).not.toHaveBeenCalled()
    expect(ctx.seatNextBatchOnTable).toHaveBeenCalledWith('105', 'G1', 'BT2')
    const [, action] = toast.action.mock.calls.at(-1)
    expect(action.label).toBe('↩ 復原接梯')
    action.onClick()
    expect(ctx.undoSeatNextBatchOnTable).toHaveBeenCalledWith(undo)
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('105'))
  })

  it('整梯清桌釋出：不問確認，帶復原', async () => {
    const t1 = mk('105', 'cleaning'); const t2 = mk('106', 'cleaning')
    Object.assign(ctx, {
      tables: [t1, t2],
      releaseGroupBatch: vi.fn(() => ({ ok: true, cleared: ['105', '106'], snapshot: { groupId: 'G1', batchId: 'BT1', tables: [] } })),
      undoReleaseGroupBatch: vi.fn(),
    })
    mount(<GroupTableSection table={t1} groupRef={{ ...g, batches: [batch] }} groupBatch={batch} perms={perms} onClose={() => {}} />)
    await click('整梯清桌釋出')
    expect(confirmFn).not.toHaveBeenCalled()
    expect(toast.action.mock.calls.at(-1)[1].label).toBe('↩ 復原清桌')
  })

  it('梯次入座（團保桌）：不問確認', async () => {
    const table = mk('105', 'vacant')
    Object.assign(ctx, { tables: [table], groupBatchSeatUndoable: vi.fn(() => true), seatGroupBatch: vi.fn(() => ({ ok: true, tableNumbers: ['105', '106'] })), undoSeatGroupBatch: vi.fn() })
    mount(<GroupTableSection table={table} groupRef={null} groupBatch={null} groupHold={{ holds: [{ group: g, batch }] }} perms={perms} onClose={() => {}} />)
    await click('入座（整梯')
    expect(confirmFn).not.toHaveBeenCalled()
    expect(ctx.seatGroupBatch).toHaveBeenCalledWith('G1', 'BT1')
  })
})
