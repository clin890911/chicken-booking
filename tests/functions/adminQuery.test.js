import { describe, it, expect } from 'vitest'
import { validateQuery, QUERY_PERMISSIONS, QUERY_LIMITS, createAdminQueryHandler, canRunQuery } from '../../functions/lib/adminQuery.js'
import { roleCan, PERMISSIONS } from '../../functions/lib/staffAccess.js'
import { projectForRead } from '../../functions/lib/dataProjection.js'
import { createQueryDb, fakeRes } from './helpers/fakeQueryDb.js'

const seed = () => ({
  bookings: {
    B1: { id: 'B1', date: '2026-01-05', timeSlot: '12:00', phone: '0911-222-333', phoneDigits: '0911222333', manageToken: 'SECRET', lineUserId: 'U1' },
    B2: { id: 'B2', date: '2026-03-01', timeSlot: '18:00', phone: '0911222333', manageToken: 'SECRET' }, // 舊單沒有 phoneDigits
    B3: { id: 'B3', date: '2026-03-02', timeSlot: '12:00', phone: '0988000111', phoneDigits: '0988000111' },
  },
  groupReservations: {
    G1: { id: 'G1', date: '2026-02-01', guidePhone: '0933' },
    G2: { id: 'G2', date: '2027-02-01' },
  },
  customers: {
    '0911222333': { phone: '0911222333', updatedAt: '2026-03-01T00:00:00Z', visits: 3, blacklisted: true },
    '0911000001': { phone: '0911000001', updatedAt: '2026-05-01T00:00:00Z', visits: 1, vipTier: 'gold' },
    '0911000002': { phone: '0911000002', updatedAt: '2026-04-01T00:00:00Z', visits: 2, vipTier: 'none' },
    '0911000003': { phone: '0911000003', updatedAt: '2026-04-01T00:00:00Z', visits: 1 },
    legacy: { phone: '0977-000-111', phoneDigits: '0977000111', updatedAt: '2026-02-01T00:00:00Z' },
  },
})

const handlerFor = (fake, role) => createAdminQueryHandler({
  db: fake.db, roleCan, projectForRead,
  requireStaff: async req => { if (!req.auth) throw Object.assign(Error('missing-auth-token'), { status: 401 }); return { role } },
})
const call = async (body, { role = 'manager', fake = createQueryDb(seed()), auth = true, method = 'POST' } = {}) => {
  const res = fakeRes()
  await handlerFor(fake, role)({ method, body, auth }, res)
  return res
}

describe('validateQuery', () => {
  it('各 kind 參數驗證', () => {
    expect(validateQuery({ kind: 'nope' })).toMatchObject({ ok: false, error: 'unknown-kind' })
    expect(validateQuery({ kind: 'toString' })).toMatchObject({ ok: false, error: 'unknown-kind' })
    expect(validateQuery(null)).toMatchObject({ ok: false })
    expect(validateQuery({ kind: 'bookingsByPhone', phone: '0911-222-333' })).toMatchObject({ ok: true, params: { phone: '0911222333' } })
    expect(validateQuery({ kind: 'bookingsByPhone', phone: '1234' })).toMatchObject({ ok: false, error: 'invalid-phone' })
    expect(validateQuery({ kind: 'customerByPhone', phone: { $gt: '' } })).toMatchObject({ ok: false })
    expect(validateQuery({ kind: 'bookingById', id: 'a/b' })).toMatchObject({ ok: false, error: 'invalid-id' })
    expect(validateQuery({ kind: 'bookingById', id: 'B1' })).toMatchObject({ ok: true, params: { id: 'B1' } })
    expect(validateQuery({ kind: 'bookingsByRange', from: '2026-01-01', to: '2027-02-04' })).toMatchObject({ ok: true })
    expect(validateQuery({ kind: 'bookingsByRange', from: '2026-01-01', to: '2027-02-05' })).toMatchObject({ ok: false, error: 'range-too-long' })
    expect(validateQuery({ kind: 'groupsByRange', from: '2026-02-01', to: '2026-01-01' })).toMatchObject({ ok: false, error: 'invalid-range' })
    expect(validateQuery({ kind: 'groupsByRange', from: '2026-02-30', to: '2026-03-01' })).toMatchObject({ ok: false, error: 'invalid-date' })
    expect(validateQuery({ kind: 'customersPage', limit: 9999 })).toMatchObject({ ok: true, params: { limit: QUERY_LIMITS.customersPageMax } })
    expect(validateQuery({ kind: 'customersPage', limit: 0 })).toMatchObject({ ok: false })
    expect(validateQuery({ kind: 'customersPage', filter: { name: 'x' } })).toMatchObject({ ok: false, error: 'invalid-filter' })
    expect(validateQuery({ kind: 'customersPage', filter: { blacklisted: true }, cursor: { updatedAt: 'x', id: 'y' } })).toMatchObject({ ok: false, error: 'invalid-cursor' })
    expect(validateQuery({ kind: 'customersPage', cursor: { offset: 3 } })).toMatchObject({ ok: false, error: 'invalid-cursor' })
    expect(validateQuery({ kind: 'customerStats' })).toMatchObject({ ok: true })
  })
  it('權限只用既有字串', () => {
    const all = new Set(Object.values(PERMISSIONS).flatMap(s => [...s]))
    for (const perms of Object.values(QUERY_PERMISSIONS)) for (const p of perms) expect(all.has(p)).toBe(true)
    expect(canRunQuery('kitchen', QUERY_PERMISSIONS.bookingById, roleCan)).toBe(true)
    expect(canRunQuery('kitchen', QUERY_PERMISSIONS.bookingsByPhone, roleCan)).toBe(false)
  })
})

