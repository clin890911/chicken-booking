import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// 2026-12 門市 iPad（訂位專員）實況：規劃頁「新增散客」按確認新增沒反應，設定頁同時亮紅色
// 「本機儲存空間不足或無痕模式」警示。根因：localStorage（WebKit 約 5MB）被同步基準線（每筆文件
// 再存一份、settings 的 base64 圖片也整份重存）＋永遠累積的訂位塞滿，bookingService.create 的
// write() 丟 QuotaExceededError（code 22）→ 訂位連記憶體都沒建立、也到不了雲端推送。
// 這裡鎖住修正後的行為：配額滿不可擋住店員操作；settings 基準線不存圖片本體但 dirty 判斷不變。

const SYNC_STATE_KEY = 'chicken_sync_state_v1'
const BOOKINGS_KEY = 'chicken_bookings_v1'
const originalFetch = global.fetch

let cloud, bookingService, localStore, settingsService

async function loadModules() {
  vi.resetModules()
  cloud = await import('../../src/services/cloudDataService')
  bookingService = await import('../../src/services/bookingService')
  localStore = await import('../../src/services/localStore')
  settingsService = await import('../../src/services/settingsService')
}

const quotaError = () => new DOMException('The quota has been exceeded.', 'QuotaExceededError')

// 依「總字元數」模擬配額：超過 limit 的寫入丟 QuotaExceededError（與 WebKit 一樣是寫入當下才丟）。
function installQuota(limitChars) {
  const original = localStorage.setItem.bind(localStorage)
  return vi.spyOn(localStorage, 'setItem').mockImplementation((k, v) => {
    let used = 0
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)
      if (key !== k) used += key.length + (localStorage.getItem(key) || '').length
    }
    if (used + k.length + String(v).length > limitChars) throw quotaError()
    return original(k, v)
  })
}

function mockPushOk(calls) {
  global.fetch = vi.fn(async (url, options) => {
    if (String(url).includes('adminPushData')) calls.push(JSON.parse(options.body))
    return { ok: true, json: async () => ({ ok: true }) }
  })
}

const persisted = () => JSON.parse(localStorage.getItem(SYNC_STATE_KEY) || 'null')
const bigImage = (seed = 'A', size = 300_000) => `data:image/png;base64,${seed.repeat(size)}`

beforeEach(async () => {
  localStorage.clear()
  global.fetch = originalFetch
  await loadModules()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { global.fetch = originalFetch })

describe('配額滿：新增訂位不可被本機儲存擋住', () => {
  it('bookings 寫入丟 QuotaExceededError → 訂位仍建立在記憶體、讀得到、推得上雲端', async () => {
    cloud.applyCloudSnapshot({ bookings: [], tables: [], waitlist: [] }) // 首拉開閘
    const before = persisted()
    const original = localStorage.setItem.bind(localStorage)
    vi.spyOn(localStorage, 'setItem').mockImplementation((k, v) => {
      if (k === BOOKINGS_KEY) throw quotaError()
      return original(k, v)
    })

    const b = bookingService.create({ name: '王先生', guests: 2, date: '2026-12-12', timeSlot: '12:00', status: 'confirmed', source: 'phone' })
    expect(b?.id).toBeTruthy()
    expect(bookingService.getById(b.id)).toMatchObject({ name: '王先生' })
    expect(cloud.localDataset().bookings.map(x => x.id)).toContain(b.id)
    expect(JSON.parse(localStorage.getItem(BOOKINGS_KEY))).toEqual([]) // 磁碟仍是首拉時的舊版，新訂位只在本分頁記憶體

    const calls = []
    mockPushOk(calls)
    await cloud.pushChangedData()
    expect(calls).toHaveLength(1)
    expect(calls[0].dataset.bookings.map(x => x.id)).toEqual([b.id])

    // 降級旗標與原因：配額已滿
    expect(cloud.isSyncPersistDegraded()).toBe(true)
    expect(cloud.getLocalPersistIssue()).toMatchObject({ cause: 'quota', memoryOnlyKeys: [BOOKINGS_KEY] })

    // 🔴 磁碟上的 bookings 是舊版（沒有這筆）→ 不可把含這筆的基準線落地，
    // 否則重新整理後「基準線有、本機沒有」會被當成本機刪除、推送雲端刪除。
    expect(persisted()).toEqual(before)
    await loadModules()
    const reloadCalls = []
    mockPushOk(reloadCalls)
    await cloud.pushChangedData()
    expect(reloadCalls.every(c => !c.dataset.deletedIds)).toBe(true)
  })

  it('空間釋出後，記憶體資料補落地、基準線恢復落地、旗標解除', async () => {
    cloud.applyCloudSnapshot({ bookings: [], tables: [], waitlist: [] })
    const original = localStorage.setItem.bind(localStorage)
    let full = true
    vi.spyOn(localStorage, 'setItem').mockImplementation((k, v) => {
      if (full && k === BOOKINGS_KEY) throw quotaError()
      return original(k, v)
    })
    const b = bookingService.create({ name: '李', guests: 3, date: '2026-12-12', timeSlot: '12:00' })
    const calls = []
    mockPushOk(calls)
    await cloud.pushChangedData()
    expect(cloud.isSyncPersistDegraded()).toBe(true)

    full = false
    cloud.markLocalAsSynced() // 任何會落地基準線的動作
    expect(JSON.parse(localStorage.getItem(BOOKINGS_KEY)).map(x => x.id)).toContain(b.id)
    expect(Object.keys(persisted().lastSynced.bookings)).toContain(b.id)
    expect(cloud.isSyncPersistDegraded()).toBe(false)
  })

  it('依實際用量的配額：自癒（清掉舊版桌號 key）後重試一次就寫得進', async () => {
    localStorage.setItem('chicken_tables_v1', 'x'.repeat(5000)) // 廢棄 key，可安全刪除
    installQuota(5300)
    const b = bookingService.create({ name: '陳', guests: 2, date: '2026-12-12', timeSlot: '12:00' })
    expect(localStorage.getItem('chicken_tables_v1')).toBeNull()
    expect(JSON.parse(localStorage.getItem(BOOKINGS_KEY)).map(x => x.id)).toEqual([b.id])
    expect(localStore.memoryOnlyKeys()).toEqual([])
  })

  it('非儲存層的未知錯誤照舊往上丟（保留 seatingService 等既有回滾語意）', () => {
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('boom') })
    expect(() => bookingService.create({ name: '林', guests: 2, date: '2026-12-12', timeSlot: '12:00' })).toThrow('boom')
  })
})

