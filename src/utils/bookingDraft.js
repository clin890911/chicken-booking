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

// 存放形狀：目前這張的欄位＋parked（旁邊還沒填完的其他張，陣列、新的在前）。
//   pristine＝名冊帶進來、店員沒動過的那張：點錯人換下一位時直接丟，不佔位置
const digits = (p) => String(p || '').replace(/\D/g, '')
export const samePhone = (a, b) => !!digits(a) && digits(a) === digits(b)
const listOf = (d) => { if (!d) return []; const { parked, ...form } = d; return [form, ...(parked || [])] }
// 把一疊草稿存成「第一張＝目前、其餘在旁邊」；空的＝清掉
export function saveDraftList(owner, list) {
  if (!list.length) return clearDraft()
  const [first, ...rest] = list
  saveDraft(owner, { ...first, parked: rest })
}
// 名冊等帶著客人進來時怎麼處理原本的草稿：
//   同一支電話已經有填到一半的 → 接回那張（current），不另開一張——否則存檔後舊的還在，會重複建單
//   不同客人 → 開新的一張，原本有動過的全部留在旁邊
export function splitDraftFor(draft, phone) {
  const list = listOf(draft)
  const i = list.findIndex(f => samePhone(f.phone, phone))
  return { current: i >= 0 ? list[i] : null, parked: list.filter((f, k) => k !== i && !f.pristine) }
}
// 「清空重填」的復原（表單沒開著時）：放回最前面，期間另外填的留在旁邊。已換人登入 → 不放回、也不動對方的
export function putBackDraft(owner, form, others) {
  const d = read()
  if (d && d.owner !== owner) return
  const now = loadDraft(owner)
  saveDraftList(owner, [form, ...(now ? listOf(now) : others)])
}

// 名冊／現場帶進來的預填只用一次：存檔或切走再回來，不可把上一位客人又帶一次。
// 要記全部、不能只記最後一個：名冊 → 存檔 → 日曆再新增，重開時名冊那筆還會被當成新的。
const usedSeqs = new Set()
export const markPrefillUsed = (seq) => { if (seq != null) usedSeqs.add(seq) }
export const isPrefillUsed = (seq) => seq != null && usedSeqs.has(seq)
export function __resetBookingDraftForTests() { mem = null; usedSeqs.clear(); try { sessionStorage.removeItem(KEY) } catch { /* 無 sessionStorage */ } }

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
