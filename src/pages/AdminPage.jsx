import { BookingReassignContext } from '../contexts/BookingReassignContext'
import { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'react'
import { useSearchParams } from 'react-router-dom'
import Header from '../components/layout/Header'
import SidebarNav from '../components/layout/SidebarNav'
import BottomNav from '../components/layout/BottomNav'
import OperationsView from '../components/admin/OperationsView'
import PlanningView from '../components/admin/planning/PlanningView'
import BookingsView from '../components/admin/BookingsView'
import RosterView from '../components/admin/roster/RosterView'
import SettingsView, { ADMIN_ACTION_BAR_SLOT } from '../components/admin/SettingsView'
import { useAuth } from '../contexts/AuthContext'
import { useBooking } from '../contexts/BookingContext'
import { useToast } from '../components/ui/Toast'
import { todayStr } from '../utils/timeSlots'
import { useNewVersion } from '../hooks/useNewVersion'
import { useAdminAppManifest } from '../hooks/useAppManifest'
import { resolveAdminTab } from '../utils/landingTab'
import SyncAlertBar from '../components/layout/SyncAlertBar'
import SyncStatusPill from '../components/layout/SyncStatusPill'
import { isPhoneLayout } from '../utils/phoneLayout'
import { isAlertBaselineReady, diffNewConfirmed, confirmedIdSet, buildNewBookingAlerts, wasCreatedHere, mergeSeenIds } from '../utils/newBookingAlerts'

const TABS = [
  { key: 'ops',       label: '現場',  icon: 'ops', subtitle: '即時桌況 · 候位 · 今日團體', badgeKey: 'ops' },
  { key: 'planning',  label: '規劃',  icon: 'planning', subtitle: '月曆 · 當日總覽 · 排位地圖 · 團體預排' },
  { key: 'bookings',  label: '訂位',  icon: 'bookings', subtitle: '散客 · 今日 · 日曆 · 新增',   badgeKey: 'bookings' },
  { key: 'roster',    label: '名冊',  icon: 'roster', subtitle: '顧客檔 · VIP · 旅行社 · 導遊' },
  { key: 'settings',  label: '設定',  icon: 'settings', subtitle: '營業時段 · 桌位 · 帳號' },
]

const VALID_TABS = TABS.map(t => t.key)

export default function AdminPage() {
  // URL 作為分頁的單一真實來源：重整/上一頁/下一頁/書籤皆能還原（?tab=settings&section=...）。
  // tab 為衍生值（非另存 state），故無雙向同步 useEffect、無迴圈。
  const [searchParams, setSearchParams] = useSearchParams()
  const { user, usingFirebase, can } = useAuth()
  const rawTab = searchParams.get('tab')
  // 沒指定分頁時依角色落點（外場／領位→現場，其他→訂位），見 utils/landingTab
  const tab = resolveAdminTab(rawTab, user?.role, VALID_TABS)
  // useCallback：底下的跨頁 handler（指派桌 / 開團單）會一路傳進 React.memo 化的訂位卡，
  // 參考穩定才能讓卡片在清單重繪時真的跳過。
  const setTab = useCallback((next) => setSearchParams(prev => {
    const p = new URLSearchParams(prev)
    p.set('tab', next)
    if (next !== 'settings') { p.delete('section'); p.delete('block') } // 離開設定頁時清掉殘留的分類／區塊參數
    return p
  }), [setSearchParams]) // push（非 replace）→ 瀏覽器上一頁/下一頁可用
  // pendingAssign：訂位列表「指派桌」按鈕觸發；OperationsView 接收後進入指派模式
  // （候位入座已是現場頁內互動，無需跨頁機制）
  const contentRef = useRef(null)
  const [taskSource, setTaskSource] = useState(null)
  const returnScroll = useRef(null)
  const rememberTaskSource = useCallback(() => setTaskSource({ tab, search: searchParams.toString(), scrollTop: contentRef.current?.scrollTop || 0 }), [tab, searchParams])
  const returnToTaskSource = useCallback(() => {
    if (!taskSource) return
    returnScroll.current = taskSource.scrollTop
    setSearchParams(new URLSearchParams(taskSource.search))
    setTaskSource(null)
  }, [taskSource, setSearchParams])
  useLayoutEffect(() => {
    if (!contentRef.current) return
    if (tab !== 'ops' && returnScroll.current != null) { contentRef.current.scrollTop = returnScroll.current; returnScroll.current = null }
    // 手機：現場頁也跟其他分頁共用這個捲動容器，切頁要回頂端（iPad 現場頁不捲，行為不動）
    else if (isPhoneLayout()) contentRef.current.scrollTop = 0
  }, [tab])
  const [pendingAssign, setPendingAssign] = useState(null)
  // pendingMove：訂位卡／詳情／新增後 toast 的「改桌」→ 現場頁 move 模式（比照 pendingAssign 的跨頁機制）。
  // 帶 seq：同一筆訂位連按兩次改桌（中間取消過）也要能再觸發。
  const [pendingMove, setPendingMove] = useState(null)
  // pendingPlanAssign：未來日訂位的「指派桌位（預配）」→ 規劃頁排位地圖預配模式
  // （現場頁只呈現今天即時桌況，未來日在那裡指派是錯誤脈絡）
  const [pendingPlanAssign, setPendingPlanAssign] = useState(null)
  // pendingGroupOpen：訂位頁團體卡點擊 → 規劃頁該團單詳情
  const [pendingGroupOpen, setPendingGroupOpen] = useState(null)
  // pendingRosterPhone：設定→No-show 查詢點「顧客檔」→ 名冊頁顧客子籤並 seed 該電話
  const [pendingRosterPhone, setPendingRosterPhone] = useState(null)
  // addPrefill：名冊「新增訂位」帶入的預填（電話/姓名），導到訂位頁新增子分頁
  const [addPrefill, setAddPrefill] = useState(null)
  const { bookings, waitlist, cloudStatus, hydrated } = useBooking()
  const toast = useToast()
  // 伺服器有新版本（這台還在跑舊程式）→ 頂端提示更新；平板喚醒時自動更新（見 useNewVersion）
  const { updateAvailable, reload: reloadApp } = useNewVersion()
  useAdminAppManifest() // 「加入主畫面」＝後台 App（開啟直接進 /admin）

  // === 新訂位偵測（推 toast）===
  // 口徑與「為什麼要壓數量」寫在 utils/newBookingAlerts；這裡只負責「何時開始比對」。
  const prevIdsRef = useRef(null)
  const armedRef = useRef(false)
  const ready = isAlertBaselineReady({ usingFirebase, cloudStatus, hydrated })
  useEffect(() => {
    // 偵測「任何日期」的新確認訂位（先前只看當天，會漏掉客人預訂未來日期的位）
    const ids = confirmedIdSet(bookings)
    // 🔴 開機期間（雲端首拉未完成）不斷把當下快照當基準、一則都不推。
    // 首個「備妥」的快照同樣只當基準——它就是登入時看到的全部既有訂位，不是剛進來的。
    if (!ready || !armedRef.current) {
      if (ready) armedRef.current = true
      prevIdsRef.current = ids
      return
    }
    // 本裝置剛建立的不通報（已有「已新增」確認 toast）；線上客人與其他裝置建立的照常通報
    buildNewBookingAlerts(diffNewConfirmed(prevIdsRef.current, bookings, { exclude: wasCreatedHere }), todayStr())
      .forEach(a => toast.info(a.message, { duration: a.duration }))
    // 累積基準：復原（已入座→待到）再出現的訂位不算新訂位，見 utils/newBookingAlerts.mergeSeenIds
    prevIdsRef.current = mergeSeenIds(prevIdsRef.current, bookings)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookings, ready])

  // === 計算 badge ===
  const badges = useMemo(() => {
    const today = todayStr()
    const todayBookings = bookings.filter(b => b.date === today && b.status !== 'cancelled')
    // 未指派的 confirmed 訂位
    const unassigned = todayBookings.filter(b => b.status === 'confirmed' && !b.assignedTableId).length
    // 即將到達（30 分內）且未指派的
    const upcomingUnassigned = todayBookings.filter(b => {
      if (b.status !== 'confirmed' || b.assignedTableId) return false
      if (!b.timeSlot) return false
      const [hh, mm] = b.timeSlot.split(':').map(Number)
      const slot = new Date()
      slot.setHours(hh, mm, 0, 0)
      const diffMin = (slot - Date.now()) / 60000
      return diffMin >= -10 && diffMin <= 30
    }).length
    // 候位中
    const waiting = waitlist.filter(w => w.status === 'waiting' || w.status === 'called').length
    return {
      bookings: unassigned,
      // 現場待辦 = 即將到達還沒排 + 候位中（明細由現場頁右側欄各籤 badge 拆解）
      ops: upcomingUnassigned + waiting,
    }
  }, [bookings, waitlist])

  const tabInfo = TABS.find(t => t.key === tab) || TABS[0]

  // 從 BookingsView 觸發「指派桌」：今天 → 現場頁即時指派；未來日 → 規劃頁排位地圖預配
  const handleAssignTable = useCallback((booking) => {
    if (!booking.date || booking.date === todayStr()) {
      rememberTaskSource()
      setPendingAssign(booking)
      setTab('ops')
    } else {
      setPendingPlanAssign(booking)
      setTab('planning')
    }
  }, [setTab, rememberTaskSource])
  const handleAssignDone = () => { setPendingAssign(null); returnToTaskSource() }

  // 「改桌」：只有今日待到的訂位會出現這顆鈕（useBookingActions.show.move），一律到現場頁地圖選桌
  const handleMoveTable = useCallback((booking) => {
    rememberTaskSource()
    setPendingMove({ booking, seq: Date.now() })
    setTab('ops')
  }, [setTab, rememberTaskSource])
  const handleMoveDone = () => { setPendingMove(null); returnToTaskSource() }
  // 改桌會同時寫 bookings 與 tables：沿用既有口徑（booking.update + table.update 都有才給入口；不新增權限字串）
  const canMoveTable = !!(can?.('booking.update') && can?.('table.update'))

  // 提示顯示期間可能已經改期、被另一台裝置排桌或取消。點擊才取最新資料。
  const reassignRef = useRef(null)
  useLayoutEffect(() => {
    reassignRef.current = updated => {
      const current = bookings.find(b => b.id === updated.id)
      if (!canMoveTable || !current || current.status !== 'confirmed' || current.assignedTableId ||
          current.date !== updated.date || current.timeSlot !== updated.timeSlot || current.date < todayStr()) {
        toast.info('訂位狀態已變動，請重新查看訂位')
        return
      }
      handleAssignTable(current)
    }
    return () => { reassignRef.current = null }
  }, [bookings, canMoveTable, handleAssignTable, toast])
  const reassign = useCallback(updated => reassignRef.current?.(updated), [])

  // 訂位頁團體卡點擊 → 規劃頁開該團單詳情
  const handleOpenGroup = useCallback((group) => {
    setPendingGroupOpen({ groupId: group.id, date: group.date })
    setTab('planning')
  }, [setTab])

  // 設定→No-show 查詢點「顧客檔」→ 名冊頁帶入該電話
  const handleOpenCustomer = (phone) => {
    setPendingRosterPhone(phone)
    navTo('roster')
  }
  // 名冊 →「新增訂位」：帶入顧客電話/姓名，切到訂位頁（BookingsView 收到 openAdd 跳「新增」子分頁）。
  // 現場頁「＋ 新增今日訂位」改成左欄原地的內嵌面板（ops/QuickReservePanel），不再走這條；
  // 面板上的「其他日期」連結仍走這條（帶上面板已填的姓名／電話／來源），訂明天以後用完整表單。
  // opts.source：只有現場面板會帶（面板上選的來源）；名冊傳的是顧客檔，其 source 欄位語意不同，不能拿來用。
  const openAddBooking = (c, opts = {}) => {
    setAddPrefill({ phone: c?.phone || '', name: c?.name || '', source: opts.source || 'phone', seq: Date.now() })
    setTab('bookings')
  }
  // 導覽切頁：離開訂位頁時清掉預填，避免下次再進訂位頁又自動跳到「新增」
  const navTo = (t) => { setTaskSource(null); if (t !== 'bookings') setAddPrefill(null); setTab(t) }

  return (
    <div className="lg-canvas h-[100dvh] overflow-hidden flex">
      {/* 桌面版側邊導航 */}
      <SidebarNav tabs={TABS} active={tab} onChange={navTo} badges={badges} />

      {/* 主區 */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        {/* 手機版頂部 Header */}
        {/* 手機橫向（short）把標題列收掉：只有頁名與登入者、沒有操作，高度全留給內容（頁名看底部導覽） */}
        <div className="lg:hidden short:hidden flex-shrink-0">
          <Header
            title="雞王管理後台"
            subtitle={tabInfo.label}
            right={
              <div className="flex items-center gap-3 min-w-0">
                {/* 常駐同步燈：lg 以下（iPad 直向、手機直向）沒有側欄，放頂欄登入者左邊；負邊距不撐高頂欄 */}
                <SyncStatusPill variant="header" />
                <div className="text-right text-xs min-w-0">
                  <div className="font-semibold text-chicken-brown truncate">{user?.displayName}</div>
                  <div className="text-chicken-brown/55">{user?.roleLabel}</div>
                </div>
              </div>
            }
          />
        </div>

        {/* 桌面版不再有獨立的頁面標題列（頁面捲動第 2 批，2026-10-31）。
            原本非現場頁頂端有一條 48px 標題列（頁名＋說明＋登入者），頁名與側欄選中項重複。
            現在：頁名坐進各頁子分頁籤那一列最前面（layout/PageTitle），登入者／角色移到側欄底部；
            現場頁早已不渲染這條（登入者接在現場頂列最右端），這次不動。 */}

        {/* 上下留白：現場頁維持 py-4（一面式版面已依此調好，不可動）；其他頁少了標題列後縮成 py-3，仍不貼邊 */}
        <main className={`flex-1 min-h-0 flex flex-col px-3 sm:px-6 ${tab === 'ops' ? 'py-4 phone:py-2' : 'py-3 short:py-1'} overflow-x-hidden max-w-[1600px] w-full mx-auto`}>
          {updateAvailable && (
            <div role="status" className="mb-3 flex flex-shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border-2 border-blue-300 bg-blue-50 px-4 py-2.5">
              <p className="text-sm font-bold text-blue-800">
                系統已有新版本，這台還在用舊版。請按「立即更新」（已存的資料不會遺失）。
              </p>
              <button type="button" onClick={reloadApp} className="btn-primary min-h-[44px] px-5">
                立即更新
              </button>
            </div>
          )}
          {usingFirebase && (
            <SyncAlertBar cloudStatus={cloudStatus} onView={() => setSearchParams({ tab: 'settings', section: 'data', block: 'firestore' })} />
          )}
          {!usingFirebase && (
            <div className="mb-4 flex-shrink-0 rounded-xl border-2 border-chicken-red bg-red-50 px-4 py-3">
              <p className="text-sm font-black text-chicken-red">雲端同步未啟用</p>
              <p className="text-xs text-chicken-red/80 mt-1 leading-5">
                未偵測到 Firebase 設定（VITE_FIREBASE_*），系統以本機開發模式運行：資料只存在這台裝置、
                <b>不會上傳雲端、也不會與其他裝置同步</b>。若這是正式上線環境，請設定環境變數後重新部署。
              </p>
            </div>
          )}
          {/* 分頁切換不用 AnimatePresence mode="wait"（v11 exit 回呼遺失 bug，詳見 BookingPage） */}
          {/* 現場分頁＝一面式（不整頁捲動，捲動只發生在右側欄內）；其他分頁＝內容內部捲動、側邊欄固定。
              手機條件（phone:）現場頁改成內容區整頁捲（方向 A）；iPad 橫向不受影響。 */}
          <BookingReassignContext.Provider value={canMoveTable ? reassign : null}>
          <div ref={contentRef} data-testid="admin-content" className={`animate-soft-enter flex-1 min-h-0 ${tab === 'ops' ? 'flex flex-col overflow-hidden phone:block phone:overflow-y-auto phone:overscroll-y-contain' : 'overflow-y-auto overscroll-y-contain'}`}>
              {tab === 'ops' && (
                <OperationsView
                  pendingAssign={pendingAssign}
                  onAssignDone={handleAssignDone}
                  pendingMove={pendingMove}
                  onMoveDone={handleMoveDone}
                  onMoveConsumed={() => setPendingMove(null)}
                  onAddBooking={(c) => openAddBooking(c ? { phone: c.phone, name: c.name } : null, { source: c?.source })}
                />
              )}
              {tab === 'planning' && (
                <PlanningView
                  onGoToday={() => setTab('ops')}
                  onMoveTable={canMoveTable ? handleMoveTable : null}
                  pendingPreassign={pendingPlanAssign}
                  onPreassignConsumed={() => setPendingPlanAssign(null)}
                  pendingGroupOpen={pendingGroupOpen}
                  onGroupOpenConsumed={() => setPendingGroupOpen(null)}
                />
              )}
              {(tab === 'bookings' || taskSource?.tab === 'bookings') && (
                <div hidden={tab !== 'bookings'} aria-hidden={tab !== 'bookings'} inert={tab !== 'bookings' ? '' : undefined} style={tab !== 'bookings' ? { display: 'none' } : undefined}>
                <BookingsView onAssignTable={handleAssignTable} onMoveTable={canMoveTable ? handleMoveTable : null} onOpenGroup={handleOpenGroup} openAdd={addPrefill} onGoOps={() => navTo('ops')} />
                </div>
              )}
              {tab === 'roster' && (
                <RosterView
                  pendingPhone={pendingRosterPhone}
                  onPendingConsumed={() => setPendingRosterPhone(null)}
                  onAddBooking={openAddBooking}
                  onGoPlanning={() => setTab('planning')}
                />
              )}
              {tab === 'settings' && <SettingsView onOpenCustomer={handleOpenCustomer} />}
          </div>
          </BookingReassignContext.Provider>
          {/* 頁面底部固定操作列插槽（例：設定頁「儲存全部變更」）：位於捲動容器之外、BottomNav 之上。
              不用捲動容器內的 position:sticky——iPad Safari 在 overflow 捲動容器內的 sticky 元素
              捲動後點擊熱區會停在舊位置，造成「看得到儲存鈕卻按不到」。 */}
          <div id={ADMIN_ACTION_BAR_SLOT} className="flex-shrink-0 empty:hidden pt-3" />
        </main>

        {/* 手機版底部導航 */}
        <BottomNav tabs={TABS} active={tab} onChange={navTo} badges={badges} />
      </div>
    </div>
  )
}
