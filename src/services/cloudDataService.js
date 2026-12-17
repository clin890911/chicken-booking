import { compareWaitlistOrder } from '../utils/waitlistOrder'
import { getSettings, saveSettings, normalizeSettingsShape } from './settingsService'
import { changedSettingsKeys } from '../utils/settingsScope'
import { mergeClosures } from '../utils/closuresMerge'
import * as localStore from './localStore'
import { computeWindow, keepDoc, tablePins, referencedPhones, windowQueryString, WINDOWED_COLLECTIONS } from '../utils/syncWindow'

const DEFAULT_FUNCTION_BASE = 'https://us-central1-chicken-booking-tw.cloudfunctions.net'

const KEYS = {
  bookings: 'chicken_bookings_v1',
  tables: 'chicken_tables_v3',
  waitlist: 'chicken_waitlist_v1',
  customers: 'chicken_customers_v1',
  agencies: 'chicken_agencies_v1',
  guides: 'chicken_guides_v1',
  groupReservations: 'chicken_group_reservations_v1',
}

function endpoint(name) {
  const base = (import.meta.env.VITE_FUNCTION_BASE_URL || DEFAULT_FUNCTION_BASE).replace(/\/$/, '')
  return `${base}/${name}`
}

// === 員工身分 Token 提供者 ===
// admin 端點（pull/push）需要帶 Firebase ID Token。
// AuthContext / BookingContext 在啟動時呼叫 setAuthTokenProvider 注入取 token 的函式，
// 避免本檔案直接依賴 React context（這是純 service 模組）。
let operationalGeneration = 0
let operationalInFlight = 0
let pendingSyncAck = null
const snapshotGeneration = Symbol('operationalGeneration')
// pullCloudData 發請求當下算好的日期窗（掛在回應上）：套用時用同一個窗，跨午夜也不會修掉剛拉回來的文件。
const snapshotWindow = Symbol('syncWindow')

let _tokenProvider = null
export function setAuthTokenProvider(fn) {
  _tokenProvider = typeof fn === 'function' ? fn : null
}

async function authHeader() {
  if (!_tokenProvider) return {}
  try {
    const token = await _tokenProvider()
    return token ? { Authorization: `Bearer ${token}` } : {}
  } catch {
    return {}
  }
}

// 員工端點專用：取不到 token 時**不可**照樣送出沒帶 Authorization 的請求。
// iPad 鎖屏／休眠一段時間後 ID Token 已過期，喚醒當下 Wi‑Fi 還沒接上，SDK 換新 token 失敗
// → 舊作法回 {} → 後端回 401 missing-auth-token。401 被當成「不會自己好的 4xx」：不自動補推，
// 前台一直顯示「雲端同步失敗」直到店員下一個動作。改成丟出沒有 HTTP status 的錯誤（＝網路類，
// 會自動補推，見 utils/syncStatus.isRetryablePushError）。
async function strictAuthHeader(forceRefresh = false) {
  if (!_tokenProvider) return {}
  let token = null
  try { token = await _tokenProvider(forceRefresh) } catch { token = null }
  if (!token) {
    const e = new Error('登入憑證暫時取不到（網路未就緒），稍後自動重試')
    e.code = 'auth-token-unavailable'
    throw e
  }
  return { Authorization: `Bearer ${token}` }
}

const AUTH_TOKEN_ERRORS = new Set(['missing-auth-token', 'invalid-auth-token'])

// 帶員工 token 的請求。後端回 401（token 剛好過期／快取的 token 失效）時強制換新 token 重送一次：
// 401 代表 requireStaff 在任何寫入之前就擋下，重送不會重複寫入。
async function staffRequest(url, options = {}) {
  const send = async (forceRefresh) => requestJson(url, {
    ...options,
    headers: { ...(await strictAuthHeader(forceRefresh)), ...(options.headers || {}) },
  })
  try {
    return await send(false)
  } catch (err) {
    if (err?.status === 401 && AUTH_TOKEN_ERRORS.has(err.code) && _tokenProvider) return send(true)
    throw err
  }
}

function readJson(key, fallback) {
  try {
    return JSON.parse(localStore.getItem(key) || JSON.stringify(fallback))
  } catch {
    return fallback
  }
}

// 配額滿／私密模式：localStore 改存本分頁記憶體、不往上丟（店員操作不可被本機儲存擋住），
// 讀取（readJson／localDataset）也先讀記憶體 → 本分頁內新資料照樣進得了雲端推送。
function writeJson(key, value) {
  localStore.setItem(key, JSON.stringify(value))
}

function customersArrayToMap(customers = []) {
  return customers.reduce((map, customer) => {
    if (customer?.phone) map[customer.phone] = customer
    return map
  }, {})
}

export function localDataset() {
  return {
    bookings: readJson(KEYS.bookings, []),
    tables: readJson(KEYS.tables, []),
    waitlist: readJson(KEYS.waitlist, []),
    customers: Object.values(readJson(KEYS.customers, {})),
    agencies: readJson(KEYS.agencies, []),
    guides: readJson(KEYS.guides, []),
    groupReservations: readJson(KEYS.groupReservations, []),
    settings: getSettings(),
  }
}

// === 差異同步狀態（P1-2：避免兩台裝置「全量覆寫」互相蓋掉變更）===
// 雞王現場有兩台裝置（接待台 + 二樓）同時操作。舊作法每次都把整份本機資料推上雲端、
// 每 5 秒又整份覆寫本機，導致：
//   (a) B 台推送時用自己（可能過時）的整份蓋掉 A 台剛改的桌；
//   (b) 5 秒拉取的整份覆寫，洗掉本機 250ms 推送視窗內尚未上傳的變更。
// 解法：用 lastSynced 記錄「上次與雲端確認一致」的每筆文件內容（JSON 字串），
//   - 推送時只送與 lastSynced 不同的文件（dirty），後端本就逐筆 merge-upsert；
//   - 拉取時改為合併：dirty 文件保留本機版本，其餘採雲端最新值。
const DIFF_COLLECTIONS = ['bookings', 'tables', 'waitlist', 'customers', 'agencies', 'guides', 'groupReservations']
const COLLECTION_ID_KEY = { bookings: 'id', tables: 'number', waitlist: 'id', customers: 'phone', agencies: 'id', guides: 'id', groupReservations: 'id' }
// lastSynced / pendingDeletes 由 DIFF_COLLECTIONS 動態生成，避免「加集合卻漏補字面量」→
// push 時對未知集合存取 undefined[id] 拋 TypeError，進而中斷所有集合同步（含 bookings）。
const emptyColMap = () => Object.fromEntries(DIFF_COLLECTIONS.map(c => [c, {}]))
let lastSynced = { ...emptyColMap(), settings: null }
// 本機已刪、尚未經雲端確認刪除的文件 id。用來在「刪除後、下一輪推送成功前」的
// 拉取視窗內，阻止 applyCloudSnapshot 把仍存在於雲端的文件復原回本機（修 F-A）。
const pendingDeletes = Object.fromEntries(DIFF_COLLECTIONS.map(c => [c, new Set()]))
// 由 adoptDoc／editOutOfWindow 從雲端收進來的窗外文件 id。店員之後若真的刪掉它，
// recordLocalDeletes 必須照推刪除（不可被「窗外＝修剪殘留」的防線吞掉）。被修剪或 (a) 移除時一併清掉。
const adoptedIds = Object.fromEntries(DIFF_COLLECTIONS.map(c => [c, new Set()]))
// 拉取時「因雲端沒回（a）或日期窗修剪（b）」而從本機拿掉的 id（預寫紀錄，寫集合之前先落地）。
// recordLocalDeletes 看到「基準線有、本機沒有」且 id 在這裡 → 是修剪殘留（斷電：集合已寫、基準線沒落地；
// 或另一分頁記憶體裡的舊基準線），只清基準線、絕不推刪除。🔴 涵蓋日期壞掉的文件（寬鬆 keepDoc 會說保留）。
// 每集合只留最近 PRUNED_LOG_MAX 筆；寫不進（配額滿）就只剩記憶體，退回寬鬆 keepDoc 防線。
const PRUNED_LOG_KEY = 'chicken_sync_pruned_v1'
const PRUNED_LOG_MAX = 3000
function readPrunedLog() {
  try {
    const raw = JSON.parse(localStorage.getItem(PRUNED_LOG_KEY) || 'null')
    return raw && typeof raw === 'object' ? raw : {}
  } catch { return {} }
}
const prunedLogMemory = Object.fromEntries(DIFF_COLLECTIONS.map(c => [c, new Set()]))
function notePruned(col, ids) {
  if (!ids.length) return
  const log = readPrunedLog()
  const list = (Array.isArray(log[col]) ? log[col] : []).filter(id => !ids.includes(id)).concat(ids).slice(-PRUNED_LOG_MAX)
  log[col] = list
  ids.forEach(id => prunedLogMemory[col].add(id))
  try { localStorage.setItem(PRUNED_LOG_KEY, JSON.stringify(log)) } catch { /* 配額滿：只剩記憶體 */ }
}
function forgetPruned(col, ids) {
  const hit = ids.filter(id => prunedLogMemory[col].has(id))
  const log = readPrunedLog()
  const list = Array.isArray(log[col]) ? log[col] : []
  const set = new Set(ids)
  if (!hit.length && !list.some(id => set.has(id))) return
  hit.forEach(id => prunedLogMemory[col].delete(id))
  log[col] = list.filter(id => !set.has(id))
  try { localStorage.setItem(PRUNED_LOG_KEY, JSON.stringify(log)) } catch { /* 忽略 */ }
}
function wasPruned(col, id) {
  if (prunedLogMemory[col].has(id)) return true
  const list = readPrunedLog()[col]
  return Array.isArray(list) && list.includes(id)
}
let initialized = false

// === 推送閘門：這台裝置「第一次成功拉取雲端」之前，一律不推送 ===
// 全新裝置（空 localStorage）一掛載，tableService 就會種下出廠 INITIAL_TABLES、settings 讀到的
// 也是出廠預設。首拉成功前，本機的基準線是空的——此時任何推送都會把出廠佔位資料當成「本機變更」
// 送上雲端，以 merge-upsert 蓋掉店家排好的佈局／設定，再經 5 秒輪詢擴散到全店每台裝置。
// 🔴 只有 applyCloudSnapshot 成功套用一次 adminPullData 回應才能把它設成 true；
//    不可從「本機有資料」推論（restoreSyncStateFromStorage 的 hasAnyLocalData 分支不得開閘）。
// 落地在 SYNC_STATE_KEY；舊版落地狀態沒有這個欄位 → 視為尚未拉取，下一次成功拉取才開閘。
let cloudPulled = false
export const PUSH_AWAITING_FIRST_PULL = 'awaiting-first-pull'
const awaitingFirstPullResult = () => ({ ok: true, skipped: true, reason: PUSH_AWAITING_FIRST_PULL })
export function hasPulledCloud() {
  return cloudPulled
}

