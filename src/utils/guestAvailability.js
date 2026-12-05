// 客人線上訂位頁的「可訂與否」判斷（純函式，前端文案與預設日期用）。
// 權威判斷仍在後端 guestGetAvailability：抵達前不足 MIN_GUEST_LEAD_MINUTES 的時段回 closed:true。
import { addDays, formatDate } from './timeSlots'
import { ONLINE_MIN_LEAD_MINUTES } from './guestPolicy'

const TIME_RE = /^(\d{2}):(\d{2})/

// 這組時段裡，有沒有一個沒關閉、剩餘席次夠這個人數的時段。
export function hasRoomFor(slots, guests) {
  return (Array.isArray(slots) ? slots : []).some(s => s && !s.closed && Number(s.remaining) >= guests)
}

const toMinutes = time => {
  const m = typeof time === 'string' ? TIME_RE.exec(time) : null
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

// 今天訂不到時，原因是什麼（給客人看的文案用）：
//   'cutoff'：今天最晚的時段也已經不到提前量（線上須提前 2 小時）→「今日線上訂位已截止」
//   'none'  ：今天後端沒有任何時段，也不知道最晚時段（未開放）
//   'full'  ：還有沒截止的時段，只是坐不下（或公休關閉）
// 後端會把今天「已經過去」的時段整個濾掉，所以最晚時段 19:00 一過 slots 就是空的——
// 最晚時段要同時看店家設定的 closeTime（＝最後一個可訂抵達時段）。
// 比對到毫秒，與後端 isBeforeGuestDeadline（抵達前剛好 2 小時仍可訂）一致。
// 以客人裝置時鐘估算，只影響文案，不影響能不能訂。
export function todayUnavailableReason(slots, { now = new Date(), leadMinutes = ONLINE_MIN_LEAD_MINUTES, closeTime } = {}) {
  const minutes = [
    ...(Array.isArray(slots) ? slots : []).map(s => toMinutes(s?.time)),
    toMinutes(closeTime),
  ].filter(m => m !== null)
  if (minutes.length === 0) return 'none'
  const nowMinutes = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60 + now.getMilliseconds() / 60000
  return Math.max(...minutes) - leadMinutes < nowMinutes ? 'cutoff' : 'full'
}

// 從 fromDate 往後逐日查，回傳第一個有位的日子 { date, daysAhead }；找不到回 null。
// 單日查詢失敗就略過，不中斷整個搜尋。
// shouldStop() 回 true 就提早結束（例如客人自己點了別天）並回 null。
export async function findFirstAvailableDate({ fromDate, guests, fetchAvailability, maxAhead = 30, lastDate, shouldStop = () => false }) {
  const start = new Date(fromDate + 'T00:00:00')
  for (let i = 1; i <= maxAhead; i++) {
    if (shouldStop()) return null
    const date = formatDate(addDays(start, i))
    if (lastDate && date > lastDate) break
    try {
      const res = await fetchAvailability(date)
      if (hasRoomFor(res?.slots, guests)) return { date, daysAhead: i }
    } catch { /* 這天查詢失敗就略過，繼續往後找 */ }
  }
  return null
}
