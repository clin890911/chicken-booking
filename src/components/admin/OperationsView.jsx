import { knownGuests, isGuestsUnknown } from '../../utils/partySplit'
import BookingNote from '../booking/BookingNote'
import { toastWaitlistSeat } from '../../utils/waitlistSeatToast'
import SyncStatusPill from '../layout/SyncStatusPill'
import SeatUndoBar from './ops/SeatUndoBar'
import { useState, useMemo, useEffect, useLayoutEffect, useRef } from 'react'
import { ArrowDown, ArrowUp } from 'lucide-react'
import FloorMap from './floormap/FloorMap'
import ArrivalStrip from './floormap/ArrivalStrip'
import TableDrawer from './floormap/TableDrawer'
import CleaningListSheet from './floormap/CleaningListSheet'
import ModeBanner, { moveSourceNote } from './ops/ModeBanner'
import OpsRail from './ops/OpsRail'
import OpsHintBar from './ops/OpsHintBar'
import { computeStoreStats, phaseLine, seatableNowTables } from '../../utils/opsAlerts'
import { classifyTodayPulse } from '../../utils/bookingPulse'
import { listToday as opsLogToday } from '../../services/opsLogService'
import OpsLogModal from './ops/OpsLogModal'
import TableScheduleView from './ops/TableScheduleView'
import TableSummaryView from './ops/TableSummaryView'
import BookingDetailSheet from '../booking/BookingDetailSheet'
import { nextBookableSlot, pastSlotFix } from './ops/QuickReservePanel'
import { convertNote, finishConvertedWaitlist } from '../../services/waitlistService'
import { useBooking } from '../../contexts/BookingContext'
import { PreferFloorContext } from '../../contexts/preferFloorContext'
import { suggestionFloorHint } from '../../utils/floorPreference'
import { useToast, useConfirm } from '../ui/Toast'
import { useRegisterSeatUndoSlot } from '../ui/seatUndoContext'
import { useAuth } from '../../contexts/AuthContext'
import { findPreassignedBooking, preassignConflicts, assignmentWindow, lockKindFor, buildPreassignTableMap, squeezeSeats } from '../../utils/capacity'
import { assignmentKind, statusZh } from '../../utils/tableStatus'
import { isTableUsableOnDate } from '../../utils/tableAvailability'
import { conflictLine, releaseOverlappingPreassigns, restoreReleasedPreassigns, restoreNote } from '../../utils/preassignOverride'
import { buildGroupHolds, todayActiveGroups, reseatCandidateTables } from '../../utils/groupLive'
import { buildOpsTablePresentation } from '../../utils/opsTablePresentation'
import { buildTableTurns } from '../../utils/tableTurns'
import { seatedMoveWarningSignature } from '../../utils/seatedMoveWarnings'
import { todayStr, nowSlot } from '../../utils/timeSlots'
import { OVERTIME_STROKE } from './floormap/TableShape'
import { STATUS_COLOR, GROUP_HOLD_COLOR, PREASSIGN_COLOR, DINING_STAGE_FILL, SELECTION_STYLE } from './floormap/statusColors'
import { seatedText, seatedTablesOf, movedText, joinTables, toastSeatUndo, toastSeatDone, SEAT_UNDO_MS, SEAT_TOAST_PLACEMENT } from '../../utils/seatFeedback'
import SegmentedControl from '../ui/SegmentedControl'
import { seatingPerms } from '../../utils/seatingPerms'
import { bookingTableNumbers } from '../../utils/bookingTables'
import { preassignArriveConflictLines, toastSeatedWithUndo, preassignTakenByOthers, seatArriveSelection } from '../../utils/arriveSeat'
import { resolveSuggestedTables } from '../../utils/suggestionApply'
import { toastMovedWithUndo, clearTablesWithUndo, undoLabel } from '../../utils/tableUndo'
import { useDeviceFlag, HIDE_ARRIVAL_STRIP_KEY } from '../../utils/devicePrefs'
import { pickNeedsConfirm, quickPickDecision } from '../../utils/pendingPick'
import { needsComboTables, pickAction, applyPick, excessTablesHint } from '../../utils/tablePick'
import { isPhoneLayout, scrollContentTo, usePhoneLayout } from '../../utils/phoneLayout'

// 桌況圖圖例的小色塊：吃 statusColors.js 同一份 hex，不再各寫一套 Tailwind class
// （之前圖例跟地圖實際填色對不上——例如「已預訂」圖例是 slate-100，跟桌況圖實際的淡藍不是同一色）。
// dashed：對應地圖上「同色但虛線」的狀態（預配＝桌實體仍空），圖例與地圖的線型也要對得上，
// 否則兩格同樣的藍會被讀成圖例畫錯。
// 地圖卡片頂端的樓層大分頁（取代頂列的小分段控制）。目前樓層深色實心；另一層白底粗框。
// nudge＝本層分頁數字是 0、另一層 >0 → 紅點＋輕微脈動提示切換（motion-safe 才動）；口徑同分頁上的數字。
// suggest＝建議桌在這一層、但店員正看著另一層（C 包，walkthrough #18）：進選桌模式不再自動跳樓層，
// 改在這一層的分頁上標「建議桌在 2F」，讓店員自己切（不脈動、不改分頁尺寸）。
function FloorTabs({ floor, onChange, counts, className = '', bare = false }) {
  // 一顆膠囊切兩半（Barry 2026-10-17）：外框一圈、中間無縫；選中那半實心深色「滑塊」，另一半透明。
  return (
    <div role="tablist" aria-label="樓層" className={`${bare ? 'flex-1 min-w-0 phone:mb-2' : 'mb-2'} flex-shrink-0 grid grid-cols-2 p-1 rounded-xl border-2 border-chicken-brown/20 bg-chicken-brown/[0.04] ${className}`}>
      {counts.map(c => {
        const active = c.key === floor
        return (
          <button key={c.key} type="button" role="tab" aria-selected={active} onClick={() => onChange(c.key)}
            title={`${c.key === '1F' ? '1F 主用餐區' : '2F 用餐區'}：${c.label} ${c.value} 桌（共 ${c.total} 桌）`}
            className={`tap relative min-h-[44px] rounded-lg flex items-center justify-center gap-2 font-bold transition-colors
              ${active ? 'bg-chicken-brown text-white shadow-sm'
                : c.nudge ? 'text-chicken-brown ring-2 ring-inset ring-chicken-red motion-safe:animate-pulse'
                : 'text-chicken-brown/70 hover:bg-chicken-brown/[0.06]'}`}>
            <span className="text-lg">{c.key}</span>
            <span className={`text-sm tabular-nums ${active ? 'text-white/85' : 'text-chicken-brown/60'} ${c.suggest ? 'phone:hidden' : ''}`}>{c.label} {c.value}</span>
            {c.suggest && <span data-testid="floor-suggest-hint" className="min-w-0 truncate px-2 py-0.5 rounded-full bg-chicken-brown text-white text-xs font-bold">建議桌在 {c.key}</span>}
            {c.nudge && <span aria-label={`另一層有${c.label}的桌`} className="absolute top-1 right-1.5 w-3 h-3 rounded-full bg-chicken-red" />}
          </button>
        )
      })}
    </div>
  )
}

// 圖例「選中」格：與桌況圖同一份 SELECTION_STYLE.selected（粗紅框＋右上 ✓ 徽章），不再自己寫一個 ring（B3 留尾）
export function SelectedLegendSwatch() {
  const S = SELECTION_STYLE.selected
  return (
    <span className="inline-flex items-center gap-1" data-testid="legend-selected">
      <svg width="16" height="14" viewBox="0 0 16 14" aria-hidden="true" className="flex-none">
        <rect x="1" y="3" width="10" height="10" rx="2" fill="#ffffff" stroke={S.stroke} strokeWidth="2" />
        <circle cx="11" cy="4" r="3.6" fill={S.badgeFill} stroke="#ffffff" strokeWidth="0.8" />
        <path d="M 9.4 4 L 10.6 5.2 L 12.8 2.9" fill="none" stroke={S.badgeText} strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      選中
    </span>
  )
}

function LegendSwatch({ fill, stroke, label, dashed = false }) {
  return (
    <span className="inline-flex items-center gap-1">
      <i className="h-2.5 w-2.5 rounded-sm" style={{ background: fill, border: `1.5px ${dashed ? 'dashed' : 'solid'} ${stroke}` }} />
      {label}
    </span>
  )
}

// 「✓ 到了」一鍵入座：抽成不依賴元件 state 的純函式方便單測（注入 seatBooking/undoSeatBooking/toast）。
// 不二次確認——這顆鈕本身就是「已經在合理時間窗內」的防呆。
// 8 秒復原走共用的 toastSeatedWithUndo → undoSeatBooking（utils/arriveSeat.js、seatingService）：
// booking 與 table 兩邊一起倒（鎖桌倒回 reserved、預配倒回空桌），且只倒仍由本筆用餐中／已空的桌，
// 被別組佔走就不搶（2026-10 起四個「客人到了」入口統一這一套，不再各自 setStatus＋setTableStatus）。
// onMove（可選）：入座被擋（桌被別組佔用／停用）時，toast 直接帶「改桌」出口。
// 預配訂位（assignmentKind＝'preassign'，桌沒鎖給這筆）另走 arrivePreassigned：團保／重疊預配先確認、
// 大組整組入座。未配桌的訂位不走這裡（報到列改進「選桌入座」模式，見 startArriveSeat）。
export function handleArriveNow(table, booking, deps) {
  if (assignmentKind(booking, table) === 'preassign') return arrivePreassigned(table, booking, deps)   // 入座前判定
  const { seatBooking, undoSeatBooking, toast, onMove, inline } = deps
  const r = seatBooking(booking.id)
  if (!r?.ok) {
    const msg = '入座失敗：' + (r?.error || '未知錯誤')
    if (onMove && !(booking.extraTableIds || []).length) {
      toast.action(msg, { label: '改桌', onClick: () => onMove(booking) }, { type: 'error', duration: 8000 })
    } else {
      toast.error(msg)
    }
    return r
  }
  const nums = seatedTablesOf(r, booking, table.number)
  // inline（報到列）：不發 toast，復原只在原位確認卡上（undoSeat，見 arriveSeat.toastSeatedWithUndo）
  const undoSeat = toastSeatedWithUndo(r, { message: seatedText({ name: booking.name, guests: booking.guests, tables: nums }), name: booking.name, undoSeatBooking, toast, inline })
  return undoSeat ? { ...r, undoSeat, seatedLabel: joinTables(nums) } : r
}

// 預配訂位「到了」前的防呆（團保／重疊預配）：搬到 utils/arriveSeat.js——今日訂位卡也要用，
// 從這裡 import 會循環引用。這裡 re-export 維持既有 import 路徑。
export { preassignArriveConflictLines }

// 預配訂位的「到了」：
//   1) 桌此刻都空、但有團保／重疊預配 → 先 confirm（取消就不動）；桌已被別組佔 → 不問，直接嘗試入座讓守門擋下
//   2) 單桌 seatBooking；大組（有額外桌）seatBookingAllTables——整組都空才一起入座，任一張被佔整組不動
//   3) 被擋：單桌給「改桌」；大組不給（單桌 move 會留孤兒額外桌）→ 講清楚到今日訂位卡處理
//   4) 成功 toast 的復原走 undoSeatBooking：整組回空桌、訂位回待到且保留預配（只倒仍由本筆用餐中／已空的桌）
// 需要確認時回 Promise（其餘同步回傳，與鎖桌路徑一致）。
function arrivePreassigned(table, booking, deps) {
  const { confirm, preassignConflictLines, getTable } = deps
  const nums = [...new Set([booking.assignedTableId, ...(booking.extraTableIds || [])].filter(Boolean).map(String))]
  const label = nums.length > 1 ? nums.join(' + ') : table.number
  // 「桌被別組佔」與報到列／今日卡／抽屜同一支判斷（arriveSeat.preassignTakenByOthers）
  const taken = preassignTakenByOthers(booking, nums.map(n => (n === String(table.number) ? table : getTable?.(n))).filter(Boolean))
  const lines = !taken && preassignConflictLines ? preassignConflictLines(booking) : []
  if (lines.length) {
    if (!confirm) { deps.toast.error(`${lines.join('；')}。請從「今日」清單的卡片確認後入座`); return { ok: false, code: 'needs-confirm' } }
    return Promise.resolve(confirm(`${lines.join('；')}。\n仍要讓 ${booking.name} 入座 ${label}？`,
      { title: '桌位有預留', confirmLabel: '仍要入座', danger: true }))
      .then(ok => (ok ? seatPreassignedNow(table, booking, label, deps) : { ok: false, cancelled: true }))
  }
  return seatPreassignedNow(table, booking, label, deps)
}

function seatPreassignedNow(table, booking, label, { seatBooking, seatBookingAllTables, undoSeatBooking, toast, onMove, onArriveReseat, inline }) {
  const isCombo = (booking.extraTableIds || []).length > 0
  const r = isCombo && seatBookingAllTables ? seatBookingAllTables(booking.id) : seatBooking(booking.id)
  if (!r?.ok) {
    const msg = '入座失敗：' + (r?.error || '未知錯誤')
    if (isCombo) {
      // 大組一句講完、不自相矛盾：哪張桌怎麼了＋去今日訂位卡處理（併桌不支援單桌改桌，不給改桌鈕）
      const detail = String(r?.error || '未知錯誤').replace(/，請先.*$/, '')
      const what = r?.code === 'table-occupied' ? '有桌被佔' : '有桌不能用'
      toast.error(`入座失敗：${label.split(' + ').join('+')} ${what}（${detail}），請到「今日」清單的卡片處理`)
    } else if (onArriveReseat) {
      // 預配桌被佔：出口直接進「換桌入座」（選桌確認＝改配＋入座），不走純改桌（改完還得再按一次到了，尖峰易漏）
      toast.action(msg, { label: '換桌入座', onClick: () => onArriveReseat(booking) }, { type: 'error', duration: 8000 })
    } else if (onMove) {
      toast.action(msg, { label: '改桌', onClick: () => onMove(booking) }, { type: 'error', duration: 8000 })
    } else {
      toast.error(msg)
    }
    return r
  }
  const nums = seatedTablesOf(r, booking, table.number)
  const undoSeat = toastSeatedWithUndo(r, { message: seatedText({ name: booking.name, guests: booking.guests, tables: nums }), name: booking.name, undoSeatBooking, toast, inline })
  return undoSeat ? { ...r, undoSeat, seatedLabel: joinTables(nums) } : r
}

// 候位入座成功後的共同收尾（三條路徑共用：二步確認單桌、併桌、桌況抽屜候選名單）。
// 抽成純函式方便單測（同 handleArriveNow 同一套手法：注入 setSelectedTable/setMode/
// setPendingConfirm/setRailTab/toast，不必掛載整個 OperationsView——那需要
// BookingProvider/AuthProvider/ToastProvider 才能跑，不划算）。
// 店主原話：「候位的客人選定位子後，會直接回到帶位頁面，這樣 UX 比較順」——
// 入座當下客人已經在現場、桌也定了，不開桌況抽屜（那是給還要再操作這張桌的情境），
// 直接切回帶位籤讓店員接著帶下一組；toast 帶「查看」動作，店員想確認剛剛那桌仍隨時點得到。
export function seatedToWalkin(tableNumber, msg, { setSelectedTable, setMode, setPendingConfirm, setRailTab, toast }) {
  setSelectedTable(null)
  setMode(null)
  setPendingConfirm(null)
  setRailTab('walkin')
  toast.action(msg, { label: '查看', onClick: () => setSelectedTable(tableNumber) }, { duration: SEAT_UNDO_MS, placement: SEAT_TOAST_PLACEMENT })
}

