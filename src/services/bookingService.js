// bookingService：統一封裝訂位 CRUD
// schema: { id, name, phone, guests, date, timeSlot, notes, source, status,
//           assignedTableId, extraTableIds, lineUserId, manageToken, lastGuestEditAt,
//           guestEditCount, guestEditHistory, cancellationReason, createdAt, updatedAt, createdBy }
// extraTableIds：大組併桌的「額外桌」（主桌仍是 assignedTableId）；一般單桌為 []。
//   清桌/容量/統計都要把主桌 + extraTableIds 一起當這筆 booking 佔用的桌。
// 後端：localStorage（v0），未來切到 Firestore 只改本檔
import * as customerService from './customerService'
import * as tableService from './tableService'
import { splitFields, normalizeSplit, forcedChildNotes, knownGuests, csvNoteText } from '../utils/partySplit'
import { squeezeSeats } from '../utils/capacity'
import { formatAttribution } from '../utils/adAttribution'
import * as localStore from './localStore'
import { adoptFetchedCustomer } from './remoteHistory'

const STORAGE_KEY = 'chicken_bookings_v1'
const NOSHOW_KEY = 'chicken_noshow_v1'

// 客人自助改/取消訂位、若會解除桌位指派，必須一併釋放原本佔用的桌，
// 否則桌會留在 reserved 卻指向已不存在的綁定（孤兒桌）。只有當該桌確實由這筆訂位佔用時才釋放。
function releaseTableIfHeldBy(tableNumber, bookingId) {
  if (!tableNumber || !bookingId) return
  const t = tableService.getByNumber(tableNumber)
  if (t && t.currentBookingId === bookingId) {
    tableService.clearTable(tableNumber)
  }
}

// 這筆訂位佔用的所有桌：主桌 assignedTableId＋大組併桌副桌 extraTableIds（去重去空）。
// 解除/取消時只放主桌會讓副桌永遠 reserved 指向這筆（幽靈佔用、帶不了人）。
function heldTableNumbers(booking) {
  const extras = Array.isArray(booking?.extraTableIds) ? booking.extraTableIds : []
  return [...new Set([booking?.assignedTableId, ...extras].filter(Boolean).map(String))]
}

function releaseAllTablesIfHeldBy(booking, bookingId) {
  heldTableNumbers(booking).forEach(n => releaseTableIfHeldBy(n, bookingId))
}

function read() {
  try {
    return JSON.parse(localStore.getItem(STORAGE_KEY) || '[]')
  } catch {
    return []
  }
}

function write(list) {
  localStore.setItem(STORAGE_KEY, JSON.stringify(list))
}

function uid() {
  return 'B' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6).toUpperCase()
}

