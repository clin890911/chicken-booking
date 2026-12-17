import { normalize } from '../services/customerService'

// 依電話（正規化為純數字）過濾出某顧客的歷史訂位，最新在前（日期 desc、同日時段 desc）。
// 純函式，供 CustomerDetailModal 呈現來訪記錄時間軸 + 單元測試。
export function customerBookings(bookings, phone) {
  const key = normalize(phone)
  if (!key) return []
  return (bookings || [])
    .filter(b => normalize(b.phone) === key)
    .sort((a, b) =>
      (b.date || '').localeCompare(a.date || '') ||
      (b.timeSlot || '').localeCompare(a.timeSlot || '')
    )
}

// 本機歷史＋雲端查回的歷史（bookingsByPhone）合併：依 id 去重、本機優先（本機可能有未推送的修改），
// 最新在前。雲端那份是後端依電話（含 phoneDigits）查的，不再以本機格式過濾；本機那份只留同一支電話的。
// 雲端那份通常已含本機日期窗內的訂位，所以必須去重。
export function mergeCustomerHistory(localBookings, remoteBookings, phone) {
  const key = normalize(phone)
  if (!key) return []
  const local = customerBookings(localBookings, phone)
  const seen = new Set(local.map(b => String(b.id)))
  const extra = (remoteBookings || []).filter(b => {
    if (!b || b.id == null || seen.has(String(b.id))) return false
    seen.add(String(b.id))
    return true
  })
  return [...local, ...extra].sort((a, b) =>
    (b.date || '').localeCompare(a.date || '') ||
    (b.timeSlot || '').localeCompare(a.timeSlot || '')
  )
}