// 現場內嵌「新增今日訂位」的存檔（純函式，注入 context 動作與 toast 方便單測；同 handleArriveNow 手法）。
// 寫入語意依面板當下顯示的鎖桌時機（kind，capacity.lockKindFor）——按鈕上寫什麼就做什麼：
//   hold      → addBooking ＋ assignBookingToTable（鎖桌，含同步／Telegram）
//   preassign → addBooking ＋ preassignBookingTable（只記在訂位上，桌況不動）
// 訂位建不起來（例外／無回傳）→ 回 { ok:false }，面板保留全部欄位；
// 訂位已建、只有鎖桌失敗（桌剛被別台帶走）→ 仍算成功（不可留在面板，否則重按會重複建單），
//   toast 帶「指派桌位」出口。
export function saveQuickReserve(payload, { date, kind, table, needsCombo, createdBy, addBooking, assignBookingToTable, preassignBookingTable, toast, onAssignLater, now = new Date() }) {
  // 不存已過的時段（早於目前這個 30 分時段；目前時段本身仍可）——面板開著跨過時段時的最後一道
  if (payload?.timeSlot && payload.timeSlot < nowSlot(now)) {
    toast.error(`${payload.timeSlot} 已經過了，請改選目前或之後的時段`)
    return { ok: false }
  }
  let b
  try {
    b = addBooking({ ...payload, date, status: 'confirmed', createdBy })
  } catch (e) {
    toast.error('新增失敗：' + (e?.message || '未知錯誤'))
    return { ok: false }
  }
  if (!b?.id) { toast.error('新增失敗：未知錯誤'); return { ok: false } }
  let tail = ''
  let assigned = null
  if (table) {
    if (kind === 'preassign') {
      if (preassignBookingTable(b.id, table.number)) { tail = ` · 預配 ${table.number}`; assigned = table.number }
    } else {
      const r = assignBookingToTable(b.id, table.number)
      if (r?.ok) { tail = ` · 桌 ${table.number}`; assigned = table.number }
      else {
        toast.action(`已新增 ${b.name} ${b.timeSlot}，但鎖桌 ${table.number} 失敗：${r?.error || '未知錯誤'}`,
          { label: '指派桌位', onClick: () => onAssignLater?.(b) }, { type: 'error', duration: 8000 })
      }
    }
  }
  toast.success(`已新增 ${b.name} ${b.timeSlot}${tail}`)
  if (needsCombo) toast.info('大組請接近時段再到「今日」指派併桌', { duration: 8000 })
  return { ok: true, booking: b, tableNumber: assigned }
}

