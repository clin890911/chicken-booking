import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { INITIAL_TABLES } from '../../src/data/tables'

// ⚠️ cloudDataService 的同步基準線（lastSynced / initialized / pendingDeletes）是
// **模組層級的單例**，清 localStorage 清不掉它——這正是正式環境「只有重新整理頁面
// 才會重置未推送狀態」的原因。測試必須每條都 resetModules + 動態 import，
// 否則前一條的基準線會污染下一條（曾讓本檔的斷言假性失敗）。
let applyCloudSnapshot, pushChangedData, localDataset, markLocalAsSynced, getSettings, discardRejectedChanges,
  isSyncPersistDegraded, cloudModule

// === 差異同步基準線的回歸測試 ===
//
// 這支測試守的是一個曾讓正式環境「整台裝置永遠無法同步」的 bug：
// applyCloudSnapshot 採用雲端 settings 後，把 lastSynced.settings 的基準線設成
// 雲端原始 payload 的字串，而不是「存進本機後再讀出來」的字串。
// 兩者 key 順序不同（後端 normalizeStoreSettings vs 前端 DEFAULT 的字面順序），
// JSON.stringify 永遠不相等 → settings 被誤判為永久 dirty →
// 每次 pushChangedData 都夾帶 settings → 非店長角色（無 settings.update）
// 被後端整包 403 → 該裝置的 bookings/tables 一起同步失敗、與雲端永久分歧。
//
// 因此以下測試刻意用「與前端 DEFAULT 不同 key 順序」的雲端 payload 來模擬真實後端。

const originalFetch = global.fetch

// 模擬後端回傳：key 順序刻意與前端 DEFAULT 不同（seatings/closures 提前），
// 並多帶一個前端 DEFAULT 沒有的欄位——與正式環境 normalizeStoreSettings 的行為一致。
function cloudSettingsPayload(overrides = {}) {
  const local = getSettings()
  return {
    openTime: local.openTime,
    floorPlan: local.floorPlan,
    seatings: local.seatings,
    closures: local.closures,
    closeTime: local.closeTime,
    slotInterval: local.slotInterval,
    telegramNotifyOnAdminChange: false,
    ...overrides,
  }
}

beforeEach(async () => {
  localStorage.clear()
  vi.restoreAllMocks()
  global.fetch = originalFetch
  vi.resetModules()
  const cloud = await import('../../src/services/cloudDataService')
  const settings = await import('../../src/services/settingsService')
  cloudModule = cloud
  ;({ applyCloudSnapshot, pushChangedData, localDataset, markLocalAsSynced, discardRejectedChanges,
    isSyncPersistDegraded } = cloud)
  ;({ getSettings } = settings)
})

