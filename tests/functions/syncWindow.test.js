import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import {
  parseDateParam, parseWindowParams, hasAnyWindow, taipeiMidnightIso, taipeiDateStr, addDays,
  tablePins, referencedPhones, isPinnedCustomer, buildPullPlan, loadSyncCollections,
} from '../../functions/lib/syncWindow.js'
import { projectForRead } from '../../functions/lib/dataProjection.js'
import { createQueryDb, fakeRes } from './helpers/fakeQueryDb.js'

const NAMES = ['bookings', 'tables', 'waitlist', 'customers', 'agencies', 'guides', 'groupReservations']
const IDKEYS = { bookings: 'id', tables: 'number', waitlist: 'id', customers: 'phone', agencies: 'id', guides: 'id', groupReservations: 'id' }

const seed = () => ({
  bookings: {
    B_OLD: { id: 'B_OLD', date: '2026-10-01', timeSlot: '12:00', phone: '0911-000-001', manageToken: 'SECRET' },
    B_SEATED_OLD: { id: 'B_SEATED_OLD', date: '2026-11-30', timeSlot: '18:00', phone: '0911000002' },
    B_RECENT: { id: 'B_RECENT', date: '2026-12-10', timeSlot: '11:30', phone: '0911000003' },
    B_TODAY: { id: 'B_TODAY', date: '2026-12-17', timeSlot: '12:00', phone: '0911-000-004' },
    B_FUTURE: { id: 'B_FUTURE', date: '2027-01-05', timeSlot: '12:00', phone: '0911000005' },
    B_NODATE: { id: 'B_NODATE' },
  },
  tables: {
    101: { number: '101', status: 'dining', currentBookingId: 'B_SEATED_OLD', currentRef: null },
    102: { number: '102', status: 'dining', currentBookingId: null, currentRef: { type: 'group', groupId: 'G_OLD_OPEN', batchId: 'b1' } },
    103: { number: '103', status: 'dining', currentBookingId: 'B_MISSING' },
    104: { number: '104', status: 'vacant', currentBookingId: null, currentRef: null },
  },
  waitlist: {
    W_OLD: { id: 'W_OLD', takenAt: '2026-12-01T04:00:00.000Z', phone: '0911000006' },
    // 台灣 12/10 00:30 = UTC 12/09 16:30 → 屬於 12/10
    W_EDGE: { id: 'W_EDGE', takenAt: '2026-12-09T16:30:00.000Z', phone: '0911000007' },
    W_TODAY: { id: 'W_TODAY', takenAt: '2026-12-17T03:00:00.000Z', phone: '0911-000-008' },
  },
  customers: {
    '0911000001': { phone: '0911000001', updatedAt: '2026-01-01T00:00:00.000Z' },
    '0911000004': { phone: '0911000004', updatedAt: '2026-01-01T00:00:00.000Z', name: '今天的老客' },
    '0911000008': { phone: '0911000008', updatedAt: '2026-01-01T00:00:00.000Z', name: '候位老客' },
    '0922000001': { phone: '0922000001', updatedAt: '2026-12-01T00:00:00.000Z' },
    '0922000002': { phone: '0922000002', updatedAt: '2025-01-01T00:00:00.000Z', blacklisted: true },
    '0922000003': { phone: '0922000003', updatedAt: '2025-01-01T00:00:00.000Z', vipTier: 'gold' },
    '0922000004': { phone: '0922000004', updatedAt: '2025-01-01T00:00:00.000Z', vipTier: 'none' },
    '0922000005': { phone: '0922000005', updatedAt: '2025-01-01T00:00:00.000Z', vipTier: null },
    '0922000006': { phone: '0922000006', updatedAt: '2025-01-01T00:00:00.000Z' },
  },
  agencies: { A1: { id: 'A1', name: '旅行社' } },
  guides: { GD1: { id: 'GD1' } },
  groupReservations: {
    G_OLD: { id: 'G_OLD', date: '2026-08-01' },
    G_OLD_OPEN: { id: 'G_OLD_OPEN', date: '2026-09-01', guidePhone: '0933' },
    G_RECENT: { id: 'G_RECENT', date: '2026-10-01' },
  },
})
const NOW = new Date('2026-12-17T04:00:00.000Z') // 台灣 12/17 12:00

