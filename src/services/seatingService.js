// seatingService：桌位 × 訂位 × 候位的協作流程
// 是業務邏輯整合層 — UI 元件呼叫這裡的高階動作，不直接戳底層 service
import { knownGuests, isGuestsUnknown } from '../utils/partySplit'
import * as tableService from './tableService'
import * as bookingService from './bookingService'
import * as waitlistService from './waitlistService'
import * as customerService from './customerService'
import * as groupService from './groupReservationService'
import { getSettings } from './settingsService'
import { statusZh, assignmentKind } from '../utils/tableStatus'
import { bookingTableNumbers } from '../utils/bookingTables'
import { isTableUsableOnDate, normalizeOutage } from '../utils/tableAvailability'
import { groupTableNumbers, CAPACITY_EXCLUDED_STATUSES, overlappingBookedTables, assignmentWindow, bookingOverlapsWindow, occupancyMinutes, rangesOverlap, lockKindFor, preassignConflicts, squeezeSeats, SQUEEZE_PER_TABLE } from '../utils/capacity'
import { seatedMoveWarningSignature } from '../utils/seatedMoveWarnings'
import { buildGroupHolds } from '../utils/groupLive'
import { preferFloorFirst, preferFloorCombo } from '../utils/floorPreference'
import { todayStr, nowSlot, formatDate } from '../utils/timeSlots'
import * as localStore from './localStore'

// === 停用/維修守門（service 層底線；UI 防線會被新介面或程式呼叫繞過）===
// 所有「把客人放上桌」的入口共用：今日停用或維修中的桌一律拒絕。
function outOfServiceError(tableNumber) {
  return `${tableNumber} 停用/維修中，請改用其他桌`
}
function tableUsableToday(table) {
  return isTableUsableOnDate(table, todayStr())
}

// 這筆 booking 佔用的所有桌（主桌 assignedTableId + 大組併桌的 extraTableIds），去重去空。
export { bookingTableNumbers }

// 現在時間的 30 分鐘抵達時段（walk-in 用）
function nowTimeSlot() {
  return nowSlot()
}

// 這張桌「此刻由本訂位持有」：currentBookingId 指向本訂位（字串比對，避免數字/字串 id 混用）。
function heldBy(table, bookingId) {
  return !!table && bookingId != null && table.currentBookingId != null
    && String(table.currentBookingId) === String(bookingId)
}

// 桌上現在是誰（給錯誤訊息用）：散客訂位 → 姓名；團體梯次 → 團名；查不到 → null。
function occupantName(table) {
  if (!table) return null
  if (table.currentBookingId) {
    const other = bookingService.getById(table.currentBookingId)
    if (other) return other.name || '另一組客人'
  }
  if (table.currentRef?.groupId) {
    const g = groupService.getById(table.currentRef.groupId)
    return `團體${g?.agencyName ? ` ${g.agencyName}` : ''}`
  }
  return null
}

// 入座被擋時的訊息依桌況分：待清桌講清楚「上一組已用畢、先清桌」，而不是「目前由 X 使用」
// （待清桌的 currentBookingId 仍指向上一組，照舊寫法會誤導成那組客人還在）。
function occupiedError(tableNumber, table) {
  if (table.status === 'cleaning') return `${tableNumber} 待清桌（上一組已用畢），請先清桌或改桌`
  const who = ['dining', 'reserved'].includes(table.status) ? occupantName(table) : null
  return who
    ? `${tableNumber} 目前由 ${who} 使用，請先改桌`
    : `${tableNumber} 目前${statusZh(table.status)}，請先改桌`
}

// 併桌席數不足（已含每桌擠一擠的額度，見 capacity.squeezeSeats）
function squeezeShortError(tables, guests) {
  const seats = tables.reduce((s, t) => s + (Number(t.capacity) || 0), 0)
  return `所選桌合計 ${seats} 席（最多擠 ${squeezeSeats(tables)} 位），不足 ${guests} 位`
}

// === 訂位 → 指派桌 ===
// 客人線上訂位（assignedTableId: null）→ 到店時店長指派一張空桌
export function assignBookingToTable(bookingId, tableNumber) {
  const booking = bookingService.getById(bookingId)
  const table = tableService.getByNumber(tableNumber)
  if (!booking) return { ok: false, error: '訂位不存在' }
  if (!table) return { ok: false, error: '桌位不存在' }
  if (!tableUsableToday(table)) return { ok: false, error: outOfServiceError(tableNumber) }
  if (table.status !== 'vacant') return { ok: false, error: `${tableNumber} 目前不是空桌（${statusZh(table.status)}）` }
  if (Number(booking.guests) > squeezeSeats([table])) return { ok: false, error: `${tableNumber} 容量不足（${table.capacity} 人桌最多擠 ${squeezeSeats([table])} 位，此組 ${booking.guests} 位）` }

  bookingService.assignTable(bookingId, tableNumber)
  tableService.reserveTable(tableNumber, bookingId)
  return { ok: true, booking, table }
}

// === 訂位 → 指派多桌（大組併桌）===
// 散客訂位人數超過任何單桌容量 → 一筆 booking 佔多張桌：tableNumbers[0]=主桌，其餘=額外桌。
// 全部桌 reserved + currentBookingId 指向同一 booking。單桌時退回 assignBookingToTable（維持單一路徑）。
// 與 walkInSeatMulti 同口徑：每張桌須存在/今日可用/空桌、合計容量（含每桌擠一擠）≥人數、且同一樓層（一組不分坐兩層）。
export function assignBookingTablesMulti(bookingId, tableNumbers) {
  const nums = [...new Set((tableNumbers || []).map(String).filter(Boolean))]
  if (nums.length === 0) return { ok: false, error: '請至少選一張桌' }
  if (nums.length === 1) return assignBookingToTable(bookingId, nums[0])

  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }

  const picked = []
  const floors = new Set()
  for (const n of nums) {
    const t = tableService.getByNumber(n)
    if (!t) return { ok: false, error: `桌位 ${n} 不存在` }
    if (!tableUsableToday(t)) return { ok: false, error: outOfServiceError(n) }
    if (t.status !== 'vacant') return { ok: false, error: `${n} 目前不是空桌（${statusZh(t.status)}）` }
    picked.push(t)
    floors.add(t.floor)
  }
  // ★ 併桌必須同一樓層——service 層硬擋，繞過 UI 也擋得住
  if (floors.size > 1) return { ok: false, error: '併桌必須在同一樓層，請改選同層的桌' }
  const guests = Number(booking.guests) || 0
  if (guests > squeezeSeats(picked)) return { ok: false, error: squeezeShortError(picked, guests) }

  const [mainTable, ...extra] = nums
  bookingService.update(bookingId, { assignedTableId: mainTable, extraTableIds: extra })
  nums.forEach(n => tableService.reserveTable(n, bookingId))
  return { ok: true, booking, tableNumbers: nums }
}

// === 客人到了 → 入座 ===
// reserved + 客人到了 → dining
// 自動記錄 actualArrivalTime + 同步桌位狀態
// ★ 佔用守門：桌必須是「空桌（預配）」或「由本訂位持有（現場指派鎖桌）」才放行。
//   過去不看桌上是誰就直接 seatTable 覆寫——同一張桌被兩筆訂位掛著時（預配被覆蓋、建議桌撞時段），
//   後按「客人到了」的那組會把正在用餐的那組從桌況圖上無聲抹掉（他們的訂位仍 arrived、卻沒有桌）。
//   擋下時回 code:'table-occupied'，UI 以 toast 顯示並給「改桌」出口。
export function seatBooking(bookingId) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  if (booking.status === 'arrived') return { ok: false, error: '此組已入座，請使用換桌' }
  if (bookingTableNumbers(booking).length > 1) return seatBookingAllTables(bookingId)
  if (!booking.assignedTableId) return { ok: false, error: '尚未指派桌位（請先指派）' }
  // 預配後桌子才被設停用/維修：到店入座時擋下並提示改派（而非默默坐上維修桌）。
  const table = tableService.getByNumber(booking.assignedTableId)
  if (!table) return { ok: false, error: '桌位不存在' }
  if (table && !tableUsableToday(table)) {
    return { ok: false, error: `${booking.assignedTableId} 停用/維修中，請先改派其他桌再入座` }
  }
  if (table && (table.currentRef || (table.status !== 'vacant' && !heldBy(table, bookingId)))) {
    return { ok: false, code: 'table-occupied', error: occupiedError(booking.assignedTableId, table) }
  }

  const undo = seatUndoSnapshot(booking, [table])
  bookingService.setStatus(bookingId, 'arrived')   // setStatus 內會自動記 actualArrivalTime
  tableService.seatTable(booking.assignedTableId, bookingId)
  return { ok: true, tableNumber: booking.assignedTableId, undo }
}

// 入座前的復原快照（四個「客人到了」入口共用，見 undoSeatBooking）：
// 每張桌入座前是「本筆鎖住（reserved）」還是「空桌（預配）」——復原時據此倒回 reserved 或 vacant。
// assignment：入座前的配桌（只有「到了 · 選桌入座」那條會連桌號一起改，復原要寫回原本的未配桌）。
// prev：入座前訂位本身的狀態與入座會寫的欄位（status／actualArrivalTime）——復原據實寫回，
// 不一律改成 confirmed（pending 入座後復原要回 pending）。
function seatUndoSnapshot(booking, tables, assignment) {
  const bookingId = booking.id
  const restore = {}
  tables.forEach(t => { restore[String(t.number)] = heldBy(t, bookingId) ? 'reserved' : 'vacant' })
  const prev = { status: booking.status, actualArrivalTime: booking.actualArrivalTime ?? null }
  const snap = { bookingId, tableNumbers: tables.map(t => String(t.number)), restore, prev }
  if (assignment) snap.assignment = assignment
  return snap
}

// === 預配的大組（主桌＋額外桌）到店：整組一起入座 ===
// seatBooking 只把主桌設成用餐中（鎖桌型的大組額外桌早已 reserved）；預配型的額外桌此刻是空桌，
// 只坐主桌會讓額外桌在桌況圖上仍是空桌、被別組帶走。這裡要求每張桌「今日可用、且空桌或由本訂位持有」，
// 全部符合才一起入座（booking → arrived、每張桌 dining）；任一張被佔／停用就整組不動，回 code:'table-occupied'。
// 單桌訂位直接走 seatBooking（同一套守門）。
export function seatBookingAllTables(bookingId) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  if (booking.status === 'arrived') return { ok: false, error: '此組已入座，請使用換桌' }
  const nums = bookingTableNumbers(booking)
  if (nums.length <= 1) return seatBooking(bookingId)
  for (const n of nums) {
    const t = tableService.getByNumber(n)
    if (!t) return { ok: false, error: `桌位 ${n} 不存在` }
    if (!tableUsableToday(t)) return { ok: false, error: `${n} 停用/維修中，請先改派其他桌再入座` }
    if (t.currentRef || (t.status !== 'vacant' && !heldBy(t, bookingId))) {
      return { ok: false, code: 'table-occupied', error: occupiedError(n, t) }
    }
  }
  const undo = seatUndoSnapshot(booking, nums.map(n => tableService.getByNumber(n)))
  bookingService.setStatus(bookingId, 'arrived')
  nums.forEach(n => tableService.seatTable(n, bookingId))
  return { ok: true, tableNumber: nums[0], tableNumbers: nums, undo }
}

// === 未配桌的訂位到店：選桌即入座（指派＋入座一步完成）===
// 不另寫佔用邏輯：先走 assignBookingTablesMulti（單桌退回 assignBookingToTable）的全部守門——
// 今日可用、此刻空桌（鎖桌型只能選此刻空桌）、同樓層、擠一擠容量——再走 seatBooking／seatBookingAllTables
// 的佔用守門入座。入座若意外失敗（理論上不會：桌剛由本筆鎖住）就把剛才的指派倒回，不留半套。
// 只給「還沒配桌」的待到訂位用：已有桌（鎖桌／預配）的到店走 seatBooking，換桌走 replace*。
// 回傳 undo 快照（桌全部倒回空桌、訂位回到未配桌），由 undoSeatBooking 復原。
// 通知：service 層不發；BookingContext 包裝只發一次「客人到了」（不發「桌位已指派」，避免一次入座兩則）。
export function assignAndSeatBooking(bookingId, tableNumbers) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  if (!['confirmed', 'pending'].includes(booking.status)) return { ok: false, error: '這筆訂位不是待到狀態，無法入座' }
  if (bookingTableNumbers(booking).length) return { ok: false, error: '這筆訂位已有桌，請改用「客人到了」或改桌' }
  const assignment = { assignedTableId: null, extraTableIds: [] }
  const picked = [...new Set((tableNumbers || []).map(String).filter(Boolean))]
  const a = assignBookingTablesMulti(bookingId, picked)
  if (!a.ok) return a
  const r = seatBooking(bookingId)
  if (!r.ok) {
    // 倒回剛才的指派：只清仍由本筆鎖住的桌
    bookingService.update(bookingId, assignment)
    picked.forEach(n => { const t = tableService.getByNumber(n); if (t && t.status === 'reserved' && heldBy(t, bookingId)) tableService.clearTable(n) })
    return r
  }
  const nums = r.tableNumbers || [r.tableNumber]
  // 入座前這些桌都是空桌（剛才才鎖給本筆）→ 復原一律倒回空桌，訂位回未配桌
  return { ok: true, tableNumber: nums[0], tableNumbers: nums, undo: { ...r.undo, restore: Object.fromEntries(nums.map(n => [String(n), 'vacant'])), assignment } }
}

// === 「客人到了」的 5 秒復原（報到列／今日訂位卡／桌抽屜／訂位卡共用）===
// snap＝入座時回傳的 undo 快照（seatBooking／seatBookingAllTables／assignAndSeatBooking）。
// 復原鐵律（見 undo-paths 記錄）：
//   - 訂位必須仍是 arrived、桌組仍是當初那幾張（期間被改桌／離席就不動）
//   - 每張桌必須「仍由本筆用餐中」或「已是無人持有的空桌」才可倒；任一張被別組／團體接手 → 整組不動、回錯誤
//     （不搶別人的桌、不清別人的桌；只動本筆持有或空著的桌）
//   - 桌倒回入座前的樣子：本筆鎖住的 → reserved（重新鎖給本筆）、原本空桌（預配）→ vacant
//   - 訂位回入座前的狀態（prev：confirmed／pending 與 actualArrivalTime）；有 assignment（選桌入座）則桌號一併寫回入座前（未配桌）
export function undoSeatBooking(snap = {}) {
  const { bookingId, tableNumbers = [], restore = {}, assignment, prev } = snap || {}
  const booking = bookingId != null ? bookingService.getById(bookingId) : null
  if (!booking) return { ok: false, error: '訂位不存在' }
  if (booking.status !== 'arrived') return { ok: false, error: '這筆訂位的狀態已被更動，無法復原' }
  const nums = bookingTableNumbers(booking)
  const want = [...new Set(tableNumbers.map(String))]
  if (!want.length || nums.length !== want.length || nums.some(n => !want.includes(n))) {
    return { ok: false, error: '這筆訂位的桌位已被更動，無法復原' }
  }
  const taken = nums.filter(n => {
    const t = tableService.getByNumber(n)
    if (!t || t.currentRef) return true
    if (t.status === 'dining' && heldBy(t, bookingId)) return false
    if (t.status === 'vacant' && t.currentBookingId == null) return false
    return true
  })
  if (taken.length) return { ok: false, code: 'table-occupied', error: `${taken.join('、')} 已被別組使用，無法復原` }
  // 訂位寫回入座前的狀態（pending 回 pending）與 actualArrivalTime；舊快照沒有 prev 時退回 confirmed
  if (prev && ['confirmed', 'pending'].includes(prev.status)) {
    bookingService.update(bookingId, { status: prev.status, actualArrivalTime: prev.actualArrivalTime ?? null })
  } else {
    bookingService.setStatus(bookingId, 'confirmed')   // 清掉 actualArrivalTime
  }
  if (assignment) bookingService.update(bookingId, { assignedTableId: assignment.assignedTableId ?? null, extraTableIds: assignment.extraTableIds || [] })
  nums.forEach(n => (restore[n] === 'reserved' ? tableService.reserveTable(n, bookingId) : tableService.clearTable(n)))
  return { ok: true, tableNumbers: nums }
}

// === 用餐中 → 其實還沒到（8 秒復原過了才發現按錯「到了」）===
// 與 undoSeatBooking 的差別：沒有入座前的快照可用，所以依「現在」重建——
//   - 只動仍由本筆用餐中的桌；已改派／被別組或團體接手的桌不碰，也不留在訂位上（不留孤兒桌號）
//   - 桌怎麼還：與指派桌位同一條規則（capacity.lockKindFor）——接近／已過時段＝保留給這組（reserved），
//     離時段還早＝只預配、桌回空桌（不憑空鎖住一張現在還能帶位的桌）
//   - 沒有「待到」過的（現場直接帶位、候位入座）不適用：前者沒有 actualArrivalTime、後者 createdBy＝waitlist
// 回傳 undo 快照：這顆自己按錯時可倒回用餐中（undoRevertArrival），入座時間照舊。
export function canRevertArrival(booking, today = todayStr()) {
  return !!booking && booking.status === 'arrived' && booking.date === today && !!booking.actualArrivalTime
    && booking.createdBy !== 'waitlist' && !booking.waitlistCommandId
}
export function revertArrival(bookingId, { now = new Date() } = {}) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  if (!canRevertArrival(booking)) return { ok: false, error: '這筆訂位目前不能改回待到' }
  const mine = bookingTableNumbers(booking)
    .map(n => tableService.getByNumber(n))
    .filter(t => t && t.status === 'dining' && heldBy(t, bookingId) && !t.currentRef)
  const hold = lockKindFor({ date: booking.date, timeSlot: booking.timeSlot, now }) === 'hold'
  const undo = {
    bookingId,
    prev: { actualArrivalTime: booking.actualArrivalTime, assignedTableId: booking.assignedTableId ?? null, extraTableIds: booking.extraTableIds || [] },
    tables: mine.map(t => ({ number: String(t.number), seatedAt: t.seatedAt || null })),
  }
  const nums = undo.tables.map(t => t.number)
  bookingService.setStatus(bookingId, 'confirmed')   // 會清掉 actualArrivalTime
  bookingService.assignTables(bookingId, nums)
  nums.forEach(n => (hold ? tableService.reserveTable(n, bookingId) : tableService.clearTable(n)))
  return { ok: true, tableNumbers: nums, held: hold, undo }
}
// revertArrival 的反向：訂位仍待到、桌仍是剛放回去的樣子（本筆保留，或無人的空桌）才倒回；
// 任一張被別組用了 → 整組不動、安全失敗。
export function undoRevertArrival({ bookingId, prev, tables = [] } = {}) {
  const booking = bookingId != null ? bookingService.getById(bookingId) : null
  if (!booking) return { ok: false, error: '訂位不存在' }
  const nums = tables.map(t => t.number)
  const current = bookingTableNumbers(booking)
  if (booking.status !== 'confirmed' || current.length !== nums.length || current.some(n => !nums.includes(n))) {
    return { ok: false, error: '這筆訂位的狀態已被更動，未復原' }
  }
  const taken = nums.filter(n => {
    const t = tableService.getByNumber(n)
    if (!t || t.currentRef) return true
    return !((t.status === 'reserved' && heldBy(t, bookingId)) || (t.status === 'vacant' && t.currentBookingId == null))
  })
  if (taken.length) return { ok: false, code: 'table-occupied', error: `${taken.join('、')} 已被別組使用，未復原` }
  bookingService.update(bookingId, { status: 'arrived', ...prev })
  tables.forEach(s => tableService.setStatus(s.number, 'dining', { currentBookingId: bookingId, currentRef: null, seatedAt: s.seatedAt || prev?.actualArrivalTime || new Date().toISOString() }))
  return { ok: true, tableNumbers: nums }
}