export function createManageToken() {
  if (window.crypto?.getRandomValues) {
    const bytes = new Uint8Array(24)
    window.crypto.getRandomValues(bytes)
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`.slice(0, 48)
}

function digits(value) {
  return String(value || '').replace(/\D/g, '')
}

export function phoneTail(phone, length = 3) {
  const d = digits(phone)
  return d.slice(-length)
}

export function isGuestEditable(booking, now = new Date()) {
  if (!booking) return { ok: false, reason: '找不到此訂位' }
  if (['arrived', 'completed', 'cancelled', 'noshow'].includes(booking.status)) {
    return { ok: false, reason: '此訂位狀態已無法由客人自行修改' }
  }
  if (!booking.date || !booking.timeSlot) return { ok: false, reason: '訂位資料不完整，請聯絡店家' }
  const dineAt = new Date(`${booking.date}T${booking.timeSlot}:00`)
  if (Number.isNaN(dineAt.getTime())) return { ok: false, reason: '訂位時間不正確，請聯絡店家' }
  const cutoff = new Date(dineAt.getTime() - 2 * 60 * 60 * 1000)
  if (now >= cutoff) return { ok: false, reason: '用餐前 2 小時內請改以電話聯絡店家' }
  return { ok: true }
}

// === 讀取 ===
export function listAll() {
  // 補上新欄位的預設值（向後相容）
  return read().map(b => ({
    assignedTableId: null,
    extraTableIds: [],
    lineUserId: null,
    manageToken: null,
    lastGuestEditAt: null,
    guestEditCount: 0,
    guestEditHistory: [],
    cancellationReason: null,
    ...b,
    // ...b 在前會帶入舊資料；確保 extraTableIds 一定是陣列（舊資料缺欄位 → []）
    extraTableIds: Array.isArray(b.extraTableIds) ? b.extraTableIds : [],
  }))
}

export function listByDate(date) {
  return listAll().filter(b => b.date === date)
}

export function listByTable(tableNumber) {
  return listAll().filter(b => b.assignedTableId === tableNumber)
}

export function getById(id) {
  return listAll().find(b => b.id === id) || null
}

export function ensureManageToken(id) {
  const booking = getById(id)
  if (!booking) return null
  if (booking.manageToken) return booking
  return update(id, { manageToken: createManageToken() })
}

// === 新增 ===
export function create(data) {
  const list = read()
  const booking = {
    id: uid(),
    name: data.name?.trim() || '',
    phone: data.phone?.trim() || '',
    guests: Number(data.guests) || 1,
    // 大人／小孩（選填）：只在有小孩時寫入，且一律由總人數回推，保證 guests = adults + children
    ...splitFields(Number(data.guests) || 1, data.children),
    ...(data.guestsUnknown === true ? { guestsUnknown: true } : {}),
    date: data.date,
    timeSlot: data.timeSlot,
    notes: {
      pet: !!data.notes?.pet,
      // 有小孩一律勾「兒童」（只補 true，不自動取消；鍵順序維持 pet/child/mobility/text）
      child: !!data.notes?.child || normalizeSplit(Number(data.guests) || 1, data.children).children > 0,
      mobility: !!data.notes?.mobility,
      text: data.notes?.text || ''
    },
    source: data.source || 'online',
    status: data.status || 'confirmed',
    assignedTableId: data.assignedTableId || null,
    extraTableIds: Array.isArray(data.extraTableIds) ? data.extraTableIds.map(String) : [],
    lineUserId: data.lineUserId || null,
    manageToken: data.manageToken || createManageToken(),
    lastGuestEditAt: data.lastGuestEditAt || null,
    guestEditCount: Number(data.guestEditCount) || 0,
    guestEditHistory: Array.isArray(data.guestEditHistory) ? data.guestEditHistory : [],
    cancellationReason: data.cancellationReason || null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    createdBy: data.createdBy || 'guest'
  }
  list.push(booking)
  write(list)

  // upsert 到 customers（自動建立顧客檔）
  if (booking.phone) {
    // 本機日期窗外的老顧客：帶檔時從雲端查到過 → 先收進本機，upsert 才會更新既有顧客檔，
    // 不會另建一份空白顧客檔推上去蓋掉黑名單／備註／過敏（見 services/remoteHistory）。
    adoptFetchedCustomer(booking.phone)
    customerService.upsert({
      phone: booking.phone,
      name: booking.name,
      lineUserId: booking.lineUserId,
      partySize: knownGuests(booking), // 未填人數不把暫記的席數累計進顧客檔
      source: booking.source,
      notes: booking.notes.text,
    })
  }

  return booking
}

// === 更新 ===
export function update(id, patch) {
  const list = read()
  const idx = list.findIndex(b => b.id === id)
  if (idx < 0) return null
  const merged = { ...list[idx], ...patch }
  // 有小孩一律勾「兒童」：任何寫入路徑（店員改單、客人改人數…）只要結果 children>0 就補 notes.child=true
  const childNotes = forcedChildNotes(merged)
  if (childNotes) merged.notes = childNotes
  list[idx] = { ...merged, updatedAt: new Date().toISOString() }
  write(list)
  return list[idx]
}

// === 員工後台編輯訂位 ===
// 與客人自助改（updateBookingByGuest）不同：不需 token、不限可編輯時段（店員可隨時改）。
// 解除桌位的規則（2026-10 前台尖峰優化 A3：過去只要人數一變就解除，店員改完還得重新指派）：
//   - 改日期或時段 → 解除並釋放原桌（原桌是為舊時段排的，避免留下指向舊綁定的孤兒 reserved 桌）
//   - 只改人數 → 新人數 ≤ 指派桌（主桌＋併桌副桌）的「擠一擠」上限（capacity.squeezeSeats）就保留；
//     坐不下才解除（呼叫端比對回傳的 assignedTableId 提示「已解除桌位，請重新指派」）
//   - 已入座（arrived）改人數 → 一律不動桌（客人已經坐著；超過容量由 UI 黃字提示）
// 釋桌只放仍由這筆持有的桌（releaseTableIfHeldBy）。
// ★ 不寫 lastGuestEditAt/guestEditHistory（那是客人專用欄位，寫了會誤觸卡片「客人自行修改」標記）。
export function guestsFitHeldTables(booking, guests) {
  const held = heldTableNumbers(booking)
  if (!held.length) return false
  const tables = held.map(n => tableService.getByNumber(n)).filter(Boolean)
  if (tables.length !== held.length) return false   // 桌已不存在 → 無從判斷，照舊解除
  return Number(guests) <= squeezeSeats(tables)
}

export function updateByStaff(id, patch) {
  const booking = getById(id)
  if (!booking) return null
  const changed = k => patch[k] !== undefined && String(patch[k]) !== String(booking[k])
  const slotChanged = changed('date') || changed('timeSlot')
  const guestsChanged = changed('guests')
  const shouldUnassign = slotChanged
    || (guestsChanged && booking.status !== 'arrived' && !guestsFitHeldTables(booking, patch.guests))
  const cleanPatch = { ...patch }
  // 補填／改了人數 → 不再是「人數未填」（到店改人數等路徑只送 guests，也在這裡一併清掉）
  if (booking.guestsUnknown && guestsChanged && patch.guestsUnknown === undefined) cleanPatch.guestsUnknown = false
  let releasedTables = []
  if (shouldUnassign && booking.assignedTableId) {
    cleanPatch.assignedTableId = null
    cleanPatch.extraTableIds = []
    releasedTables = [booking.assignedTableId, ...(Array.isArray(booking.extraTableIds) ? booking.extraTableIds : [])]
  }
  const updated = update(id, cleanPatch)
  releasedTables.forEach(t => releaseTableIfHeldBy(t, id))
  return updated
}

export function upsertFromRemote(data) {
  if (!data?.id) return null
  const list = read()
  const idx = list.findIndex(b => b.id === data.id)
  const booking = {
    name: '',
    phone: '',
    guests: 1,
    date: '',
    timeSlot: '',
    notes: {},
    source: 'line',
    status: 'confirmed',
    assignedTableId: null,
    extraTableIds: [],
    lineUserId: null,
    manageToken: data.manageToken || data.token || null,
    lastGuestEditAt: null,
    guestEditCount: 0,
    guestEditHistory: [],
    cancellationReason: null,
    createdAt: data.createdAt || new Date().toISOString(),
    createdBy: 'guest',
    ...data,
    manageToken: data.manageToken || data.token || null,
    updatedAt: data.updatedAt || new Date().toISOString(),
  }
  if (idx >= 0) list[idx] = { ...list[idx], ...booking }
  else list.push(booking)
  write(list)
  return booking
}

export function verifyGuestAccess(id, token, tail) {
  const booking = ensureManageToken(id)
  if (!booking) return { ok: false, reason: '找不到此訂位' }
  if (!token || token !== booking.manageToken) return { ok: false, reason: '管理連結無效，請確認是否使用最新連結' }

  const normalized = digits(tail)
  if (![3, 4].includes(normalized.length)) return { ok: false, reason: '請輸入手機末 3 或 4 碼' }
  if (phoneTail(booking.phone, normalized.length) !== normalized) return { ok: false, reason: '電話末碼不符合此訂位' }

  return { ok: true, booking }
}

export function updateBookingByGuest(id, token, patch) {
  const booking = ensureManageToken(id)
  if (!booking) return { ok: false, reason: '找不到此訂位' }
  if (!token || token !== booking.manageToken) return { ok: false, reason: '管理連結無效' }
  const editable = isGuestEditable(booking)
  if (!editable.ok) return editable

  const structuralKeys = ['date', 'timeSlot', 'guests']
  const shouldUnassign = structuralKeys.some(key => patch[key] !== undefined && String(patch[key]) !== String(booking[key]))
  const changedKeys = Object.keys(patch).filter(key => JSON.stringify(patch[key]) !== JSON.stringify(booking[key]))
  const historyEntry = {
    id: createManageToken().slice(0, 12),
    type: 'guest_update',
    at: new Date().toISOString(),
    changedKeys,
    before: {
      name: booking.name,
      phone: booking.phone,
      guests: booking.guests,
      date: booking.date,
      timeSlot: booking.timeSlot,
      notes: booking.notes,
      assignedTableId: booking.assignedTableId,
    },
    after: {
      name: patch.name ?? booking.name,
      phone: patch.phone ?? booking.phone,
      guests: patch.guests ?? booking.guests,
      date: patch.date ?? booking.date,
      timeSlot: patch.timeSlot ?? booking.timeSlot,
      notes: patch.notes ?? booking.notes,
      assignedTableId: shouldUnassign ? null : booking.assignedTableId,
    },
  }
  const cleanPatch = {
    ...patch,
    ...(shouldUnassign ? { assignedTableId: null, extraTableIds: [] } : {}),
    lastGuestEditAt: new Date().toISOString(),
    guestEditCount: (Number(booking.guestEditCount) || 0) + 1,
    guestEditHistory: [...(Array.isArray(booking.guestEditHistory) ? booking.guestEditHistory : []), historyEntry],
  }
  const updated = update(id, cleanPatch)
  // 結構性改動（日期/時段/人數）會解除桌位 → 主桌＋併桌副桌一併釋放（僅限仍由本筆持有），避免孤兒 reserved 桌
  if (shouldUnassign) releaseAllTablesIfHeldBy(booking, id)
  return { ok: true, booking: updated, changes: cleanPatch }
}

export function cancelBookingByGuest(id, token, reason = '') {
  const booking = ensureManageToken(id)
  if (!booking) return { ok: false, reason: '找不到此訂位' }
  if (!token || token !== booking.manageToken) return { ok: false, reason: '管理連結無效' }
  const editable = isGuestEditable(booking)
  if (!editable.ok) return editable
  const updated = update(id, {
    status: 'cancelled',
    assignedTableId: null,
    extraTableIds: [],
    cancellationReason: {
      source: 'guest',
      reason: String(reason || '').trim() || '未提供',
      at: new Date().toISOString(),
    },
    lastGuestEditAt: new Date().toISOString(),
    guestEditCount: (Number(booking.guestEditCount) || 0) + 1,
    guestEditHistory: [
      ...(Array.isArray(booking.guestEditHistory) ? booking.guestEditHistory : []),
      {
        id: createManageToken().slice(0, 12),
        type: 'guest_cancel',
        at: new Date().toISOString(),
        reason: String(reason || '').trim() || '未提供',
        before: {
          guests: booking.guests,
          date: booking.date,
          timeSlot: booking.timeSlot,
          assignedTableId: booking.assignedTableId,
        },
      },
    ],
  })
  // 客人取消 → 釋放原本佔用的主桌＋併桌副桌（僅限仍由本筆持有，避免孤兒 reserved 桌）
  releaseAllTablesIfHeldBy(booking, id)
  return { ok: true, booking: updated }
}

export function remove(id) {
  const list = read().filter(b => b.id !== id)
  write(list)
}

// === 狀態 ===
export function setStatus(id, status) {
  const patch = { status }
  // 從非到達狀態變成 arrived → 記錄實際到達時間
  if (status === 'arrived') {
    const cur = getById(id)
    if (cur && !cur.actualArrivalTime) patch.actualArrivalTime = new Date().toISOString()
  }
  // 從 arrived 變回 confirmed（誤觸復原）→ 清掉
  if (status === 'confirmed') {
    patch.actualArrivalTime = null
  }
  const b = update(id, patch)
  if (status === 'noshow' && b) recordNoshow(b)
  return b
}

// 狀態循環：confirmed -> arrived -> completed
export function cycleStatus(id) {
  const b = getById(id)
  if (!b) return null
  const order = ['confirmed', 'arrived', 'completed']
  const i = order.indexOf(b.status)
  const next = order[(i + 1) % order.length]
  return setStatus(id, next)
}

// === 桌位指派 ===
// 單桌指派：一律把 extraTableIds 重設為 []。過去只寫主桌，先前併桌預配殘留的副桌會被帶進單桌預配
// （副桌在地圖/容量/入座仍被當成這筆佔用 → 幽靈佔用；seatBooking 也會把副桌一起坐上去）。
// 多桌請走 assignTables。
export function assignTable(bookingId, tableNumber) {
  return update(bookingId, { assignedTableId: tableNumber, extraTableIds: [] })
}

// 多桌指派（大組併桌）：tableNumbers[0]=主桌（assignedTableId），其餘=額外桌（extraTableIds）。
// 去重去空；單桌時 extraTableIds 自然為 []。只記錄在 booking 上（不動桌況），
// 現場帶位的桌況佔用由 seatingService.assignBookingTablesMulti 另行處理。
export function assignTables(bookingId, tableNumbers) {
  const nums = [...new Set((tableNumbers || []).map(String).filter(Boolean))]
  const [main = null, ...extra] = nums
  return update(bookingId, { assignedTableId: main, extraTableIds: extra })
}

// 解除指派：主桌與額外桌一起清（併桌預配解除時不留孤兒額外桌）。
export function unassignTable(bookingId) {
  return update(bookingId, { assignedTableId: null, extraTableIds: [] })
}

// === No-show 記錄 ===
function readNoshow() {
  try {
    return JSON.parse(localStore.getItem(NOSHOW_KEY) || '{}')
  } catch {
    return {}
  }
}

function writeNoshow(obj) {
  localStore.setItem(NOSHOW_KEY, JSON.stringify(obj))
}

export function recordNoshow(booking) {
  const all = readNoshow()
  const phone = booking.phone
  if (!phone) return
  if (!all[phone]) all[phone] = { count: 0, dates: [] }
  all[phone].count += 1
  all[phone].dates.push({ date: booking.date, bookingId: booking.id })
  writeNoshow(all)
}

export function getNoshowCount(phone) {
  if (!phone) return 0
  return readNoshow()[phone]?.count || 0
}

// No-show 風險分級：0 無 / 1 低(1次) / 2 中(2次) / 3 高(≥3次)
export function noshowRisk(phone) {
  const n = getNoshowCount(phone)
  if (n >= 3) return 3
  if (n === 2) return 2
  if (n === 1) return 1
  return 0
}

export function searchNoshow(phone) {
  if (!phone) return []
  const all = readNoshow()
  return Object.entries(all)
    .filter(([k]) => k.includes(phone))
    .map(([k, v]) => ({ phone: k, ...v }))
}

// recordNoshow 的反向操作：店員誤標 No-show 後按「復原」，把剛才加上去的一次扣回。
// count 有下限 0（不會變負數）。優先用 bookingId 精準找出對應的那一筆 dates 記錄刪除，
// 讓 count 與 dates 陣列筆數保持一致；找不到（例如舊資料沒存 bookingId）則退而求其次移除最後一筆。
// ★ 只在「使用者主動按復原」時呼叫——系統自動換日標記的 no-show 本來就不記罰則（見
//   seatingService.executeSweepActions 的 mark-noshow-auto），沒有對應的復原需求。
export function revokeNoshow(phone, bookingId) {
  if (!phone) return
  const all = readNoshow()
  const rec = all[phone]
  if (!rec || !rec.count) return
  rec.count = Math.max(0, rec.count - 1)
  if (Array.isArray(rec.dates) && rec.dates.length) {
    const idx = bookingId ? rec.dates.findIndex(d => d.bookingId === bookingId) : rec.dates.length - 1
    rec.dates.splice(idx >= 0 ? idx : rec.dates.length - 1, 1)
  }
  writeNoshow(all)
}

// === 工具 ===
// 找出指定時段「即將到達」的訂位（用於即時通知外場）
export function listUpcoming(date, withinMinutes = 60) {
  const now = new Date()
  return listByDate(date).filter(b => {
    if (b.status !== 'confirmed') return false
    if (!b.timeSlot) return false
    const [hh, mm] = b.timeSlot.split(':').map(Number)
    const slot = new Date(now)
    slot.setHours(hh, mm, 0, 0)
    const diffMin = (slot - now) / 60000
    return diffMin >= -15 && diffMin <= withinMinutes
  }).sort((a, b) => (a.timeSlot || '').localeCompare(b.timeSlot || ''))
}

// === 匯出 CSV ===
export function exportCSV() {
  const list = read()
  const headers = ['訂位編號', '姓名', '電話', '人數', '日期', '時段', '指派桌', '寵物', '兒童', '行動不便', '備註', '來源', '廣告來源', '狀態', '建立時間']
  const rows = list.map(b => [
    b.id, b.name, b.phone, b.guests, b.date, b.timeSlot, b.assignedTableId || '',
    b.notes?.pet ? 'Y' : '', b.notes?.child ? 'Y' : '', b.notes?.mobility ? 'Y' : '',
    csvNoteText(b), b.source, formatAttribution(b.attribution), b.status, b.createdAt
  ])
  const escape = (v) => {
    const s = String(v ?? '')
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const csv = [headers, ...rows].map(r => r.map(escape).join(',')).join('\n')
  return '﻿' + csv
}
