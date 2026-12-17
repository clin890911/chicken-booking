import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as serverWindow from '../../functions/lib/syncWindow.js'
import * as win from '../../src/utils/syncWindow'

// 本機日期窗修剪（PR4）：iPad Safari localStorage 只有 ~5MB，每 5 秒拉全部歷史、資料＋基準線各存一份 → 塞爆。
// 鎖住：每次拉取都修剪（舊後端全回也縮）、窗外修剪絕不變成雲端刪除、dirty 保留、與後端窗口成對（parity）。

const SYNC_STATE_KEY = 'chicken_sync_state_v1'
const KEY = {
  bookings: 'chicken_bookings_v1',
  tables: 'chicken_tables_v3',
  waitlist: 'chicken_waitlist_v1',
  customers: 'chicken_customers_v1',
  agencies: 'chicken_agencies_v1',
  groupReservations: 'chicken_group_reservations_v1',
}
const ID_KEY = { bookings: 'id', tables: 'number', waitlist: 'id', customers: 'phone', agencies: 'id', guides: 'id', groupReservations: 'id' }
const SYNC_COLLECTIONS = Object.keys(ID_KEY)
const NOW = new Date('2026-12-17T12:00:00+08:00') // 窗：訂位 ≥12-03、候位 ≥12-10、團單／顧客 ≥09-18
const originalFetch = global.fetch
const clone = v => JSON.parse(JSON.stringify(v))

let cloud
async function loadModules() {
  vi.resetModules()
  cloud = await import('../../src/services/cloudDataService')
}

// --- 雲端假資料 ---
const fixture = () => ({
  bookings: [
    { id: 'bOld', name: '舊訂位', phone: '0911000001', date: '2026-11-01', timeSlot: '12:00', status: 'completed' },
    { id: 'bIn', name: '窗內', phone: '0911000002', date: '2026-12-10', timeSlot: '12:00', status: 'completed' },
    { id: 'bFuture', name: '未來', phone: '0911000005', date: '2027-01-05', timeSlot: '18:00', status: 'confirmed' },
    { id: 'bPinned', name: '跨日入座', phone: '0911000003', date: '2026-10-01', timeSlot: '18:00', status: 'arrived', assignedTableId: 'T1' },
  ],
  tables: [
    { number: 'T1', capacity: 4, status: 'dining', currentBookingId: 'bPinned' },
    { number: 'T2', capacity: 6, status: 'reserved', currentRef: { type: 'group', groupId: 'gPinned' } },
    { number: 'T3', capacity: 2, status: 'vacant' },
  ],
  waitlist: [
    { id: 'wOld', queueNumber: 1, name: '舊候位', phone: '0922000001', partySize: 2, status: 'seated', takenAt: '2026-12-01T03:00:00.000Z' },
    { id: 'wIn', queueNumber: 2, name: '近候位', phone: '0922000002', partySize: 2, status: 'left', takenAt: '2026-12-16T03:00:00.000Z' },
  ],
  customers: [
    { phone: '0933000001', name: '久未來', updatedAt: '2026-01-01T00:00:00.000Z' },
    { phone: '0933000002', name: '最近', updatedAt: '2026-12-01T00:00:00.000Z' },
    { phone: '0933000003', name: '黑名單', blacklisted: true, updatedAt: '2025-01-01T00:00:00.000Z' },
    { phone: '0933000004', name: 'VIP', vipTier: 'gold', updatedAt: '2025-01-01T00:00:00.000Z' },
    { phone: '0933000005', name: '一般', vipTier: 'none', updatedAt: '2025-01-01T00:00:00.000Z' },
    { phone: '0911000005', name: '未來訂位客', updatedAt: '2025-01-01T00:00:00.000Z' },
  ],
  agencies: [{ id: 'a1', name: '甲旅行社' }],
  guides: [],
  groupReservations: [
    { id: 'gOld', date: '2026-08-01', status: 'completed', agencyName: '甲' },
    { id: 'gIn', date: '2026-11-01', status: 'completed', agencyName: '乙' },
    { id: 'gPinned', date: '2026-07-01', status: 'confirmed', agencyName: '丙' },
  ],
})