// === 報到列「到了」入座「預配」訂位後的 5 秒復原 ===
// 預配入座前桌是空桌（或別組剛離開後的空桌）→ 復原要把桌倒回空桌、訂位回待到，且保留預配
// （assignedTableId／extraTableIds 不動：客人其實還沒到，預配要留著）。不能沿用鎖桌那條把桌寫回
// reserved——那會把原本沒鎖的桌憑空鎖住。大組（主桌＋額外桌）整組一起倒。
// 復原鐵律：只在「這筆仍是用餐中、仍指向這張主桌、每張桌仍由這筆用餐中」時才倒；期間被改桌／清桌／
// 別組接手就整組不動（不清別人的桌、不搶桌）。
export function undoSeatPreassigned(bookingId, tableNumber) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  const nums = bookingTableNumbers(booking)
  const stillHeld = nums.length > 0 && nums.every(n => {
    const t = tableService.getByNumber(n)
    return t && t.status === 'dining' && heldBy(t, bookingId)
  })
  if (booking.status !== 'arrived' || String(booking.assignedTableId) !== String(tableNumber) || !stillHeld) {
    return { ok: false, error: '這筆訂位或桌位已被更動，無法復原' }
  }
  bookingService.setStatus(bookingId, 'confirmed')   // 會清掉 actualArrivalTime；桌號（預配）保留
  nums.forEach(n => tableService.clearTable(n))
  return { ok: true, tableNumbers: nums }
}

// === 已離席 → 等待清桌 ===
// 訂位 status: arrived → completed
// 桌位 status: dining → cleaning（仍佔位、提醒外場去清）
export function checkoutBooking(bookingId) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  // 大組併桌：主桌 + 額外桌 checkout（dining → cleaning）。
  // ★ 只動「仍由本訂位持有」的桌：桌號可能只是預配、或已被改派／別組接手，
  //   checkoutTable 是無條件覆寫，會把正在用餐的別組或團體梯次桌打成待清桌。
  bookingTableNumbers(booking).forEach(n => {
    if (heldBy(tableService.getByNumber(n), bookingId)) tableService.checkoutTable(n)
  })
  bookingService.setStatus(bookingId, 'completed')
  return { ok: true }
}

// 離席的復原（D2：誤按「已離席」一下倒回用餐中）。
// 快照在 checkoutBooking 之前拍：checkoutTable 會把 seatedAt 清掉，事後查不回入座時間。
export function checkoutSnapshot(bookingId) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return null
  const tables = bookingTableNumbers(booking)
    .map(n => tableService.getByNumber(n))
    .filter(t => t && heldBy(t, bookingId) && t.status === 'dining')
    .map(t => ({ number: String(t.number), seatedAt: t.seatedAt || null }))
  return { bookingId, prevStatus: booking.status, tables }
}

// 復原鐵律：訂位仍是離席後的 completed；每張桌必須「仍是待清且仍由本筆持有」或「已清成沒人持有的空桌」
// 才倒回用餐中（currentBookingId 回本筆、入座時間照舊）；任一張被下一組用了 → 整組不動、安全失敗。
export function undoCheckoutBooking(snap = {}) {
  const { bookingId, prevStatus, tables = [] } = snap || {}
  const booking = bookingId != null ? bookingService.getById(bookingId) : null
  if (!booking) return { ok: false, error: '訂位不存在' }
  if (booking.status !== 'completed' || prevStatus !== 'arrived') return { ok: false, error: '這筆訂位的狀態已被更動，未復原' }
  if (!tables.length) return { ok: false, error: '這筆訂位沒有可倒回的桌' }
  for (const s of tables) {
    const t = tableService.getByNumber(s.number)
    if (!t) return { ok: false, error: `桌位 ${s.number} 不存在` }
    const stillOurs = t.status === 'cleaning' && heldBy(t, bookingId) && !t.currentRef
    const freed = t.status === 'vacant' && t.currentBookingId == null && !t.currentRef
    if (!stillOurs && !freed) return { ok: false, code: 'table-occupied', error: `${s.number} 已被下一組使用（${statusZh(t.status)}），未復原` }
  }
  tables.forEach(s => tableService.setStatus(s.number, 'dining', { currentBookingId: bookingId, currentRef: null, seatedAt: s.seatedAt || new Date().toISOString() }))
  bookingService.update(bookingId, { status: 'arrived' })   // 不走 setStatus：保留原本的 actualArrivalTime
  return { ok: true, tableNumbers: tables.map(s => s.number) }
}

// === 已離席 + 清桌完成（一鍵釋出，跳過待清桌）===
// 適用：外場本人正在桌邊、桌面已清乾淨、立即可給下一組
export function finalizeBooking(bookingId) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  const tableNumbers = bookingTableNumbers(booking)
  bookingService.setStatus(bookingId, 'completed')
  // 大組併桌：主桌 + 額外桌直接釋出（跳過待清桌）。只清仍由本訂位持有的桌（同 checkoutBooking）。
  tableNumbers.forEach(n => {
    if (heldBy(tableService.getByNumber(n), bookingId)) tableService.clearTable(n)
  })
  return { ok: true, tableNumber: booking.assignedTableId, tableNumbers }
}

// === 過時未到 → 直接標記完成（未透過系統走過入座）===
// 差異於 checkoutBooking／finalizeBooking：那兩者假設訂位已經真的 status==='arrived'
// （客人有點過「客人到了」，桌況也真的 dining 過）。這裡專門處理「過時未到」清單的補登場景——
// 店員事後確認「這組客人其實有來、也吃完了，只是當下沒點系統入座」，所以：
//   1) 不要求前置狀態（confirmed 直接可標，不必先 arrived）
//   2) 不記 actualArrivalTime（沒有真實入座時間可記，硬記反而誤導「用餐時長」等統計）
//   3) 若有指派桌位、且該桌目前仍由這筆訂位持有（防呆：桌可能已被改派/被別筆訂位接手），
//      直接釋出為空桌（vacant）——不像 checkoutBooking 進待清桌，因為客人根本沒真的坐上那張桌，
//      沒有「清潔」這回事；桌況不動的話會永遠卡在 reserved、白白佔掉容量。
// ⚠️ 不得放寬 checkoutBooking／finalizeBooking 既有的前置條件守門，本函式是獨立入口。
export function completeWithoutSeating(bookingId) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  const releasedTables = []
  for (const n of bookingTableNumbers(booking)) {
    const t = tableService.getByNumber(n)
    if (t && t.currentBookingId === bookingId) {
      tableService.clearTable(n)
      releasedTables.push(n)
    }
  }
  bookingService.setStatus(bookingId, 'completed')
  return { ok: true, releasedTables }
}

// completeWithoutSeating 的復原（誤觸「已完成」後按「↩ 復原」）：
// booking 改回 confirmed；剛才釋出的桌位若「仍是空桌」就搶回 reserved（不是 dining——
// 這些桌從未真的入座過）。若在復原前那幾秒內已被別組帶位/預配佔走，不搶桌（不搶別組的桌），
// 只復原 booking 狀態，並在 failed 回報哪些桌沒搶回，交由 UI 提示店員手動再指派。
export function undoCompleteWithoutSeating(bookingId) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  const restored = []
  const failed = []
  for (const n of bookingTableNumbers(booking)) {
    const t = tableService.getByNumber(n)
    if (t && t.status === 'vacant') {
      tableService.reserveTable(n, bookingId)
      restored.push(n)
    } else {
      failed.push(n)
    }
  }
  bookingService.setStatus(bookingId, 'confirmed')
  return { ok: true, restored, failed }
}

// === 手動標 No-show（店員確認客人不會來）===
// booking → noshow（bookingService.setStatus 內會 recordNoshow，罰則行為不變）。
// ★ 現場指派鎖桌（reserved 且由本訂位持有）一併釋成空桌：過去只改 booking 狀態，桌一直卡在
//   reserved、白白佔掉容量，要等換日掃除才放出來。只預配（桌況沒鎖）或已被別組／團體佔用的桌不動。
// 回傳復原快照 { releasedTables, previousStatus }：桌被清掉後 currentBookingId 已查不回，
// 復原只能靠呼叫端把這份回傳值原封帶回 undoMarkNoshow。
const NOSHOW_RESTORABLE_STATUSES = ['confirmed', 'pending']
export function markNoshow(bookingId) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  const previousStatus = booking.status
  const releasedTables = []
  for (const n of bookingTableNumbers(booking)) {
    const t = tableService.getByNumber(n)
    if (t && t.status === 'reserved' && heldBy(t, bookingId)) {
      tableService.clearTable(n)
      releasedTables.push(n)
    }
  }
  const b = bookingService.setStatus(bookingId, 'noshow')
  return { ok: true, booking: b, releasedTables, previousStatus }
}

// markNoshow 的復原：booking 改回原狀態（confirmed/pending；其他一律 confirmed）＋扣回爽約次數；
// 剛釋出的桌只在「仍是空桌」時 reserve 回來（復原鐵律：不搶別組的桌）。搶不回的放 failed，
// 並從 booking 的桌號中拿掉（不留指向別組桌位的孤兒鎖桌）；原本只預配的桌照舊保留。
export function undoMarkNoshow(bookingId, { tableNumbers = [], status } = {}) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  if (booking.status !== 'noshow') return { ok: false, error: '這筆訂位已不是 No-show 狀態，無法復原' }
  const restoreStatus = NOSHOW_RESTORABLE_STATUSES.includes(status) ? status : 'confirmed'
  bookingService.setStatus(bookingId, restoreStatus)
  bookingService.revokeNoshow(booking.phone, bookingId)
  const restored = []
  const failed = []
  for (const n of [...new Set((tableNumbers || []).map(String).filter(Boolean))]) {
    const t = tableService.getByNumber(n)
    if (t && t.status === 'vacant') {
      tableService.reserveTable(n, bookingId)
      restored.push(n)
    } else {
      failed.push(n)
    }
  }
  if (failed.length) {
    const drop = new Set(failed)
    bookingService.assignTables(bookingId, bookingTableNumbers(booking).filter(n => !drop.has(String(n))))
  }
  return { ok: true, restored, failed, status: restoreStatus }
}

// === 清桌完成 → 桌位釋出 ===
export function clearTable(tableNumber) {
  return tableService.clearTable(tableNumber)
}

// === 離席後 toast「一鍵釋出」：把這筆的主桌＋併桌副桌從待清桌直接釋成空桌 ===
// 只清「仍是待清桌、且仍由這筆持有」的桌：toast 按鈕可能幾秒後才按，期間桌可能已被清好、
// 甚至已帶下一組（clearTable 是無條件覆寫，直接清會把剛入座那組從桌況圖抹掉）。
// 回傳 { ok, released: [...桌號], skipped: [...桌號] }。
export function releaseCheckedOutTables(bookingId) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在', released: [], skipped: [] }
  const released = []
  const skipped = []
  bookingTableNumbers(booking).forEach(n => {
    const t = tableService.getByNumber(n)
    if (t && t.status === 'cleaning' && heldBy(t, bookingId)) {
      tableService.clearTable(n)
      released.push(n)
    } else {
      skipped.push(n)
    }
  })
  return { ok: true, released, skipped }
}

// clearTable 的反向操作（誤按「✨ 清桌完成」後按「↩ 復原」）：桌況還原成待清桌。
// ★ 與其他復原同一套口徑：只在桌「仍是空桌」時還原。清桌完成後的那幾秒正是下一組被帶上桌的
//   高峰（把桌清空本來就是為了讓下一組坐），若已經有人坐下卻硬寫回 cleaning，會把剛入座那組
//   從桌況圖上抹掉——他們的 booking 還是 arrived 卻沒有桌，而且畫面完全看不出來。
//   ⚠️ 不可改回 tableService.setStatus 直接 patch（那是無條件覆寫，正是本函式要根治的）。
// snapshot 帶 clearTable 前的 currentBookingId / currentRef：兩個都被 clearTable 清掉了，
// 事後從桌上查不回來（散客走 currentBookingId、團體梯次走 currentRef）。
export function undoClearTable(tableNumber, { bookingId = null, ref = null } = {}) {
  const t = tableService.getByNumber(tableNumber)
  if (!t) return { ok: false, error: '桌位不存在' }
  if (t.status !== 'vacant') {
    return { ok: false, error: `${tableNumber} 已被下一組使用（${statusZh(t.status)}），未復原` }
  }
  tableService.setStatus(tableNumber, 'cleaning', {
    currentBookingId: bookingId,
    currentRef: ref,
    seatedAt: null,   // 待清桌本來就沒有入座時間（checkoutTable 同口徑）
  })
  return { ok: true, tableNumber }
}

// === 取消訂位 ===
// 回傳值帶著「復原所需的快照」：releasedTables（這次真的釋出的桌）、preassignedTables（只是預配、
// 桌況沒動的桌）、originalTables（取消前的完整桌號，主桌在前）與 previousStatus。
// ★ 快照不可省：取消會把 assignedTableId/extraTableIds 清空，事後從 booking 上已經完全看不出
//   原本佔了哪幾張桌 —— 復原只能靠呼叫端把這份回傳值原封帶回 undoCancelBooking。
// ★ 只清「此刻由本訂位持有」的桌（currentBookingId＝本訂位）：預配只記在 booking 上、桌況沒鎖，
//   那張桌此刻可能正由別組用餐中或被團體梯次佔用——無條件 clearTable 會把那組從桌況圖上抹掉。
export function cancelBooking(bookingId) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  const previousStatus = booking.status
  // 大組併桌：主桌 + 額外桌逐張看；持有的釋出、只預配的不動桌。
  const originalTables = bookingTableNumbers(booking)
  const releasedTables = []
  const preassignedTables = []
  for (const n of originalTables) {
    if (heldBy(tableService.getByNumber(n), bookingId)) {
      tableService.clearTable(n)
      releasedTables.push(n)
    } else {
      preassignedTables.push(n)
    }
  }
  bookingService.setStatus(bookingId, 'cancelled')
  // 解除主桌與額外桌的指派（避免取消後仍掛著桌號）
  bookingService.update(bookingId, { assignedTableId: null, extraTableIds: [] })
  return { ok: true, releasedTables, preassignedTables, originalTables, previousStatus }
}

// 取消訂位的入口只開在客人到店前：BookingCard 只在 confirmed/pending 顯示「取消訂位」，
// TableDrawer 只在桌況 reserved 顯示 —— 所以復原後的正確狀態就是「已預訂、等客人來」。
// 快照若帶進其他狀態（理論上到不了）一律當 confirmed，免得做出「booking 說用餐中、
// 桌況卻只是 reserved」的矛盾狀態。
const CANCEL_RESTORABLE_STATUSES = ['confirmed', 'pending']

// cancelBooking 的反向操作（店員誤按「取消訂位」後按「↩ 復原」）。
// 與 undoCompleteWithoutSeating 同一套桌位口徑：只搶「仍是空桌」的桌，被別組帶位/預配佔走的
// 不硬寫（不搶別組的桌），放進 failed 交由 UI 明講，避免店員以為復原了、其實那組客人的桌沒了。
// ⚠️ booking 的 assignedTableId/extraTableIds 只依「真的搶回來的桌＋原本只預配的桌」依取消前的
//    原順序重建：鎖桌搶不回的不留（絕不留下指向別組桌位的孤兒鎖桌），全都沒有 → 回到未指派
//    （卡片會重新長出「指派桌位」鈕）。原本只預配的桌回到「只預配、不鎖桌」（不 reserve）。
export function undoCancelBooking(bookingId, { tableNumbers = [], preassignedTables = [], originalTables, status } = {}) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  // 復原期間若這筆訂位已被別的操作改動（例如又被重新建立/改狀態），不覆寫別人的結果。
  if (booking.status !== 'cancelled') return { ok: false, error: '這筆訂位已不是「已取消」狀態，無法復原' }

  const restored = []
  const failed = []
  for (const n of [...new Set((tableNumbers || []).map(String).filter(Boolean))]) {
    const t = tableService.getByNumber(n)
    if (t && t.status === 'vacant') {
      tableService.reserveTable(n, bookingId)
      restored.push(n)
    } else {
      failed.push(n)
    }
  }
  const restoreStatus = CANCEL_RESTORABLE_STATUSES.includes(status) ? status : 'confirmed'
  bookingService.setStatus(bookingId, restoreStatus)
  // 依取消前的原順序：第一張當主桌、其餘為額外桌；空陣列 → assignedTableId 回 null、extraTableIds 回 []
  const keep = new Set([...restored, ...(preassignedTables || []).map(String)])
  const order = Array.isArray(originalTables) ? originalTables.map(String) : [...keep]
  bookingService.assignTables(bookingId, order.filter(n => keep.has(n)))
  return { ok: true, restored, failed, status: restoreStatus }
}