describe('參數解析：不合法＝視同沒帶', () => {
  it('parseDateParam 只收真實日曆日', () => {
    expect(parseDateParam('2026-12-03')).toBe('2026-12-03')
    for (const bad of ['2026-02-30', '2026-13-01', '26-12-03', '2026-12-3', '', null, undefined, 20261203, ['2026-12-03'], '1999-12-31', "2026-12-03' OR 1"]) {
      expect(parseDateParam(bad)).toBeNull()
    }
  })
  it('parseWindowParams：query 優先、body 備援、各鍵獨立', () => {
    expect(parseWindowParams({ bookingsSince: '2026-12-03', waitlistSince: 'garbage' }, { groupsSince: '2026-09-18' })).toEqual({
      bookingsSince: '2026-12-03', waitlistSince: null, groupsSince: '2026-09-18', customersSince: null,
    })
    expect(parseWindowParams(undefined, undefined)).toEqual({ bookingsSince: null, waitlistSince: null, groupsSince: null, customersSince: null })
    expect(hasAnyWindow(parseWindowParams({}, {}))).toBe(false)
    expect(hasAnyWindow(parseWindowParams({ bookingsSince: 'x', customersSince: '2026-02-31' }))).toBe(false)
  })
  it('沒窗口＝每個集合都是 mode:all（不過濾）', () => {
    const plan = buildPullPlan(parseWindowParams({}), NAMES)
    expect(Object.values(plan).every(p => p.mode === 'all')).toBe(true)
    expect(Object.keys(plan)).toEqual(NAMES)
  })
})

describe('時間工具（與執行環境時區無關）', () => {
  it('台灣午夜換算成 UTC ISO', () => {
    expect(taipeiMidnightIso('2026-12-10')).toBe('2026-12-09T16:00:00.000Z')
  })
  it('台灣今天／加減日', () => {
    expect(taipeiDateStr(new Date('2026-12-16T16:30:00.000Z'))).toBe('2026-12-17')
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
  })
})

describe('pins／phones／VIP', () => {
  it('tablePins 收散客 currentBookingId 與團體 currentRef.groupId，略過非法 id', () => {
    const p = tablePins([{ currentBookingId: 'B1' }, { currentRef: { groupId: 'G1' } }, { currentBookingId: 'a/b' }, null, { currentBookingId: '' }])
    expect([...p.bookingIds]).toEqual(['B1'])
    expect([...p.groupIds]).toEqual(['G1'])
  })
  it('referencedPhones 只看 sinceDate 起的訂位／候位，回純數字', () => {
    const s = referencedPhones(
      [{ date: '2026-12-15', phone: '0911-1' }, { date: '2026-12-16', phone: '0911-2' }, { phone: '0911-3' }],
      [{ takenAt: '2026-12-15T15:59:59.000Z', phone: '09114' }, { takenAt: '2026-12-15T16:00:00.000Z', phone: '0911 5' }],
      '2026-12-16',
    )
    expect([...s].sort()).toEqual(['09112', '09115'])
  })
  it('isPinnedCustomer：黑名單或 vipTier 非空非 none', () => {
    expect(isPinnedCustomer({ blacklisted: true })).toBe(true)
    expect(isPinnedCustomer({ vipTier: 'gold' })).toBe(true)
    for (const c of [{ vipTier: 'none' }, { vipTier: null }, { vipTier: '' }, {}, { blacklisted: 'yes' }]) expect(isPinnedCustomer(c)).toBe(false)
  })
})