// 用後端真正的 loadSyncCollections 模擬 adminPullData（fake Firestore）。mode 'old'＝舊後端忽略參數全回。
function makeServer(initial, { mode = 'new' } = {}) {
  const state = {}
  for (const c of SYNC_COLLECTIONS) {
    state[c] = new Map()
    for (const d of initial[c] || []) state[c].set(docIdOf(c, d), clone(d))
  }
  const snapOf = (id, d) => ({ id, exists: d !== undefined, data: () => clone(stripId(d)) })
  const db = {
    collection(name) {
      return {
        doc: id => ({ _name: name, _id: id }),
        where(field, op, value) {
          return {
            get: async () => ({
              docs: [...state[name].entries()].filter(([, d]) => {
                const v = d[field]
                if (v === undefined || v === null) return false
                if (op === '>=') return typeof v === typeof value && v >= value
                if (op === '==') return v === value
                if (op === '!=') return v !== value
                throw new Error(`op ${op}`)
              }).map(([id, d]) => snapOf(id, d)),
            }),
          }
        },
      }
    },
    getAll: async (...refs) => refs.map(r => snapOf(r._id, state[r._name].get(r._id))),
  }
  const listCollection = async name => [...state[name].entries()].map(([id, d]) => ({ id, ...stripId(d) }))
  const log = { pulls: [], pushes: [] }
  async function pull(url) {
    const query = Object.fromEntries(new URL(url).searchParams.entries())
    log.pulls.push(query)
    const w = serverWindow.parseWindowParams(query)
    const out = { ok: true, serverCollections: SYNC_COLLECTIONS }
    if (mode === 'new' && serverWindow.hasAnyWindow(w)) {
      Object.assign(out, await serverWindow.loadSyncCollections({ db, names: SYNC_COLLECTIONS, win: w, listCollection, now: new Date() }))
      out.window = w
    } else {
      for (const c of SYNC_COLLECTIONS) out[c] = await listCollection(c)
    }
    // 回應形狀比照後端：customers 文件 id＝電話
    return clone(out)
  }
  function push(body) {
    log.pushes.push(body)
    const ds = body.dataset
    for (const c of SYNC_COLLECTIONS) for (const d of ds[c] || []) state[c].set(docIdOf(c, d), clone(d))
    for (const [c, ids] of Object.entries(ds.deletedIds || {})) {
      if (c === 'waitlist') return { status: 409, body: { ok: false, error: 'use-queue-command' } }
      for (const id of ids) state[c].delete(String(id))
    }
    return { status: 200, body: { ok: true } }
  }
  global.fetch = vi.fn(async (url, options = {}) => {
    const name = String(url).split('?')[0].split('/').pop()
    if (name === 'adminPullData') return { ok: true, status: 200, json: async () => pull(String(url)) }
    if (name === 'adminPushData') {
      const r = push(JSON.parse(options.body))
      return { ok: r.status < 400, status: r.status, json: async () => r.body }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  })
  return { state, log, setMode: m => { mode = m } }
}
function docIdOf(c, d) {
  if (c === 'customers') return String(d.phone).replace(/\D/g, '')
  return String(d[ID_KEY[c]] ?? d.id)
}
const stripId = d => d // 文件內容原樣存（回應時後端另加 id 欄位＝文件 id，與 listCollection 相同）

const readLocal = c => {
  const raw = JSON.parse(localStorage.getItem(KEY[c]) || (c === 'customers' ? '{}' : '[]'))
  return c === 'customers' ? Object.values(raw) : raw
}
const localIds = c => readLocal(c).map(d => docIdOf(c, d)).sort()
const persisted = () => JSON.parse(localStorage.getItem(SYNC_STATE_KEY) || 'null')
const baselineIds = c => Object.keys(persisted()?.lastSynced?.[c] || {}).map(id => (c === 'customers' ? id.replace(/\D/g, '') : id)).sort()
const pull = async () => cloud.applyCloudSnapshot(await cloud.pullCloudData())
const deletesOf = server => server.log.pushes.filter(p => p.dataset.deletedIds)

// 「改版前」滿載的 iPad：本機與基準線都是全部歷史（舊前端每次全拉、全存）。
async function seedFullDevice(data = fixture()) {
  localStorage.clear()
  for (const c of Object.keys(KEY)) {
    const arr = clone(data[c] || [])
    localStorage.setItem(KEY[c], JSON.stringify(c === 'customers' ? Object.fromEntries(arr.map(x => [x.phone, x])) : arr))
  }
  await loadModules() // 沒有落地狀態＋本機有資料 → 以本機 seed 基準線
  const st = persisted()
  st.cloudPulled = true
  localStorage.setItem(SYNC_STATE_KEY, JSON.stringify(st))
  await loadModules()
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  localStorage.clear()
  global.fetch = originalFetch
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await loadModules()
})
afterEach(() => {
  vi.useRealTimers()
  global.fetch = originalFetch
})