// === 恢復已取消的訂位（取消的 8 秒復原過了才發現）===
// 只把訂位改回待到、一律未配桌：原本的桌號在取消時已清掉，桌可能早就給了別組，不猜也不搶，由店員重新指派。
// 「入座復原」自動取消的（候位、現場帶位）不是客人的訂位，不可恢復。
export function canRestoreCancelled(booking, today = todayStr()) {
  return !!booking && booking.status === 'cancelled' && !!booking.date && booking.date >= today
    && booking.createdBy !== 'waitlist' && booking.autoFlag !== 'walkin-undo'
}
export function restoreCancelledBooking(bookingId) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  if (!canRestoreCancelled(booking)) return { ok: false, error: '這筆訂位目前不能恢復' }
  bookingService.setStatus(bookingId, 'confirmed')
  bookingService.assignTables(bookingId, [])
  return { ok: true }
}

// === 候位 → 入座（拖到空桌）===
// 流程：候位 #15 → 拖到 A2 空桌 → 自動建一筆 walk-in booking + 桌位 dining
export function seatWaitlist(waitId, tableNumber) {
  const wait = waitlistService.getById(waitId)
  const table = tableService.getByNumber(tableNumber)
  if (!wait) return { ok: false, error: '候位記錄不存在' }
  if (!waitlistService.isSeatEligible(wait)) return { ok: false, error: '此候位已過號、結束或不是今天，請先確認候位狀態' }
  if (!table) return { ok: false, error: '桌位不存在' }
  if (!tableUsableToday(table)) return { ok: false, error: outOfServiceError(tableNumber) }
  if (table.status !== 'vacant') return { ok: false, error: `${tableNumber} 目前不是空桌` }
  if (Number(wait.partySize) > squeezeSeats([table])) return { ok: false, error: `${tableNumber} 容量不足（最多擠 ${squeezeSeats([table])} 位）` }

  // 1. 建立一筆 walk-in 訂位（已到店狀態）
  const today = todayStr()
  const now = new Date()
  const timeSlot = `${String(now.getHours()).padStart(2, '0')}:${String(Math.floor(now.getMinutes() / 30) * 30).padStart(2, '0')}`
  const booking = bookingService.create({
    name: wait.name,
    phone: wait.phone,
    guests: wait.partySize,
    children: wait.children,
    date: today,
    timeSlot,
    source: 'walkin',
    status: 'arrived',
    assignedTableId: tableNumber,
    lineUserId: wait.lineUserId,
    createdBy: 'waitlist',
    notes: { text: wait.notes || '' }
  })

  // 2. 桌位設為 dining
  tableService.seatTable(tableNumber, booking.id)

  // 3. 候位記錄改為 seated
  waitlistService.seat(waitId, tableNumber)

  return { ok: true, booking, tableNumber }
}

// === 候位 → 多桌入座（併桌）===
// 候位大組（人數超過任何單桌容量，例如 9 位但只剩幾張 4 人桌）→ 一筆 walk-in booking 佔多張桌：
// tableNumbers[0]=主桌，其餘=額外桌，全部桌 dining + currentBookingId 指向同一 booking。
// 補的缺口：過去候位入座只有單桌路徑，湊不到單桌就只回「目前無符合容量的空桌」，
// 明明併兩三張小桌就坐得下（訂位指派早就有併桌路徑，候位沒有）。
// 與 walkInSeatMulti / assignBookingTablesMulti 同口徑：每張桌須存在/今日可用/空桌、
// 合計容量≥人數、且同一樓層。單桌時退回 seatWaitlist（維持單一路徑）。
export function seatWaitlistMulti(waitId, tableNumbers) {
  const nums = [...new Set((tableNumbers || []).map(String).filter(Boolean))]
  if (nums.length === 0) return { ok: false, error: '請至少選一張桌' }
  if (nums.length === 1) return seatWaitlist(waitId, nums[0])

  const wait = waitlistService.getById(waitId)
  if (!wait) return { ok: false, error: '候位記錄不存在' }
  if (!waitlistService.isSeatEligible(wait)) return { ok: false, error: '此候位已過號、結束或不是今天，請先確認候位狀態' }

  const picked = []
  const floors = new Set()
  for (const n of nums) {
    const t = tableService.getByNumber(n)
    if (!t) return { ok: false, error: `桌位 ${n} 不存在` }
    if (!tableUsableToday(t)) return { ok: false, error: outOfServiceError(n) }
    if (t.status !== 'vacant') return { ok: false, error: `${n} 目前不是空桌（${statusZh(t.status)}）` }
    picked.push(t)
    floors.add(t.floor)
  }
  // ★ 併桌必須同一樓層（一組客人不可能分坐兩層）——service 層硬擋，繞過 UI 也擋得住
  if (floors.size > 1) return { ok: false, error: '併桌必須在同一樓層，請改選同層的桌' }
  const guests = Number(wait.partySize) || 0
  if (guests > squeezeSeats(picked)) return { ok: false, error: squeezeShortError(picked, guests) }

  const [mainTable, ...extra] = nums
  const booking = bookingService.create({
    name: wait.name,
    phone: wait.phone,
    guests,
    children: wait.children,
    date: todayStr(),
    timeSlot: nowTimeSlot(),
    source: 'walkin',
    status: 'arrived',
    assignedTableId: mainTable,
    extraTableIds: extra,
    lineUserId: wait.lineUserId,
    createdBy: 'waitlist',
    notes: { text: wait.notes || '' },
  })
  nums.forEach(n => tableService.seatTable(n, booking.id))
  // 候位記錄只記主桌（欄位是單數 assignedTableNumber）；完整桌組在 booking 上，
  // 釋出/復原都以 booking 為準（見 reseatBookingTables / bookingTableNumbers）。
  waitlistService.seat(waitId, mainTable)
  return { ok: true, booking, tableNumbers: nums }
}

// 散客入座要寫的人數欄位。沒選人數（guestsUnknown）→ 先以所選桌的席數計並標記未填，之後在抽屜補填。
function walkInParty(guestData, tables) {
  if (guestData.guestsUnknown === true) return { guests: seatTotal(tables), guestsUnknown: true }
  return { guests: Number(guestData.guests) || 2, children: guestData.children }
}
const seatTotal = (tables) => tables.reduce((sum, t) => sum + (Number(t.capacity) || 0), 0) || 1

// 人數未填的這組換了桌（或復原換桌）→ 暫記的席數跟著新桌走
function syncUnknownGuests(booking, tableNumbers) {
  if (!isGuestsUnknown(booking)) return booking
  const tables = tableNumbers.map(n => tableService.getByNumber(n)).filter(Boolean)
  return bookingService.update(booking.id, { guests: seatTotal(tables) }) || booking
}

// === 直接入座（外場手動現場開檯）===
// 用於：沒訂位、沒取候位的散客直接入座
export function walkInSeat(tableNumber, guestData) {
  const table = tableService.getByNumber(tableNumber)
  if (!table) return { ok: false, error: '桌位不存在' }
  if (!tableUsableToday(table)) return { ok: false, error: outOfServiceError(tableNumber) }
  if (table.status !== 'vacant') return { ok: false, error: `${tableNumber} 目前不是空桌` }

  const booking = bookingService.create({
    name: guestData.name || '散客',
    phone: guestData.phone || '',
    ...walkInParty(guestData, [table]),
    date: todayStr(),
    timeSlot: nowTimeSlot(),
    source: 'walkin',
    status: 'arrived',
    assignedTableId: tableNumber,
    createdBy: 'staff',
    notes: { text: guestData.notes || '' }
  })
  tableService.seatTable(tableNumber, booking.id)
  return { ok: true, booking }
}

// === 大組多桌入座（併桌）===
// 散客大組（超過任何單桌容量）→ 一筆 walk-in booking 佔多張桌：tableNumbers[0]=主桌，其餘=額外桌。
// 所有桌 dining + currentBookingId 指向同一 booking。單桌時退回 walkInSeat（維持單一路徑）。
export function walkInSeatMulti(tableNumbers, guestData) {
  const nums = [...new Set((tableNumbers || []).map(String).filter(Boolean))]
  if (nums.length === 0) return { ok: false, error: '請至少選一張桌' }
  if (nums.length === 1) return walkInSeat(nums[0], guestData)

  // 驗證每張桌：存在、可用、空桌；累計容量 + 同樓層
  const picked = []
  const floors = new Set()
  for (const n of nums) {
    const t = tableService.getByNumber(n)
    if (!t) return { ok: false, error: `桌位 ${n} 不存在` }
    if (!tableUsableToday(t)) return { ok: false, error: outOfServiceError(n) }
    if (t.status !== 'vacant') return { ok: false, error: `${n} 目前不是空桌（${statusZh(t.status)}）` }
    picked.push(t)
    floors.add(t.floor)
  }
  // ★ 併桌必須同一樓層（一組客人不可能分坐兩層）——service 層硬擋，繞過 UI 也擋得住
  if (floors.size > 1) return { ok: false, error: '併桌必須在同一樓層，請改選同層的桌' }
  const party = walkInParty(guestData, picked)
  const { guests } = party
  if (guests > squeezeSeats(picked)) return { ok: false, error: squeezeShortError(picked, guests) }

  const [mainTable, ...extra] = nums
  const booking = bookingService.create({
    name: guestData.name || '散客',
    phone: guestData.phone || '',
    ...party,
    date: todayStr(),
    timeSlot: nowTimeSlot(),
    source: 'walkin',
    status: 'arrived',
    assignedTableId: mainTable,
    extraTableIds: extra,
    createdBy: 'staff',
    notes: { text: guestData.notes || '' }
  })
  nums.forEach(n => tableService.seatTable(n, booking.id))
  return { ok: true, booking, tableNumbers: nums }
}

// 「一鍵釋出」的復原：把這筆 booking 的整組桌（主桌 + 額外桌）重新入座。
// 全部桌須仍空可用，否則拒絕（避免復原時搶走 8 秒空窗內被別組帶位的桌）。
// 單桌訂位也適用（nums = [主桌]），取代復原路徑原本只還主桌的 seatBooking。
export function reseatBookingTables(bookingId) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  const nums = bookingTableNumbers(booking)
  if (!nums.length) return { ok: false, error: '此訂位無桌位資料' }
  for (const n of nums) {
    const t = tableService.getByNumber(n)
    if (!t) return { ok: false, error: `桌位 ${n} 不存在` }
    if (!tableUsableToday(t)) return { ok: false, error: outOfServiceError(n) }
    if (t.status !== 'vacant') return { ok: false, error: `${n} 已被佔用，無法復原` }
  }
  bookingService.setStatus(bookingId, 'arrived')
  nums.forEach(n => tableService.seatTable(n, bookingId))
  return { ok: true, tableNumbers: nums }
}

// === 換桌／改桌（把訂位換到另一張空桌）===
// 三種來源語意各自保留（不因改桌而升級或降級）：
//   用餐中（arrived）→ 新桌 dining
//   現場指派鎖桌（held：舊桌 reserved 且 currentBookingId＝本訂位）→ 新桌 reserved
//   預配（preassign：只記在 booking 上、桌況沒鎖）→ 只改 booking.assignedTableId，不鎖新桌
// ★ 舊桌只有「仍由本訂位持有」才清（與 bookingService.releaseTableIfHeldBy 同口徑）：
//   預配的舊桌此刻可能已被別組帶位，無條件 clearTable 會把那組清掉。
// 未到訂位整組重選：驗證全部目標後才替換；取消選桌不會提前解除原桌。
export function replacePendingBookingTables(bookingId, tableNumbers, { now = new Date() } = {}) {
  const booking = bookingService.getById(bookingId)
  if (!booking || !['confirmed', 'pending'].includes(booking.status)) return { ok: false, error: '僅未到店訂位可重新選桌；已入座請保留原桌' }
  const nums = [...new Set((tableNumbers || []).map(String).filter(Boolean))]
  if (!nums.length) return { ok: false, error: '請至少選一張桌' }
  const tables = tableService.listAll()
  const original = bookingTableNumbers(booking)
  if (tables.some(t => heldBy(t, bookingId) && ['dining', 'cleaning'].includes(t.status))) return { ok: false, error: '此組已入座或離席，無法重新選桌' }
  const wasHeld = original.some(n => {
    const t = tables.find(t => String(t.number) === n)
    return t?.status === 'reserved' && heldBy(t, bookingId)
  })
  const kind = wasHeld ? 'hold' : lockKindFor({ date: booking.date, timeSlot: booking.timeSlot, now })
  const available = kind === 'preassign' ? new Set(preassignableTables(1, { bookingId, date: booking.date, timeSlot: booking.timeSlot, now }).map(t => String(t.number))) : null
  const picked = []
  const floors = new Set()
  for (const n of nums) {
    const t = tables.find(t => String(t.number) === n)
    if (!t) return { ok: false, error: `桌位 ${n} 不存在` }
    if (!isTableUsableOnDate(t, booking.date)) return { ok: false, error: `${n} 停用／維修中` }
    const ownReserved = t.status === 'reserved' && heldBy(t, bookingId)
    if (!ownReserved && (kind === 'hold' ? t.status !== 'vacant' : !available.has(n))) return { ok: false, error: occupiedError(n, t) }
    picked.push(t)
    floors.add(t.floor)
  }
  if (floors.size > 1) return { ok: false, error: '併桌必須在同一樓層，請改選同層的桌' }
  if (Number(booking.guests) > squeezeSeats(picked)) return { ok: false, error: squeezeShortError(picked, booking.guests) }
  const updatedAt = now.toISOString()
  const nextTables = tables.map(t => {
    const n = String(t.number)
    if (nums.includes(n) && kind === 'hold') return { ...t, status: 'reserved', currentBookingId: bookingId, currentRef: null, seatedAt: null, mergedWith: null, blockReason: null, updatedAt }
    if (original.includes(n) && !nums.includes(n) && t.status === 'reserved' && heldBy(t, bookingId)) return { ...t, status: 'vacant', currentBookingId: null, currentRef: null, seatedAt: null, mergedWith: null, blockReason: null, updatedAt }
    return t
  })
  // localStorage 兩份資料寫入失敗時還原快照；不留下半組改桌。
  const keys = ['chicken_tables_v3', 'chicken_bookings_v1']
  const snapshots = keys.map(key => localStore.getItem(key))
  try {
    const written = tableService.bulkWrite(nextTables)
    if (!written.ok) return written
    const changed = bookingService.assignTables(bookingId, nums)
    if (!changed) throw new Error('訂位不存在')
    return { ok: true, booking: changed, tableNumbers: nums, kind }
  } catch {
    try { keys.forEach((key, i) => snapshots[i] == null ? localStore.removeItem(key) : localStore.setItem(key, snapshots[i])) }
    catch { return { ok: false, error: '裝置儲存異常，請重新整理確認桌況後再操作' } }
    return { ok: false, error: '改桌儲存失敗，原配桌已保留，請重試' }
  }
}

// 已入座整組换桌：保留訂位與原用餐起點，撤出的桌待清潔；不重走 arrival。
// confirmedConflictTables 僅涵蓋店員已看過並勾選確認的預配／團保桌。
// B6「點錯修正」：撤出的原桌若入座未滿 QUICK_FIX_MOVE_MS（5 分鐘，看那張桌自己的 seatedAt）→ 客人根本還沒用過，
//   直接回空桌，不變待清（過去 0 分鐘的桌也變待清，外場被叫去清一張乾淨的桌，店員因此不敢改）；滿 5 分鐘照舊待清。
//   只動本筆持有的原桌（own() 已要求原桌全部 currentBookingId＝本筆；別組的桌本來就不在 original 裡）。
//   沒有 seatedAt（舊資料 reserved 鎖桌）一律照舊待清——保守，不猜。回傳 freedTables／cleaningTables 給呈現層講清楚。
//   復原（undoSeatedMove）本來就接受「待清或空桌、且沒人持有」的原桌，空桌被別組坐走就安全失敗。
export const QUICK_FIX_MOVE_MS = 5 * 60 * 1000
// 原桌入座未滿 5 分鐘＝點錯修正（B6）。seatedAt 缺或無效 → false（照舊待清）。
// seatedAt 比現在晚：1 分鐘內當成時鐘誤差（算 0 分鐘）；晚超過 1 分鐘＝他台時鐘明顯偏差、無從判斷坐了多久 →
// 不視為點錯修正，照舊轉待清（保守：寧可多清一次桌，不把可能用過的桌直接放給下一組）。
export const QUICK_FIX_CLOCK_SKEW_MS = 60 * 1000
export function isQuickFixMove(table, now = new Date()) {
  const at = table?.status === 'dining' && table.seatedAt ? new Date(table.seatedAt).getTime() : NaN
  if (!Number.isFinite(at)) return false
  const elapsed = new Date(now).getTime() - at
  if (elapsed < -QUICK_FIX_CLOCK_SKEW_MS) return false
  return elapsed < QUICK_FIX_MOVE_MS
}