describe('applyCloudSnapshot — settings 基準線', () => {
  it('採用雲端 settings 後，不可把 settings 誤判為 dirty（key 順序不同也一樣）', async () => {
    // 首拉：以雲端為準、seed 基準線
    applyCloudSnapshot({ bookings: [], settings: cloudSettingsPayload() })

    // 後續拉取：settings 未在本機被改過 → 應採用雲端值並正確更新基準線
    applyCloudSnapshot({ bookings: [], settings: cloudSettingsPayload() })
    applyCloudSnapshot({ bookings: [], settings: cloudSettingsPayload() })

    // 沒有任何本機變更 → 推送應該完全沒東西可送（skipped），
    // 而不是因為 settings 誤判 dirty 而夾帶 settings。
    const spy = vi.fn()
    global.fetch = spy
    const result = await pushChangedData()

    expect(result.skipped).toBe(true)
    expect(spy).not.toHaveBeenCalled()
  })

  it('連續多輪拉取後，推送仍不得夾帶 settings（非店長角色會因此整包 403）', async () => {
    applyCloudSnapshot({ bookings: [], settings: cloudSettingsPayload() })
    for (let i = 0; i < 5; i++) {
      applyCloudSnapshot({ bookings: [], settings: cloudSettingsPayload() })
    }

    // 製造一筆「合法的」本機變更（bookings），確認推送會送出、但 payload 不含 settings。
    localStorage.setItem('chicken_bookings_v1', JSON.stringify([
      { id: 'b1', name: '測試', guests: 2, date: '2026-07-26', timeSlot: '16:00' },
    ]))

    let sentBody = null
    global.fetch = vi.fn(async (_url, options) => {
      sentBody = JSON.parse(options.body)
      return { ok: true, json: async () => ({ ok: true }) }
    })

    await pushChangedData()

    expect(sentBody).not.toBeNull()
    expect(sentBody.dataset.bookings).toHaveLength(1)
    // 🔴 關鍵斷言：settings 沒被本機改過，就絕不能出現在 payload 裡。
    expect(sentBody.dataset.settings).toBeUndefined()
  })

  it('settings 真的在本機被改過時，仍必須正常推送出去（不可矯枉過正）', async () => {
    applyCloudSnapshot({ bookings: [], settings: cloudSettingsPayload() })
    applyCloudSnapshot({ bookings: [], settings: cloudSettingsPayload() })

    // 本機真的改了設定
    const changed = { ...getSettings(), openTime: '10:00' }
    localStorage.setItem('chicken_settings_v1', JSON.stringify(changed))

    let sentBody = null
    global.fetch = vi.fn(async (_url, options) => {
      sentBody = JSON.parse(options.body)
      return { ok: true, json: async () => ({ ok: true }) }
    })

    await pushChangedData()

    expect(sentBody?.dataset?.settings).toBeDefined()
    expect(sentBody.dataset.settings.openTime).toBe('10:00')
  })

  // 反向守門：這條擋的是「乾脆不要同步 settings」這種偷懶解法。
  // 雲端（別台裝置或店長）真的改了設定時，本機必須採用，且基準線要跟著前進。
  it('雲端 settings 真的變更時，本機仍要採用，且之後不會被誤判為待推送', async () => {
    applyCloudSnapshot({ bookings: [], settings: cloudSettingsPayload() })
    applyCloudSnapshot({ bookings: [], settings: cloudSettingsPayload() })

    // 別台把營業開始時間改成 09:30
    applyCloudSnapshot({ bookings: [], settings: cloudSettingsPayload({ openTime: '09:30' }) })
    expect(getSettings().openTime).toBe('09:30')

    // 採用之後，這台不該反過來把它當成「本機變更」再推回去
    const spy = vi.fn()
    global.fetch = spy
    const result = await pushChangedData()
    expect(result.skipped).toBe(true)
    expect(spy).not.toHaveBeenCalled()
  })

  it('基準線本身就是本機形式：markLocalAsSynced 後推送應為 skipped', async () => {
    applyCloudSnapshot({ bookings: [], settings: cloudSettingsPayload() })
    markLocalAsSynced()

    const spy = vi.fn()
    global.fetch = spy
    const result = await pushChangedData()

    expect(result.skipped).toBe(true)
    expect(spy).not.toHaveBeenCalled()
  })

  it('localDataset().settings 與 getSettings() 同形式（基準線比對的前提）', () => {
    applyCloudSnapshot({ bookings: [], settings: cloudSettingsPayload() })
    expect(JSON.stringify(localDataset().settings)).toBe(JSON.stringify(getSettings()))
  })
})

