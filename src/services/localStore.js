// localStore：資料層共用的 localStorage 存取（配額滿／私密模式不可擋住店員操作）。
//
// 背景（2026-12 門市 iPad 實況）：localStorage 每個網域約 5MB（WebKit）。同步基準線、settings 底圖、
// 永遠累積的訂位候位把它塞滿後，任何 setItem 都丟 QuotaExceededError（code 22）——
// bookingService.create 的 write() 一丟，訂位連記憶體都沒建立、也到不了雲端推送，
// 規劃頁「新增散客」按確認新增就像沒反應。
//
// 規則：
//   1) 寫入遇到「儲存層故障」（配額滿、私密模式拒寫）不往上丟：值改存本分頁記憶體（overlay），
//      之後同一個 key 的讀取一律先讀 overlay → 本分頁內記憶體就是真相，service 照常運作，
//      雲端推送（localDataset 也走這裡讀）照樣帶得到新資料。
//   2) 每次再寫同一個 key 都會重試真正落地；成功即移出 overlay。
//   3) 配額滿時先自癒一次：清掉「明確可再生」的舊資料（舊版桌號 key、已註冊的壓縮器），再重試一次。
//      🔴 絕不刪任何可能含未同步資料的 key。
//   4) 非儲存層故障（程式 bug 等未知錯誤）照舊往上丟，保留各 service 既有的回滾語意。
//   5) overlay 只活在本分頁：重新整理後讀回的是磁碟上較舊的版本。cloudDataService 據此在有
//      「只在記憶體」的資料 key 時凍結同步基準線落地（見 persistSyncState），避免重新整理後
//      「基準線有、本機沒有」被誤判成本機刪除而推送雲端刪除。

const overlay = new Map()
let lastFailure = null // { cause: 'quota'|'denied'|'unknown', name, at }

// 明確可再生／已廢棄的 key：刪掉不會遺失任何資料（舊版桌號圖，tableService 首次載入時本來就會清）。
const OBSOLETE_KEYS = ['chicken_tables_v2', 'chicken_tables_v1']
const healers = new Set()

function storage() {
  try { return typeof localStorage !== 'undefined' ? localStorage : null } catch { return null }
}

export function isQuotaError(err) {
  if (!err) return false
  const name = String(err.name || '')
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || err.code === 22 || err.code === 1014
}

// 儲存層故障（可安全降級成記憶體）：配額滿，或私密模式／安全性設定拒寫。
export function isStorageFailure(err) {
  if (isQuotaError(err)) return true
  const name = String(err?.name || '')
  return name === 'SecurityError' || err?.code === 18
}

export function failureCause(err) {
  if (isQuotaError(err)) return 'quota'
  if (isStorageFailure(err)) return 'denied'
  return 'unknown'
}

export function recordStorageFailure(err) {
  lastFailure = { cause: failureCause(err), name: String(err?.name || ''), at: Date.now() }
}

// 註冊「可再生快取」的壓縮器：回傳 true 代表有釋出空間（例如把落地同步狀態裡的 base64 底圖換成雜湊）。
export function registerQuotaHealer(fn) {
  if (typeof fn === 'function') healers.add(fn)
  return () => healers.delete(fn)
}

// 自癒一次：清廢棄 key＋跑已註冊的壓縮器。回傳是否真的釋出了東西（沒釋出就不必重試）。
export function healQuota() {
  const ls = storage()
  if (!ls) return false
  let freed = false
  for (const key of OBSOLETE_KEYS) {
    try { if (ls.getItem(key) != null) { ls.removeItem(key); freed = true } } catch { /* ignore */ }
  }
  for (const fn of healers) {
    try { if (fn()) freed = true } catch { /* 壓縮器失敗不影響主流程 */ }
  }
  return freed
}

export function getItem(key) {
  if (overlay.has(key)) return overlay.get(key)
  const ls = storage()
  if (!ls) return null
  try { return ls.getItem(key) } catch { return null }
}

// 嚴格寫入：配額滿時自癒＋重試一次，仍失敗就丟出（給需要自己處理失敗的呼叫端，例如同步狀態落地）。
export function setItemStrict(key, value) {
  const ls = storage()
  if (!ls) { const e = new Error('localStorage unavailable'); e.name = 'SecurityError'; throw e }
  try {
    ls.setItem(key, value)
  } catch (err) {
    if (!isQuotaError(err) || !healQuota()) throw err
    ls.setItem(key, value) // 自癒後只重試一次
  }
}

// === 一致性群組（同步資料 key）===
// 群組內任一 key 只在記憶體時，群組內其他 key 的寫入也一律只進記憶體、不落地：
// 否則重新整理後磁碟上會是「一部分集合新、一部分舊」，而同步基準線凍結在舊版
// （cloudDataService.persistSyncState）→ 較新的集合被當成未推送變更重推、或把雲端已刪的文件復活。
// 空間釋出後由 flushMemoryOnly 整組一起落地（失敗就整組倒回），之後基準線才解凍。
let atomicGroup = new Set()
export function setAtomicGroup(keys) {
  atomicGroup = new Set(keys || [])
}
function groupFrozen() {
  for (const key of overlay.keys()) if (atomicGroup.has(key)) return true
  return false
}