export function replaceSeatedBookingTables(bookingId, tableNumbers, { now = new Date(), confirmedConflictTables = [], confirmedWarningSignature, originalTableNumbers } = {}) {
  const booking = bookingService.getById(bookingId)
  if (!booking || booking.status !== 'arrived') return { ok: false, error: '僅已入座訂位可調整位子' }
  const original = bookingTableNumbers(booking)
  if (!original.length) return { ok: false, error: '訂位無桌位資料' }
  if (originalTableNumbers && JSON.stringify(original) !== JSON.stringify(originalTableNumbers.map(String))) return { ok: false, error: '原配桌已被更動，請重新開啟換桌' }
  const nums = [...new Set((tableNumbers || []).map(String).filter(Boolean))]
  if (!nums.length) return { ok: false, error: '請至少選一張桌' }
  const tables = tableService.listAll()
  // legacy 同組 reserved 可一起修正，但來源必須仍全部由本訂位持有。
  const own = t => heldBy(t, bookingId) && !t.currentRef && ['dining', 'reserved'].includes(t.status)
  if (original.some(n => !own(tables.find(t => String(t.number) === n)))) return { ok: false, error: '原桌已被更動或由其他組使用，請重新確認桌況' }
  const conflicts = timeConflictTableNumbers({ bookingId, date: formatDate(now), mode: 'now', now })
  const settings = getSettings()
  const allBookings = bookingService.listAll()
  const window = assignmentWindow({ mode: 'now', date: formatDate(now), now }, settings)
  const overridden = nums.flatMap(n => preassignConflicts(allBookings, n, { date: formatDate(now), excludeBookingId: bookingId, window }, settings)).filter(c => c.willRelease)
  const hasConflicts = nums.some(n => conflicts.has(n))
  if (hasConflicts && confirmedWarningSignature !== seatedMoveWarningSignature(bookingId, nums, { bookings: allBookings, groups: groupService.listAll(), tables, settings, now })) return { ok: false, error: '桌位保留已改變，請重新確認警示' }
  if (allBookings.some(b => String(b.id) !== String(bookingId) && b.status === 'arrived' && b.date === formatDate(now) && bookingTableNumbers(b).some(n => nums.includes(n)))) return { ok: false, error: '目標桌仍屬於另一組已入座客人，請重新確認桌況' }
  const picked = []
  const floors = new Set()
  for (const n of nums) {
    const t = tables.find(t => String(t.number) === n)
    if (!t) return { ok: false, error: `桌位 ${n} 不存在` }
    if (!isTableUsableOnDate(t, formatDate(now))) return { ok: false, error: outOfServiceError(n) }
    if (!(original.includes(n) && own(t)) && (t.status !== 'vacant' || t.currentBookingId || t.currentRef)) return { ok: false, error: occupiedError(n, t) }
    if (conflicts.has(n) && !confirmedConflictTables.map(String).includes(n)) return { ok: false, error: `${n} 有其他訂位／團體保留，請重新確認警示` }
    picked.push(t)
    floors.add(t.floor)
  }
  if (floors.size > 1) return { ok: false, error: '併桌必須在同一樓層，請改選同層的桌' }
  // 人數未填：暫記的席數不是真人數，不拿來擋（6 人桌的兩位客人要能換到 4 人桌）
  if (knownGuests(booking) > squeezeSeats(picked)) return { ok: false, error: squeezeShortError(picked, booking.guests) }
  const start = tables.find(t => String(t.number) === original[0])?.seatedAt
    || original.map(n => tables.find(t => String(t.number) === n)?.seatedAt).find(Boolean)
    || booking.actualArrivalTime || null
  const updatedAt = now.toISOString()
  const freedTables = []
  const cleaningTables = []
  const next = tables.map(t => {
    const n = String(t.number)
    if (nums.includes(n)) return { ...t, status: 'dining', currentBookingId: bookingId, currentRef: null, seatedAt: original.includes(n) ? (t.seatedAt || start) : start, mergedWith: null, blockReason: null, updatedAt }
    if (original.includes(n) && heldBy(t, bookingId)) {
      const quickFix = isQuickFixMove(t, now)
      ;(quickFix ? freedTables : cleaningTables).push(n)
      return { ...t, status: quickFix ? 'vacant' : 'cleaning', currentBookingId: null, currentRef: null, seatedAt: null, mergedWith: null, blockReason: null, updatedAt }
    }
    return t
  })
  const keys = ['chicken_tables_v3', 'chicken_bookings_v1']
  const snapshots = keys.map(key => localStore.getItem(key))
  try {
    const written = tableService.bulkWrite(next)
    if (!written.ok) return written
    const assigned = bookingService.assignTables(bookingId, nums)
    if (!assigned) throw new Error('訂位不存在')
    const changed = syncUnknownGuests(assigned, nums)
    // releasedPreassigns：被這次換桌解除的他筆預配（復原 undoSeatedMove 時由呼叫端交給 restoreOverriddenAssignment 還回去）
    const releasedPreassigns = []
    for (const id of new Set(overridden.map(c => c.booking.id))) {
      const released = releaseOverriddenAssignment(id)
      if (!released.ok) throw new Error('預配解除失敗')
      releasedPreassigns.push({ bookingId: id, name: allBookings.find(b => String(b.id) === String(id))?.name || '', tableNumbers: released.tableNumbers || [], released: released.released || [] })
    }
    return { ok: true, booking: changed, tableNumbers: nums, releasedPreassigns, freedTables, cleaningTables }
  } catch {
    try { keys.forEach((key, i) => snapshots[i] == null ? localStore.removeItem(key) : localStore.setItem(key, snapshots[i])) }
    catch { return { ok: false, error: '裝置儲存異常，請重新整理確認桌況後再操作' } }
    return { ok: false, error: '換桌儲存失敗，原配桌已保留，請重試' }
  }
}

// === 已入座換桌的復原（D1：換錯桌一下倒回）===
// 換桌前先拍快照（換桌會把原桌改成待清、currentBookingId 清掉，事後查不回原本的入座時間）：
//   { bookingId, from: [{ number, status, seatedAt }] }（主桌在前）
export function seatedMoveSnapshot(bookingId) {
  const booking = bookingService.getById(bookingId)
  if (!booking || booking.status !== 'arrived') return null
  const from = bookingTableNumbers(booking).map(n => {
    const t = tableService.getByNumber(n)
    return { number: String(n), status: t?.status === 'reserved' ? 'reserved' : 'dining', seatedAt: t?.seatedAt || null }
  })
  return from.length ? { bookingId, from } : null
}

// 復原鐵律（與 undoClearTable／undoSeatBooking 同口徑）：
//   - 訂位仍是 arrived、桌組仍是換過去的那幾張（期間又換桌／離席就不動）
//   - 新桌仍由本筆用餐中（沒被清掉、沒被別組接手）
//   - 原桌必須「仍是待清或空桌、且沒有人持有」、今日可用 → 才搶回；任一張被下一組用了 → 整組不動、安全失敗
// 成功：原桌倒回換桌前（用餐中＋原入座時間）、新桌回空桌、訂位桌號寫回原桌。
export function undoSeatedMove(snap = {}, toTableNumbers = []) {
  const { bookingId, from = [] } = snap || {}
  const booking = bookingId != null ? bookingService.getById(bookingId) : null
  if (!booking) return { ok: false, error: '訂位不存在' }
  if (booking.status !== 'arrived') return { ok: false, error: `${booking.name || '這組'} 已離席或狀態已變更，未復原` }
  const fromNums = from.map(f => String(f.number))
  const toNums = [...new Set((toTableNumbers || []).map(String))]
  const nums = bookingTableNumbers(booking)
  // code／tableNumber 只供呈現層（utils/tableUndo）講清楚是哪種情況；判斷邏輯不變
  if (!fromNums.length || !toNums.length || nums.length !== toNums.length || nums.some(n => !toNums.includes(n))) {
    return { ok: false, code: 'tables-changed', currentTables: nums, error: '這組的桌位已再被更動，未復原' }
  }
  for (const n of toNums) {
    if (fromNums.includes(n)) continue
    const t = tableService.getByNumber(n)
    if (!t || t.status !== 'dining' || !heldBy(t, bookingId) || t.currentRef) return { ok: false, code: 'new-table-changed', tableNumber: n, error: '這組的桌位已再被更動，未復原' }
  }
  for (const n of fromNums) {
    if (toNums.includes(n)) continue
    const t = tableService.getByNumber(n)
    if (!t) return { ok: false, error: `桌位 ${n} 不存在` }
    const free = ['cleaning', 'vacant'].includes(t.status) && t.currentBookingId == null && !t.currentRef
    if (!free) return { ok: false, code: 'table-occupied', tableNumber: n, error: `${n} 已被下一組使用（${statusZh(t.status)}），未復原` }
    if (!tableUsableToday(t)) return { ok: false, error: outOfServiceError(n) }
  }
  toNums.filter(n => !fromNums.includes(n)).forEach(n => tableService.clearTable(n))
  from.forEach(f => tableService.setStatus(f.number, f.status === 'reserved' ? 'reserved' : 'dining', {
    currentBookingId: bookingId, currentRef: null, seatedAt: f.status === 'reserved' ? null : (f.seatedAt || null),
  }))
  bookingService.assignTables(bookingId, fromNums)
  syncUnknownGuests(booking, fromNums)
  return { ok: true, tableNumbers: fromNums }
}

export function moveTable(bookingId, newTableNumber) {
  const booking = bookingService.getById(bookingId)
  if (!booking || !booking.assignedTableId) return { ok: false, error: '訂位無桌位資料' }
  if (booking.status === 'arrived') return replaceSeatedBookingTables(bookingId, [newTableNumber])
  // 併桌（大組多桌）暫不支援單桌換位（會留下孤兒額外桌）；請先清桌再重新帶位。
  if ((booking.extraTableIds || []).length) {
    return { ok: false, error: '併桌的大組請先整組清桌，再重新帶位' }
  }
  const oldNumber = booking.assignedTableId
  if (oldNumber === newTableNumber) return { ok: false, error: '同桌無需換桌' }
  const newTable = tableService.getByNumber(newTableNumber)
  if (!newTable) return { ok: false, error: '目標桌位不存在' }
  if (!tableUsableToday(newTable)) return { ok: false, error: outOfServiceError(newTableNumber) }
  if (newTable.status !== 'vacant') return { ok: false, error: '目標桌位非空桌' }
  if (Number(booking.guests) > squeezeSeats([newTable])) return { ok: false, error: '目標桌容量不足' }

  // 釋放舊桌（僅限仍由本訂位持有）、佔用新桌（依原本的語意）
  const oldTable = tableService.getByNumber(oldNumber)
  const wasDining = booking.status === 'arrived'
  const wasHeld = !wasDining && assignmentKind(booking, oldTable) === 'held'
  if (heldBy(oldTable, bookingId)) tableService.clearTable(oldNumber)
  if (wasDining) tableService.seatTable(newTableNumber, bookingId)
  else if (wasHeld) tableService.reserveTable(newTableNumber, bookingId)
  bookingService.assignTable(bookingId, newTableNumber)
  return { ok: true }
}

// === 散客帶位的短復原（A5）===
// 復原剛帶位的散客：這筆 booking 是入座動作自己建立的（source walkin），復原＝當作沒發生過。
//   remove=true → 直接刪掉這筆（不在報表留一筆「散客取消」）；false（角色無刪除權）→ 退回取消，
//   並標 autoFlag:'walkin-undo' 供統計排除。
// 桌：只清仍由本筆用餐中的桌（復原鐵律：不清別組的桌）；任一張已被別組接手 → 整組不動、安全失敗。
export function undoWalkInSeat(bookingId, { remove = true } = {}) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  if (booking.status !== 'arrived' || booking.source !== 'walkin') return { ok: false, error: '已無法復原（這筆訂位的狀態已被更動）' }
  const nums = bookingTableNumbers(booking)
  const taken = nums.filter(n => {
    const t = tableService.getByNumber(n)
    if (!t) return false
    if (t.status === 'dining' && heldBy(t, bookingId) && !t.currentRef) return false
    if (t.status === 'vacant' && t.currentBookingId == null && !t.currentRef) return false
    return true
  })
  if (taken.length) return { ok: false, code: 'table-occupied', error: `${taken.join('、')} 已被別組使用，未復原` }
  nums.forEach(n => { if (heldBy(tableService.getByNumber(n), bookingId)) tableService.clearTable(n) })
  if (remove) {
    bookingService.remove(bookingId)
    return { ok: true, tableNumbers: nums, removed: true }
  }
  bookingService.update(bookingId, { status: 'cancelled', assignedTableId: null, extraTableIds: [], autoFlag: 'walkin-undo' })
  return { ok: true, tableNumbers: nums, removed: false }
}

// === 依佔用區間會撞桌的桌號（建議桌／候選排除用）===
// 佔用區間依動作語意算（capacity.assignmentWindow）：
//   mode 'hold'（預設，會鎖桌）/ 'preassign'（只記在訂位上）/ 'now'（立即入座）；now 可注入。
// 排除：當日其他有效訂位已預配/持有、且其用餐區間與佔用區間重疊的桌（capacity.overlappingBookedTables），
// 加上當日團體保留（有效團、未釋出、未入座的梯次圈桌，與桌況圖 🚌 標記同口徑）。
export function timeConflictTableNumbers({ bookingId, date, timeSlot, mode = 'hold', now = new Date() } = {}) {
  const day = date || formatDate(now)
  const settings = getSettings()
  const window = assignmentWindow({ mode, timeSlot, date: day, now }, settings)
  const set = overlappingBookedTables(
    bookingService.listAll(), { date: day, window, excludeBookingId: bookingId }, settings)
  const groups = groupService.listAll()
    .filter(g => g.date === day && !['cancelled', 'completed'].includes(g.status))
  Object.entries(buildGroupHolds(groups, tableService.listAll())).forEach(([n, v]) => {
    if (v?.holds?.length) set.add(String(n))
  })
  return set
}

// === 找適合容量的空桌（給「指派桌」UI 用）===
// 排序邏輯：
// 1) 坐得下的桌優先（要擠一擠才坐得下的排後面，見 capacity.squeezeSeats）；再看最小容量浪費（capacity - partySize 越小越好）
// 2) 1F 優先（行動方便、走道近）
// 3) 桌號字典序
// opts（可選）＝{ bookingId, date, timeSlot, mode, now }：帶了就再排除「依佔用區間會撞桌」的桌
//   （timeConflictTableNumbers）。建議桌、新增表單候選、訂位卡「建議桌 N」全部走這一條，不各算各的。
//   只有「建議／候選」才帶 opts；現場指派/帶位的可點選集合一律不帶（不可縮小，預配/團保靠警示＋勾選解鎖）。
// opts.preferFloor（2026-11-27 C 包）：店員目前看的樓層——容量合適的前提下排前面（utils/floorPreference，排序偏好不是硬限制）。
export function findSuitableTables(partySize, opts = null) {
  const today = opts?.now ? formatDate(opts.now) : todayStr()
  const conflicts = opts ? timeConflictTableNumbers(opts) : null
  const sorted = tableService.listAll()
    .filter(t => isTableUsableOnDate(t, today) && t.status === 'vacant' && squeezeSeats([t]) >= partySize)
    .filter(t => !conflicts || !conflicts.has(String(t.number)))
    .sort(bySuitability(partySize))
  return opts?.preferFloor ? preferFloorFirst(sorted, partySize, opts.preferFloor) : sorted
}

// 候選排序（findSuitableTables 與預配型候選共用）：浪費小 → 1F 優先 → 桌號
function bySuitability(partySize) {
  return (a, b) => {
    // 要擠一擠才坐得下的桌排在坐得下的桌之後（只有沒有剛好坐得下的桌才會建議超坐）
    const overA = Math.max(0, partySize - (Number(a.capacity) || 0))
    const overB = Math.max(0, partySize - (Number(b.capacity) || 0))
    if (overA !== overB) return overA - overB
    const wasteA = a.capacity - partySize
    const wasteB = b.capacity - partySize
    if (wasteA !== wasteB) return wasteA - wasteB
    if (a.floor !== b.floor) return a.floor === '1F' ? -1 : 1
    return String(a.number).localeCompare(String(b.number))
  }
}

// === 預配型（不鎖桌）的可選桌 ===
// 預配只記在訂位上、不動桌況 → 桌子不必「此刻」空著，只要此刻的佔用不會延續進預配區間
// [時段, 時段+佔位)（capacity.assignmentWindow 'preassign'）：
//   用餐中 → 依 seatedAt 推估到何時（occupiedWindow）；鎖桌 → 那筆的鎖桌區間；待清 → 清桌緩衝；
//   手動不可用（blocked）→ 當日都不行；依日期的維修停用 → isTableUsableOnDate。
// 例：09:00 時 105 正在用餐、推估 10:40 結束 → 18:00 的預配可以選 105。
// 這是「可點選集合」：不排除他筆預配／團保（那些走警示＋「將解除／會保留」，與指派模式同口徑）。
// 非今天不看此刻桌況（未來日的桌況與今天無關）。now 可注入（測試固定時間）。
export function preassignableTables(partySize, { bookingId, date, timeSlot, now = new Date() } = {}) {
  const day = date || formatDate(now)
  const settings = getSettings()
  const window = assignmentWindow({ mode: 'preassign', timeSlot, date: day, now }, settings)
  const isToday = day === formatDate(now)
  return tableService.listAll()
    .filter(t => isTableUsableOnDate(t, day) && squeezeSeats([t]) >= partySize)
    .filter(t => {
      if (!isToday || t.status === 'vacant' || heldBy(t, bookingId)) return true
      if (!window) return false
      const occ = occupiedWindow(t, now, settings)
      return !rangesOverlap(occ.start, occ.end, window.start, window.end - window.start)
    })
    .sort(bySuitability(partySize))
}

// 預配型的「建議／候選」：可選桌再排除與預配區間重疊的他筆預配／鎖桌，以及今日團保
// （timeConflictTableNumbers，與鎖桌型候選同一支 helper，只差 mode）。第一張＝建議桌。
export function findPreassignCandidates(partySize, opts = {}) {
  const conflicts = timeConflictTableNumbers({ ...opts, mode: 'preassign' })
  const list = preassignableTables(partySize, opts).filter(t => !conflicts.has(String(t.number)))
  return opts?.preferFloor ? preferFloorFirst(list, partySize, opts.preferFloor) : list
}

// 幫一筆今日訂位挑桌（新增表單、現場新增面板、訂位卡「建議桌」、現場指派模式的建議）：
// 依鎖桌時機（capacity.lockKindFor）分流 → { kind:'hold'|'preassign', tables }（已排序、第一張＝建議）。
//   hold      ＝現在就鎖桌：此刻空桌、依鎖桌區間不撞他筆（findSuitableTables mode 'hold'）
//   preassign ＝只預配：findPreassignCandidates
export function findReserveCandidates(partySize, { bookingId, date, timeSlot, now = new Date(), preferFloor = null } = {}) {
  const kind = lockKindFor({ date, timeSlot, now })
  const tables = kind === 'hold'
    ? findSuitableTables(partySize, { bookingId, date, timeSlot, mode: 'hold', now, preferFloor })
    : findPreassignCandidates(partySize, { bookingId, date, timeSlot, now, preferFloor })
  return { kind, tables }
}

// 取得「最佳建議桌」— 上面排序的第一張（opts 同 findSuitableTables：帶時段就不建議會撞桌的桌）
export function suggestTable(partySize, opts = null) {
  const list = findSuitableTables(partySize, opts)
  return list[0] || null
}

// === 覆蓋預配後，解除被覆蓋那筆的桌號 ===
// 現場指派／帶位／候位入座／換桌時店員確認「仍要覆蓋」某筆訂位的預配：警示寫的是「○○ 將變回未配桌」，
// 過去程式卻沒這樣做 → 兩筆訂位同時聲稱擁有同一張桌，之後按「客人到了」就撞桌。
// 這裡把被覆蓋那筆的主桌＋額外桌一起解除（booking 回到未配桌，卡片重新長出「指派桌位」）；
// 它仍持有（reserved）的其他桌一併釋出，不留孤兒 reserved 桌。只處理尚未到店（confirmed/pending）的訂位。
export function releaseOverriddenAssignment(bookingId) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  if (!['confirmed', 'pending'].includes(booking.status)) {
    return { ok: false, error: '這筆訂位已不是待到狀態，未解除桌號' }
  }
  const tableNumbers = bookingTableNumbers(booking)
  const released = []
  for (const n of tableNumbers) {
    const t = tableService.getByNumber(n)
    if (t && t.status === 'reserved' && heldBy(t, bookingId)) {
      tableService.clearTable(n)
      released.push(n)
    }
  }
  bookingService.unassignTable(bookingId)
  return { ok: true, tableNumbers, released }
}