// === 部分推送（partial push）===
// 後端改成「能寫的照寫、不能寫的回報」之後，前端最容易寫錯、後果也最嚴重的一步是
// 基準線的推進：被拒的集合若也被標記為已同步，那些本機變更會被當成「已上雲」，
// 下一次拉取就不再保護它們 → 直接被雲端值覆蓋 → 靜默資料遺失。
describe('部分推送：被拒的集合不得推進基準線', () => {
  const BOOKINGS = 'chicken_bookings_v1'
  const AGENCIES = 'chicken_agencies_v1'

  // 回應可帶 rejected，模擬後端把越權集合剔除後的部分成功。
  function mockPush(rejected) {
    const calls = []
    global.fetch = vi.fn(async (_url, options) => {
      calls.push(JSON.parse(options.body))
      return { ok: true, json: async () => (rejected ? { ok: true, rejected, rejectedMessage: '角色「floor」無權：寫入 agencies' } : { ok: true }) }
    })
    return calls
  }

  async function seedSyncedThenDirty() {
    applyCloudSnapshot({ bookings: [], agencies: [], settings: cloudSettingsPayload() })
    applyCloudSnapshot({ bookings: [], agencies: [], settings: cloudSettingsPayload() })
    localStorage.setItem(BOOKINGS, JSON.stringify([{ id: 'b1', name: '王先生', guests: 2 }]))
    localStorage.setItem(AGENCIES, JSON.stringify([{ id: 'a1', name: '好玩旅行社' }]))
  }

  it('推送時會表態 partial:true（否則後端維持整包 403 的舊行為）', async () => {
    await seedSyncedThenDirty()
    const calls = mockPush(null)
    await pushChangedData()
    expect(calls[0].partial).toBe(true)
  })

  it('被拒的集合下次仍會重送；有權的集合則不再重送', async () => {
    await seedSyncedThenDirty()
    const calls = mockPush({ writes: ['agencies'], deletes: [], settings: false })
    await pushChangedData()
    expect(calls[0].dataset.bookings).toHaveLength(1)
    expect(calls[0].dataset.agencies).toHaveLength(1)

    // 第二次推送：bookings 已上雲不該再送，agencies 被拒仍是待推送
    await pushChangedData()
    expect(calls).toHaveLength(2)
    expect(calls[1].dataset.bookings).toBeUndefined()
    expect(calls[1].dataset.agencies).toHaveLength(1)
  })

  it('🔴 被拒集合的本機資料不得被後續拉取靜默覆蓋（這正是資料遺失的分支）', async () => {
    await seedSyncedThenDirty()
    mockPush({ writes: ['agencies'], deletes: [], settings: false })
    await pushChangedData()

    // 雲端沒有這筆旅行社（因為推送被拒）。拉取後本機仍必須保有它。
    applyCloudSnapshot({ bookings: [{ id: 'b1', name: '王先生', guests: 2 }], agencies: [], settings: cloudSettingsPayload() })
    const local = JSON.parse(localStorage.getItem(AGENCIES))
    expect(local).toHaveLength(1)
    expect(local[0].id).toBe('a1')
  })

  it('有權的集合照常被雲端更新（部分成功不影響正常路徑）', async () => {
    await seedSyncedThenDirty()
    mockPush({ writes: ['agencies'], deletes: [], settings: false })
    await pushChangedData()

    // bookings 已成功上雲 → 別台改了名字，拉取後應採用雲端值
    applyCloudSnapshot({ bookings: [{ id: 'b1', name: '王小姐', guests: 2 }], agencies: [], settings: cloudSettingsPayload() })
    const local = JSON.parse(localStorage.getItem(BOOKINGS))
    expect(local[0].name).toBe('王小姐')
  })

  it('settings 被拒時不推進基準線，下次仍會重送', async () => {
    applyCloudSnapshot({ bookings: [], settings: cloudSettingsPayload() })
    applyCloudSnapshot({ bookings: [], settings: cloudSettingsPayload() })
    localStorage.setItem('chicken_settings_v1', JSON.stringify({ ...getSettings(), openTime: '10:00' }))

    const calls = mockPush({ writes: [], deletes: [], settings: true })
    await pushChangedData()
    expect(calls[0].dataset.settings).toBeDefined()
    await pushChangedData()
    expect(calls[1].dataset.settings).toBeDefined()
  })

  it('被拒的刪除不得被視為已完成（否則文件會在本機消失、雲端還在）', async () => {
    applyCloudSnapshot({ groupReservations: [{ id: 'g1' }], settings: cloudSettingsPayload() })
    applyCloudSnapshot({ groupReservations: [{ id: 'g1' }], settings: cloudSettingsPayload() })
    localStorage.setItem('chicken_group_reservations_v1', JSON.stringify([]))

    const calls = mockPush({ writes: [], deletes: ['groupReservations'], settings: false })
    await pushChangedData()
    expect(calls[0].deletedIds ?? calls[0].dataset.deletedIds).toEqual({ groupReservations: ['g1'] })
    await pushChangedData()
    expect(calls[1].dataset.deletedIds).toEqual({ groupReservations: ['g1'] })
  })
})

