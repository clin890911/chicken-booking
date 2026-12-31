// === 每週預設關閉場次（closures.weeklySeatings）＋單日覆寫開放（closures.openSeatings）===
// 店主需求（2026-10）：「每週六、日預設關閉午餐第二批」不必每天點；單一日期仍可手動「本日開放」。
//   weeklySeatings = { '0'..'6': [seatingId] }（key＝星期幾，0＝週日，與 JS getDay 相同）
//   openSeatings   = { 'YYYY-MM-DD': [seatingId] }（只抵銷每週預設，不抵銷 closedSeatings 明細）
// 有效關閉場次(date) = (closedSeatings[date] ∪ weeklySeatings[dow(date)]) − openSeatings[date]
// 語意與 closedSeatings 相同：只停線上客人新訂位；公休 closedDates 不受影響。
// ★ 後端 functions/index.js closureDayOfWeekServer / effectiveClosedSeatingsServer 必須同邏輯。

export const WEEKDAY_LABELS = ['日', '一', '二', '三', '四', '五', '六']
// UI 顯示順序：週一 … 週日（店家習慣）
export const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0]

// 由 'YYYY-MM-DD' 字串算星期幾（0＝週日）。一律用 UTC 計算，不受裝置/伺服器時區影響。
export function closureDayOfWeek(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''))
  if (!m) return null
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay()
}

const idList = (v) => (Array.isArray(v) ? v.map(String) : [])

// === 平日最後訂位時間（settings.weekdayLastSlot）===
// 店主需求（2026-12）：平日（週一～週五）最後訂位到 18:30，假日照營業結束時間（closeTime）。
// 'HH:MM'＝平日晚於此時段的抵達時段對線上客人關閉；''＝不設限。雲端沒有這個 key 時預設 '18:30'。
// ★ 後端 functions/index.js normalizeWeekdayLastSlotServer / isAfterWeekdayLastSlotServer 必須同邏輯。
export const DEFAULT_WEEKDAY_LAST_SLOT = '18:30'

export function normalizeWeekdayLastSlot(value) {
  if (value === undefined || value === null) return DEFAULT_WEEKDAY_LAST_SLOT
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value).trim())
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return ''
  return `${String(Number(m[1])).padStart(2, '0')}:${m[2]}`
}

const hhmm = (t) => { const [h, m] = String(t || '').split(':').map(Number); return (h || 0) * 60 + (m || 0) }
export const isWeekday = (date) => { const d = closureDayOfWeek(date); return d !== null && d >= 1 && d <= 5 }

// 該日某抵達時段是否晚於平日最後訂位時間（假日、未設定一律 false）。
export function isAfterWeekdayLastSlot(settings, date, timeSlot) {
  const last = settings?.weekdayLastSlot
  if (!last || !isWeekday(date)) return false
  return hhmm(timeSlot) > hhmm(last)
}

// 該日線上客人的最後可訂抵達時段（平日取 closeTime 與 weekdayLastSlot 較早者）。
export function lastBookableSlotFor(settings, date) {
  const close = settings?.closeTime
  const last = settings?.weekdayLastSlot
  if (!last || !isWeekday(date)) return close
  return !close || hhmm(last) < hhmm(close) ? last : close
}

// 該日因「每週預設」而關閉的場次 id（未扣除單日覆寫）。
export function weeklyClosedSeatingIds(closures, date) {
  const dow = closureDayOfWeek(date)
  if (dow === null) return []
  return idList(closures?.weeklySeatings?.[String(dow)])
}

// 該日被覆寫為「本日開放」的場次 id。
export function openSeatingIdsOn(closures, date) {
  return idList(closures?.openSeatings?.[date])
}

// 該日實際關閉的場次 id（明細 ∪ 每週預設 − 單日開放；明細不受單日開放影響）。
export function effectiveClosedSeatings(closures, date) {
  const explicit = idList(closures?.closedSeatings?.[date])
  const open = new Set(openSeatingIdsOn(closures, date))
  const weekly = weeklyClosedSeatingIds(closures, date).filter(id => !open.has(id))
  return [...new Set([...explicit, ...weekly])]
}

// 每週規則的人話摘要：同一組星期的場次合併成一行，例：['每週六、日：午餐第二批']。
export function describeWeeklyClosures(closures, seatings = []) {
  const ws = closures?.weeklySeatings || {}
  const daysBySeating = new Map()
  for (const dow of WEEKDAY_ORDER) {
    for (const id of idList(ws[String(dow)])) {
      if (!daysBySeating.has(id)) daysBySeating.set(id, [])
      daysBySeating.get(id).push(dow)
    }
  }
  const nameOf = (id) => seatings.find(s => s.id === id)?.name || '已刪除的場次'
  const groups = new Map() // 星期組合 → 場次名
  for (const [id, days] of daysBySeating) {
    const key = days.join(',')
    if (!groups.has(key)) groups.set(key, { days, names: [] })
    groups.get(key).names.push(nameOf(id))
  }
  return [...groups.values()].map(g => `每週${g.days.map(d => WEEKDAY_LABELS[d]).join('、')}：${g.names.join('、')}`)
}