// 某張桌「此刻被別組佔著」會佔到什麼時候（還原預配前的撞桌判定用；分鐘，本地時間）。
//   reserved（別筆鎖桌）→ 那筆的鎖桌區間（assignmentWindow 'hold'）
//   dining → [現在, max(入座＋佔位, 現在＋清桌緩衝))：超時未走的也還佔著
//   cleaning → [現在, 現在＋清桌緩衝)
//   其他（團體用餐、停用等查不到時間）→ 保守視為 [現在, 現在＋佔位)；blocked 無結束時間 → 到當日結束
function occupiedWindow(table, now, settings) {
  const nowMin = now.getHours() * 60 + now.getMinutes()
  const occ = occupancyMinutes(settings)
  const buffer = Number(settings.cleanupBufferMin) || 10   // 與 occupancyMinutes 同一個預設
  if (table.status === 'reserved' && table.currentBookingId) {
    const holder = bookingService.getById(table.currentBookingId)
    const w = holder?.timeSlot ? assignmentWindow({ mode: 'hold', timeSlot: holder.timeSlot, date: holder.date, now }, settings) : null
    if (w) return w
  }
  if (table.status === 'dining' && table.seatedAt) {
    const s = new Date(table.seatedAt)
    const seatedMin = formatDate(s) === formatDate(now) ? s.getHours() * 60 + s.getMinutes() : nowMin
    return { start: nowMin, end: Math.max(seatedMin + occ, nowMin + buffer) }
  }
  if (table.status === 'cleaning') return { start: nowMin, end: nowMin + buffer }
  if (table.status === 'blocked') return { start: nowMin, end: 48 * 60 }
  return { start: nowMin, end: nowMin + occ }
}

// releaseOverriddenAssignment 的反向（帶位／指派按「復原」時把被解除的預配還回去）。
// snapshot＝release 的回傳值加上 bookingId：{ bookingId, tableNumbers, released }。
// 與其他復原同口徑：
//   - 只在那筆「仍是待到、且仍未配桌」時才寫回桌號（期間若已被重新指派別桌，不覆寫別人的結果）
//   - 寫回前逐桌檢查：此刻被別組鎖住／入座／待清、且佔用區間與這筆的用餐區間重疊 → 不寫回，
//     回 code:'table-taken' 與原因（寫回只會讓他到店時被 S1 擋下，toast 卻說已還原）
//   - 原本鎖著（released）的桌只在「仍是空桌」時才重新鎖回；被別組佔走的不搶，維持預配（notRelocked 回報）
// now 可注入（測試固定時間）。
export function restoreOverriddenAssignment({ bookingId, tableNumbers = [], released = [] } = {}, { now = new Date() } = {}) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  if (!['confirmed', 'pending'].includes(booking.status)) {
    return { ok: false, error: '這筆訂位已不是待到狀態，未還原預配' }
  }
  if (bookingTableNumbers(booking).length) return { ok: false, error: '這筆訂位已重新配桌，未覆寫' }
  const nums = [...new Set((tableNumbers || []).map(String).filter(Boolean))]
  if (!nums.length) return { ok: false, error: '沒有可還原的桌號' }
  const settings = getSettings()
  for (const n of nums) {
    const t = tableService.getByNumber(n)
    if (!t || t.status === 'vacant' || heldBy(t, bookingId)) continue
    if (bookingOverlapsWindow(booking, occupiedWindow(t, now, settings), settings)) {
      const who = ['dining', 'reserved'].includes(t.status) ? occupantName(t) : null
      return {
        ok: false,
        code: 'table-taken',
        error: who ? `${n} 目前由 ${who} 使用` : `${n} 目前${statusZh(t.status)}`,
      }
    }
  }
  bookingService.assignTables(bookingId, nums)
  const relocked = []
  for (const n of (released || []).map(String)) {
    const t = tableService.getByNumber(n)
    if (t && t.status === 'vacant') {
      tableService.reserveTable(n, bookingId)
      relocked.push(n)
    }
  }
  const notRelocked = (released || []).map(String).filter(n => !relocked.includes(n))
  return { ok: true, tableNumbers: nums, relocked, notRelocked }
}

// 現場指派（assignBookingToTable）的復原：只在「這筆仍是待到、仍指向這張桌、沒有額外桌」時解除，
// 桌只在「仍由這筆持有且是 reserved」時才釋出（已入座／被別組接走的桌不動）。
// 只清不搶——不會把桌寫成任何人的佔用。
export function undoAssignBooking(bookingId, tableNumber) {
  const booking = bookingService.getById(bookingId)
  if (!booking) return { ok: false, error: '訂位不存在' }
  if (booking.status !== 'confirmed' || String(booking.assignedTableId) !== String(tableNumber)
    || (booking.extraTableIds || []).length) {
    return { ok: false, error: '這筆訂位已被更動，無法復原指派' }
  }
  const t = tableService.getByNumber(tableNumber)
  if (t && t.status === 'reserved' && heldBy(t, bookingId)) tableService.clearTable(tableNumber)
  bookingService.unassignTable(bookingId)
  return { ok: true }
}

// === 大組多桌組合建議（單桌裝不下時的併桌建議）===
// 候選 = 今日可用 + vacant 桌，再排除「依佔用區間會撞桌」的桌（timeConflictTableNumbers：時段重疊的他筆
// 預配／鎖桌、今日團保）——與單桌建議 suggestTable 同一支 helper。過去只看 vacant，會推薦有預配的桌和
// 團體保留桌，店員照著選才被警示擋下（尖峰時白走一趟）。只影響「建議」；可點選集合不縮小（預配/團保靠警示＋勾選解鎖）。
// opts 同 findSuitableTables（預設 mode 'now'＝現在入座的佔用區間 [現在, 現在＋佔位)）。
// ★ 併桌一律「同一樓層」（一組客人不可能分坐兩層）。
// 每個樓層內：
//   1) 桌數最少 → 2) 空位（浪費）最少 → 3) 桌與桌在平面圖上最靠近（真的併得起來）。
//   過去用「容量大優先」貪婪湊，9 位會給 6+6（12 席、浪費 3），明明 4+6（10 席）就夠、
//   且隔壁兩桌直接併（店主 2026-10 回報：該推 107/110 卻推 101+102）。
// 跨樓層：桌數少 → 浪費少 → 1F 優先。
// 沒有任何單一樓層能湊夠 → 回座位最多的單層（該層全部可用桌，enough:false），由 UI 提示改候位/分桌。
// ★ 擠一擠（capacity.squeezeSeats，每桌可多坐 SQUEEZE_PER_TABLE 位）：先找「原席數就坐得下」的組合（任何樓層）；
//   全部樓層都湊不到才改用擠一擠容量再找一次，找到就標 squeezed:true（UI 要講明是擠一擠建議）。
//   例：13 位、只剩兩張 6 人桌 → 原席 12 不夠、擠一擠 14 夠 → 建議兩桌＋squeezed。
// 回傳 { tableNumbers, seats（原席數合計）, maxSeats（擠一擠上限）, enough, squeezed, floor }。
export function suggestTableCombo(partySize, opts = {}) {
  const need = Math.max(0, Number(partySize) || 0)
  const today = opts?.now ? formatDate(opts.now) : todayStr()
  const conflicts = timeConflictTableNumbers({ date: today, mode: 'now', ...opts })
  const pool = tableService.listAll()
    .filter(t => isTableUsableOnDate(t, today) && t.status === 'vacant' && (Number(t.capacity) || 0) > 0)
    .filter(t => !conflicts.has(String(t.number)))
  return suggestComboFromPool(pool, need, { preferFloor: opts?.preferFloor || null })
}

// suggestTableCombo 的純函式核心：給定「可選桌池」與人數，挑最佳組合（規則同上，含擠一擠退路）。
// 規劃頁「當日排位」用它對未來日的可選桌池（daySeatingPlan.assignableTables）出建議——不讀今日桌況。
// opts.preferFloor：目前樓層的組合桌數相同、座位最多多 2 席 → 優先（utils/floorPreference.preferFloorCombo）。
export function suggestComboFromPool(poolInput = [], partySize = 0, { preferFloor = null } = {}) {
  const need = Math.max(0, Number(partySize) || 0)
  const pool = (poolInput || []).filter(t => (Number(t.capacity) || 0) > 0)
  const floors = [...new Set(pool.map(t => t.floor))]
  const pickBest = (extra) => {
    const perFloor = floors.map(f => bestComboOnFloor(pool.filter(t => t.floor === f), need, f, extra))
    const enoughFloors = perFloor.filter(r => r.enough)
      .sort((a, b) =>
        a.tableNumbers.length - b.tableNumbers.length ||
        a.effSeats - b.effSeats ||
        (a.floor === b.floor ? 0 : a.floor === '1F' ? -1 : 1))
    return { best: preferFloorCombo(enoughFloors, preferFloor), perFloor }
  }
  const finish = (r, squeezed) => {
    const picked = pool.filter(t => r.tableNumbers.includes(String(t.number)))
    return { tableNumbers: r.tableNumbers, seats: r.seats, maxSeats: squeezeSeats(picked), enough: r.enough, squeezed, floor: r.floor }
  }
  const raw = pickBest(0)
  if (raw.best) return finish(raw.best, false)
  const squeezed = pickBest(SQUEEZE_PER_TABLE)
  if (squeezed.best) return finish(squeezed.best, true)
  const partial = raw.perFloor.sort((a, b) => b.seats - a.seats)[0]
  return partial ? finish(partial, false) : { tableNumbers: [], seats: 0, maxSeats: 0, enough: false, squeezed: false, floor: null }
}

const byTableNumber = (a, b) => String(a.number).localeCompare(String(b.number))
const tableCenter = (t) => ({
  x: (Number(t.x) || 0) + (Number(t.w) || 0) / 2,
  y: (Number(t.y) || 0) + (Number(t.h) || 0) / 2,
})

// 單一樓層的最佳組合。先在「容量組成」層級列舉（桌型種類很少：4P/6P…，列舉量極小），
// 一旦座位 ≥ 需求就停止往下加桌（再加只會更浪費），取桌數最少、再浪費最少的組成；
// 同分的組成再比「挑出來的實際桌子」誰最緊湊。
// extra＝每桌額外可坐的位數（0＝原席數；SQUEEZE_PER_TABLE＝擠一擠口徑）。
// 回傳的 seats 一律是「原席數」合計；effSeats 是本次口徑（含 extra）的合計，用來比較。
function bestComboOnFloor(list, need, floor, extra = 0) {
  const effCap = (t) => (Number(t.capacity) || 0) + extra
  const rawSum = (arr) => arr.reduce((s, t) => s + (Number(t.capacity) || 0), 0)
  const total = list.reduce((s, t) => s + effCap(t), 0)
  if (total < need || need <= 0) {
    // 湊不夠：回該層全部可用桌（座位最多的 partial）
    const all = [...list].sort(byTableNumber)
    return { tableNumbers: all.map(t => String(t.number)), seats: rawSum(all), effSeats: total, enough: total >= need && all.length > 0, floor }
  }
  const groups = new Map()
  for (const t of list) {
    const c = effCap(t)
    if (!groups.has(c)) groups.set(c, [])
    groups.get(c).push(t)
  }
  const caps = [...groups.keys()].sort((a, b) => b - a)

  // 列舉容量組成：counts[i] = 取幾張 caps[i]
  let best = null // { count, seats, mixes: [counts[]] }
  const counts = new Array(caps.length).fill(0)
  const walk = (i, seats, count) => {
    if (best && count > best.count) return
    if (seats >= need) {
      if (!best || count < best.count || (count === best.count && seats < best.seats)) {
        best = { count, seats, mixes: [[...counts]] }
      } else if (count === best.count && seats === best.seats) {
        best.mixes.push([...counts])
      }
      return
    }
    if (i >= caps.length) return
    const max = groups.get(caps[i]).length
    for (let k = max; k >= 0; k--) {
      counts[i] = k
      walk(i + 1, seats + k * caps[i], count + k)
    }
    counts[i] = 0
  }
  walk(0, 0, 0)

  // 依組成挑實際桌：以每張候選桌為錨點，各容量取離錨點最近的 k 張；總距離最小者勝（同分依桌號）。
  let pick = null // { score, tables }
  for (const mix of best.mixes) {
    const anchors = [...list].filter(t => mix[caps.indexOf(effCap(t))] > 0).sort(byTableNumber)
    for (const anchor of anchors) {
      const ac = tableCenter(anchor)
      const dist = (t) => { const c = tableCenter(t); return Math.hypot(c.x - ac.x, c.y - ac.y) }
      const chosen = []
      caps.forEach((cap, i) => {
        if (!mix[i]) return
        const near = [...groups.get(cap)].sort((a, b) => dist(a) - dist(b) || byTableNumber(a, b))
        chosen.push(...near.slice(0, mix[i]))
      })
      const score = chosen.reduce((s, t) => s + dist(t), 0)
      if (!pick || score < pick.score - 1e-9) pick = { score, tables: chosen }
    }
  }
  const tables = pick.tables.sort(byTableNumber)
  return { tableNumbers: tables.map(t => String(t.number)), seats: rawSum(tables), effSeats: best.seats, enough: true, floor }
}

// === 停用/維修 × 團體圈桌的衝突檢查（integration 層：tableService 看不到團體資料）===
// 找出「日期落在 [from, to] 窗內、仍有效（非取消/完成）、圈到此桌」的第一張團單；to 空 = 無限期。
function groupHoldConflict(tableNumber, from, to) {
  const num = String(tableNumber)
  return groupService.listAll().find(g =>
    g.date && g.date >= from && (!to || g.date <= to)
    && !['cancelled', 'completed'].includes(g.status)
    && groupTableNumbers(g).map(String).includes(num)
  ) || null
}

// 佈局編輯器唯一擁有寫入權的欄位。其餘（status/currentBookingId/currentRef/seatedAt/mergedWith/
// blockReason/outage 等現場即時狀態）不屬於編輯器，存檔時一律沿用本機當下值。
const LAYOUT_FIELDS = ['capacity', 'floor', 'x', 'y', 'w', 'h', 'rotation', 'zoneId', 'isActive']

// 批次寫入（佈局編輯器）前的整合守門。⚠️ list 必須是「完整桌集」（唯一呼叫者 saveFloorPlan 傳
// 刪後的 localTables 全集）——刪桌偵測靠「本機現存但 list 缺席」，若傳部分清單會誤判成大量刪除。
// 三道守門：(1) 停用被團圈到的桌；(2) 佔用中的桌不可停用（tableService.bulkWrite 底線）；
// (3) 刪桌不可孤兒化未來預約/團圈（見下方 delete guard）。
export function bulkSaveTablesGuarded(list) {
  const byNum = new Map(tableService.listAll().map(t => [t.number, t]))
  for (const t of (list || [])) {
    const prev = byNum.get(t.number)
    if (prev && prev.isActive && t.isActive === false) {
      const g = groupHoldConflict(t.number, todayStr(), '')
      if (g) return { ok: false, error: `${t.number} 已被 ${g.date}「${g.agencyName || '團體'}」圈桌，請先調整該團再停用` }
    }
  }
  // 刪桌守門：本機現存但 list 缺席者＝被刪。刪掉仍有「未來預約 / 團體圈了還沒到店」的桌，會讓那筆
  // 訂位/團單的桌號參照變孤兒（桌況仍 vacant，前端 isOccupied 與 tableService 佔用守門都抓不到）。
  // 前後端目前都沒有這道參照檢查，這是唯一一道 → 命中即整批擋、指名該桌/該團/該日。
  const keep = new Set((list || []).map(t => t.number))
  const deleted = [...byNum.keys()].filter(num => !keep.has(num))
  if (deleted.length) {
    const today = todayStr()
    const activeBookings = bookingService.listAll().filter(b =>
      !CAPACITY_EXCLUDED_STATUSES.includes(b.status) && b.date >= today)
    for (const num of deleted) {
      const prev = byNum.get(num)
      // (a) 現場仍佔用（保險底線；前端 UI 已擋，但程式/舊快照可能繞過）
      if (['dining', 'reserved', 'cleaning'].includes(prev.status) || prev.currentBookingId || prev.currentRef) {
        return { ok: false, error: `${num} 目前有客人/訂位，無法刪除，請先清桌` }
      }
      // (b) 今天起有效團體圈到此桌（含未入座的圈桌、司領桌）
      const g = groupHoldConflict(num, today, '')
      if (g) return { ok: false, error: `${num} 已被 ${g.date}「${g.agencyName || '團體'}」圈桌，無法刪除，請先調整該團` }
      // (c) 今天起有效散客訂位參照此桌（含未到店的預配、併桌額外桌）
      const b = activeBookings.find(bk => bookingTableNumbers(bk).includes(num))
      if (b) return { ok: false, error: `${num} 已被 ${b.date} 訂位（${b.name || '散客'}）預配，無法刪除，請先改派或取消該訂位` }
    }
  }
  // 存檔只把「佈局欄位」套用到本機當下的桌上；現場即時欄位一律保留本機最新值，不採用編輯器打開時
  // 凍結的舊快照。否則店主開著編輯器慢慢排時，別台剛帶的位、剛設的維修，會被舊快照覆蓋回去
  // （存檔後差異同步 merge:true 會連帶覆蓋雲端，讓當天的桌看起來變空桌）。
  const merged = (list || []).map(t => {
    const prev = byNum.get(t.number)
    if (!prev) return t   // 全新桌：無本機現值可保留，整張寫入
    const patch = {}
    for (const f of LAYOUT_FIELDS) if (f in t) patch[f] = t[f]
    return { ...prev, ...patch }
  })
  return tableService.bulkWrite(merged)
}