describe('配額滿：拉取（applyCloudSnapshot）不可卡住、不可污染基準線、不可變成雲端刪除', () => {
  // 固定「今天」：fixture 的候位日（2026-12-12）不可因本機日期窗（候位往前 7 天）老化被修剪。
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-12T12:00:00+08:00')) })
  afterEach(() => { vi.useRealTimers() })
  const blockBookingsWrite = () => {
    const original = localStorage.setItem.bind(localStorage)
    return vi.spyOn(localStorage, 'setItem').mockImplementation((k, v) => {
      if (k === BOOKINGS_KEY) throw quotaError()
      return original(k, v)
    })
  }

  // 修正前：bookings 寫入丟錯 → applyCloudSnapshot 整個中斷 → 畫面（listAll）停在舊資料；
  // 而且基準線已先推進成雲端值 → 下一次推送把本機舊版 b1 推回雲端、並把別台新增的 b2 當成本機刪除送出。
  it('別台（手機）的新增與修改照樣進到本機畫面；下一次推送不夾帶舊版、不發刪除', async () => {
    cloud.applyCloudSnapshot({ bookings: [{ id: 'b1', name: '舊名' }], tables: [], waitlist: [] })
    const before = persisted()
    blockBookingsWrite()

    expect(() => cloud.applyCloudSnapshot({ bookings: [{ id: 'b1', name: '改名' }, { id: 'b2', name: '手機新增' }], tables: [], waitlist: [] })).not.toThrow()
    expect(bookingService.listAll().map(b => [b.id, b.name])).toEqual([['b1', '改名'], ['b2', '手機新增']])

    const calls = []
    mockPushOk(calls)
    expect((await cloud.pushChangedData()).skipped).toBe(true)
    expect(calls).toEqual([])

    // 磁碟上的 bookings 仍是舊版 → 基準線凍結在舊版（同一時間點的一致組合）
    expect(persisted()).toEqual(before)
    // 整頁重新整理（配額仍滿）：不可把「磁碟舊版」當成本機變更推回、也不可發刪除；拉取後回到雲端最新
    await loadModules()
    mockPushOk(calls)
    cloud.applyCloudSnapshot({ bookings: [{ id: 'b1', name: '改名' }, { id: 'b2', name: '手機新增' }], tables: [], waitlist: [] })
    await cloud.pushChangedData()
    expect(calls).toEqual([])
    expect(bookingService.listAll().map(b => b.id)).toEqual(['b1', 'b2'])
  })

  it('凍結期間其他同步集合也不落地：重新整理後不會把別台已刪的候位 w2 推回雲端（複審重現情境）', async () => {
    cloud.applyCloudSnapshot({ bookings: [{ id: 'b1', name: '舊名' }], tables: [], waitlist: [] })
    const before = persisted()
    const diskWaitlistBefore = localStorage.getItem('chicken_waitlist_v1')
    blockBookingsWrite()

    // 拉取：bookings 寫不進（記憶體），同一輪別台新增的候位 w2 也只能進記憶體，不可單獨落地
    cloud.applyCloudSnapshot({ bookings: [{ id: 'b1', name: '舊名' }], tables: [], waitlist: [{ id: 'w2', name: '候位客', date: '2026-12-12' }] })
    expect(cloud.localDataset().waitlist.map(w => w.id)).toEqual(['w2'])
    expect(localStorage.getItem('chicken_waitlist_v1')).toBe(diskWaitlistBefore)
    expect(persisted()).toEqual(before)

    // 重新整理（配額仍滿）→ 別台把 w2 刪了 → 拉取＋推送：w2 不可被重送
    await loadModules()
    const calls = []
    mockPushOk(calls)
    cloud.applyCloudSnapshot({ bookings: [{ id: 'b1', name: '舊名' }], tables: [], waitlist: [] })
    await cloud.pushChangedData()
    expect(calls.filter(c => (c.dataset.waitlist || []).some(w => w.id === 'w2'))).toEqual([])
    expect(cloud.localDataset().waitlist).toEqual([])
  })

  it('空間釋出後整組一起落地、基準線解凍；整組寫不完就倒回、磁碟維持一致', async () => {
    cloud.applyCloudSnapshot({ bookings: [{ id: 'b1', name: '舊名' }], tables: [], waitlist: [] })
    const original = localStorage.setItem.bind(localStorage)
    let blocked = new Set([BOOKINGS_KEY])
    vi.spyOn(localStorage, 'setItem').mockImplementation((k, v) => {
      if (blocked.has(k)) throw quotaError()
      return original(k, v)
    })
    cloud.applyCloudSnapshot({ bookings: [{ id: 'b1', name: '改名' }], tables: [], waitlist: [{ id: 'w2', name: '候位客' }] })
    const diskWaitlist = localStorage.getItem('chicken_waitlist_v1')

    // bookings 寫得進、waitlist 換成寫不進 → 整組倒回：bookings 磁碟值回到舊版
    blocked = new Set(['chicken_waitlist_v1'])
    cloud.markLocalAsSynced()
    expect(JSON.parse(localStorage.getItem(BOOKINGS_KEY))[0].name).toBe('舊名')
    expect(localStorage.getItem('chicken_waitlist_v1')).toBe(diskWaitlist)
    expect(cloud.isSyncPersistDegraded()).toBe(true)

    blocked = new Set()
    cloud.markLocalAsSynced()
    expect(JSON.parse(localStorage.getItem(BOOKINGS_KEY))[0].name).toBe('改名')
    expect(JSON.parse(localStorage.getItem('chicken_waitlist_v1')).map(w => w.id)).toEqual(['w2'])
    expect(Object.keys(persisted().lastSynced.waitlist)).toEqual(['w2'])
    expect(cloud.isSyncPersistDegraded()).toBe(false)
  })

  it('非儲存層的寫入錯誤讓拉取失敗時，基準線整份倒回（不會留下雲端值造成假刪除／舊版回推）', async () => {
    cloud.applyCloudSnapshot({ bookings: [{ id: 'b1', name: '舊名' }], tables: [], waitlist: [] })
    const original = localStorage.setItem.bind(localStorage)
    const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((k, v) => {
      if (k === BOOKINGS_KEY) throw new Error('boom')
      return original(k, v)
    })
    expect(() => cloud.applyCloudSnapshot({ bookings: [{ id: 'b1', name: '改名' }, { id: 'b2', name: '手機新增' }], tables: [], waitlist: [] })).toThrow('boom')
    spy.mockRestore()

    const calls = []
    mockPushOk(calls)
    expect((await cloud.pushChangedData()).skipped).toBe(true)
    expect(calls).toEqual([])
  })
})

