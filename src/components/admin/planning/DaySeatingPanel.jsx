import { guestsLabel } from '../../../utils/partySplit'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  User, Bus, ChevronLeft, ChevronRight, CalendarDays, Check, X, ArrowLeftRight, Ban, ExternalLink, Armchair,
  Pencil, Plus, Lock, History,
} from 'lucide-react'
import FloorMap from '../floormap/FloorMap'
import { OVERLAP_STYLE } from '../floormap/statusColors'
import SegmentedControl from '../../ui/SegmentedControl'
import { useBooking } from '../../../contexts/BookingContext'
import { useAuth } from '../../../contexts/AuthContext'
import BookingNote, { noteTextOf } from '../../booking/BookingNote'
import { useToast } from '../../ui/Toast'
import { scrollContentTo } from '../../../utils/phoneLayout'
import { seatingPerms } from '../../../utils/seatingPerms'
import { dayLabel, seatingForSlot, todayStr } from '../../../utils/timeSlots'
import { resolveSlotOccupancy, isSeatingClosed, isDayClosedForClosures, lockKindFor, assignmentWindow } from '../../../utils/capacity'
import { formatPhone } from '../../../utils/phoneFormat'
import {
  buildDaySeatingList, buildTableDayTurns, overlappingTurns, sectionSummaryText, defaultSeatingId,
  assignableTables, pickTableError, evaluatePick, heldTableNumbers, undoUnassignBlocker, EDITABLE_STATUSES,
} from '../../../utils/daySeatingPlan'
import { useBookingActions } from '../../booking/useBookingActions'
import EditBookingModal from '../../booking/EditBookingModal'
import BookingDetailSheet from '../../booking/BookingDetailSheet'

// 當日排位：點日期就看到「當天全部訂位」＋同畫面排桌（Barry 2026-10-30：「按入日期後直接展開當天所有的訂位，並且可以排位子」）。
//   左：當天訂位（散客＋團體），依場次分組、組內依時段；每筆標未配桌／已配桌（桌號）／已到。
//   右：桌況圖（散客暖色、團客冷色）。清單選「全天」＝每桌逐行列出當天所有客人；選場次＝該場次桌況，
//       前一場還在用餐的桌畫淺色並寫「12:00 陳小姐」（店主 2026-12-27：12:00 的桌在第二批被畫成空桌）。
// 配桌完全由店員決定（店主 Barry 2026-11-03：「連自動帶客人也拿掉」；預先配桌功能保留，只拿掉系統先做的動作）：
//   進來／換日／換場次都不選任何客人、沒有排位橫幅、不給建議桌；店員先點清單上的客人，再點地圖上框起來的空桌，按確認。
//   場次預設（defaultSeatingId）只是導覽——帶到有未配桌的場次，不選人。點未配桌客人時地圖不切樓層；
//   已配桌／團體那筆會跳到自己桌所在樓層（那是顯示它自己的桌）。排完一筆回到未選取，不跳下一筆。
//   本元件沒有「帶某一筆進來」的 prop：訂位卡「預先配桌」等明確入口走規劃頁的「排位地圖」（SlotMapPanel assignRequest），
//   統計卡「未指派」只是進來看未指派清單，兩者都不經這裡選人。
// 寫入依日期分流（專案規則：今天走現場指派語意、未來走預配），一律呼叫既有的 BookingContext 函式，不另寫一套：
//   未來日 → 預配（preassignBookingTable(s)／clearBookingPreassign，只改 booking、不動桌況）
//   今天   → 與現場頁指派模式同一支：鎖桌時機 capacity.lockKindFor（離用餐 ≤ 30 分＝鎖桌）
//            新配桌：鎖桌型 assignBookingTablesMulti（此刻空桌才行、桌況鎖 reserved）；預配型 preassignBookingTable(s)
//            改桌：replacePendingBookingTables（現場改桌同一支，自己判斷鎖桌時機、只釋放本筆持有的桌）
//            取消配桌：releaseOverriddenAssignment（只釋放本筆持有的 reserved 桌）；復原走 restoreOverriddenAssignment
//            可選桌帶入現場口徑（鎖桌型 findSuitableTables＝此刻空桌；預配型 preassignableTables）
// 可選桌與防呆全在 utils/daySeatingPlan（沿用 resolveSlotOccupancy／assignmentWindow／squeezeSeats／isTableUsableOnDate）。
// 團體只顯示＋開團單詳情，這版不在這裡改圈桌。
// 選中散客時，訂位卡（BookingCard）原本的動作搬進來、全部攤開（編輯、顧客紀錄、現場改桌、直接釋出、No-show、取消訂位），
// 一律走 useBookingActions（顯示條件、確認框、復原、權限門與訂位卡同一份），這裡不另寫一套。
// 不能排位的情況（只能看）：唯讀角色（kitchen，無 booking.update）、公休、過去日期、今天已在現場鎖桌（改桌走現場頁）。
// props：
//   headerStart（選用）：放在控制列最前面的節點（規劃頁放「當日總覽／當日排位／排位地圖」分頁，一下就切得回當日總覽）
//   onBackToCalendar（選用）：「月曆」返回鈕（訂位頁用）
//   onMoveTable（選用）：今天已鎖桌訂位的「改桌」→ 現場頁 move 模式（同訂位卡 onMove）
//   onAddBooking（選用）：當天沒有訂位時的「新增訂位」入口（過去日期不給）
const ALL_DAY = 'all'

// 全天摘要：「全天 4 組・未配桌 2」
function allDaySummaryText(sections) {
  const count = sections.reduce((n, x) => n + x.count, 0)
  const un = sections.reduce((n, x) => n + x.unassigned, 0)
  return un > 0 ? `全天 ${count} 組・未配桌 ${un}` : `全天 ${count} 組・全部配好`
}