// 永久停用前的整合守門：今天起任何未來有效團圈到此桌 → 擋下並指名該團
// （否則該團的保留席默默蒸發，入座當天才發現桌子不能用）。啟用方向不受限。
export function toggleTableGuarded(number) {
  const t = tableService.getByNumber(number)
  if (!t) return { ok: false, error: '桌位不存在' }
  if (t.isActive) {
    const g = groupHoldConflict(number, todayStr(), '')
    if (g) return { ok: false, error: `${number} 已被 ${g.date}「${g.agencyName || '團體'}」圈桌，請先調整該團再停用` }
  }
  return tableService.toggle(number)
}

// 維修停用前的整合守門：維修窗內任何有效團圈到此桌 → 擋下（先為該團改桌，再設維修）。
export function setTableOutageGuarded(number, outage) {
  const clean = normalizeOutage(outage)
  if (clean) {
    const g = groupHoldConflict(number, clean.from, clean.to)
    if (g) return { ok: false, error: `${number} 已被 ${g.date}「${g.agencyName || '團體'}」圈桌，請先為該團改桌再設維修` }
  }
  return tableService.setOutage(number, outage)
}

// =====================================================================
// 團體梯次入座流程（兩段用餐：第二梯可接續坐同一批桌）
// 重要：團體生命週期內永不建立 booking 文件；桌位以 currentRef 連到 group/batch。
// =====================================================================

// 整梯入座「做完能不能一下倒回」：每張桌都是無人持有的空桌，或是「別梯」的團體待清桌（本梯自己坐著的不算）。
function seatUndoableTables(tableNumbers, groupId, batchId) {
  return (tableNumbers || []).length > 0 && tableNumbers.every(n => {
    const t = tableService.getByNumber(n)
    if (t?.status === 'vacant' && t.currentBookingId == null && !t.currentRef) return true
    const ref = t?.currentRef
    return t?.status === 'cleaning' && t.currentBookingId == null && !!ref?.groupId && !!ref.batchId
      && !(ref.groupId === groupId && ref.batchId === batchId)
  })
}
// 給 UI：這次梯次入座有沒有復原？沒有（例如接走散客待清桌、重按）就退回確認框，不能既不問也不能倒。
export function canUndoSeatGroupBatch(groupId, batchId, swap = null) {
  const batch = (groupService.getById(groupId)?.batches || []).find(b => b.id === batchId)
  if (!batch) return false
  // swap＝改派預演：圈桌的 from 換成 to 之後再判斷（改派桌位最後那一下整梯入座）
  const nums = (batch.tableNumbers || []).map(n => (swap && String(n) === String(swap.from) ? String(swap.to) : n))
  // 有桌被佔／停用 → 這次入座會被 seatGroupBatch 擋下（走改派），根本不會動資料，不需要為它問確認
  const blocked = nums.some(n => {
    const t = tableService.getByNumber(n)
    const sameBatchSeated = t?.currentRef?.groupId === groupId && t.currentRef?.batchId === batchId
    return !t || !tableUsableToday(t) || (!['vacant', 'cleaning'].includes(t.status) && !sameBatchSeated)
  })
  return blocked || seatUndoableTables(nums, groupId, batchId)
}

// 團體梯次到店入座：把該梯次圈的桌全部設 dining 並連到 group/batch；團 status→arrived。
export function seatGroupBatch(groupId, batchId) {
  const group = groupService.getById(groupId)
  if (!group) return { ok: false, error: '團單不存在' }
  if (group.status === 'completed') return { ok: false, error: '此團已整團完成，無法再入座' }
  if (group.status === 'cancelled') return { ok: false, error: '此團已取消，無法入座' }
  const batch = (group.batches || []).find(b => b.id === batchId)
  if (!batch) return { ok: false, error: '梯次不存在' }
  // 已清桌釋出的梯不得重跑：桌位痕跡已清空，releasedAt 是唯一防線
  //（缺了它，店員可對同一梯重複「入座→離席→清桌」整輪，2026-06-12 實測 bug）。
  if (batch.releasedAt) return { ok: false, error: '此梯已清桌釋出完成，無法重複入座' }
  const tables = batch.tableNumbers || []
  if (!tables.length) return { ok: false, error: '此梯次尚未圈桌' }
  // 桌況檢查：必須 vacant 或 cleaning（接續同團前梯剛離席的桌），且今日可用（非停用/維修）。
  // 收集「全部」被佔/不可用桌回傳 blocked，讓 UI 能進「改派桌位」流程逐桌處理
  // （reseatCandidateTables 已排除停用/維修桌，改派路徑天然安全）。
  const blocked = []
  for (const n of tables) {
    const t = tableService.getByNumber(n)
    if (!t) return { ok: false, error: `桌位 ${n} 不存在` }
    if (!tableUsableToday(t)) {
      blocked.push({ tableNumber: n, status: 'outage' })
      continue
    }
    // 只有「本梯自己已坐著」的桌可放行（重按入座冪等）。同團別梯仍在用餐的桌一律算被佔、走改派：
    // 舊寫法「同團就放行」會把第一梯還在吃的桌直接改指第二梯——第一梯客人從桌況圖消失，
    // 收斂還會把第一梯誤標 releasedAt（逐桌清桌後第二梯團保會出現在空出來的桌上，這條路很好踩）。
    const sameBatchSeated = t.currentRef?.groupId === groupId && t.currentRef?.batchId === batchId
    if (!['vacant', 'cleaning'].includes(t.status) && !sameBatchSeated) {
      blocked.push({ tableNumber: n, status: t.status })
    }
  }
  if (blocked.length) {
    const label = (b) => b.status === 'outage' ? '停用/維修中' : statusZh(b.status)
    const listTxt = blocked.map(b => `${b.tableNumber}（${label(b)}）`).join('、')
    // 純佔用沿用既有措辭「被佔用」（E2E 與店員習慣已釘住）；含維修桌時改用「無法使用」。
    const hasOutage = blocked.some(b => b.status === 'outage')
    return {
      ok: false,
      error: hasOutage ? `${listTxt}無法使用，無法整梯入座` : `${listTxt}被佔用，無法整梯入座`,
      blocked,
    }
  }
  // 接走「待清桌」（currentRef 由原梯改指本梯）：先記下被接走的原梯——同團前梯或別團的梯都算——
  // 入座後檢查它是否已無桌可指（最後一桌被接走＝原梯跑完 → 落 releasedAt，必要時自動結團；
  // 否則原梯清空的桌會在之後被畫回團保、「梯次入座」按鈕復活）。只收 cleaning：用餐中的別梯桌上面已擋下。
  const displaced = new Map()
  const displacedTables = []
  tables.forEach(n => {
    const t = tableService.getByNumber(n)
    const ref = t?.currentRef
    if (t?.status !== 'cleaning' || !ref?.groupId || !ref.batchId) return
    if (ref.groupId === groupId && ref.batchId === batchId) return
    displaced.set(`${ref.groupId}|${ref.batchId}`, ref)
    displacedTables.push({ tableNumber: String(n), ref: { ...ref } })
  })
  // 復原快照：每張桌入座前都是「無人持有的空桌」，或是「前梯／別團的團體待清桌」（第二梯接第一梯桌，兩段用餐最常見）才給。
  // 接走待清桌的復原要把那張桌連同前梯的 currentRef 倒回待清、並把「前梯因此落的 releasedAt／自動結團」一併倒回
  // （snapshot.displaced／settled；undoSeatGroupBatch 逐項守門）。本梯部分桌早已坐著（重按）、或待清桌不是團體桌
  // （散客待清桌）時不給——那兩種倒回去會動到不屬於這一動的資料（UI 見 canUndoSeatGroupBatch：沒有復原就退回確認框）。
  const undoable = seatUndoableTables(tables, groupId, batchId)
  const undo = undoable ? { groupId, batchId, tableNumbers: tables.map(String), prevGroupStatus: group.status } : null
  tables.forEach(n => tableService.seatTableForGroup(n, groupId, batchId))
  if (group.status !== 'arrived') groupService.setStatus(groupId, 'arrived')
  const settled = []
  displaced.forEach(ref => {
    const s = settleBatchIfDone(ref.groupId, ref.batchId)
    if (s.batchReleased) settled.push({ ref: { ...ref }, ...s })
  })
  if (undo && displacedTables.length) { undo.displaced = displacedTables; undo.settled = settled }
  return undo ? { ok: true, tableNumbers: tables, undo } : { ok: true, tableNumbers: tables }
}

// 梯次收斂的復原守門／執行（seatGroupBatch／seatNextBatchOnTable 接走前梯待清桌的復原共用）。
// entries＝[{ ref:{groupId,batchId}, batchReleased, groupCompleted, prevGroupStatus }]（settleBatchIfDone 的結果＋原梯 ref）。
// settleUndoError：動手前先驗——這次收斂落的 releasedAt／結團必須「仍在」才倒（別人之後動過就不碰），回錯誤訊息；null＝可倒。
// 前梯守門：復原要把桌倒回「前梯待清」，前梯此刻必須還活著（沒 releasedAt、團沒結束）；
// 若前梯的收斂是這一動自己造成的（settled 有對應項目）才由 settleUndoError／applySettleUndo 一起倒回，
// 否則是之後別次操作收斂的 → 拒絕復原（不然留下指向已跑完梯次的孤兒待清桌）。回錯誤訊息；null＝可倒。
function priorBatchUndoError(refs = [], settled = []) {
  const seen = new Set()
  for (const ref of refs) {
    const key = `${ref.groupId}|${ref.batchId}`
    if (seen.has(key)) continue
    seen.add(key)
    if (settled.some(e => e.ref.groupId === ref.groupId && e.ref.batchId === ref.batchId)) continue
    const g = groupService.getById(ref.groupId)
    const b = (g?.batches || []).find(x => x.id === ref.batchId)
    if (!g || !b || ['completed', 'cancelled'].includes(g.status) || b.releasedAt) {
      return '前一梯在這之後已清完或團單已結束，未復原'
    }
  }
  return null
}
function settleUndoError(entries = []) {
  for (const e of entries) {
    const g = groupService.getById(e.ref.groupId)
    const b = (g?.batches || []).find(x => x.id === e.ref.batchId)
    if (!g || !b) return '前一梯的團單資料已變更，未復原'
    if (e.batchReleased && !b.releasedAt) return '前一梯的完成狀態已被更動，未復原'
    if (e.groupCompleted && g.status !== 'completed') return '前一梯所屬團單的狀態已被更動，未復原'
  }
  return null
}
function applySettleUndo(entries = []) {
  for (const e of [...entries].reverse()) {
    if (e.groupCompleted) {
      const prev = e.prevGroupStatus
      groupService.setStatus(e.ref.groupId, prev && !['completed', 'cancelled'].includes(prev) ? prev : 'arrived')
    }
    if (e.batchReleased) groupService.clearBatchReleased(e.ref.groupId, e.ref.batchId)
  }
}

// === 團體整梯入座的 8 秒復原（B1）===
// snap＝seatGroupBatch 回傳的 undo（只有整梯原本都是空桌時才有）。復原鐵律同 undoSeatBooking：
//   - 團仍有效（未完成／未取消）、這一梯未清桌釋出
//   - 每張桌都「仍是本梯用餐中」（currentRef 指向本團本梯、沒有散客 booking）才倒；任一張已離席／換桌／被別組接手
//     → 整梯不動、安全失敗（不清別人的桌）
//   - 桌倒回空桌；團狀態只在「入座前不是 arrived、且此刻沒有任何桌還連著這團」時寫回原狀態（別梯已在用餐就維持 arrived）
// 不新增任何欄位（團單資料形狀不變）：只用既有的 tableService.clearTable 與 groupService.setStatus。
export function undoSeatGroupBatch(snap = {}) {
  const { groupId, batchId, tableNumbers = [], prevGroupStatus, displaced = [], settled = [] } = snap || {}
  const group = groupId ? groupService.getById(groupId) : null
  if (!group) return { ok: false, error: '團單不存在' }
  if (['completed', 'cancelled'].includes(group.status)) return { ok: false, error: '此團狀態已被更動，無法復原' }
  const batch = (group.batches || []).find(b => b.id === batchId)
  if (!batch || batch.releasedAt) return { ok: false, error: '此梯狀態已被更動，無法復原' }
  const nums = [...new Set(tableNumbers.map(String))]
  if (!nums.length) return { ok: false, error: '此梯狀態已被更動，無法復原' }
  // 入座後中間有加桌／換桌（梯次圈桌或此刻坐著本梯的桌和快照不一樣）→ 整梯不動、安全失敗：
  // 只倒快照那幾張會留下半套（加的那桌還坐著、或換過去的新桌沒倒），店員改用「這桌離席」逐桌處理。
  const sameSet = (a, b) => a.length === b.length && a.every(x => b.includes(x))
  const batchNow = [...new Set((batch.tableNumbers || []).map(String))]
  const seatedNow = [...new Set(tableService.listAll()
    .filter(t => t.currentRef?.groupId === groupId && t.currentRef?.batchId === batchId && t.status === 'dining')
    .map(t => String(t.number)))]
  if (!sameSet(batchNow, nums) || seatedNow.some(n => !nums.includes(n))) {
    const nowList = [...new Set([...batchNow, ...seatedNow])].sort()
    return { ok: false, code: 'batch-tables-changed', currentTables: nowList,
      error: `此梯入座後有加桌或換桌（目前 ${nowList.join('、') || '無桌'}），整梯未復原；請到桌上用「這桌離席」逐桌處理` }
  }
  const changed = nums.filter(n => {
    const t = tableService.getByNumber(n)
    return !t || t.status !== 'dining' || t.currentBookingId != null
      || t.currentRef?.groupId !== groupId || t.currentRef?.batchId !== batchId
  })
  if (changed.length) return { ok: false, code: 'table-occupied', error: `${changed.join('、')} 已離席、換桌或被別組使用，無法復原` }
  const settleErr = settleUndoError(settled) || priorBatchUndoError(displaced.map(d => d.ref), settled)
  if (settleErr) return { ok: false, code: 'settle-changed', error: settleErr }
  nums.forEach(n => {
    const d = displaced.find(x => String(x.tableNumber) === n)
    // 接走前梯待清桌的那幾張：倒回「前梯待清」（currentRef 回前梯、無入座時間）；其餘回空桌
    if (d) tableService.setStatus(n, 'cleaning', { currentBookingId: null, currentRef: { ...d.ref }, seatedAt: null })
    else tableService.clearTable(n)
  })
  applySettleUndo(settled)
  const stillSeated = tableService.listAll().some(t => t.currentRef?.groupId === groupId)
  if (prevGroupStatus && prevGroupStatus !== 'arrived' && group.status === 'arrived' && !stillSeated) {
    groupService.setStatus(groupId, prevGroupStatus)
  }
  return { ok: true, tableNumbers: nums }
}

// 改派桌位：團體梯次某張桌被佔時，把該梯圈桌中的 fromTable 換成 toTable，並立即重試整梯入座。
// swap 成功即落地（不回滾）：就算其他桌仍被佔，已改派的進度保留，UI 繼續逐桌處理。
export function reseatGroupBatchTable(groupId, batchId, fromTable, toTable) {
  const group = groupService.getById(groupId)
  if (!group) return { ok: false, error: '團單不存在' }
  if (['completed', 'cancelled'].includes(group.status)) {
    return { ok: false, error: '此團已結束，無法改派桌位' }
  }
  const batch = (group.batches || []).find(b => b.id === batchId)
  if (!batch) return { ok: false, error: '梯次不存在' }
  if (batch.releasedAt) return { ok: false, error: '此梯已清桌釋出完成，無法改派桌位' }
  const nums = (batch.tableNumbers || []).map(String)
  if (!nums.includes(String(fromTable))) return { ok: false, error: `${fromTable} 不在此梯圈桌內` }
  if (nums.includes(String(toTable))) return { ok: false, error: `${toTable} 已在此梯圈桌內` }
  const target = tableService.getByNumber(toTable)
  if (!target) return { ok: false, error: '桌位不存在' }
  if (!tableUsableToday(target)) return { ok: false, error: outOfServiceError(toTable) }
  if (target.status !== 'vacant') {
    return { ok: false, error: `${toTable} 目前為${statusZh(target.status)}，無法改派` }
  }
  // 不可搶其他今日團體已圈的桌
  const heldByOther = groupService.listActiveByDate(group.date).some(g =>
    g.id !== groupId && (g.batches || []).some(b => (b.tableNumbers || []).map(String).includes(String(toTable))))
  if (heldByOther) return { ok: false, error: `${toTable} 已被其他團體保留` }

  groupService.swapBatchTable(groupId, batchId, fromTable, toTable)
  const seat = seatGroupBatch(groupId, batchId)
  // undo（給 undoReseatGroupBatchTable）：換掉的是哪張桌，以及這次順手整梯入座的復原快照（seatGroupBatch 有給才有）
  const undo = { groupId, batchId, from: String(fromTable), to: String(toTable), seatUndo: seat.undo || null }
  if (seat.ok) return { ok: true, seated: true, tableNumbers: seat.tableNumbers, undo }
  return { ok: true, seated: false, blocked: seat.blocked || [], error: seat.error, undo }
}

// 改派桌位的復原：把圈桌換回原桌（to → from）；若那次改派順手整梯入座了，先倒回入座（undoSeatGroupBatch 自帶守門：
// 任一張已離席／換桌／被別組接手就整梯不動）。沒入座的情況（其他桌仍被佔、只落了圈桌改派）：to 必須仍是沒人用的空桌、
// 本梯也沒有任何桌已入座——否則不動。任何一項不符都不改圈桌，回 ok:false 與原因。
export function undoReseatGroupBatchTable({ groupId, batchId, from, to, seatUndo = null } = {}) {
  const group = groupId ? groupService.getById(groupId) : null
  if (!group || ['completed', 'cancelled'].includes(group.status)) return { ok: false, error: '團單狀態已被更動，無法復原' }
  const batch = (group.batches || []).find(b => b.id === batchId)
  if (!batch || batch.releasedAt) return { ok: false, error: '此梯狀態已被更動，無法復原' }
  const nums = (batch.tableNumbers || []).map(String)
  if (!nums.includes(String(to)) || nums.includes(String(from))) return { ok: false, error: '此梯的圈桌之後又被調整過，未復原' }
  if (seatUndo) {
    const u = undoSeatGroupBatch(seatUndo)
    if (!u.ok) return u
  } else {
    const t = tableService.getByNumber(to)
    const free = t?.status === 'vacant' && t.currentBookingId == null && !t.currentRef
    if (!free) return { ok: false, code: 'table-occupied', error: `${to} 已被使用，未復原` }
    if (tableService.listAll().some(x => x.status === 'dining' && heldByGroupBatch(x, groupId, batchId))) {
      return { ok: false, error: '此梯已有桌入座，未復原' }
    }
  }
  groupService.swapBatchTable(groupId, batchId, to, from)
  return { ok: true, from: String(from), to: String(to) }
}

