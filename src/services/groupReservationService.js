// groupReservationService：旅行社團體預排單
// 用隨機 id 當主鍵。一張團單 = 一個旅行社/導遊 + 一個日期 + 一到多個梯次(batch) + 人數結構。
// schema:
// { id, date, schemaVersion, agencyId, guideId, agencyName, guideName, guidePhone,
//   batches:[{ id, label, timeSlot, tableNumbers:[], guests, note }],
//   counts:{ total, vegetarian, child, mobility, wheelchair },
//   allergyText, tableSideNeeds, busInfo, notes, spend, status,
//   createdBy, createdAt, updatedAt }
// 重要規則：
//  - 所有彙算/關聯一律用 agencyId/guideId；agencyName/guideName/guidePhone 僅供顯示快照。
//  - 團體生命週期內永不建立任何 booking 文件（避免與容量整桌扣除雙扣）。
//  - 容量採「嚴格扣整桌」：見 utils/capacity.js 的 groupHeldSeats / groupOccupancyWindow。
import {
  occupancyMinutes,
  groupOccupancyWindow,
  groupTableNumbers,
  guestBatches,
  guestTableNumbers,
  toMinutes,
  CAPACITY_EXCLUDED_STATUSES,
} from '../utils/capacity'
import { isTableUsableOnDate } from '../utils/tableAvailability'
import * as localStore from './localStore'

const STORAGE_KEY = 'chicken_group_reservations_v1'
export const GROUP_SCHEMA_VERSION = 1

export const GROUP_STATUSES = ['planned', 'confirmed', 'arrived', 'completed', 'cancelled']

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
  return 'G' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6).toUpperCase()
}

function batchUid() {
  return 'BT' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5).toUpperCase()
}

function normalizeCounts(counts = {}) {
  return {
    total: Number(counts.total) || 0,
    vegetarian: Number(counts.vegetarian) || 0,
    child: Number(counts.child) || 0,
    mobility: Number(counts.mobility) || 0,
    wheelchair: Number(counts.wheelchair) || 0,
  }
}

function normalizeBatch(b = {}) {
  return {
    id: b.id || batchUid(),
    label: b.label || '第一梯',
    timeSlot: b.timeSlot || '11:00',
    tableNumbers: Array.isArray(b.tableNumbers) ? b.tableNumbers.map(String) : [],
    guests: Number(b.guests) || 0,
    note: b.note || '',
    isEscort: !!b.isEscort,   // 司領桌（司機+領隊）特殊梯次；舊資料無此鍵 → false
    // 整梯清桌釋出時間：桌位 currentRef 清空後，這是「此梯已消化」的唯一持久證據。
    // 面板按鈕、團保推導（buildGroupHolds）、排程視圖都靠它——白名單制，漏了會被剝除。
    releasedAt: b.releasedAt || null,
  }
}

// === 讀取 ===
export function listAll() {
  return read().map(g => ({
    schemaVersion: GROUP_SCHEMA_VERSION,
    agencyId: null,
    guideId: null,
    agencyName: '',
    guideName: '',
    guidePhone: '',
    allergyText: '',
    tableSideNeeds: '',
    busInfo: '',
    notes: '',
    spend: 0,
    status: 'planned',
    ...g,
    batches: Array.isArray(g.batches) ? g.batches.map(normalizeBatch) : [],
    counts: normalizeCounts(g.counts),
  }))
}

export function getById(id) {
  return listAll().find(g => g.id === id) || null
}

export function listByDate(date) {
  return listAll().filter(g => g.date === date)
}

// 某日「仍佔位」的團（排除 cancelled/completed）— 給今日疊加與容量推導用
export function listActiveByDate(date) {
  return listByDate(date).filter(g => !CAPACITY_EXCLUDED_STATUSES.includes(g.status))
}

