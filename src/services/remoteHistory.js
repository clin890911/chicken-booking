// 舊資料隨查（PR3）：本機只留日期窗（見 utils/syncWindow），窗外的歷史用到才向雲端 adminQueryData 查。
// 這裡只做「查＋快取＋合併」純邏輯；畫面狀態（載入中／失敗）在 hooks/useCloudHistory 與各畫面。
// 🔴 查詢失敗一律丟出（呼叫端顯示明確訊息），絕不回空清單假裝「沒有資料」。
import { queryData, adoptDoc } from './cloudDataService'
import { getByPhone } from './customerService'
import { computeWindow, addDays } from '../utils/syncWindow'

// 電話只留數字（與 customerService.normalize 同口徑）
const normalize = v => String(v || '').replace(/\D/g, '')

// 單次範圍查詢上限（與後端 QUERY_LIMITS.rangeDays 一致）。
export const RANGE_MAX_DAYS = 400
// 「載入全部歷史」最早查到哪天：系統 2026-06 上線（上線前測試資料已清），留寬一點。
export const HISTORY_EPOCH = '2025-01-01'
// 電話滿幾碼才向雲端查（與後端 validPhone 下限一致；不足代表還在打字）。
export const REMOTE_PHONE_MIN_DIGITS = 8

const CACHE_TTL_MS = 60_000
const cache = new Map() // key → { at, promise }

function cached(key, fn, ttl = CACHE_TTL_MS) {
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < ttl) return hit.promise
  const promise = fn().catch(err => { cache.delete(key); throw err }) // 失敗不快取，下次重試會真的再查
  cache.set(key, { at: Date.now(), promise })
  return promise
}

// 丟掉某個快取（key 前綴相符的全部）：重試／編輯後要拿最新版時用。
export function invalidateRemote(prefix) {
  for (const k of [...cache.keys()]) if (k.startsWith(prefix)) cache.delete(k)
}

export function clearRemoteHistoryCache() {
  cache.clear()
  fetchedCustomers.clear()
}

// 查詢錯誤 → 給店員看的繁中訊息。
export function queryErrorMessage(err) {
  const code = err?.code || err?.message || ''
  if (err?.status === 403 || code === 'permission-denied') return '這個帳號沒有查詢雲端紀錄的權限'
  if (err?.status === 404) return '雲端查詢功能尚未啟用（後端未部署）'
  if (code === 'timeout' || code === 'auth-token-unavailable' || !err?.status) return '連不上雲端（網路中斷？），稍後再試'
  return `雲端查詢失敗（${code || err?.status}）`
}

// 依 id 合併：本機優先（本機可能有尚未推送的修改），雲端補上本機沒有的。回傳新陣列（未排序）。
export function mergeById(local = [], remote = [], idKey = 'id') {
  const map = new Map()
  for (const d of remote || []) { const id = d?.[idKey]; if (id != null && id !== '') map.set(String(id), d) }
  for (const d of local || []) { const id = d?.[idKey]; if (id != null && id !== '') map.set(String(id), d) }
  return [...map.values()]
}

// === 顧客 ===
// 雲端查回、本機沒有的顧客檔：建立訂位當下要先收進本機，customerService.upsert 才會「更新既有顧客」
// 而不是另建一份空白顧客檔（空白那份推上去會蓋掉雲端的黑名單／備註／過敏）。
// adoptDoc 收進來的乾淨文件約 5 秒後會被日期窗修剪，所以查到時先放這裡，真正要寫時才收。
const fetchedCustomers = new Map() // 純數字電話 → 雲端顧客檔

function normalizeCustomerDoc(doc) {
  if (!doc || typeof doc !== 'object') return null
  const phone = normalize(doc.phone || doc.id)
  return phone ? { ...doc, phone } : null
}

export function rememberFetchedCustomer(doc) {
  const c = normalizeCustomerDoc(doc)
  if (c) fetchedCustomers.set(c.phone, c)
  return c
}

export function getFetchedCustomer(phone) {
  return fetchedCustomers.get(normalize(phone)) || null
}

// 建立訂位前呼叫：本機沒有這支電話、但先前從雲端查到過 → 收進本機（基準線＝雲端版）。
// 回傳本機現在的顧客檔（或 null＝本機有／沒查過，什麼都不做）。
export function adoptFetchedCustomer(phone) {
  const key = normalize(phone)
  if (!key || getByPhone(key)) return null
  const doc = fetchedCustomers.get(key)
  if (!doc) return null
  return adoptDoc('customers', doc)
}

