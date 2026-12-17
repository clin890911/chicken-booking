import { describe, it, expect } from 'vitest'
import { mergeCustomerUpsert, isLocalNewCollision } from '../../functions/lib/customerMerge.js'
import { stripServerOwnedCustomerFields } from '../../functions/lib/dataProjection.js'
import { readFileSync } from 'node:fs'
import { createQueryDb } from './helpers/fakeQueryDb.js'

const cloud = () => ({
  phone: '0911222333', name: '王先生', lineUserId: 'Uabc', visits: 7, totalGuests: 20, totalSpend: 3200,
  lastVisit: '2026-06-01T10:00:00.000Z', notes: '不吃辣', allergies: '花生', blacklisted: true, blacklistReason: '多次爽約',
  vipTier: 'gold', archived: false, source: 'phone', createdAt: '2025-03-01T00:00:00.000Z', updatedAt: '2026-06-01T10:00:00.000Z',
})
// 本機新建（日期窗外查不到老客人 → customerService.upsert 新建的形狀）
const localNew = (over = {}) => ({
  phone: '0911222333', name: '訪客', lineUserId: null, visits: 1, lastVisit: '2026-12-17T04:00:00.000Z', totalGuests: 4,
  totalSpend: 0, notes: '', allergies: '', blacklisted: false, vipTier: 'none', archived: false, source: 'walk-in',
  createdAt: '2026-12-17T04:00:00.000Z', updatedAt: '2026-12-17T04:00:00.000Z', ...over,
})

describe('mergeCustomerUpsert：本機新建撞雲端舊檔', () => {
  it('保留雲端旗標／備註／VIP／建立時間，來訪相加、lastVisit 取較晚', () => {
    const out = mergeCustomerUpsert(localNew(), cloud())
    expect(out).toMatchObject({
      name: '王先生', lineUserId: 'Uabc', notes: '不吃辣', allergies: '花生', blacklisted: true, blacklistReason: '多次爽約',
      vipTier: 'gold', archived: false, source: 'phone', createdAt: '2025-03-01T00:00:00.000Z', totalSpend: 3200,
      visits: 8, totalGuests: 24, lastVisit: '2026-12-17T04:00:00.000Z', updatedAt: '2026-12-17T04:00:00.000Z',
    })
  })

  it('重送同一份（回應遺失重試）不重複累加；之後本機再長大只加差額', () => {
    const first = mergeCustomerUpsert(localNew(), cloud())
    const stored = { ...cloud(), ...first }
    const retry = mergeCustomerUpsert(localNew(), stored)
    expect(retry.visits).toBe(8)
    expect(retry.totalGuests).toBe(24)
    const grown = mergeCustomerUpsert(localNew({ visits: 2, totalGuests: 6 }), { ...stored, ...retry })
    expect(grown.visits).toBe(9)
    expect(grown.totalGuests).toBe(26)
    expect(grown.mergeLedger).toHaveLength(1)
  })

  it('雲端沒有名字或只有通稱時才用本機真名；雲端空欄位才用本機值', () => {
    const out = mergeCustomerUpsert(
      localNew({ name: '林小姐', notes: '靠窗', lineUserId: 'Unew' }),
      { phone: '0911222333', name: '散客', visits: 1, updatedAt: '2026-01-01T00:00:00.000Z', lastPartySize: 2 },
    )
    expect(out.name).toBe('林小姐')
    expect(out.notes).toBe('靠窗')
    expect(out.lineUserId).toBe('Unew')
    expect(out.blacklisted).toBe(false)
    expect(out.vipTier).toBe('none')
    expect(out.visits).toBe(2)
    expect('createdAt' in out).toBe(false)
  })

  it('雲端無 createdAt 或較晚：沿用雲端／不寫；同一台下次拉取前再推一次仍判成撞舊檔，黑名單不被洗掉', () => {
    const later = mergeCustomerUpsert(localNew(), { ...cloud(), createdAt: '2026-12-31T00:00:00.000Z' })
    expect(later.createdAt).toBe('2026-12-31T00:00:00.000Z')
    const { createdAt: _drop, ...noCreated } = cloud()
    const first = mergeCustomerUpsert(localNew(), noCreated)
    expect('createdAt' in first).toBe(false)
    const cloudAfter = { ...noCreated, ...first } // merge:true 寫入後的雲端
    expect(isLocalNewCollision(localNew(), cloudAfter)).toBe(true)
    const second = mergeCustomerUpsert(localNew(), cloudAfter)
    expect(second.blacklisted).toBe(true)
    expect(second.notes).toBe('不吃辣')
    expect(second.visits).toBe(8)
  })

  it('本機通稱不覆蓋雲端真名', () => {
    expect(mergeCustomerUpsert(localNew({ name: '訪客' }), { ...cloud(), name: '陳太太' }).name).toBe('陳太太')
  })

  it('雲端未列黑名單、本機標了黑名單 → 保留黑名單（只會更嚴不會被洗掉）', () => {
    const out = mergeCustomerUpsert(localNew({ blacklisted: true, blacklistReason: '鬧事' }), { ...cloud(), blacklisted: false, blacklistReason: '' })
    expect(out.blacklisted).toBe(true)
    expect(out.blacklistReason).toBe('鬧事')
  })
})

