import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

// PR3 舊資料隨查（畫面層）：本機只留日期窗，窗外歷史向雲端補查。
// 雲端查詢函式全部 mock（不發任何網路請求）；驗：合併去重本機優先、失敗明確顯示、帶檔帶出老顧客、顧客分頁。

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const ctx = {
  settings: { openTime: '11:00', closeTime: '21:00', slotInterval: 30, seatings: [] },
  tables: [], bookings: [], customers: [], groupReservations: [],
  addBooking: vi.fn(d => ({ id: 'B1', ...d })),
  updateCustomer: vi.fn(), setCustomerBlacklist: vi.fn(), setCustomerVip: vi.fn(),
}
const toast = { success: vi.fn(), info: vi.fn(), error: vi.fn(), action: vi.fn() }
const q = vi.hoisted(() => ({
  bookingsByPhone: vi.fn(), customerByPhone: vi.fn(), customersPage: vi.fn(), customerStats: vi.fn(),
}))
vi.mock('../../src/contexts/BookingContext', () => ({ useBooking: () => ctx }))
vi.mock('../../src/contexts/AuthContext', () => ({ useAuth: () => ({ user: { email: 'staff@x' }, usingFirebase: true, can: () => true }) }))
vi.mock('../../src/components/ui/Toast', () => ({ useToast: () => toast, useConfirm: () => vi.fn(async () => true) }))
vi.mock('../../src/services/cloudDataService', async (orig) => ({ ...(await orig()), hasAuthTokenProvider: () => true }))
vi.mock('../../src/services/remoteHistory', async (orig) => {
  const actual = await orig()
  return {
    ...actual,
    fetchBookingsByPhone: q.bookingsByPhone,
    fetchCustomerByPhone: async (phone) => { const c = await q.customerByPhone(phone); return c ? actual.rememberFetchedCustomer(c) : null },
    fetchCustomersPage: q.customersPage,
    fetchCustomerStats: q.customerStats,
  }
})

const CustomerDetailModal = (await import('../../src/components/admin/roster/CustomerDetailModal')).default
const AddWalkinModal = (await import('../../src/components/admin/planning/AddWalkinModal')).default
const CustomersView = (await import('../../src/components/admin/roster/CustomersView')).default
const remote = await import('../../src/services/remoteHistory')

let container, root
const mount = (el) => { act(() => { root.render(el) }) }
const wait = (ms) => act(async () => { await new Promise(r => setTimeout(r, ms)) })
const text = () => document.body.textContent
const btn = (pred) => [...document.querySelectorAll('button')].find(pred)
const setInput = (input, value) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  ctx.bookings = []; ctx.customers = []
  q.customerStats.mockResolvedValue({ total: 1234, vip: 10, blacklisted: 3, repeatGuests: 500 })
  remote.clearRemoteHistoryCache()
})
afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.clearAllMocks() })

describe('CustomerDetailModal：本機＋雲端來訪記錄', () => {
  const customer = { phone: '0912345678', name: '王大明', visits: 3, totalGuests: 8 }

  it('雲端更早的紀錄併進來；同一筆本機優先；依日期新到舊', async () => {
    ctx.bookings = [{ id: 'bIn', phone: '0912345678', date: '2026-12-10', timeSlot: '12:00', guests: 2, status: 'arrived' }]
    q.bookingsByPhone.mockResolvedValue({
      items: [
        { id: 'bIn', phone: '0912345678', date: '2026-12-10', timeSlot: '12:00', guests: 2, status: 'confirmed' }, // 雲端舊版
        { id: 'bOld', phone: '0912-345-678', date: '2026-03-01', timeSlot: '18:00', guests: 4, status: 'completed' },
      ],
      truncated: false,
    })
    mount(<CustomerDetailModal customer={customer} onClose={() => {}} />)
    expect(text()).toContain('正在向雲端載入更早的紀錄')
    await wait(0)
    expect(q.bookingsByPhone).toHaveBeenCalledWith('0912345678')
    expect(text()).toContain('來訪記錄 2 筆')
    const rows = [...document.querySelectorAll('.tabular-nums.w-\\[92px\\]')].map(e => e.textContent)
    expect(rows).toEqual(['2026/12/10', '2026/03/01'])
    expect(text()).toContain('用餐中') // 本機版本（arrived）勝出，不被雲端舊版（confirmed 待到）蓋掉
    expect(text()).not.toContain('待到')
  })

  it('雲端查詢失敗 → 明確顯示失敗＋重試，仍列本機紀錄（不是靜默空清單）', async () => {
    ctx.bookings = [{ id: 'bIn', phone: '0912345678', date: '2026-12-10', timeSlot: '12:00', guests: 2, status: 'confirmed' }]
    q.bookingsByPhone.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'timeout' }))
    mount(<CustomerDetailModal customer={customer} onClose={() => {}} />)
    await wait(0)
    expect(text()).toContain('更早的紀錄載入失敗')
    expect(text()).toContain('連不上雲端')
    expect(text()).toContain('來訪記錄 1 筆')
    q.bookingsByPhone.mockResolvedValueOnce({ items: [{ id: 'bOld', date: '2026-03-01', guests: 4, status: 'completed' }], truncated: false })
    await act(async () => { btn(b => b.textContent === '重試').click() })
    await wait(0)
    expect(text()).toContain('來訪記錄 2 筆')
    expect(text()).not.toContain('載入失敗')
  })
})