// === 候位衝突（409）自癒 ===
// 後端把含候位的整包推送包在同一個 transaction，候位 queueVersion 對不上（另一台先改了同一號、
// 或推送逾時但伺服器已寫入後又帶著舊版本重送）就整包 409、什麼都不寫。前端失敗不推進基準線，
// 拉取時 dirty 的候位又保留本機舊 queueVersion → 每次推送都 409 → 這台的訂位／桌位也永遠上不了雲。
// 解法：409 且錯誤碼屬候位衝突時，記下這次夾帶的候位 id（候選）。409 不會說是哪一筆，所以下一次拉取
// 逐筆用後端同一套判準（waitlistUpsertConflicts）比對雲端版本，只有「真的會被拒」的那幾筆放棄本機變更：
//   - 雲端有 → 改採雲端值並把基準線設成雲端值（不再待推）；
//   - 雲端已不存在（本機版本 > 0 或狀態是 skipped，後端永遠會拒）→ 丟棄本機那筆、不再重推。
// 同一包裡沒衝突的候位照舊保留本機 dirty，與其他集合一樣下一輪照推。
// 代價：衝突那幾筆的本機候位動作以雲端為準（呼叫端 toast 告知店員確認）。只存記憶體：
// 重新整理後若再衝突，下一次推送會再 409 並重新記下，同樣在下一次拉取自癒。
// 錯誤碼來源：functions/lib/operationalCommands.js protectQueueUpsert、functions/index.js adminPushData。
const WAITLIST_CONFLICT_CODES = new Set(['waitlist-changed', 'waitlist-ended', 'use-queue-command', 'sync-changed'])
export function isWaitlistConflictError(err) {
  return err?.status === 409 && WAITLIST_CONFLICT_CODES.has(err.code)
}
const waitlistConflictIds = new Set()

// 本機候位 item 推上去會不會被後端拒（409）：判準逐條比照 protectQueueUpsert（previous＝雲端版本，可為 null）。
// ⚠️ 後端判準改了這裡要跟著改。
export function waitlistUpsertConflicts(item, previous) {
  if (!previous || item.status !== previous.status) return true
  if (previous.serverManaged) {
    return ['queueNumber','takenAt','partySize','children','adults','phone','name','calledAt','seatedAt','leftAt','assignedTableNumber','bookingId','tableNumbers','seatCommandId','undoUntil'].some(key => JSON.stringify(item[key] ?? null) !== JSON.stringify(previous[key] ?? null))
  }
  if (previous && ['seated', 'left'].includes(previous.status) && item.status !== previous.status) return true
  if ((item.queueVersion || 0) !== (previous?.queueVersion || 0)) return true
  if (item.status === 'skipped' && previous?.status !== 'skipped') return true
  if (previous?.status === 'skipped' && !['skipped', 'left'].includes(item.status)) return true
  return false
}

// === 無版本桌「搶桌」409 自癒（情境 A7：兩台同時帶同一桌）===
// 後端 waitlistSyncGuard.stealsOccupiedTable：雲端這張桌正被訂位 X 用餐中（無 operationalVersion），
// 這次推送卻要把它改指向另一筆訂位 Y（不論寫入的 status：dining 帶位、reserved 預配、結帳後保留 id 的 cleaning）
// → 整包 409 table-occupied-elsewhere（body.tables＝被拒桌號）、什麼都不寫。
// 不處理的話這台的那張桌永遠 dirty → 之後每包推送都夾帶它、整包 409，訂位／候位全部上不了雲。
// 解法（比照候位衝突）：409 時記下後端列出、本機無版本、本機 currentBookingId 非空的桌（候選）。
// 下一次拉取逐張核對雲端，只有「雲端確實是另一筆用餐中、雙方無版本」的那張才放棄本機變更、改採雲端：
//   - 桌：採用雲端值、基準線設成雲端值（不再待推）；本機佈局草稿（非關鍵欄位）保留。
//   - 本機那筆訂位 Y（只改本機、維持 dirty 待推、不發任何客人通知），依情況（stealOutcome）：
//     · 'trim'    Y 用餐中、且雲端仍記 Y 坐在它的其他桌（大組加桌被搶）→ 只拿掉被搶的桌號（主桌被搶就升一張副桌），
//                 狀態不變；那幾張桌不動（客人還坐著，不可釋成空桌）。
//     · 'evict'   Y 用餐中、雲端沒有任何一張桌記 Y 用餐中 → 退回待到（confirmed、清 actualArrivalTime，
//                 與 undoSeatBooking 同口徑），拿掉被搶的桌與「本機帶了、雲端沒收到」的其他桌，讓店員重新帶位。
//     · 'preassign' Y 尚未到店（預配／鎖桌）→ 只拿掉被搶的桌號，狀態不變。
//     · 'adopt'   Y 已結束（完成／取消／No-show，例如結帳後 cleaning 保留 id）→ 訂位不動，只改採雲端桌。
//     「本機由 Y 持有、雲端沒記 Y」的其他桌一律改採雲端值（這次帶位從沒寫進雲端）。
// 不是搶桌的候選（雲端仍空／同一筆／有版本）原樣保留 dirty，下一輪照推（有版本的桌走既有版本圍欄自癒）。
// 「雲端已有正確答案」的衝突才放棄本機變更，不標 rejected。只存記憶體：重新整理後若再衝突，下一次推送會再 409 並重新記下。
// 後端專用 code（functions/lib/waitlistSyncGuard.js TABLE_STEAL_CODE，HTTP 409）；
// 版本圍欄／候位路徑的 409 operational-state-changed 不屬於搶桌，不走這條。
export const TABLE_STEAL_CODE = 'table-occupied-elsewhere'
const tableStealCandidates = new Map() // 桌號 → 推送當下本機持有的 bookingId
export function isTableStealError(err) {
  return err?.status === 409 && err.code === TABLE_STEAL_CODE
}
export function pendingTableStealCandidates() {
  return [...tableStealCandidates.entries()].map(([tableNumber, bookingId]) => ({ tableNumber, bookingId }))
}
const hasId = v => v != null && v !== ''
const sameId = (a, b) => hasId(a) && hasId(b) && String(a) === String(b)
const bookingTablesOf = b => [b?.assignedTableId, ...(Array.isArray(b?.extraTableIds) ? b.extraTableIds : [])].filter(hasId).map(String)

// 店員看的提示（依 stealOutcome 分句，多張桌以「、」串接）：
//   evict     「102 已被另一台帶位，王先生請重新帶位」
//   trim      「102 已被另一台帶位，王先生這組請改用其他桌」
//   preassign 「102 已被另一台帶位，王先生的預配已取消，請改配其他桌」
//   adopt     「102 已被另一台帶位，已改用最新桌況」
export function describeTableSteals(list = []) {
  const items = (Array.isArray(list) ? list : []).filter(s => hasId(s?.tableNumber))
  if (!items.length) return ''
  const groups = new Map()
  for (const s of items) {
    const kind = s.kind || 'evict', name = String(s.name || '').trim() || '這組客人'
    const key = kind + '|' + (kind === 'adopt' ? '' : name)
    const g = groups.get(key) || { kind, name, tables: [] }
    if (!g.tables.includes(String(s.tableNumber))) g.tables.push(String(s.tableNumber))
    groups.set(key, g)
  }
  return [...groups.values()].map(({ kind, name, tables }) => {
    const head = `${tables.join('、')} 已被另一台帶位，`
    if (kind === 'trim') return `${head}${name}這組請改用其他桌`
    if (kind === 'preassign') return `${head}${name}的預配已取消，請改配其他桌`
    if (kind === 'adopt') return `${head}已改用最新桌況`
    return `${head}${name}請重新帶位`
  }).join('；')
}

// 從訂位拿掉幾張桌號；主桌被拿掉就把第一張仍在的副桌升為主桌。
export function removeBookingTables(booking, tableNumbers = []) {
  const drop = new Set(tableNumbers.map(String))
  const tables = bookingTablesOf(booking)
  if (!tables.some(n => drop.has(n))) return booking
  const remaining = tables.filter(n => !drop.has(n))
  const primary = hasId(booking.assignedTableId) && !drop.has(String(booking.assignedTableId)) ? String(booking.assignedTableId) : (remaining[0] ?? null)
  return { ...booking, assignedTableId: primary, extraTableIds: remaining.filter(n => n !== primary) }
}

// 判斷被搶後本機訂位怎麼處理（見上方 'trim'／'evict'／'preassign'／'adopt'）。
// booking＝判斷依據的那份訂位（拉取時：本機 dirty 用本機、否則用雲端那份；推送當下用本機）。
// cloudOf(桌號)＝雲端（或推送當下以基準線近似的雲端）桌；localTables＝本機桌（桌號→doc）。
// cloudEnded＝雲端那份訂位已結束（完成／取消／No-show）→ 一律 adopt，不拿本機過時的版本去改它。
// 回傳 { kind, drop: [從訂位拿掉的桌號], adopt: [其他要改採雲端值的桌號] }。
// 🔴 evict 的結果必須是「本機所有 Y 的桌都與雲端一致、Y 為 confirmed 帶原預配桌號」：
//    雲端仍由 Y 持有但不是用餐中（reserved 預配／鎖桌）的桌也改採雲端值（退回 reserved Y），桌號留在訂位上。
const ENDED_BOOKING_STATUSES = ['completed', 'cancelled', 'noshow']
function stealOutcome(booking, stolen, localTables, cloudOf, { cloudEnded = false } = {}) {
  if (!booking || cloudEnded || ENDED_BOOKING_STATUSES.includes(booking.status)) return { kind: 'adopt', drop: [], adopt: [] }
  const bookingId = booking.id
  const others = bookingTablesOf(booking).filter(n => !stolen.includes(n))
  const unversioned = n => !localTables[n]?.operationalVersion && !cloudOf(n)?.operationalVersion
  const localHeld = n => sameId(localTables[n]?.currentBookingId, bookingId)
  // 本機由 Y 持有、雲端沒記 Y → 這次帶位從沒寫進雲端：改採雲端值並從訂位拿掉。
  const lost = others.filter(n => localTables[n] && cloudOf(n) && localHeld(n) && !sameId(cloudOf(n).currentBookingId, bookingId) && unversioned(n))
  if (booking.status === 'arrived') {
    const stillSeated = others.some(n => !lost.includes(n) && cloudOf(n)?.status === 'dining' && sameId(cloudOf(n)?.currentBookingId, bookingId))
    if (stillSeated) return { kind: 'trim', drop: [...stolen, ...lost], adopt: lost }
    // 退回待到：雲端仍記 Y 但不是用餐中的桌（預配／鎖桌），本機若與雲端不同就改採雲端值（桌號保留在訂位上）。
    const restore = others.filter(n => !lost.includes(n) && localTables[n] && cloudOf(n) && localHeld(n)
      && sameId(cloudOf(n).currentBookingId, bookingId) && cloudOf(n).status !== 'dining' && unversioned(n)
      && stable(localTables[n]) !== stable(cloudOf(n)))
    return { kind: 'evict', drop: [...stolen, ...lost], adopt: [...lost, ...restore] }
  }
  if (['confirmed', 'pending'].includes(booking.status)) return { kind: 'preassign', drop: [...stolen, ...lost], adopt: lost }
  return { kind: 'adopt', drop: [], adopt: lost }
}