// === 新增 ===
export function create(data) {
  const list = read()
  const now = new Date().toISOString()
  const batches = (Array.isArray(data.batches) && data.batches.length
    ? data.batches
    : [{ label: '第一梯', timeSlot: data.timeSlot || '11:00', tableNumbers: [], guests: data.counts?.total || 0 }]
  ).map(normalizeBatch)

  const group = {
    id: uid(),
    date: data.date,
    schemaVersion: GROUP_SCHEMA_VERSION,
    agencyId: data.agencyId || null,
    guideId: data.guideId || null,
    agencyName: data.agencyName?.trim() || '',
    guideName: data.guideName?.trim() || '',
    guidePhone: data.guidePhone?.trim() || '',
    batches,
    counts: normalizeCounts(data.counts),
    allergyText: data.allergyText?.trim() || '',
    tableSideNeeds: data.tableSideNeeds?.trim() || '',
    busInfo: data.busInfo?.trim() || '',
    notes: data.notes?.trim() || '',
    spend: Number(data.spend) || 0,
    status: data.status || 'planned',
    createdBy: data.createdBy || 'staff',
    createdAt: now,
    updatedAt: now,
  }
  list.push(group)
  write(list)
  return group
}

// === 更新 ===
export function update(id, patch) {
  const list = read()
  const idx = list.findIndex(g => g.id === id)
  if (idx < 0) return null
  const next = { ...list[idx], ...patch, updatedAt: new Date().toISOString() }
  if (patch.batches) next.batches = patch.batches.map(normalizeBatch)
  if (patch.counts) next.counts = normalizeCounts(patch.counts)
  list[idx] = next
  write(list)
  return next
}

export function setStatus(id, status) {
  if (!GROUP_STATUSES.includes(status)) return null
  return update(id, { status })
}

export function remove(id) {
  write(read().filter(g => g.id !== id))
}

// === 梯次（batch）操作 ===
export function setBatchTables(id, batchId, tableNumbers) {
  const group = getById(id)
  if (!group) return null
  const batches = group.batches.map(b =>
    b.id === batchId ? { ...b, tableNumbers: tableNumbers.map(String) } : b
  )
  return update(id, { batches })
}

// 梯次釋出標記：整梯清桌釋出後在 batch 留下持久痕跡。
// 沒有它，桌清空（currentRef=null）的瞬間「此梯消化過」的證據就消失——
// 面板會再次顯示「梯次入座」、桌況圖會把桌畫回「團保」（2026-06-12 店長實測 bug 根因）。
export function markBatchReleased(id, batchId, releasedAt = new Date().toISOString()) {
  const group = getById(id)
  if (!group) return null
  const batches = (group.batches || []).map(b =>
    b.id === batchId ? { ...b, releasedAt } : b
  )
  return update(id, { batches })
}

// 撤銷梯次釋出標記（只給「逐桌清桌」的復原用）：清完最後一桌時自動落的 releasedAt，按「↩ 復原」要倒回。
// 寫 null（不是刪鍵）：normalizeBatch 白名單以 `b.releasedAt || null` 收斂，null 會被保留、雲端同步也是顯式值。
export function clearBatchReleased(id, batchId) {
  const group = getById(id)
  if (!group) return null
  const batches = (group.batches || []).map(b =>
    b.id === batchId ? { ...b, releasedAt: null } : b
  )
  return update(id, { batches })
}

// 梯次追加一張圈桌（現場「臨時加桌」用）：已在圈桌內則不重複加
export function addBatchTable(id, batchId, tableNumber) {
  const group = getById(id)
  if (!group) return null
  const num = String(tableNumber)
  const batches = (group.batches || []).map(b =>
    b.id !== batchId || (b.tableNumbers || []).map(String).includes(num) ? b
      : { ...b, tableNumbers: [...(b.tableNumbers || []).map(String), num] }
  )
  return update(id, { batches })
}

// 換掉某梯次圈桌中的一張桌（現場「改派桌位」用）：fromTable → toTable，只動指定梯
export function swapBatchTable(id, batchId, fromTable, toTable) {
  const group = getById(id)
  if (!group) return null
  const batches = group.batches.map(b =>
    b.id !== batchId ? b : {
      ...b,
      tableNumbers: (b.tableNumbers || []).map(n =>
        String(n) === String(fromTable) ? String(toTable) : String(n)),
    }
  )
  return update(id, { batches })
}

