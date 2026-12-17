// PR3 舊資料隨查：queryData 包裝、匯出／月曆的雲端區段判斷、顧客分頁、帶檔查到窗外老顧客後建立訂位不會另建空白顧客檔。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const originalFetch = global.fetch
const NOW = new Date('2026-12-17T12:00:00+08:00') // 窗：訂位 ≥12-03、團單／顧客 ≥09-18
const SYNC_COLLECTIONS = ['bookings', 'tables', 'waitlist', 'customers', 'agencies', 'guides', 'groupReservations']

let cloud, remote, bookingService, customerService
async function loadModules() {
  vi.resetModules()
  cloud = await import('../../src/services/cloudDataService')
  remote = await import('../../src/services/remoteHistory')
  bookingService = await import('../../src/services/bookingService')
  customerService = await import('../../src/services/customerService')
}

// 假後端：記錄每個請求；adminQueryData 依 kind 交給 handlers
function fakeBackend(handlers = {}) {
  const log = { queries: [], pushes: [], headers: [] }
  global.fetch = vi.fn(async (url, options = {}) => {
    const name = String(url).split('?')[0].split('/').pop()
    log.headers.push(options.headers || {})
    if (name === 'adminQueryData') {
      const body = JSON.parse(options.body)
      log.queries.push(body)
      const h = handlers[body.kind]
      if (!h) return { ok: false, status: 400, json: async () => ({ ok: false, error: 'unknown-kind' }) }
      const r = await h(body)
      if (r && r.__status) return { ok: false, status: r.__status, json: async () => ({ ok: false, error: r.error }) }
      return { ok: true, status: 200, json: async () => ({ ok: true, kind: body.kind, ...r }) }
    }
    if (name === 'adminPullData') {
      const out = { ok: true, serverCollections: SYNC_COLLECTIONS }
      for (const c of SYNC_COLLECTIONS) out[c] = []
      return { ok: true, status: 200, json: async () => out }
    }
    if (name === 'adminPushData') {
      log.pushes.push(JSON.parse(options.body))
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  })
  return log
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  await loadModules()
})
afterEach(() => {
  vi.useRealTimers()
  global.fetch = originalFetch
})

describe('queryData 包裝', () => {
  it('POST adminQueryData，帶 kind＋參數＋員工 token', async () => {
    const log = fakeBackend({ customerStats: () => ({ stats: { total: 3, vip: 1, blacklisted: 0, repeatGuests: 2 } }) })
    cloud.setAuthTokenProvider(async () => 'tok-1')
    const res = await cloud.queryData('customerStats', { kind: 'ignored-should-be-overridden' })
    expect(res.stats.total).toBe(3)
    expect(log.queries).toEqual([{ kind: 'customerStats' }])
    expect(log.headers[0].Authorization).toBe('Bearer tok-1')
  })

  it('沒有員工 token 來源 → 不送匿名請求，直接丟出', async () => {
    const log = fakeBackend({})
    cloud.setAuthTokenProvider(null)
    await expect(cloud.queryData('customerStats')).rejects.toMatchObject({ code: 'auth-token-unavailable' })
    expect(global.fetch).not.toHaveBeenCalled()
    expect(log.queries).toEqual([])
  })

  it('失敗丟出含 status 的錯誤（不吞成空清單），訊息轉成繁中', async () => {
    fakeBackend({ bookingsByPhone: () => ({ __status: 403, error: 'permission-denied' }) })
    cloud.setAuthTokenProvider(async () => 'tok')
    const err = await remote.fetchBookingsByPhone('0912345678').catch(e => e)
    expect(err.status).toBe(403)
    expect(remote.queryErrorMessage(err)).toContain('沒有查詢雲端紀錄的權限')
    expect(remote.queryErrorMessage({ code: 'timeout' })).toContain('連不上雲端')
  })

  it('電話不足 8 碼不查雲端', async () => {
    const log = fakeBackend({ customerByPhone: () => ({ item: null }) })
    cloud.setAuthTokenProvider(async () => 'tok')
    expect(await remote.fetchCustomerByPhone('0912')).toBeNull()
    expect(log.queries).toEqual([])
  })
})

