import { guestsLabel } from '../../../utils/partySplit'
import { useMemo, useState, useEffect } from 'react'
import { useBooking } from '../../../contexts/BookingContext'
import { useAuth } from '../../../contexts/AuthContext'
import { useToast } from '../../ui/Toast'
import { useScrollToTopOn } from '../../../hooks/useScrollToTopOn'
import { generateTimeSlots, todayStr, addDays, formatDate, dayLabel, seatingForSlot } from '../../../utils/timeSlots'
import { totalActiveSeats, CAPACITY_EXCLUDED_STATUSES } from '../../../utils/capacity'
import { summarizeGroupMonth, buildGroupDaySummary } from '../../../utils/groupDaySummary'
import * as groupReservationService from '../../../services/groupReservationService'
import GroupCalendar from './GroupCalendar'
import GroupDayPanel from './GroupDayPanel'
import GroupDaySheet from './GroupDaySheet'
import GroupDetailStage from './GroupDetailStage'
import GroupEditorStage from './GroupEditorStage'
import GroupRescheduleModal from './GroupRescheduleModal'
import AddWalkinModal from './AddWalkinModal'
import SlotMapPanel from './SlotMapPanel'
import DaySeatingPanel from './DaySeatingPanel'
import BookingDetailSheet from '../../booking/BookingDetailSheet'
import Icon from '../../ui/Icon'
import SegmentedControl from '../../ui/SegmentedControl'
import PageTitle from '../../layout/PageTitle'
import { seatingPerms, isReadOnlyRole } from '../../../utils/seatingPerms'

const PURGE_FLAG = 'chicken_group_blank_purge_v1'