// 這張桌此刻是否由某團某梯佔用（dining／cleaning 都算：離席後 currentRef 保留給接下梯）
function heldByGroupBatch(t, groupId, batchId) {
  return !!t && t.currentRef?.groupId === groupId && t.currentRef?.batchId === batchId
}

// 梯次收斂（共用）：梯次的某張桌剛「離開」這一梯（逐桌清桌／被下一梯接走／換桌）後呼叫。
// 該梯已沒有任何桌的 currentRef 指向它 → 落 releasedAt（此梯跑完的唯一事實來源）；
// 全部「有圈桌」的梯都已釋出 → 自動結團（與整梯清桌釋出同一口徑）。
// 掃全部桌而不是只看 batch.tableNumbers：換桌／加桌後兩者應一致，但以桌況為準最穩。
// 回傳 { batchReleased, groupCompleted, prevGroupStatus }——逐桌清桌的復原要靠它倒回。
function settleBatchIfDone(groupId, batchId) {
  const none = { batchReleased: false, groupCompleted: false }
  const group = groupService.getById(groupId)
  const batch = (group?.batches || []).find(b => b.id === batchId)
  if (!group || !batch || batch.releasedAt) return none
  if (tableService.listAll().some(t => heldByGroupBatch(t, groupId, batchId))) return none
  groupService.markBatchReleased(groupId, batchId)

  // 自動結團：所有可執行（有圈桌）的梯都已釋出 → 團收斂為 completed。
  // 空圈桌的梯本來就不可入座，不擋結團；finalizeGroup 順帶防禦性清掉任何殘留 currentRef。
  const after = groupService.getById(groupId)
  const executable = (after?.batches || []).filter(b => (b.tableNumbers || []).length)
  if (executable.length && executable.every(b => b.releasedAt) && after.status !== 'completed') {
    const prevGroupStatus = after.status
    finalizeGroup(groupId)
    return { batchReleased: true, groupCompleted: true, prevGroupStatus }
  }
  return { batchReleased: true, groupCompleted: false }
}

// 團體梯次離席：把該梯次的桌 dining→cleaning（仍佔位、保留 currentRef 供接第二梯）。
// 回傳復原快照 snapshot = { groupId, batchId, tables:[{ tableNumber, seatedAt }] }：
// checkoutTable 會把 seatedAt 清掉，事後查不回原入座時間 → 只能在動手前先存（給 undoGroupCheckout）。
export function checkoutGroupBatch(groupId, batchId) {
  const group = groupService.getById(groupId)
  if (!group) return { ok: false, error: '團單不存在' }
  const batch = (group.batches || []).find(b => b.id === batchId)
  if (!batch) return { ok: false, error: '梯次不存在' }
  const snap = []
  ;(batch.tableNumbers || []).forEach(n => {
    const t = tableService.getByNumber(n)
    if (t && t.status === 'dining' && heldByGroupBatch(t, groupId, batchId)) {
      snap.push({ tableNumber: n, seatedAt: t.seatedAt || null })
      tableService.checkoutTable(n)
    }
  })
  return { ok: true, tableNumbers: snap.map(x => x.tableNumber), snapshot: { groupId, batchId, tables: snap } }
}

// 團體「這桌離席」（S1）：只把這一張團體用餐中桌 dining→cleaning，同梯其他桌照常用餐。
// 情境：團體一次佔很多桌，有一桌先吃完——過去只能整梯離席或整團完成，尖峰很尷尬。
// currentRef 保留（同整梯離席）：之後可「清桌完成＋接下一梯」或逐桌清桌。
// 只寫 tables（權限同整梯離席：table.update）。回傳與 checkoutGroupBatch 同形的復原快照。
export function checkoutGroupTable(tableNumber) {
  const t = tableService.getByNumber(tableNumber)
  if (!t) return { ok: false, error: '桌位不存在' }
  if (t.status !== 'dining' || t.currentRef?.type !== 'group' || !t.currentRef.groupId) {
    return { ok: false, error: `${tableNumber} 不是用餐中的團體桌` }
  }
  const { groupId, batchId } = t.currentRef
  tableService.checkoutTable(tableNumber)
  return { ok: true, tableNumber, snapshot: { groupId, batchId, tables: [{ tableNumber, seatedAt: t.seatedAt || null }] } }
}

// 離席的復原（S1 單桌／S5 整梯共用）：把快照裡的桌倒回 dining＋原入座時間。
// ★ 復原鐵律：每張桌只在「仍是待清桌、且 currentRef 仍指向同團同梯」時才倒回——
//   復原按鈕可能幾秒後才按，期間桌可能已被清掉、已接下一梯、甚至已帶散客；
//   這些桌一律進 failed 安全失敗，不可用 setStatus 硬蓋（會把剛入座那組從桌況圖抹掉）。
// 回傳 { ok, restored:[桌號], failed:[桌號], error? }；一張都沒倒回 → ok:false。
export function undoGroupCheckout({ groupId, batchId, tables = [] } = {}) {
  const restored = []
  const failed = []
  ;(tables || []).forEach(({ tableNumber, seatedAt }) => {
    const t = tableService.getByNumber(tableNumber)
    if (t && t.status === 'cleaning' && heldByGroupBatch(t, groupId, batchId)) {
      tableService.setStatus(tableNumber, 'dining', {
        currentBookingId: null,
        currentRef: { type: 'group', groupId, batchId },
        seatedAt: seatedAt || new Date().toISOString(),
      })
      restored.push(tableNumber)
    } else {
      failed.push(tableNumber)
    }
  })
  if (!restored.length) {
    return { ok: false, restored, failed, error: failed.length ? `${failed.join('、')} 已清桌或被使用，未復原` : '沒有可復原的桌' }
  }
  return { ok: true, restored, failed }
}

// 整梯清桌釋出：把該梯次目前「待清（cleaning）」的桌一次清成空桌（vacant）、釋放座位。
// 與 finalizeGroup 不同：只釋放這一梯的桌、不結束整團；與 seatNextBatchOnTable 不同：不接下一梯。
// 只動「currentRef 仍指向本梯且為 cleaning」的桌——已被下一梯接走（currentRef 改指）或仍在用餐的桌都不碰。
// 清完後走 settleBatchIfDone：本梯已沒有任何桌指向它才落 releasedAt（逐桌離席後可能還有桌在用餐，
// 那時不可提早標「此梯完成」）；全部「有圈桌」的梯都釋出後自動結團。
export function releaseGroupBatch(groupId, batchId) {
  const group = groupService.getById(groupId)
  if (!group) return { ok: false, error: '團單不存在' }
  const batch = (group.batches || []).find(b => b.id === batchId)
  if (!batch) return { ok: false, error: '梯次不存在' }
  const cleared = []
  const refs = []
  ;(batch.tableNumbers || []).forEach(n => {
    const t = tableService.getByNumber(n)
    if (t && t.status === 'cleaning' && heldByGroupBatch(t, groupId, batchId)) {
      refs.push({ tableNumber: String(n), ref: { ...t.currentRef } })   // clearTable 會清掉 currentRef，復原只能靠動手前的快照
      tableService.clearTable(n)
      cleared.push(n)
    }
  })
  if (!cleared.length) return { ok: false, error: '此梯沒有待清桌可釋出' }
  const settled = settleBatchIfDone(groupId, batchId)
  // snapshot（給 undoReleaseGroupBatch）：實際清掉的桌＋原 currentRef，以及這一動落的 releasedAt／自動結團
  const snapshot = { groupId, batchId, tables: refs, batchReleased: settled.batchReleased, groupCompleted: settled.groupCompleted, prevGroupStatus: settled.prevGroupStatus }
  if (settled.groupCompleted) return { ok: true, cleared, batchReleased: true, groupCompleted: true, snapshot }
  return { ok: true, cleared, batchReleased: settled.batchReleased, snapshot }
}

// 整梯清桌釋出的復原：只倒回「這一動實際清掉」的桌，且每張桌必須「仍是空桌」才倒（清完幾秒內下一組很可能已坐下）；
// 被佔走的進 failed、不動。倒回的桌回「待清＋原 currentRef」，這一動落的 releasedAt／自動結團一併倒回（只要有任何一張倒回，
// 本梯就又有桌指向它，releasedAt 必須撤掉；全部都被佔走時什麼都不動）。
// 團單要「沒被別人動過」才倒：自動結團的復原要求團仍是 completed；沒結團則團須仍在進行中；
// 沒落 releasedAt 的情況下本梯若之後已被別次操作收斂，也不倒（同 undoClearGroupTable）。
// 回傳 { ok, restored:[桌號], failed:[桌號], error? }；一張都沒倒回 → ok:false。
export function undoReleaseGroupBatch({ groupId, batchId, tables = [], batchReleased = false, groupCompleted = false, prevGroupStatus } = {}) {
  const group = groupId ? groupService.getById(groupId) : null
  if (!group) return { ok: false, restored: [], failed: [], error: '團單不存在，未復原' }
  if (groupCompleted ? group.status !== 'completed' : ['completed', 'cancelled'].includes(group.status)) {
    return { ok: false, restored: [], failed: [], error: '團單狀態已變更，未復原' }
  }
  const batch = (group.batches || []).find(b => b.id === batchId)
  if (!batch) return { ok: false, restored: [], failed: [], error: '梯次不存在，未復原' }
  if (!batchReleased && batch.releasedAt) {
    return { ok: false, restored: [], failed: [], error: `${batch.label || '此梯'}已全部清完，未復原` }
  }
  const restorable = []
  const failed = []
  ;(tables || []).forEach(({ tableNumber, ref }) => {
    const t = tableService.getByNumber(tableNumber)
    if (t && t.status === 'vacant' && t.currentBookingId == null && !t.currentRef) restorable.push({ tableNumber, ref })
    else failed.push(tableNumber)
  })
  if (!restorable.length) {
    return { ok: false, restored: [], failed, error: failed.length ? `${failed.join('、')} 已被下一組使用，未復原` : '沒有可復原的桌' }
  }
  restorable.forEach(({ tableNumber, ref }) => {
    tableService.setStatus(tableNumber, 'cleaning', { currentBookingId: null, currentRef: { ...ref }, seatedAt: null })
  })
  applySettleUndo([{ ref: { groupId, batchId }, batchReleased, groupCompleted, prevGroupStatus }])
  return { ok: true, restored: restorable.map(r => r.tableNumber), failed }
}

// 團體待清桌「只清此桌」（S3）：清成空桌，並做梯次收斂——清的是本梯最後一張桌 → 落 releasedAt；
// 所有有圈桌的梯都已釋出 → 自動結團（同 releaseGroupBatch 口徑，共用 settleBatchIfDone）。
// 回傳復原快照 snapshot = { tableNumber, ref, batchReleased, groupCompleted, prevGroupStatus }：
// clearTable 會清掉 currentRef，事後查不回是哪團哪梯 → 只能在動手前先存（給 undoClearGroupTable）。
export function clearGroupTable(tableNumber) {
  const t = tableService.getByNumber(tableNumber)
  if (!t) return { ok: false, error: '桌位不存在' }
  if (t.status !== 'cleaning' || t.currentRef?.type !== 'group' || !t.currentRef.groupId) {
    return { ok: false, error: `${tableNumber} 不是待清的團體桌` }
  }
  const ref = { ...t.currentRef }
  tableService.clearTable(tableNumber)
  const settled = settleBatchIfDone(ref.groupId, ref.batchId)
  return {
    ok: true,
    tableNumber,
    batchReleased: settled.batchReleased,
    groupCompleted: settled.groupCompleted,
    snapshot: { tableNumber, ref, ...settled },
  }
}

// 逐桌清桌的復原（S4）：桌倒回待清＋原 currentRef；若那次清桌落了 releasedAt／自動結團，一併倒回。
// ★ 復原鐵律：桌必須「仍是空桌」才倒回（清桌後幾秒內下一組很可能已坐下），被佔走的安全失敗、不動團單。
// ★ 團單也要「沒被別人動過」才倒：自動結團的復原要求團仍是 completed（之後被取消就不復活）；
//   沒結團的情況團必須仍在進行中（未完成／未取消）——否則倒回一張指向已結束團的待清桌會變成孤兒。
export function undoClearGroupTable({ tableNumber, ref, batchReleased = false, groupCompleted = false, prevGroupStatus } = {}) {
  const t = tableService.getByNumber(tableNumber)
  if (!t) return { ok: false, error: '桌位不存在' }
  if (t.status !== 'vacant') {
    return { ok: false, error: `${tableNumber} 已被下一組使用（${statusZh(t.status)}），未復原` }
  }
  const group = ref?.groupId ? groupService.getById(ref.groupId) : null
  if (!group) return { ok: false, error: '團單不存在，未復原' }
  if (groupCompleted ? group.status !== 'completed' : ['completed', 'cancelled'].includes(group.status)) {
    return { ok: false, error: '團單狀態已變更，未復原' }
  }
  // 這次清桌沒落 releasedAt，但之後別桌清完已讓本梯收斂（releasedAt 由別次操作落下）→ 不倒回：
  // 否則待清桌會指向一個「已跑完」的梯（面板顯示此梯完成、桌卻還掛著它）。
  const batchNow = (group.batches || []).find(b => b.id === ref.batchId)
  if (!batchNow) return { ok: false, error: '梯次不存在，未復原' }
  if (!batchReleased && batchNow.releasedAt) {
    return { ok: false, error: `${batchNow.label || '此梯'}已全部清完，${tableNumber} 未復原` }
  }
  if (groupCompleted) groupService.setStatus(group.id, prevGroupStatus && !['completed', 'cancelled'].includes(prevGroupStatus) ? prevGroupStatus : 'arrived')
  if (batchReleased) groupService.clearBatchReleased(group.id, ref.batchId)
  tableService.setStatus(tableNumber, 'cleaning', {
    currentBookingId: null,
    currentRef: { ...ref },
    seatedAt: null,   // 待清桌本來就沒有入座時間（checkoutTable 同口徑）
  })
  return { ok: true, tableNumber, groupRestored: groupCompleted, batchRestored: batchReleased }
}

// 單桌「清桌完成 → 接第二梯入座」：先清空此桌，再把指定梯次坐進來（複合一鍵）。
// 清掉的若是前梯在本團的最後一張桌（currentRef 由前梯改指本梯）→ 前梯收斂、落 releasedAt（S3）。
export function seatNextBatchOnTable(tableNumber, groupId, batchId) {
  const t = tableService.getByNumber(tableNumber)
  if (!t) return { ok: false, error: '桌位不存在' }
  if (!tableUsableToday(t)) return { ok: false, error: outOfServiceError(tableNumber) }
  const group0 = groupService.getById(groupId)
  if (!group0) return { ok: false, error: '團單不存在' }
  if (['completed', 'cancelled'].includes(group0.status)) {
    return { ok: false, error: '此團已結束，無法再入座' }
  }
  const nextBatch = (group0.batches || []).find(b => b.id === batchId)
  if (nextBatch?.releasedAt) return { ok: false, error: '此梯已清桌釋出完成，無法再入座' }
  // 原梯（同團前梯或別團）在這桌被接走 → 入座後做收斂（同 seatGroupBatch 口徑）
  const prevRef = t.currentRef?.groupId && t.currentRef.batchId
    && !(t.currentRef.groupId === groupId && t.currentRef.batchId === batchId) ? { ...t.currentRef } : null
  const wasCleaningGroupTable = t.status === 'cleaning' && !!prevRef && t.currentBookingId == null
  tableService.clearTable(tableNumber)
  tableService.seatTableForGroup(tableNumber, groupId, batchId)
  const group = groupService.getById(groupId)
  if (group && group.status !== 'arrived') groupService.setStatus(groupId, 'arrived')
  const prevSettle = prevRef ? settleBatchIfDone(prevRef.groupId, prevRef.batchId) : null
  const prevBatchReleased = !!prevSettle?.batchReleased
  // 復原快照：只有「接走的是團體待清桌」才給（桌回待清＋前梯 currentRef；前梯因此落的 releasedAt／結團一併倒回）
  const undo = wasCleaningGroupTable ? {
    tableNumber: String(tableNumber), groupId, batchId, prevRef, prevGroupStatus: group0.status,
    settled: prevBatchReleased ? [{ ref: prevRef, ...prevSettle }] : [],
  } : null
  return undo ? { ok: true, prevBatchReleased, undo } : { ok: true, prevBatchReleased }
}

// 「清桌＋接下一梯入座」的復原：桌必須「仍是本梯用餐中」（沒離席、沒換桌、沒被別組接手）才倒回待清＋前梯 currentRef；
// 前梯因這一動落的 releasedAt／自動結團要「仍在」才倒（別人之後動過就整個不動）；團狀態只在「入座前不是 arrived、
// 且此刻沒有任何桌還連著這團」時寫回原狀態。任何一項不符 → 整個不動、安全失敗。
export function undoSeatNextBatchOnTable({ tableNumber, groupId, batchId, prevRef, prevGroupStatus, settled = [] } = {}) {
  const t = tableNumber != null ? tableService.getByNumber(tableNumber) : null
  if (!t) return { ok: false, error: '桌位不存在' }
  const group = groupId ? groupService.getById(groupId) : null
  if (!group || ['completed', 'cancelled'].includes(group.status)) return { ok: false, error: '團單狀態已被更動，無法復原' }
  const batch = (group.batches || []).find(b => b.id === batchId)
  if (!batch || batch.releasedAt) return { ok: false, error: '此梯狀態已被更動，無法復原' }
  if (t.status !== 'dining' || t.currentBookingId != null || t.currentRef?.groupId !== groupId || t.currentRef?.batchId !== batchId) {
    return { ok: false, code: 'table-occupied', error: `${tableNumber} 已離席、換桌或被別組使用，未復原` }
  }
  if (!prevRef?.groupId || !prevRef.batchId) return { ok: false, error: '缺少前一梯資料，無法復原' }
  const settleErr = settleUndoError(settled) || priorBatchUndoError([prevRef], settled)
  if (settleErr) return { ok: false, code: 'settle-changed', error: settleErr }
  tableService.setStatus(tableNumber, 'cleaning', { currentBookingId: null, currentRef: { ...prevRef }, seatedAt: null })
  applySettleUndo(settled)
  const stillSeated = tableService.listAll().some(x => x.currentRef?.groupId === groupId)
  if (prevGroupStatus && prevGroupStatus !== 'arrived' && groupService.getById(groupId)?.status === 'arrived' && !stillSeated) {
    groupService.setStatus(groupId, prevGroupStatus)
  }
  return { ok: true, tableNumber: String(tableNumber) }
}