describe('範圍切段與匯出路由', () => {
  it('splitRange：每段 ≤400 天、首尾相接', () => {
    expect(remote.splitRange('2026-01-01', '2026-01-10')).toEqual([{ from: '2026-01-01', to: '2026-01-10' }])
    const parts = remote.splitRange('2025-01-01', '2026-12-31')
    expect(parts).toHaveLength(2)
    expect(parts[0]).toEqual({ from: '2025-01-01', to: '2026-02-04' })
    expect(parts[1]).toEqual({ from: '2026-02-05', to: '2026-12-31' })
    expect(remote.splitRange('2026-02-01', '2026-01-01')).toEqual([])
  })

  it('exportRemotePlan：窗內區間不查雲端；早於窗口起點只查窗外那段；不限＝最多回溯 400 天', () => {
    const plan = args => remote.exportRemotePlan({ now: NOW, ...args })
    // 散客窗口起點 12-03
    expect(plan({ type: 'bookings', dateFrom: '2026-12-03', dateTo: '2026-12-31' })).toBeNull()
    expect(plan({ type: 'bookings', dateFrom: '2026-12-01', dateTo: '2026-12-31' }))
      .toEqual({ kind: 'bookingsByRange', from: '2026-12-01', to: '2026-12-02', capped: false })
    expect(plan({ type: 'bookings', dateFrom: '2026-10-01', dateTo: '2026-10-31' }))
      .toEqual({ kind: 'bookingsByRange', from: '2026-10-01', to: '2026-10-31', capped: false })
    expect(plan({ type: 'bookings', dateFrom: '', dateTo: '' }))
      .toEqual({ kind: 'bookingsByRange', from: '2025-11-13', to: '2026-12-02', capped: true })
    // 團單窗口起點 09-18
    expect(plan({ type: 'groups', dateFrom: '2026-12-01', dateTo: '2026-12-31' })).toBeNull()
    expect(plan({ type: 'groups', dateFrom: '2026-09-01', dateTo: '' }))
      .toEqual({ kind: 'groupsByRange', from: '2026-09-01', to: '2026-09-17', capped: false })
  })

  it('fetchBookingsRange 長區間自動切段、合併結果、任一段 truncated 就標示', async () => {
    const log = fakeBackend({
      bookingsByRange: ({ from }) => ({ items: [{ id: `b-${from}`, date: from }], truncated: from === '2026-02-05' }),
    })
    cloud.setAuthTokenProvider(async () => 'tok')
    const r = await remote.fetchBookingsRange('2025-01-01', '2026-12-31')
    expect(log.queries.map(q => [q.from, q.to])).toEqual([['2025-01-01', '2026-02-04'], ['2026-02-05', '2026-12-31']])
    expect(r.items.map(b => b.id)).toEqual(['b-2025-01-01', 'b-2026-02-05'])
    expect(r.truncated).toBe(true)
  })

  it('monthRemotePlan：窗外月份才查（散客、團單各自的窗口）', () => {
    // 當月只查窗口之前那段（12-01～12-02），不整月重查（未來訂位本機本來就有）
    expect(remote.monthRemotePlan('2026-12', NOW)).toEqual({ bookings: { from: '2026-12-01', to: '2026-12-02' }, groups: null })
    expect(remote.monthRemotePlan('2027-01', NOW)).toEqual({ bookings: null, groups: null })
    expect(remote.monthRemotePlan('2026-09', NOW)).toEqual({
      bookings: { from: '2026-09-01', to: '2026-09-30' }, groups: { from: '2026-09-01', to: '2026-09-17' },
    })
    expect(remote.monthRemotePlan('2026-02', NOW).bookings.to).toBe('2026-02-28')
  })

  it('mergeById：本機優先、雲端補本機沒有的', () => {
    const out = remote.mergeById([{ id: 'a', v: 'local' }], [{ id: 'a', v: 'cloud' }, { id: 'b', v: 'cloud' }])
    expect(out.find(x => x.id === 'a').v).toBe('local')
    expect(out.map(x => x.id).sort()).toEqual(['a', 'b'])
  })
})

describe('customersPage 分頁', () => {
  it('第二頁帶上一頁的 nextCursor；篩選原樣送出；電話正規化', async () => {
    const pages = {
      first: { items: [{ id: '0912345678', phone: '0912-345-678', name: '甲', updatedAt: '2026-12-01' }], nextCursor: { updatedAt: '2026-12-01', id: '0912345678' } },
      second: { items: [{ id: '0922000000', name: '乙(舊資料無 phone 欄)', updatedAt: '2026-01-01' }], nextCursor: null },
    }
    const log = fakeBackend({ customersPage: ({ cursor }) => (cursor ? pages.second : pages.first) })
    cloud.setAuthTokenProvider(async () => 'tok')
    const p1 = await remote.fetchCustomersPage({ limit: 1, filter: { blacklisted: true } })
    expect(p1.items[0].phone).toBe('0912345678')
    const p2 = await remote.fetchCustomersPage({ limit: 1, cursor: p1.nextCursor, filter: { blacklisted: true } })
    expect(p2.items[0].phone).toBe('0922000000')
    expect(p2.nextCursor).toBeNull()
    expect(log.queries).toEqual([
      { kind: 'customersPage', limit: 1, filter: { blacklisted: true } },
      { kind: 'customersPage', limit: 1, cursor: { updatedAt: '2026-12-01', id: '0912345678' }, filter: { blacklisted: true } },
    ])
  })
})