// 規劃：未來日一頁式主控台，多態同頁——
//   pane='day'（預設）：左月曆 + 右當日總覽（團體預排骨架）
//   pane='map'：精簡日期列 + 排位地圖全寬（散客×團客同框、散客預先配桌；
//               地圖塞 420px 右欄會不可用，故獨佔全寬）
//   detailGroupId 有值：團單詳情頁（唯讀確認 + 回傳單；點團卡 / 儲存後落地於此）
//   editorGroup 有值：團單編輯精靈整頁接管（優先級最高，照舊）
// 詳情頁吃 live group（依 id 即時查 context），編輯器吃 draft 複本——
// 編輯儲存回詳情頁時自動顯示新資料；團被刪/同步移除時詳情自動退回主控台。
// 兩態共享 selectedDate；pane 切換用純條件渲染（外層 AdminPage 已有 key=tab 動畫，不再疊動畫）。
// 草稿優先：新團單在記憶體編輯，填好按儲存才落地（杜絕空白團單）。
// 編輯器以 key（new 或 group.id）強制 remount，故 draft 以 initialGroup 初始化即可。
// 跨頁導向 props（AdminPage 餵入、消費後回呼清空）：
//   pendingPreassign：未來日訂位的「指派桌位（預配）」→ 切到該日排位地圖 + 自動進預配模式
//   pendingGroupOpen：訂位頁團體卡點擊 → 切到該日 + 開團單詳情
// pane='seat'（當日排位，2026-10-30）：月曆點日期直接進來——左邊當天全部訂位、右邊該場次桌況圖、同畫面排桌。
//   訂位頁日曆也用同一個 DaySeatingPanel（嵌在 BookingsView 裡，返回回訂位頁日曆）。
export default function PlanningView({ onGoToday, onMoveTable, pendingPreassign, onPreassignConsumed, pendingGroupOpen, onGroupOpenConsumed }) {
  const {
    groupReservations, agencies, guides, tables, bookings, settings,
    reserveGroupTables, removeGroupReservation, addAgency, addGuide,
    createAndReserveGroup, purgeBlankGroups,
  } = useBooking()
  const toast = useToast()
  const { can } = useAuth()
  // 寫入入口的前端權限門（唯讀角色 kitchen 一個都沒有；manager／host／floor 的既有能力不變）：
  //   新增散客＝booking.create｜新增／複製團單＝唯讀角色不給（見下）｜編輯／改期團單＝group.update｜
  //   預先配桌／解除預配只改 booking＝booking.update（seatingPerms.booking）
  const canAddWalkin = !!can('booking.create')
  // 新增／複製團單：外場（無 group.create）歷來看得到入口、由編輯器儲存時 can('group.create') 擋（見 GroupEditorStage），
  // 這個既有行為不動；只對「完全唯讀」角色（kitchen）整個拿掉入口。
  const canCreateGroup = !isReadOnlyRole(can)
  const canEditGroup = !!can('group.update')
  const canPreassign = seatingPerms(can).booking

  const today = todayStr()
  const [pane, setPane] = useState('day') // day=月曆+當日總覽 | seat=當日排位 | map=排位地圖全寬
  const [selectedDate, setSelectedDate] = useState(today)
  const [monthCursor, setMonthCursor] = useState(() => {
    const d = new Date(today + 'T00:00:00')
    return { year: d.getFullYear(), month: d.getMonth() }
  })
  const [editorGroup, setEditorGroup] = useState(null) // 傳給編輯器的初始資料（既有團複本 或 空白範本）
  const [editorIsNew, setEditorIsNew] = useState(false)
  const [rescheduleFrom, setRescheduleFrom] = useState(null) // 改期進入編輯器時的原日期（顯示橫幅 + 起始頁=圈桌）
  const [reschedulingGroup, setReschedulingGroup] = useState(null) // 改期 modal 對象（null=關閉）
  const [detailGroupId, setDetailGroupId] = useState(null) // 詳情頁顯示的團單 id（live 查找）
  const [sheetOpen, setSheetOpen] = useState(false)
  const [showAddWalkin, setShowAddWalkin] = useState(false) // 規劃頁快速新增散客
  const [mapAssign, setMapAssign] = useState(null) // { bookingId, seatingId }：跳排位地圖並自動進預配模式
  const [mapFocus, setMapFocus] = useState(null) // { tableNumbers, seatingId, agencyName, batchLabel }：時間軸點團 → 跳地圖白圈標示
  // 排位地圖的「場次 / 樓層」放在這層：pane 切回當日總覽再回地圖時不會被重置成第一場次 1F
  // （SlotMapPanel 走條件渲染會 remount；以前每次回來都得重選晚餐場次、2F，體感就是「卡卡的」）。
  const [mapSeatingId, setMapSeatingId] = useState('')
  const [mapFloor, setMapFloor] = useState('1F')
  const [detailBookingId, setDetailBookingId] = useState(null) // 散客訂位詳情（當日總覽散客列點擊）

  // map 態的前一日/後一日：同步月曆游標，回 day 態時月曆停在正確的月份
  const shiftDay = (delta) => {
    const next = formatDate(addDays(new Date(selectedDate + 'T00:00:00'), delta))
    setSelectedDate(next)
    const d = new Date(next + 'T00:00:00')
    setMonthCursor(prev => (prev.year === d.getFullYear() && prev.month === d.getMonth())
      ? prev : { year: d.getFullYear(), month: d.getMonth() })
  }

  // 首次進入清除既有殘留空白團單（草稿優先改版前的舊資料），每裝置一次。
  // ⚠️ 刪除團單需要 group.delete；外場沒有這個權限，硬跑會讓 deletedIds 進入推送
  // → 後端「任一集合越權即整包 403」→ 該裝置整個 session 同步全死（且這是進分頁就自動跑的）。
  // 沒權限時直接跳過，且**不設旗標**，留給之後有權限的帳號在這台裝置補做。
  useEffect(() => {
    if (localStorage.getItem(PURGE_FLAG) === '1') return
    if (!can('group.delete')) return
    const n = purgeBlankGroups()
    localStorage.setItem(PURGE_FLAG, '1')
    if (n) toast.info(`已清除 ${n} 筆未完成的空白團單`)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 同步 selectedDate + 月曆游標到指定日期（跨頁導向共用）
  const jumpToDate = (date) => {
    if (!date) return
    setSelectedDate(date)
    const d = new Date(date + 'T00:00:00')
    setMonthCursor(prev => (prev.year === d.getFullYear() && prev.month === d.getMonth())
      ? prev : { year: d.getFullYear(), month: d.getMonth() })
  }

  // 跨頁：未來日訂位預配 → 該日排位地圖 + 自動進預配模式（重用 mapAssign → SlotMapPanel assignRequest）
  useEffect(() => {
    if (!pendingPreassign) return
    const b = pendingPreassign
    setEditorGroup(null); setEditorIsNew(false)
    setDetailGroupId(null)
    jumpToDate(b.date)
    setMapAssign({ bookingId: b.id, seatingId: seatingForSlot(settings, b.timeSlot)?.id || null })
    setPane('map')
    onPreassignConsumed?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingPreassign?.id])

  // 月曆點日期 → 直接進「當日排位」（不再停在當日總覽、也不用再切排位地圖）
  const openDaySeating = (date) => {
    jumpToDate(date)
    setPane('seat')
  }

  // 跨頁：訂位頁團體卡 → 該日 + 團單詳情
  useEffect(() => {
    if (!pendingGroupOpen) return
    setEditorGroup(null); setEditorIsNew(false)
    jumpToDate(pendingGroupOpen.date)
    setPane('day')
    setDetailGroupId(pendingGroupOpen.groupId || null)
    onGroupOpenConsumed?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingGroupOpen?.groupId])

  const slots = useMemo(
    () => generateTimeSlots(settings.openTime, settings.closeTime, settings.slotInterval),
    [settings],
  )
  const totalSeats = useMemo(() => totalActiveSeats(tables), [tables])

  const dayGroups = useMemo(
    () => groupReservations
      .filter(g => g.date === selectedDate)
      .sort((a, b) => (a.agencyName || '').localeCompare(b.agencyName || '')),
    [groupReservations, selectedDate],
  )

  // 月曆：整月團體彙總（只吃 groups+tables，不碰 bookings）
  const monthSummary = useMemo(
    () => summarizeGroupMonth(groupReservations, tables, monthCursor.year, monthCursor.month, settings),
    [groupReservations, tables, monthCursor, settings],
  )

  // 月曆散客量小字：summarizeGroupMonth 刻意不掃 bookings（O(groups) 設計），
  // 散客統計在容器層補一個 O(bookings) 的 useMemo，不動 utils
  const walkinByDate = useMemo(() => {
    const prefix = `${monthCursor.year}-${String(monthCursor.month + 1).padStart(2, '0')}-`
    const map = {}
    ;(bookings || []).forEach(b => {
      if (!b.date?.startsWith(prefix)) return
      if (CAPACITY_EXCLUDED_STATUSES.includes(b.status)) return
      const e = map[b.date] || (map[b.date] = { count: 0, guests: 0 })
      e.count += 1
      e.guests += Number(b.guests) || 0
    })
    return map
  }, [bookings, monthCursor])

  // 當日總覽：抵達時間軸 / 備餐重點 / 警示 / 各場次容量（吃 bookings 做散客×團客合併）
  const daySummary = useMemo(
    () => buildGroupDaySummary({ groupReservations, bookings, tables, date: selectedDate, settings }),
    [groupReservations, bookings, tables, selectedDate, settings],
  )

  // === 轉場 ===
  // 點團卡 → 詳情頁（唯讀確認 + 回傳單）；要改內容由詳情頁的「編輯」進精靈。
  const openExisting = (id) => {
    if (!groupReservations.some(x => x.id === id)) return
    setDetailGroupId(id)
  }

  // 詳情頁 live 查找：被刪 / 雲端同步移除時自動退回主控台
  const detailGroup = useMemo(
    () => detailGroupId ? groupReservations.find(g => g.id === detailGroupId) || null : null,
    [groupReservations, detailGroupId],
  )
  useEffect(() => {
    if (detailGroupId && !detailGroup && !editorGroup) setDetailGroupId(null)
  }, [detailGroupId, detailGroup, editorGroup])

  const openEditorFromDetail = () => {
    if (!detailGroup || !canEditGroup) return
    setRescheduleFrom(null)
    setEditorGroup(detailGroup)
    setEditorIsNew(false)
  }

  // 「📅 改期」第一步：開改期 modal（選新日期）。
  const openReschedule = () => {
    if (detailGroup && canEditGroup) setReschedulingGroup(detailGroup)
  }
  // 改期第二步：選定新日期 → 把整團（清空圈桌、保留同 id）交給編輯器在新日重新圈桌。
  // 草稿優先：此處不落地，儲存才經 reserveGroupTables 原子搬移。跳到新日、直接進圈桌頁。
  const confirmReschedule = (newDate) => {
    const src = reschedulingGroup
    if (!src || !newDate) return
    const draft = groupReservationService.buildRescheduleDraft(src, newDate)
    setReschedulingGroup(null)
    setDetailGroupId(null)
    setRescheduleFrom(src.date)
    jumpToDate(newDate)
    setEditorGroup(draft)
    setEditorIsNew(false)
  }

  // 當日總覽散客列「→ 配桌」：跳排位地圖該場次並自動進預配模式
  const goAssignWalkin = (booking) => {
    if (!canPreassign) return
    const sid = seatingForSlot(settings, booking.timeSlot)?.id
    if (!sid) return toast.error('此時段未對應任何場次，無法在地圖配桌（請先到設定調整場次）')
    setDetailBookingId(null)
    setMapAssign({ bookingId: booking.id, seatingId: sid })
    setPane('map')
  }

  // 散客列的桌號 pill / 詳情表「在地圖標示」：跳排位地圖該場次，在這筆訂位的桌（含併桌）畫白圈
  const focusWalkinOnMap = (booking) => {
    const nums = [booking.assignedTableId, ...(Array.isArray(booking.extraTableIds) ? booking.extraTableIds : [])]
      .filter(Boolean).map(String)
    if (!nums.length) return
    setDetailBookingId(null)
    setMapAssign(null)
    setMapFocus({
      tableNumbers: nums,
      seatingId: seatingForSlot(settings, booking.timeSlot)?.id || null,
      kind: 'walkin',
      agencyName: booking.name || '散客',
      batchLabel: `${guestsLabel(booking)} · ${booking.timeSlot || ''}`,
    })
    setPane('map')
  }

  // 抵達時間軸點某團某梯次 → 跳排位地圖該場次，並在這團的桌位畫白圈標示「坐這邊」
  const focusBatchOnMap = (row) => {
    const nums = row?.batch?.tableNumbers || row?.tableNumbers || []
    if (!nums.length) return
    setMapAssign(null)
    setMapFocus({
      tableNumbers: nums,
      seatingId: seatingForSlot(settings, row.timeSlot || row.batch?.timeSlot)?.id || null,
      agencyName: row.group?.agencyName || '',
      batchLabel: row.batch?.label || '',
    })
    setPane('map')
  }

  // seatingId 可選：由當日總覽的「某場次 ＋新增團單」帶入，預先鎖定主梯次的場次（= 場次.start）。
  // 注意 Hero 的純「新增團單」按鈕會把事件物件當參數傳入，故先正規化成字串或 null。
  const openNewDraft = (seatingId) => {
    if (!canCreateGroup) return
    const sid = typeof seatingId === 'string' ? seatingId : null
    const seating = sid ? (settings.seatings || []).find(s => s.id === sid) : null
    const firstBatchId = 'BT' + Date.now().toString(36)
    setEditorGroup({
      date: selectedDate,
      schemaVersion: groupReservationService.GROUP_SCHEMA_VERSION,
      agencyId: null, agencyName: '', guideId: null, guideName: '', guidePhone: '',
      batches: [{ id: firstBatchId, label: '第一梯', timeSlot: seating?.start || slots[0] || '11:00', tableNumbers: [], guests: 0, note: '' }],
      counts: { total: 0, vegetarian: 0, child: 0, mobility: 0, wheelchair: 0 },
      allergyText: '', tableSideNeeds: '', busInfo: '', notes: '', spend: 0,
      status: 'planned',
    })
    setRescheduleFrom(null)
    setEditorIsNew(true)
  }

  // 複製團單為新草稿（清空桌號，須重新圈桌）。
  const duplicateGroupToDraft = (sourceId, targetDate) => {
    if (!canCreateGroup) return
    const src = groupReservations.find(g => g.id === sourceId)
    if (!src) return
    const target = targetDate || selectedDate
    const draft = groupReservationService.cloneGroupForDuplicate(src, { date: target })
    if (target !== selectedDate) setSelectedDate(target)
    setRescheduleFrom(null)
    setEditorGroup(draft)
    setEditorIsNew(true)
    toast.info('已複製為新團單草稿，請重新圈桌後儲存')
  }

  // 編輯器返回：只清編輯器——從詳情進編輯時自然落回詳情頁；新增草稿（無詳情）回當日總覽。
  const closeEditor = () => { setEditorGroup(null); setEditorIsNew(false); setRescheduleFrom(null) }
  // 儲存後（新增與編輯一致）：進詳情頁，立即可印回傳單傳給導遊。
  // 新增團單可在編輯器內改日期：存檔後把月曆與當日總覽跟到團單實際日期。
  const handleSaved = (id, savedDate) => {
    closeEditor()
    if (savedDate && savedDate !== selectedDate) jumpToDate(savedDate)
    setDetailGroupId(id || null)
  }
  const handleDeleted = () => {
    closeEditor()
    setDetailGroupId(null)
  }

  // 換畫面（總覽⇄地圖⇄團單詳情⇄編輯器）就捲回頂端：捲到很下面再切頁，新畫面才不會停在半路。
  const screenKey = editorGroup ? `editor:${editorIsNew ? 'new' : editorGroup.id}` : detailGroup ? `detail:${detailGroup.id}` : `pane:${pane}`
  const rootRef = useScrollToTopOn(screenKey)

  // 編輯精靈整頁接管（與既有 stage==='editor' 行為一致）。
  if (editorGroup) {
    return (
      <div ref={rootRef}>
      <GroupEditorStage
        key={editorIsNew ? 'new' : editorGroup.id}
        initialGroup={editorGroup}
        isNew={editorIsNew}
        date={editorGroup.date}
        rescheduleFrom={rescheduleFrom}
        slots={slots}
        tables={tables}
        settings={settings}
        bookings={bookings}
        agencies={agencies}
        guides={guides}
        groupReservations={groupReservations}
        onBack={closeEditor}
        onSaved={handleSaved}
        onDeleted={handleDeleted}
        reserveExisting={reserveGroupTables}
        createGroup={createAndReserveGroup}
        removeGroup={removeGroupReservation}
        addAgency={addAgency}
        addGuide={addGuide}
      />
      </div>
    )
  }

  // 團單詳情頁（唯讀確認 + 回傳單）整頁接管
  if (detailGroup) {
    return (
      // lg:h-full：詳情頁 lg↑ 是左右兩欄、撐滿內容區高度（左欄內捲、地圖固定），見 GroupDetailStage
      <div ref={rootRef} className="lg:h-full">
        <GroupDetailStage
          group={detailGroup}
          tables={tables}
          settings={settings}
          onBack={() => setDetailGroupId(null)}
          onEdit={canEditGroup ? openEditorFromDetail : undefined}
          onReschedule={canEditGroup ? openReschedule : undefined}
        />
        <GroupRescheduleModal
          open={!!reschedulingGroup}
          group={reschedulingGroup}
          onClose={() => setReschedulingGroup(null)}
          onConfirm={confirmReschedule}
        />
      </div>
    )
  }

  // 規劃視圖分頁（當日總覽／當日排位／排位地圖）。排位地圖本版保留（團體流程仍在用），下一版評估下架。
  const paneSwitch = (
    <SegmentedControl options={[{ key: 'day', label: '當日總覽' }, { key: 'seat', label: '當日排位' }, { key: 'map', label: '排位地圖' }]} value={pane} onChange={setPane} ariaLabel="規劃視圖" />
  )

  // 當日總覽 lg↑＝一面式（頁面捲動第 3 批）：整頁不捲，左月曆、右當日內容各自在欄內捲動。
  // 高度鏈：AdminPage 內容區（flex-1 min-h-0）→ 這層 lg:h-full flex-col → 兩欄 grid（flex-1 min-h-0）→ 欄內 overflow-y-auto。
  // 只套在 day 態（seat／map 維持原本的版面）；lg 以下（直向 iPad、手機）維持整頁捲動。不加固定高、不加 transform。
  const dayFill = pane === 'day'
  return (
    <div ref={rootRef} className={dayFill ? 'space-y-3 lg:space-y-0 lg:h-full lg:min-h-0 lg:flex lg:flex-col lg:gap-3' : 'space-y-3'}>
      {/* 視圖切換 +（map 態）精簡日期列。
          sticky：手機上當日總覽很長，捲到下面要切地圖／換日不必先捲回頂端。 */}
      {/* 當日排位自帶一列控制（日期／場次），這列收起來把垂直空間讓給地圖；
          同一顆分頁（paneSwitch）改放進排位控制列最前面——「當日總覽」一下就切得回去 */}
      {/* 不渲染而不是 display:none：space-y-3 會替 display:none 的第一個子元素照算下一個的 margin-top，
          當日排位頂端白白多 12px（頁面捲動檢查：1180×820 整頁溢出 32px 的一部分） */}
      {pane !== 'seat' && (
      <div className="sticky top-0 z-20 py-1.5 bg-chicken-cream flex items-center gap-2 flex-wrap">
        {/* 頁名與視圖分頁同一列（桌機不再有獨立標題列，見 layout/PageTitle） */}
        <PageTitle className="mr-1">規劃</PageTitle>
        {/* 分段控制（segmented control）：灰底槽 + 白色浮起的選中段，與 iPadOS 一致 */}
        {paneSwitch}
        {pane === 'map' && (
          <div className="flex items-center gap-1">
            <button type="button" onClick={() => shiftDay(-1)} aria-label="前一日" className="tap w-8 h-8 rounded-lg bg-white border border-chicken-brown/15 text-chicken-brown flex items-center justify-center"><Icon name="chevronLeft" size={14} strokeWidth={2.2} /></button>
            <span className="inline-flex items-center gap-1.5 h-8 rounded-lg bg-white border border-chicken-brown/10 px-3 text-[13px] font-semibold text-chicken-brown tabular-nums">
              {dayLabel(selectedDate)}{settings?.closures?.closedDates?.includes(selectedDate) ? ' · 公休' : ''}
            </span>
            <button type="button" onClick={() => shiftDay(1)} aria-label="後一日" className="tap w-8 h-8 rounded-lg bg-white border border-chicken-brown/15 text-chicken-brown flex items-center justify-center"><Icon name="chevronRight" size={14} strokeWidth={2.2} /></button>
          </div>
        )}
        {pane === 'day' && (
          <div className="ml-auto flex items-center gap-1.5">
            {canAddWalkin && (
              <button type="button" onClick={() => setShowAddWalkin(true)}
                className="tap inline-flex items-center gap-1 h-9 px-3 rounded-[9px] bg-white border border-chicken-brown/15 text-[13px] font-semibold text-chicken-brown">
                <Icon name="plus" size={15} strokeWidth={2.2} /><span>新增散客</span>
              </button>
            )}
            {canCreateGroup && (
              <button type="button" onClick={() => openNewDraft()}
                className="tap inline-flex items-center gap-1 h-9 px-3 rounded-[9px] bg-chicken-red text-white text-[13px] font-semibold shadow-sm">
                <Icon name="plus" size={15} strokeWidth={2.2} /><span>新增團單</span>
              </button>
            )}
          </div>
        )}
      </div>
      )}

      {pane === 'day' ? (
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(340px,380px)] lg:grid-rows-[minmax(0,1fr)] gap-3 items-start lg:items-stretch lg:flex-1 lg:min-h-0">
          <div data-testid="plan-day-calendar" className="lg:min-h-0 lg:overflow-y-auto lg:overscroll-y-contain">
          <GroupCalendar
            value={selectedDate}
            onSelect={setSelectedDate}
            onOpenDay={openDaySeating}
            cursor={monthCursor}
            onCursorChange={setMonthCursor}
            monthSummary={monthSummary}
            settings={settings}
            totalSeats={totalSeats}
            walkinByDate={walkinByDate}
          />
          </div>
          <div data-testid="plan-day-panel" className="lg:min-h-0 lg:overflow-y-auto lg:overscroll-y-contain lg:pr-1 lg:pb-2">
          <GroupDayPanel
            date={selectedDate}
            daySummary={daySummary}
            dayGroups={dayGroups}
            isToday={selectedDate === today}
            onSelectGroup={openExisting}
            onNewGroup={canCreateGroup ? openNewDraft : undefined}
            onDuplicate={canCreateGroup ? duplicateGroupToDraft : undefined}
            onGoToday={onGoToday}
            onPrintSheet={() => setSheetOpen(true)}
            onOpenMap={() => setPane('map')}
            onAssignWalkin={canPreassign ? goAssignWalkin : undefined}
            onOpenWalkin={(b) => setDetailBookingId(b.id)}
            onFocusTable={focusWalkinOnMap}
            onFocusBatch={focusBatchOnMap}
          />
          </div>
        </div>
      ) : pane === 'seat' ? (
        <DaySeatingPanel
          date={selectedDate}
          onShiftDay={shiftDay}
          headerStart={<><PageTitle className="mr-1">規劃</PageTitle>{paneSwitch}</>}
          onOpenGroup={openExisting}
          onMoveTable={onMoveTable}
          onAddBooking={canAddWalkin ? () => setShowAddWalkin(true) : undefined}
          seatingId={mapSeatingId}
          onSeatingChange={setMapSeatingId}
          floor={mapFloor}
          onFloorChange={setMapFloor}
        />
      ) : (
        <SlotMapPanel
          date={selectedDate}
          seatingId={mapSeatingId}
          onSeatingChange={setMapSeatingId}
          floor={mapFloor}
          onFloorChange={setMapFloor}
          assignRequest={mapAssign}
          onAssignHandled={() => setMapAssign(null)}
          focusRequest={mapFocus}
          onFocusHandled={() => setMapFocus(null)}
        />
      )}

      {/* 散客訂位詳情（當日總覽散客列點擊）：配桌 → 跳地圖預配；在地圖標示 → 跳地圖白圈 */}
      <BookingDetailSheet
        bookingId={pane === 'day' ? detailBookingId : null}
        onClose={() => setDetailBookingId(null)}
        onAssign={canPreassign ? goAssignWalkin : undefined}
        onFocusTable={focusWalkinOnMap}
      />

      {sheetOpen && (
        <GroupDaySheet
          date={selectedDate}
          daySummary={daySummary}
          groups={dayGroups}
          store={settings}
          onClose={() => setSheetOpen(false)}
        />
      )}

      {/* 快速新增散客（日期鎖定當日；建立後即現於當日散客名單） */}
      <AddWalkinModal open={showAddWalkin && canAddWalkin} date={selectedDate} onClose={() => setShowAddWalkin(false)} />
    </div>
  )
}
