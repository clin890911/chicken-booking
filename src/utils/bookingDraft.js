// 後台「新增訂位」填到一半的草稿（2026-12-26 前台實走：接電話中切去看別頁，回來整張被清空，要請客人重報一次）。
// 只留在這台裝置的這個分頁：sessionStorage（不能用時退回記憶體），不進同步、不上雲。
//   - 綁登入者：換人登入就丟掉，不給下一位看到客人電話
//   - 最後一次改動起 2 小時後作廢，避免隔天跳出舊單
import { todayStr } from './timeSlots'
import { nextBookableSlot, slotForDateChange } from './staffSlots'

const KEY = 'chicken_add_booking_draft'
export const DRAFT_TTL_MS = 2 * 60 * 60 * 1000
let mem = null

const write = (value) => {
  mem = value
  try {
    if (value) sessionStorage.setItem(KEY, JSON.stringify(value))
    else sessionStorage.removeItem(KEY)
  } catch { /* 不能寫（容量／隱私模式）→ 至少記憶體這份還在 */ }
}
const read = () => {
  if (mem) return mem
  try { return JSON.parse(sessionStorage.getItem(KEY) || 'null') } catch { return null }
}

export function saveDraft(owner, form, now = Date.now()) { write({ owner, at: now, form }) }
export function clearDraft() { write(null) }
export function loadDraft(owner, now = Date.now()) {
  const d = read()
  if (!d) return null
  if (d.owner !== owner || !d.form || now - d.at > DRAFT_TTL_MS) { clearDraft(); return null }
  return d.form
}

// 名冊／現場帶進來的預填只用一次：存檔或切走再回來，不可把上一位客人又帶一次。
let usedSeq = null
export const markPrefillUsed = (seq) => { if (seq != null) usedSeq = seq }
export const isPrefillUsed = (seq) => seq != null && seq === usedSeq
export function __resetBookingDraftForTests() { mem = null; usedSeq = null; try { sessionStorage.removeItem(KEY) } catch { /* 無 sessionStorage */ } }

// 有沒有「值得留」的內容。baseline＝這張表單一開始的日期／時段（日曆帶日期、連續新增保留的日期時段都不算店員填的）。
export function draftHasContent(f, baseline) {
  const n = f.notes || {}
  return !!(String(f.phone || '').trim() || f.surname || String(f.customName || '').trim()
    || String(n.text || '').trim() || n.pet || n.child || n.mobility
    || Number(f.guests) !== 2 || Number(f.kids) > 0
    || f.date !== baseline.date || (f.slotTouched && f.timeSlot !== baseline.timeSlot))
}

// 還原時重新檢查日期與時段（放了一陣子，可能已過、已滿、已關）。回傳 { form, notice }。
//   日期已過 → 今天。店員點過的時段不能訂了 → 清空並講明，不替他換一個（會訂錯時間）。
export function reviveDraft(form, { date: override, settings, tables, bookings, groupReservations } = {}) {
  const today = todayStr()
  const wanted = override || form.date
  const date = !wanted || wanted < today ? today : wanted
  const ctx = { settings, tables, bookings, groupReservations, date, guests: form.guests }
  if (!form.slotTouched) return { form: { ...form, date, timeSlot: date === today ? nextBookableSlot(ctx) : '' }, notice: '' }
  // 席位不夠不清（店員本來就可以刻意超收，表單上看得到剩幾位），只擋已過／時段表沒有／公休
  if (!form.timeSlot || slotForDateChange(form.timeSlot, { ...ctx, guests: -Infinity }) === form.timeSlot) return { form: { ...form, date }, notice: '' }
  return { form: { ...form, date, timeSlot: '', slotTouched: false }, notice: `原本選的 ${form.timeSlot} 已不能訂，請重新選時段` }
}