describe('一般更新不變', () => {
  it('createdAt 相同（從雲端拉下來的那份）→ 原樣回傳同一個物件', () => {
    const incoming = { ...cloud(), notes: '改了備註', blacklisted: false }
    expect(mergeCustomerUpsert(incoming, cloud())).toBe(incoming)
    expect(isLocalNewCollision(incoming, cloud())).toBe(false)
  })
  it('雲端沒有此人／送來沒有 createdAt → 原樣', () => {
    const a = localNew()
    expect(mergeCustomerUpsert(a, undefined)).toBe(a)
    const b = { phone: '0911222333', notes: 'x' }
    expect(mergeCustomerUpsert(b, cloud())).toBe(b)
  })
  it('mergeLedger 是伺服器專屬欄位：一般推送會被剝除', () => {
    const out = stripServerOwnedCustomerFields({ phone: '1', mergeLedger: [{ createdAt: 'x', visits: 99 }], phoneDigits: '9' })
    expect(out).toEqual({ phone: '1' })
  })
})

// ---- adminPushData 接線：從 functions/index.js 抽出 customerUpsertOpsWithMerge＋upsertOps 實跑 ----
const src = readFileSync('functions/index.js', 'utf8')
const pick = name => {
  let s = src.indexOf(`function ${name}(`)
  if (src.slice(s - 6, s) === 'async ') s -= 6
  return src.slice(s, src.indexOf('\n}', s) + 2)
}
const buildCustomerOps = db => new Function(
  'db', 'COLLECTIONS', 'SYNC_COLLECTION_IDKEYS', 'stripServerOwnedCustomerFields', 'mergeCustomerUpsert', 'isLocalNewCollision', 'errorWithStatus', 'digits', 'console',
  [pick('upsertOps'), pick('customerUpsertOpsWithMerge')].join('\n') + '\nreturn customerUpsertOpsWithMerge',
)(db, { customers: 'customers' }, { customers: 'phone' }, stripServerOwnedCustomerFields, mergeCustomerUpsert, isLocalNewCollision,
  (m, s) => Object.assign(Error(m), { status: s }), v => String(v || '').replace(/\D/g, ''), { error: () => {} })

describe('adminPushData 顧客寫入接線', () => {
  it('handler 的顧客分支改用 customerOps（合併後的寫入）', () => {
    const start = src.indexOf('export const adminPushData')
    const push = src.slice(start, src.indexOf('\n})', start))
    expect(push).toContain('await customerUpsertOpsWithMerge(writable.customers)')
    expect(push).toContain('ops.push(...customerOps)')
  })
  it('只讀「帶 createdAt」的那幾筆；撞舊檔合併、一般更新原樣、phoneDigits 伺服器推導', async () => {
    const fake = createQueryDb({ customers: { '0911222333': cloud(), '0911000000': { phone: '0911000000', createdAt: '2025-01-01T00:00:00.000Z', notes: 'n' } } })
    const ops = await buildCustomerOps(fake.db)([
      localNew({ phoneDigits: 'evil', mergeLedger: [{ createdAt: localNew().createdAt, visits: 100 }] }),
      { phone: '0911000000', createdAt: '2025-01-01T00:00:00.000Z', notes: '改備註' },
      { phone: '0933000000', name: '無 createdAt' },
    ])
    expect(fake.calls.filter(c => c.type === 'getAll').flatMap(c => c.ids).sort()).toEqual(['customers/0911000000', 'customers/0911222333'])
    const byPath = Object.fromEntries(ops.map(o => [o.ref.path, o.data]))
    const merged = byPath['customers/0911222333']
    expect(merged).toMatchObject({ blacklisted: true, notes: '不吃辣', vipTier: 'gold', visits: 8, phoneDigits: '0911222333' })
    expect(merged.mergeLedger).toEqual([{ createdAt: localNew().createdAt, visits: 1, totalGuests: 4 }])
    expect(byPath['customers/0911000000']).toMatchObject({ notes: '改備註', phoneDigits: '0911000000' })
    expect(byPath['customers/0911000000'].mergeLedger).toBeUndefined()
    expect(byPath['customers/0933000000']).toMatchObject({ name: '無 createdAt', phoneDigits: '0933000000' })
  })
  it('讀雲端失敗 → 丟 500（整包不寫，不在不知道現值時覆寫黑名單）', async () => {
    const fake = createQueryDb()
    fake.db.getAll = async () => { throw new Error('unavailable') }
    await expect(buildCustomerOps(fake.db)([localNew()])).rejects.toMatchObject({ status: 500, message: 'read-before-write-failed' })
  })
})