const EXPECTED = {
  bookings: ['bFuture', 'bIn', 'bPinned'],
  waitlist: ['wIn'],
  groupReservations: ['gIn', 'gPinned'],
  customers: ['0911000005', '0933000002', '0933000003', '0933000004'],
}

describe('日期窗計算', () => {
  it('台灣日、各集合天數；query string 參數名與後端成對', () => {
    const w = win.computeWindow(NOW)
    expect(w).toEqual({ today: '2026-12-17', bookings: '2026-12-03', waitlist: '2026-12-10', groupReservations: '2026-09-18', customers: '2026-09-18' })
    // 台灣 00:30 ＝ UTC 前一天 16:30：仍算台灣的那一天
    expect(win.computeWindow(new Date('2026-12-17T00:30:00+08:00')).today).toBe('2026-12-17')
    const parsed = serverWindow.parseWindowParams(Object.fromEntries(new URLSearchParams(win.windowQueryString(w))))
    expect(parsed).toEqual({ bookingsSince: '2026-12-03', waitlistSince: '2026-12-10', groupsSince: '2026-09-18', customersSince: '2026-09-18' })
    expect(win.taipeiMidnightIso('2026-12-10')).toBe(serverWindow.taipeiMidnightIso('2026-12-10'))
  })
})

describe('舊後端（全回）：一次拉取就縮到窗內，且不發任何刪除', () => {
  it('滿載裝置第一次拉取 → 本機與基準線只剩窗內／被佔用／黑名單 VIP／近期引用；推送沒有 deletedIds', async () => {
    await seedFullDevice()
    const server = makeServer(fixture(), { mode: 'old' })
    await pull()
    expect(server.log.pulls[0]).toMatchObject({ bookingsSince: '2026-12-03', waitlistSince: '2026-12-10', groupsSince: '2026-09-18', customersSince: '2026-09-18' })
    for (const [c, ids] of Object.entries(EXPECTED)) {
      expect(localIds(c)).toEqual(ids)
      expect(baselineIds(c)).toEqual(ids)
    }
    expect(localIds('tables')).toEqual(['T1', 'T2', 'T3'])
    expect(localIds('agencies')).toEqual(['a1'])
    const r = await cloud.pushChangedData()
    expect(r.skipped).toBe(true)
    expect(server.log.pushes).toEqual([])
    // 雲端資料一筆都沒少
    expect(server.state.bookings.size).toBe(4)
    expect(server.state.waitlist.size).toBe(2)
  })

  it('全新裝置的首拉分支也修剪；首拉前新建的窗外文件（無基準線）保留並推上去', async () => {
    const server = makeServer(fixture(), { mode: 'old' })
    // 首拉前這台離線建了一筆（日期在窗外也算 dirty，不可修剪）
    localStorage.setItem(KEY.bookings, JSON.stringify([{ id: 'bLocal', name: '補登', date: '2026-11-20', timeSlot: '12:00' }]))
    localStorage.setItem(SYNC_STATE_KEY, JSON.stringify({ initialized: false, cloudPulled: false, lastSynced: {}, pendingDeletes: {} })) // 「尚未首拉」標記
    await loadModules()
    expect((await cloud.pushChangedData()).reason).toBe('awaiting-first-pull')
    await pull()
    expect(localIds('bookings')).toEqual(['bFuture', 'bIn', 'bLocal', 'bPinned'])
    expect(baselineIds('bookings')).toEqual(['bFuture', 'bIn', 'bPinned'])
    expect(localIds('customers')).toEqual(EXPECTED.customers)
    expect(localIds('waitlist')).toEqual(['wIn'])
    await cloud.pushChangedData()
    expect(server.log.pushes).toHaveLength(1)
    expect(server.log.pushes[0].dataset.bookings.map(b => b.id)).toEqual(['bLocal'])
    expect(server.log.pushes[0].dataset.deletedIds).toBeUndefined()
    // 推送確認後下一次拉取：bLocal 已乾淨且在窗外 → 修剪（雲端仍在）
    await pull()
    expect(localIds('bookings')).toEqual(['bFuture', 'bIn', 'bPinned'])
    expect(server.state.bookings.has('bLocal')).toBe(true)
  })
})