// 安全寫入：回傳 true＝已落地；false＝只存在本分頁記憶體（儲存層故障或群組凍結中）。未知錯誤照舊丟出。
export function setItem(key, value) {
  const str = String(value)
  if (atomicGroup.has(key) && groupFrozen()) {
    overlay.set(key, str)
    return false
  }
  try {
    setItemStrict(key, str)
    overlay.delete(key)
    return true
  } catch (err) {
    if (!isStorageFailure(err)) throw err
    const isNew = !overlay.has(key)
    overlay.set(key, str)
    recordStorageFailure(err)
    // 每 5 秒的拉取都會重寫同一個 key：只在「剛轉入記憶體」時記一次，避免洗版。
    // eslint-disable-next-line no-console
    if (isNew) console.error(`[localStore] 寫入 ${key} 失敗（${err?.name || err}），改存本分頁記憶體；重新整理前請確認已同步雲端。`, err)
    return false
  }
}

export function removeItem(key) {
  // 群組凍結中：刪除也只記在記憶體（null＝已刪），等整組落地時一起刪。
  if (atomicGroup.has(key) && groupFrozen()) { overlay.set(key, null); return }
  overlay.delete(key)
  const ls = storage()
  if (!ls) return
  try { ls.removeItem(key) } catch { /* removeItem 不需配額；私密模式拒絕也無妨 */ }
}

export function memoryOnlyKeys() {
  return [...overlay.keys()]
}

// 再試一次把 overlay 落地（例如空間被釋出後）。回傳仍只在記憶體的 key。
export function flushMemoryOnly() {
  const group = []
  for (const [key, value] of [...overlay.entries()]) {
    if (atomicGroup.has(key)) { group.push([key, value]); continue }
    try { setItemStrict(key, value); overlay.delete(key) } catch { /* 仍寫不進 */ }
  }
  // 大的先寫：配額仍不夠時最先失敗，少做白工與倒回。
  if (group.length) flushGroup(group.sort((a, b) => (b[1]?.length || 0) - (a[1]?.length || 0)))
  return memoryOnlyKeys()
}

// 群組整組落地：任一寫不進就把已寫的倒回原值、整組留在記憶體（磁碟維持同一時間點的一致組合）。
function flushGroup(entries) {
  const ls = storage()
  if (!ls) return
  const before = entries.map(([key]) => { try { return [key, ls.getItem(key)] } catch { return [key, null] } })
  const done = []
  try {
    for (const [key, value] of entries) {
      if (value === null) ls.removeItem(key)
      else setItemStrict(key, value)
      done.push(key)
    }
  } catch {
    // 反向倒回：每一步都回到「先前已放得下」的狀態，避免倒回時自己撞配額。
    // 直接覆寫舊值（不先 removeItem）：就算覆寫失敗，key 也只會停在新值，不會從磁碟消失
    // （消失＝重新整理後該集合讀成空 → 對照凍結基準線會被當成本機刪除推上雲端）。
    const prev = new Map(before)
    for (const key of [...done].reverse()) {
      const old = prev.get(key)
      try { if (old === null) ls.removeItem(key); else ls.setItem(key, old) } catch { /* 倒回不了：維持記憶體，下次再試 */ }
    }
    return
  }
  for (const [key] of entries) overlay.delete(key)
}

// 估算目前 localStorage 已用量（UTF-16：每字元 2 bytes；key 與 value 都算）。
export function estimateUsedBytes() {
  const ls = storage()
  if (!ls) return 0
  let chars = 0
  try {
    for (let i = 0; i < ls.length; i += 1) {
      const k = ls.key(i)
      if (k == null) continue
      chars += k.length + (ls.getItem(k) || '').length
    }
  } catch { /* ignore */ }
  return chars * 2
}

export function lastStorageFailure() {
  return lastFailure
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  if (n >= 1024) return `${Math.round(n / 1024)} KB`
  return `${n} B`
}

// 畫面用的原因說明（SettingsView 警示列、BookingContext toast 共用）。
// issue: { cause: 'quota'|'denied'|'unknown', usedBytes }
export function describeLocalPersistIssue(issue) {
  if (!issue) return ''
  if (issue.cause === 'quota') {
    const used = issue.usedBytes ? `（已用約 ${formatBytes(issue.usedBytes)}）` : ''
    return `本機儲存空間已滿${used}：新資料仍會上傳雲端，但只暫存在這個分頁；重新整理前請先確認雲端同步完成，並請技術支援清理本機資料。`
  }
  return '本機儲存寫入失敗（可能是瀏覽器處於無痕/私密瀏覽模式，或裝置空間不足）：佈局與新資料可能在重新整理後遺失。建議關閉無痕/私密瀏覽模式或清出裝置空間後重新整理頁面。'
}

// 測試用：清空本分頁 overlay 與故障紀錄（壓縮器是模組載入時註冊的，保留）。
export function __resetLocalStoreForTests() {
  overlay.clear()
  lastFailure = null
}