// === 平面圖規劃：桌位衝突偵測（前端即時提示；後端 groupReserveTables 為原子真相）===
// 回傳 { tableNumber: { type, ... } }，列出在同日、時間窗與 candidateTimeSlot 重疊而不可選的桌號：
//   - type:'group'   其他團佔用（{ groupId, agencyName, label }）
//   - type:'booking' 一般訂位已指派桌（{ bookingId, name }）——含大組併桌的副桌 extraTableIds
// excludeGroupId 為正在編輯的本團；bookings 由呼叫端（含 context）傳入做一般訂位衝突檢查。
export function tableConflictsForBatch({ date, timeSlot, settings = {}, excludeGroupId = null, bookings = [] }) {
  const durationMin = occupancyMinutes(settings)
  const candStart = toMinutes(timeSlot)
  const candEnd = candStart + durationMin
  const overlaps = (s) => s < candEnd && candStart < s + durationMin
  const conflicts = {}

  // 1) 其他團佔用
  listActiveByDate(date).forEach(g => {
    if (g.id === excludeGroupId) return
    g.batches.forEach(b => {
      if (!overlaps(toMinutes(b.timeSlot))) return
      ;(b.tableNumbers || []).forEach(n => {
        if (!conflicts[n]) conflicts[n] = { type: 'group', groupId: g.id, agencyName: g.agencyName, label: b.label }
      })
    })
  })

  // 2) 一般訂位已指派桌（同日、時間窗重疊、未取消/未到/未完成）
  // 主桌 assignedTableId 與大組併桌的副桌 extraTableIds 都算佔用：只看主桌會讓團體圈走散客的副桌 → 同桌超賣。
  // （不 import seatingService.bookingTableNumbers：seatingService 已 import 本檔，避免循環依賴。）
  ;(bookings || []).forEach(b => {
    if (b.date !== date || !b.timeSlot) return // 無時段者跳過，避免 0 分窗誤判
    const nums = [...new Set([b.assignedTableId, ...(b.extraTableIds || [])].filter(Boolean).map(String))]
    if (!nums.length) return
    if (CAPACITY_EXCLUDED_STATUSES.includes(b.status)) return
    if (!overlaps(toMinutes(b.timeSlot))) return
    nums.forEach(n => {
      if (!conflicts[n]) conflicts[n] = { type: 'booking', bookingId: b.id, name: b.name }
    })
  })

  return conflicts
}

// 是否為「未完成的空白草稿」：無旅行社、總人數 0、未圈任何桌。
// 用於防止連點「新增團單」產生多筆空白團單（已有空白草稿則改為選取它）。
export function isBlankGroup(g) {
  return !!g && !g.agencyId && !(g.agencyName || '').trim() &&
    (g.counts?.total || 0) === 0 && groupTableNumbers(g).length === 0
}

// 複製團單為新草稿（給「複製上一筆團單」）：保留旅行社/導遊/人數/特殊需求/梯次結構與場次，
// 但 **清空 tableNumbers**（須重新圈桌，避免沿用舊桌造成衝突）、重生 batch id、spend 歸零、
// status=planned、可改日期。純函式：回傳草稿物件（無 id），由容器當 initialGroup 走草稿優先建立。
export function cloneGroupForDuplicate(source, { date } = {}) {
  if (!source) return null
  const batches = (source.batches || []).map(b => ({
    id: batchUid(),
    label: b.label || '第一梯',
    timeSlot: b.timeSlot || '11:00',
    tableNumbers: [],
    guests: Number(b.guests) || 0,
    note: b.note || '',
    isEscort: !!b.isEscort,
  }))
  if (!batches.length) batches.push({ id: batchUid(), label: '第一梯', timeSlot: '11:00', tableNumbers: [], guests: 0, note: '' })
  return {
    date: date || source.date,
    schemaVersion: GROUP_SCHEMA_VERSION,
    agencyId: source.agencyId || null,
    agencyName: source.agencyName || '',
    guideId: source.guideId || null,
    guideName: source.guideName || '',
    guidePhone: source.guidePhone || '',
    batches,
    counts: normalizeCounts(source.counts),
    allergyText: source.allergyText || '',
    tableSideNeeds: source.tableSideNeeds || '',
    busInfo: source.busInfo || '',
    notes: source.notes || '',
    spend: 0,
    status: 'planned',
  }
}