describe('discardRejectedChanges（使用者主動放棄）', () => {
  const AGENCIES = 'chicken_agencies_v1'

  it('放棄之後，下一次拉取就以雲端為準（本機新增的被丟棄）', async () => {
    applyCloudSnapshot({ agencies: [], settings: cloudSettingsPayload() })
    applyCloudSnapshot({ agencies: [], settings: cloudSettingsPayload() })
    localStorage.setItem(AGENCIES, JSON.stringify([{ id: 'a1', name: '好玩旅行社' }]))

    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, rejected: { writes: ['agencies'], deletes: [], settings: false }, rejectedMessage: 'x' }) }))
    await pushChangedData()

    // 放棄前：拉取仍保護本機
    applyCloudSnapshot({ agencies: [], settings: cloudSettingsPayload() })
    expect(JSON.parse(localStorage.getItem(AGENCIES))).toHaveLength(1)

    // 放棄後：拉取以雲端為準
    discardRejectedChanges({ writes: ['agencies'] })
    applyCloudSnapshot({ agencies: [], settings: cloudSettingsPayload() })
    expect(JSON.parse(localStorage.getItem(AGENCIES))).toHaveLength(0)
  })

  it('放棄「被拒的刪除」後，文件會從雲端回到本機，且不再重送刪除', async () => {
    applyCloudSnapshot({ groupReservations: [{ id: 'g1' }], settings: cloudSettingsPayload() })
    applyCloudSnapshot({ groupReservations: [{ id: 'g1' }], settings: cloudSettingsPayload() })
    localStorage.setItem('chicken_group_reservations_v1', JSON.stringify([])) // 本機刪掉

    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, rejected: { writes: [], deletes: ['groupReservations'], settings: false }, rejectedMessage: 'x' }) }))
    await pushChangedData()

    // 放棄前：pendingDeletes 擋著，雲端的文件不會被帶回本機
    applyCloudSnapshot({ groupReservations: [{ id: 'g1' }], settings: cloudSettingsPayload() })
    expect(JSON.parse(localStorage.getItem('chicken_group_reservations_v1'))).toHaveLength(0)

    // 放棄後：下一次拉取把文件從雲端帶回來
    discardRejectedChanges({ deletes: ['groupReservations'] })
    applyCloudSnapshot({ groupReservations: [{ id: 'g1' }], settings: cloudSettingsPayload() })
    expect(JSON.parse(localStorage.getItem('chicken_group_reservations_v1'))).toHaveLength(1)

    // 且不再重送刪除
    const r = await pushChangedData()
    expect(r.skipped).toBe(true)
  })

  it('放棄後不再重送該集合', async () => {
    applyCloudSnapshot({ agencies: [], settings: cloudSettingsPayload() })
    applyCloudSnapshot({ agencies: [], settings: cloudSettingsPayload() })
    localStorage.setItem(AGENCIES, JSON.stringify([{ id: 'a1', name: '好玩旅行社' }]))

    const calls = []
    global.fetch = vi.fn(async (_u, o) => {
      calls.push(JSON.parse(o.body))
      return { ok: true, json: async () => ({ ok: true, rejected: { writes: ['agencies'], deletes: [], settings: false }, rejectedMessage: 'x' }) }
    })
    await pushChangedData()
    expect(calls[0].dataset.agencies).toHaveLength(1)

    discardRejectedChanges({ writes: ['agencies'] })
    const r = await pushChangedData()
    expect(r.skipped).toBe(true)
  })
})

// === 整頁重新整理不得讓「本機未推送的桌位變更」被雲端整包覆寫 ===
//
// 根因：initialized 是模組層級記憶體變數，整頁重新整理（＝JS 模組重新載入）就會歸零；
// 歸零後 applyCloudSnapshot 走「首次拉取＝整包信任雲端」分支，只要雲端 tables 非空就會
// 用 writeArrayOf 整包覆寫本機——即使本機才剛排好、還沒來得及推上雲端的新佈局也一樣。
// 這正是店主回報「每次更新，我調整的座位都會被重置」的根因。
// 這支測試用 vi.resetModules() 真的模擬「整頁重新整理」（不是傳參數作弊）。
describe('整頁重新整理：本機未推送的桌位變更不得被雲端覆寫', () => {
  const TABLES_KEY = 'chicken_tables_v3'
  const baseTable = (x) => ({ number: 'A1', capacity: 4, floor: '1F', x, y: 0, w: 80, h: 100 })

  it('reload 後走 diff-merge、保護本機較新的桌位座標（雲端仍是舊值）', async () => {
    // 第一輪：模擬「上次已經跟雲端同步過」的裝置狀態，本機與雲端都是 x=100
    applyCloudSnapshot({ tables: [baseTable(100)] })
    expect(JSON.parse(localStorage.getItem(TABLES_KEY))[0].x).toBe(100)

    // 店主在編輯器把桌子拖到 x=500：本機寫入成功，但還沒等 250ms 防抖推播完成就整頁重新整理
    localStorage.setItem(TABLES_KEY, JSON.stringify([baseTable(500)]))

    // 真的模擬「整頁重新整理」：重置模組層級狀態，重新 import 出一份全新的 cloudDataService
    vi.resetModules()
    const reloaded = await import('../../src/services/cloudDataService')

    // 重新整理後第一次拉取：雲端還是舊值（因為那筆推送根本沒送達）
    reloaded.applyCloudSnapshot({ tables: [baseTable(100)] })

    const stored = JSON.parse(localStorage.getItem(TABLES_KEY))
    expect(stored[0].x).toBe(500)
  })

  it('全新裝置（localStorage 全空、無任何落地過的同步基準線）仍能從雲端取得初始桌位資料', async () => {
    expect(localStorage.getItem(TABLES_KEY)).toBeNull()
    applyCloudSnapshot({ tables: [baseTable(300)] })
    const stored = JSON.parse(localStorage.getItem(TABLES_KEY))
    expect(stored).toHaveLength(1)
    expect(stored[0].x).toBe(300)
  })

  it('reload 後，雲端確實較新（別台裝置改的、本機沒有未推送變更）時仍要正常合併採用，不可矯枉過正', async () => {
    // 第一輪：本機與雲端同步，x=100
    applyCloudSnapshot({ tables: [baseTable(100)] })

    // 重新整理：模組狀態應該從 localStorage 復原基準線（本機沒有任何未推送變更）
    vi.resetModules()
    const reloaded = await import('../../src/services/cloudDataService')

    // 另一台裝置把桌子挪到 x=999，這次拉取雲端值真的比較新，應該要能正常合併進本機
    reloaded.applyCloudSnapshot({ tables: [baseTable(999)] })

    const stored = JSON.parse(localStorage.getItem(TABLES_KEY))
    expect(stored[0].x).toBe(999)
  })
})