// 依 stealOutcome 改寫訂位（evict 才退回待到；其餘狀態不變）。
export function applyStealToBooking(booking, { kind, drop }) {
  if (!booking || kind === 'adopt') return booking
  let next = removeBookingTables(booking, drop)
  if (kind === 'evict' && booking.status === 'arrived') next = { ...next, status: 'confirmed', actualArrivalTime: null }
  return next
}

// 拉取時：核對候選桌，回傳 { tables: Map(桌號→{doc,baseline}), bookings: Map(id→outcome), resolved: [...] }。
function planTableStealResolution(cloudTables, cloudBookings) {
  const plan = { tables: new Map(), bookings: new Map(), resolved: [] }
  if (!tableStealCandidates.size || !Array.isArray(cloudTables) || !cloudTables.length) return plan
  const localTables = indexDocs('tables', localArrayOf('tables'))
  const localBookings = indexDocs('bookings', localArrayOf('bookings'))
  const cloudTableMap = indexDocs('tables', cloudTables)
  const cloudBookingMap = indexDocs('bookings', Array.isArray(cloudBookings) ? cloudBookings : [])
  const stolenBy = new Map() // bookingId → [桌號]
  for (const [tableNumber, bookingId] of tableStealCandidates) {
    const local = localTables[tableNumber], remote = cloudTableMap[tableNumber]
    if (!local || !remote) continue
    if (lastSynced.tables[tableNumber] === stable(local)) continue                    // 已不 dirty（期間已同步）
    if (!sameId(local.currentBookingId, bookingId)) continue                          // 店員已改動
    if (local.operationalVersion || remote.operationalVersion) continue               // 有版本 → 既有圍欄路徑
    if (remote.status !== 'dining' || !hasId(remote.currentBookingId) || sameId(remote.currentBookingId, bookingId)) continue
    plan.tables.set(tableNumber, { doc: remote, baseline: stable(remote) })
    stolenBy.set(bookingId, [...(stolenBy.get(bookingId) || []), tableNumber])
  }
  for (const [bookingId, stolen] of stolenBy) {
    // 判斷依據＝合併後會留下的那份：本機 dirty 用本機，否則用雲端（本機可能是過時的已同步版本）。
    const local = localBookings[bookingId], remote = cloudBookingMap[bookingId]
    const localDirty = local && lastSynced.bookings[bookingId] !== stable(local)
    const booking = (localDirty ? local : remote) || local
    const cloudEnded = ENDED_BOOKING_STATUSES.includes(remote?.status)
    const outcome = stealOutcome(booking, stolen, localTables, n => cloudTableMap[n], { cloudEnded })
    for (const n of outcome.adopt) if (!plan.tables.has(n)) plan.tables.set(n, { doc: cloudTableMap[n], baseline: stable(cloudTableMap[n]) })
    if (booking) plan.bookings.set(bookingId, outcome)
    for (const tableNumber of stolen) plan.resolved.push({ tableNumber, bookingId, name: booking?.name || '', kind: outcome.kind })
  }
  return plan
}

// === 佈局遺失根治：把同步基準線落地到 localStorage，撐過「整頁重新整理」===
// initialized / lastSynced / pendingDeletes 原本全是模組層級記憶體變數：整頁重新整理＝
// JS 模組重新載入＝全部歸零。歸零後的第一次拉取會誤判成「全新裝置」，走 applyCloudSnapshot
// 的整包信任雲端分支，把本機剛排好、還沒推上雲端的桌位佈局整包蓋掉（雲端只要非空就會蓋，
// 不看新舊）。這是店主「調整的座位每次更新都被重置」的根因。
// 落地後，重新整理只是「這個分頁的記憶體重建」，同步基準線本身要能從 localStorage 復原。
const SYNC_STATE_KEY = 'chicken_sync_state_v1'

// 🔴 驗收回饋：persistSyncState 寫入失敗（localStorage 滿了、無痕/私密瀏覽模式拒寫）不可以
// 完全靜默——那樣程式會原地退化回修復前的行為（每次重新整理都可能重演佈局被覆蓋），
// 但故障當下沒有任何線索，店主要等到下次重新整理座位消失才會發現，而且連 console 都查不到。
// 用一個模組層級旗標記錄「目前是否處於退化狀態」，供 BookingContext 輪詢後串進畫面上的
// 同步狀態列（SettingsView）；寫入成功時自動清除旗標（例如私密瀏覽關閉、或釋出空間後）。
let syncPersistDegraded = false
export function isSyncPersistDegraded() {
  return syncPersistDegraded || memoryOnlyDataKeys().length > 0
}

// 會參與雲端同步的本機資料 key（集合＋settings）。這些 key 若只活在本分頁記憶體（localStore overlay），
// 磁碟上的是較舊版本。
const SETTINGS_STORAGE_KEY = 'chicken_settings_v1'
const SYNCED_DATA_KEYS = new Set([...Object.values(KEYS), SETTINGS_STORAGE_KEY])
localStore.setAtomicGroup([...SYNCED_DATA_KEYS])
function memoryOnlyDataKeys() {
  return localStore.memoryOnlyKeys().filter(k => SYNCED_DATA_KEYS.has(k))
}

// 畫面用：降級原因（配額滿 vs 私密模式／其他）＋目前已用量。沒有降級回 null。
export function getLocalPersistIssue() {
  if (!isSyncPersistDegraded()) return null
  const failure = localStore.lastStorageFailure()
  return {
    cause: failure?.cause || 'unknown',
    usedBytes: localStore.estimateUsedBytes(),
    memoryOnlyKeys: memoryOnlyDataKeys(),
  }
}

function persistSyncState() {
  // 🔴 本機資料只活在記憶體（配額滿，localStore 降級）時，先試著把它們補落地；仍有寫不進的就**凍結**
  // 基準線落地、保留磁碟上較舊的那份同步狀態（PR #109 既有的降級行為）。
  // 理由：磁碟上的集合是寫入失敗前的舊版；若把「含新文件」的基準線落地，重新整理後會出現
  // 「基準線有、本機沒有」→ recordLocalDeletes 誤判成本機刪除 → 推送雲端刪除（本機缺資料絕不可被當成雲端刪除）。
  // 凍結的舊基準線與磁碟上的舊集合是同一個時間點的一致組合。等空間釋出、資料補落地後，下一次就恢復落地。
  if (localStore.memoryOnlyKeys().length) localStore.flushMemoryOnly()
  // 凍結期間所有同步資料 key 都只進記憶體（localStore 一致性群組），磁碟上的集合整組停在凍結時間點。
  // 落地的「尚未首拉」標記也保留：磁碟上的集合同樣停在首拉前，標記與它們仍是一致組合。
  if (initialized && memoryOnlyDataKeys().length) {
    syncPersistDegraded = true
    return
  }
  try {
    localStore.setItemStrict(SYNC_STATE_KEY, JSON.stringify({
      initialized,
      cloudPulled,
      lastSynced,
      pendingDeletes: Object.fromEntries(DIFF_COLLECTIONS.map(c => [c, [...pendingDeletes[c]]])),
      adoptedIds: Object.fromEntries(DIFF_COLLECTIONS.map(c => [c, [...adoptedIds[c]]])),
    }))
    syncPersistDegraded = false
  } catch (err) {
    syncPersistDegraded = true
    localStore.recordStorageFailure(err)
    // eslint-disable-next-line no-console
    console.error(
      '[cloudDataService] persistSyncState 寫入 localStorage 失敗，同步基準線退化為「只在本分頁存活」，' +
      '整頁重新整理後可能重演佈局被雲端覆蓋的問題。常見原因：裝置儲存空間不足，或瀏覽器處於無痕/私密瀏覽模式。',
      err
    )
    // 🔴 配額邊緣：「尚未首拉」標記（小）寫得進、首拉後的完整狀態（大）寫不進。若放著不管，落地的
    // 永遠是舊標記 → 之後每次重新整理都走首拉分支 → 本機有、雲端已被別台刪掉的文件會被當成
    // 「首拉前新建」推回雲端（刪除復活）。記憶體已 initialized 而落地仍是標記時，移除它
    // （removeItem 不需配額），讓重新整理退回既有的 hasAnyLocalData seed＋diff-merge 降級路徑。
    // 只移除標記：落地若是較舊的完整狀態就維持原樣（PR #109 既有的降級行為不變）。
    if (initialized && isAwaitingFirstPullMarker(loadPersistedSyncState())) {
      try { localStorage.removeItem(SYNC_STATE_KEY) } catch { /* 連移除都不行就只剩降級旗標 */ }
    }
  }
}

// 落地的是「尚未首拉」標記（全新裝置在首拉前寫下的），而不是完整的同步狀態。
function isAwaitingFirstPullMarker(state) {
  return !!state && state.initialized !== true
}