// 改期草稿（給團體「📅 改期」）：把整團移到新日期，保留**同一個 id** 與旅行社/導遊/
// 人數結構/梯次結構（label/timeSlot/guests/isEscort）/特殊需求，但**清空所有 tableNumbers**
// ——跨日的實體桌意義不同（新日可能被別團圈走或維修中），一律在新日期重新圈桌；同時清 releasedAt
// （改期＝在新日重新規劃，不帶舊日的清桌痕跡）。純函式：回傳草稿物件（保留 id），由容器當
// editorGroup（isNew=false）交給編輯器走 reserveExisting → groupReserveTables 原子把關搬移。
export function buildRescheduleDraft(group, newDate) {
  if (!group) return null
  return {
    ...group,
    date: newDate || group.date,
    batches: (group.batches || []).map(b => ({ ...b, tableNumbers: [], releasedAt: null })),
  }
}

// 一次性清除既有殘留的空白草稿（無旅行社、0 人、未圈桌）。
// 草稿優先（記憶體草稿，填好才寫入）改版後不會再產生空白；此函式用於清掉舊版殘留。
// 回傳清除筆數；本機刪除後由呼叫端 syncCloudSoon 觸發雲端泛型差異刪除。
export function purgeBlankGroups() {
  const list = read()
  const kept = list.filter(g => !isBlankGroup({
    ...g,
    counts: normalizeCounts(g.counts),
    batches: Array.isArray(g.batches) ? g.batches : [],
  }))
  const removed = list.length - kept.length
  if (removed) write(kept)
  return removed
}

// 儲存前驗證（純函式，供 UI 與測試共用）。回傳錯誤訊息字串；null = 通過。
// capByNum: { 桌號: 容量 } 用來計算各梯/全團保留席數。
// tables（選填）：給定時檢查圈到的桌在 group.date 是否停用/維修中（擋住「圈了一張當天不存在的桌」）。
// ⚠️ 席位不夠（7 人圈一張 6 人桌）**不擋**：大客滿時店家會請客人擠一擠，改由 groupSeatWarnings
//    回報「超坐 N 人」黃字提醒。硬擋只剩基本欄位、停用/維修桌（撞桌由 tableConflictsForBatch 與後端交易把關）。
export function validateGroupForSave(group, capByNum = {}, tables = null) {
  if (!group) return '尚未選取團單'
  if (!group.agencyId && !(group.agencyName || '').trim()) return '請選擇或新增旅行社'
  const total = Number(group.counts?.total) || 0
  if (total <= 0) return '請填寫總人數（需大於 0）'
  const batches = group.batches || []
  // 旅客梯次（排除司領桌）：梯次數量、人數、保留席等旅客口徑只看旅客梯次
  const gBatches = guestBatches(group)
  if (!gBatches.length) return '請至少新增一個梯次'
  const seatsOf = (nums) => (nums || []).reduce((s, n) => s + (Number(capByNum[n]) || 0), 0)
  const tableByNum = Array.isArray(tables) ? new Map(tables.map(t => [String(t.number), t])) : null
  for (const b of batches) {
    const escort = !!b.isEscort
    // 司領桌：可填人數（預設不擋 0），只需 ≥1 桌；旅客梯次：人數需大於 0
    if (!escort && (Number(b.guests) || 0) <= 0) return `「${b.label}」用餐人數需大於 0`
    if (!(b.tableNumbers || []).length) return `「${b.label}」請至少圈一桌`
    // 圈到當日停用/維修中的桌 → 擋下（否則入座當天才發現桌子不能用）
    if (tableByNum && group.date) {
      const bad = (b.tableNumbers || []).find(n => {
        const t = tableByNum.get(String(n))
        return t && !isTableUsableOnDate(t, group.date)
      })
      if (bad) return `「${b.label}」圈到的 ${bad} 在當日停用/維修中，請改圈其他桌`
    }
    // 圈了桌但一席都不算數（桌已刪除／容量 0）→ 等於沒圈，仍擋；席位「不夠」則只警示（見 groupSeatWarnings）。
    if (!escort && seatsOf(b.tableNumbers) <= 0) return `「${b.label}」圈到的桌沒有可用席位，請改圈其他桌`
  }
  // 旅客保留席（不含司領桌）。全是 0 席＝圈到的桌都不算數（容量 0 或當日不可用），仍要擋。
  const held = seatsOf(guestTableNumbers(group))
  if (held <= 0) return '請至少圈一桌'
  return null
}