// 團體換桌／加桌的目標桌守門（S6/S7 共用，至少與 reseatGroupBatchTable 同等）：
// 目標桌須存在、今日可用（非停用/維修）、此刻空桌、不在本梯圈桌內、未被其他今日團體（未釋出的梯）圈住，
// 且現在入座的佔用區間內沒有他筆散客預配（預配不鎖桌況，桌雖空、客人等下就到——團體坐下去他就沒桌）。
// 本團其他未跑完的梯圈的桌也擋（見下方註解，比 reseatCandidateTables 嚴）。回傳錯誤訊息；null＝通過。
function groupTargetError(group, batch, toTable) {
  const num = String(toTable)
  const target = tableService.getByNumber(num)
  if (!target) return '桌位不存在'
  if (!tableUsableToday(target)) return outOfServiceError(num)
  if (target.status !== 'vacant') return `${num} 目前為${statusZh(target.status)}，請改選空桌`
  if ((batch.tableNumbers || []).map(String).includes(num)) return `${num} 已在此梯圈桌內`
  const heldByOther = groupService.listActiveByDate(group.date).some(g =>
    g.id !== group.id && (g.batches || []).some(b => !b.releasedAt && (b.tableNumbers || []).map(String).includes(num)))
  if (heldByOther) return `${num} 已被其他團體保留`
  // 本團其他還沒跑完的梯圈的桌也不給：搬進去後那一梯入座會撞到自己團的客人、被迫改派，
  // 圈桌口徑也會亂掉。要調度請走梯次入座的「改派桌位」。
  const sibling = (group.batches || []).find(b => b.id !== batch.id && !b.releasedAt && (b.tableNumbers || []).map(String).includes(num))
  if (sibling) return `${num} 已圈給本團${sibling.label ? ` ${sibling.label}` : '其他梯次'}，請改選其他桌`
  const settings = getSettings()
  const conflict = preassignConflicts(bookingService.listAll(), num,
    { date: todayStr(), window: assignmentWindow({ mode: 'now' }, settings) }, settings).find(c => c.overlaps)
  if (conflict) return `${num} 已預配給 ${conflict.booking.name || '訂位客人'}（${conflict.booking.timeSlot || ''}），請改選其他桌`
  return null
}

// 團體用餐中的桌找出所屬團與梯（S6/S7 共用前置）：回傳 { group, batch } 或 { error }
function seatedGroupBatchOf(groupId, batchId) {
  const group = groupService.getById(groupId)
  if (!group) return { error: '團單不存在' }
  if (['completed', 'cancelled'].includes(group.status)) return { error: '此團已結束，無法調整桌位' }
  const batch = (group.batches || []).find(b => b.id === batchId)
  if (!batch) return { error: '梯次不存在' }
  if (batch.releasedAt) return { error: '此梯已清桌釋出完成，無法調整桌位' }
  return { group, batch }
}

// 團體已入座換桌（S6）：from（本團用餐中）→ to（空桌）。to 設 dining＋同 currentRef＋保留原入座時間，
// from 清成空桌，梯次圈桌 swapBatchTable 換掉（圈桌與桌況保持一致，後續整梯離席／釋出才找得到）。
// 寫 tables＋groupReservations（權限＝group.update＋table.update）。
// expected（{ groupId, batchId }，選填）：進選桌模式當下的團／梯。確認前桌況可能已變（被別台換走、離席後接下一梯），
// 給了就比對 from 桌當下的 currentRef，不符即安全失敗——不可把別梯的客人搬走。
export function moveGroupTable(fromTable, toTable, expected = {}) {
  const from = tableService.getByNumber(fromTable)
  if (!from) return { ok: false, error: '桌位不存在' }
  if (from.status !== 'dining' || from.currentRef?.type !== 'group' || !from.currentRef.groupId) {
    return { ok: false, error: `${fromTable} 不是用餐中的團體桌` }
  }
  if ((expected.groupId && from.currentRef.groupId !== expected.groupId)
    || (expected.batchId && from.currentRef.batchId !== expected.batchId)) {
    return { ok: false, error: `${fromTable} 桌況已變更（已不是原本那一梯），請重新操作` }
  }
  if (String(fromTable) === String(toTable)) return { ok: false, error: '請點要換過去的桌' }
  const { groupId, batchId } = from.currentRef
  const r = seatedGroupBatchOf(groupId, batchId)
  if (r.error) return { ok: false, error: r.error }
  const err = groupTargetError(r.group, r.batch, toTable)
  if (err) return { ok: false, error: err }
  const claims = tableClaimsNow(fromTable, groupId)   // 復原守門：原桌「換桌當下」已有的預配／別團圈桌才算原狀
  tableService.setStatus(String(toTable), 'dining', {
    currentBookingId: null,
    currentRef: { type: 'group', groupId, batchId },
    seatedAt: from.seatedAt || new Date().toISOString(),   // 換桌不重算用餐時間（自動清檯看它）
  })
  tableService.clearTable(fromTable)
  if ((r.batch.tableNumbers || []).map(String).includes(String(fromTable))) {
    groupService.swapBatchTable(groupId, batchId, fromTable, toTable)
  } else {
    groupService.addBatchTable(groupId, batchId, toTable)   // 圈桌與桌況不一致的舊資料：至少把新桌補進圈桌
  }
  return { ok: true, from: String(fromTable), to: String(toTable), undo: { groupId, batchId, from: String(fromTable), to: String(toTable), claims } }
}

// 某桌「現在」的預配與別團圈桌（團體換桌復原的守門快照）：回 { bookings:[id], groups:[groupId] }。
// 預配＝時段與「現在入座」佔用區間重疊的他筆有效訂位；別團圈桌＝今日其他未釋出梯次圈了這張桌。
function tableClaimsNow(tableNumber, groupId) {
  const settings = getSettings()
  const date = todayStr()
  const window = assignmentWindow({ mode: 'now' }, settings)
  const bookings = preassignConflicts(bookingService.listAll(), tableNumber, { date, window }, settings)
    .filter(c => c.overlaps).map(c => String(c.booking.id))
  const groups = groupService.listActiveByDate(date)
    .filter(g => g.id !== groupId && (g.batches || []).some(b => !b.releasedAt && (b.tableNumbers || []).map(String).includes(String(tableNumber))))
    .map(g => String(g.id))
  return { bookings, groups }
}

// 團體換桌的復原：把 to（本梯用餐中）搬回 from。★ 與反向呼叫 moveGroupTable 不同：from 本來就是這一梯的桌，
// 不能套 groupTargetError（兩梯共用圈桌時會被「已圈給本團第二梯」擋下；原桌有預配也是原狀）。
// 只守：本梯未釋出、圈桌仍是換桌後的樣子（含 to、不含 from）、to 仍是本梯用餐中、from 仍是沒人用的空桌且今日可用。
export function undoMoveGroupTable({ groupId, batchId, from, to, claims = null } = {}) {
  const r = seatedGroupBatchOf(groupId, batchId)
  if (r.error) return { ok: false, error: r.error }
  const nums = (r.batch.tableNumbers || []).map(String)
  if (!nums.includes(String(to)) || nums.includes(String(from))) return { ok: false, error: '此梯的圈桌之後又被調整過，未復原' }
  const t = tableService.getByNumber(to)
  if (!t || t.status !== 'dining' || t.currentBookingId != null || !heldByGroupBatch(t, groupId, batchId)) {
    return { ok: false, code: 'table-occupied', error: `${to} 已離席、換桌或被別組使用，未復原` }
  }
  const f = tableService.getByNumber(from)
  if (!f) return { ok: false, error: '桌位不存在' }
  if (f.status !== 'vacant' || f.currentBookingId != null || f.currentRef) {
    return { ok: false, code: 'table-occupied', error: `${from} 已被別組使用（${statusZh(f.status)}），未復原` }
  }
  if (!tableUsableToday(f)) return { ok: false, error: outOfServiceError(from) }
  // 換桌之後才出現的預配（時段重疊）或別團圈桌 → 倒回去會壓到別人，拒絕；換桌當下就有的是原狀（claims 快照）
  if (claims) {
    const now = tableClaimsNow(from, groupId)
    const newBooking = now.bookings.some(id => !claims.bookings.includes(id))
    const newGroup = now.groups.some(id => !claims.groups.includes(id))
    if (newBooking || newGroup) return { ok: false, code: 'new-claim', error: `${from} 換桌後已被排給別組（${newGroup ? '別團保留' : '他筆預配'}），未復原` }
  }
  tableService.setStatus(String(from), 'dining', {
    currentBookingId: null, currentRef: { type: 'group', groupId, batchId }, seatedAt: t.seatedAt || new Date().toISOString(),
  })
  tableService.clearTable(String(to))
  groupService.swapBatchTable(groupId, batchId, to, from)
  return { ok: true, from: String(from), to: String(to) }
}

// 團體臨時加桌（S7）：已入座的梯次（至少一張桌用餐中）追加一張空桌，立即 dining（入座時間＝現在）指向該梯。
// 梯次圈桌同步追加（之後整梯離席／釋出／收斂都會算到它）。寫 tables＋groupReservations。
export function addGroupBatchTable(groupId, batchId, tableNumber) {
  const r = seatedGroupBatchOf(groupId, batchId)
  if (r.error) return { ok: false, error: r.error }
  const seated = tableService.listAll().some(t => t.status === 'dining' && heldByGroupBatch(t, groupId, batchId))
  if (!seated) return { ok: false, error: '此梯尚未入座，請先梯次入座' }
  const err = groupTargetError(r.group, r.batch, tableNumber)
  if (err) return { ok: false, error: err }
  groupService.addBatchTable(groupId, batchId, tableNumber)
  tableService.seatTableForGroup(String(tableNumber), groupId, batchId)
  return { ok: true, tableNumber: String(tableNumber) }
}

// 團體臨時加桌的復原：加進去的那張桌必須「仍是本梯用餐中」（沒離席、沒換桌、沒被別組接手）才撤——
// 桌回空桌、從梯次圈桌拿掉；否則不動、安全失敗。
export function undoAddGroupBatchTable(groupId, batchId, tableNumber) {
  const r = seatedGroupBatchOf(groupId, batchId)
  if (r.error) return { ok: false, error: r.error }
  const num = String(tableNumber)
  const t = tableService.getByNumber(num)
  if (!t || t.status !== 'dining' || t.currentBookingId != null || !heldByGroupBatch(t, groupId, batchId)) {
    return { ok: false, code: 'table-occupied', error: `${num} 已離席、換桌或被別組使用，未復原` }
  }
  const nums = (r.batch.tableNumbers || []).map(String)
  if (!nums.includes(num)) return { ok: false, error: '此梯的圈桌之後又被調整過，未復原' }
  tableService.clearTable(num)
  groupService.setBatchTables(groupId, batchId, nums.filter(n => n !== num))
  return { ok: true, tableNumber: num }
}

// 團體整團完成：清空所有 currentRef 指向此團的桌、團 status→completed。
export function finalizeGroup(groupId) {
  const group = groupService.getById(groupId)
  if (!group) return { ok: false, error: '團單不存在' }
  tableService.listAll().forEach(t => {
    if (t.currentRef?.groupId === groupId) tableService.clearTable(t.number)
  })
  groupService.setStatus(groupId, 'completed')
  return { ok: true }
}

// =====================================================================
// 現場自動清檯（sweep）執行層：吃 opsSweep 純計算層產出的 action 清單。
// 每個 action 執行前重驗前置條件 → 冪等：多分頁/多裝置同時 sweep 也只會收斂到同一終態。
// 注意：一律走 service 層（不發 TG 通知；context 層的 finalizeBooking 會發）。
// =====================================================================
export function executeSweepActions(actions = []) {
  const done = []
  for (const a of actions) {
    if (a.type === 'finalize-booking') {
      const t = tableService.getByNumber(a.tableNumber)
      if (t?.status === 'dining' && t.currentBookingId === a.bookingId) {
        finalizeBooking(a.bookingId)
        done.push(a)
      }
    } else if (a.type === 'checkout-group-table') {
      const t = tableService.getByNumber(a.tableNumber)
      if (t?.status === 'dining' && t.currentRef?.groupId === a.groupId) {
        tableService.checkoutTable(a.tableNumber)
        done.push(a)
      }
    } else if (a.type === 'clear-table') {
      const t = tableService.getByNumber(a.tableNumber)
      if (t && ['dining', 'cleaning', 'reserved'].includes(t.status)) {
        tableService.clearTable(a.tableNumber)
        done.push(a)
      }
    } else if (a.type === 'complete-booking') {
      const b = bookingService.getById(a.bookingId)
      if (b && b.status === 'arrived') {
        bookingService.update(a.bookingId, { status: 'completed' })
        done.push(a)
      }
    } else if (a.type === 'complete-group') {
      const g = groupService.getById(a.groupId)
      if (g && !['completed', 'cancelled'].includes(g.status)) {
        finalizeGroup(a.groupId)
        done.push(a)
      }
    } else if (a.type === 'mark-noshow-auto') {
      const b = bookingService.getById(a.bookingId)
      if (b && b.status === 'confirmed') {
        // 直寫 update 繞過 setStatus → 不觸發 recordNoshow 罰則累計（系統自動標記≠客人惡意未到）
        bookingService.update(a.bookingId, { status: 'noshow', autoFlag: 'rollover' })
        done.push(a)
      }
    } else if (a.type === 'leave-waitlist-auto') {
      const w = waitlistService.getById(a.waitlistId)
      // 重驗：可能已被別的裝置/店員叫號入座、或本來就已經棄號，此時就不重複結一次。
      // 走 waitlistService.leave（純寫入 status:'left' + leftAt），刻意不經任何會發通知的
      // Context wrapper——自動結號絕不能讓客人收到通知。
      if (w && ['waiting','called','skipped'].includes(w.status)) {
        waitlistService.leave(a.waitlistId)
        done.push(a)
      }
    }
  }
  return done
}

// === 超時自動清檯的復原（D7）===
// 執行 executeSweepActions 之前拍快照（finalize 會清掉 currentBookingId／seatedAt，事後查不回）：
//   finalize-booking → { type, bookingId, name, tables:[本筆用餐中的桌] }
//   checkout-group-table → { type, tableNumber, ref }
//   clear-table（孤兒用餐狀態）沒有可倒回的對象 → 不拍
export function autoReleaseSnapshots(actions = []) {
  const snaps = []
  for (const a of actions) {
    if (a.type === 'finalize-booking') {
      const b = bookingService.getById(a.bookingId)
      if (!b) continue
      const tables = bookingTableNumbers(b).filter(n => {
        const t = tableService.getByNumber(n)
        return t && t.status === 'dining' && heldBy(t, a.bookingId)
      })
      if (!tables.includes(String(a.tableNumber))) tables.unshift(String(a.tableNumber))
      snaps.push({ type: a.type, bookingId: a.bookingId, name: b.name || '', tableNumber: String(a.tableNumber), tables, minutes: a.minutes })
    } else if (a.type === 'checkout-group-table') {
      const t = tableService.getByNumber(a.tableNumber)
      if (!t?.currentRef) continue
      const g = groupService.getById(t.currentRef.groupId)
      snaps.push({ type: a.type, tableNumber: String(a.tableNumber), ref: { ...t.currentRef }, name: g?.agencyName ? `團體 ${g.agencyName}` : '團體', minutes: a.minutes })
    }
  }
  return snaps
}

// 復原鐵律：桌必須仍是自動清檯後的樣子（散客：沒人持有的空桌；團體：仍是本團本梯的待清桌）才倒回用餐中；
// 被下一組用了 → 不動、安全失敗。倒回後入座時間＝現在（重新計時，否則下一輪掃除 60 秒內又會清掉）；
// 訂位的 actualArrivalTime 不動，用餐時長統計仍看得到原本的到店時間。
export function undoAutoRelease(snap = {}) {
  const now = new Date().toISOString()
  if (snap?.type === 'finalize-booking') {
    const b = bookingService.getById(snap.bookingId)
    if (!b) return { ok: false, error: '訂位不存在' }
    if (b.status !== 'completed') return { ok: false, error: `${b.name || '這組'} 的狀態已被更動，未復原` }
    for (const n of snap.tables || []) {
      const t = tableService.getByNumber(n)
      if (!t) return { ok: false, error: `桌位 ${n} 不存在` }
      if (t.status !== 'vacant' || t.currentBookingId != null || t.currentRef) {
        return { ok: false, code: 'table-occupied', error: `${n} 已被下一組使用（${statusZh(t.status)}），未復原` }
      }
    }
    ;(snap.tables || []).forEach(n => tableService.setStatus(n, 'dining', { currentBookingId: snap.bookingId, currentRef: null, seatedAt: now }))
    bookingService.update(snap.bookingId, { status: 'arrived' })
    return { ok: true, tableNumbers: snap.tables || [] }
  }
  if (snap?.type === 'checkout-group-table') {
    const t = tableService.getByNumber(snap.tableNumber)
    if (!t) return { ok: false, error: '桌位不存在' }
    const same = t.status === 'cleaning' && t.currentRef?.groupId === snap.ref?.groupId && t.currentRef?.batchId === snap.ref?.batchId
    if (!same) return { ok: false, code: 'table-occupied', error: `${snap.tableNumber} 已清桌或被下一組使用（${statusZh(t.status)}），未復原` }
    tableService.setStatus(snap.tableNumber, 'dining', { currentBookingId: null, currentRef: { ...snap.ref }, seatedAt: now })
    return { ok: true, tableNumbers: [snap.tableNumber] }
  }
  return { ok: false, error: '這筆自動處理無法復原' }
}

// 取消團體：清空所有相關桌、團 status→cancelled。
export function cancelGroup(groupId) {
  const group = groupService.getById(groupId)
  if (!group) return { ok: false, error: '團單不存在' }
  tableService.listAll().forEach(t => {
    if (t.currentRef?.groupId === groupId) tableService.clearTable(t.number)
  })
  groupService.setStatus(groupId, 'cancelled')
  return { ok: true }
}