function loadPersistedSyncState() {
  try {
    const raw = localStorage.getItem(SYNC_STATE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

// 本機是否「真的」已經有實質資料——決定要不要把雲端當唯一真相整包覆寫的依據，
// 改成這個而不是「這個 JS 模組是不是剛載入」（後者在重新整理後永遠是 true）。
function hasAnyLocalData() {
  return DIFF_COLLECTIONS.some(col => {
    const arr = localArrayOf(col)
    return Array.isArray(arr) && arr.length > 0
  })
}

// 模組載入時（含整頁重新整理）嘗試從 localStorage 復原同步基準線。
//   1) 有落地過的基準線 → 直接復原，讓 applyCloudSnapshot 照常走 diff-merge。
//   2) 沒有落地過，但本機已經有實質資料（例如這支修正上線前就已存在資料的舊裝置、
//      或使用者手動清過同步狀態但沒清資料）→ 用本機現況 seed 一份基準線，
//      視同「已初始化過」，避免下一次拉取又把它當全新裝置整包覆寫。
//   3) 兩者都沒有 → 保持 initialized=false，交給 applyCloudSnapshot 的首次拉取分支
//      去接雲端的初始資料（真正的全新裝置需要這條路）。
// 推送閘門（cloudPulled）只從落地狀態復原，三條路徑都**不會**因為「本機有資料」而開閘。
function restoreSyncStateFromStorage() {
  const persisted = loadPersistedSyncState()
  if (persisted?.initialized) {
    initialized = true
    // 舊版落地狀態沒有 cloudPulled → 視為尚未拉取，等下一次成功拉取才開閘。
    cloudPulled = persisted.cloudPulled === true
    lastSynced = { ...emptyColMap(), settings: null, ...(persisted.lastSynced || {}) }
    lastSynced.settings = renormalizeSettingsBaseline(lastSynced.settings)
    for (const col of DIFF_COLLECTIONS) {
      pendingDeletes[col] = new Set(persisted.pendingDeletes?.[col] || [])
      adoptedIds[col] = new Set(persisted.adoptedIds?.[col] || [])
    }
    return
  }
  // 新版落地過的「全新裝置、尚未首拉」標記（initialized:false、cloudPulled:false，由閘門擋下
  // 推送時寫入）：這台從來沒成功拉過雲端，本機現有資料只可能是出廠佔位桌或首拉前在這台新建的
  // 訂位／候位。不可走下面的 seed——那會把首拉前新建的資料記成「已同步」，首拉時被雲端版本洗掉
  // （離線開機→建了候位→重新整理→回線拉取，候位消失）。維持 initialized=false 交給首拉分支。
  if (persisted && persisted.cloudPulled === false) return
  if (hasAnyLocalData()) {
    seedLastSyncedFromLocal()
    initialized = true
    persistSyncState()
  }
}

function stable(doc) { return JSON.stringify(doc ?? null) }

// === settings 基準線不存 base64 圖片本體（配額根因之一）===
// settings 帶 heroBanners[].image（可達 2MB）、floorPlan.backgroundImages[floor].url（每張約 500KB）等
// data: URL。同步基準線原本逐字再存一份 → localStorage 被塞爆。改成：基準線與「比對用的本機值」都把
// 長 data: 字串換成「原 MIME 前綴＋長度＋雜湊」的短字串。兩邊用同一個函式 → 圖片沒變就相等、
// 換了圖就不等，dirty 判斷不變（sync-baseline-keyorder 不變量照舊：一律是本機 withDefaults 形式再壓縮）。
// 保留原前綴（data:image/png…）是為了讓 normalizeSettingsShape 的 startsWith('data:image/') 檢查在
// 壓縮前後結果一致（壓縮與正規化可交換），renormalizeSettingsBaseline 才不會把底圖洗掉。
// 🔴 只用在 settings；bookings／tables 基準線會被 JSON.parse 回來做欄位級合併，不可壓縮。
const DATA_URL_COMPACT_MIN = 256
function hashString(str) {
  let h1 = 0x811c9dc5
  let h2 = 5381
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = (Math.imul(h2, 33) + c) | 0
  }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36)
}
export function compactDataUrls(value) {
  if (typeof value === 'string') {
    if (value.length <= DATA_URL_COMPACT_MIN || !value.startsWith('data:')) return value
    const prefix = /^data:[^,;]{0,64}/.exec(value)[0]
    return `${prefix};sync-hash=${value.length}.${hashString(value)}`
  }
  if (Array.isArray(value)) return value.map(compactDataUrls)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = compactDataUrls(v)
    return out
  }
  return value
}
// settings 的基準線／比對字串（取代 stable(settings)）。
export function settingsFingerprint(settings) {
  return stable(compactDataUrls(settings))
}

// settings 基準線字串 → 物件（null／壞值回 null）。
function parseSettingsBaseline(baseline) {
  if (typeof baseline !== 'string') return null
  try {
    const parsed = JSON.parse(baseline)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

// 只把「後端確認已寫進雲端」的 settings 頂層 key 推進基準線（訂位專員只能存關閉相關 key）。
// 🔴 「只有真的寫進雲端的才可推進基準線」：沒被套用的 key 維持 dirty（＝被拒、由店家決定放棄與否）。
// 基準線一律存本機 withDefaults 形式（sync-baseline-keyorder 不變量），否則 key 順序不同會永久 dirty。
// 沒有基準線（從未同步過 settings）時不推進——無從得知其他 key 的雲端值，寧可維持 dirty。
function advanceSettingsBaselineKeys(keys, sentSettings) {
  const base = parseSettingsBaseline(lastSynced.settings)
  if (!base || !sentSettings) return
  const next = { ...base }
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(sentSettings, k)) next[k] = sentSettings[k]
  }
  lastSynced.settings = settingsFingerprint(normalizeSettingsShape(next))
}

// 🔴 落地的 settings 基準線是「當時版本」的本機形式。程式改版後 settings 形狀若演進（新增/調整欄位、
// 排序口徑），舊基準線字串與新版 getSettings() 永遠不相等 → settings 永久 dirty → 非店長裝置每次推送都
// 夾帶 settings 被拒（卡 rejected），且 applyCloudSnapshot 因 dirty 不再套用雲端 settings。
// 復原時把基準線重新走一次本機正規化：只「改寫形狀」、不改變內容（仍代表上次真的同步上雲的那份），
// 不違反「只有真的寫進雲端的才可推進基準線」；且與 sync-baseline-keyorder 的不變量一致（基準線＝本機 withDefaults 形式）。
// null／非物件（尚未同步過 settings）維持原樣，不可補成預設值（那會假裝預設已同步）。
function renormalizeSettingsBaseline(baseline) {
  if (typeof baseline !== 'string') return baseline ?? null
  try {
    const parsed = JSON.parse(baseline)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return baseline
    return settingsFingerprint(normalizeSettingsShape(parsed))
  } catch {
    return baseline
  }
}
function idOf(collection, doc) {
  return String(doc?.[COLLECTION_ID_KEY[collection]] ?? doc?.id ?? '').trim()
}
function indexDocs(collection, arr = []) {
  const map = {}
  ;(Array.isArray(arr) ? arr : []).forEach(doc => {
    const id = idOf(collection, doc)
    if (id) map[id] = doc
  })
  return map
}
function localArrayOf(collection) {
  return collection === 'customers'
    ? Object.values(readJson(KEYS.customers, {}))
    : readJson(KEYS[collection], [])
}
function writeArrayOf(collection, arr) {
  if (collection === 'customers') writeJson(KEYS.customers, customersArrayToMap(arr))
  else writeJson(KEYS[collection], arr)
}
function seedLastSyncedFromLocal() {
  const ds = localDataset()
  for (const col of DIFF_COLLECTIONS) {
    const map = {}
    Object.entries(indexDocs(col, ds[col])).forEach(([id, doc]) => { map[id] = stable(doc) })
    lastSynced[col] = map
  }
  lastSynced.settings = settingsFingerprint(ds.settings)
}