export default function DaySeatingPanel({
  date, onShiftDay, onBackToCalendar, onOpenGroup, headerStart, onMoveTable, onAddBooking,
  seatingId: seatingIdProp, onSeatingChange, floor: floorProp, onFloorChange,
}) {
  const {
    settings, bookings, groupReservations, tables, fixtures, zones,
    preassignBookingTable, preassignBookingTables, clearBookingPreassign,
    assignBookingTablesMulti, replacePendingBookingTables, releaseOverriddenAssignment, restoreOverriddenAssignment,
    findSuitableTables, preassignableTables,
  } = useBooking()
  // 未來日預配只改 booking → 權限＝seatingPerms.booking（booking.update），與規劃「排位地圖」的配桌同一道門；
  // 今天走現場指派（可能鎖桌、釋桌 → 也寫 tables）→ 權限＝seatingPerms.seat（同現場指派）
  const perms = seatingPerms(useAuth()?.can)
  const isPast = date < todayStr()
  const isToday = date === todayStr()
  const canPreassign = isToday ? perms.seat : perms.booking
  const toast = useToast()

  const seatings = useMemo(() => (Array.isArray(settings?.seatings) ? settings.seatings : []), [settings])
  const [seatingLocal, setSeatingLocal] = useState('')
  const [floorLocal, setFloorLocal] = useState('1F')
  const seatingId = (onSeatingChange ? seatingIdProp : seatingLocal) || seatings[0]?.id || ''
  const floor = (onFloorChange ? floorProp : floorLocal) || '1F'
  const setSeatingId = (id) => (onSeatingChange ? onSeatingChange(id) : setSeatingLocal(id))
  const setFloor = (f) => (onFloorChange ? onFloorChange(f) : setFloorLocal(f))

  // 清單篩選（與「地圖場次」seatingId 是兩個概念）：'all'＝當天全部訂位依場次分段（預設，店主 2026-11-29：
  //   「點開排位時，會把今天所有訂位列出，要選擇時段才會分」）；場次 id＝只列該場次。
  //   刻意只放元件內：seatingId（受控時來自規劃頁，與排位地圖共用、不進網址）永遠是真實場次 id，舊行為不變。
  const [listFilter, setListFilter] = useState(ALL_DAY)
  const [activeKey, setActiveKey] = useState(null) // 'b:<bookingId>' | 'g:<groupId>:<batchId>'
  const [editing, setEditing] = useState(false)    // 排位中（地圖可點選桌）
  const [picked, setPicked] = useState([])         // 已選桌（併桌累加）
  // 連排只省單桌預配的確認，客人與桌號仍由店員逐筆點選。換日一律關閉。
  const [rapid, setRapid] = useState(false)
  const [lastQuick, setLastQuick] = useState(null)
  const [clock, setClock] = useState(0)            // 確認時跨過鎖桌門檻 → 重算可選桌（見 confirm）
  const listRef = useRef(null)

  const list = useMemo(
    () => buildDaySeatingList({ bookings, groupReservations, date, settings }),
    [bookings, groupReservations, date, settings],
  )
  const allItems = useMemo(() => [...list.sections.flatMap(s => s.items), ...list.unscheduled], [list])
  const section = list.sections.find(s => s.seating.id === seatingId) || list.sections[0] || null
  const seating = section?.seating || null
  const filterSection = listFilter === ALL_DAY ? null : list.sections.find(s => s.seating.id === listFilter) || null
  const allDay = !filterSection
  const listSections = allDay ? list.sections.filter(s => s.items.length > 0) : [filterSection]
  const activeItem = activeKey ? allItems.find(i => i.key === activeKey) || null : null
  const activeBooking = activeItem?.kind === 'walkin' ? activeItem.booking : null
  const dayClosed = isDayClosedForClosures(settings, date)
  // 能不能在這裡配桌／改桌／取消配桌（單一判斷，清單選人、動作列、確認都用它）：
  //   公休日（utils 的 assignableTables／evaluatePick 也各自再擋一次）、過去日期、今天已現場鎖桌 → 只能看
  const canEditBooking = (b) => !!b && canPreassign && !dayClosed && !isPast
    && EDITABLE_STATUSES.includes(b.status) && heldTableNumbers(b, tables).length === 0
  const editable = canEditBooking(activeBooking)
  const assignMode = editing && editable
  const onlineClosed = seating ? isSeatingClosed(settings, date, seating) && !dayClosed : false

  // 最新資料給「復原」閉包用（toast 的 onClick 會在之後才觸發）
  const latest = useRef({})
  latest.current = { bookings, tables, groupReservations, settings, preassignableTables, restoreOverriddenAssignment, preassignBookingTable, preassignBookingTables }

  const selectItem = (item, { scroll = false } = {}) => {
    if (!item) { setActiveKey(null); setEditing(false); setPicked([]); return }
    setActiveKey(item.key)
    setPicked([])
    const sid = seatingForSlot(settings, item.timeSlot)?.id
    if (sid && sid !== seatingId) setSeatingId(sid)
    setEditing(item.kind === 'walkin' && canEditBooking(item.booking) && item.state === 'unassigned')
    // 地圖切到這筆的桌所在樓層（已配桌／團體＝顯示它自己的桌）；未配桌的不切樓層，由店員自己選
    const first = item.tables?.[0] && tables.find(t => String(t.number) === String(item.tables[0]))
    if (first?.floor && first.floor !== floor) setFloor(first.floor)
    if (scroll) requestAnimationFrame(() => listRef.current?.querySelector(`[data-key="${CSS.escape(item.key)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }))
  }

  // 換日（含首次進來）→ 場次帶到有未配桌的那一場（導覽用）；不選任何客人，清掉前一天的選取
  const defaultedFor = useRef(null)
  useEffect(() => {
    if (defaultedFor.current === date) return
    defaultedFor.current = date
    setRapid(false)
    setLastQuick(null)
    const sid = defaultSeatingId(list)
    if (sid) setSeatingId(sid)
    setListFilter(ALL_DAY)
    selectItem(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date])

  // 選著客人時改了時段 → 地圖場次跟過去（否則可選桌已照新時段算，標籤與桌況還停在舊場次）
  useEffect(() => {
    const sid = activeBooking && seatingForSlot(settings, activeBooking.timeSlot)?.id
    if (sid && sid !== seatingId) {
      setSeatingId(sid)
      if (listFilter !== ALL_DAY) setListFilter(sid) // 清單也跟過去，否則這位客人會從左側消失
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeBooking?.id, activeBooking?.timeSlot])

  // 可選桌（排位中才算）：扣掉自己後的同場次佔用＋assignmentWindow 重疊＋停用／維修＋公休
  const activeSeating = activeBooking ? (seatingForSlot(settings, activeBooking.timeSlot) || seating) : seating
  // 寫入語意：未來日一律預配；今天依鎖桌時機（與現場頁指派同一個判斷）。clock 只是讓確認時能強制重算
  const assignKind = assignMode && isToday ? lockKindFor({ date, timeSlot: activeBooking.timeSlot }) : 'preassign'
  // 今天：現場口徑的可選桌（鎖桌型＝此刻空桌；預配型＝此刻的佔用不延續進預配區間），與現場頁 startAssign 同一支
  const liveAllowed = useMemo(() => {
    if (!assignMode || !isToday) return null
    const list = assignKind === 'hold'
      ? findSuitableTables?.(1)
      : preassignableTables?.(1, { bookingId: activeBooking.id, date, timeSlot: activeBooking.timeSlot })
    return (list || []).map(t => String(t.number))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assignMode, isToday, assignKind, tables, bookings, activeBooking, date, clock])
  const assign = useMemo(() => {
    if (!assignMode) return null
    return assignableTables({ tables, bookings, groupReservations, date, seating: activeSeating, settings, booking: activeBooking, lockKind: assignKind, liveAllowed })
  }, [assignMode, tables, bookings, groupReservations, date, activeSeating, settings, activeBooking, assignKind, liveAllowed])
  const free = useMemo(() => assign?.free || [], [assign])

  const occupancy = useMemo(
    () => resolveSlotOccupancy(tables, bookings, groupReservations, date, seating, settings, { ignoreOnlineClosure: true }),
    [tables, bookings, groupReservations, date, seating, settings],
  )
  const mapByTable = assign ? assign.byTable : occupancy.byTable
  // 地圖「全天」：清單列全天、又不是正在排位 → 每桌列出當天所有客人。排位中一律看這位客人的場次（才知道哪張能選）。
  const dayMap = allDay && !assignMode
  const dayTurns = useMemo(() => buildTableDayTurns(list, { groupReservations, date }), [list, groupReservations, date])
  // 別場次客人用餐時間壓到的桌（淺色）：只管顯示，可不可選仍由 assignableTables 決定
  const overlapTurns = useMemo(() => {
    if (dayMap) return {}
    const window = assignMode ? assignmentWindow({ mode: assignKind, timeSlot: activeBooking.timeSlot, date }, settings) : null
    return overlappingTurns({ turns: dayTurns, byTable: mapByTable, seating: assignMode ? activeSeating : seating, window, excludeKey: assignMode ? activeKey : null }, settings)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dayMap, assignMode, assignKind, activeBooking, activeKey, date, dayTurns, mapByTable, activeSeating, seating, settings, clock])

  const evalPick = assignMode ? evaluatePick({ booking: activeBooking, picked, free, tables, date, settings }) : null

  // 有鎖桌副作用、已有桌號或已開始併桌時，一律走原本確認。
  const quickPick = rapid && assignMode && activeItem.state === 'unassigned' && assignKind === 'preassign' && !picked.length
  const [pickErr, setPickErr] = useState('')
  useEffect(() => { setPickErr('') }, [activeKey, assignMode])
  const handleTableClick = (number) => {
    const n = String(number)
    if (assignMode) {
      if (picked.includes(n)) return setPicked(prev => prev.filter(x => x !== n))
      const err = pickTableError({ number: n, picked, free, tables, date, settings, byTable: mapByTable, lockKind: assignKind, bookingId: activeBooking?.id, liveAllowed })
      if (err) {
        // 常駐紅字：撞桌時點名佔用者，直到改選別桌才清掉（toast 一閃即逝）
        const occ = mapByTable[n]
        const who = occ?.kind === 'walkin' ? occ.booking?.name : occ?.kind === 'group' ? (occ.group?.agencyName || occ.group?.name) : ''
        const clash = !occ && overlapTurns[n]?.[0]
        setPickErr(who ? `這桌 ${activeBooking?.timeSlot || ''} 已有${who}，請選別桌`
          : clash ? `這桌和 ${clash.timeSlot} ${clash.name} 的用餐時間重疊，請選別桌`
          : '這桌現在不能選（原因見提示），請選別桌')
        return toast.error(err)
      }
      setPickErr('')
      if (quickPick) {
        const ev = evaluatePick({ booking: activeBooking, picked: [n], free, tables, date, settings })
        if (ev.ok && !ev.squeezed) return confirm([n], true)
      }
      return setPicked(prev => [...prev, n])
    }
    // 全天地圖：點桌＝選中這桌的客人；同桌多組就輪流選下一組
    if (dayMap) {
      const turns = dayTurns[n] || []
      if (turns.length) {
        // 已結團的團體不在清單上，選不了 → 只說明是誰
        const items = turns.map(t => allItems.find(i => i.key === t.key)).filter(Boolean)
        if (!items.length) return toast.info(`${n}：${turns.map(t => `${t.timeSlot} ${t.name}`).join('、')} 已離席`)
        return selectItem(items[(items.findIndex(i => i.key === activeKey) + 1) % items.length], { scroll: true })
      }
      if (showHint) toast.info('先點清單上的客人，再選桌')
      return
    }
    // 淺色桌（前一場還在用餐）：只說明是誰，不跳場次
    const still = overlapTurns[n]?.[0]
    if (still) return toast.info(`${n}：${still.timeSlot} ${still.name} 可能還在用餐`)
    // 非排位中：點桌＝選中坐在這桌的那筆
    const occ = mapByTable[n]
    if (occ?.kind === 'walkin') return selectItem(allItems.find(i => i.key === `b:${occ.booking.id}`), { scroll: true })
    if (occ?.kind === 'group') return selectItem(allItems.find(i => i.kind === 'group' && i.group.id === occ.group.id && i.batch === occ.batch) || null, { scroll: true })
    if (showHint) toast.info('先點清單上的客人，再選桌')
  }

  const confirm = (selection, quick = false) => {
    if (!assignMode) return
    const b = activeBooking
    // 選桌期間跨過鎖桌門檻（同現場頁 confirmWalkinMulti）：先重算可選桌與語意，讓店員再確認，不以舊口徑寫入
    const kindNow = isToday ? lockKindFor({ date, timeSlot: b.timeSlot }) : 'preassign'
    if (kindNow !== assignKind) {
      setPicked(selection)
      setClock(c => c + 1)
      return toast.info('已接近用餐時段，配桌將鎖桌；請確認更新後的可選桌，再按確認')
    }
    const ev = evaluatePick({ booking: b, picked: selection, free, tables, date, settings })
    if (!ev.ok) return toast.error(ev.error)
    const wasUnassigned = activeItem.state === 'unassigned'
    if (isToday && !wasUnassigned) {
      // 今天改桌：現場改桌同一支（自己判斷鎖桌時機、只釋放本筆持有的桌、雙寫失敗會還原）
      const r = replacePendingBookingTables(b.id, selection)
      if (!r?.ok) return toast.error('改桌失敗：' + (r?.error || '未知錯誤'))
    } else if (assignKind === 'hold') {
      // 今天、離用餐 ≤ 30 分：現場指派同一支（此刻空桌才行，桌況鎖成 reserved）
      const r = assignBookingTablesMulti(b.id, selection)
      if (!r?.ok) return toast.error('配桌失敗：' + (r?.error || '未知錯誤'))
    } else {
      const saved = quick ? preassignBookingTable(b.id, selection[0], b)
        : selection.length === 1 ? preassignBookingTable(b.id, selection[0]) : preassignBookingTables(b.id, selection)
      if (!saved) {
        if (quick) selectItem(null)
        return toast.error(quick ? '訂位已異動，未配桌，請重新選客' : '配桌失敗：訂位不存在（可能已被其他裝置刪除）')
      }
      if (quick) setLastQuick(saved)
    }
    const tail = ev.squeezed ? `（擠一擠超坐 ${ev.need - ev.seats} 位）` : ''
    const how = assignKind === 'hold' ? `已${selection.length > 1 ? '併桌' : ''}指派並鎖桌 ${selection.join(' + ')}`
      : isToday ? `已${selection.length > 1 ? '併桌' : ''}預配 ${selection.join(' + ')}（桌子現在仍可帶位）`
        : `已${selection.length > 1 ? '併桌' : ''}配到 ${selection.join(' + ')}`
    if (!quick) toast.success(`${b.name}（${ev.need} 位）${how}${tail}`)
    // 排完一筆：不跳下一筆。新配桌回到未選取（留在原場次與捲動位置）；改桌留在原筆（顯示它的新桌）
    setEditing(false); setPicked([])
    if (wasUnassigned) {
      setActiveKey(null)
      const othersPending = allItems.some(i => i.kind === 'walkin' && i.state === 'unassigned'
        && EDITABLE_STATUSES.includes(i.booking.status) && i.booking.id !== b.id)
      if (!othersPending && !quick) toast.info('這天的散客都配好桌了')
    }
  }

  const undoQuick = () => {
    if (!lastQuick || !canPreassign || isPast || dayClosed) return
    const cleared = clearBookingPreassign(lastQuick.id, lastQuick)
    setLastQuick(null)
    if (!cleared) return toast.error('這筆配桌已變更，無法復原，請查看最新桌況')
    toast.success(`已復原 ${lastQuick.name} 的配桌（${lastQuick.assignedTableId}）`)
  }

  const startMove = () => {
    if (!editable) return
    setPicked(activeItem.tables.slice())
    setEditing(true)
  }

  const unassign = () => {
    if (!editable || !activeItem.tables.length) return
    const b = activeBooking
    const prev = activeItem.tables.slice()
    const today = isToday
    let released = []
    if (today) {
      // 今天：只釋放本筆持有的 reserved 桌（別人的桌、已入座的桌不動），再清桌號
      const r = releaseOverriddenAssignment(b.id)
      if (!r?.ok) return toast.error('取消配桌失敗：' + (r?.error || '未知錯誤'))
      released = r.released || []
    } else {
      clearBookingPreassign(b.id)
    }
    setEditing(true); setPicked([])
    toast.action(`已取消 ${b.name} 的配桌（${prev.join(' + ')}）`, {
      label: '復原',
      onClick: () => {
        // 復原前重驗（toast 還在的期間資料可能已變）：訂位仍待到、仍是這一天、仍未配桌；
        // 桌要仍可選（期間可能被別筆配走／停用）。任一不符就安全失敗，不硬搶
        const L = latest.current
        const fresh = L.bookings.find(x => x.id === b.id)
        const blocker = undoUnassignBlocker(fresh, date)
        if (blocker) return toast.error(blocker)
        const s = seatingForSlot(L.settings, fresh.timeSlot)
        // 寫回的是原本的預配（不鎖桌）；今天再帶現場口徑（此刻的佔用不可延續進用餐區間）
        const live = today ? (L.preassignableTables?.(1, { bookingId: b.id, date, timeSlot: fresh.timeSlot }) || []).map(t => String(t.number)) : null
        const { free: f } = assignableTables({ tables: L.tables, bookings: L.bookings, groupReservations: L.groupReservations, date, seating: s, settings: L.settings, booking: fresh, liveAllowed: live })
        const lost = prev.filter(n => !f.includes(n))
        if (lost.length) return toast.error(`無法復原：桌 ${lost.join('、')} 已被佔用或停用，請重新選桌`)
        if (today) {
          // 與現場覆蓋預配的復原同一支：原本鎖著的桌只在仍是空桌時才重新鎖回
          const r = L.restoreOverriddenAssignment({ bookingId: b.id, tableNumbers: prev, released })
          if (!r?.ok) return toast.error('無法復原：' + (r?.error || '未知錯誤'))
        } else if (prev.length === 1) L.preassignBookingTable(b.id, prev[0]); else L.preassignBookingTables(b.id, prev)
        setEditing(false); setPicked([])
        toast.success(`已復原 ${b.name} 的配桌（${prev.join(' + ')}）`)
      },
    })
  }

  const switchSeating = (id) => {
    if (id === ALL_DAY) {
      if (allDay) return
      setListFilter(ALL_DAY)
      return selectItem(null)
    }
    if (id === listFilter && id === seatingId) return
    setListFilter(id)
    setSeatingId(id)
    // 換場次 → 不選任何客人（清掉前一場的選取），由店員自己點
    selectItem(null)
  }

  // 手機直向清單在地圖上面：點客人後捲到橫幅（下面就是地圖），排完或取消回清單原位。寬版地圖在旁邊，不捲。
  const bannerRef = useRef(null)
  const listScrollBefore = useRef(null)
  useEffect(() => {
    if (!window.matchMedia?.('(max-width: 767px)').matches) { listScrollBefore.current = null; return }
    const box = bannerRef.current?.closest('[data-testid="admin-content"]')
    if (assignMode && box) {
      if (listScrollBefore.current == null) listScrollBefore.current = box.scrollTop
      // 訂位頁的子分頁列黏在內容區頂端，要讓開才不會蓋住橫幅第一行
      scrollContentTo(bannerRef.current, { offset: box.querySelector('[data-sticky-bar]')?.offsetHeight || 0 })
    } else if (!assignMode && listScrollBefore.current != null) {
      const content = document.querySelector('[data-testid="admin-content"]')
      if (content) content.scrollTop = listScrollBefore.current
      listScrollBefore.current = null
    }
  }, [assignMode, activeKey])

  // 靠近畫面底部的訂位點開後，按鈕要在畫面內（手機排位時改捲到橫幅，見上）
  useEffect(() => {
    if (!activeKey || window.matchMedia?.('(max-width: 767px)').matches) return
    listRef.current?.querySelector('[data-testid="day-seating-detail"]')?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
  }, [activeKey])

  if (!seating) {
    return <div className="rounded-xl border border-dashed border-chicken-brown/20 bg-white p-8 text-center text-sm text-chicken-brown/70">尚未設定場次，請先到「設定 → 場次設定」新增午餐／晚餐場次。</div>
  }

  const focusTables = assignMode ? picked : (activeItem?.tables || [])
  const totalUnassigned = list.sections.reduce((s, x) => s + x.unassigned, 0)
  // 還沒選人時的引導（只在這個場次有未配桌、而且這裡真的能排時才給；唯讀／公休／過去日期不會出現）
  const showHint = !activeItem && (allDay ? totalUnassigned : section?.unassigned) > 0 && canPreassign && !dayClosed && !isPast

  return (
    <div className="space-y-3" data-testid="day-seating">
      {/* 控制層（玻璃）：月曆／日期／場次，一列放完（iPad 橫向的垂直空間留給地圖）。
          場次摘要（N 組・未配桌 M）原本也在這列，但 1180 寬放不下、折成第二行多吃 26px（頁面捲動檢查：整頁溢出 32px 的主因之一）
          → 改當左欄清單的標題列（左欄比右欄短，有空間）。
          sticky：清單捲很長時仍可換場次／換日 */}
      <div className="lg-chrome sticky top-0 phone:static z-20 rounded-2xl px-2.5 py-1.5 flex items-center gap-x-2 gap-y-1.5 flex-wrap">
        {headerStart}
        {onBackToCalendar && (
          <button type="button" onClick={onBackToCalendar} className="tap inline-flex items-center gap-1.5 min-h-[44px] px-3 rounded-xl bg-white/80 border border-chicken-brown/15 text-[13px] font-semibold text-chicken-brown">
            <CalendarDays size={16} strokeWidth={2} aria-hidden="true" />月曆
          </button>
        )}
        <div className="flex items-center gap-1">
          <button type="button" onClick={() => onShiftDay?.(-1)} aria-label="前一日" className="tap w-11 h-11 rounded-xl bg-white/80 border border-chicken-brown/15 text-chicken-brown flex items-center justify-center"><ChevronLeft size={18} strokeWidth={2.2} /></button>
          <span data-testid="day-seating-date" className="inline-flex items-center h-11 rounded-xl bg-white border border-chicken-brown/10 px-3 text-[15px] font-semibold text-chicken-brown tabular-nums whitespace-nowrap">
            {dayLabel(date)}{dayClosed ? ' · 公休' : ''}
          </span>
          <button type="button" onClick={() => onShiftDay?.(1)} aria-label="後一日" className="tap w-11 h-11 rounded-xl bg-white/80 border border-chicken-brown/15 text-chicken-brown flex items-center justify-center"><ChevronRight size={18} strokeWidth={2.2} /></button>
        </div>
        <SegmentedControl
          ariaLabel="場次"
          className="max-w-full flex-wrap gap-y-3 phone:rounded-2xl"
          value={allDay ? ALL_DAY : filterSection.seating.id}
          onChange={switchSeating}
          options={[{ key: ALL_DAY, label: '全天', badge: list.sections.reduce((n, x) => n + x.unassigned, 0), title: '當天全部訂位（依場次分段）' }, ...list.sections.map(s => ({
            key: s.seating.id, label: s.seating.name, badge: s.unassigned,
            muted: isSeatingClosed(settings, date, s.seating),
            title: `${s.seating.start}–${s.seating.end} · ${s.count} 組${s.unassigned ? `，未配桌 ${s.unassigned}` : ''}`,
          }))]}
        />
        {/* 有訂位的日子也要有新增入口（空日另有清單內那顆）；預填本日 */}
        {onAddBooking && !isPast && !dayClosed && allItems.length > 0 && (
          <button type="button" data-testid="day-seating-add" onClick={() => onAddBooking(date)}
            className="tap ml-auto inline-flex items-center gap-1.5 min-h-[44px] px-3 rounded-xl bg-chicken-red text-white text-[13px] font-bold whitespace-nowrap">
            <Plus size={16} strokeWidth={2.4} aria-hidden="true" />新增訂位
          </button>
        )}
      </div>

      {dayClosed && (
        <div role="alert" className="flex items-start gap-2 rounded-xl bg-rose-50 border border-rose-200 px-3 py-2.5 text-sm font-semibold text-rose-800">
          <Ban size={18} className="shrink-0 mt-px" aria-hidden="true" />
          <span>本日公休：只能看，不能配桌。要營業請先到「設定 → 休店」取消公休。</span>
        </div>
      )}
      {isPast && !dayClosed && (
        <div role="status" className="flex items-start gap-2 rounded-xl bg-slate-100 border border-slate-200 px-3 py-2 text-[13px] font-semibold text-slate-800">
          <History size={16} className="shrink-0 mt-px" aria-hidden="true" />
          <span>過去的日期：只能看，不能配桌（未到、取消等補登照訂位卡規則）。</span>
        </div>
      )}
      {!canPreassign && (
        <div role="status" className="flex items-start gap-2 rounded-xl bg-slate-100 border border-slate-200 px-3 py-2 text-[13px] font-semibold text-slate-800">
          <Lock size={16} className="shrink-0 mt-px" aria-hidden="true" />
          <span>唯讀：你的帳號只能查看當日訂位與桌況，不能配桌。</span>
        </div>
      )}
      {onlineClosed && (
        <div className="flex items-start gap-2 rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-[13px] font-semibold text-amber-900">
          <Ban size={16} className="shrink-0 mt-px" aria-hidden="true" />
          <span>{seating.name} 線上訂位已關閉（後台仍可配桌）</span>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-[minmax(250px,320px)_minmax(0,1fr)] gap-3 items-start">
        {/* 左：全天＝當天全部訂位（依場次分段）；選了場次＝只列該場次 */}
        <div ref={listRef} className="bg-white rounded-xl border border-chicken-brown/10 overflow-hidden" aria-label={allDay ? '全天訂位清單' : `${filterSection.seating.name} 訂位清單`}>
          <div className="px-3 py-2 border-b border-chicken-brown/[0.08] text-[13px] font-semibold text-chicken-brown/75 tabular-nums" data-testid="day-seating-summary">
            {allDay ? allDaySummaryText(list.sections) : sectionSummaryText(filterSection)}
            {!allDay && totalUnassigned > filterSection.unassigned && <span className="ml-1.5 font-medium text-chicken-brown/60">（全天 {totalUnassigned}）</span>}
          </div>
          {allItems.length === 0 ? (
            <div data-testid="day-seating-empty" className="px-4 py-8 text-center space-y-3">
              <p className="text-sm font-semibold text-chicken-brown/75">{dayLabel(date)} 還沒有任何訂位。</p>
              {onAddBooking && !isPast && !dayClosed && (
                <button type="button" onClick={() => onAddBooking(date)}
                  className="tap inline-flex items-center gap-1.5 min-h-[44px] px-4 rounded-lg bg-chicken-red text-white text-sm font-bold">
                  <Plus size={16} strokeWidth={2.4} aria-hidden="true" />新增訂位
                </button>
              )}
            </div>
          ) : !allDay && filterSection.items.length === 0 ? (
            <p className="px-4 py-6 text-sm text-chicken-brown/70">{filterSection.seating.name} 沒有訂位，可切換上方場次。</p>
          ) : (
            <div>
              {listSections.map(sec => (
                <div key={sec.seating.id} data-testid={`day-seating-section-${sec.seating.id}`}>
                  {allDay && (
                    <div className="px-3 py-1.5 bg-chicken-brown/[0.04] border-y border-chicken-brown/[0.08] text-xs font-bold text-chicken-brown/75 tabular-nums">
                      {sec.seating.name} {sec.seating.start}–{sec.seating.end} · {sec.count} 組{sec.unassigned > 0 ? `・未配桌 ${sec.unassigned}` : ''}
                    </div>
                  )}
                  <ul className="divide-y divide-chicken-brown/[0.08]">
                    {sec.items.map(item => (
                      <li key={item.key}>
                        <BookingRow item={item} active={item.key === activeKey} onSelect={() => selectItem(item)} />
                        {/* 點一下就看得到編輯等按鈕，排位中也一樣（2026-12-26 Barry：過去未配桌的一點就進排位、
                            按鈕全藏起來，要先按 ✕ 才能編輯） */}
                        {item.key === activeKey && (item.kind === 'group' ? (
                          <GroupDetail group={item.group} onOpenGroup={onOpenGroup} />
                        ) : (
                          <WalkinDetail item={item} editable={editable} assigning={assignMode}
                            dayClosed={dayClosed} isPast={isPast} held={heldTableNumbers(item.booking, tables).length > 0}
                            onAssign={() => { setEditing(true); setPicked([]) }}
                            onMove={startMove} onUnassign={unassign} onMoveTable={onMoveTable} />
                        ))}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
          {list.unscheduled.length > 0 && (
            <p className="px-4 py-2 text-xs text-chicken-brown/70 border-t border-chicken-brown/[0.08]">另有 {list.unscheduled.length} 筆時段不在任何場次內（請到訂位頁處理）。</p>
          )}
        </div>

        {/* 右：排位橫幅＋該場次桌況圖（sticky：清單捲動時留在眼前） */}
        <div className="md:sticky md:top-[64px] space-y-2">
          {canPreassign && !isPast && !dayClosed && (showHint || lastQuick || rapid) && (
            <div className="flex flex-wrap items-center gap-2 text-[13px] font-bold text-chicken-brown">
              <button type="button" aria-label="快速連排" aria-pressed={rapid} onClick={() => setRapid(v => !v)}
                className={`${BTN} ${rapid ? 'bg-emerald-800 text-white' : PLAIN}`}>
                {rapid && <Check size={16} aria-hidden="true" />}快速連排{rapid ? '中' : ''}
              </button>
              {quickPick ? (
                <div ref={bannerRef} data-testid="seat-banner" className="flex flex-1 items-center min-w-[13rem] rounded-xl bg-orange-700 text-white pl-3">
                  <div className="flex-1 min-w-0">
                    <div className="text-sm">{activeBooking.name} · {activeBooking.guests} 位 · {activeBooking.timeSlot}</div>
                    <div className="text-xs">{free.length ? '點座位足夠的空桌立即預配' : '這個時段沒有可用的空桌了'}</div>
                  </div>
                  <button type="button" onClick={() => selectItem(null)} aria-label="取消排位" className="tap inline-flex items-center justify-center w-11 h-11 rounded-lg bg-white/15"><X size={18} aria-hidden="true" /></button>
                </div>
              ) : showHint ? (
                <div data-testid="seat-hint" role="status" className="flex flex-1 items-center gap-2 rounded-xl bg-orange-50 border border-orange-200 px-3 py-2 text-[13px] font-semibold text-orange-900">
                  <Armchair size={16} className="shrink-0" aria-hidden="true" />
                  <span>{rapid ? '點下一組，再點空桌直接預配' : '點清單上的客人開始排位'}</span>
                </div>
              ) : null}
              {lastQuick && (
                <div className="flex items-center gap-1 ml-auto">
                  <span role="status" className="max-w-[10rem] truncate">{lastQuick.name} · 已配 {lastQuick.assignedTableId}</span>
                  <button type="button" onClick={undoQuick} className={`${BTN} ${PLAIN}`}>復原配桌</button>
                </div>
              )}
            </div>
          )}
          {quickPick && pickErr && (
            <div role="alert" data-testid="pick-conflict" className="rounded-lg bg-white px-2.5 py-1.5 text-[13px] font-bold text-red-600">{pickErr}</div>
          )}
          {assignMode && !quickPick && (
            <div ref={bannerRef} data-testid="seat-banner" className="lg-mode bg-orange-700 text-white px-3 py-2 rounded-xl space-y-1.5">
              <div className="flex items-center gap-2 flex-wrap">
                <Armchair size={18} aria-hidden="true" />
                <span className="text-sm font-bold">{activeItem.tables.length ? '改桌' : '排位'}：{activeBooking.name}（{activeBooking.guests} 位 · {activeBooking.timeSlot}）</span>
                <span className={`inline-flex items-center px-2 h-7 rounded-lg text-[13px] font-bold tabular-nums ${evalPick?.ok ? 'bg-white text-emerald-800' : 'bg-white text-chicken-brown'}`}>
                  已選 {evalPick?.seats || 0}/{evalPick?.need} 席 · {picked.length} 桌
                </span>
                {assignKind === 'hold' && <span data-testid="hold-badge" className="text-xs font-bold bg-white/20 text-white px-2 py-1 rounded">接近用餐：確認後鎖桌</span>}
                {evalPick?.squeezed && <span data-testid="squeeze-badge" className="text-xs font-bold bg-amber-300 text-amber-950 px-2 py-1 rounded">擠一擠 · 超坐 {evalPick.need - evalPick.seats} 位</span>}
                <span className="flex-1" />
                <button type="button" onClick={() => { setEditing(false); setPicked([]) }} aria-label="取消排位" className="tap inline-flex items-center justify-center w-11 h-11 rounded-lg bg-white/15 text-white"><X size={18} aria-hidden="true" /></button>
              </div>
              {pickErr && (
                <div role="alert" data-testid="pick-conflict" className="rounded-lg bg-white px-2.5 py-1.5 text-[13px] font-bold text-red-600">{pickErr}</div>
              )}
              <div className="flex items-center gap-2 flex-wrap">
                <div className="text-[13px] font-semibold flex-1 min-w-[12rem]">
                  {picked.length
                    ? <>已選：<span className="tabular-nums">{picked.join(' + ')}</span>{evalPick?.short > 0 && <span className="ml-2">— 擠一擠也還差 {evalPick.short} 位</span>}</>
                    : free.length ? '點地圖上框起來的空桌（可點多張同層小桌併桌）' : '這個時段沒有可用的空桌了'}
                </div>
                <button type="button" onClick={() => confirm(picked)} disabled={!evalPick?.ok}
                  className={`tap inline-flex items-center gap-1 min-h-[44px] px-4 rounded-lg text-sm font-bold whitespace-nowrap ${evalPick?.ok ? 'bg-white text-emerald-800' : 'bg-white/30 text-white cursor-not-allowed'}`}>
                  <Check size={16} strokeWidth={2.6} aria-hidden="true" />{picked.length > 1 ? '確認併桌' : '確認'}
                </button>
              </div>
            </div>
          )}
          <div className="bg-white rounded-xl border border-chicken-brown/10 p-2">
            <div className="flex items-center justify-between gap-2 mb-1 flex-wrap">
              <div className="flex items-center gap-2 flex-wrap">
                <SegmentedControl options={[{ key: '1F', label: '1F' }, { key: '2F', label: '2F' }]} value={floor} onChange={setFloor} ariaLabel="樓層" />
                {/* 全天清單時標明地圖在看什麼：平常＝全天（每桌列出所有客人）；排位中＝這位客人的場次 */}
                {allDay && <span data-testid="map-seating-label" className="text-xs font-bold text-chicken-brown/75 whitespace-nowrap">桌況：{dayMap ? '全天' : seating.name}</span>}
              </div>
              <div className="flex items-center gap-3 text-xs font-semibold text-chicken-brown/70 flex-wrap">
                <span className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-sm" style={{ background: '#ea580c' }} />散客</span>
                <span className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-sm" style={{ background: '#4f46e5' }} />團客</span>
                <span className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-sm border border-slate-300" style={{ background: '#e2e8f0' }} />空桌</span>
                {dayMap && Object.values(dayTurns).some(ts => ts.some(t => t.done)) && <span className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-sm bg-slate-500" /><s>已離席</s></span>}
                {Object.keys(overlapTurns).length > 0 && <span data-testid="overlap-legend" className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-sm border" style={{ background: OVERLAP_STYLE.walkin.fill, borderColor: OVERLAP_STYLE.walkin.stroke }} />{Object.values(overlapTurns).some(ts => ts[0].kind === 'group') && <i className="h-2.5 w-2.5 rounded-sm border" style={{ background: OVERLAP_STYLE.group.fill, borderColor: OVERLAP_STYLE.group.stroke }} />}{assignMode ? '淺色＝時間重疊' : '淺色＝前場還在用餐'}</span>}
                {assignMode && <span className="inline-flex items-center gap-1 text-emerald-800"><i className="h-2.5 w-2.5 rounded-sm border-2 border-dashed border-lime-600" />可選</span>}
              </div>
            </div>
            <div className={`rounded-lg overflow-hidden border border-chicken-brown/5 min-h-[340px] ${assignMode || showHint ? 'h-[calc(100dvh-330px)]' : 'h-[calc(100dvh-230px)]'} max-h-[640px]`} style={{ background: '#faf8f5' }}>
              <FloorMap
                floor={floor}
                tables={tables}
                settings={settings}
                selectedTableNumber={null}
                onSelectTable={handleTableClick}
                scopedMode
                scopedByTable={mapByTable}
                scopedOverlapTurns={overlapTurns}
                scopedDayTurns={dayMap ? dayTurns : null}
                scopedClosed={dayClosed}
                scopedHighlightTables={assignMode ? free : []}
                scopedFocusTables={focusTables}
                mapDate={date}
                fixtures={fixtures}
                zones={zones}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

const STATE_CHIP = {
  unassigned: 'bg-chicken-red text-white',
  assigned: 'bg-emerald-50 text-emerald-800 ring-1 ring-inset ring-emerald-200',
  arrived: 'bg-slate-100 text-slate-700',
}

function stateText(item) {
  if (item.state === 'arrived') return '已到'
  if (item.kind === 'group') return item.tables.length ? `團保 ${item.tables.join('、')}` : '未圈桌'
  return item.state === 'assigned' ? `桌 ${item.tables.join('+')}` : '未配桌'
}

function BookingRow({ item, active, onSelect }) {
  const isGroup = item.kind === 'group'
  const chip = isGroup
    ? (item.tables.length ? 'bg-indigo-50 text-indigo-800 ring-1 ring-inset ring-indigo-200' : 'bg-amber-50 text-amber-900 ring-1 ring-inset ring-amber-200')
    : STATE_CHIP[item.state]
  return (
    <button type="button" data-key={item.key} onClick={onSelect} aria-pressed={active}
      className={`tap w-full text-left flex items-center gap-2.5 min-h-[56px] px-3 py-2 ${active ? 'bg-orange-50 shadow-[inset_3px_0_0_#c2410c]' : 'hover:bg-chicken-brown/[0.03]'}`}>
      <span className="w-11 shrink-0 text-[13px] font-semibold text-chicken-brown/75 tabular-nums">{item.timeSlot}</span>
      {isGroup ? <Bus size={18} className="shrink-0 text-indigo-700" aria-hidden="true" /> : <User size={18} className="shrink-0 text-amber-700" aria-hidden="true" />}
      <span className="flex-1 min-w-0">
        <span className="block text-[15px] font-semibold text-chicken-brown truncate">{item.name}{isGroup && item.label ? <span className="font-medium text-chicken-brown/70"> · {item.label}</span> : null}</span>
        <span className="block text-xs text-chicken-brown/70 tabular-nums">{isGroup ? `團體 ${item.guests} 位` : guestsLabel(item.booking)}</span>
        {!isGroup && !active && noteTextOf(item.booking) && <span data-testid="row-note" className="block text-xs font-semibold text-amber-900 whitespace-pre-line break-words">備註：{noteTextOf(item.booking)}</span>}
      </span>
      <span className={`shrink-0 max-w-[45%] truncate rounded-md px-2 py-1 text-xs font-bold tabular-nums ${chip}`}>{stateText(item)}</span>
    </button>
  )
}

const BTN = 'tap inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3 rounded-lg text-sm font-bold whitespace-nowrap'
const PLAIN = 'bg-white border border-chicken-brown/15 text-chicken-brown'

// 團體：只顯示＋開團單詳情（圈桌在團單裡改）
function GroupDetail({ group: g, onOpenGroup }) {
  return (
    <div className="px-3 pb-3 pt-1 bg-orange-50 space-y-2">
      <p className="text-xs text-chicken-brown/75 leading-5">
        {g.guideName ? `導遊 ${g.guideName}${g.guidePhone ? ` ${g.guidePhone}` : ''} · ` : ''}團體圈桌請在團單裡改（這裡只顯示）
      </p>
      {onOpenGroup && <button type="button" onClick={() => onOpenGroup(g.id)} className={`${BTN} bg-white border border-indigo-200 text-indigo-800`}><ExternalLink size={16} aria-hidden="true" />開團單詳情</button>}
    </div>
  )
}

// 不能在這裡排位的原因（kitchen 的唯讀提示在頂部橫幅，這裡不重複）
function seatNoteFor({ item, isPast, dayClosed, held }) {
  if (item.state === 'arrived') return '客人已到，換桌請到現場頁。'
  if (isPast) return '過去的日期，不能配桌。'
  if (dayClosed) return '本日公休，無法配桌。'
  if (held) return '今天已在現場鎖桌，改桌／取消配桌請到現場頁。'
  return null
}

// 散客：上半＝排位動作（配桌／改桌／取消配桌，只走預配路徑）；下半＝訂位卡原本的動作（useBookingActions）。
// 每顆鈕的顯示條件都來自 useBookingActions.show（內含 seatingPerms 權限門與日期三態），與訂位卡一致：
//   kitchen 這類唯讀角色只剩「顧客紀錄」（訂位詳情）。
function WalkinDetail({ item, editable, assigning = false, dayClosed, isPast, held, onAssign, onMove, onUnassign, onMoveTable }) {
  const b = item.booking
  // onAssign：訂位卡的「指派桌位」在這裡就是本畫面的配桌；onMove：已現場鎖桌的改桌 → 現場頁（容器沒給就不顯示）
  const toast = useToast()
  // 不能排時（公休／過去／已現場鎖桌）詳情裡的「指派桌位」要講原因，不能按了沒反應
  const assignOrExplain = editable ? onAssign : () => toast.info(seatNoteFor({ item, isPast, dayClosed, held }) || '這筆訂位目前不能在這裡配桌')
  const act = useBookingActions(b, { onAssign: assignOrExplain, onMove: onMoveTable })
  const { show } = act
  const [editingBooking, setEditingBooking] = useState(false)
  const [detail, setDetail] = useState(false)
  const tags = [b.notes?.pet && '寵物', b.notes?.child && '兒童', b.notes?.mobility && '行動不便'].filter(Boolean)
  const phone = formatPhone(b.phone)

  const seatNote = seatNoteFor({ item, isPast, dayClosed, held })

  return (
    <div className="px-3 pb-3 pt-1 bg-orange-50 space-y-2" data-testid="day-seating-detail">
      <div className="text-xs text-chicken-brown/80 leading-5 space-y-0.5">
        {phone && <p className="text-sm font-bold text-chicken-brown tabular-nums">{phone}</p>}
        {(tags.length > 0 || act.noshowCount > 0) && (
          <p className="flex flex-wrap gap-1.5">
            {act.noshowCount > 0 && <span className="rounded px-1.5 py-0.5 bg-rose-100 text-rose-800 font-bold">no-show ×{act.noshowCount}</span>}
            {tags.map(t => <span key={t} className="rounded px-1.5 py-0.5 bg-white text-chicken-brown font-semibold ring-1 ring-inset ring-chicken-brown/15">{t}</span>)}
          </p>
        )}
        <BookingNote booking={b} full />
      </div>

      {/* 排位動作 */}
      {seatNote ? (
        <div className="space-y-2">
          <p className="text-xs font-semibold text-chicken-brown/75">{seatNote}</p>
          {/* 今天已鎖桌：改桌／取消配桌要走現場頁（同訂位卡「改桌」→ 現場頁 move 模式）；容器沒給（無 table.update）就只留提示 */}
          {show.move && (
            <button type="button" onClick={act.move} className={`${BTN} bg-white border border-chicken-brown/15 text-chicken-brown`}>
              <ArrowLeftRight size={16} aria-hidden="true" />到現場頁改桌
            </button>
          )}
        </div>
      ) : assigning ? null /* 排位中：右邊橫幅在帶，這裡不重複配桌／改桌 */ : editable && item.state === 'assigned' ? (
        <div className="flex gap-2 flex-wrap">
          <button type="button" onClick={onMove} className={`${BTN} bg-white border border-chicken-brown/15 text-chicken-brown`}><ArrowLeftRight size={16} aria-hidden="true" />改桌</button>
          <button type="button" onClick={onUnassign} className={`${BTN} bg-white border border-rose-200 text-rose-800`}><X size={16} aria-hidden="true" />取消配桌</button>
        </div>
      ) : editable ? (
        <button type="button" onClick={onAssign} className={`${BTN} bg-chicken-red text-white`}><Armchair size={16} aria-hidden="true" />配桌</button>
      ) : null}

      {/* 訂位卡原本的動作（同一份 useBookingActions）。全部攤開，不再分「編輯」和「更多」兩處找（2026-12-26） */}
      <div className={`flex gap-2 flex-wrap items-start pt-1 ${assigning ? '' : 'border-t border-orange-200/70'}`}>
        {show.seat && <button type="button" onClick={act.seat} className={`${BTN} bg-chicken-green text-white`}>客人到了</button>}
        {show.checkout && <button type="button" onClick={act.checkout} className={`${BTN} bg-orange-700 text-white`}>客人已離席</button>}
        {show.edit && (
          <button type="button" onClick={() => setEditingBooking(true)} className={`${BTN} bg-white border border-chicken-brown/15 text-chicken-brown`}>
            <Pencil size={15} aria-hidden="true" />{b.status === 'arrived' ? '改人數／備註' : '編輯'}
          </button>
        )}
        {show.unarrive && <button type="button" onClick={act.unarrive} title="按錯「到了」：改回待到，桌位保留給這組" className={`${BTN} ${PLAIN}`}>其實還沒到</button>}
        {show.checkout && <button type="button" onClick={act.finalize} className={`${BTN} ${PLAIN}`}>直接釋出</button>}
        <button type="button" onClick={() => setDetail(true)} title="訂位詳情與這位客人的來店紀錄" className={`${BTN} ${PLAIN}`}>顧客紀錄</button>
        {/* 危險的兩顆靠右、紅字，不跟上面的「取消配桌」對齊；各自還有確認框 */}
        {(show.noshow || show.cancel) && (
          <span className="ml-auto flex gap-2">
            {show.noshow && <button type="button" onClick={act.noshow} className={`${BTN} bg-white border border-rose-200 text-rose-800`}>標 No-show</button>}
            {show.cancel && <button type="button" onClick={act.cancel} className={`${BTN} bg-white border border-rose-200 text-rose-800`}>取消訂位</button>}
          </span>
        )}
      </div>

      {editingBooking && <EditBookingModal booking={b} onClose={() => setEditingBooking(false)} />}
      {/* 詳情裡的「指派桌位」＝本畫面的配桌（詳情會先關自己再呼叫） */}
      {detail && <BookingDetailSheet bookingId={b.id} onClose={() => setDetail(false)} onAssign={assignOrExplain} onMove={onMoveTable} />}
    </div>
  )
}