describe('新後端（窗內＋釘選）', () => {
  it('拉取結果與舊後端修剪後一致；重複拉取不來回跳動、不推送', async () => {
    await seedFullDevice()
    const server = makeServer(fixture(), { mode: 'new' })
    await pull()
    for (const [c, ids] of Object.entries(EXPECTED)) {
      expect(localIds(c)).toEqual(ids)
      expect(baselineIds(c)).toEqual(ids)
    }
    const snapshot = JSON.stringify(Object.keys(KEY).map(readLocal))
    await pull()
    expect(JSON.stringify(Object.keys(KEY).map(readLocal))).toBe(snapshot)
    expect((await cloud.pushChangedData()).skipped).toBe(true)
    expect(server.log.pushes).toEqual([])
  })
})

describe('時間往前走：老化的文件自動移除，不推刪除', () => {
  it.each(['old', 'new'])('%s 後端：20 天後 bIn／wIn 過窗被移除，雲端不受影響', async (mode) => {
    await seedFullDevice()
    const server = makeServer(fixture(), { mode })
    await pull()
    vi.setSystemTime(new Date('2027-01-06T12:00:00+08:00')) // 訂位 ≥12-23、候位 ≥12-30
    await pull()
    expect(localIds('bookings')).toEqual(['bFuture', 'bPinned'])
    expect(localIds('waitlist')).toEqual([])
    expect(baselineIds('bookings')).toEqual(['bFuture', 'bPinned'])
    expect(baselineIds('waitlist')).toEqual([])
    await cloud.pushChangedData()
    expect(deletesOf(server)).toEqual([])
    expect(server.state.bookings.has('bIn')).toBe(true)
    expect(server.state.waitlist.has('wIn')).toBe(true)
  })
})