// 舊版落地的同步狀態裡，settings 基準線還是整份 base64 圖片（可達數 MB）。把「磁碟上那一份」原地壓縮：
// 只把 settings 基準線字串裡的長 data: URL 換成雜湊，其餘一個字不動（內容等價、不推進也不倒退基準線，
// 與磁碟上的集合仍是同一時間點的一致組合）。模組載入時跑一次；也註冊成 localStore 的配額自癒器。
// 回傳是否真的釋出了空間。
function compactPersistedSyncState() {
  let raw = null
  try { raw = localStorage.getItem(SYNC_STATE_KEY) } catch { return false }
  // 便宜的前置檢查：沒有長 data: URL（已壓縮過的只剩短雜湊）就不解析整份 JSON（配額滿時每次寫入失敗都會呼叫）。
  if (!raw || !/data:[^"\\]{300}/.test(raw)) return false
  let parsed
  try { parsed = JSON.parse(raw) } catch { return false }
  const baseline = parsed?.lastSynced?.settings
  if (typeof baseline !== 'string') return false
  let compacted
  try { compacted = stable(compactDataUrls(JSON.parse(baseline))) } catch { return false }
  if (compacted.length >= baseline.length) return false
  parsed.lastSynced.settings = compacted
  try {
    localStorage.setItem(SYNC_STATE_KEY, JSON.stringify(parsed)) // 變小的覆寫，不需要額外配額
    return true
  } catch {
    return false
  }
}
localStore.registerQuotaHealer(compactPersistedSyncState)
compactPersistedSyncState()

// 模組載入（含整頁重新整理）時立即嘗試復原同步基準線，見上方 restoreSyncStateFromStorage 註解。
restoreSyncStateFromStorage()

// === 本機日期窗修剪（localStorage 只留近期資料）===
// 每次拉取都把「乾淨（＝與基準線一致）、不在待刪、且 keepDoc 判定窗外」的文件從本機集合與基準線一起拿掉。
// 不看後端有沒有套窗口（舊後端全回也照縮）：既有的滿載 iPad 第一次拉取就變小。
// 🔴 窗外修剪絕不是雲端刪除：文件與基準線同時移除 → recordLocalDeletes 看不到「基準線有、本機沒有」。
//    就算兩者沒能一起落地（寫完集合、落地基準線前斷電），recordLocalDeletes 也有窗外防線。
// 🔴 dirty（本機有未推送變更）一律保留，推送確認後才會在下一次拉取被修剪。
function windowContext(win, { tables = [], bookings = [], waitlist = [] } = {}) {
  const pins = tablePins(...tables)
  return {
    pinnedBookings: pins.bookingIds,
    pinnedGroups: pins.groupIds,
    phones: referencedPhones(bookings, waitlist, win),
  }
}

// docsById：該集合即將寫回本機的文件（id→doc，會被原地修改）。回傳被修剪的 id。
function pruneCleanOutOfWindow(col, docsById, win, ctx) {
  if (!WINDOWED_COLLECTIONS.includes(col) || !win) return []
  const pruned = []
  for (const [id, doc] of Object.entries(docsById)) {
    if (pendingDeletes[col].has(id)) continue
    if (lastSynced[col][id] !== stable(doc)) continue // dirty：保留待推
    if (keepDoc(col, doc, win, ctx)) continue
    delete docsById[id]
    delete lastSynced[col][id]
    adoptedIds[col].delete(id)
    pruned.push(id)
  }
  return pruned
}

// 整份推送/採用後呼叫：把目前本機狀態標記為「與雲端一致」，重置差異基準。
export function markLocalAsSynced() {
  seedLastSyncedFromLocal()
  initialized = true
  persistSyncState()
}

export function applyCloudSnapshot(data = {}) {
  if (data[snapshotGeneration] !== undefined && data[snapshotGeneration] !== operationalGeneration) return { stale: true }
  // 日期窗：拉取當下算的那個（直接呼叫 applyCloudSnapshot 的測試／舊路徑沒有 → 用現在重算）。
  const win = data[snapshotWindow] || computeWindow()
  // 首次拉取：以雲端為準，並 seed lastSynced（之後才做合併）。
  // initialized=false 代表模組載入時本機沒有任何集合資料（或落地了「尚未首拉」標記），
  // 所以此刻本機的東西只有兩種來源：tableService 種的出廠佔位桌、首拉前在這台新建的文件。
  if (!initialized) {
    const localOnlyIds = {}
    for (const col of DIFF_COLLECTIONS) {
      const arr = data[col]
      if (!Array.isArray(arr)) continue
      if (col === 'tables') {
        // 雲端非空 → 雲端整包為準（本機出廠佔位桌丟掉）；雲端空白 → 保留本機、視為已同步、不推。
        if (arr.length > 0) writeArrayOf(col, arr)
        continue
      }
      // 其他集合：雲端文件為準；本機有、雲端沒有的＝首拉前在這台新建的 → 保留在本機且**不設基準線**
      // （＝dirty），閘門打開後由 pushChangedData 推上去。整包覆寫會把它們靜默洗掉。
      const cloudMap = indexDocs(col, arr)
      const localOnly = localArrayOf(col).filter(doc => {
        const id = idOf(col, doc)
        return id && !cloudMap[id]
      })
      writeArrayOf(col, [...arr, ...localOnly]) // customers 由 writeArrayOf 轉成 phone-map，其餘為普通陣列
      if (localOnly.length) localOnlyIds[col] = localOnly.map(doc => idOf(col, doc))
    }
    // settings：雲端有 → 雲端為準；基準線取「存進本機後再讀出來」的形式（見下方 key 順序說明）。
    if (data.settings) saveSettings(data.settings)
    seedLastSyncedFromLocal()
    for (const [col, ids] of Object.entries(localOnlyIds)) {
      ids.forEach(id => { delete lastSynced[col][id] })
    }
    // 首拉也照窗口修剪（舊後端全回時，全新裝置不必先塞滿再等下一輪才縮）。首拉前新建的（無基準線＝dirty）保留。
    const firstCtx = windowContext(win, {
      tables: [data.tables, localArrayOf('tables')],
      bookings: localArrayOf('bookings'),
      waitlist: localArrayOf('waitlist'),
    })
    for (const col of WINDOWED_COLLECTIONS) {
      const docs = indexDocs(col, localArrayOf(col))
      if (col === 'bookings' || col === 'groupReservations') forgetPruned(col, Object.keys(docs))
      const pruned = pruneCleanOutOfWindow(col, docs, win, firstCtx)
      if (pruned.length) {
        if (col === 'bookings' || col === 'groupReservations') notePruned(col, pruned)
        writeArrayOf(col, Object.values(docs))
      }
    }
    initialized = true
    cloudPulled = true // 🔴 推送閘門只在 applyCloudSnapshot（成功套用一次雲端快照）打開
    persistSyncState()
    return
  }
  // 後續拉取：合併。本機尚未推送的 dirty 文件保留本機版本，其餘採雲端最新值。
  // 回傳 { waitlistConflictsResolved }：這次放棄掉的 409 衝突候位筆數（呼叫端據此退避歸零、立刻補推）。
  let waitlistConflictsResolved = 0
  let operationalConflictsResolved = 0
  // 搶桌 409 的候選桌：先依本機＋雲端快照算好要採用雲端的桌與要退回待到的訂位（bookings 比 tables 先跑）。
  const stealPlan = planTableStealResolution(data.tables, data.bookings)
  // 🔴 本機寫入中途失敗（非儲存層的未知錯誤；配額滿已由 localStore 降級成記憶體、不會丟）時，
  // 基準線必須整份倒回：迴圈會先把基準線推進成雲端值、再寫本機——若寫入丟錯而基準線留在雲端值，
  // 本機舊文件會變成 dirty 被推回雲端（蓋掉別台的修改），雲端有、本機沒寫進的文件更會被
  // recordLocalDeletes 當成本機刪除 → 推送雲端刪除（修正前配額滿時實測會發生）。
  const baselineBefore = Object.fromEntries(Object.entries(lastSynced).map(([k, v]) => [k, v && typeof v === 'object' ? { ...v } : v]))
  // 日期窗修剪用：被桌位佔用的訂位／團單取「雲端桌 ∪ 本機 dirty 桌」（＝合併後會留下的桌況，比後端只看雲端桌更寬）；
  // 這次沒拉到桌位就用全部本機桌。顧客的引用電話取合併後的訂位／候位。
  const localTablesNow = localArrayOf('tables')
  const pinsTables = Array.isArray(data.tables) && data.tables.length
    ? [data.tables, localTablesNow.filter(t => lastSynced.tables[idOf('tables', t)] !== stable(t))]
    : [localTablesNow]
  const mergedDocs = {}
  try {
  for (const col of DIFF_COLLECTIONS) {
    const cloudArr = data[col]
    if (!Array.isArray(cloudArr)) continue
    if (col === 'tables' && cloudArr.length === 0) continue // 不因雲端空白清掉桌位
    const localMap = indexDocs(col, localArrayOf(col))
    const cloudMap = indexDocs(col, cloudArr)
    const merged = { ...cloudMap }
    // 本機剛刪、尚未經雲端確認的文件：不從雲端版本復原（修 F-A 刪除復活）。
    pendingDeletes[col].forEach(id => { delete merged[id] })
    for (const [id, doc] of Object.entries(localMap)) {
      const dirty = lastSynced[col][id] !== stable(doc)
      if (cloudMap[id] && (doc.operationalVersion || 0) > (cloudMap[id].operationalVersion || 0)) { merged[id] = doc; continue }
      if (dirty && ['tables','bookings'].includes(col) && cloudMap[id] && (cloudMap[id].operationalVersion || 0) > (doc.operationalVersion || 0)) {
        const canonical=cloudMap[id]
        let baseline={}
        try { baseline=JSON.parse(lastSynced[col][id] || '{}') } catch {}
        const critical=operationalCriticalFields(col)
        const restored={...canonical}
        for(const key of new Set([...Object.keys(baseline),...Object.keys(doc)])) {
          if (critical.includes(key) || ['operationalVersion','waitlistId','waitlistCommandId','manageToken'].includes(key)) continue
          if (stable(doc[key])!==stable(baseline[key])) { if(Object.hasOwn(doc,key))restored[key]=doc[key];else delete restored[key] }
        }
        if(critical.some(key=>stable(doc[key] ?? null)!==stable(baseline[key] ?? null))) operationalConflictsResolved += 1
        merged[id]=restored;lastSynced[col][id]=stable(canonical)
      } else if (dirty && col === 'waitlist' && waitlistConflictIds.has(id) && waitlistUpsertConflicts(doc, cloudMap[id] || null)) {
        // 候位 409 真正衝突的那筆：放棄本機變更（見上方說明）。merged 本來就是雲端版本／雲端已無此筆。
        waitlistConflictsResolved += 1
        if (cloudMap[id]) lastSynced[col][id] = stable(cloudMap[id])
        else delete lastSynced[col][id]                 // 雲端已刪：本機那筆一併丟棄，不再重推也不發刪除
      } else if (dirty) merged[id] = doc                // 保留待推送的本機變更
      else if (cloudMap[id]) lastSynced[col][id] = stable(cloudMap[id]) // 已同步 → 採雲端值
    }
    if (col === 'bookings') {
      // 被另一台搶走桌的本機訂位：退回待到、清桌號（只改本機；維持 dirty → 下一輪推上去，不發客人通知）。
      for (const [id, outcome] of stealPlan.bookings) {
        if (merged[id]) merged[id] = applyStealToBooking(merged[id], outcome)
      }
    }
    if (col === 'tables') {
      for (const [id, { doc, baseline }] of stealPlan.tables) {
        // 採用雲端桌；本機佈局草稿（非關鍵欄位、相對基準線有改的）保留，比照上方版本圍欄的作法。
        const local = localMap[id]
        let prevBaseline = {}
        try { prevBaseline = JSON.parse(lastSynced.tables[id] || '{}') } catch {}
        const restored = { ...doc }
        const critical = operationalCriticalFields('tables')
        for (const key of new Set([...Object.keys(prevBaseline), ...Object.keys(local || {})])) {
          if (critical.includes(key) || ['operationalVersion', 'waitlistId', 'waitlistCommandId', 'manageToken', 'updatedAt'].includes(key)) continue
          if (local && stable(local[key]) !== stable(prevBaseline[key])) { if (Object.hasOwn(local, key)) restored[key] = local[key]; else delete restored[key] }
        }
        merged[id] = restored
        lastSynced.tables[id] = baseline
      }
      tableStealCandidates.clear()
    }
    if (col === 'waitlist') waitlistConflictIds.clear()
    // 雲端有、本機沒有的文件（其他裝置新增）一併納入並記為已同步；
    // 但本機正在刪除的文件不納入、也不記為已同步。
    for (const [id, doc] of Object.entries(cloudMap)) {
      if (!localMap[id] && !pendingDeletes[col].has(id)) lastSynced[col][id] = stable(doc)
    }
    // (a) 本機有、合併後沒有（雲端沒回、本機也沒改）→ 從本機移除的同時清掉基準線。
    // 🔴 修既有 bug：以前只移除文件、基準線留著 → 下一次 recordLocalDeletes 當成「本機刪除」推上雲
    //    （後端有日期窗時＝把雲端窗外的真資料刪掉；候位則整包 409）。雲端沒回不等於本機刪除。
    const removedIds = []
    for (const id of Object.keys(localMap)) {
      if (!merged[id] && !pendingDeletes[col].has(id)) { delete lastSynced[col][id]; adoptedIds[col].delete(id); removedIds.push(id) }
    }
    // (b) 日期窗修剪：乾淨的窗外文件從本機與基準線一起拿掉（dirty 保留待推）。
    if (WINDOWED_COLLECTIONS.includes(col)) {
      const ctx = windowContext(win, {
        tables: pinsTables,
        bookings: col === 'customers' ? (mergedDocs.bookings || localArrayOf('bookings')) : [],
        waitlist: col === 'customers' ? (mergedDocs.waitlist || localArrayOf('waitlist')) : [],
      })
      removedIds.push(...pruneCleanOutOfWindow(col, merged, win, ctx))
    }
    // 預寫：先記下這輪拿掉的 id，再寫集合（斷電在兩者之間也不會被誤判成刪除）；雲端又回來的從紀錄移除。
    if (col === 'bookings' || col === 'groupReservations') {
      notePruned(col, removedIds)
      forgetPruned(col, Object.keys(merged))
    }
    mergedDocs[col] = Object.values(merged)
    writeArrayOf(col, mergedDocs[col])
  }
  if (data.settings) {
    const settingsDirty = settingsFingerprint(getSettings()) !== lastSynced.settings
    // 🔴 基準線必須取「存進本機後再讀出來」的形式（getSettings()），不可用雲端原始 payload。
    // saveSettings 會走 withDefaults（{...DEFAULT, ...value}）＝本機 DEFAULT 的 key 順序，
    // 與後端 normalizeStoreSettings 的字面順序不同（例如 seatings/closures 的位置）。
    // 用 stable(data.settings) 當基準線會與 stable(localDataset().settings) 永遠不相等 →
    // settings 被誤判為永久 dirty → 每次 pushChangedData 都夾帶 settings →
    // 非店長角色（無 settings.update）每次推送都被整包 403 → 該裝置永遠無法同步。
    // 另兩處寫基準線（seedLastSyncedFromLocal、push 成功後）本就用本機形式，此處與之對齊。
    if (!settingsDirty) { saveSettings(data.settings); lastSynced.settings = settingsFingerprint(getSettings()) }
  }
  } catch (err) {
    lastSynced = baselineBefore
    throw err
  }
  cloudPulled = true // 舊裝置（已 initialized、落地狀態沒有 cloudPulled）在第一次成功拉取時開閘
  persistSyncState()
  return {
    waitlistConflictsResolved,
    ...(operationalConflictsResolved ? { operationalConflictsResolved } : {}),
    ...(stealPlan.resolved.length ? { tableStealsResolved: stealPlan.resolved } : {}),
  }
}

// 雲端請求逾時：平板在弱網／Wi‑Fi 切換時 fetch 可能永遠不回，呼叫端（設定頁「儲存」）
// 會一直停在「儲存中…」且按鈕被 disabled，看起來就是「按不了儲存」。逾時改走既有的失敗路徑
// （本機已存，提示重試同步），不會遺失資料。
const REQUEST_TIMEOUT_MS = 20_000

async function requestJson(url, options = {}) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null
  let res, data
  try {
    res = await fetch(url, {
      ...options,
      ...(controller ? { signal: controller.signal } : {}),
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    })
    // 讀 body 途中逾時也必須視為失敗（不可吞成 {} 而被當成功、推進同步基準線）
    data = await res.json().catch(e => { if (e?.name === 'AbortError') throw e; return {} })
  } catch (err) {
    if (err?.name === 'AbortError') {
      const e = new Error('連線逾時，請檢查網路後重試')
      e.code = 'timeout'
      throw e
    }
    throw err
  } finally {
    if (timer) clearTimeout(timer)
  }
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || data.reason || `request-failed-${res.status}`)
    err.status = res.status
    err.code = data.error || data.reason || ''
    err.bookingOutcome = data.bookingOutcome || ''
    err.reasonCode = data.reasonCode || ''
    if (Array.isArray(data.tables)) err.tables = data.tables.map(String) // 搶桌拒絕：後端列出被拒的桌號
    throw err
  }
  return data
}

