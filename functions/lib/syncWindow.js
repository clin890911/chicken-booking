// adminPullData 的「日期窗」：讓新前端只拉近期資料（iPad Safari localStorage 只有 ~5MB）。
// 純函式＋一支注入 db 的載入器，不碰 firebase-functions runtime，供根目錄 Vitest 直接測。
//
// 🔴 相容鐵律：沒帶任何窗口參數（舊前端）＝與改版前逐字相同的行為——每個集合 listCollection 全回。
//    任何參數不合法＝視同該參數沒帶（該集合全回），絕不因為格式錯就少回資料。
// 🔴 伺服器回傳的集合必須是前端 keepDoc 的子集合（前端 src/utils/syncWindow.js 成對），否則前端
//    每次拉取「收進來又修剪掉」來回跳動。被桌位佔著的訂位／團單永遠回傳（前端 keepDoc 也保留）。

// 參數名 → 集合。前端以 GET query string 傳（adminPullData 只接受 GET）。
export const WINDOW_PARAMS = {
  bookingsSince: 'bookings',
  waitlistSince: 'waitlist',
  groupsSince: 'groupReservations',
  customersSince: 'customers',
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

// 合法 YYYY-MM-DD（真實存在的日曆日、年份 2000–2100）才回字串，否則 null。
export function parseDateParam(value) {
  if (typeof value !== 'string') return null
  const s = value.trim()
  if (!DATE_RE.test(s)) return null
  const [y, m, d] = s.split('-').map(Number)
  if (y < 2000 || y > 2100) return null
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null
  return s
}

// 由 req.query（主要）或 req.body（備援）解析窗口；每個鍵各自獨立，不合法視同未帶。
export function parseWindowParams(query, body) {
  const q = query && typeof query === 'object' ? query : {}
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
  const out = {}
  for (const key of Object.keys(WINDOW_PARAMS)) {
    out[key] = parseDateParam(q[key] !== undefined ? q[key] : b[key])
  }
  return out
}

export function hasAnyWindow(win) {
  return !!win && Object.keys(WINDOW_PARAMS).some(k => !!win[k])
}

// 台灣（UTC+8、無日光節約）某日 00:00 的 ISO 字串（UTC Z 形式，與 takenAt/updatedAt 同格式可直接字串比較）。
export function taipeiMidnightIso(date) {
  return new Date(`${date}T00:00:00+08:00`).toISOString()
}

// 店家時區的「今天」YYYY-MM-DD（Cloud Functions 以 UTC 執行）。
export function taipeiDateStr(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

export function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + n))
  return dt.toISOString().slice(0, 10)
}

function validDocId(id) {
  const s = id == null ? '' : String(id).trim()
  return s && !s.includes('/') && s.length <= 1500 ? s : ''
}

// 桌位正在佔用的訂位／團單（散客 currentBookingId；團體 currentRef.groupId）。
// 併桌的副桌（booking.extraTableIds）每張桌也寫同一個 currentBookingId，故不必另讀 extraTableIds。
export function tablePins(tables = []) {
  const bookingIds = new Set()
  const groupIds = new Set()
  for (const t of Array.isArray(tables) ? tables : []) {
    if (!t || typeof t !== 'object') continue
    const b = validDocId(t.currentBookingId)
    if (b) bookingIds.add(b)
    const g = t.currentRef && typeof t.currentRef === 'object' ? validDocId(t.currentRef.groupId) : ''
    if (g) groupIds.add(g)
  }
  return { bookingIds, groupIds }
}

export function phoneDigits(value) {
  return String(value || '').replace(/\D/g, '')
}

// sinceDate（含）之後的訂位與候位引用到的電話（純數字＝customers 文件 id）。
export function referencedPhones(bookings = [], waitlist = [], sinceDate) {
  const phones = new Set()
  const sinceIso = sinceDate ? taipeiMidnightIso(sinceDate) : ''
  for (const b of Array.isArray(bookings) ? bookings : []) {
    if (!b || (sinceDate && !(typeof b.date === 'string' && b.date >= sinceDate))) continue
    const d = phoneDigits(b.phone)
    if (d) phones.add(d)
  }
  for (const w of Array.isArray(waitlist) ? waitlist : []) {
    if (!w || (sinceIso && !(typeof w.takenAt === 'string' && w.takenAt >= sinceIso))) continue
    const d = phoneDigits(w.phone)
    if (d) phones.add(d)
  }
  return phones
}