describe('dirty 窗外文件：保留並 upsert，確認後下一次拉取才修剪（editOutOfWindow）', () => {
  it('editOutOfWindow 收進舊訂位並修改 → 拉取不修剪 → 推 upsert（不是刪除）→ 確認後下一次拉取修剪', async () => {
    await seedFullDevice()
    const server = makeServer(fixture(), { mode: 'new' })
    await pull()
    const fetched = { ...fixture().bookings.find(b => b.id === 'bOld') }
    const edited = cloud.editOutOfWindow('bookings', fetched, d => ({ ...d, staffNotes: '補記：已付訂金' }))
    expect(edited).toMatchObject({ id: 'bOld', staffNotes: '補記：已付訂金' })
    expect(persisted().lastSynced.bookings.bOld).toBe(JSON.stringify(fetched)) // 基準線＝雲端查回的版本

    await pull() // 雲端沒回 bOld（窗外），但它是 dirty → 保留
    expect(localIds('bookings')).toContain('bOld')
    await cloud.pushChangedData()
    expect(server.log.pushes).toHaveLength(1)
    expect(server.log.pushes[0].dataset.bookings.map(b => b.id)).toEqual(['bOld'])
    expect(server.log.pushes[0].dataset.deletedIds).toBeUndefined()
    expect(server.state.bookings.get('bOld').staffNotes).toBe('補記：已付訂金')

    await pull()
    expect(localIds('bookings')).toEqual(EXPECTED.bookings)
    expect(baselineIds('bookings')).toEqual(EXPECTED.bookings)
    expect((await cloud.pushChangedData()).skipped).toBe(true)
    expect(server.state.bookings.has('bOld')).toBe(true)
  })

  it('applyFn 直接呼叫 service（customerService.update）也一樣變 dirty 推 upsert', async () => {
    await seedFullDevice()
    const server = makeServer(fixture(), { mode: 'old' })
    await pull()
    const customerService = await import('../../src/services/customerService')
    const fetched = fixture().customers[0] // 久未來（窗外）
    const out = cloud.editOutOfWindow('customers', fetched, d => { customerService.update(d.phone, { notes: '不吃辣' }) })
    expect(out).toMatchObject({ phone: '0933000001', notes: '不吃辣' })
    await cloud.pushChangedData()
    expect(server.log.pushes[0].dataset.customers.map(c => c.phone)).toEqual(['0933000001'])
    expect(server.log.pushes[0].dataset.deletedIds).toBeUndefined()
  })

  it('adoptDoc 只收不改：不推送；本機有未推送變更時不覆蓋', async () => {
    await seedFullDevice()
    const server = makeServer(fixture(), { mode: 'new' })
    await pull()
    const fetched = fixture().customers[0]
    expect(cloud.adoptDoc('customers', fetched)).toEqual(fetched)
    expect(localIds('customers')).toContain('0933000001')
    expect((await cloud.pushChangedData()).skipped).toBe(true)
    // 本機 dirty 的同一筆不被覆蓋
    const list = JSON.parse(localStorage.getItem(KEY.customers))
    list['0933000002'] = { ...list['0933000002'], notes: '本機改' }
    localStorage.setItem(KEY.customers, JSON.stringify(list))
    const stale = fixture().customers[1]
    expect(cloud.adoptDoc('customers', stale).notes).toBe('本機改')
    expect(server.log.pushes).toEqual([])
  })
})

describe('雲端沒回的文件：不再變成刪除（既有 bug）', () => {
  it('雲端沒回的乾淨候位 → 本機移除、基準線一起清，永不推候位刪除／不 409', async () => {
    await seedFullDevice()
    const server = makeServer(fixture(), { mode: 'new' })
    await pull()
    server.state.waitlist.delete('wIn') // 雲端沒了（例如另一台以指令結號、或後端窗口外）
    await pull()
    expect(localIds('waitlist')).toEqual([])
    expect(baselineIds('waitlist')).toEqual([])
    const r = await cloud.pushChangedData()
    expect(r.skipped).toBe(true)
    expect(server.log.pushes).toEqual([])
  })

  it('雲端沒回的乾淨訂位／團單 → 不推刪除（修正前會把雲端真資料刪掉）', async () => {
    await seedFullDevice()
    const server = makeServer(fixture(), { mode: 'new' })
    await pull()
    // 模擬「雲端暫時沒回」：另一個伺服器快照少了 bIn、gIn
    const missing = await cloud.pullCloudData()
    missing.bookings = missing.bookings.filter(b => b.id !== 'bIn')
    missing.groupReservations = missing.groupReservations.filter(g => g.id !== 'gIn')
    cloud.applyCloudSnapshot(missing)
    expect(localIds('bookings')).not.toContain('bIn')
    await cloud.pushChangedData()
    expect(deletesOf(server)).toEqual([])
    expect(server.state.bookings.has('bIn')).toBe(true)
    expect(server.state.groupReservations.has('gIn')).toBe(true)
    await pull() // 下一次拉取又回來了
    expect(localIds('bookings')).toContain('bIn')
  })

  it('舊版留下的候位待刪（會整包 409）在推送時放掉，不再卡死整台推送', async () => {
    await seedFullDevice()
    const st = persisted()
    st.lastSynced.waitlist.wGhost = JSON.stringify({ id: 'wGhost', takenAt: '2026-12-16T03:00:00.000Z' })
    st.pendingDeletes = { ...(st.pendingDeletes || {}), waitlist: ['wGhost'] }
    localStorage.setItem(SYNC_STATE_KEY, JSON.stringify(st))
    await loadModules()
    const server = makeServer(fixture(), { mode: 'new' })
    const bookingService = await import('../../src/services/bookingService')
    bookingService.create({ name: '新客', phone: '0955000001', guests: 2, date: '2026-12-20', timeSlot: '12:00', source: 'phone' })
    await cloud.pushChangedData()
    expect(server.log.pushes).toHaveLength(1)
    expect(server.log.pushes[0].dataset.deletedIds?.waitlist).toBeUndefined()
    expect(server.log.pushes[0].dataset.bookings).toHaveLength(1)
  })
})