export async function pullCloudData() {
  const generation = operationalGeneration
  // 每次拉取都用「今天」重算日期窗 → 老化的文件在下一次拉取自動修剪。後端（PR1 起）只回窗內＋被桌位佔用＋
  // 黑名單/VIP/近期引用的顧客；舊後端忽略參數、照舊全回，前端套用時一樣修剪。
  const win = computeWindow()
  const data = await staffRequest(`${endpoint('adminPullData')}?${windowQueryString(win)}`, { method: 'GET' })
  Object.defineProperty(data, snapshotGeneration, { value: generation })
  Object.defineProperty(data, snapshotWindow, { value: win })
  return data
}

// partial=true 告訴後端「這個客戶端看得懂部分成功的回應」：越權的集合會被剔除、
// 其餘照寫，並在回應的 rejected 裡如實回報。不送這個旗標時後端維持舊的
// 「任一集合越權即整包 403」行為（新後端＋舊前端的部署時間窗需要這個相容性）。
// 🔴 推送閘門放在最底層：所有推送（差異推送、設定頁「上傳本機資料」）都經過這裡。
// closuresBase：本機同步基準線內的 closures（＝這台上次同步到的雲端值）。有送時後端改以日期為單位
// 三方合併休店／關閉（functions/lib/closuresMerge.js），不再整個 closures 物件最後存檔者勝。
export async function pushCloudData(dataset = localDataset(), { partial = false, settingsChangedKeys, closuresBase } = {}) {
  if (!cloudPulled) return awaitingFirstPullResult()
  if (operationalInFlight) return { ok:true, skipped:true, reason:'operational-command-pending' }
  const body = partial ? { dataset, partial: true } : { dataset }
  if (Array.isArray(settingsChangedKeys)) body.settingsChangedKeys = settingsChangedKeys
  if (closuresBase && typeof closuresBase === 'object' && !Array.isArray(closuresBase)) body.closuresBase = closuresBase
  return staffRequest(endpoint('adminPushData'), {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

// 刪除偵測：上次同步有、現在本機沒有的文件視為「本機已刪」。記進 pendingDeletes——
// 在後端確認刪除之前，applyCloudSnapshot 不會把雲端仍存在的版本復原回本機（修 F-A）。
// 回傳 { 集合: [id...] }（只含有刪除的集合）。正常推送與首拉閘門分支共用這一份邏輯。
//
// 🔴 本機缺資料絕不可當成雲端刪除（日期窗防線）：「基準線有、本機沒有」也可能是窗外修剪後沒能一起落地基準線
// （寫完集合就斷電、或舊版留下的基準線）。所以除了已在待刪的照刪之外：
//   - 候位：只清基準線、不推，舊版留下的待刪也一併放掉（候位走指令 API；後端遇到候位刪除必定整包 409 use-queue-command）。
//   - 顧客：只清基準線、不推（介面沒有刪顧客；窗外修剪最常見）。
//   - 訂位／團單：基準線那份已在日期窗外（且沒被桌位佔用）→ 只清基準線、不推。
//   - 其他（窗內訂位／團單、桌位、旅行社、導遊）照原流程推刪除。
function recordLocalDeletes(ds) {
  const deletedIds = {}
  let win = null
  let ctx = null
  for (const col of DIFF_COLLECTIONS) {
    const cur = indexDocs(col, ds[col])
    const removed = Object.keys(lastSynced[col]).filter(id => {
      if (id in cur) return false
      // 候位一律不經同步刪除（連舊版留下的待刪也放掉）：後端必定整包 409，會卡死這台所有推送。
      if (col === 'waitlist') { delete lastSynced[col][id]; pendingDeletes[col].delete(id); return false }
      if (pendingDeletes[col].has(id)) return true
      if (col === 'customers') { delete lastSynced[col][id]; return false }
      if (col === 'bookings' || col === 'groupReservations') {
        // 從雲端收進來的窗外文件被店員刪掉＝真的刪除，照推。
        if (adoptedIds[col].has(id)) { adoptedIds[col].delete(id); return true }
        // 拉取時被 (a)／(b) 拿掉的（預寫紀錄）＝修剪殘留，只清基準線。
        if (wasPruned(col, id)) { delete lastSynced[col][id]; return false }
        let base = null
        try { base = JSON.parse(lastSynced[col][id]) } catch { base = null }
        if (base && typeof base === 'object') {
          if (!win) {
            win = computeWindow()
            // 佔桌口徑取「目前本機桌」∪「基準線上的桌」：同一輪剛清桌釋出的舊訂位／團單被刪時仍算被佔用 → 照推刪除。
            const baseTables = Object.values(lastSynced.tables || {}).map(v => { try { return JSON.parse(v) } catch { return null } }).filter(Boolean)
            ctx = windowContext(win, { tables: [ds.tables, baseTables] })
          }
          if (!keepDoc(col, base, win, ctx)) { delete lastSynced[col][id]; return false }
        }
      }
      return true
    })
    if (removed.length) {
      deletedIds[col] = removed
      removed.forEach(id => pendingDeletes[col].add(id))
    }
  }
  return deletedIds
}

// P1-2：只推送與雲端不一致的文件（dirty），避免整份覆寫蓋掉其他裝置的變更。
// 後端 adminPushData 本就逐筆 merge-upsert，接受「部分資料集」。
export async function pushChangedData() {
  if (pendingSyncAck) return finishChangedPushAck(pendingSyncAck)
  if (operationalInFlight) return { ok: true, skipped: true, reason: 'operational-command-pending' }
  // 推送閘門：首拉成功前不發請求、不動基準線（lastSynced）。
  if (!cloudPulled) {
    // 已 initialized 的舊裝置（升級後尚未成功拉取，例如開機就離線）：本機刪除仍要記進
    // pendingDeletes，否則回線首拉走 diff-merge 時會把它們從雲端復活（修補前離線刪除本來就受保護）。
    // 全新裝置（未 initialized）基準線是空的，沒有刪除可記。
    if (initialized) {
      recordLocalDeletes(localDataset())
      persistSyncState() // 讓待刪保護撐過重新整理
    } else {
      // 全新裝置寫下「尚未首拉」標記（首拉前整頁重新整理時，restoreSyncStateFromStorage 才不會把
      // 首拉前新建的資料 seed 成已同步）。🔴 多分頁：同裝置另一個分頁可能已經首拉、落地了完整狀態；
      // 這個分頁的記憶體還停在未初始化，不可把它蓋回標記。只有「沒有落地」或「本身就是標記」才寫。
      const persistedNow = loadPersistedSyncState()
      if (!persistedNow || isAwaitingFirstPullMarker(persistedNow)) persistSyncState()
    }
    return awaitingFirstPullResult()
  }
  const ds = localDataset()
  const changed = {}
  let hasChange = false
  for (const col of DIFF_COLLECTIONS) {
    const cur = indexDocs(col, ds[col])
    const list = []
    for (const [id, doc] of Object.entries(cur)) {
      if (lastSynced[col][id] !== stable(doc)) list.push(doc)
    }
    if (list.length) { changed[col] = list; hasChange = true }
  }
  // 刪除偵測：上次同步有、現在本機沒有的文件視為「本機已刪」，請後端一併刪除。
  const deletedIds = recordLocalDeletes(ds)
  if (Object.keys(deletedIds).length) hasChange = true
  const settingsChanged = settingsFingerprint(ds.settings) !== lastSynced.settings
  // 同時告訴後端「相對上次同步基準線改了哪些頂層 key」：訂位專員（settings.closures）後端只套
  // 這裡列出的關閉 key，其餘沿用雲端（避免拿本機可能過時的整份 settings 蓋回雲端）。
  let settingsChangedKeys
  let closuresBase
  if (settingsChanged) {
    changed.settings = ds.settings
    hasChange = true
    const baseSettings = parseSettingsBaseline(lastSynced.settings)
    settingsChangedKeys = changedSettingsKeys(baseSettings || {}, compactDataUrls(ds.settings)) // 基準線已壓縮圖片，兩邊同口徑比
    // 沒有基準線（從未同步過 settings）就不送：後端退回舊行為，不可拿預設值假裝是基準。
    closuresBase = baseSettings?.closures
  }
  if (!hasChange) return { ok: true, skipped: true }
  // 先把「已標記待刪」的狀態落地：萬一接下來的網路請求整頁重新整理／中斷，
  // 待刪保護（F-A）不會因為模組重載而消失。
  persistSyncState()

  const payload = { ...changed }
  if (Object.keys(deletedIds).length) payload.deletedIds = deletedIds
  let result
  try {
    result = await pushCloudData(payload, { partial: true, settingsChangedKeys, closuresBase })
  } catch (err) {
    // 整包沒寫（基準線一律不推進）；候位衝突時記下夾帶的候位，下一次拉取改以雲端為準。
    if (isWaitlistConflictError(err) && changed.waitlist?.length) {
      changed.waitlist.forEach(doc => waitlistConflictIds.add(idOf('waitlist', doc)))
      err.waitlistConflict = true
    }
    // 搶桌（無版本桌被另一台先帶位）：記下後端列出、本機無版本、有持有訂位的被拒桌（不限 status），
    // 下一次拉取改以雲端為準；提示只列這些桌。後端沒帶 tables（不應發生）時退回「這次夾帶的全部無版本持有桌」。
    // 推送當下還沒拉到雲端：提示的處理方式以同步基準線（＝這台上次看到的雲端）近似，拉取時以真正的雲端為準。
    if (isTableStealError(err) && changed.tables?.length) {
      const bookingsById = indexDocs('bookings', ds.bookings)
      const localTables = indexDocs('tables', ds.tables)
      const rejectedTables = Array.isArray(err.tables) && err.tables.length ? new Set(err.tables.map(String)) : null
      const stolenBy = new Map()
      for (const doc of changed.tables) {
        const tableNumber = idOf('tables', doc)
        if (rejectedTables && !rejectedTables.has(tableNumber)) continue
        if (doc.operationalVersion || !hasId(doc.currentBookingId)) continue
        const bookingId = String(doc.currentBookingId)
        tableStealCandidates.set(tableNumber, bookingId)
        stolenBy.set(bookingId, [...(stolenBy.get(bookingId) || []), tableNumber])
      }
      const baselineOf = n => { try { return JSON.parse(lastSynced.tables[n] || 'null') } catch { return null } }
      const steals = []
      for (const [bookingId, stolen] of stolenBy) {
        const booking = bookingsById[bookingId]
        const { kind } = stealOutcome(booking, stolen, localTables, baselineOf)
        for (const tableNumber of stolen) steals.push({ tableNumber, bookingId, name: booking?.name || '', kind })
      }
      if (steals.length) {
        err.tableStealConflict = true
        err.tableSteals = steals
        err.tableStealMessage = describeTableSteals(steals)
      }
    }
    throw err
  }
  if (result?.skipped) return result
  pendingSyncAck = { result, changed, deletedIds, settingsChanged, ds }
  return finishChangedPushAck(pendingSyncAck)
}

function finishChangedPushAck({ result, changed, deletedIds, settingsChanged, ds }) {
  // 推送後推進基準線。
  // 🔴 只有**真的被寫進雲端**的部分才可以推進。被拒的集合若也標記為已同步，
  //    那些本機變更會被當成「已上雲」→ 下一次拉取不再保護它們 → 直接被雲端值覆蓋
  //    → 靜默資料遺失。這是整個部分推送機制最容易寫錯、後果也最嚴重的一步。
  for (const col of ['tables','bookings']) {
    const records=col==='tables'?result.tableUpdates:result.bookingUpdates
    for(const sent of (changed[col] || []).filter(doc=>doc.operationalVersion>0)) {
      const id=idOf(col,sent),record=records?.find(doc=>idOf(col,doc)===id),written=result.writtenVersions?.[col]?.[id]
      if (!record || !Number.isInteger(written) || (record.operationalVersion || 0) < written) {
        pendingSyncAck=null
        const error=new Error('雲端尚未確認桌位版本，請重新整理確認；未將本機操作標記為成功')
        error.status=409;error.code='operational-ack-missing';throw error
      }
    }
  }
  const conflicts = applyOperationalSyncAck(result, changed)
  const rejected = result?.rejected || {}
  const rejectedWrites = new Set(rejected.writes || [])
  const rejectedDeletes = new Set(rejected.deletes || [])
  for (const col of DIFF_COLLECTIONS) {
    if (changed[col] && !rejectedWrites.has(col)) {
      changed[col].forEach(doc => {
        const canonical = (col === 'tables' ? result.tableUpdates : col === 'bookings' ? result.bookingUpdates : [])?.find(record => idOf(col, record) === idOf(col, doc))
        const current = localArrayOf(col).find(record=>idOf(col,record)===idOf(col,doc))
        if (canonical && (current?.operationalVersion || 0) > (canonical.operationalVersion || 0)) return
        lastSynced[col][idOf(col, doc)] = stable(canonical || doc)
      })
    }
    if (deletedIds[col] && !rejectedDeletes.has(col)) {
      deletedIds[col].forEach(id => {
        delete lastSynced[col][id]
        pendingDeletes[col].delete(id)
      })
    }
  }
  for (const item of (result.waitlistUpdates || [])) {
    const sent=(changed.waitlist||[]).find(w=>w.id===item.id)
    const current=readJson(KEYS.waitlist,[]).find(w=>w.id===item.id)
    if (sent && stable(sent)===stable(current)) acceptWaitlistRecord(item)
    else if (current && (current.queueVersion||0)<(item.queueVersion||0)) {
      // 送出期間又有本機動作：僅推進server版本，不蓋掉該動作；下一輪仍保留dirty。
      writeJson(KEYS.waitlist,readJson(KEYS.waitlist,[]).map(w=>w.id===item.id?{...w,queueVersion:item.queueVersion}:w))
      lastSynced.waitlist[item.id]=stable(item)
    }
  }
  if (settingsChanged) {
    // 後端做了休店／關閉三方合併：雲端的 closures＝合併結果（可能含別台同時存的日期），不是本機送出的那份。
    const writtenSettings = applyClosuresMergeResult(ds.settings, result?.closuresMerge)
    if (!rejected.settings) lastSynced.settings = settingsFingerprint(writtenSettings)
    // 部分套用（訂位專員改了關閉設定、同時有不能存的其他 key）：只推進已寫入的 key。
    else if (Array.isArray(result?.settingsApplied) && result.settingsApplied.length) {
      advanceSettingsBaselineKeys(result.settingsApplied, writtenSettings)
    }
  }
  persistSyncState()
  pendingSyncAck = null
  if (conflicts.length) { const error = new Error('另一台已變更桌位或訂位；後續本機操作未套用，請確認最新桌況'); error.status = 409; error.code = 'operational-sync-changed'; throw error }
  return result
}

// 後端回傳的休店／關閉合併結果 → (1) 回傳「實際寫進雲端」的 settings（送出值＋合併後 closures）供推進基準線；
// (2) 把別台同時存的日期 rebase 進本機（推送期間本機若又改了 closures，以「送出值」為 base 再三方合併一次，
//     保留推送後的本機新修改，不會被當成「本機刪掉了別人的日期」）。
// 🔴 只有真的寫進雲端的才可推進基準線：基準線用後端回傳的合併結果，不用本機送出值、也不自己猜。
// 形狀一律走本機正規化（normalizeSettingsShape／saveSettings），與 sync-baseline-keyorder 不變量一致，不會永久 dirty。
// 舊後端（沒有 closuresMerge）→ 原樣回傳送出值（維持舊行為）。
function applyClosuresMergeResult(sentSettings, closuresMerge) {
  const merged = closuresMerge?.closures
  if (!merged || typeof merged !== 'object' || Array.isArray(merged)) return sentSettings
  const current = getSettings()
  const rebased = mergeClosures(sentSettings?.closures, current.closures, merged).merged
  const next = normalizeSettingsShape({ ...current, closures: rebased })
  if (stable(next.closures) !== stable(current.closures)) saveSettings({ closures: next.closures })
  return normalizeSettingsShape({ ...sentSettings, closures: merged })
}

// 使用者主動「放棄被拒的本機變更、改以雲端為準」。
// 這些變更推不上雲（角色無權），若一直留在本機，畫面會長期顯示雲端不存在的假資料。
// 是否放棄由店家決定，所以這裡**只提供能力、不自動執行**。
// 作法：把相關文件的基準線設成目前本機值 → 它們不再被視為待推送 →
// 下一次拉取時 applyCloudSnapshot 不再保護它們，雲端值就會蓋回來（本機新增的則消失）。
export function discardRejectedChanges({ writes = [], deletes = [], settings = false } = {}) {
  const ds = localDataset()
  for (const col of writes) {
    if (!DIFF_COLLECTIONS.includes(col)) continue
    for (const [id, doc] of Object.entries(indexDocs(col, ds[col]))) {
      lastSynced[col][id] = stable(doc)
    }
  }
  for (const col of deletes) {
    if (!DIFF_COLLECTIONS.includes(col)) continue
    // 放棄刪除：移出待刪集合並清掉基準線，讓下一次拉取把文件從雲端帶回來。
    pendingDeletes[col].forEach(id => { delete lastSynced[col][id] })
    pendingDeletes[col].clear()
  }
  if (settings) lastSynced.settings = settingsFingerprint(getSettings())
  persistSyncState()
}

// === 舊資料隨查（PR3 用）：把雲端查回來的單筆文件收進本機 ===
// adoptDoc：只收不改。寫進本機集合、基準線＝這份（＝已同步、不推）。
//   - 本機已有且 dirty（有未推送變更）→ 不覆蓋，回傳本機那份。
//   - 本機正在刪除（待刪）→ 不收，回傳 null。
//   ⚠️ 窗外文件收進來後是「乾淨」的，下一次拉取就會被日期窗修剪（雲端沒回 → 一併清基準線，不會變成刪除）。
//      要長留就得改它（editOutOfWindow）或讓它進窗。
export function adoptDoc(col, doc) {
  if (!DIFF_COLLECTIONS.includes(col)) throw new Error(`adoptDoc: unknown collection ${col}`)
  const id = idOf(col, doc)
  if (!id) return null
  if (pendingDeletes[col].has(id)) return null
  const map = indexDocs(col, localArrayOf(col))
  const local = map[id]
  if (local && lastSynced[col][id] !== stable(local)) return local
  map[id] = doc
  let list = Object.values(map)
  if (col === 'waitlist') list = list.sort(compareWaitlistOrder)
  writeArrayOf(col, list)
  lastSynced[col][id] = stable(doc)
  if (!local) adoptedIds[col].add(id)
  forgetPruned(col, [id])
  persistSyncState()
  return doc
}

// 這份文件是否在本機日期窗內（PR3 判斷「本機查不到是否要向雲端查」用）。
export function isInLocalWindow(col, doc, now = new Date()) {
  const win = computeWindow(now)
  const ds = localDataset()
  return keepDoc(col, doc, win, windowContext(win, { tables: [ds.tables], bookings: ds.bookings, waitlist: ds.waitlist }))
}

// editOutOfWindow：修改一筆窗外（本機原本沒有）的文件。先以雲端查回的版本收進本機並設基準線，
// 再套用修改 → 文件變 dirty → 下一次 pushChangedData 以 upsert 推上去（不會被當成新建或刪除）。
// applyFn(doc)：
//   - 回傳物件（同 id）→ 以它作為本機新版本；
//   - 或在裡面直接呼叫既有 service（例如 customerService.update），service 讀寫的就是剛收進來的這份。
// 回傳本機最終版本（收不進來＝待刪中 → null）。推送確認後，若仍在窗外，會在之後的拉取被修剪。
export function editOutOfWindow(col, fetchedDoc, applyFn) {
  const base = adoptDoc(col, fetchedDoc)
  if (!base) return null
  const id = idOf(col, base)
  const result = typeof applyFn === 'function' ? applyFn(base) : undefined
  if (result && typeof result === 'object' && !Array.isArray(result) && idOf(col, result) === id) {
    const map = indexDocs(col, localArrayOf(col))
    if (stable(map[id]) !== stable(result)) {
      map[id] = result
      let list = Object.values(map)
      if (col === 'waitlist') list = list.sort(compareWaitlistOrder)
      writeArrayOf(col, list)
    }
  }
  return indexDocs(col, localArrayOf(col))[id] || null
}

// 團體預排桌位原子把關（員工端，需帶 Bearer token）。回 { ok, group } 或丟出含 409 的錯誤。
export async function groupReserveTables(group) {
  return staffRequest(endpoint('groupReserveTables'), {
    method: 'POST',
    body: JSON.stringify({ group }),
  })
}

// 上傳站點圖片資產（首頁廣告圖／桌位底圖；需 settings.update）。payload 形狀由 assetService 組，這裡只負責帶員工 token 送出。
export async function adminUploadAsset(payload) {
  return staffRequest(endpoint('adminUploadAsset'), {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  })
}

// 公開讀取網址（後端只回 id 時用來組網址）。
export function siteAssetUrlFor(id) {
  return `${endpoint('siteAsset')}?id=${encodeURIComponent(id)}`
}

// 員工身分查詢（登入流程用）：可帶明確 token（AuthContext 在 BookingContext 注入
// token provider 之前就要呼叫，不能依賴 authHeader 的注入時序）。
export async function staffWhoAmI(token) {
  return requestJson(endpoint('staffWhoAmI'), {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : await authHeader(),
    body: JSON.stringify({}),
  })
}

// 管理員帳號管理（僅店長；後端硬性檢查角色）。payload: { action: 'list'|'upsert'|'remove', email, role, name }
export async function adminManageStaff(payload) {
  return staffRequest(endpoint('adminManageStaff'), {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  })
}

// 匯出稽核紀錄（任何員工可 record 自己的匯出 / list 最近 50 筆）。
// payload: { action: 'record'|'list', type, count, dateFrom, dateTo, filters }
// actor 與 at 由後端決定。record 由 ExportCenter fire-and-forget 呼叫（未部署則靜默失敗、不影響下載）。
export async function adminExportLog(payload) {
  return staffRequest(endpoint('adminExportLog'), {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  })
}

export async function guestGetAvailability(date) {
  return requestJson(endpoint('guestGetAvailability'), {
    method: 'POST',
    body: JSON.stringify({ date }),
  })
}

export async function guestCreateBooking(payload) {
  return requestJson(endpoint('guestCreateBooking'), {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function guestLookupBooking(payload) {
  return requestJson(endpoint('guestLookupBooking'), {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function guestGetBooking(bookingId, token) {
  return requestJson(endpoint('guestGetBooking'), {
    method: 'POST',
    body: JSON.stringify({ bookingId, token }),
  })
}

export async function guestUpdateBooking(bookingId, token, patch) {
  return requestJson(endpoint('guestUpdateBooking'), {
    method: 'POST',
    body: JSON.stringify({ bookingId, token, patch }),
  })
}

export async function guestCancelBooking(bookingId, token, reason) {
  return requestJson(endpoint('guestCancelBooking'), {
    method: 'POST',
    body: JSON.stringify({ bookingId, token, reason }),
  })
}

// 操作型API不進整份資料同步；只有server確認的單筆回應才能接受。
export async function operationalRequest(name, command = null) {
  return staffRequest(endpoint(name), {method:command?'POST':'GET',...(command?{body:JSON.stringify(command)}:{})})
}
export function acceptWaitlistRecord(item) {
  const list=readJson(KEYS.waitlist,[])
  const previous=list.find(w=>w.id===item.id)
  if ((previous?.queueVersion||0)>(item.queueVersion||0)) return
  const next=list.filter(w=>w.id!==item.id);next.push(item)
  next.sort(compareWaitlistOrder)
  writeJson(KEYS.waitlist,next)
  lastSynced.waitlist[item.id]=stable(item)
  persistSyncState()
}

// Prevent an older poll from undoing an acknowledged command; commands do not enter generic dirty sync.
export function beginWaitlistCommand() { operationalInFlight += 1; operationalGeneration += 1 }
export function endWaitlistCommand() { operationalInFlight = Math.max(0, operationalInFlight - 1); operationalGeneration += 1 }
export function acceptWaitlistCommandResult(result) {
  if (!result?.item?.id) throw new Error('invalid-command-response')
  operationalGeneration += 1
  // Reject an older replay as a whole, rather than accepting just its tables/bookings.
  const previous = localArrayOf('waitlist').find(w => w.id === result.item.id)
  if ((previous?.queueVersion || 0) > (result.item.queueVersion || 0)) return
  const updates = { waitlist: [result.item], bookings: result.bookings || [], tables: result.tables || [] }
  const staged = {}
  for (const [col, records] of Object.entries(updates)) {
    const merged = indexDocs(col, localArrayOf(col))
    for (const record of records) {
      const id = idOf(col, record)
      if ((merged[id]?.operationalVersion || 0) > (record.operationalVersion || 0)) continue
      merged[id] = record
    }
    if (col === 'bookings') for (const id of (result.deletedBookingIds || [])) delete merged[id]
    staged[col] = merged
  }
  const before = Object.fromEntries(Object.keys(staged).map(col => [col, localStore.getItem(KEYS[col])]))
  try {
    for (const [col, merged] of Object.entries(staged)) writeArrayOf(col, Object.values(merged))
  } catch (error) {
    // Keep the durable command pending; no sync baseline is advanced on a partial local write.
    for (const [col, raw] of Object.entries(before)) {
      try { if (raw === null) localStore.removeItem(KEYS[col]); else localStore.setItem(KEYS[col], raw) } catch { syncPersistDegraded = true }
    }
    throw error
  }
  for (const [col, records] of Object.entries(updates)) {
    for (const record of records) {
      const id = idOf(col, record)
      lastSynced[col][id] = stable(staged[col][id])
      pendingDeletes[col].delete(id)
    }
  }
  for (const id of (result.deletedBookingIds || [])) { delete lastSynced.bookings[id]; pendingDeletes.bookings.delete(id) }
  persistSyncState()
}

function applyOperationalSyncAck(result, changed) {
  const conflicts = []
  const staged = {}
  for (const [col, records, deleted] of [['tables',result.tableUpdates,result.deletedTableIds],['bookings',result.bookingUpdates,result.deletedBookingIds]]) {
    if (!Array.isArray(records) && !Array.isArray(deleted)) continue
    const merged = indexDocs(col, localArrayOf(col))
    const critical = operationalCriticalFields(col)
    for (const canonical of (records || [])) {
      const id = idOf(col, canonical), current = merged[id], sent = (changed[col] || []).find(doc=>idOf(col,doc)===id)
      // A locally deleted record stays deleted; next diff can explicitly request deletion.
      if (!current && sent) continue
      if ((current?.operationalVersion || 0) > (canonical.operationalVersion || 0)) continue
      const next = { ...canonical }
      if (sent && current) {
        const writtenVersion = result.writtenVersions?.[col]?.[id]
        const ahead = writtenVersion !== undefined && (canonical.operationalVersion || 0) > writtenVersion
        const authorityChanged = ahead || critical.some(key=>stable(canonical[key] ?? null)!==stable(sent[key] ?? null))
        const criticalDirty = critical.some(key=>stable(current[key] ?? null)!==stable(sent[key] ?? null))
        if (authorityChanged && criticalDirty) conflicts.push({col,id})
        for (const key of new Set([...Object.keys(sent),...Object.keys(current)])) {
          if (['operationalVersion','waitlistId','waitlistCommandId','manageToken'].includes(key)) continue
          if (authorityChanged && critical.includes(key)) continue
          if (stable(current[key]) !== stable(sent[key])) {
            if (Object.hasOwn(current,key)) next[key] = current[key]
            else delete next[key]
          }
        }
      }
      merged[id] = next
    }
    for (const id of (deleted || [])) { if (!(localArrayOf(col).some(doc=>idOf(col,doc)===id))) delete merged[id] }
    staged[col] = merged
  }
  const before = Object.fromEntries(Object.keys(staged).map(col=>[col,localStore.getItem(KEYS[col])]))
  try { for (const [col,merged] of Object.entries(staged)) writeArrayOf(col,Object.values(merged)) }
  catch (error) {
    for (const [col,raw] of Object.entries(before)) { try { if(raw===null)localStore.removeItem(KEYS[col]);else localStore.setItem(KEYS[col],raw) } catch {syncPersistDegraded=true} }
    throw error
  }
  if (Object.keys(staged).length) operationalGeneration += 1
  return conflicts
}

function operationalCriticalFields(col) {
  return col==='tables'?['status','currentBookingId','currentRef','seatedAt','waitlistId']:['status','assignedTableId','extraTableIds','actualArrivalTime']
}

// === 舊資料隨查（PR3）：adminQueryData 薄包裝 ===
// kind：bookingsByPhone｜bookingById｜bookingsByRange｜groupsByRange｜customerByPhone｜customersPage｜customerStats
// 回 { ok, kind, ... }；失敗丟出含 status／code 的錯誤（同 staffRequest），由呼叫端顯示，不可吞成空清單。
// 只讀不寫：查回來的文件不會自動進本機（要收進本機用 adoptDoc／editOutOfWindow）。
export function hasAuthTokenProvider() {
  return !!_tokenProvider
}
export async function queryData(kind, params = {}) {
  // 沒有登入憑證來源（本機模擬登入、測試）就不送：查詢一定要帶員工 token，不可送出匿名請求。
  if (!_tokenProvider) {
    const e = new Error('登入憑證暫時取不到（網路未就緒），稍後自動重試')
    e.code = 'auth-token-unavailable'
    throw e
  }
  return staffRequest(endpoint('adminQueryData'), {
    method: 'POST',
    body: JSON.stringify({ ...(params || {}), kind }),
  })
}