describe('loadSyncCollections', () => {
  it('沒窗口：只呼叫 listCollection、結果與全量相同（不走任何查詢）', async () => {
    const { db, calls, listCollection } = createQueryDb(seed())
    const out = await loadSyncCollections({ db, names: NAMES, win: parseWindowParams({}), listCollection, now: NOW })
    expect(calls.every(c => c.type === 'listCollection')).toBe(true)
    for (const n of NAMES) expect(out[n]).toEqual(await listCollection(n))
  })

  it('有窗口：bookings/waitlist/groups 依日期過濾，桌位佔用的舊訂位／團單補回，tables/agencies/guides 全回', async () => {
    const { db, listCollection } = createQueryDb(seed())
    const win = parseWindowParams({ bookingsSince: '2026-12-03', waitlistSince: '2026-12-10', groupsSince: '2026-09-18', customersSince: '2026-09-18' })
    const out = await loadSyncCollections({ db, names: NAMES, win, listCollection, now: NOW })
    expect(out.bookings.map(b => b.id).sort()).toEqual(['B_FUTURE', 'B_RECENT', 'B_SEATED_OLD', 'B_TODAY'])
    expect(out.waitlist.map(w => w.id).sort()).toEqual(['W_EDGE', 'W_TODAY'])
    expect(out.groupReservations.map(g => g.id)).toEqual(['G_OLD_OPEN', 'G_RECENT'])
    expect(out.tables).toHaveLength(4)
    expect(out.agencies).toHaveLength(1)
    expect(out.guides).toHaveLength(1)
    // 顧客＝近期更新 ∪ 黑名單 ∪ VIP（非 none/null）∪ 昨天起訂位／候位引用的電話
    expect(out.customers.map(c => c.id)).toEqual(['0911000004', '0911000008', '0922000001', '0922000002', '0922000003'])
  })

  it('只帶部分參數：沒帶的集合全回', async () => {
    const { db, listCollection } = createQueryDb(seed())
    const out = await loadSyncCollections({ db, names: NAMES, win: parseWindowParams({ bookingsSince: '2026-12-03' }), listCollection, now: NOW })
    expect(out.waitlist).toHaveLength(3)
    expect(out.groupReservations).toHaveLength(3)
    expect(out.customers).toHaveLength(9)
  })

  it('廚房：有窗口時顧客不讀、回 []', async () => {
    const { db, calls, listCollection } = createQueryDb(seed())
    const out = await loadSyncCollections({ db, names: NAMES, win: parseWindowParams({ customersSince: '2026-09-18' }), listCollection, now: NOW, skipCustomers: true })
    expect(out.customers).toEqual([])
    expect(calls.some(c => c.name === 'customers')).toBe(false)
  })
})

// ---- adminPullData handler：從原始碼抽出執行；並與改版前版本（scratch 中的基準檔，若存在）逐字比對 ----
const extractPull = src => {
  const start = src.indexOf('export const adminPullData')
  return src.slice(start, src.indexOf('\n})', start) + 3).replace('export const', 'const')
}
const buildPull = (src, fake, role = 'manager') => new Function(
  'onRequest', 'requireStaff', 'db', 'listCollection', 'SYNC_COLLECTION_IDKEYS', 'sortBookings', 'normalizeStoreSettings', 'projectForRead',
  'parseWindowParams', 'hasAnyWindow', 'loadSyncCollections', 'PUBLIC_CORS',
  extractPull(src) + '\nreturn adminPullData',
)((_, fn) => fn, async () => ({ role }), fake.db, fake.listCollection, IDKEYS,
  (a, b) => `${a.date || ''} ${a.timeSlot || ''}`.localeCompare(`${b.date || ''} ${b.timeSlot || ''}`),
  s => ({ normalized: true, ...s }), projectForRead, parseWindowParams, hasAnyWindow, loadSyncCollections, true)