// 「現場營運」主畫面
// 模式：normal | assign-booking | seat-waitlist | move-table | group-reseat | group-move | group-add
// ★ 現場帶位（walk-in）v3 不再是「模式」：帶位籤常駐左欄，點桌／選人數順序不拘，
//   兩者到齊由面板滑動入座（walkin / walkin-multi 兩個舊 mode 已移除）。
// 每個模式有對應的 banner、桌位 highlight、確認 toast
// 候位入座由右側欄（OpsRail > WaitlistPanel）頁內觸發；指派桌仍可由「訂位」分頁跨頁觸發（pendingAssign）
export default function OperationsView({ pendingAssign, onAssignDone, pendingMove, onMoveDone, onMoveConsumed, onAddBooking }) {
  const {
    tables, bookings, waitlist, settings, groupReservations, fixtures, zones,
    assignBookingToTable, assignBookingTablesMulti, seatWaitlist, seatWaitlistMulti, undoWaitlistSeat, walkInSeat, walkInSeatMulti, moveTable, replacePendingBookingTables, replaceSeatedBookingTables, reseatGroupBatchTable, undoReseatGroupBatchTable, moveGroupTable, undoMoveGroupTable, addGroupBatchTable, undoAddGroupBatchTable,
    seatBooking, seatBookingAllTables, assignAndSeatBooking, undoSeatBooking,
    groupBatchSeatUndoable, undoSeatedMove, undoWalkInSeat, clearTable, undoClearTable, clearGroupTable, undoClearGroupTable,
    releaseOverriddenAssignment, restoreOverriddenAssignment, undoAssignBooking,
    findSuitableTables, suggestTable, suggestTableCombo, findReserveCandidates, preassignableTables,
    preassignBookingTable, preassignBookingTables, addBooking, updateBooking, clearBookingPreassign, leaveWaitlist,
  } = useBooking()
  const toast = useToast()
  // 現場頁掛著復原欄：入座類提示改成不可互動，「復原」只在地圖工具列右端的復原欄（SeatUndoBar）
  useRegisterSeatUndoSlot()
  const confirm = useConfirm()
  const { can, user } = useAuth()
  // 帶位（散客直接入座）要同時寫 bookings＋tables，依實際寫入集合判定（見 utils/seatingPerms.js）
  const canWalkIn = seatingPerms(can).walkIn

  const [floor, setFloor] = useState('1F')
  const [view, setView] = useState('map') // map=SVG 桌況圖 ｜ schedule=當日排程（每桌 turns）
  const [selectedTable, setSelectedTable] = useState(null)
  const [cleaningListOpen, setCleaningListOpen] = useState(false)   // D5 頂列「待清 N」展開的清單
  const [hideArrivalStrip] = useDeviceFlag(HIDE_ARRIVAL_STRIP_KEY) // 設定頁「這台裝置的顯示」可關掉等報到列
  // 左側操作欄籤（預設帶位）；ESC/關閉抽屜不重設。手機條件預設「今日」（手機是偶爾查看、改一兩筆；只決定開場那一籤，之後切籤行為不變）
  const [railTab, setRailTab] = useState(() => isPhoneLayout() ? 'upcoming' : 'walkin')
  const isPhone = usePhoneLayout()
  const opsRootRef = useRef(null)
  const leftColRef = useRef(null)
  const mapCardRef = useRef(null)
  const [legendOpen, setLegendOpen] = useState(false) // 圖例預設收合（手機＝行內展開；iPad／桌機＝浮層）
  const legendWrapRef = useRef(null)
  // 圖例浮層：Esc 關；點圖例以外的地方關（手機是行內展開，不做點外面關閉）
  useEffect(() => {
    if (!legendOpen) return undefined
    const onKey = (e) => { if (e.key === 'Escape') setLegendOpen(false) }
    const onDown = (e) => { if (!isPhone && legendWrapRef.current && !legendWrapRef.current.contains(e.target)) setLegendOpen(false) }
    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onDown)
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('pointerdown', onDown) }
  }, [legendOpen, isPhone])
  const [mode, setMode] = useState(null)
  const modeSource = useRef(null)
  const waitlistSeatBusy = useRef(false)
  const [waitlistSeatPending, setWaitlistSeatPending] = useState(false)
  const awaitWaitlistSeat = async fn => {
    if (waitlistSeatBusy.current) return { ok:false, error:'原入座仍在確認中，請稍候' }
    waitlistSeatBusy.current = true; setWaitlistSeatPending(true)
    try { return await fn() } finally { waitlistSeatBusy.current = false; setWaitlistSeatPending(false) }
  }
  const [opsNow, setOpsNow] = useState(() => Date.now())
  const [locateTableRequest, setLocateTableRequest] = useState(null)
  const [waitlistNext, setWaitlistNext] = useState(false)
  useEffect(() => { const id = setInterval(() => setOpsNow(Date.now()), 15000); return () => clearInterval(id) }, [])
  const [justAssigned, setJustAssigned] = useState(null) // 剛指派的桌號（綠光）
  const [pendingConfirm, setPendingConfirm] = useState(null) // 指派/候位/換桌：待確認的桌號（二步確認）
  const [showOpsLog, setShowOpsLog] = useState(false) // 系統自動處理紀錄（自動清檯留痕）

  // === 現場內嵌「新增今日訂位」面板 ===
  // 人數／時段／選的桌放這裡（不放面板內）：桌況圖點桌與面板共用同一份，與帶位面板同一套做法。
  // tablePick：'none'＝先不指派（預設；不預選建議桌，店主 2026-11 拍板）｜桌號＝店員在桌況圖點選或按「用建議桌」選的桌。
  const [reserveOpen, setReserveOpen] = useState(false)
  const [reserveGuests, setReserveGuests] = useState(2)
  const [reserveSlot, setReserveSlot] = useState('')
  const [reserveTablePick, setReserveTablePick] = useState('none')
  const [reserveNotice, setReserveNotice] = useState('')
  const [reserveNow, setReserveNow] = useState(() => Date.now()) // 30 秒 tick：跨過「前 30 分」門檻時語意跟著換
  const [reserveSlotNotice, setReserveSlotNotice] = useState('') // 所選時段已過、自動改選目前時段時的說明
  // 面板開著時，toast 上的「查看／改桌／指派桌位」等動作不可卸載面板或進模式（onClick 閉包會抓舊值 → 用 ref）
  const [reservePrefill, setReservePrefill] = useState(null) // 候位轉訂位：{ waitlistId, name, phone, children, noteText }
  const reserveOpenRef = useRef(false)
  reserveOpenRef.current = reserveOpen
  const [flashBookingId, setFlashBookingId] = useState(null)   // 剛新增的那筆（今日訂位籤閃一下）
  // 今日訂位卡「詳情 ›」：原地開訂位詳情（改人數／備註、取消、指派都在裡面），不必換頁
  const [detailBookingId, setDetailBookingId] = useState(null)

  // === 現場帶位 v3（順序不拘）===
  // 系統只需要「桌」和「人數」：選了桌就能確認入座，人數可不選（之後在抽屜補填）。
  // 桌的真相放這裡（不放面板內），桌況圖與帶位面板共用同一份，避免兩邊各記一套。
  // 人數初值＝「未選」（0），與入座後歸零一致（C 包驗收 F7）：預選 2 位會讓第一組 4 位被當 2 位入座。
  const [walkinGuests, setWalkinGuests] = useState(0)
  const [walkinTableNumbers, setWalkinTableNumbers] = useState([])
  // A2：帶位面板預設單選（點別張＝改選）；按「＋再加一桌（併桌）」才多選。沒有單桌坐得下時自動多選（walkinAutoMulti）。
  const [walkinMultiOn, setWalkinMultiOn] = useState(false)
  const [lastSeated, setLastSeated] = useState(null) // M2b 短復原：{ bookingId, tableNumbers, name, guests, at }
  // M6 沿用上一組：{ guests, notes }。放在這裡（不放面板內）是因為切籤會把 FastWalkInPanel
  // 卸載，state 會消失；連續同型客人（一直來 2 位）才是這功能要救的情境。
  // 刻意不記姓名／電話——那是每組不同的資料，沿用會把上一組的客人資料掛到新客人身上。
  const [lastParty, setLastParty] = useState(null)
  // 復原散客入座時要回填的表單（姓氏、稱謂、小孩、電話、店員備註；C 包驗收 F4）。面板讀到後呼叫 onRestored 清掉。
  const [walkinRestore, setWalkinRestore] = useState(null)
  // 復原時要讀「當下」的訂位狀態（toast 的 onClick 閉包會抓到入座當時的舊值）
  const bookingsRef = useRef(bookings)
  const tablesRef = useRef(tables)
  tablesRef.current = tables
  // D5：清待清桌（桌況圖快捷／待清清單單桌／全部清桌共用）。toast 可能幾秒後才按 → 按下當下才讀最新桌況，
  // 只清「此刻仍是待清」的桌（clearTable 是無條件覆寫，拿舊物件清會把剛入座那組抹掉）。
  const clearCleaning = (list) => {
    if (!seatingPerms(can).table) return   // 第二道防線：唯讀角色不寫桌況（UI 已不給清單／快捷鈕）
    const latest = (list || []).map(t => tablesRef.current.find(x => String(x.number) === String(t.number))).filter(Boolean)
    const gone = (list || []).filter(t => !latest.some(x => String(x.number) === String(t.number) && x.status === 'cleaning')).map(t => t.number)
    if (gone.length && !latest.some(x => x.status === 'cleaning')) return toast.info(`${gone.join('、')} 已清好或已有下一組，無需清桌`)
    return clearTablesWithUndo(latest, { clearTable, clearGroupTable, undoClearTable, undoClearGroupTable, canGroup: seatingPerms(can).group, toast })
  }
  bookingsRef.current = bookings

  // 今日團體 hold：今日（未取消/未完成）團體的桌位，若尚未實際入座（非 dining）則於圖上標示 🚌。
  // value = { agencyName, holds: [{ group, batch }] }（未入座梯次，依時段排序）：
  // FloorMap 只讀 truthiness 畫標記；TableDrawer 用 holds 顯示團資訊與「梯次入座」
  const groupHoldTables = useMemo(
    () => buildGroupHolds(todayActiveGroups(groupReservations, todayStr()), tables),
    [groupReservations, tables],
  )

  const tablePresentation = useMemo(() => buildOpsTablePresentation({ tables, bookings, groupHoldTables, settings, date: todayStr(), now: opsNow }), [tables, bookings, groupHoldTables, settings, opsNow])
  const rememberModeSource = () => { modeSource.current = { railTab, floor, selectedTable, view } }
  // 提示列「N 桌待清／超時」→ 直接打開最該先處理的那桌（切到該樓層＋地圖＋抽屜）。
  // 選桌模式或內嵌新增面板開著時不搶畫面（抽屜會被模式面板擋住、或中斷新增）→ 只切樓層並標出那桌。
  const openHintTable = (number) => {
    const t = tables.find(x => String(x.number) === String(number))
    if (!t) return
    if (mode || reserveOpenRef.current) return locateSuggestion(t.number)
    // D5：頂列「待清 N」打開待清清單（每桌清桌完成＋全部清桌），不再只開最早那一桌的抽屜。
    // 權限門：清單的鈕會寫 tables（clearTable）→ 沒有桌況寫入權（kitchen 唯讀）就維持原行為：開那桌的抽屜看就好。
    if (t.status === 'cleaning' && seatingPerms(can).table) { setSelectedTable(null); setCleaningListOpen(true); return }
    setFloor(t.floor); setView('map'); setSelectedTable(t.number)
  }
  const locateSuggestion = (number) => { const t = tables.find(t => String(t.number) === String(number)); if (t) { setFloor(t.floor); setView('map'); setLocateTableRequest(prev => ({ number: String(t.number), seq: (prev?.seq || 0) + 1 })); if (isPhone && !mode) scrollContentTo(mapCardRef.current) } }

  // 今日預配標記：被今日訂位「預先配走」的桌號 → { timeSlot }。
  // 預配只記在 booking 上、不動桌況（桌仍 vacant）——地圖上需給視覺線索（📌 時段 預配），
  // 否則店員要到帶位確認那一步才會被 pendingConflicts 警告撞桌。
  // 只標「還會來」的：pending/confirmed；arrived 桌已 dining、completed/cancelled/noshow 不標。
  // 同桌多筆預配（午、晚兩輪）取最早時段。併桌副桌也要標（見 capacity.buildPreassignTableMap）。
  const preassignTables = useMemo(() => buildPreassignTableMap(bookings, todayStr()), [bookings])

  // 排程視圖資料：每張桌今天的各批用餐（turns）。散客（含預先配桌）+ 團體梯次合併、依時段排序。
  const turnsByTable = useMemo(
    () => buildTableTurns(tables, bookings, groupReservations, todayStr()),
    [tables, bookings, groupReservations],
  )

  // 帶位/指派等模式一律在 SVG 桌況圖操作；排程視圖為總覽用途，模式進行中強制切回地圖。
  // 內嵌新增面板開著時也強制地圖（選桌要點地圖）。
  const showSchedule = !mode && !reserveOpen && view === 'schedule'
  const showSummary = !mode && !reserveOpen && view === 'summary'

  // 進入人工選桌模式：單桌或多桌由店員決定，推薦不自動選取。
  // 單桌與多桌都依鎖桌時機（capacity.lockKindFor，店主拍板「接近時段才鎖」）：
  //   hold      離用餐 ≤ 30 分（含已過）→ 指派並鎖桌（assignBookingToTable → reserved）
  //   preassign 更早 → 只預配（booking.assignedTableId，桌況仍空、現場帶位照樣可用、會被警示）
  // 預配多桌到店走 seatBookingAllTables，主桌與額外桌整組入座；接近時段才整組鎖桌。
  // 面板開著就擋下（回 true）並說明；不卸載面板、不進模式
  const blockedByReserve = () => {
    if (!reserveOpenRef.current) return false
    toast.info('新增訂位中，請先完成或返回')
    return true
  }

  const startAssign = (booking) => {
    if (blockedByReserve()) return
    const guests = Number(booking.guests) || 0
    const date = booking.date || todayStr()
    const lockKind = lockKindFor({ date, timeSlot: booking.timeSlot })
    const reserveOpts = { bookingId: booking.id, date, timeSlot: booking.timeSlot }
    // 可點選集合（suitable）不因他筆預配／團保縮小（那些走警示＋「將解除／會保留」）：
    //   hold＝此刻空桌；preassign＝桌子不必此刻空著，只要此刻的佔用不延續進預配區間
    const suitable = (lockKind === 'preassign' ? preassignableTables(1, reserveOpts) : findSuitableTables(1)).map(t => t.number)
    const suggestion = findReserveCandidates(guests, { ...reserveOpts, preferFloor: floor }).tables[0]
    const combo = suggestion ? { tables: [], squeezed: false } : comboSuggestionFor(guests, suitable, { ...reserveOpts, mode: lockKind })
    startMultiMode({ kind: 'booking', booking, need: guests, lockKind, suitable, suggestion: suggestion?.number, suggestionTables: combo.tables, suggestionSqueezed: combo.squeezed })
  }

  // 卡片上「指派 ○○○」一鍵指派：建議桌與 startAssign 同一個來源（findReserveCandidates，鎖桌時機同 lockKindFor）。
  // 只有「單桌就坐得下、且這張桌沒有時段重疊的他筆預配、也不是今日團保」才給一鍵——
  // 有衝突的要在選桌模式看警示、勾選解鎖（防呆不因一鍵而跳過），這時卡片退回原本的「指派桌位」。
  const quickAssignFor = (booking) => {
    if (!booking || booking.assignedTableId || !(Number(booking.guests) > 0)) return null
    const date = booking.date || todayStr()
    const lockKind = lockKindFor({ date, timeSlot: booking.timeSlot })
    const n = findReserveCandidates(Number(booking.guests), { bookingId: booking.id, date, timeSlot: booking.timeSlot, preferFloor: floor }).tables[0]?.number
    if (!n) return null
    const m = { type: 'assign', booking, lockKind, suitable: [n] }
    if (preassignConflictsFor(n, m).some(c => c.overlaps) || groupHoldTables[n]?.holds?.length) return null
    return { table: n, lockKind }
  }
  // 一鍵指派：不進選桌模式、不開抽屜，留在原清單；誤按有 6 秒復原（只清不搶，同 executeAssign 的復原）
  const quickAssign = (booking) => {
    if (blockedByReserve()) return
    const q = quickAssignFor(booking)
    if (!q) return startAssign(booking) // 建議桌剛被別組拿走 → 退回選桌模式
    const { table: n, lockKind } = q
    const preassign = lockKind === 'preassign'
    if (preassign) {
      if (!preassignBookingTable(booking.id, n)) return toast.error('指派失敗：訂位不存在')
    } else {
      const r = assignBookingToTable(booking.id, n)
      if (!r.ok) return toast.error('指派失敗：' + r.error)
    }
    const t = tables.find(x => String(x.number) === String(n))
    if (t) setFloor(t.floor)
    flashAssigned(n)
    toast.action(`${booking.name}（${booking.guests} 位）${preassign ? `已預配 ${n}（桌子現在仍可帶位）` : `指派至 ${n}`}`, { label: '↩ 復原', onClick: () => {
      const u = undoAssignBooking(booking.id, n)
      if (!u?.ok) return toast.error('復原失敗：' + (u?.error || '未知錯誤'))
      toast.info(`已復原：${booking.name} 回到未配桌`)
    } }, { duration: 6000 })
  }

  // 無單桌可容時的併桌建議（suggestTableCombo：此刻空桌、排除時段重疊的他筆預配與今日團保桌）。
  // 只採用「每張都在可選集合內、且至少兩張」的組合——「用建議桌」選到的桌一定點得到；
  // 選到的桌若仍有預配／團保，照樣走 multiWarnings 勾選解鎖（防呆不因一鍵套用而跳過）。
  // 回傳 { tables, squeezed }：squeezed＝原席數湊不到、要擠一擠（每桌多坐 1 位）才坐得下的組合（橫幅照實標出）。
  const comboSuggestionFor = (need, suitable, opts) => {
    if (!(need > 0)) return { tables: [], squeezed: false }
    // 建議以店員目前看的樓層優先（容量合適的前提下；utils/floorPreference）
    const combo = suggestTableCombo(need, { preferFloor: floor, ...opts })
    const nums = (combo?.enough ? combo.tableNumbers || [] : []).map(String)
    const pool = new Set((suitable || []).map(String))
    const ok = nums.length > 1 && nums.every(n => pool.has(n))
    return { tables: ok ? nums : [], squeezed: ok && !!combo?.squeezed }
  }

  // 單桌與多桌共用人工選桌；推薦只提示，不自動勾桌。
  // suggestionTables：建議的整組桌（單桌建議＝[suggestion]；無單桌可容時為併桌組合）——
  // 只給「用建議桌」一鍵套用，進模式時仍不自動勾（PR #137：要店員自己決定）。
  const startMultiMode = ({ kind, booking = null, wait = null, need, lockKind = 'hold', suitable, suggestion, suggestionTables = [], suggestionSqueezed = false, replacing = false, extra = {} }) => {
    rememberModeSource()
    const sugTables = suggestion ? [String(suggestion)] : (suggestionTables || []).map(String)
    setMode({ ...extra, type: 'assign-multi', kind, booking, wait, need, lockKind,
      selected: [], multi: false, suitable, suggestion: suggestion || sugTables[0], suggestionTables: sugTables,
      suggestionSqueezed: !suggestion && sugTables.length > 1 && !!suggestionSqueezed, replacing, confirmedWarning: null })
    setSelectedTable(null)
    setPendingConfirm(null)
    // 不自動切到建議桌的樓層（C 包，walkthrough #18／verify P2-3）：維持店員目前看的樓層；
    // 建議桌在別層時，樓層分頁標「建議桌在 2F」（suggestFloor），由店員自己切（或按「用建議桌」定位過去）。
  }

  // 「用建議桌」：切到建議桌樓層並選好（含併桌組合），店員再按確認。整組都仍可點（與手點同一個可選集合）才選；
  // 有任一張已變動就一張都不選、請店員自行選桌（resolveSuggestedTables）——不只選一部分。
  // 預配／團保桌不因一鍵套用跳過防呆：選好後 multiWarnings／pendingConflicts 照常出現、要勾選或按「仍要」才放行。
  const applyModeSuggestion = () => {
    if (!mode) return
    if (mode.type === 'assign-multi') {
      const r = resolveSuggestedTables(mode.suggestionTables, mode.suitable)
      if (!r.ok) return toast.error(r.error)
      setMode({ ...mode, selected: r.tables, confirmedWarning: null })
      locateSuggestion(r.tables[0])
      return
    }
    if (['assign', 'seat-waitlist', 'move', 'group-reseat', 'group-move', 'group-add'].includes(mode.type) && mode.suggestion) {
      const r = resolveSuggestedTables([mode.suggestion], mode.suitable)
      if (!r.ok) return toast.error(r.error)
      setPendingConfirm(mode.suggestion)
      locateSuggestion(mode.suggestion)
    }
  }

  const startSeatWaitlist = (wait) => {
    if (blockedByReserve()) return
    const guests = Number(wait.partySize) || 0
    const suitable = findSuitableTables(1).map(t => t.number)
    const suggestion = suggestTable(guests, { date: todayStr(), mode: 'now', preferFloor: floor })
    const combo = suggestion ? { tables: [], squeezed: false } : comboSuggestionFor(guests, suitable, { date: todayStr(), mode: 'now' })
    startMultiMode({ kind: 'waitlist', wait, need: guests, suitable, suggestion: suggestion?.number, suggestionTables: combo.tables, suggestionSqueezed: combo.squeezed })
  }

  // 未配桌的訂位到店：「到了 · 選桌入座」（今日訂位卡／報到列）。
  // 沿用 assign-multi 選桌模式（kind:'arrive'）：可選桌＝此刻空桌（鎖桌型，findSuitableTables），
  // 佔用區間＝現在入座（assignmentWindow 'now'）；重疊預配／團保綁在選到的桌上、勾選才解鎖；
  // 確認時重驗桌位，再走 assignAndSeatBooking 一次完成指派＋入座（單桌、併桌同一條）。
  // 預配桌此刻被別組佔（報到列「到了 · 換桌」、入座失敗 toast 的「換桌入座」）也走這裡：reseatFrom＝原預配桌，
  // 確認時拿掉預配再指派＋入座（arriveSeat.seatArriveSelection），原預配桌是別組的、不動它；復原倒回原預配。
  // 鎖桌（桌 reserved 給本筆）或預配桌仍空 → 照舊請店員按「客人到了」。
  const startArriveSeat = (booking) => {
    if (blockedByReserve()) return
    if (!booking) return
    booking = bookingsRef.current.find(b => b.id === booking.id) || booking
    const reseatFrom = bookingTableNumbers(booking)
    if (reseatFrom.length && !preassignTakenByOthers(booking, tables)) return toast.info(`${booking.name} 已有桌，請按「客人到了」`)
    if (!['confirmed', 'pending'].includes(booking.status)) return toast.error('這筆訂位不是待到狀態')
    startArriveMode(booking, Number(booking.guests) || 0, { reseatFrom })
  }
  const startArriveMode = (booking, guests, extra = {}) => {
    const suitable = findSuitableTables(1).map(t => t.number)
    const suggestion = suggestTable(guests, { bookingId: booking.id, date: todayStr(), mode: 'now', preferFloor: floor })
    const combo = suggestion ? { tables: [], squeezed: false } : comboSuggestionFor(guests, suitable, { bookingId: booking.id, date: todayStr(), mode: 'now' })
    startMultiMode({ kind: 'arrive', booking, need: guests, lockKind: 'now', suitable, suggestion: suggestion?.number, suggestionTables: combo.tables, suggestionSqueezed: combo.squeezed, extra })
  }
  // 選桌入座橫幅改到店人數：只改模式內的人數與建議桌（已選的桌保留），確認入座時才寫回訂位
  const changeArriveNeed = (n) => {
    if (mode?.type !== 'assign-multi' || mode.kind !== 'arrive') return
    const guests = Math.max(1, Math.min(200, Math.floor(Number(n) || 1)))
    const opts = { bookingId: mode.booking.id, date: todayStr(), mode: 'now', preferFloor: floor }
    const suggestion = suggestTable(guests, opts)
    const combo = suggestion ? { tables: [], squeezed: false } : comboSuggestionFor(guests, mode.suitable, opts)
    const sugTables = suggestion ? [String(suggestion.number)] : combo.tables
    setMode(m => ({ ...m, need: guests, suggestion: suggestion?.number || sugTables[0], suggestionTables: sugTables,
      suggestionSqueezed: !suggestion && sugTables.length > 1 && !!combo.squeezed }))
  }

  // 團體已入座「換桌」／臨時「加桌」（S6/S7）：從團體桌抽屜進選桌模式 → 點空桌 → 橫幅「確認換桌／確認加桌」。
  // 可選桌＝改派候選（啟用中空桌、未被其他團 hold）再扣掉「任何團（含本團其他梯）未跑完梯次圈的桌」與「現在有預配的桌」——
  // 與 service（seatingService.groupTargetError）同口徑，service 仍會重驗（UI 防線可能過期）。
  const groupPickSuitable = (group, batch, fromTable) => {
    const nowWindow = assignmentWindow({ mode: 'now' }, settings)
    return reseatCandidateTables({ tables, holds: groupHoldTables, group, batch, fromTable })
      .map(t => t.number)
      .filter(n => !todayActiveGroups(groupReservations, todayStr()).some(g => (g.batches || []).some(b =>
        b.id !== batch.id && !b.releasedAt && (b.tableNumbers || []).map(String).includes(String(n)))))
      .filter(n => !preassignConflicts(bookings, n, { date: todayStr(), window: nowWindow }, settings).some(c => c.overlaps))
  }
  const startGroupTablePick = (type, group, batch, fromNumber) => {
    if (blockedByReserve()) return
    if (!group || !batch) return
    const fromTable = tables.find(t => t.number === fromNumber)
    const suitable = groupPickSuitable(group, batch, fromTable)
    if (!suitable.length) return toast.error(type === 'group-move' ? '目前沒有可換過去的空桌' : '目前沒有可加的空桌')
    rememberModeSource()
    setMode({ type, group, batch, from: fromNumber, suitable, suggestion: suitable[0] })
    setSelectedTable(null)
    setPendingConfirm(null)
    const sug = tables.find(t => t.number === suitable[0])
    if (sug) setFloor(sug.floor)
  }
  const startGroupMove = (group, batch, fromNumber) => startGroupTablePick('group-move', group, batch, fromNumber)
  const startGroupAdd = (group, batch, fromNumber) => startGroupTablePick('group-add', group, batch, fromNumber)

  // 改派桌位模式：團體梯次入座被佔桌卡住 → 逐桌挑替代空桌（queue 依序處理）
  const startGroupReseat = (group, batch, blocked) => {
    if (blockedByReserve()) return
    const queue = (blocked || []).map(b => b.tableNumber)
    if (!queue.length) return
    const current = queue[0]
    const fromTable = tables.find(t => t.number === current)
    const suitable = reseatCandidateTables({
      tables, holds: groupHoldTables, group, batch, fromTable,
    }).map(t => t.number)
    if (!suitable.length) {
      return toast.error(`目前沒有可改派的空桌（${current} 被佔）`)
    }
    rememberModeSource()
    setMode({ type: 'group-reseat', group, batch, queue, current, suitable, suggestion: suitable[0] })
    setSelectedTable(null)
    setPendingConfirm(null)
    const sug = tables.find(t => t.number === suitable[0])
    if (sug) setFloor(sug.floor)
  }

  // 換桌／改桌模式：用餐中、現場鎖桌、預配的訂位都走這裡 → 選一張新空桌（二步確認＋預配/團保警示）。
  // 入口：抽屜（用餐中／已預訂）、今日訂位籤、訂位分頁卡片／詳情（經 pendingMove 跨頁）。
  const startMove = (booking) => {
    if (blockedByReserve()) { onMoveDone?.(); return }
    if (!booking) return
    if (['confirmed', 'pending'].includes(booking.status)) {
      const original = [booking.assignedTableId, ...(booking.extraTableIds || [])].filter(Boolean).map(String)
      const lockKind = original.some(n => tables.some(t => String(t.number) === n && t.status === 'reserved' && String(t.currentBookingId) === String(booking.id)))
        ? 'hold' : lockKindFor({ date: booking.date, timeSlot: booking.timeSlot })
      const opts = { bookingId: booking.id, date: booking.date, timeSlot: booking.timeSlot }
      const suitable = new Set((lockKind === 'preassign' ? preassignableTables(1, opts) : findSuitableTables(1)).map(t => t.number))
      tables.filter(t => original.includes(String(t.number)) && t.status === 'reserved' && String(t.currentBookingId) === String(booking.id) && isTableUsableOnDate(t, booking.date)).forEach(t => suitable.add(t.number))
      startMultiMode({ kind: 'booking', booking, need: Number(booking.guests), lockKind, suitable: [...suitable], replacing: true })
      return
    }
    if (booking.status === 'arrived') {
      const original = [booking.assignedTableId, ...(booking.extraTableIds || [])].filter(Boolean).map(String)
      const suitable = new Set(findSuitableTables(1).map(t => t.number))
      tables.filter(t => original.includes(String(t.number)) && ['dining', 'reserved'].includes(t.status) && String(t.currentBookingId) === String(booking.id) && !t.currentRef && isTableUsableOnDate(t, todayStr())).forEach(t => suitable.add(t.number))
      startMultiMode({ kind: 'booking', booking, need: knownGuests(booking), lockKind: 'now', suitable: [...suitable], replacing: true })
      const focus = tables.find(t => String(t.number) === original[0])
      if (focus) setFloor(focus.floor)
      return
    }
    if (!booking.assignedTableId) {
      onMoveDone?.()
      return toast.error('這筆訂位還沒有桌，請改用「指派桌位」')
    }
    // 自己目前這張不列入（預配訂位的舊桌仍是空桌，過去點了要等到確認才報「同桌無需換桌」）
    const suitable = findSuitableTables(booking.guests).map(t => t.number).filter(n => n !== booking.assignedTableId)
    if (suitable.length === 0) { onMoveDone?.(); return toast.error('沒有可換的空桌') }
    // 佔用區間依改桌後的語意：用餐中＝現在入座、鎖桌（held）＝現在就鎖、預配＝只記在訂位上
    const moveKind = moveKindOf(booking)
    const suggestion = findSuitableTables(booking.guests, {
      bookingId: booking.id, date: booking.date || todayStr(), timeSlot: booking.timeSlot, mode: moveKind,
    }).find(t => t.number !== booking.assignedTableId)
    rememberModeSource()
    setMode({ type: 'move', booking, moveKind, suitable, suggestion: suggestion?.number })
    setSelectedTable(null)
    setPendingConfirm(null)
    const focus = tables.find(t => t.number === (suggestion?.number || booking.assignedTableId))
    if (focus) setFloor(focus.floor)
  }

  // 改桌後的佔用語意（assignmentWindow 的 mode）
  function moveKindOf(booking) {
    if (booking.status === 'arrived') return 'now'
    const t = tables.find(x => x.number === booking.assignedTableId)
    return assignmentKind(booking, t) === 'held' ? 'hold' : 'preassign'
  }

  // 目前模式「新佔用區間」：指派＝現在就鎖桌、候位＝現在入座、改桌＝依原本語意
  const modeWindow = (m) => {
    if (!m) return null
    if (m.type === 'seat-waitlist' || m.type === 'group-reseat' || (m.type === 'assign-multi' && ['waitlist', 'arrive'].includes(m.kind))) return assignmentWindow({ mode: 'now' }, settings)
    const b = m.booking
    const kind = m.type === 'move' ? (m.moveKind || 'hold') : (m.lockKind || 'hold')
    return assignmentWindow({ mode: kind, timeSlot: b?.timeSlot, date: b?.date || todayStr() }, settings)
  }

  // 某桌上他筆的預配，逐筆標記是否與新佔用區間重疊（重疊才解除）。警示與實際解除共用這一份。
  const preassignConflictsFor = (number, m = mode) => {
    // group-reseat：團體整梯現在入座，與散客候位入座同一個「現在」佔用區間；候選桌（reseatCandidateTables）沒排除散客預配，要靠這裡示警
    if (!m || !['assign', 'seat-waitlist', 'move', 'assign-multi', 'group-reseat'].includes(m.type)) return []
    const excludeBookingId = m.booking?.id // seat-waitlist 無 booking（新建 walk-in），任何預配都算他人
    const date = (m.type === 'seat-waitlist' || m.type === 'group-reseat' || m.kind === 'waitlist') ? todayStr() : (m.booking?.date || todayStr())
    return preassignConflicts(bookings, number, { date, excludeBookingId, window: modeWindow(m) }, settings)
  }

  const cancelMode = () => { setMode(null); setPendingConfirm(null) }
  // 完成選桌入座後回到進模式前的籤／視圖（今日訂位、帶位…），方便接著處理下一組；不開抽屜
  const returnToModeSource = () => {
    cancelMode()
    const source = modeSource.current
    if (source) { setRailTab(source.railTab); setView(source.view) }
    setSelectedTable(null)
    modeSource.current = null
  }

  // seatedToWalkin（純函式，見上方）綁上這個畫面的真實 setter——三條候位入座路徑共用
  // toast「查看」開抽屜會把左欄（含新增面板）換掉 → 面板開著時擋下（清空選取 null 不擋）
  const selectTableGuarded = (n) => { if (n != null && blockedByReserve()) return; setSelectedTable(n) }
  const finishWaitlistSeat = (tableNumber, msg, result) => {
    if (result) {
      setSelectedTable(null); setMode(null); setPendingConfirm(null); setRailTab('walkin')
      toastWaitlistSeat(result, { message: msg, toast, undoWaitlistSeat, onView: selectTableGuarded })
    } else seatedToWalkin(tableNumber, msg, { setSelectedTable: selectTableGuarded, setMode, setPendingConfirm, setRailTab, toast })
    setWaitlistNext(true)
  }

  // === 內嵌新增面板：開／關、候選、選桌 ===
  const canReserveAssign = can('booking.update') && can('table.update')
  const openReserve = () => {
    const now = new Date()
    setReserveNow(now.getTime())
    setReserveGuests(2)
    setReserveSlot(nextBookableSlot({ settings, tables, bookings, groupReservations, date: todayStr(), guests: 2, now }))
    setReserveTablePick('none')
    setReserveNotice('')
    setReserveSlotNotice('')
    setSelectedTable(null)
    cancelMode()
    setReserveOpen(true)
  }
  // 候位轉訂位：開同一個原地新增面板並預填；訂位建好才結掉候位（handleReserveSave）
  const convertWaitlist = (w) => {
    openReserve()
    const g = Number(w.partySize) || 2
    setReserveGuests(g)
    setReserveSlot(nextBookableSlot({ settings, tables, bookings, groupReservations, date: todayStr(), guests: g, now: new Date() }))
    setReservePrefill({ waitlistId: w.id, name: w.name || '', phone: w.phone || '', children: Number(w.children) || 0, noteText: convertNote(w) })
  }
  const closeReserve = () => {
    setReservePrefill(null)
    setReserveOpen(false)
    setRailTab('upcoming')
  }
  useEffect(() => {
    if (!reserveOpen) return
    const id = setInterval(() => setReserveNow(Date.now()), 30000)
    return () => clearInterval(id)
  }, [reserveOpen])

  // 面板開著跨過時段：所選時段變成已過（早於目前這個 30 分時段）→ 自動改選目前時段並說明
  useEffect(() => {
    if (!reserveOpen || !reserveSlot) return
    const fix = pastSlotFix(reserveSlot, new Date(reserveNow), {
      settings, tables, bookings, groupReservations, date: todayStr(), guests: reserveGuests,
    })
    if (!fix) return
    setReserveSlot(fix.slot)
    setReserveSlotNotice(fix.notice)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reserveOpen, reserveSlot, reserveNow])

  // 候選＋鎖桌時機（findReserveCandidates：hold＝此刻空桌不撞鎖桌區間；preassign＝屆時會空、不撞預配區間）
  const reserveCalc = useMemo(() => {
    if (!reserveOpen || !reserveSlot || !(reserveGuests > 0)) return { kind: null, tables: [] }
    return findReserveCandidates(reserveGuests, { date: todayStr(), timeSlot: reserveSlot, now: new Date(reserveNow) })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reserveOpen, reserveSlot, reserveGuests, reserveNow, tables, bookings, groupReservations])
  const reserveCandidateNums = useMemo(() => reserveCalc.tables.map(t => t.number), [reserveCalc])
  // 沒有任何今日可用單桌坐得下（含擠一擠，大組）→ 不選桌（面板說明、存檔後再到今日訂位指派併桌）
  const reserveNeedsCombo = reserveOpen && reserveGuests > 0
    && !tables.some(t => isTableUsableOnDate(t, todayStr()) && squeezeSeats([t]) >= reserveGuests)
  const reserveTable = useMemo(() => {
    if (!reserveOpen || !reserveSlot || !canReserveAssign || reserveTablePick === 'none') return null
    return reserveCalc.tables.find(t => t.number === reserveTablePick) || null
  }, [reserveOpen, reserveSlot, canReserveAssign, reserveTablePick, reserveCalc])

  // 人數／時段／桌況變了、店員點選的桌不再是候選 → 改回先不指派並明講（不自動換成別張建議桌）
  useEffect(() => {
    if (!reserveOpen || !reserveSlot || reserveTablePick === 'none') return
    if (reserveCandidateNums.includes(reserveTablePick)) return
    setReserveNotice(`${reserveTablePick} 不適用目前的人數／時段，已改為先不指派`)
    setReserveTablePick('none')
  }, [reserveOpen, reserveSlot, reserveTablePick, reserveCandidateNums])

  // 店員明確選了桌（點桌況圖、或按「用建議桌」）在另一層 → 地圖跟過去；沒選桌時建議桌變動不動地圖
  useEffect(() => {
    if (reserveOpen && reserveTablePick !== 'none' && reserveTable?.floor) setFloor(reserveTable.floor)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reserveOpen, reserveTable?.number])

  // 點到非候選桌：講清楚為什麼不能選（不選取）
  const reserveBlockReason = (number) => {
    const t = tables.find(x => x.number === number)
    if (!t) return `${number} 不存在`
    const today = todayStr()
    if (!isTableUsableOnDate(t, today)) return `${number} 今日停用／維修中`
    if (squeezeSeats([t]) < reserveGuests) return `${number} 只有 ${t.capacity} 席，擠一擠也坐不下 ${reserveGuests} 位`
    const kind = reserveCalc.kind
    const now = new Date(reserveNow)
    if (kind === 'hold' && t.status !== 'vacant') {
      return `${number} 目前${statusZh(t.status)}；離用餐 30 分內要現在鎖桌，只能選空桌`
    }
    if (kind === 'preassign' && t.status !== 'vacant'
      && !preassignableTables(reserveGuests, { date: today, timeSlot: reserveSlot, now }).some(x => x.number === number)) {
      return `${number} 目前${statusZh(t.status)}，到 ${reserveSlot} 可能還沒空出來`
    }
    const window = assignmentWindow({ mode: kind || 'hold', timeSlot: reserveSlot, date: today, now }, settings)
    const c = preassignConflicts(bookings, number, { date: today, window }, settings).find(x => x.overlaps)
    if (c) return `${number} 已預留給 ${c.booking.name}（${c.booking.timeSlot}），用餐時段重疊`
    const hold = groupHoldTables[number]
    if (hold?.holds?.length) return `${number} 為今日團體 ${hold.agencyName || '旅行社'} 預留`
    return `${number} 這個時段不能用`
  }

  const handleReserveTableClick = (number) => {
    if (!canReserveAssign) return toast.info('這個帳號不能指派桌位，存檔後由店長指派')
    if (!reserveSlot) return toast.info('請先選時段，再點桌況圖選桌')
    if (reserveNeedsCombo) return toast.info('大組請接近時段再到「今日」指派併桌')
    if (!reserveCandidateNums.includes(number)) return toast.error(reserveBlockReason(number))
    // 一律「選這張」（不做點第二下取消）：iPad 觸控同一 tick 可能送兩次 click，toggle 會自己抵銷
    setReserveTablePick(number)
    setReserveNotice('')
  }

  const handleReserveSave = (payload) => {
    const r = saveQuickReserve(payload, {
      date: todayStr(),
      kind: reserveCalc.kind,
      table: reserveTable,
      needsCombo: reserveNeedsCombo && canReserveAssign,
      createdBy: user?.email || 'staff',
      addBooking, assignBookingToTable, preassignBookingTable, toast,
      onAssignLater: (b) => startAssign(bookingsRef.current.find(x => x.id === b.id) || b),
      now: new Date(),
    })
    if (!r.ok) return false
    if (reservePrefill?.waitlistId) {
      finishConvertedWaitlist(reservePrefill.waitlistId, r, leaveWaitlist).then(res => {
        if (res && res.ok === false) toast.error('訂位已建立，但原候位沒有自動結掉，請手動棄號：' + (res.error || ''))
      })
    }
    closeReserve()
    setFlashBookingId(r.booking.id)
    if (r.tableNumber) flashAssigned(r.tableNumber)
    return true
  }

  // 剛新增那筆的醒目框約 2 秒後收掉
  useEffect(() => {
    if (!flashBookingId) return
    const id = setTimeout(() => setFlashBookingId(null), 2200)
    return () => clearTimeout(id)
  }, [flashBookingId])

  // 桌位點選 — 依模式分流
  const handleTableClick = (number) => {
    // 內嵌新增面板開著：點桌＝為這筆選桌（不開抽屜、不進 mode）
    if (reserveOpen) return handleReserveTableClick(number)
    if (!mode) {
      // 帶位 v3：帶位籤上點「今日可入座的空桌」＝加入/移出帶位面板（不開抽屜、不進 mode）。
      // 一桌＝單桌帶位、多桌＝併桌，同一條路徑，人數與桌到齊後由面板滑動入座。
      // 無帶位權限（唯讀角色）時帶位籤不存在，點空桌不可偷偷累積「已選桌」，一律走開抽屜
      if (railTab === 'walkin' && canWalkIn && walkinSelectable.includes(number)) {
        // A2 點桌語意（utils/tablePick）：單選＝點別張改選、點已選＝取消；多選（＋再加一桌／大組自動）＝加／減
        const action = pickAction(walkinTableNumbers, number, { multi: walkinMulti })
        // 同樓層守門：多選時加別層的桌 → 擋（併桌不可跨層；移除、單選改選一律允許）
        if (action === 'add' && walkinTableNumbers.length) {
          const selFloor = tables.find(x => x.number === walkinTableNumbers[0])?.floor
          const thisFloor = tables.find(x => x.number === number)?.floor
          if (selFloor && thisFloor && selFloor !== thisFloor) {
            return toast.error('併桌需在同一樓層，請改選同層的桌')
          }
        }
        // 動作依「當下畫面」決定、結果冪等（applyPick）：iPad 觸控同一個 tick 送兩次 click 時
        // 兩次都是同一個動作 → 不會同一張桌塞兩次、也不會加了又自己取消。
        setWalkinTableNumbers(prev => applyPick(prev, number, action))
        setSelectedTable(null) // 抽屜開著時也要退回帶位面板，選了什麼桌才看得見
        // C 包 #11：手機上桌況圖在表單下方約 700px，點了桌確認鈕就在畫面外 → 單選選好一張就自動捲回確認鈕。
        // 併桌（多選）還要再點別張，不捲；移除也不捲。iPad 一面式不受影響（isPhone 為假）。
        if (isPhone && action !== 'remove' && !walkinMulti) walkinFooterScroll.current = true
        return
      }
      // D5：點散客待清桌＝就地快捷「清桌完成」（toast 上的鈕，不是放在桌上——桌子太小、鈕會壓到鄰桌）。
      // 不開抽屜：待清桌的抽屜本來就只有「清桌完成」。團體待清桌照舊開抽屜（有「接下一梯」等選項）。
      const ct = tables.find(x => String(x.number) === String(number))
      if (ct?.status === 'cleaning' && ct.currentRef?.type !== 'group' && seatingPerms(can).table) {
        setSelectedTable(null)
        toast.action(`${number} 待清桌`, { label: `清桌完成 ${number}`, onClick: () => clearCleaning([ct]) }, { type: 'info', duration: 8000 })
        return
      }
      setSelectedTable(prev => prev === number ? null : number)
      return
    }
    // 多桌指派（大組併桌）：點桌加入/移除已選集合，不走二步確認（確認在 banner 按鈕）
    // A2（Barry 2026-11-27 拍板）：單選（預設）＝點別張改選、點已選取消；多選（＋再加一桌／大組自動）＝加／減
    if (mode.type === 'assign-multi') {
      // 剛一點即成完的 400ms 內（同一 tick 的第二個 click）：完全不做事——不重選、不 setMode 把已結束的選桌任務叫回來
      if (pickBusy.current) return
      if (!mode.selected.includes(number) && !mode.suitable.includes(number)) return toast.error('此桌目前不可加入（非空桌或維修中）')
      const action = pickAction(mode.selected, number, { multi: modeMulti })
      // 同樓層守門：多選時加別層的桌 → 擋（併桌不可跨層；移除、單選改選一律允許）
      if (action === 'add' && mode.selected.length) {
        const selFloor = tables.find(x => x.number === mode.selected[0])?.floor
        const thisFloor = tables.find(x => x.number === number)?.floor
        if (selFloor && thisFloor && selFloor !== thisFloor) {
          return toast.error('併桌需在同一樓層，請改選同層的桌')
        }
      }
      // 一點即成（2026-11 尖峰精簡）：單選、人數已定、這一張就坐得下、沒有任何預配／團保警示、
      // 且這一動做完有復原 → 不必再按橫幅「確認」，直接執行（復原與橫幅確認同一條路徑：復原欄 8 秒）。
      // 其餘（有警示、要併桌、點的是已選的桌、人數未定）維持「選桌＋橫幅確認」。
      if (quickPickOk(number, action)) {
        const picked = { ...mode, selected: [number], confirmedWarning: null }
        runPickOnce(() => { setMode(picked); return runConfirmMulti(picked, {
          warnOk: true, maxSeats: squeezeSeats([tables.find(t => t.number === number)].filter(Boolean)),
          sig: picked.booking?.status === 'arrived' ? seatedMoveWarningSignature(picked.booking.id, [number], { bookings, groups: groupReservations, tables, settings }) : null,
        }) })
        return
      }
      setMode({ ...mode, selected: applyPick(mode.selected, number, action), confirmedWarning: null })
      return
    }
    // 指派 / 候位入座 / 換桌 / 團體改派：沒有警示的桌一點就執行（事後 ↩ 復原）；
    // 有警示（他筆預配重疊／今日團保）才二步確認：第一次點 → 「待確認」預覽＋警示；第二次點同一桌（或按確認鈕）才執行。
    // 判斷見 utils/pendingPick。
    if (['assign', 'seat-waitlist', 'move', 'group-reseat', 'group-move', 'group-add'].includes(mode.type)) {
      if (pickBusy.current) return
      if (mode.type === 'move' && number === mode.booking?.assignedTableId) {
        return toast.info(`${number} 是 ${mode.booking.name} 目前的桌，請點要換過去的桌`)
      }
      if (!mode.suitable.includes(number)) {
        return toast.error(mode.type === 'group-reseat' ? '此桌非空桌或已被其他團體保留'
          : ['group-move', 'group-add'].includes(mode.type) ? '此桌非空桌、已被團體圈住，或現在有預配'
          : mode.lockKind === 'preassign' ? '此桌容量不足、停用，或到那個時段仍有客'
          : '此桌不符合容量或非空桌')
      }
      const needsConfirm = pickNeedsConfirm(mode, {
        conflicts: preassignConflictsFor(number),
        groupHold: !!groupHoldTables[number]?.holds?.length,
      })
      if (!needsConfirm || pendingConfirm === number) { runPickOnce(() => executeAssign(number)); return }
      setPendingConfirm(number)
      return
    }
  }

  // 一點即成的連點防呆：iPad 觸控同一個 tick 可能送兩次 click，兩次都讀到舊的 mode 閉包 → 同一動執行兩次。
  // 執行中（含剛執行完 400ms 內）的第二次點桌直接略過；一點即成的兩處呼叫點與兩段式的第二下都走這裡。
  const pickBusy = useRef(false)
  const runPickOnce = (fn) => {
    if (pickBusy.current) return
    pickBusy.current = true
    setTimeout(() => { pickBusy.current = false }, 400)
    return fn()
  }

  // assign-multi 點桌要不要「一點即成」（見 utils/pendingPick.quickPickDecision；這裡只負責把畫面狀態餵進去）
  const quickPickOk = (number, action) => {
    if (mode?.type !== 'assign-multi') return false
    const t = tables.find(x => String(x.number) === String(number))
    const conflicts = preassignConflictsFor(number).filter(c => mode.kind !== 'arrive' || c.overlaps)
    return quickPickDecision(mode, {
      action, multi: modeMulti, table: t, conflicts, groupHold: !!groupHoldTables[number]?.holds?.length,
    })
  }

  // 真正執行指派/候位入座/換桌（由二步確認的第二步或確認鈕觸發）
  const executeAssign = async (number, selectionMode = mode) => {
    const mode = selectionMode
    if (!mode || !number) return
    // 動手前先記下這張桌上的預配與「會不會被解除」（指派後 bookings 會變；警示講什麼就做什麼）
    const overridden = preassignConflictsFor(number, mode)
    const releaseOpts = { releaseOverriddenAssignment, toast }
    if (mode.type === 'assign') {
      const booking = mode.booking
      const preassign = mode.lockKind === 'preassign'
      if (preassign) {
        // 預配：只寫 booking.assignedTableId（Context 包裝含 refresh／同步），桌況不動
        if (!preassignBookingTable(booking.id, number)) return toast.error('指派失敗：訂位不存在')
      } else {
        const r = assignBookingToTable(booking.id, number)
        if (!r.ok) return toast.error('指派失敗：' + r.error)
      }
      const released = releaseOverlappingPreassigns(overridden, releaseOpts)
      const msg = preassign
        ? `${booking.name}（${booking.guests} 位）已預配 ${number}（桌子現在仍可帶位）· 可指派下一組`
        : `${booking.name}（${booking.guests} 位）指派至 ${number} · 可指派下一組`
      // 一點就執行（沒有警示的桌）→ 一律給復原：撤回這次指派（只清不搶，undoAssignBooking），
      // 若解除了別人的預配也一併寫回。
      toastSeatUndo(toast, msg, {
        ariaLabel: `復原指派 ${booking.name}`,
        onUndo: () => {
          const u = undoAssignBooking(booking.id, number)
          if (!u?.ok) return toast.error('復原失敗：' + (u?.error || '未知錯誤'))
          const note = released.length ? restoreNote(restoreReleasedPreassigns(released, { restoreOverriddenAssignment })) : ''
          toast.info(`已復原：${booking.name} 回到未配桌${note}`)
        },
      })
      flashAssigned(number)
      returnToModeSource() // 回到原清單接著排下一組；不開該桌抽屜（會蓋掉清單）
      onAssignDone?.()
      return
    }
    if (mode.type === 'seat-waitlist') {
      const r = await awaitWaitlistSeat(()=>seatWaitlist(mode.wait.id, number, { confirmedConflictTables: (overridden.some(c=>c.overlaps) || groupHoldTables[number]?.holds?.length) ? [number] : [] }))
      if (!r.ok) return toast.error('入座失敗：' + r.error)
      flashAssigned(number)
      finishWaitlistSeat(number, seatedText({ name: mode.wait.name, guests: mode.wait.partySize, tables: [number] }), r)
      return
    }
    if (mode.type === 'move') {
      const r = moveTable(mode.booking.id, number)
      if (!r.ok) return toast.error('換桌失敗：' + r.error)
      const releasedHere = releaseOverlappingPreassigns(overridden, releaseOpts)
      // D1：已入座換桌給「復原換桌」（原桌仍空才搶回，見 seatingService.undoSeatedMove）；未入座的改桌照舊只出成功訊息
      toastMovedWithUndo({ ...r, releasedPreassigns: [...(r.releasedPreassigns || []), ...(releasedHere || [])] }, {
        name: mode.booking.name, guests: mode.booking.guests, toTables: [number], undoSeatedMove, restoreOverriddenAssignment, restoreReleasedPreassigns, restoreNote, toast,
      })
      flashAssigned(number)
      returnToModeSource()
      onMoveDone?.()
      return
    }
    if (mode.type === 'group-move' || mode.type === 'group-add') {
      const { group, batch, from } = mode
      const isMove = mode.type === 'group-move'
      const r = isMove ? moveGroupTable(from, number, { groupId: group.id, batchId: batch.id }) : addGroupBatchTable(group.id, batch.id, number)
      if (!r.ok) { setPendingConfirm(null); return toast.error((isMove ? '換桌失敗：' : '加桌失敗：') + r.error) }
      // 團體換桌／加桌：一點就執行＋復原（與入座同一種文字與位置）。
      //   換桌：換回原桌（undoMoveGroupTable：這桌仍是本梯用餐中、原桌仍是沒人用的空桌；原桌本來就是本梯的桌，不套新目標桌的守門）；
      //   加桌：undoAddGroupBatchTable（加的那桌仍是本梯用餐中才撤）。守門不過 → 不動、toast 講原因。
      const gname = `${group.agencyName || '團體'} ${batch.label || ''}`
      toastSeatUndo(toast, isMove
        ? movedText({ name: gname, guests: batch.guests, tables: [number] })
        : `✓ ${gname} 加桌 ${number}`, {
        ariaLabel: isMove ? undoLabel.move([number]) : `復原加桌 ${number}`,
        onUndo: () => {
          const u = isMove
            ? undoMoveGroupTable(r.undo)
            : undoAddGroupBatchTable(group.id, batch.id, number)
          if (!u?.ok) return toast.error('復原失敗：' + (u?.error || '未知錯誤'))
          toast.info(isMove ? `已復原：${gname} 回到 ${from}` : `已復原：${number} 回到空桌`)
        },
      })
      flashAssigned(number)
      cancelMode()
      modeSource.current = null
      setSelectedTable(number)
      return
    }
    if (mode.type === 'group-reseat') {
      const { group, batch, current } = mode
      // 改派最後那一下整梯入座若沒有復原（例如接走散客待清桌）→ 退回確認框；其他桌仍被佔（入座會被擋）不需要問
      if (!groupBatchSeatUndoable?.(group.id, batch.id, { from: current, to: number })) {
        const ok = await confirm(`確認把 ${current} 改派為 ${number} 並整梯入座？\n（此次入座無法一鍵復原）`, { title: '改派入座', confirmLabel: '確認改派' })
        if (!ok) return
      }
      const r = reseatGroupBatchTable(group.id, batch.id, current, number)
      if (!r.ok) { setPendingConfirm(null); return toast.error('改派失敗：' + r.error) }
      // 目標桌上與「現在入座」時段重疊的散客預配：橫幅已寫「確認後要重排」→ 改派成功就解除（沿用散客路徑），復原時還回去
      const releasedPre = releaseOverlappingPreassigns(overridden, releaseOpts)
      // 改派＋整梯入座一點就執行：復原＝倒回入座＋圈桌換回原桌（undoReseatGroupBatchTable；任一張桌被用了就整個不動）
      const reseatUndo = (message) => toastSeatUndo(toast, message, {
        ariaLabel: `復原改派 ${number}`,
        onUndo: () => {
          const u = undoReseatGroupBatchTable(r.undo)
          if (!u?.ok) return toast.error('復原失敗：' + (u?.error || '未知錯誤'))
          const note = releasedPre.length ? restoreNote(restoreReleasedPreassigns(releasedPre, { restoreOverriddenAssignment })) : ''
          toast.info(`已復原：${current} 換回圈桌，${number} 回到空桌${note}`)
          if (!r.seated) cancelMode()   // 只落了圈桌改派（其他桌仍被佔）的那一步：改派佇列已往下走，倒回後請店員重新按入座進改派
        },
      })
      if (r.seated) {
        // 入座無復原快照（例如接走散客待清桌，確認框已告知「無法一鍵復原」）→ 只報成功、不掛必定失敗的復原鈕
        const notify = r.undo?.seatUndo ? reseatUndo : (msg) => toast.success(msg)
        notify(seatedText({ name: `${group.agencyName || '團體'} ${batch.label || ''}`, guests: batch.guests, tables: r.tableNumbers || [number] }))
        flashAssigned(number)
        cancelMode()
        setSelectedTable(number)
        return
      }
      // 改派已落地但其他桌仍被佔 → 換下一張被佔桌繼續處理
      const nextQueue = (r.blocked || []).map(b => b.tableNumber)
      reseatUndo(`已改派 ${current} → ${number}，尚有 ${nextQueue.length} 桌被佔`)
      const nextCurrent = nextQueue[0]
      const fromTable = tables.find(t => t.number === nextCurrent)
      const suitable = reseatCandidateTables({
        tables, holds: groupHoldTables, group, batch, fromTable,
      }).map(t => t.number)
      if (!suitable.length) {
        cancelMode()
        return toast.error(`目前沒有可改派的空桌（${nextCurrent} 被佔）`)
      }
      setMode({ type: 'group-reseat', group, batch, queue: nextQueue, current: nextCurrent, suitable, suggestion: suitable[0] })
      setPendingConfirm(null)
      return
    }
  }

  const flashAssigned = (number) => {
    setJustAssigned(number)
    setTimeout(() => setJustAssigned(null), 3500)
  }

  // 多桌指派：已選桌的合計席數（給 banner 顯示 + 確認門檻）
  const walkinMultiSeats = useMemo(() => {
    if (mode?.type !== 'assign-multi') return 0
    return (mode.selected || []).reduce((s, n) => s + (tables.find(t => t.number === n)?.capacity || 0), 0)
  }, [mode, tables])
  // 擠一擠後最多可坐幾位（每桌可多坐 1 位，見 capacity.squeezeSeats）；確認門檻看這個
  const walkinMultiMaxSeats = useMemo(() => {
    if (mode?.type !== 'assign-multi') return 0
    return squeezeSeats((mode.selected || []).map(n => tables.find(t => t.number === n)).filter(Boolean))
  }, [mode, tables])

  // A2：大組（沒有任何一張可選單桌坐得下）自動多選；其餘要按「＋再加一桌（併桌）」才多選
  const modeAutoMulti = mode?.type === 'assign-multi'
    && needsComboTables(mode.need, (mode.suitable || []).map(n => tables.find(t => t.number === n)))
  const modeMulti = mode?.type === 'assign-multi' && (!!mode.multi || modeAutoMulti)
  // 「一張就夠卻選了多張」（例：3 位選了 2 張共 12 席）→ 黃字提醒，不硬擋
  const modeExcess = mode?.type === 'assign-multi'
    ? excessTablesHint((mode.selected || []).map(n => tables.find(t => t.number === n)), mode.need)
    : null
  const toggleModeMulti = () => setMode(m => (m?.type === 'assign-multi'
    ? { ...m, multi: !m.multi, selected: m.multi && m.selected.length > 1 ? m.selected.slice(-1) : m.selected, confirmedWarning: null }
    : m))

  // 多桌確認：席數夠 → 一筆 booking 佔多桌。
  // kind='booking' → 指派該訂位（桌況 reserved，客人到了再入座）
  // kind='waitlist' → 候位直接入座（桌況 dining，客人已在現場）
  // （現場帶位併桌是另一條路徑，走 handleWalkinSeat）
  // 選桌入座（kind:'arrive'）只列與「現在入座」重疊的預配（不重疊的會保留，不必多勾一下；與報到列口徑一致）
  const multiWarnings = mode?.type === 'assign-multi' ? mode.selected.flatMap(n => {
    const lines = preassignConflictsFor(n).filter(c => mode.kind !== 'arrive' || c.overlaps).map(c => conflictLine(n, c, mode.kind === 'arrive' ? '入座' : '確認'))
    const hold = groupHoldTables[n]
    if (hold?.holds?.length) lines.push(`${n} 是團體 ${hold.agencyName || '旅行社'} 的保留桌 · 用了團體會少一桌`)
    return lines
  }) : []
  // 警示嚴重度：會解除別組排位、或會佔到團體保留桌 → 紅；只是「時間不衝突、保留」的提醒 → 黃
  const multiWarningSevere = mode?.type === 'assign-multi' && mode.selected.some(n =>
    preassignConflictsFor(n).some(c => c.willRelease) || groupHoldTables[n]?.holds?.length)
  const seatedWarningSignature = mode?.type === 'assign-multi' && mode.booking?.status === 'arrived' ? seatedMoveWarningSignature(mode.booking.id, mode.selected, { bookings, groups: groupReservations, tables, settings }) : null
  const multiWarningKey = multiWarnings.length ? multiWarnings.join('；') + (seatedWarningSignature || '') : ''
  const multiWarningConfirmed = !multiWarningKey || mode?.confirmedWarning === multiWarningKey

  // 橫幅「確認」與「一點即成」共用同一條執行路徑（runConfirmMulti），警示確認／席數／已入座警示簽章由呼叫端帶入：
  // 橫幅用目前畫面的狀態；一點即成用「只選這一張、且已確認沒有任何警示」的快照（warnOk:true）。
  const confirmWalkinMulti = () => runConfirmMulti(mode, { warnOk: multiWarningConfirmed, maxSeats: walkinMultiMaxSeats, sig: seatedWarningSignature })
  const runConfirmMulti = async (mode, { warnOk, maxSeats, sig }) => {
    if (mode?.type !== 'assign-multi') return
    // 選桌期間跨過鎖桌門檻：先更新語意／警示再讓店員確認，不以舊文案直接鎖桌。
    if (mode.kind === 'booking' && mode.booking.status !== 'arrived') {
      const ownsReserved = mode.replacing && tables.some(t => t.status === 'reserved' && String(t.currentBookingId) === String(mode.booking.id))
      const currentKind = ownsReserved ? 'hold' : lockKindFor({ date: mode.booking.date, timeSlot: mode.booking.timeSlot })
      if (currentKind !== mode.lockKind) {
        const opts = { bookingId: mode.booking.id, date: mode.booking.date, timeSlot: mode.booking.timeSlot }
        const suitable = (currentKind === 'preassign' ? preassignableTables(1, opts) : findSuitableTables(1)).map(t => t.number)
        setMode({ ...mode, lockKind: currentKind, suitable, confirmedWarning: null })
        toast.info('已接近用餐時段，指派將鎖桌；請確認更新後的桌況與警示，再按確認')
        return
      }
    }
    if (!warnOk) return toast.error('請先確認所選桌的預配／團體保留警示')
    if (!mode.selected.length || maxSeats < mode.need) return toast.error(`擠一擠也還差 ${mode.need - maxSeats} 位，請再加桌`)
    const opts = { bookingId: mode.booking?.id, date: mode.booking?.date || todayStr(), timeSlot: mode.booking?.timeSlot }
    const current = (mode.kind === 'booking' && mode.lockKind === 'preassign' ? preassignableTables(1, opts) : findSuitableTables(1)).map(t => t.number)
    if (!mode.replacing && mode.selected.some(n => !current.includes(n))) return toast.error('所選桌已不可用，請重新選桌')
    if (new Set(mode.selected.map(n => tables.find(t => t.number === n)?.floor)).size > 1) return toast.error('併桌需在同一樓層')
    if (mode.replacing) {
      const overridden = mode.selected.flatMap(n => preassignConflictsFor(n))
      const r = mode.booking.status === 'arrived'
        ? replaceSeatedBookingTables(mode.booking.id, mode.selected, {
          confirmedWarningSignature: sig,
          originalTableNumbers: [mode.booking.assignedTableId, ...(mode.booking.extraTableIds || [])].filter(Boolean).map(String),
          confirmedConflictTables: warnOk ? mode.selected.filter(n => preassignConflictsFor(n).length || groupHoldTables[n]?.holds?.length) : [],
        })
        : replacePendingBookingTables(mode.booking.id, mode.selected)
      if (!r.ok) return toast.error('改桌失敗：' + r.error)
      if (mode.booking.status !== 'arrived') releaseOverlappingPreassigns(overridden, { releaseOverriddenAssignment, toast })
      // D1：已入座整組換桌帶「復原換桌」（r.undo 只有已入座才有；未到店改桌照舊只出成功訊息）
      toastMovedWithUndo(r, {
        name: mode.booking.name, guests: knownGuests(mode.booking), toTables: mode.selected, undoSeatedMove, restoreOverriddenAssignment, restoreReleasedPreassigns, restoreNote, toast,
      })
      flashAssigned(mode.selected[0])
      returnToModeSource()
      onMoveDone?.()
      return
    }
    // 未配桌訂位「到了 · 選桌入座」：上面已重驗（此刻空桌、同樓層、席數、警示已勾）→ 一次指派＋入座。
    // 單桌、併桌同一條（assignAndSeatBooking 內部走 assignBookingTablesMulti＋seatBooking 的既有守門）。
    // 到店人數改了（橫幅 −／＋）、預配桌被佔換桌（reseatFrom）都在這一步一起寫（arriveSeat.seatArriveSelection）。
    if (mode.kind === 'arrive') {
      const b = bookingsRef.current.find(x => x.id === mode.booking.id) || mode.booking
      const overridden = mode.selected.flatMap(n => preassignConflictsFor(n))
      const res = seatArriveSelection(b, mode.selected, {
        need: mode.need, tables, updateBooking, clearBookingPreassign, preassignBookingTables, assignAndSeatBooking, undoSeatBooking,
      })
      if (!res.ok) return toast.error('入座失敗：' + res.error)
      // 只解除與「現在入座」重疊的他筆預配；快照帶進復原，按「復原」時一併還回去
      const releasedPreassigns = releaseOverlappingPreassigns(overridden, { releaseOverriddenAssignment, toast })
      toastSeatedWithUndo(res.r, {
        message: seatedText({ name: b.name, guests: res.guests, tables: res.tableNumbers }), name: b.name,
        undoSeatBooking: () => res.undo(), toast, releasedPreassigns, restoreOverriddenAssignment,
      })
      flashAssigned(mode.selected[0])
      returnToModeSource()
      return
    }
    if (mode.selected.length === 1) {
      executeAssign(mode.selected[0], { ...mode, type: mode.kind === 'waitlist' ? 'seat-waitlist' : 'assign' })
      return
    }
    const overridden = mode.selected.flatMap(n => preassignConflictsFor(n))
    const tablesText = mode.selected.join(' + ')
    if (mode.kind === 'waitlist') {
      const r = await awaitWaitlistSeat(()=>seatWaitlistMulti(mode.wait.id, mode.selected, { confirmedConflictTables: mode.selected.filter(n=>preassignConflictsFor(n).some(c=>c.overlaps) || groupHoldTables[n]?.holds?.length) }))
      if (!r.ok) return toast.error('入座失敗：' + r.error)
      flashAssigned(mode.selected[0])
      finishWaitlistSeat(mode.selected[0], seatedText({ name: mode.wait.name, guests: mode.need, tables: mode.selected }), r)
      return
    }
    if (mode.lockKind === 'preassign') {
      if (!preassignBookingTables(mode.booking.id, mode.selected)) return toast.error('指派失敗：訂位不存在')
    } else {
      const r = assignBookingTablesMulti(mode.booking.id, mode.selected)
      if (!r.ok) return toast.error('指派失敗：' + r.error)
    }
    releaseOverlappingPreassigns(overridden, { releaseOverriddenAssignment, toast })
    toast.success(`${mode.booking.name}（${mode.need} 位）併桌${mode.lockKind === 'preassign' ? '預配' : '指派'}至 ${tablesText} · 可指派下一組`)
    flashAssigned(mode.selected[0])
    returnToModeSource()
    onAssignDone?.()
  }

  // === 帶位 v3：可選桌池 / 已選桌 / 兩道防呆 / 入座 + 短復原 ===

  // 可加入帶位的桌＝今日可用（非維修）且空桌（沿用指派流程同一個判定來源）
  const walkinSelectable = useMemo(
    () => findSuitableTables(1).map(t => t.number),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tables],
  )

  // 已選桌物件（面板顯示用）。桌被別台裝置帶走/進維修 → 自動從已選清單消失，不會帶著失效桌去入座。
  const walkinTables = useMemo(
    () => walkinTableNumbers
      .filter(n => walkinSelectable.includes(n))
      .map(n => tables.find(t => t.number === n))
      .filter(Boolean),
    [walkinTableNumbers, walkinSelectable, tables],
  )

  // A2：帶位人數沒有任何一張此刻可帶的單桌坐得下 → 自動多選（大組・可選多桌）
  const walkinAutoMulti = useMemo(
    () => needsComboTables(walkinGuests, walkinSelectable.map(n => tables.find(t => t.number === n))),
    [walkinGuests, walkinSelectable, tables],
  )
  const walkinMulti = walkinMultiOn || walkinAutoMulti
  const toggleWalkinMulti = () => {
    if (walkinMultiOn && walkinTableNumbers.length > 1) setWalkinTableNumbers(prev => prev.slice(-1))
    setWalkinMultiOn(v => !v)
  }
  const walkinExcess = useMemo(() => excessTablesHint(walkinTables, walkinGuests), [walkinTables, walkinGuests])

  // 已選桌被別人佔走/進維修 → 直接從 walkinTableNumbers 剪掉，並告知店員是哪一張。
  // 不能只靠 walkinTables 過濾顯示：留在 walkinTableNumbers 的「幽靈桌」會①在桌況圖上
  // 仍畫成已選 ②被同層守門當成基準桌，害之後選別層的桌跳莫名錯誤 ③只剩一張時面板
  // 連「移除」鈕都不會渲染，店員在 UI 上完全清不掉。
  useEffect(() => {
    if (!walkinTableNumbers.length) return
    const gone = walkinTableNumbers.filter(n => !walkinSelectable.includes(n))
    if (!gone.length) return
    setWalkinTableNumbers(prev => prev.filter(n => walkinSelectable.includes(n)))
    toast.info(`${gone.join('、')} 已被佔用或停用，已從帶位清單移除`)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walkinSelectable, walkinTableNumbers])

  // 防呆（v3 綁在「已選的桌」而非二次確認上）：任一張桌有問題就示警，面板要勾「仍要帶」才滑得動。
  // 1) 被別筆 booking 預先配走（預配不動桌況，桌仍 vacant，會默默被現場帶位覆蓋）
  // 2) 今日團體圈桌未入座（findSuitableTables 只看桌況，不知道團體圈桌）
  // ★ 舊版 walkin-multi 沒有這兩道防呆（白名單不含 multi），v3 併桌一併補上。
  // 併桌時**每一張**有問題的桌都要列出來：只報第一張的話，店員勾了「仍要帶」就會把
  // 後面那張沒被告知的團體桌/預配桌一起放行——擋是擋住了，但他不知道自己在覆蓋什麼。
  // 帶位＝現在入座：新佔用區間 [現在, 現在+佔位)。某桌上他筆的預配逐筆講清楚「將解除／會保留」。
  const walkinConflictsFor = (number) => preassignConflicts(
    bookings, number, { date: todayStr(), window: assignmentWindow({ mode: 'now' }, settings) }, settings)

  const walkinWarning = useMemo(() => {
    if (!walkinTables.length) return null
    const lines = []
    for (const t of walkinTables) {
      // 觸發條件與過去相同（桌上有任何他筆預配就警示＋要勾選解鎖，M1 不變），只是文字依時段據實
      const conflicts = walkinConflictsFor(t.number)
      if (conflicts.length) {
        conflicts.forEach(c => lines.push(conflictLine(t.number, c, '帶位')))
        continue // 同一張桌只報最嚴重的那一項（預配優先於團保），避免同桌洗版
      }
      const hold = groupHoldTables[t.number]
      if (hold?.holds?.length) {
        const batch = hold.holds[0]?.batch
        const when = batch ? `（${batch.label || ''} ${batch.timeSlot || ''}）`.replace(/\s+/g, ' ') : ''
        lines.push(`${t.number} 為今日團體 ${hold.agencyName || '旅行社'} 預留${when}。帶位後散客將佔用團體桌。`)
      }
    }
    return lines.length ? { text: lines.join('\n'), lines } : null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walkinTables, bookings, groupHoldTables, settings])

  // M2b 短復原：把剛剛那筆 walk-in 當作沒發生過，桌釋回空桌（seatingService.undoWalkInSeat）。
  // A5：這筆 booking 是入座動作自己建的，復原直接刪掉（不在報表留一筆「散客取消」）。
  //   刪除要 booking.delete（後端只給店長）：沒有刪除權的角色刪了會被雲端拒絕、跳同步警示，
  //   所以退回取消＋autoFlag:'walkin-undo'（標記這是帶位復原，供統計排除）。
  const undoLastSeat = (snap) => {
    if (!snap?.bookingId) return
    const current = bookingsRef.current.find(b => b.id === snap.bookingId)
    if (!current || current.status !== 'arrived') {
      return toast.error('已無法復原（這筆訂位的狀態已被更動）')
    }
    const r = undoWalkInSeat(snap.bookingId, { remove: can('booking.delete') })
    if (!r?.ok) return toast.error('復原失敗：' + (r?.error || '未知錯誤'))
    // 帶位時解除掉的預配一併還回去（只在那筆仍未配桌時寫回，見 restoreOverriddenAssignment）
    const note = restoreNote(restoreReleasedPreassigns(snap.releasedPreassigns, { restoreOverriddenAssignment }))
    setLastSeated(null)
    setWalkinTableNumbers(snap.tableNumbers || []) // 桌回到已選狀態，方便馬上改帶別組
    if (snap.guests > 0) setWalkinGuests(snap.guests) // 人數也回來（C 包 #14 入座後人數歸零；復原＝回到按下入座前）
    if (snap.form) setWalkinRestore({ ...snap.form, nonce: Date.now() }) // 姓氏、稱謂也回來（C 包驗收 F4）
    if ((snap.tableNumbers || []).length > 1) setWalkinMultiOn(true) // 併桌復原回來仍是多選，點桌才不會變成改選
    toast.info(`已復原：${snap.tableNumbers.join(' + ')} 回到空桌${note}`)
  }

  // 帶位面板「用建議桌」：切樓層＋把建議桌（單桌或併桌組合）放進已選，店員再按確認入座。
  // 整組都仍是此刻可帶位的桌（walkinSelectable，與手點同一個集合）才放；任一張已變動就一張都不放（不只選一部分）。
  // 預配／團保桌照樣由 walkinWarning 要求勾選解鎖。
  const applyWalkinSuggestion = (numbers) => {
    const r = resolveSuggestedTables(numbers, walkinSelectable)
    if (!r.ok) return toast.error(r.error)
    setWalkinTableNumbers(r.tables)
    setSelectedTable(null)
    locateSuggestion(r.tables[0])
  }

  // 帶位入座：一桌走 walkInSeat、多桌走 walkInSeatMulti（同一個手勢靠陣列長度分派）。
  // 回傳 false = 失敗（面板保留欄位，方便改人數或改走候位）。
  const handleWalkinSeat = (payload) => {
    // 權限門：散客直接入座會同時寫 bookings＋tables（seatingPerms.walkIn）。UI 已不給唯讀角色帶位籤，這裡是第二道防線。
    if (!canWalkIn) { toast.error('你的角色沒有帶位權限'); return false }
    const nums = payload?.tableNumbers || []
    if (!nums.length) { toast.error('請先點桌況圖選一張桌'); return false }
    const guestData = {
      name: payload.name, phone: payload.phone, guests: payload.guests, children: payload.children, notes: payload.notes,
      guestsUnknown: payload.guestsUnknown === true,
    }
    // 帶位前記下被覆蓋的預配（面板警示逐桌列出的那幾筆；店員已勾「仍要帶」才滑得動）
    const overridden = nums.flatMap(n => walkinConflictsFor(n))
    const r = nums.length === 1 ? walkInSeat(nums[0], guestData) : walkInSeatMulti(nums, guestData)
    if (!r.ok) { toast.error('入座失敗：' + r.error); return false }
    // 只解除用餐時段重疊的；快照帶進復原，按「復原」時一併還回去
    const releasedPreassigns = releaseOverlappingPreassigns(overridden, { releaseOverriddenAssignment, toast })
    const name = r.booking?.name || '散客'
    const guests = payload.guestsUnknown ? 0 : (r.booking?.guests || payload.guests) // 0＝人數未填：提示不寫人數、復原回到未選
    const snap = { bookingId: r.booking?.id, tableNumbers: nums, name, guests, at: Date.now(), releasedPreassigns, form: payload.form || null }
    setLastSeated(snap)
    // M6：供下一組一鍵沿用。只存店員手打的 staffNotes——payload.notes 還含著
    // 由電話帶出的「過敏：xxx」，沿用會把上一位客人的過敏資訊掛到新客人身上。
    if (guests > 0) setLastParty({ guests, children: Number(payload.children) || 0, notes: payload.staffNotes || '' })
    flashAssigned(nums[0])
    setWalkinTableNumbers([])
    setWalkinMultiOn(false)
    // 不 setSelectedTable：留在帶位面板才能直接帶下一組（舊版會被 TableDrawer 蓋掉）
    // M2b：成功 toast 直接帶「復原」，8 秒內可反悔（拿掉二次確認換來的安全網）
    toastSeatUndo(toast, seatedText({ name, guests, tables: nums }),
      { ariaLabel: undoLabel.walkInSeat(nums), onUndo: () => undoLastSeat(snap) })   // 看得到「復原」、讀屏念「復原帶位 105」（與「復原取消」分得清）
    return true
  }

  // 復原提示 8 秒後失效（toast 也同步消失）
  useEffect(() => {
    if (!lastSeated) return
    const id = setTimeout(() => setLastSeated(null), SEAT_UNDO_MS)
    return () => clearTimeout(id)
  }, [lastSeated])

  // 當前選中桌的物件 + 對應 booking
  const selectedTableObj = useMemo(
    () => selectedTable ? tables.find(t => t.number === selectedTable) : null,
    [selectedTable, tables]
  )
  const selectedBooking = useMemo(() => {
    if (!selectedTableObj?.currentBookingId) return null
    return bookings.find(b => b.id === selectedTableObj.currentBookingId) || null
  }, [selectedTableObj, bookings])

  // 防呆：待確認桌是否已被「別筆 booking」於排位規劃預先配走（assignedTableId 指向此桌）。
  // 預配不動桌況（桌仍 vacant），會默默被現場指派覆蓋；指派前先示警讓店員知情。
  // 只示警「不同 booking 的預配」：現場指派的就是被預配的那位客人（id 相同）時不觸發。
  // 每筆標記「會不會被解除」（與新佔用區間重疊才解除），banner 據實寫「將解除／會保留」。
  const pendingConflicts = useMemo(() => {
    if (!pendingConfirm || !mode) return null
    const list = preassignConflictsFor(pendingConfirm)
    return list.length ? list : null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingConfirm, mode, bookings, settings])

  // 防呆：待確認桌是否被「今日團體」hold（圈桌未入座）。
  // findSuitableTables 只看桌況（vacant），不知道團體圈桌 → 指派/換桌/候位入座前先示警，避免散客坐掉團體桌。
  const pendingGroupHold = useMemo(() => {
    if (!pendingConfirm || !mode) return null
    if (!['assign', 'seat-waitlist', 'move'].includes(mode.type)) return null
    const hold = groupHoldTables[pendingConfirm]
    return hold?.holds?.length ? hold : null
  }, [pendingConfirm, mode, groupHoldTables])

  // 桌位詳情用：選中的「空桌」是否已被別筆 booking 預先配走（被動提示，未進指派模式也看得到）。
  const selectedTablePreassign = useMemo(() => {
    if (!selectedTableObj || selectedTableObj.status !== 'vacant') return null
    return findPreassignedBooking(bookings, selectedTable, {
      date: todayStr(),
      excludeBookingId: selectedTableObj.currentBookingId,
    })
  }, [selectedTableObj, selectedTable, bookings])

  // ESC 取消模式
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') { if (mode) cancelModeAndNotify(); else setSelectedTable(null) } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mode])

  // 從外部觸發指派模式
  useEffect(() => {
    if (pendingAssign && (!mode || mode.booking?.id !== pendingAssign.id)) {
      setDetailBookingId(null)
      startAssign(pendingAssign)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingAssign?.id])

  // 從外部觸發改桌模式（訂位卡／詳情／新增後 toast 的「改桌」）。
  // 以當下 bookings 為準重新取這筆（跨頁帶來的是按鈕當時的快照，桌號可能已變）。
  useEffect(() => {
    if (!pendingMove?.booking) return
    const fresh = bookings.find(b => b.id === pendingMove.booking.id) || pendingMove.booking
    startMove(fresh)
    // 一觸發就消耗掉：ESC 取消模式時不會回報，若留著，下次切回現場頁（元件重掛）會又自動進改桌模式
    onMoveConsumed?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingMove?.seq])

  const cancelModeAndNotify = () => {
    // 只有「訂位指派」是跨頁來的（BookingsView 的指派桌 → pendingAssign），取消時要回報消耗掉；
    // 候位併桌是現場頁內互動，沒有待消耗的跨頁請求。
    const isBookingAssign = mode?.type === 'assign'
      || (mode?.type === 'assign-multi' && !['waitlist', 'arrive'].includes(mode.kind) && !mode.replacing)
    if (isBookingAssign) onAssignDone?.()
    if (mode?.type === 'move' || mode?.replacing) onMoveDone?.()
    cancelMode()
    const source = modeSource.current
    if (source) { setRailTab(source.railTab); setFloor(source.floor); setSelectedTable(source.selectedTable); setView(source.view) }
    modeSource.current = null
  }

  // 樓層分頁上的數字（B，2026-10-17）：選桌模式（指派/改桌）＝「可選 N」這一組可選的桌；其餘一律「可坐 N」。
  // 「可坐 N」與頂端常駐「可入座」同一支 seatableNowTables（Barry 2026-10-30 可入座統一）：1F＋2F＝常駐列。
  //   帶位籤以前顯示「依目前人數可選的桌」（walkinSelectable），會跟常駐列差一兩桌；現在只改「顯示的數字」，
  //   帶位面板的選桌池（walkinSelectable）不動。
  // 紅點（nudge）＝跟分頁上「顯示的數字」同一個口徑（#194 收尾，2026-10-31）：本層顯示 0、另一層顯示 >0
  //   → 另一層亮紅點提示切換。以前紅點看選桌池、數字看 seatableNowTables，會出現「紅點亮著、旁邊寫可坐 0」
  //   （另一層只剩時段衝突的空桌：選得到、但不是現在就能坐）。紅點只在選桌情境（指派/改桌、帶位籤）出現。
  // 選桌模式的建議桌（單桌或併桌組合）在別層 → 那一層的分頁標「建議桌在 2F」（不自動切樓層）
  const suggestFloor = mode ? suggestionFloorHint(mode.suggestionTables?.length ? mode.suggestionTables : [mode.suggestion], tables, floor) : null
  const floorCounts = (() => {
    const selecting = mode?.suitable ? 'mode' : (!mode && !reserveOpen && railTab === 'walkin' && canWalkIn) ? 'walkin' : null
    const pool = selecting === 'mode' ? new Set((mode.suitable || []).map(String)) : null
    const shown = f => selecting === 'mode'
      ? tables.filter(t => t.floor === f && pool.has(String(t.number))).length
      : seatableNowTables(tables, tablePresentation, { floor: f }).length
    const label = selecting === 'mode' ? '可選' : '可坐'
    return ['1F', '2F'].map(f => ({
      key: f, value: shown(f), label, total: tables.filter(t => t.floor === f).length,
      nudge: !!selecting && f !== floor && shown(floor) === 0 && shown(f) > 0,
      suggest: suggestFloor === f,
    }))
  })()

  // 摘要分頁「全店」管理數字（原頂端統計列移過來的）＋一天節奏＋系統自動處理紀錄入口；只在摘要分頁時算
  const storeSummary = showSummary ? (() => {
    const today = todayStr()
    const now = opsNow
    const pulse = classifyTodayPulse(bookings, today, now)
    return {
      ...computeStoreStats({ tables, bookings, waitlist, tablePresentation, pulse, today }),
      phase: phaseLine({ settings, now, pulse, groups: todayActiveGroups(groupReservations, today) }),
      autoCount: opsLogToday(today).length,
    }
  })() : null

  // === 手機條件（方向 A：整頁捲）的捲動銜接；iPad 不走這裡 ===
  // 點桌＝抽屜換掉左欄，而左欄在桌況圖上方、可能已捲走（試驗時 y=-440）→ 把抽屜捲到可視範圍；
  // 關掉抽屜／結束選桌 → 回到開之前的位置（地圖上點的就回地圖、清單上點的就回清單）。
  // 舊位置在 render 當下記：layout effect 時左欄已換內容，scrollTop 可能已被瀏覽器夾掉。
  const phoneTask = !!mode || !!selectedTableObj
  const walkinFooterScroll = useRef(false)
  useLayoutEffect(() => {
    if (!walkinFooterScroll.current) return
    walkinFooterScroll.current = false
    const footer = leftColRef.current?.querySelector('[data-rail-footer]')
    if (footer) scrollContentTo(footer, { block: 'end', smooth: true, clear: 16 })
  }, [walkinTableNumbers])
  const phoneTaskWas = useRef(false)
  const phoneScrollBefore = useRef(null)
  if (isPhone && phoneTask && !phoneTaskWas.current && phoneScrollBefore.current == null) {
    phoneScrollBefore.current = opsRootRef.current?.closest('[data-testid="admin-content"]')?.scrollTop ?? null
  }
  useLayoutEffect(() => {
    const was = phoneTaskWas.current
    phoneTaskWas.current = phoneTask
    if (!isPhone) return
    if (selectedTableObj && !mode) scrollContentTo(leftColRef.current)
    else if (!phoneTask && was && phoneScrollBefore.current != null) {
      const c = opsRootRef.current?.closest('[data-testid="admin-content"]')
      if (c) c.scrollTop = phoneScrollBefore.current
    }
    if (!phoneTask) phoneScrollBefore.current = null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPhone, phoneTask, !!mode, selectedTable])
  // C 包 #11：跳轉鈕改成 in-flow（不再 fixed 浮在內容上——浮鈕蓋住第一張卡的「客人到了」與「1 位」「2 位」，
  // elementFromPoint 取到的是浮鈕）。往下＝頂列裡的「↓ 桌況圖」；往上＝桌況圖正上方的「↑ 回帶位／回今日…」。
  const jumpDownLabel = showSummary ? '看摘要' : showSchedule ? '看排程' : '桌況圖'
  const jumpBackLabel = selectedTableObj ? '回桌位' : reserveOpen ? '回新增' : ({ walkin: '回帶位', upcoming: '回今日', waitlist: '回候位' }[railTab] || '回清單')
  const jumpToMap = () => scrollContentTo(mapCardRef.current, { smooth: true })
  const jumpBack = () => {
    // 帶位／新增已選好桌 → 直接回到確認鈕；其餘回清單頂
    const footer = !selectedTableObj && (reserveOpen ? reserveTable : (railTab === 'walkin' && walkinTableNumbers.length > 0))
      ? leftColRef.current?.querySelector('[data-rail-footer]') : null
    if (footer) scrollContentTo(footer, { block: 'end', smooth: true, clear: 64 })
    else scrollContentTo(leftColRef.current, { smooth: true })
  }

  const modeBannerProps = {
    mode, tables,
    onLocateSuggestion: locateSuggestion,
    onApplySuggestion: applyModeSuggestion,
    pendingConfirm, pendingConflicts, pendingGroupHold,
    multiSeats: walkinMultiSeats,
    multiMaxSeats: walkinMultiMaxSeats,
    multiWarnings, multiWarningSevere, multiWarningConfirmed,
    onConfirmWarning: (checked) => setMode(m => ({ ...m, confirmedWarning: checked ? multiWarningKey : null })),
    onChangeNeed: changeArriveNeed,
    onClearSelection: () => setMode(m => ({ ...m, selected: [], confirmedWarning: null })),
    onCancel: cancelModeAndNotify,
    onConfirm: () => executeAssign(pendingConfirm),
    onConfirmMulti: confirmWalkinMulti,
    onClearPending: () => setPendingConfirm(null),
    multi: modeMulti, autoMulti: modeAutoMulti, onToggleMulti: toggleModeMulti, excess: modeExcess,
  }

  return (
    // 手機條件（phone:）：平常整頁捲（內容區是捲動容器，這層走自然高度）；選桌模式時改回一面式——
    // 橫幅釘在上方、下面的桌況圖自己捲，這樣看得到地圖就按得到確認（不靠 sticky：iPad/iOS Safari 在 overflow 容器內的 sticky 熱區會錯位）
    // 手機橫向（short）選桌模式：高度不夠上下疊，橫幅放左欄、桌況圖放右邊
    <div ref={opsRootRef} className={`flex flex-col h-full min-h-0 ${mode ? 'short:flex-row short:gap-2' : 'phone:h-auto phone:block phone:pb-16'}`}>
      {/* 上部チップ群：高さ固定（捲動しない）。地図＋右側欄に最大高さを譲る。
          ⚠️ 用 flex gap 而不是 space-y-*：`space-y` 的 `> * + *` 會替 display:none 的
          兄弟照樣算一份 margin，白吃 8px 高度，
          左欄就會從「剛好不捲」變成捲。flex gap 不會替 display:none 的子項留空隙。 */}
      <div className={`flex-shrink-0 flex flex-col gap-2 ${mode ? 'short:w-[280px] short:overflow-y-auto' : ''}`}>
      {/* 頂列＝一條（Barry 2026-10-30）：左＝常駐「可入座 N 桌 · 可坐 M 位｜用餐中 N 桌 · M 人」＋有事才接在後面的
          「需要處理」（過時未到／超時／將到／待清／候位，0 不顯示、點了帶到那件事）；右＝地圖／摘要／排程。
          取代原本「全店」六格統計列（lg 以下）／三格 pill（lg 以上）＋另一列的提示列：同一件事不再顯示兩次，
          iPad 頂部也少一列。用餐中以外的管理數字在「摘要」分頁。
          lg 以下可換行（窄螢幕不能把項目擠出可視範圍）；lg 以上單列。
          Liquid Glass：.lg-toolbar＝玻璃膠囊（只加水平內距、不加高度；不帶 transform/filter，見 styles/glass.css）；
          提示鈕本身是實心淡底（不在玻璃上疊玻璃、字色維持 AA）。 */}
      <div className={`lg-toolbar flex items-center gap-2 flex-wrap lg:flex-nowrap ${mode ? 'phone:hidden' : ''}`}>
        {/* flex-1：佔掉 地圖／摘要／排程 左邊的全部空間（分段控制自然靠右）；擠不下才在條內換行，不會被裁掉。
            手機（< md，#194 收尾）：提示區 basis-full 佔滿一整行、分段鈕換到下一行自己一行並撐滿；
            否則 flex-1 的 basis 0 會讓提示區只剩分段鈕左邊那一小塊，提示鈕被擠成一顆一列（375 寬實測頂列 238px）。
            md 以上 md:basis-0 ＝ 原本的 flex-1，iPad 直向／橫向版面不變。 */}
        <div className="flex-1 basis-full md:basis-0 min-w-0">
          <OpsHintBar
            tablePresentation={tablePresentation}
            onOpenUpcoming={() => { setSelectedTable(null); setView('map'); setRailTab('upcoming') }}
            onOpenWaitlist={() => { setSelectedTable(null); setRailTab('waitlist') }}
            onOpenTable={openHintTable}
          />
        </div>

        {/* 樓層切換已移到右欄地圖卡片頂端（FloorTabs，2026-10-17）：選桌時眼睛和手都在地圖上 */}

        {/* 視圖切換：桌況（SVG 即時圖）｜排程（每桌當日 turns）。帶位模式中隱藏，避免在排程視圖操作。 */}
        {/* 常駐同步燈已移到側欄底部（iPad 橫向）／頂欄（iPad 直向、手機直向）：放在這列會讓尖峰四顆提示＋燈
            擠成兩行、地圖縮 11%（2026-11-27 驗收 P1）。手機橫向（short）沒有側欄也沒有頂欄，才留在這裡。 */}
        <div className="hidden short:block flex-none"><SyncStatusPill /></div>
        {/* 選桌模式中不給切（invisible＋inert），但照樣佔位：頂列高度不變 → 地圖尺寸在模式內外一樣（A1） */}
        {!reserveOpen && (
          // 手機直向（< md）：跟「↓ 桌況圖」同一行（flex-1 撐滿剩餘寬），不另起一行吃高度
          <div className={`flex-none max-md:flex-1 max-md:min-w-0 ${mode ? 'invisible' : ''}`} inert={mode ? '' : undefined} aria-hidden={mode ? 'true' : undefined}>
            <SegmentedControl
              className="flex-none max-md:w-full max-md:mb-1 max-md:[&>button]:flex-1"
              options={[{ key: 'map', label: '地圖' }, { key: 'summary', label: '摘要' }, { key: 'schedule', label: '排程' }]}
              value={view} onChange={setView} ariaLabel="現場視圖" />
          </div>
        )}
        {/* 手機：往下跳到桌況圖（in-flow，C 包 #11）。iPad display:none、不佔位（統計列不受影響） */}
        {!mode && (
          <button type="button" data-testid="ops-phone-jump" onClick={jumpToMap}
            className="hidden phone:inline-flex flex-none items-center justify-center gap-1 min-h-[44px] px-4 rounded-full bg-chicken-brown text-white text-sm font-bold">
            <ArrowDown size={16} strokeWidth={2.4} aria-hidden="true" />{jumpDownLabel}
          </button>
        )}

        {/* 「編輯佈局」與登入者已移出頂列（2026-10-17 精簡）：佈局改從 設定 → 現場與桌位 → 桌位佈局 進入；
            登入者在左側欄底部。 */}
      </div>

      {waitlistSeatPending && <p role="status" className="px-4 py-2 bg-amber-50 text-amber-800 font-bold">正在確認候位入座，雲端確認後才會占桌；請稍候。</p>}

      {/* Mode banner：只在手機條件釘在桌況圖上方（高度 <180 的不變量）。
          iPad／桌面（A1，2026-11-27）改放左欄作業面板（ModeBanner layout="rail"）——頂端不插任何橫幅，
          地圖尺寸在模式內外一樣，選桌那一刻桌子不再縮成一半。 */}
      {isPhone && <ModeBanner layout="top" {...modeBannerProps} />}
      {/* 手機選桌：備註緊貼橫幅下方（橫幅本身有 <180 的高度上限，塞不進去）；下方任務卡在地圖之後、要捲才看得到 */}
      {isPhone && mode && <div data-testid="phone-mode-note"><BookingNote booking={mode.booking || mode.wait} compact className="mt-1" /></div>}
      </div>

      {/* 主區：左＝操作/帶位欄（常駐、內部捲動）｜右＝桌況（地圖/摘要/排程，填滿）。
          一面式機制不變：外層 flex-1 min-h-0；左欄自身 overflow-y-auto；右欄 flex-1 min-h-0、SVG 自動縮放 */}
      <div className={`flex-1 min-h-0 mt-2 grid grid-cols-1 md:grid-cols-[400px_1fr] lg:grid-cols-[420px_1fr] gap-3 phone:!grid-cols-1 ${mode ? 'phone:overflow-y-auto phone:overscroll-y-contain phone:auto-rows-max phone:content-start short:mt-0 short:min-w-0' : 'phone:flex-none'}`}>
        {/* 左欄：選中桌→TableDrawer；否則→OpsRail（帶位/今日/候位；團體梯次併在「今日」時間清單）
            TableDrawer 是長內容 → 外層捲動；OpsRail 自己管內部捲動與釘底動作列 → 外層只給 flex 容器 */}
        <div ref={leftColRef} data-testid="ops-left-col" className={`h-full min-h-0 phone:h-auto ${selectedTableObj ? 'overflow-y-auto phone:overflow-visible space-y-3' : 'flex flex-col'} ${mode ? 'phone:order-last' : ''}`}>
          {mode && !isPhone ? (
            // A1：左欄作業面板（誰、幾位、已選、警示、人數、確認／取消）；確認鈕釘在左欄底部
            <ModeBanner layout="rail" {...modeBannerProps} />
          ) : mode ? (
            <div role="region" aria-label="目前選桌任務" className="bg-white rounded-xl border border-chicken-brown/15 p-4 space-y-3">
              <h2 className="font-bold text-lg">{mode.replacing || mode.type === 'move' ? '換桌' : mode.kind === 'waitlist' || mode.type === 'seat-waitlist' ? '候位入座' : mode.kind === 'arrive' ? '選桌入座' : mode.type === 'group-reseat' ? '團體改派' : mode.type === 'group-move' ? '團體換桌' : mode.type === 'group-add' ? '團體加桌' : '指派桌位'}</h2>
              <p className="font-bold">{mode.booking?.name || mode.wait?.name || mode.group?.agencyName} · {isGuestsUnknown(mode.booking) && !mode.need ? '人數未填' : `${mode.need || mode.booking?.guests || mode.wait?.partySize || mode.batch?.guests} 位`}</p>
              <BookingNote booking={mode.booking || mode.wait} full />
              {mode.booking?.assignedTableId && <p>原桌：{[mode.booking.assignedTableId, ...(mode.booking.extraTableIds || [])].join(' + ')}（確認成功前保留）</p>}
              <p>目標桌：{(mode.selected?.length ? mode.selected.join(' + ') : pendingConfirm) || '尚未選桌'}</p>
              {mode.booking?.status === 'arrived' && <p className="text-sm text-chicken-brown/60">{moveSourceNote(mode.booking, tables)}</p>}
              {/* 取消只留橫幅上那一顆（C 包 #17：過去這裡還有一顆「取消並返回」，同一件事兩顆鈕） */}
            </div>
          ) : selectedTableObj ? (
            <TableDrawer
              table={selectedTableObj}
              booking={selectedBooking}
              preassign={selectedTablePreassign}
              groupHold={groupHoldTables[selectedTable] || null}
              onClose={() => setSelectedTable(null)}
              onStartMove={() => startMove(selectedBooking)}
              onArriveReseat={seatingPerms(can).seat ? startArriveSeat : null}
              onReseatBatch={startGroupReseat}
              onGroupMove={startGroupMove}
              onGroupAdd={startGroupAdd}
              onWaitlistSeated={finishWaitlistSeat}
              mode={{ assigning: mode?.type === 'assign' }}
            />
          ) : null}
          <div hidden={!!mode || !!selectedTableObj} aria-hidden={!!mode || !!selectedTableObj} inert={mode || selectedTableObj ? '' : undefined} style={mode || selectedTableObj ? { display: 'none' } : undefined} className="flex-1 min-h-0 phone:flex-none flex flex-col">
            {/* 帶位表單的建議桌以目前樓層優先（PreferFloorContext → useBooking().suggestTable 帶 preferFloor；C 包 #18） */}
            <PreferFloorContext.Provider value={floor}>
            <OpsRail
              suspended={!!mode || !!selectedTableObj}
              activeTab={railTab}
              onTabChange={setRailTab}
              canWalkIn={canWalkIn}
              walkinGuests={walkinGuests}
              onWalkinGuestsChange={setWalkinGuests}
              walkinTables={walkinTables}
              onRemoveWalkinTable={(n) => setWalkinTableNumbers(prev => prev.filter(x => x !== n))}
              onClearWalkinTables={() => { setWalkinTableNumbers([]); setWalkinMultiOn(false) }}
              walkinMulti={walkinMulti}
              walkinAutoMulti={walkinAutoMulti}
              onToggleWalkinMulti={toggleWalkinMulti}
              walkinExcess={walkinExcess}
              walkinWarning={walkinWarning}
              onWalkinSeat={handleWalkinSeat}
              lastParty={lastParty}
              walkinRestore={walkinRestore}
              onWalkinRestored={() => setWalkinRestore(null)}
              onLocateSuggestion={locateSuggestion}
              onApplySuggestion={applyWalkinSuggestion}
              showNextWaitlist={waitlistNext && waitlist.some(w => ['waiting', 'called'].includes(w.status))}
              onNextWaitlist={() => { setSelectedTable(null); setRailTab('waitlist'); setWaitlistNext(false) }}
              onClickBooking={(b) => {
                // 有桌 → 開那張桌的抽屜；沒桌 → 開訂位詳情（過去點了沒反應）
                if (b.assignedTableId) setSelectedTable(b.assignedTableId)
                else setDetailBookingId(b.id)
              }}
              onOpenDetail={(b) => setDetailBookingId(b.id)}
              onAssignTable={startAssign}
              quickAssignFor={can('booking.update') && can('table.update') ? quickAssignFor : null}
              onQuickAssign={quickAssign}
              onArriveSeat={startArriveSeat}
              onMoveTable={can('booking.update') && can('table.update') ? startMove : null}
              onSeatWaitlist={startSeatWaitlist}
              onReseatBatch={startGroupReseat}
              onAddBooking={can('booking.create') ? openReserve : null}
              onConvertWaitlist={can('booking.create') ? convertWaitlist : null}
              flashBookingId={flashBookingId}
              reserve={reserveOpen ? {
                guests: reserveGuests,
                onGuestsChange: (g) => { setReserveGuests(g); setReserveNotice('') },
                timeSlot: reserveSlot,
                onTimeSlotChange: (t) => { setReserveSlot(t); setReserveNotice(''); setReserveSlotNotice('') },
                slotNotice: reserveSlotNotice,
                lockKind: reserveCalc.kind,
                table: reserveTable,
                onTablePickChange: (v) => { setReserveTablePick(v); setReserveNotice('') },
                suggestedNumber: reserveCalc.tables[0]?.number || null,
                notice: reserveNotice,
                needsCombo: reserveNeedsCombo,
                canAssign: canReserveAssign,
                onSave: handleReserveSave,
                onBack: closeReserve,
                // 其他日期／完整表單：沿用 AdminPage 既有的「訂位 → 新增」入口（名冊開單等也走它）
                onOpenFullForm: onAddBooking || null,
                prefill: reservePrefill,
              } : null}
              onFocusTable={(n) => {
                const t = tables.find(x => x.number === n)
                if (t) setFloor(t.floor)
                setSelectedTable(n)
              }}
            />
            </PreferFloorContext.Provider>
          </div>
        </div>

        {/* 手機：桌況圖正上方的「↑ 回帶位／回今日…」（in-flow，C 包 #11）。iPad display:none → 不佔格線的格子 */}
        {!mode && (
          <button type="button" data-testid="ops-phone-jump-back" onClick={jumpBack}
            className="hidden phone:inline-flex justify-self-start items-center gap-1 min-h-[44px] px-4 rounded-full border-2 border-chicken-brown/20 bg-white text-chicken-brown text-sm font-bold">
            <ArrowUp size={16} strokeWidth={2.4} aria-hidden="true" />{jumpBackLabel}
          </button>
        )}
        {/* 右欄：桌況（地圖 SVG／摘要／排程）。高度填滿剩餘空間，SVG 自動縮放 */}
        {/* 手機橫向（short）地圖視圖：樓層鈕放左、地圖放右，整張卡片塞得進一個畫面（上下疊會比視窗高） */}
        <div ref={mapCardRef} data-testid="ops-map-card" className={`bg-white rounded-xl border border-chicken-brown/10 p-2 sm:p-3 h-full min-h-[260px] phone:h-auto phone:min-h-0 overflow-hidden flex flex-col ${!showSchedule && !showSummary ? 'short:grid short:grid-cols-[140px_minmax(0,1fr)] short:gap-x-2 short:items-start' : ''}`}>
          {/* 樓層列：左＝樓層分段鈕，右端＝「圖例」鈕（iPad／桌機；手機另有工具列那顆）。圖例預設收合、打開時是浮層
              （absolute 蓋在地圖上，不推擠版面）。手機（phone）用 contents 讓兩個子元素照舊直接當卡片 grid 子項。 */}
          <div ref={legendWrapRef} className="relative flex-shrink-0 flex items-stretch gap-2 mb-2 phone:contents">
            <FloorTabs bare floor={floor} onChange={setFloor} counts={floorCounts} className="short:grid-cols-1 short:gap-1" />
            {!showSchedule && !showSummary && (
              <button type="button" data-testid="legend-toggle" aria-expanded={legendOpen} aria-controls="ops-map-legend"
                onClick={() => setLegendOpen(v => !v)}
                className={`phone:hidden tap flex-none inline-flex items-center justify-center min-h-[44px] min-w-[44px] px-3 rounded-xl border-2 text-sm font-bold transition-colors
                  ${legendOpen ? 'bg-chicken-brown text-white border-chicken-brown' : 'bg-white text-chicken-brown border-chicken-brown/20'}`}>圖例</button>
            )}
            {!showSchedule && !showSummary && (
              <div id="ops-map-legend" data-testid="ops-map-legend" role="group" aria-label="圖例"
                className={`${legendOpen ? 'flex' : 'hidden'} flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] font-bold text-chicken-brown/70
                  absolute left-0 right-0 top-full z-30 mt-1 rounded-xl border border-chicken-brown/15 bg-white px-3 py-2 shadow-lg
                  phone:static phone:z-auto phone:mt-0 phone:mb-2 phone:rounded-none phone:border-0 phone:bg-transparent phone:p-0 phone:px-1 phone:shadow-none short:col-start-1`}>
                <LegendSwatch fill={STATUS_COLOR.vacant.fill} stroke={STATUS_COLOR.vacant.stroke} label="可入座" />
                <LegendSwatch fill={STATUS_COLOR.reserved.fill} stroke={STATUS_COLOR.reserved.stroke} label="已預訂" />
                <LegendSwatch fill={PREASSIGN_COLOR.fill} stroke={PREASSIGN_COLOR.stroke} dashed label="預配（仍可坐）" />
                <LegendSwatch fill={DINING_STAGE_FILL.normal} stroke={STATUS_COLOR.dining.stroke} label="用餐中" />
                <LegendSwatch fill={DINING_STAGE_FILL.normal} stroke={OVERTIME_STROKE} label="超時" />
                <LegendSwatch fill={STATUS_COLOR.cleaning.fill} stroke={STATUS_COLOR.cleaning.stroke} label="待清" />
                <LegendSwatch fill={GROUP_HOLD_COLOR.fill} stroke={GROUP_HOLD_COLOR.stroke} label="團保" />
                <SelectedLegendSwatch />
              </div>
            )}
          </div>
          {showSchedule ? (
            // 排程視圖＝縱向堆疊卡片，會長 → 內部捲動避免裁切
            <>
            <SeatUndoBar className="mb-2 flex-shrink-0 w-full sm:w-80 sm:self-end" />
            <div className="flex-1 min-h-0 overflow-y-auto phone:flex-none phone:overflow-visible">
              <TableScheduleView
                tables={tables.filter(t => t.floor === floor)}
                turnsByTable={turnsByTable}
                tablePresentation={tablePresentation}
                selectedTableNumber={selectedTable}
                onSelectTable={(n) => setSelectedTable(prev => prev === n ? null : n)}
              />
            </div>
            </>
          ) : showSummary ? (
            // 摘要視圖＝可坐存量 + 依狀態分組（不估時間）
            <>
            <SeatUndoBar className="mb-2 flex-shrink-0 w-full sm:w-80 sm:self-end" />
            <div className="flex-1 min-h-0 phone:flex-none">
              <TableSummaryView
                store={storeSummary}
                onOpenLog={() => setShowOpsLog(true)}
                tablePresentation={tablePresentation}
                tables={tables.filter(t => t.floor === floor)}
                groupHoldTables={groupHoldTables}
                settings={settings}
                onSelectTable={(n) => setSelectedTable(prev => prev === n ? null : n)}
              />
            </div>
            </>
          ) : (
            <>
              <div className="flex-1 min-h-0 phone:flex-none short:col-start-2 short:row-start-1 short:row-span-3">
              <FloorMap
                phoneFit
                onFloorChange={setFloor}
                toolbarExtra={(
                  <button type="button" aria-expanded={legendOpen} onClick={() => setLegendOpen(v => !v)}
                    className="hidden phone:inline-flex items-center justify-center min-h-[44px] min-w-[44px] px-2 rounded-lg border text-xs font-bold">圖例</button>
                )}
                // 入座復原欄：工具列右端固定保留（取代工程師文案「Tab 選桌…」）。basis-0＋min-w：iPad 橫向接在按鈕右邊；
                // iPad 直向／手機放不下就整個換到工具列第二行、撐滿寬度——不論有沒有內容都佔同一個位置與高度，零位移。
                // 手機選桌模式中收起（桌況圖要留給選桌；模式中不會產生新的復原，確認後模式結束它就回來）。
                // toolbar：和「放大視圖／轉向」至少隔 16px（同一行＝分隔線＋內距；換到第二行＝下移 8px），不改工具列高度（C 包 P2-1）
                toolbarEnd={<SeatUndoBar toolbar className={`flex-1 basis-0 min-w-[160px] ml-auto ${mode ? 'phone:hidden' : ''}`} />}
                locateTableNumber={locateTableRequest?.number}
                locateRequestId={locateTableRequest?.seq || 0}
                tablePresentation={tablePresentation}
                floor={floor}
                tables={tables}
                bookings={bookings}
                settings={settings}
                selectedTableNumber={selectedTable}
                selectedTableNumbers={reserveOpen ? (reserveTable ? [reserveTable.number] : []) : mode?.type === 'assign-multi' ? mode.selected : walkinTableNumbers}
                onSelectTable={handleTableClick}
                // 內嵌新增面板：選好時段後，候選高亮、其餘淡化（大組／無權限時不進選桌呈現）
                assignMode={['assign', 'seat-waitlist', 'move', 'group-reseat', 'group-move', 'group-add', 'assign-multi'].includes(mode?.type)
                  || (reserveOpen && !!reserveSlot && canReserveAssign && !reserveNeedsCombo)}
                highlightTables={
                  reserveOpen ? reserveCandidateNums
                    : mode?.type === 'assign-multi' ? mode.suitable   // 所有可選桌高亮，已選桌另加外框
                    : ['assign', 'seat-waitlist', 'move', 'group-reseat', 'group-move', 'group-add'].includes(mode?.type) ? mode.suitable
                    : []
                }
                suggestionTable={mode?.suggestion || null}
                pendingConfirmTable={pendingConfirm}
                justAssignedTable={justAssigned}
                groupHoldTables={groupHoldTables}
                preassignTables={preassignTables}
                fixtures={fixtures}
                zones={zones}
              />
              </div>
              {/* 報到列：地圖下方 in-flow（不是疊在地圖上），無符合條件的訂位時完全不佔高度。
                  無 booking.update＋table.update 權限時不顯示（到了＝寫 bookings＋tables）。
                  模式進行中（指派/換桌/候位/團體改派）照樣佔位、看得到名單，但整列 disabled＋inert 不可按（A1，2026-11-27）：
                  過去整條消失會讓地圖在模式內外變大變小，且選桌中途看不到下一組；桌況圖點擊語意仍由模式接管，不會誤觸。 */}
              {!reserveOpen && !hideArrivalStrip && seatingPerms(can).seat && (
                <ArrivalStrip
                  disabled={!!mode}
                  tables={tables}
                  bookings={bookings}
                  currentFloor={floor}
                  onSelectTable={(n) => {
                    const t = tables.find(x => x.number === n)
                    if (t) setFloor(t.floor)
                    setSelectedTable(n)
                  }}
                  onArriveUnassigned={startArriveSeat}
                  onArriveReseat={startArriveSeat}
                  onArrive={(table, booking) => handleArriveNow(table, booking, {
                    seatBooking, seatBookingAllTables, undoSeatBooking, toast, onMove: startMove, onArriveReseat: startArriveSeat,
                    // 只用原位確認卡（ArrivalStrip），不另發 toast：同一件事畫面上只留一顆「復原」
                    inline: true,
                    // 預配那條的防呆（團保／他筆預配重疊先確認）；鎖桌那條不用這些
                    confirm,
                    getTable: (n) => tables.find(t => String(t.number) === String(n)),
                    preassignConflictLines: (b) => preassignArriveConflictLines(b, {
                      bookings: bookingsRef.current, groupHoldTables, settings, now: new Date(),
                    }),
                  })}
                />
              )}
            </>
          )}
        </div>
      </div>

      {/* 底部操作說明列已移除（Barry 2026-10-17：讓地圖更大）；新增今日訂位時的選桌提示仍保留 */}
      {reserveOpen && (
        <div className="flex-shrink-0 hidden sm:block text-center text-[11px] text-chicken-brown/45 mt-2">
          新增今日訂位中：點桌況圖為這筆選桌（綠框＝可用）· ESC 返回今日
        </div>
      )}


      {/* 系統自動處理紀錄（自動清檯留痕） */}
      <OpsLogModal open={showOpsLog} onClose={() => setShowOpsLog(false)} />
      {/* D5 待清桌清單：頂列「待清 N」打開；清完最後一桌自動收起 */}
      <CleaningListSheet
        open={cleaningListOpen && seatingPerms(can).table && tables.some(t => t.status === 'cleaning')}
        onClose={() => setCleaningListOpen(false)}
        tables={tables.filter(t => t.status === 'cleaning')}
        bookings={bookings}
        groupReservations={groupReservations}
        canGroup={seatingPerms(can).group}
        canClear={seatingPerms(can).table}
        onClear={(list) => { clearCleaning(list); if (list.length > 1) setCleaningListOpen(false) }}
        onOpenTable={(n) => { setCleaningListOpen(false); const t = tables.find(x => String(x.number) === String(n)); if (t) { setFloor(t.floor); setView('map'); setSelectedTable(t.number) } }}
      />
      {/* 詳情「在地圖標示」：關掉詳情、切到那筆主桌的樓層並在桌況圖上定位（與「定位建議桌」同一支 locateSuggestion） */}
      {detailBookingId && (
        <BookingDetailSheet
          bookingId={detailBookingId}
          onClose={() => setDetailBookingId(null)}
          onAssign={(b) => { setDetailBookingId(null); startAssign(b) }}
          onMove={can('booking.update') && can('table.update') ? (b) => { setDetailBookingId(null); startMove(b) } : undefined}
          onFocusTable={(b) => { setDetailBookingId(null); const n = bookingTableNumbers(b)[0]; if (n) locateSuggestion(n) }}
        />
      )}
    </div>
  )
}