// === 三支一次性遷移已退役（全新裝置地雷）===
//
// migrateLocalToCloudOnce / migrateTableLayoutOnce / migrateTableDimsOnce 是 2026-05／06 的一次性遷移。
// 舊版這裡測的是「本機桌位已自訂 → 遷移跳過」與「本機桌位仍是出廠值 → 遷移照常執行」——後者正是
// 地雷：全新裝置（空 localStorage）的本機桌位**一定**是 tableService 剛種下的出廠值，守門只看本機，
// 遷移就把出廠 INITIAL_TABLES 以 merge-upsert 推上雲端、蓋掉店家排好的佈局（外場／訂位專員也會）。
// 現在三支都已刪除，雲端是唯一真相；改為鎖住「全新裝置首拉以雲端為準、且不推任何桌位」。
// 完整開機時序見 tests/integration/freshDeviceCloudPush.test.jsx。
describe('一次性遷移已退役：全新裝置不得再把出廠桌位推上雲端', () => {
  const TABLES_KEY = 'chicken_tables_v3'
  const cloneDefaults = () => JSON.parse(JSON.stringify(INITIAL_TABLES))

  it('cloudDataService 不再匯出三支一次性遷移（防止有人把它們接回開機流程）', () => {
    expect(cloudModule.migrateLocalToCloudOnce).toBeUndefined()
    expect(cloudModule.migrateTableLayoutOnce).toBeUndefined()
    expect(cloudModule.migrateTableDimsOnce).toBeUndefined()
  })

  it('本機桌位是出廠預設、雲端是店家自訂座標 → 首拉後本機採雲端座標，且推送不帶任何桌位', async () => {
    localStorage.setItem(TABLES_KEY, JSON.stringify(cloneDefaults())) // tableService 在新裝置上種的出廠桌
    const custom = cloneDefaults().map(t => ({ ...t, x: t.x + 999 }))  // 店主在編輯器排過
    const spy = vi.fn()
    global.fetch = spy

    applyCloudSnapshot({ tables: custom, settings: cloudSettingsPayload() })

    expect(JSON.parse(localStorage.getItem(TABLES_KEY))).toEqual(custom)
    const r = await pushChangedData()
    expect(r.skipped).toBe(true)
    expect(spy).not.toHaveBeenCalled()
  })

  it('雲端 6P 尺寸與出廠不同（店主調過）→ 首拉後不會被打回出廠尺寸，也不推送', async () => {
    localStorage.setItem(TABLES_KEY, JSON.stringify(cloneDefaults()))
    const custom = cloneDefaults()
    const sixP = custom.find(t => t.capacity === 6)
    custom[custom.indexOf(sixP)] = { ...sixP, w: sixP.w + 40, h: sixP.h + 40 }
    const spy = vi.fn()
    global.fetch = spy

    applyCloudSnapshot({ tables: custom, settings: cloudSettingsPayload() })

    const stored = JSON.parse(localStorage.getItem(TABLES_KEY))
    expect(stored.find(t => t.number === sixP.number).w).toBe(sixP.w + 40)
    const r = await pushChangedData()
    expect(r.skipped).toBe(true)
    expect(spy).not.toHaveBeenCalled()
  })
})