describe('#222 凍結組＋日期窗修剪：資料變小後整組落地、警示解除', () => {
  afterEach(() => { vi.useRealTimers() })

  it('滿載凍結（bookings 只在記憶體）→ 時間前進、拉取修剪窗外 → 整組落地、基準線解凍、警示消失、不推刪除', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-10T12:00:00+08:00'))
    cloud.applyCloudSnapshot({ bookings: [], tables: [], waitlist: [] }) // 首拉開閘
    const pad = 'x'.repeat(2000)
    const old = Array.from({ length: 40 }, (_, i) => ({ id: `old${i}`, name: `舊客${i}`, date: '2026-01-08', timeSlot: '12:00', note: pad }))
    installQuota(60_000)

    // 一月時這 40 筆都在窗內 → 寫不進 → 同步資料整組凍結在記憶體
    cloud.applyCloudSnapshot({ bookings: old, tables: [], waitlist: [] })
    expect(cloud.isSyncPersistDegraded()).toBe(true)
    expect(localStore.memoryOnlyKeys()).toContain(BOOKINGS_KEY)
    expect(JSON.parse(localStorage.getItem(BOOKINGS_KEY))).toEqual([])

    // 十二月：同一份（舊後端全回）＋一筆新訂位 → 修剪後變小 → 整組落地
    vi.setSystemTime(new Date('2026-12-17T12:00:00+08:00'))
    const fresh = { id: 'new1', name: '新客', date: '2026-12-18', timeSlot: '18:00' }
    cloud.applyCloudSnapshot({ bookings: [...old, fresh], tables: [], waitlist: [{ id: 'w1', takenAt: '2026-12-17T02:00:00.000Z' }] })
    expect(localStore.memoryOnlyKeys()).toEqual([])
    expect(cloud.isSyncPersistDegraded()).toBe(false)
    expect(cloud.getLocalPersistIssue()).toBeNull()
    expect(JSON.parse(localStorage.getItem(BOOKINGS_KEY)).map(b => b.id)).toEqual(['new1'])
    expect(JSON.parse(localStorage.getItem('chicken_waitlist_v1')).map(w => w.id)).toEqual(['w1'])
    expect(Object.keys(persisted().lastSynced.bookings)).toEqual(['new1'])

    // 重新整理後也不會把被修剪的 40 筆當成本機刪除
    await loadModules()
    const calls = []
    mockPushOk(calls)
    await cloud.pushChangedData()
    expect(calls.filter(c => c.dataset.deletedIds)).toEqual([])
  })
})