describe('adminQueryData handler', () => {
  it('401／405／400／403', async () => {
    expect((await call({ kind: 'customerStats' }, { auth: false })).code).toBe(401)
    expect((await call({ kind: 'customerStats' }, { method: 'GET' })).code).toBe(405)
    expect((await call({ kind: 'bookingsByRange', from: 'x', to: 'y' })).code).toBe(400)
    for (const kind of ['customerStats', 'customersPage']) expect((await call({ kind }, { role: 'kitchen' })).code).toBe(403)
    expect((await call({ kind: 'customerByPhone', phone: '0911222333' }, { role: 'kitchen' })).code).toBe(403)
    expect((await call({ kind: 'bookingsByPhone', phone: '0911222333' }, { role: 'kitchen' })).code).toBe(403)
  })

  it('bookingsByPhone：phoneDigits＋純數字 phone 兩路補查、新到舊、剝 manageToken', async () => {
    const r = await call({ kind: 'bookingsByPhone', phone: '0911-222-333' }, { role: 'floor' })
    expect(r.body.items.map(b => b.id)).toEqual(['B2', 'B1'])
    expect(r.body.items.every(b => !('manageToken' in b))).toBe(true)
    expect(r.body.truncated).toBe(false)
  })

  it('bookingById：投影後回傳；廚房剝 PII；查無 null', async () => {
    const r = await call({ kind: 'bookingById', id: 'B1' }, { role: 'kitchen' })
    expect(r.body.item).toMatchObject({ id: 'B1', date: '2026-01-05' })
    expect(r.body.item.phone).toBeUndefined()
    expect(r.body.item.lineUserId).toBeUndefined()
    expect(r.body.item.manageToken).toBeUndefined()
    expect((await call({ kind: 'bookingById', id: 'NOPE' })).body.item).toBeNull()
  })

  it('bookingsByRange／groupsByRange：同欄位範圍、廚房團單剝領隊電話', async () => {
    const r = await call({ kind: 'bookingsByRange', from: '2026-02-01', to: '2026-03-01' })
    expect(r.body.items.map(b => b.id)).toEqual(['B2'])
    const g = await call({ kind: 'groupsByRange', from: '2026-01-01', to: '2026-12-31' }, { role: 'kitchen' })
    expect(g.body.items.map(x => x.id)).toEqual(['G1'])
    expect(g.body.items[0].guidePhone).toBeUndefined()
  })

  it('bookingsByRange 上限：超過 rangeDocs 筆時 truncated', async () => {
    const bookings = {}
    for (let i = 0; i < QUERY_LIMITS.rangeDocs + 3; i++) bookings['X' + String(i).padStart(5, '0')] = { date: '2026-05-01' }
    const fake = createQueryDb({ bookings })
    const r = await call({ kind: 'bookingsByRange', from: '2026-05-01', to: '2026-05-01' }, { fake })
    expect(r.body.items).toHaveLength(QUERY_LIMITS.rangeDocs)
    expect(r.body.truncated).toBe(true)
  })

  it('customerByPhone：doc id 直取，查無再以 phoneDigits 補查', async () => {
    expect((await call({ kind: 'customerByPhone', phone: '0911222333' }, { role: 'host' })).body.item).toMatchObject({ id: '0911222333', blacklisted: true })
    expect((await call({ kind: 'customerByPhone', phone: '0977000111' })).body.item).toMatchObject({ id: 'legacy' })
    expect((await call({ kind: 'customerByPhone', phone: '0900000000' })).body.item).toBeNull()
  })

  it('customersPage：updatedAt 新到舊分頁、游標接續不重複不遺漏', async () => {
    const fake = createQueryDb(seed())
    const seen = []
    let cursor = null
    for (let i = 0; i < 5; i++) {
      const r = await call({ kind: 'customersPage', limit: 2, ...(cursor ? { cursor } : {}) }, { fake })
      seen.push(...r.body.items.map(c => c.id))
      cursor = r.body.nextCursor
      if (!cursor) break
    }
    expect(seen).toEqual(['0911000001', '0911000003', '0911000002', '0911222333', 'legacy'])
  })

  it('customersPage 相等篩選（記憶體排序＋offset 游標）', async () => {
    const r = await call({ kind: 'customersPage', filter: { blacklisted: true } })
    expect(r.body.items.map(c => c.id)).toEqual(['0911222333'])
    expect(r.body.nextCursor).toBeNull()
    const v = await call({ kind: 'customersPage', filter: { vipTier: 'gold' } })
    expect(v.body.items.map(c => c.id)).toEqual(['0911000001'])
  })

  it('customerStats：count() 聚合', async () => {
    const fake = createQueryDb(seed())
    const r = await call({ kind: 'customerStats' }, { fake })
    expect(r.body.stats).toEqual({ total: 5, vip: 1, blacklisted: 1, repeatGuests: 2 })
    expect(fake.calls.every(c => c.type === 'count')).toBe(true)
  })
})