// 不論多久沒來都要留在本機的顧客：黑名單、VIP（vipTier 有值且不是 'none'）。
// 前端 keepDoc 必須至少保留這些（missing/null/'' vipTier 一律視為 none）。
export function isPinnedCustomer(c) {
  if (!c || typeof c !== 'object') return false
  return c.blacklisted === true || (typeof c.vipTier === 'string' && c.vipTier !== '' && c.vipTier !== 'none')
}

// 每個集合的讀取計畫。沒窗口＝{ mode:'all' }＝原本的 listCollection。
export function buildPullPlan(win, names) {
  const plan = {}
  for (const name of names) plan[name] = { mode: 'all' }
  if (!win) return plan
  if (win.bookingsSince && plan.bookings) plan.bookings = { mode: 'since', field: 'date', value: win.bookingsSince }
  if (win.groupsSince && plan.groupReservations) plan.groupReservations = { mode: 'since', field: 'date', value: win.groupsSince }
  if (win.waitlistSince && plan.waitlist) plan.waitlist = { mode: 'since', field: 'takenAt', value: taipeiMidnightIso(win.waitlistSince) }
  if (win.customersSince && plan.customers) plan.customers = { mode: 'customers', updatedSince: taipeiMidnightIso(win.customersSince) }
  return plan
}

const byId = (a, b) => String(a.id).localeCompare(String(b.id))
const docsToList = docs => docs.map(doc => ({ id: doc.id, ...doc.data() }))

async function getAllByIds(db, name, ids) {
  const out = []
  const list = [...ids].map(validDocId).filter(Boolean)
  for (let i = 0; i < list.length; i += 300) {
    const refs = list.slice(i, i + 300).map(id => db.collection(name).doc(id))
    const snaps = await db.getAll(...refs)
    for (const snap of snaps) if (snap.exists) out.push({ id: snap.id, ...snap.data() })
  }
  return out
}

// 依計畫讀取同步集合，回傳 { [name]: docs[] }（id 欄位形狀與 listCollection 相同）。
// 沒窗口時每個集合都只呼叫 listCollection(name)——與改版前完全相同的路徑。
// opts.skipCustomers：廚房角色反正回 []，有窗口時不必花讀取（沒窗口時維持舊行為照讀，由呼叫端清空）。
export async function loadSyncCollections({ db, names, win, listCollection, now = new Date(), skipCustomers = false }) {
  const plan = buildPullPlan(win, names)
  const out = {}
  const customersPlan = plan.customers
  await Promise.all(names.map(async name => {
    const p = plan[name]
    if (p.mode === 'all') {
      out[name] = await listCollection(name)
    } else if (p.mode === 'since') {
      const snap = await db.collection(name).where(p.field, '>=', p.value).get()
      out[name] = docsToList(snap.docs)
    }
  }))

  // 被桌位佔用的訂位／團單：不論日期一律回傳（入座中的舊訂位、跨日未結的團）。
  if (plan.bookings?.mode === 'since' || plan.groupReservations?.mode === 'since') {
    const pins = tablePins(out.tables || [])
    const fill = async (name) => {
      if (plan[name]?.mode !== 'since') return
      const have = new Set((out[name] || []).map(d => String(d.id)))
      const ids = name === 'bookings' ? pins.bookingIds : pins.groupIds
      const missing = [...ids].filter(id => !have.has(id))
      if (!missing.length) return
      out[name] = out[name].concat(await getAllByIds(db, name, missing))
    }
    await Promise.all([fill('bookings'), fill('groupReservations')])
    if (plan.groupReservations?.mode === 'since') out.groupReservations.sort(byId)
  }

  if (customersPlan?.mode === 'customers') {
    if (skipCustomers) {
      out.customers = []
    } else {
      const col = db.collection('customers')
      const [updated, blacklisted, vip] = await Promise.all([
        col.where('updatedAt', '>=', customersPlan.updatedSince).get(),
        col.where('blacklisted', '==', true).get(),
        col.where('vipTier', '!=', 'none').get(),
      ])
      const map = new Map()
      for (const d of docsToList(updated.docs)) map.set(String(d.id), d)
      for (const d of docsToList(blacklisted.docs)) map.set(String(d.id), d)
      for (const d of docsToList(vip.docs)) if (isPinnedCustomer(d)) map.set(String(d.id), d)
      // 近期／未來訂位與候位引用到的顧客（昨天起）：帶檔、回頭客徽章、黑名單提示都要用到。
      const since = addDays(taipeiDateStr(now), -1)
      const phones = referencedPhones(out.bookings || [], out.waitlist || [], since)
      const missing = [...phones].filter(p => !map.has(p))
      for (const d of await getAllByIds(db, 'customers', missing)) map.set(String(d.id), d)
      out.customers = [...map.values()].sort(byId)
    }
  }
  return out
}