describe('帶檔查到窗外老顧客 → 建立訂位不另建空白顧客檔', () => {
  const OLD = {
    id: '0912345678', phone: '0912345678', name: '王大明', visits: 5, totalGuests: 20, totalSpend: 3000,
    notes: '不吃辣', allergies: '花生', blacklisted: true, blacklistReason: '多次 no-show', vipTier: 'gold',
    lastVisit: '2026-03-01T10:00:00.000Z', updatedAt: '2026-03-01T10:00:00.000Z', createdAt: '2025-06-01T00:00:00.000Z',
  }
  const bookingData = { name: '王先生', phone: '0912345678', guests: 4, date: '2026-12-20', timeSlot: '18:00', source: 'phone', status: 'confirmed', createdBy: 'staff' }

  it('查到後建立訂位：顧客檔沿用雲端（黑名單／備註／過敏／VIP 都在、來訪 +1），推送是 upsert 不是刪除', async () => {
    const log = fakeBackend({ customerByPhone: () => ({ item: OLD }) })
    cloud.setAuthTokenProvider(async () => 'tok')
    cloud.applyCloudSnapshot(await cloud.pullCloudData()) // 打開推送閘門（雲端窗內沒有這位顧客）
    expect(customerService.getByPhone('0912345678')).toBeNull()

    const found = await remote.fetchCustomerByPhone('0912-345-678')
    expect(found).toMatchObject({ phone: '0912345678', blacklisted: true })
    expect(customerService.getByPhone('0912345678')).toBeNull() // 只查不收：本機還沒有（避免 5 秒後被修剪）

    bookingService.create(bookingData)
    const c = customerService.getByPhone('0912345678')
    expect(c).toMatchObject({
      name: '王先生', blacklisted: true, blacklistReason: '多次 no-show', notes: '不吃辣', allergies: '花生',
      vipTier: 'gold', visits: 6, totalGuests: 24, totalSpend: 3000, createdAt: OLD.createdAt,
    })

    await cloud.pushChangedData()
    expect(log.pushes).toHaveLength(1)
    const pushed = log.pushes[0].dataset
    expect(pushed.customers).toHaveLength(1)
    expect(pushed.customers[0]).toMatchObject({ phone: '0912345678', blacklisted: true, notes: '不吃辣', allergies: '花生', visits: 6 })
    expect(pushed.deletedIds?.customers).toBeUndefined()
  })

  it('對照：沒查雲端就建立 → 本機只有空白顧客檔（這正是要避免的情況）', async () => {
    fakeBackend({})
    cloud.setAuthTokenProvider(async () => 'tok')
    bookingService.create(bookingData)
    expect(customerService.getByPhone('0912345678')).toMatchObject({ visits: 1, blacklisted: false, notes: '' })
  })

  it('本機已有這位顧客 → 不用雲端版覆蓋本機', async () => {
    fakeBackend({ customerByPhone: () => ({ item: OLD }) })
    cloud.setAuthTokenProvider(async () => 'tok')
    customerService.upsert({ phone: '0912345678', name: '本機版', partySize: 2 })
    await remote.fetchCustomerByPhone('0912345678')
    expect(remote.adoptFetchedCustomer('0912345678')).toBeNull()
    bookingService.create(bookingData)
    expect(customerService.getByPhone('0912345678')).toMatchObject({ visits: 2, blacklisted: false })
  })
})

describe('編輯雲端查回的顧客：editOutOfWindow → upsert（不刪除）', () => {
  it('收進本機改黑名單，推送帶完整顧客檔', async () => {
    const log = fakeBackend({ customersPage: () => ({ items: [{ id: '0933000001', phone: '0933000001', name: '久未來', notes: '靠窗', visits: 3 }], nextCursor: null }) })
    cloud.setAuthTokenProvider(async () => 'tok')
    cloud.applyCloudSnapshot(await cloud.pullCloudData())
    const { items } = await remote.fetchCustomersPage({})
    cloud.editOutOfWindow('customers', items[0], () => { customerService.setBlacklist('0933000001', true, '惡意訂位') })
    await cloud.pushChangedData()
    expect(log.pushes[0].dataset.customers).toEqual([expect.objectContaining({ phone: '0933000001', notes: '靠窗', visits: 3, blacklisted: true, blacklistReason: '惡意訂位' })])
    expect(log.pushes[0].dataset.deletedIds?.customers).toBeUndefined()
  })
})