describe('settings 基準線不存 base64 圖片本體', () => {
  const withImages = (img1, img2) => {
    const s = settingsService.getSettings()
    return {
      heroBanners: [{ id: 'h1', image: img1, title: '首圖' }],
      floorPlan: { ...s.floorPlan, backgroundImages: { '1F': { url: img2, opacity: 0.4, x: 0, y: 0, w: 100, h: 100 }, '2F': null } },
    }
  }

  it('落地的基準線只有雜湊；圖片沒變 → 不 dirty（重新整理後也一樣）；換圖 → dirty', async () => {
    settingsService.saveSettings(withImages(bigImage('A'), bigImage('B', 200_000)))
    cloud.applyCloudSnapshot({ bookings: [], tables: [], waitlist: [] })
    cloud.markLocalAsSynced()

    const raw = localStorage.getItem(SYNC_STATE_KEY)
    expect(raw.length).toBeLessThan(50_000) // 原本會多存 ~500KB 的圖片
    expect(persisted().lastSynced.settings).toContain('data:image/png;sync-hash=')

    const calls = []
    mockPushOk(calls)
    expect((await cloud.pushChangedData()).skipped).toBe(true)

    await loadModules() // 整頁重新整理：renormalizeSettingsBaseline 也要同口徑
    mockPushOk(calls)
    expect((await cloud.pushChangedData()).skipped).toBe(true)
    // 底圖不可被正規化洗掉（壓縮後的字串仍以 data:image/ 開頭）
    expect(settingsService.getSettings().floorPlan.backgroundImages['1F'].url.startsWith('data:image/png;base64')).toBe(true)

    settingsService.saveSettings({ heroBanners: [{ id: 'h1', image: bigImage('C'), title: '首圖' }] })
    await cloud.pushChangedData()
    expect(calls).toHaveLength(1)
    expect(calls[0].dataset.settings.heroBanners[0].image).toBe(bigImage('C')) // 推送的是完整圖片
    expect(calls[0].settingsChangedKeys).toEqual(['heroBanners'])
  })

  it('舊版落地的整份圖片基準線：載入時原地壓縮、內容等價（不 dirty）', async () => {
    const legacySettings = settingsService.normalizeSettingsShape({ ...settingsService.getSettings(), ...withImages(bigImage('A'), bigImage('B', 200_000)) })
    settingsService.saveSettings(legacySettings)
    localStorage.setItem(SYNC_STATE_KEY, JSON.stringify({
      initialized: true, cloudPulled: true,
      lastSynced: { bookings: {}, settings: JSON.stringify(legacySettings) },
      pendingDeletes: {},
    }))
    expect(localStorage.getItem(SYNC_STATE_KEY).length).toBeGreaterThan(500_000)

    await loadModules()
    expect(localStorage.getItem(SYNC_STATE_KEY).length).toBeLessThan(50_000)
    const calls = []
    mockPushOk(calls)
    expect((await cloud.pushChangedData()).skipped).toBe(true)
    expect(calls).toEqual([])
  })

  it('compactDataUrls：短字串與一般欄位不動、可重複套用（冪等）', () => {
    const v = { a: 'data:image/png;base64,abc', b: 'hello', c: [bigImage('Z', 1000)], d: 3, e: null }
    const once = cloud.compactDataUrls(v)
    expect(once.a).toBe(v.a)
    expect(once.b).toBe('hello')
    expect(once.c[0]).toMatch(/^data:image\/png;sync-hash=\d+\./)
    expect(cloud.compactDataUrls(once)).toEqual(once)
    expect(cloud.compactDataUrls({ c: [bigImage('Y', 1000)] }).c[0]).not.toBe(once.c[0])
  })
})