describe('斷電：集合已修剪落地、基準線仍是舊的 → 重新載入不推刪除', () => {
  it('舊基準線有窗外訂位／團單／候位／顧客，本機已沒有 → 只清基準線，不推刪除', async () => {
    await seedFullDevice()
    // 模擬 applyCloudSnapshot 寫完集合、落地基準線之前斷電：磁碟上集合是修剪後的，基準線是舊的全量
    const data = fixture()
    const keep = { bookings: ['bIn', 'bFuture', 'bPinned'], waitlist: ['wIn'], groupReservations: ['gIn', 'gPinned'] }
    for (const [c, ids] of Object.entries(keep)) localStorage.setItem(KEY[c], JSON.stringify(data[c].filter(d => ids.includes(d.id))))
    localStorage.setItem(KEY.customers, JSON.stringify(Object.fromEntries(data.customers.filter(x => EXPECTED.customers.includes(x.phone)).map(x => [x.phone, x]))))
    expect(baselineIds('bookings')).toContain('bOld')
    await loadModules()
    const server = makeServer(fixture(), { mode: 'new' })
    const r = await cloud.pushChangedData()
    expect(server.log.pushes.filter(p => p.dataset.deletedIds)).toEqual([])
    expect(r.skipped).toBe(true)
    expect(server.state.bookings.size).toBe(4)
  })
})

describe('窗內的真刪除照推', () => {
  it('本機刪掉窗內訂位／團單 → 推 deletedIds', async () => {
    await seedFullDevice()
    const server = makeServer(fixture(), { mode: 'new' })
    await pull()
    localStorage.setItem(KEY.bookings, JSON.stringify(readLocal('bookings').filter(b => b.id !== 'bIn')))
    localStorage.setItem(KEY.groupReservations, JSON.stringify(readLocal('groupReservations').filter(g => g.id !== 'gIn')))
    await cloud.pushChangedData()
    expect(server.log.pushes).toHaveLength(1)
    expect(server.log.pushes[0].dataset.deletedIds).toEqual({ bookings: ['bIn'], groupReservations: ['gIn'] })
    expect(server.state.bookings.has('bIn')).toBe(false)
    await pull()
    expect(localIds('bookings')).toEqual(['bFuture', 'bPinned'])
  })

  it('被桌位佔用的舊訂位本機刪除 → 照推（釘選＝仍在窗內）', async () => {
    await seedFullDevice()
    const server = makeServer(fixture(), { mode: 'new' })
    await pull()
    localStorage.setItem(KEY.bookings, JSON.stringify(readLocal('bookings').filter(b => b.id !== 'bPinned')))
    await cloud.pushChangedData()
    expect(server.log.pushes[0].dataset.deletedIds).toEqual({ bookings: ['bPinned'] })
  })
})

