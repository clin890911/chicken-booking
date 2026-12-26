// 本機同步「日期窗」：每台裝置只在 localStorage 留近期資料（iPad Safari localStorage 只有 ~5MB）。
//
// 與後端 functions/lib/syncWindow.js 成對（tests/services/syncWindow.test.js 有 parity 測試）：
// 🔴 伺服器回傳的集合必須是這裡 keepDoc 的「子集合」——伺服器回了、前端卻修剪掉，
//    下一次拉取又收進來、再修剪，來回跳動。所以這裡每一條判準都只能比後端「更寬」，不可更窄。
// 🔴 keepDoc 只決定「乾淨（已與雲端一致）的文件要不要留在本機」；窗外文件被修剪絕不是雲端刪除
//    （cloudDataService.recordLocalDeletes 有對應防線）。

// 各集合往前保留幾天（未來的一律保留）。
export const SYNC_WINDOW_DAYS = {
  bookings: 14,
  waitlist: 7,
  groupReservations: 90,
  customers: 90,
}

// 近期／未來訂位與候位引用到的顧客要留在本機。後端用「昨天起」；前端多抓一天容忍裝置與伺服器
// 時鐘在午夜前後的差距（只會更寬，不違反子集合規則）。
const REFERENCED_PHONE_LOOKBACK_DAYS = 2

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

// 店家時區（台灣，UTC+8、無日光節約）的日期 YYYY-MM-DD，不受裝置時區影響。
export function taipeiDateStr(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

export function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}

// 台灣某日 00:00 的 ISO（UTC Z），與後端 taipeiMidnightIso 同一個字串，可直接與 takenAt/updatedAt 字串比較。
export function taipeiMidnightIso(date) {
  return new Date(`${date}T00:00:00+08:00`).toISOString()
}

export function phoneDigits(value) {
  return String(value || '').replace(/\D/g, '')
}

// 以「今天」（台灣日）算各集合的窗口起點。
export function computeWindow(now = new Date()) {
  const today = taipeiDateStr(now)
  return {
    today,
    bookings: addDays(today, -SYNC_WINDOW_DAYS.bookings),
    waitlist: addDays(today, -SYNC_WINDOW_DAYS.waitlist),
    groupReservations: addDays(today, -SYNC_WINDOW_DAYS.groupReservations),
    customers: addDays(today, -SYNC_WINDOW_DAYS.customers),
  }
}

// adminPullData 的 query string 參數（後端 WINDOW_PARAMS 的參數名）。
export function windowQueryParams(win) {
  return {
    bookingsSince: win.bookings,
    waitlistSince: win.waitlist,
    groupsSince: win.groupReservations,
    customersSince: win.customers,
  }
}

export function windowQueryString(win) {
  return Object.entries(windowQueryParams(win))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')
}

// 桌位正在佔用的訂位／團單 id（與後端 tablePins 同口徑：currentBookingId、currentRef.groupId）。
export function tablePins(...tableLists) {
  const bookingIds = new Set()
  const groupIds = new Set()
  for (const tables of tableLists) {
    for (const t of Array.isArray(tables) ? tables : []) {
      if (!t || typeof t !== 'object') continue
      const b = t.currentBookingId == null ? '' : String(t.currentBookingId).trim()
      if (b) bookingIds.add(b)
      const g = t.currentRef && typeof t.currentRef === 'object' && t.currentRef.groupId != null ? String(t.currentRef.groupId).trim() : ''
      if (g) groupIds.add(g)
    }
  }
  return { bookingIds, groupIds }
}

// 時間字串是否在 sinceDate（台灣日 00:00）之後。先比字串（＝後端 Firestore 字串比較的口徑，保證子集合），
// 再以解析後的時間補判（格式不同的舊資料只會被多留，不會被多修）。
function atOrAfter(value, sinceDate) {
  if (typeof value !== 'string' || !value) return false
  const iso = taipeiMidnightIso(sinceDate)
  if (value >= iso) return true
  const t = Date.parse(value)
  return Number.isFinite(t) && t >= Date.parse(iso)
}

// 近期／未來訂位與候位引用到的電話（純數字）。
export function referencedPhones(bookings = [], waitlist = [], win) {
  const since = addDays(win.today, -REFERENCED_PHONE_LOOKBACK_DAYS)
  const phones = new Set()
  for (const b of Array.isArray(bookings) ? bookings : []) {
    if (!b) continue
    // 沒有合法日期的訂位也算（寬鬆＝只會多留顧客）
    if (typeof b.date === 'string' && DATE_RE.test(b.date) && b.date < since) continue
    const d = phoneDigits(b.phone)
    if (d) phones.add(d)
  }
  for (const w of Array.isArray(waitlist) ? waitlist : []) {
    if (!w) continue
    if (typeof w.takenAt === 'string' && w.takenAt && !atOrAfter(w.takenAt, since)) continue
    const d = phoneDigits(w.phone)
    if (d) phones.add(d)
  }
  return phones
}

// 黑名單、VIP（vipTier 有值且不是 'none'；missing/null/'' 一律視為 none）——與後端 isPinnedCustomer 同口徑。
export function isPinnedCustomer(c) {
  if (!c || typeof c !== 'object') return false
  return c.blacklisted === true || (typeof c.vipTier === 'string' && c.vipTier !== '' && c.vipTier !== 'none')
}

// 這份（乾淨的）文件要不要留在本機。
// ctx: { pinnedBookings:Set, pinnedGroups:Set, phones:Set }（缺的視為空集合）。
// 欄位缺失／格式不明一律保留（寬鬆＝只會多留，不會誤修剪；後端有窗口時本來就不會回這種文件）。
export function keepDoc(col, doc, win, ctx = {}) {
  if (!doc || typeof doc !== 'object' || !win) return true
  const id = doc.id == null ? '' : String(doc.id)
  switch (col) {
    case 'bookings': {
      if (ctx.pinnedBookings?.has(id)) return true
      if (typeof doc.date !== 'string' || !DATE_RE.test(doc.date)) return true
      return doc.date >= win.bookings
    }
    case 'groupReservations': {
      if (ctx.pinnedGroups?.has(id)) return true
      if (typeof doc.date !== 'string' || !DATE_RE.test(doc.date)) return true
      return doc.date >= win.groupReservations
    }
    case 'waitlist': {
      if (typeof doc.takenAt !== 'string' || !doc.takenAt || !Number.isFinite(Date.parse(doc.takenAt))) {
        // 沒有 takenAt：退而看 date（候位日）；都沒有就保留
        if (typeof doc.date === 'string' && DATE_RE.test(doc.date)) return doc.date >= win.waitlist
        return true
      }
      return atOrAfter(doc.takenAt, win.waitlist)
    }
    case 'customers': {
      if (isPinnedCustomer(doc)) return true
      if (ctx.phones?.has(phoneDigits(doc.phone))) return true
      if (atOrAfter(doc.updatedAt, win.customers)) return true
      // 沒有 updatedAt 的舊顧客：以最後來訪／建立時間判斷（只會比後端寬）
      if (typeof doc.updatedAt !== 'string' || !doc.updatedAt) {
        if (atOrAfter(doc.lastVisit, win.customers) || atOrAfter(doc.createdAt, win.customers)) return true
        return !doc.lastVisit && !doc.createdAt
      }
      return false
    }
    default:
      return true
  }
}

export const WINDOWED_COLLECTIONS = ['bookings', 'waitlist', 'customers', 'groupReservations']