export async function fetchCustomerByPhone(phone) {
  const key = normalize(phone)
  if (key.length < REMOTE_PHONE_MIN_DIGITS) return null
  return cached(`customerByPhone:${key}`, async () => {
    const res = await queryData('customerByPhone', { phone: key })
    return res?.item ? rememberFetchedCustomer(res.item) : null
  })
}

export async function fetchCustomersPage({ limit = 50, cursor = null, filter = null } = {}) {
  const res = await queryData('customersPage', { limit, ...(cursor ? { cursor } : {}), ...(filter ? { filter } : {}) })
  const items = (res?.items || []).map(normalizeCustomerDoc).filter(Boolean)
  return { items, nextCursor: res?.nextCursor || null, truncated: !!res?.truncated }
}

export async function fetchCustomerStats() {
  return cached('customerStats', async () => {
    const res = await queryData('customerStats')
    return res?.stats || null
  })
}

// === 訂位 ===
export async function fetchBookingsByPhone(phone) {
  const key = normalize(phone)
  if (key.length < REMOTE_PHONE_MIN_DIGITS) return { items: [], truncated: false }
  return cached(`bookingsByPhone:${key}`, async () => {
    const res = await queryData('bookingsByPhone', { phone: key })
    return { items: res?.items || [], truncated: !!res?.truncated }
  })
}

export async function fetchBookingById(id) {
  const key = String(id || '').trim()
  if (!key) return null
  const res = await queryData('bookingById', { id: key })
  return res?.item || null
}

// 把 [from, to] 切成每段 ≤ RANGE_MAX_DAYS 天。
export function splitRange(from, to, maxDays = RANGE_MAX_DAYS) {
  const out = []
  if (!from || !to || from > to) return out
  let start = from
  while (start <= to) {
    const end = addDays(start, maxDays - 1)
    out.push({ from: start, to: end < to ? end : to })
    start = addDays(end, 1)
  }
  return out
}

async function fetchRange(kind, from, to, { ttl } = {}) {
  const parts = splitRange(from, to)
  const results = await Promise.all(parts.map(p =>
    cached(`${kind}:${p.from}:${p.to}`, async () => {
      const res = await queryData(kind, { from: p.from, to: p.to })
      return { items: res?.items || [], truncated: !!res?.truncated }
    }, ttl)))
  return {
    items: results.flatMap(r => r.items),
    truncated: results.some(r => r.truncated),
  }
}

export const fetchBookingsRange = (from, to, opts) => fetchRange('bookingsByRange', from, to, opts)
export const fetchGroupsRange = (from, to, opts) => fetchRange('groupsByRange', from, to, opts)

// === 匯出：哪段日期要向雲端查 ===
// type：'bookings'｜'groups'；dateFrom/dateTo 可為空字串（＝不限）。
// 回 null（本機資料已完整涵蓋）或 { kind, from, to, capped }：
//   - 本機窗口起點（bookings 今天−14、groups 今天−90）之前的部分才查雲端；
//   - 「不限」（沒有起日）改成最多回溯 RANGE_MAX_DAYS 天（capped=true，畫面要提示）。
export function exportRemotePlan({ type, dateFrom, dateTo, now = new Date() }) {
  const win = computeWindow(now)
  const kind = type === 'groups' ? 'groupsByRange' : 'bookingsByRange'
  const winStart = type === 'groups' ? win.groupReservations : win.bookings
  const lastRemoteDay = addDays(winStart, -1)
  const capped = !dateFrom
  const from = dateFrom || addDays(win.today, -(RANGE_MAX_DAYS - 1))
  if (from >= winStart) return null
  const to = dateTo && dateTo < lastRemoteDay ? dateTo : lastRemoteDay
  if (to < from) return null
  return { kind, from, to, capped }
}

// === 月曆：某月是否在本機窗外（整月或部分） ===
// month：'YYYY-MM'。回 { bookings: {from,to}|null, groups: {from,to}|null }：要向雲端查的日期段（該月落在本機窗口之前的部分）。
export function monthRemotePlan(month, now = new Date()) {
  const win = computeWindow(now)
  const [y, m] = month.split('-').map(Number)
  const from = `${month}-01`
  const to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
  // 只查「窗口之前」那一段：窗內（含未來）本機本來就有，整月重查會多讀上千筆、還把本機剛刪／別台剛建的顯示成唯讀卡。
  const clip = start => {
    const last = addDays(start, -1)
    const end = to < last ? to : last
    return from <= end ? { from, to: end } : null
  }
  return {
    bookings: clip(win.bookings),
    groups: clip(win.groupReservations),
  }
}