describe('被佔用的舊訂位／團單保留；釋桌後下一次拉取才修剪', () => {
  it('T1 清桌後 bPinned 過窗被修剪（不推刪除）', async () => {
    await seedFullDevice()
    const server = makeServer(fixture(), { mode: 'new' })
    await pull()
    expect(localIds('bookings')).toContain('bPinned')
    expect(localIds('groupReservations')).toContain('gPinned')
    // 另一台清桌＋結團
    server.state.tables.set('T1', { number: 'T1', capacity: 4, status: 'vacant', currentBookingId: null })
    server.state.tables.set('T2', { number: 'T2', capacity: 6, status: 'vacant', currentRef: null })
    await pull()
    expect(localIds('bookings')).toEqual(['bFuture', 'bIn'])
    expect(localIds('groupReservations')).toEqual(['gIn'])
    await cloud.pushChangedData()
    expect(deletesOf(server)).toEqual([])
  })
})

describe('parity：後端回傳的一定是前端 keepDoc 的子集合（防拉取↔修剪來回跳動）', () => {
  // 決定性的亂數（不同日期、時間格式、黑名單／VIP 值、電話引用、桌位佔用）
  function rng(seed) { let s = seed; return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff } }
  function randomWorld(seed) {
    const r = rng(seed)
    const pick = arr => arr[Math.floor(r() * arr.length)]
    const day = off => serverWindow.addDays('2026-12-17', off)
    const iso = off => new Date(Date.parse(`${day(off)}T00:00:00+08:00`) + Math.floor(r() * 86400000)).toISOString()
    const phones = Array.from({ length: 30 }, (_, i) => `09${String(10000000 + i * 7919).slice(0, 8)}`)
    const bookings = Array.from({ length: 80 }, (_, i) => ({ id: `b${i}`, phone: pick(phones), date: day(Math.floor(r() * 200) - 150), timeSlot: '12:00' }))
    const waitlist = Array.from({ length: 40 }, (_, i) => ({ id: `w${i}`, phone: pick(phones), takenAt: iso(Math.floor(r() * 30) - 25) }))
    const groupReservations = Array.from({ length: 40 }, (_, i) => ({ id: `g${i}`, date: day(Math.floor(r() * 300) - 250) }))
    const customers = phones.map(p => ({
      phone: p,
      updatedAt: iso(Math.floor(r() * 400) - 380),
      ...(r() < 0.15 ? { blacklisted: true } : {}),
      ...(r() < 0.3 ? { vipTier: pick(['none', 'gold', '', null, 'silver']) } : {}),
    }))
    const tables = Array.from({ length: 10 }, (_, i) => ({
      number: `T${i}`,
      ...(r() < 0.3 ? { currentBookingId: pick(bookings).id } : {}),
      ...(r() < 0.2 ? { currentRef: { groupId: pick(groupReservations).id } } : {}),
    }))
    return { bookings, waitlist, groupReservations, customers, tables, agencies: [], guides: [] }
  }

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('seed %i：每一份後端回傳的文件 keepDoc 都為 true', async (seed) => {
    const world = randomWorld(seed)
    const server = makeServer(world, { mode: 'new' })
    const w = win.computeWindow()
    const out = await (await fetch(`https://x/adminPullData?${win.windowQueryString(w)}`)).json()
    expect(out.window).toBeTruthy()
    const pins = win.tablePins(out.tables)
    const ctx = { pinnedBookings: pins.bookingIds, pinnedGroups: pins.groupIds, phones: win.referencedPhones(out.bookings, out.waitlist, w) }
    for (const col of win.WINDOWED_COLLECTIONS) {
      for (const doc of out[col]) expect({ col, id: doc.id, keep: win.keepDoc(col, doc, w, ctx) }).toEqual({ col, id: doc.id, keep: true })
    }
    expect(server.log.pulls).toHaveLength(1)
  })

  it.each([11, 12, 13])('seed %i：整條同步管線——新後端連拉兩次本機不變；新後端結果 ⊆ 舊後端修剪結果', async (seed) => {
    const world = randomWorld(seed)
    makeServer(world, { mode: 'new' })
    await pull()
    const first = Object.fromEntries(win.WINDOWED_COLLECTIONS.map(c => [c, localIds(c)]))
    await pull()
    for (const c of win.WINDOWED_COLLECTIONS) expect(localIds(c)).toEqual(first[c])
    localStorage.clear()
    await loadModules()
    makeServer(world, { mode: 'old' })
    await pull()
    for (const c of win.WINDOWED_COLLECTIONS) {
      const oldIds = new Set(localIds(c))
      expect(first[c].filter(id => !oldIds.has(id))).toEqual([])
    }
  })

  it('isPinnedCustomer／tablePins 與後端同口徑', () => {
    for (const c of [{ blacklisted: true }, { vipTier: 'gold' }, { vipTier: 'none' }, { vipTier: '' }, { vipTier: null }, {}, null, { blacklisted: 'yes' }]) {
      expect(win.isPinnedCustomer(c)).toBe(serverWindow.isPinnedCustomer(c))
    }
    const tables = [{ currentBookingId: 'b1' }, { currentRef: { groupId: 'g1' } }, { currentBookingId: '' }, null, { currentRef: null }]
    const a = win.tablePins(tables), b = serverWindow.tablePins(tables)
    expect([...a.bookingIds]).toEqual([...b.bookingIds])
    expect([...a.groupIds]).toEqual([...b.groupIds])
  })
})