// 席位超坐警示（純函式；**不擋存檔**，UI 以黃字顯示）。回傳陣列，空陣列＝沒有超坐。
//   { key, label, guests, seats, over, message }
//   - 每個旅客梯次：人數 > 該梯圈到的席數 → 超坐。
//   - 單一旅客梯次時，總人數 > 旅客保留席 → 超坐（多梯次＝兩段輪替，總人數本來就可大於保留席）。
//   司領桌（isEscort）不計：司機領隊擠一擠是常態，也不在旅客口徑內。
export function groupSeatWarnings(group, capByNum = {}) {
  if (!group) return []
  const seatsOf = (nums) => (nums || []).reduce((s, n) => s + (Number(capByNum[n]) || 0), 0)
  const gBatches = guestBatches(group)
  const out = []
  if (gBatches.length === 1) {
    const total = Number(group.counts?.total) || 0
    const held = seatsOf(guestTableNumbers(group))
    if (total > 0 && held > 0 && total > held) {
      out.push({ key: 'total', label: gBatches[0].label, guests: total, seats: held, over: total - held,
        message: `已圈 ${held} 席 / 需 ${total} 席，超坐 ${total - held} 人` })
    }
    return out
  }
  gBatches.forEach(b => {
    const guests = Number(b.guests) || 0
    const seats = seatsOf(b.tableNumbers)
    if (guests > 0 && seats > 0 && guests > seats) {
      out.push({ key: b.id || b.label, label: b.label, guests, seats, over: guests - seats,
        message: `「${b.label}」已圈 ${seats} 席 / 需 ${guests} 席，超坐 ${guests - seats} 人` })
    }
  })
  return out
}

// 某日已被任何團佔用的桌號集合（給今日疊加顯示用）
export function tablesHeldOnDate(date) {
  const map = {}
  listActiveByDate(date).forEach(g => {
    groupTableNumbers(g).forEach(n => {
      if (!map[n]) map[n] = { groupId: g.id, agencyName: g.agencyName }
    })
  })
  return map
}

// === 歷史彙算（即時，不用計數器；用 id 關聯，禁用名稱字串 join）===
function statsFor(predicate) {
  const groups = listAll().filter(g => g.status !== 'cancelled').filter(predicate)
  const totalGuests = groups.reduce((s, g) => s + (Number(g.counts?.total) || 0), 0)
  const totalSpend = groups.reduce((s, g) => s + (Number(g.spend) || 0), 0)
  const lastVisit = groups.reduce((acc, g) => (g.date > acc ? g.date : acc), '')
  return {
    visits: groups.length,
    totalGuests,
    totalSpend,
    lastVisit,
    history: groups.slice().sort((a, b) => (b.date || '').localeCompare(a.date || '')),
  }
}

export function statsForAgency(agencyId) {
  return statsFor(g => g.agencyId === agencyId)
}

export function statsForGuide(guideId) {
  return statsFor(g => g.guideId === guideId)
}

// 旅行社貢獻排名（依 totalSpend 由大到小）
export function agencyContributionRanking() {
  const byAgency = {}
  listAll().filter(g => g.status !== 'cancelled' && g.agencyId).forEach(g => {
    const a = byAgency[g.agencyId] || { agencyId: g.agencyId, agencyName: g.agencyName, visits: 0, totalGuests: 0, totalSpend: 0, lastVisit: '' }
    a.visits += 1
    a.totalGuests += Number(g.counts?.total) || 0
    a.totalSpend += Number(g.spend) || 0
    if (g.date > a.lastVisit) a.lastVisit = g.date
    a.agencyName = g.agencyName || a.agencyName
    byAgency[g.agencyId] = a
  })
  return Object.values(byAgency).sort((a, b) => b.totalSpend - a.totalSpend)
}