describe('警示原因判斷', () => {
  it('QuotaExceededError／code 22 → 配額已滿（含已用量）；SecurityError → 私密模式說法', async () => {
    expect(localStore.failureCause(quotaError())).toBe('quota')
    expect(localStore.failureCause({ name: 'Error', code: 22 })).toBe('quota')
    expect(localStore.failureCause({ name: 'NS_ERROR_DOM_QUOTA_REACHED' })).toBe('quota')
    expect(localStore.failureCause(new DOMException('denied', 'SecurityError'))).toBe('denied')
    expect(localStore.failureCause(new Error('x'))).toBe('unknown')

    const quotaMsg = localStore.describeLocalPersistIssue({ cause: 'quota', usedBytes: 5.1 * 1024 * 1024 })
    expect(quotaMsg).toContain('本機儲存空間已滿')
    expect(quotaMsg).toContain('5.1 MB')
    expect(quotaMsg).not.toContain('無痕')
    expect(localStore.describeLocalPersistIssue({ cause: 'denied' })).toContain('無痕/私密瀏覽模式')
    expect(localStore.describeLocalPersistIssue(null)).toBe('')
  })

  it('同步狀態落地遇到配額滿 → getLocalPersistIssue 回報 quota', () => {
    const original = localStorage.setItem.bind(localStorage)
    vi.spyOn(localStorage, 'setItem').mockImplementation((k, v) => {
      if (k === SYNC_STATE_KEY) throw quotaError()
      return original(k, v)
    })
    cloud.markLocalAsSynced()
    expect(cloud.isSyncPersistDegraded()).toBe(true)
    expect(cloud.getLocalPersistIssue().cause).toBe('quota')
  })
})

describe('群組整組落地失敗時的倒回（審查發現：倒回順序錯會讓 key 從磁碟消失）', () => {
  it('一縮一漲的群組倒回後，每個 key 都回到舊值、沒有任何 key 消失', () => {
    localStore.__resetLocalStoreForTests()
    localStore.setAtomicGroup(['A', 'B', 'C'])
    localStorage.setItem('A', 'a'.repeat(29)) // 30
    localStorage.setItem('B', 'b'.repeat(4))  // 5
    localStorage.setItem('C', 'c'.repeat(4))  // 5 → 共 40
    const spy = installQuota(50)
    // B 變大寫不進 → 群組凍結；A（縮小）、C 之後也只進記憶體
    expect(localStore.setItem('B', 'B'.repeat(19))).toBe(false)
    expect(localStore.setItem('A', 'A'.repeat(20))).toBe(false)
    expect(localStore.setItem('C', 'C'.repeat(14))).toBe(false)
    // 整組落地：A、B 寫得進、C 寫不進 → 必須倒回
    const left = localStore.flushMemoryOnly()
    expect(left.sort()).toEqual(['A', 'B', 'C'])
    spy.mockRestore()
    expect(localStorage.getItem('A')).toBe('a'.repeat(29))
    expect(localStorage.getItem('B')).toBe('b'.repeat(4))
    expect(localStorage.getItem('C')).toBe('c'.repeat(4))
    // 記憶體仍是新值
    expect(localStore.getItem('A')).toBe('A'.repeat(20))
    localStore.setAtomicGroup([])
  })
})