describe('驗收補強：刪除防線的嚴格判斷', () => {
  it('日期壞掉的訂位：雲端不回 → 本機移除；斷電留下舊基準線也不推刪除（雲端資料保留）', async () => {
    const data = fixture()
    data.bookings.push({ id: 'bNoDate', name: '壞日期', phone: '0911000099', timeSlot: '12:00', status: 'confirmed' })
    await seedFullDevice(data)
    const server = makeServer(data, { mode: 'new' })
    const staleState = clone(persisted()) // 含 bNoDate 的舊基準線
    await pull()
    expect(localIds('bookings')).not.toContain('bNoDate')
    // 模擬斷電：集合已寫、基準線沒落地
    localStorage.setItem(SYNC_STATE_KEY, JSON.stringify(staleState))
    await loadModules()
    await cloud.pushChangedData()
    expect(deletesOf(server)).toEqual([])
    expect(server.state.bookings.has('bNoDate')).toBe(true)
  })

  it('adoptDoc 收進的窗外訂位被店員刪掉 → 照推刪除', async () => {
    await seedFullDevice()
    const server = makeServer(fixture(), { mode: 'new' })
    await pull()
    const fetched = { ...fixture().bookings.find(b => b.id === 'bOld') }
    cloud.adoptDoc('bookings', fetched)
    localStorage.setItem(KEY.bookings, JSON.stringify(readLocal('bookings').filter(b => b.id !== 'bOld')))
    await loadModules() // 重新整理後 adopted 標記仍在（已落地）
    await cloud.pushChangedData()
    expect(deletesOf(server).map(p => p.dataset.deletedIds)).toEqual([{ bookings: ['bOld'] }])
    expect(server.state.bookings.has('bOld')).toBe(false)
  })

  it('adoptDoc 收進後沒動 → 下一次拉取修剪、adopted 標記一併清掉，之後不推刪除', async () => {
    await seedFullDevice()
    const server = makeServer(fixture(), { mode: 'new' })
    await pull()
    cloud.adoptDoc('bookings', { ...fixture().bookings.find(b => b.id === 'bOld') })
    await pull()
    expect(localIds('bookings')).not.toContain('bOld')
    expect(persisted().adoptedIds?.bookings || []).not.toContain('bOld')
    await cloud.pushChangedData()
    expect(deletesOf(server)).toEqual([])
  })

  it('同一輪清桌釋出＋刪除被佔用的舊訂位 → 以基準線上的桌判定仍被佔用，照推刪除', async () => {
    await seedFullDevice()
    const server = makeServer(fixture(), { mode: 'new' })
    await pull()
    localStorage.setItem(KEY.tables, JSON.stringify(readLocal('tables').map(t => (t.number === 'T1' ? { number: 'T1', capacity: 4, status: 'vacant' } : t))))
    localStorage.setItem(KEY.bookings, JSON.stringify(readLocal('bookings').filter(b => b.id !== 'bPinned')))
    await cloud.pushChangedData()
    expect(deletesOf(server).map(p => p.dataset.deletedIds)).toEqual([{ bookings: ['bPinned'] }])
  })
})