// === 驗收回饋缺口 2：persistSyncState 寫入 localStorage 失敗不可以完全靜默 ===
//
// 背景：persistSyncState 把同步基準線（initialized/lastSynced/pendingDeletes）落地到
// localStorage，這是本次修復的核心機制。若這個寫入本身失敗（裝置空間不足、無痕/私密瀏覽
// 模式拒寫），程式會靜默退化回修復前的行為——整頁重新整理後同步基準線又歸零，可能重演
// 佈局被雲端覆蓋的問題，但故障當下沒有任何線索。這裡鎖住：(a) 至少 console.error、
// (b) isSyncPersistDegraded() 旗標被設起來供畫面（SettingsView）顯示警示、
// (c) 寫入恢復正常後旗標會自動解除（不會卡死在警示狀態）。
describe('persistSyncState 寫入 localStorage 失敗：不可靜默', () => {
  const SYNC_STATE_KEY = 'chicken_sync_state_v1'

  it('setItem 對同步狀態 key 拋錯 → console.error 記錄、isSyncPersistDegraded() 回傳 true', () => {
    expect(isSyncPersistDegraded()).toBe(false) // 修復前的預設健康狀態

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const originalSetItem = localStorage.setItem.bind(localStorage)
    const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === SYNC_STATE_KEY) throw new Error('QuotaExceededError（模擬裝置空間不足）')
      return originalSetItem(key, value)
    })

    markLocalAsSynced() // 任何會呼叫 persistSyncState 的動作都可以，這支最直接

    expect(errorSpy).toHaveBeenCalled()
    expect(String(errorSpy.mock.calls[0][0])).toContain('persistSyncState')
    expect(isSyncPersistDegraded()).toBe(true)

    setItemSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('寫入恢復正常後，旗標自動解除（不會卡死在警示狀態）', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const originalSetItem = localStorage.setItem.bind(localStorage)
    const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === SYNC_STATE_KEY) throw new Error('quota')
      return originalSetItem(key, value)
    })
    markLocalAsSynced()
    expect(isSyncPersistDegraded()).toBe(true)
    setItemSpy.mockRestore()
    errorSpy.mockRestore()

    markLocalAsSynced() // 這次 setItem 正常寫入
    expect(isSyncPersistDegraded()).toBe(false)
  })
})

// 平板弱網時 fetch 可能永遠不回：設定頁「儲存」會一直停在「儲存中…」、按鈕被 disabled。
// 逾時必須轉成失敗（拋錯），且不可推進同步基準線（下次仍會補送）。
describe('雲端請求逾時', () => {
  it('fetch 卡住超過逾時 → 拋出逾時錯誤，且變更仍視為未同步', async () => {
    applyCloudSnapshot({ bookings: [], settings: cloudSettingsPayload() })
    localStorage.setItem('chicken_settings_v1', JSON.stringify({ ...getSettings(), openTime: '10:00' }))

    vi.useFakeTimers()
    try {
      global.fetch = vi.fn((_url, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const e = new Error('aborted'); e.name = 'AbortError'; reject(e)
        })
      }))
      const p = pushChangedData()
      const assertion = expect(p).rejects.toMatchObject({ code: 'timeout' })
      await vi.advanceTimersByTimeAsync(20_000)
      await assertion
    } finally {
      vi.useRealTimers()
    }

    // 基準線未推進：下一次推送仍夾帶 settings
    const spy = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }))
    global.fetch = spy
    await pushChangedData()
    expect(JSON.parse(spy.mock.calls[0][1].body).dataset.settings).toBeTruthy()
  })
})