describe('AddWalkinModal：帶檔查到窗外老顧客', () => {
  it('本機沒有、電話滿 8 碼 → 查雲端，帶出姓名＋黑名單＋過敏；建立時由 service 收進本機（見 services/remoteHistory.test）', async () => {
    q.customerByPhone.mockResolvedValue({ id: '0912345678', phone: '0912345678', name: '王大明', visits: 5, allergies: '花生', blacklisted: true, blacklistReason: '多次 no-show' })
    mount(<AddWalkinModal open date="2099-12-31" onClose={() => {}} />)
    act(() => { setInput(document.querySelector('input[type="tel"]'), '0912345') })
    await wait(450)
    expect(q.customerByPhone).not.toHaveBeenCalled() // 7 碼：還在打字，不查
    act(() => { setInput(document.querySelector('input[type="tel"]'), '0912345678') })
    expect(text()).toContain('查雲端顧客檔中')
    await wait(450)
    expect(q.customerByPhone).toHaveBeenCalledTimes(1)
    expect(document.querySelector('input[placeholder="王小姐"]').value).toBe('王大明')
    expect(text()).toContain('黑名單：多次 no-show')
    expect(text()).toContain('過敏：花生')
    expect(text()).toContain('已從雲端帶出老顧客檔')
    expect(remote.getFetchedCustomer('0912345678')).toMatchObject({ blacklisted: true })
  })

  it('雲端查詢失敗 → 顯示失敗訊息', async () => {
    q.customerByPhone.mockRejectedValue(Object.assign(new Error('permission-denied'), { status: 403, code: 'permission-denied' }))
    mount(<AddWalkinModal open date="2099-12-31" onClose={() => {}} />)
    act(() => { setInput(document.querySelector('input[type="tel"]'), '0912345678') })
    await wait(450)
    expect(text()).toContain('雲端顧客檔查詢失敗')
  })
})

describe('CustomersView：本機工作集＋雲端分頁', () => {
  it('統計用雲端 customerStats；「查全部顧客」→ 第一頁，「載入更多」帶 nextCursor', async () => {
    ctx.customers = [{ phone: '0911000001', name: '本機客', visits: 2, totalGuests: 4, lastVisit: '2026-12-10' }]
    q.customersPage
      .mockResolvedValueOnce({ items: [{ phone: '0911000001', name: '雲端舊版', visits: 1 }, { phone: '0922000002', name: '雲端甲', visits: 1, lastVisit: '2026-01-01' }], nextCursor: { updatedAt: 'u', id: '0922000002' }, truncated: false })
      .mockResolvedValueOnce({ items: [{ phone: '0933000003', name: '雲端乙', visits: 1, lastVisit: '2025-01-01' }], nextCursor: null, truncated: false })
    mount(<CustomersView />)
    await wait(0)
    expect(text()).toContain('1234')
    expect(text()).toContain('統計範圍：雲端全部顧客')
    expect(text()).toContain('列表只含本機近期顧客')

    await act(async () => { btn(b => b.textContent === '查全部顧客').click() })
    await wait(0)
    expect(q.customersPage).toHaveBeenLastCalledWith({ limit: 100, cursor: null, filter: null })
    expect(text()).toContain('本機客')
    expect(text()).not.toContain('雲端舊版') // 同一位顧客本機優先
    expect(text()).toContain('雲端甲')
    expect(text()).toContain('還有更多')

    await act(async () => { btn(b => b.textContent === '載入更多').click() })
    await wait(0)
    expect(q.customersPage).toHaveBeenLastCalledWith({ limit: 100, cursor: { updatedAt: 'u', id: '0922000002' }, filter: null })
    expect(text()).toContain('雲端乙')
    expect(text()).toContain('已全部載入')
  })

  it('雲端分頁失敗 → 明確顯示失敗＋重試', async () => {
    q.customersPage.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'timeout' }))
    mount(<CustomersView />)
    await act(async () => { btn(b => b.textContent === '查全部顧客').click() })
    await wait(0)
    expect(text()).toContain('雲端顧客載入失敗')
    expect(btn(b => b.textContent === '重試')).toBeTruthy()
  })

  it('黑名單分頁的「查全部顧客」用 blacklisted 篩選', async () => {
    q.customersPage.mockResolvedValueOnce({ items: [], nextCursor: null })
    mount(<CustomersView />)
    await act(async () => { btn(b => b.textContent.trim() === '黑名單').click() })
    await act(async () => { btn(b => b.textContent === '查全部顧客').click() })
    await wait(0)
    expect(q.customersPage).toHaveBeenLastCalledWith({ limit: 100, cursor: null, filter: { blacklisted: true } })
  })
})