const callPull = async (handler, query = {}) => {
  const res = fakeRes()
  await handler({ method: 'GET', query, body: undefined }, res)
  return res
}
// 改版前的 adminPullData 原始碼（固定在測試裡，作為「沒帶參數＝舊行為」的基準）。
const LEGACY_PULL = `export const adminPullData = onRequest({ cors: PUBLIC_CORS, invoker: 'public' }, async (req, res) => {
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'method-not-allowed' })
  let staff
  try {
    staff = await requireStaff(req)
  } catch (err) {
    return res.status(err.status || 401).json({ ok: false, error: err.message || 'unauthorized' })
  }
  try {
    const names = Object.keys(SYNC_COLLECTION_IDKEYS)
    const [lists, settingsSnap] = await Promise.all([
      Promise.all(names.map(n => listCollection(n))),
      db.collection('settings').doc('main').get(),
    ])
    const out = { ok: true, serverCollections: names }
    names.forEach((n, i) => { out[n] = lists[i] })
    if (out.bookings) out.bookings.sort(sortBookings)
    if (out.tables) out.tables.sort((a, b) => String(a.number || '').localeCompare(String(b.number || '')))
    if (out.waitlist) out.waitlist.sort((a, b) => String(a.takenAt || '').localeCompare(String(b.takenAt || '')))
    out.settings = normalizeStoreSettings(settingsSnap.exists ? settingsSnap.data() : {})
    for (const name of ['bookings', 'waitlist', 'groupReservations']) {
      if (Array.isArray(out[name])) out[name] = out[name].map(d => projectForRead(name, d, staff.role))
    }
    if (staff.role === 'kitchen') out.customers = []
    return res.json(out)
  } catch (err) {
    console.error('adminPullData failed:', err)
    return res.status(500).json({ ok: false, error: err.message || 'admin-pull-failed' })
  }
})`

describe('adminPullData handler', () => {
  const current = readFileSync('functions/index.js', 'utf8')

  it.each(['manager', 'kitchen', 'floor'])('沒帶參數（%s）：輸出與改版前逐字相同、沒有 window 欄位', async role => {
    const db = () => createQueryDb({ ...seed(), settings: { main: { openTime: '10:00' } } })
    const now = await callPull(buildPull(current, db(), role))
    const old = await callPull(buildPull(LEGACY_PULL, db(), role))
    expect(now.code).toBe(200)
    expect(now.body.window).toBeUndefined()
    expect(now.body.bookings.some(b => 'manageToken' in b)).toBe(false)
    expect(JSON.stringify(now.body)).toBe(JSON.stringify(old.body))
  })

  it('不合法參數＝當沒帶（全回、無 window）', async () => {
    const res = await callPull(buildPull(current, createQueryDb(seed())), { bookingsSince: '2026-99-99', waitlistSince: '' })
    expect(res.body.window).toBeUndefined()
    expect(res.body.bookings).toHaveLength(6)
  })

  it('有窗口：回報 window、仍套讀取投影與排序；廚房顧客 []', async () => {
    const src = current
    const res = await callPull(buildPull(src, createQueryDb(seed())), { bookingsSince: '2026-12-03', groupsSince: 'bad' })
    expect(res.body.window).toEqual({ bookingsSince: '2026-12-03', waitlistSince: null, groupsSince: null, customersSince: null })
    expect(res.body.bookings.map(b => b.id)).toEqual(['B_SEATED_OLD', 'B_RECENT', 'B_TODAY', 'B_FUTURE'])
    expect(res.body.groupReservations).toHaveLength(3)
    const kitchen = await callPull(buildPull(src, createQueryDb(seed()), 'kitchen'), { customersSince: '2026-09-18', groupsSince: '2026-09-18' })
    expect(kitchen.body.customers).toEqual([])
    expect(kitchen.body.groupReservations.find(g => g.id === 'G_OLD_OPEN').guidePhone).toBeUndefined()
  })

  it('legacy 基準的關鍵行仍在現行原始碼（防基準字串與實作脫節）', () => {
    // 基準字串去掉註解後，必須是現行 handler 的「沒窗口分支」子集合：關鍵行都還在。
    for (const line of ["Promise.all(names.map(n => listCollection(n)))", "if (staff.role === 'kitchen') out.customers = []", "out.settings = normalizeStoreSettings("]) {
      expect(current).toContain(line)
    }
    expect(existsSync('functions/index.js')).toBe(true)
  })
})