// === R3：候位 409 衝突不可讓整台永久推不上雲 ===
// 後端把含候位的整包推送包在一個 transaction，queueVersion 不符就整包 409（functions/lib/
// operationalCommands.js protectQueueUpsert）。修補前：前端不推進基準線、拉取保留本機舊 queueVersion
// → 每輪都 409 → 這台的訂位／桌位也永遠上不了雲（基準線落地，重新整理也救不回）。
describe('候位 409 衝突自癒（R3）', () => {
  // 固定「今天」在 fixture 的日子：本機日期窗（候位往前 7 天）不可把 fixture 當成窗外修剪掉。
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-10-09T12:00:00+08:00')) })
  afterEach(() => { vi.useRealTimers() })
  const WAITLIST = 'chicken_waitlist_v1'
  const BOOKINGS = 'chicken_bookings_v1'
  const TABLES = 'chicken_tables_v3'
  const w1Cloud = { id: 'w1', queueNumber: 5, name: '陳小姐', partySize: 2, status: 'waiting', queueVersion: 1, takenAt: '2026-10-09T03:00:00.000Z' }
  const table = { number: '101', capacity: 4, floor: '1F', status: 'vacant', currentBookingId: null }
  const read = (k) => JSON.parse(localStorage.getItem(k) || '[]')

  function seedDirty() {
    applyCloudSnapshot({ bookings: [], waitlist: [w1Cloud], tables: [table], settings: cloudSettingsPayload() })
    // 本機：w1 叫號（仍帶舊 queueVersion 1）、新候位 w2、新訂位 b1、101 改 reserved
    localStorage.setItem(WAITLIST, JSON.stringify([
      { ...w1Cloud, status: 'called' },
      { id: 'w2', queueNumber: 6, name: '新來的', partySize: 3, status: 'waiting', queueVersion: 0, takenAt: '2026-10-09T03:30:00.000Z' },
    ]))
    localStorage.setItem(BOOKINGS, JSON.stringify([{ id: 'b1', name: '王先生', guests: 2 }]))
    localStorage.setItem(TABLES, JSON.stringify([{ ...table, status: 'reserved', currentBookingId: 'b1' }]))
  }
  // 另一台已把 w1 帶位入座（queueVersion 2）
  const cloudAfter = () => ({ bookings: [], waitlist: [{ ...w1Cloud, status: 'seated', queueVersion: 2 }], tables: [table], settings: cloudSettingsPayload() })

  it('409 waitlist-changed → 下一次拉取採雲端候位 → 下一輪推送不再夾帶衝突候位，桌／訂位成功上雲', async () => {
    seedDirty()
    global.fetch = vi.fn(async () => ({ ok: false, status: 409, json: async () => ({ ok: false, error: 'waitlist-changed' }) }))
    await expect(pushChangedData()).rejects.toMatchObject({ status: 409, code: 'waitlist-changed', waitlistConflict: true })

    applyCloudSnapshot(cloudAfter())
    const w1 = read(WAITLIST).find(w => w.id === 'w1')
    expect(w1.status).toBe('seated')                       // 以雲端為準
    expect(w1.queueVersion).toBe(2)
    expect(read(WAITLIST).some(w => w.id === 'w2')).toBe(false)  // generic 新取號已禁止，放棄未確認本機票
    expect(read(BOOKINGS).some(b => b.id === 'b1')).toBe(true)   // 其他集合 dirty 照保留
    expect(read(TABLES)[0].status).toBe('reserved')

    const calls = []
    global.fetch = vi.fn(async (_url, options) => {
      calls.push(JSON.parse(options.body))
      return { ok: true, json: async () => ({ ok: true }) }
    })
    const r = await pushChangedData()
    expect(r.ok).toBe(true)
    const ds = calls[0].dataset
    expect((ds.waitlist || []).map(w => w.id)).toEqual([])       // 不夾帶衝突票或未經command的新票
    expect(ds.bookings.map(b => b.id)).toEqual(['b1'])
    expect(ds.tables.map(t => t.number)).toEqual(['101'])
    // 基準線推進：再推一次已無東西可送
    expect((await pushChangedData()).skipped).toBe(true)
  })

  it('非衝突失敗（500／斷線）行為不變：拉取仍保留本機候位變更，下一輪照推', async () => {
    seedDirty()
    global.fetch = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({ ok: false, error: 'admin-push-failed' }) }))
    const err = await pushChangedData().catch(e => e)
    expect(err.status).toBe(500)
    expect(err.waitlistConflict).toBeUndefined()

    applyCloudSnapshot(cloudAfter())
    const w1 = read(WAITLIST).find(w => w.id === 'w1')
    expect(w1.status).toBe('called')                       // dirty → 保留本機（既有行為）
    expect(w1.queueVersion).toBe(1)

    const calls = []
    global.fetch = vi.fn(async (_url, options) => {
      calls.push(JSON.parse(options.body))
      return { ok: true, json: async () => ({ ok: true }) }
    })
    await pushChangedData()
    expect(calls[0].dataset.waitlist.map(w => w.id).sort()).toEqual(['w1', 'w2'])
  })

  it('同一包 #5 非法狀態變更、#8 合法備註：只放棄 #5，保留 #8 備註', async () => {
    const w5 = { id: 'w5', queueNumber: 5, name: '五號', partySize: 2, status: 'waiting', queueVersion: 1, takenAt: '2026-10-09T03:00:00.000Z' }
    const w8 = { id: 'w8', queueNumber: 8, name: '八號', partySize: 4, status: 'called', queueVersion: 3, takenAt: '2026-10-09T03:10:00.000Z' }
    applyCloudSnapshot({ bookings: [], waitlist: [w5, w8], tables: [table], settings: cloudSettingsPayload() })
    localStorage.setItem(WAITLIST, JSON.stringify([{ ...w5, status: 'called' }, { ...w8, notes: '更新備註' }]))
    global.fetch = vi.fn(async () => ({ ok: false, status: 409, json: async () => ({ ok: false, error: 'waitlist-changed' }) }))
    await pushChangedData().catch(() => {})

    // 另一台把 #5 帶位（v2）；#8 雲端沒動（v3）
    const applied = applyCloudSnapshot({ bookings: [], waitlist: [{ ...w5, status: 'seated', queueVersion: 2 }, w8], tables: [table], settings: cloudSettingsPayload() })
    expect(applied).toEqual({ waitlistConflictsResolved: 1 })              // M2：回報處理掉的衝突筆數
    expect(read(WAITLIST).find(w => w.id === 'w5').status).toBe('seated')   // 衝突 → 雲端
    expect(read(WAITLIST).find(w => w.id === 'w8').notes).toBe('更新備註') // 合法備註仍保留dirty

    const calls = []
    global.fetch = vi.fn(async (_url, options) => {
      calls.push(JSON.parse(options.body))
      return { ok: true, json: async () => ({ ok: true }) }
    })
    await pushChangedData()
    expect(calls[0].dataset.waitlist.map(w => [w.id, w.status])).toEqual([['w8', 'called']])
  })

  it('雲端已刪除＋本機版本號 > 0：丟棄本機那筆，不再重推（也不發刪除）', async () => {
    const w9 = { id: 'w9', queueNumber: 9, name: '九號', partySize: 2, status: 'waiting', queueVersion: 2, takenAt: '2026-10-09T03:00:00.000Z' }
    applyCloudSnapshot({ bookings: [], waitlist: [w9], tables: [table], settings: cloudSettingsPayload() })
    localStorage.setItem(WAITLIST, JSON.stringify([{ ...w9, status: 'called' }]))
    global.fetch = vi.fn(async () => ({ ok: false, status: 409, json: async () => ({ ok: false, error: 'waitlist-changed' }) }))
    await pushChangedData().catch(() => {})

    applyCloudSnapshot({ bookings: [], waitlist: [], tables: [table], settings: cloudSettingsPayload() })
    expect(read(WAITLIST).some(w => w.id === 'w9')).toBe(false)
    const spy = vi.fn()
    global.fetch = spy
    expect((await pushChangedData()).skipped).toBe(true)
    expect(spy).not.toHaveBeenCalled()
  })

  it('waitlistUpsertConflicts 與後端 protectQueueUpsert 同判準', async () => {
    const { protectQueueUpsert } = await import('../../functions/lib/operationalCommands.js')
    const { waitlistUpsertConflicts } = cloudModule
    const base = { id: 'w', status: 'waiting', queueVersion: 1 }
    const cases = [
      [{ ...base, status: 'called' }, { ...base }],
      [{ ...base, status: 'called' }, { ...base, queueVersion: 2 }],
      [{ ...base, status: 'called' }, { ...base, status: 'seated' }],
      [{ ...base, status: 'skipped' }, { ...base }],
      [{ ...base, status: 'waiting' }, { ...base, status: 'skipped' }],
      [{ ...base, status: 'left' }, { ...base, status: 'skipped' }],
      [{ ...base, queueVersion: 0 }, null],
      [{ ...base, queueVersion: 3 }, null],
    ]
    for (const [item, prev] of cases) {
      let backendRejects = false
      try { protectQueueUpsert(item, prev) } catch (e) { backendRejects = e.status === 409 }
      expect(waitlistUpsertConflicts(item, prev)).toBe(backendRejects)
    }
  })

  it('衝突標記只用一次：採用雲端之後本機再改 w1，下一次拉取照常保護本機變更', async () => {
    seedDirty()
    global.fetch = vi.fn(async () => ({ ok: false, status: 409, json: async () => ({ ok: false, error: 'waitlist-changed' }) }))
    await pushChangedData().catch(() => {})
    applyCloudSnapshot(cloudAfter())
    localStorage.setItem(WAITLIST, JSON.stringify(read(WAITLIST).map(w => w.id === 'w1' ? { ...w, status: 'left' } : w)))
    applyCloudSnapshot(cloudAfter())
    expect(read(WAITLIST).find(w => w.id === 'w1').status).toBe('left')
  })
})
