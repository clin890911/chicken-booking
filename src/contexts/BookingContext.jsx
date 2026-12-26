import { createContext, useContext, useEffect, useState, useCallback, useRef, useMemo } from 'react'
import { PreferFloorContext } from './preferFloorContext'
import * as bookingService from '../services/bookingService'
import * as tableService from '../services/tableService'
import * as settingsService from '../services/settingsService'
import * as waitlistService from '../services/waitlistService'
import * as waitlistCommands from '../services/waitlistCommands'
import * as customerService from '../services/customerService'
import * as seatingService from '../services/seatingService'
import * as agencyService from '../services/agencyService'
import * as guideService from '../services/guideService'
import * as groupReservationService from '../services/groupReservationService'
import * as tg from '../services/telegramService'
import * as cloudData from '../services/cloudDataService'
import * as opsLogService from '../services/opsLogService'
import * as localStore from '../services/localStore'
import {
  computeOvertimeActions, computeDayRolloverActions,
  canRunSweeps, filterSweepActionsByPermission, deferUntilCloudPulled, isSweepSnapshotFresh,
} from '../utils/opsSweep'
import { statusFromPushResult, statusAfterPull, statusAfterError, statusAfterPushError, nextPushRetryState, isPushRetryDue, pushErrorKey, shouldDeferPushErrorToast, shouldAlertPersistDegraded, shouldCommitPullStatus, isPushDeferred, PUSH_DEFERRED_MESSAGE, tableStealToast } from '../utils/syncStatus'
import { reconcileList, reconcileValue } from '../utils/stableState'
import { todayStr } from '../utils/timeSlots'
import { markCreatedHere } from '../utils/newBookingAlerts'
import { withFriendlyErrors } from '../utils/seatErrorText'
import { useAuth } from './AuthContext'
import { useToast } from '../components/ui/Toast'
import { formatBookingTables } from '../utils/bookingTables'
import { describeClosureConflicts } from '../utils/closuresMerge'

const BookingContext = createContext(null)

// 通知不阻塞 UI（fire-and-forget），失敗只 console.warn
const safeNotify = (fn) => {
  try { fn()?.catch?.(e => console.warn('TG notify error:', e)) }
  catch (e) { console.warn('TG notify error:', e) }
}

// 計算桌位用餐時長（給 checkout/finalize 訊息用）
const minutesSeated = (table) => {
  if (!table?.seatedAt) return 0
  return Math.floor((Date.now() - new Date(table.seatedAt).getTime()) / 60000)
}

export function BookingProvider({ children }) {
  // 只有登入的員工才會啟動「全量雲端同步」。
  // 客人端（公開頁）一律不碰 admin 同步，避免把所有顧客個資灌進客人的瀏覽器，
  // 也避免未授權的全量讀寫（真正的把關在後端 requireStaff）。
  const { user, getToken, usingFirebase, can } = useAuth() || {}
  const isStaff = !!user
  const toast = useToast()
  const toastRef = useRef(toast)
  toastRef.current = toast
  // 節流：雲端推送失敗的 toast 最多每 8 秒一則，避免離線時連續操作洗版。
  const lastPushErrorToastRef = useRef(0)

  const [bookings, setBookings] = useState([])
  const [tables, setTables] = useState([])
  const [waitlist, setWaitlist] = useState([])
  const [customers, setCustomers] = useState([])
  const [agencies, setAgencies] = useState([])
  const [guides, setGuides] = useState([])
  const [groupReservations, setGroupReservations] = useState([])
  const [settings, setSettings] = useState(settingsService.getSettings())
  const [cloudStatus, setCloudStatus] = useState({ state: 'idle', lastSyncAt: null, error: '' })
  // 🔴 驗收回饋：cloudDataService.persistSyncState 寫入 localStorage 失敗時會靜默退化回
  // 修復前的行為（同步基準線只在本分頁存活），且完全沒有畫面提示。用輪詢把這個模組層級旗標
  // 帶進畫面（見下方 effect），SettingsView 據此顯示明確警示，不再是只有 console.error。
  const [localPersistDegraded, setLocalPersistDegraded] = useState(false)
  // 降級的真正原因（配額已滿＋已用量／私密模式），給警示列與 toast 顯示。
  const [localPersistMessage, setLocalPersistMessage] = useState('')
  // 旗標「上一次輪詢看到的值」——只在 false→true 的瞬間主動跳 toast（見下方 effect 與
  // utils/syncStatus.shouldAlertPersistDegraded），避免每 4 秒轟炸。
  const localPersistDegradedRef = useRef(false)
  const syncTimerRef = useRef(null)
  const isStaffRef = useRef(isStaff)
  isStaffRef.current = isStaff
  // can() 走 ref：runSweeps 是 useCallback + setInterval 長期持有，不想因權限函式的
  // 參考變動而重建。無 AuthProvider 的測試環境會是 undefined，屆時視為不設限（維持既有行為）。
  const canRef = useRef(can)
  canRef.current = can
  const usingFirebaseRef = useRef(usingFirebase)
  usingFirebaseRef.current = usingFirebase

  // 把員工 ID Token 提供者注入 cloudDataService（admin 端點需要 Bearer token）。
  useEffect(() => {
    cloudData.setAuthTokenProvider(getToken || null)
    return () => cloudData.setAuthTokenProvider(null)
  }, [getToken])

  // refresh：從 localStorage 重讀全部集合。
  // ★ 內容沒變就沿用舊參考（reconcileList / reconcileValue，見 utils/stableState）：
  //   這支每 5 秒隨雲端輪詢跑一次，若每次都塞新陣列進 state，所有 useMemo（容量引擎、
  //   當日總覽、排位地圖佔位）與 React.memo 全部失效，整棵後台每 5 秒重繪——
  //   店主回報「訂位／規劃頁常常卡卡的」主因之一。
  const refresh = useCallback(() => {
    const byId = (x) => x.id
    setBookings(prev => reconcileList(prev, bookingService.listAll(), byId))
    setTables(prev => reconcileList(prev, tableService.listAll(), t => t.number))
    setWaitlist(prev => reconcileList(prev, waitlistService.listAll(), byId))
    setCustomers(prev => reconcileList(prev, customerService.listAll(), c => c.phone))
    setAgencies(prev => reconcileList(prev, agencyService.listAll(), byId))
    setGuides(prev => reconcileList(prev, guideService.listAll(), byId))
    setGroupReservations(prev => reconcileList(prev, groupReservationService.listAll(), byId))
    setSettings(prev => reconcileValue(prev, settingsService.getSettings()))
  }, [])

  // 本 session 是否已成功從雲端拉過一次（候位換日結號的前提，見 runSweeps）。
  // 🔴 必須在拉取成功處直接設，不可由 cloudStatus.state === 'synced' 推導：
  // 部分推送被拒後狀態會黏在 'rejected'（拉取不得清除），推導會讓該裝置永遠不結號。
  const cloudPulledRef = useRef(false)
  // 最近一次「拉取成功」的時間戳（掃除前的快照新鮮度閘門，見 utils/opsSweep.isSweepSnapshotFresh）。
  const lastPullOkAtRef = useRef(0)
  // pullCloud 定義在 syncCloudSoon 之前，用 ref 取得後者（首拉開閘後要主動推一次）。
  const syncCloudSoonRef = useRef(null)
  // 上一次推送失敗（網路／逾時／5xx／候位 409）、本機變更還沒上雲：拉取成功（＝連線恢復）且退避時間到了
  // 就主動補推，不必等店員下一個動作。null＝不補推；{ failures, nextAt }＝退避中（政策見 utils/syncStatus
  // 的 nextPushRetryState：5→10→30→60 秒、其他 4xx 不補推）。推送成功（含部分被拒）就歸零；
  // 被拒的部分不靠這裡重送（避免每 5 秒重送＋警示洗版）。
  const pushRetryRef = useRef(null)
  // 自動補推與店員操作觸發的推送要分開：自動補推遇到「同一種錯誤」不重跳 toast（lastPushErrorKeyRef）。
  const userPushPendingRef = useRef(false)
  const lastPushErrorKeyRef = useRef(null)
  // 推送失敗的共用記帳：更新退避狀態，回傳這次要不要跳錯誤 toast。
  const notePushFailure = (err, auto) => {
    pushRetryRef.current = nextPushRetryState(pushRetryRef.current, err, Date.now())
    // 暫時性錯誤第一次先不跳（交給 5 秒後的自動補推），也不記錯誤鍵——否則第 2 次（自動補推）
    // 會被當成「同一種錯誤重複」而永遠不跳。見 utils/syncStatus.shouldDeferPushErrorToast。
    if (shouldDeferPushErrorToast(err, pushRetryRef.current)) return false
    const key = pushErrorKey(err)
    const repeat = auto && key === lastPushErrorKeyRef.current
    lastPushErrorKeyRef.current = key
    return !repeat
  }
  const notePushSuccess = () => { pushRetryRef.current = null; lastPushErrorKeyRef.current = null }
  // 推送序列化：同一時間只跑一個 pushChangedData（逾時最長 20 秒）。推送進行中時拉取不觸發補推、
  // 節流推送改為排隊（pushQueuedRef），進行中的那個有結果（成功或失敗）後再補送一次；flushCloudNow 等它跑完。
  const pushInFlightRef = useRef(null)   // 進行中的推送 Promise
  const pushQueuedRef = useRef(false)
  const runPushExclusive = async () => {
    const p = cloudData.pushChangedData()
    pushInFlightRef.current = p
    try {
      return await p
    } finally {
      pushInFlightRef.current = null
      if (pushQueuedRef.current) {
        pushQueuedRef.current = false
        // 排隊的推送若是店員操作觸發，userPushPendingRef 仍保留 true（排隊時沒消耗），toast 語意不變。
        syncCloudSoonRef.current?.({ auto: true })
      }
    }
  }

  const pullCloud = useCallback(async () => {
    try {
      const data = await cloudData.pullCloudData()
      const gateWasOpen = cloudData.hasPulledCloud()
      const applied = cloudData.applyCloudSnapshot(data)
      if (applied?.stale) return
      if(applied?.operationalConflictsResolved) toastRef.current?.warning?.('另一台已變更桌位或訂位，本機舊帶位／清桌操作未套用；請確認最新桌況。布局與備註草稿保留。')
      cloudPulledRef.current = true
      lastPullOkAtRef.current = Date.now()
      refresh()
      // 這次拉取打開了推送閘門（這台裝置第一次成功拉到雲端）：首拉前在這台建立、被閘門擋下的
      // 資料（訂位／候位…）現在才推得上去——主動推一次，不要等店員下一個動作。沒有待推資料時
      // pushChangedData 回 skipped、不發請求。
      // 上次推送失敗：連線恢復了就補推（沒有待推資料時同樣回 skipped、不發請求）。
      // 這次拉取解掉了候位 409 衝突：之前每個動作都帶著衝突候位吃 409、退避被推到 30–60 秒，
      // 現在其他集合推得上去了——退避歸零、立刻補推一次。
      if (applied?.waitlistConflictsResolved > 0) pushRetryRef.current = { failures: 0, nextAt: 0 }
      // 搶桌 409 自癒：被搶的桌已改採雲端、被擠掉的訂位已退回待到（提示已在推送失敗時跳過）——同樣退避歸零、立刻補推。
      if (applied?.tableStealsResolved?.length) pushRetryRef.current = { failures: 0, nextAt: 0 }
      // 推送進行中不觸發補推（不疊推送），等它有結果、下一次拉取再判斷。
      if (!gateWasOpen || (!pushInFlightRef.current && isPushRetryDue(pushRetryRef.current, Date.now()))) {
        syncCloudSoonRef.current?.({ auto: true })
      }
      // 狀態轉移規則見 utils/syncStatus——拉取成功**不得**清掉 'rejected'。
      // 狀態沒變時不每 5 秒換一次物件（shouldCommitPullStatus）：避免整個後台跟著重繪。
      setCloudStatus(s => {
        const next = statusAfterPull(s, new Date().toISOString())
        return shouldCommitPullStatus(s, next) ? next : s
      })
      return data
    } catch (err) {
      setCloudStatus(s => statusAfterError(s, err.message, 'cloud-sync-failed'))
      return null
    }
  }, [refresh])

  const syncCloudSoon = useCallback((opts) => {
    if (!isStaffRef.current) return // 非員工不推送
    // 店員操作觸發的推送（無參數呼叫）蓋過同一節流窗內的自動補推：那一輪的失敗照常跳 toast。
    if (opts?.auto !== true) userPushPendingRef.current = true
    window.clearTimeout(syncTimerRef.current)
    syncTimerRef.current = window.setTimeout(async () => {
      if (pushInFlightRef.current) { pushQueuedRef.current = true; return }   // 不重疊：等進行中的推送有結果再送
      const auto = !userPushPendingRef.current
      userPushPendingRef.current = false
      try {
        const r = await runPushExclusive()
        // 首拉閘門未開：資料留在本機，首拉成功後由 pullCloud 主動補推。不是成功也不是失敗，狀態不動。
        if (isPushDeferred(r)) return
        notePushSuccess()
        setCloudStatus(statusFromPushResult(r, new Date().toISOString()))
        // 休店／關閉三方合併：別台同時存的日期已 rebase 進本機 settings，畫面跟上；同日衝突提示一次。
        if (r?.closuresMerge) {
          refresh()
          const conflictMsg = describeClosureConflicts(r.closuresMerge.conflicts)
          if (conflictMsg) toastRef.current?.warning?.(conflictMsg)
        }
        if (r?.rejected) {
          const now = Date.now()
          if (now - lastPushErrorToastRef.current > 8000) {
            lastPushErrorToastRef.current = now
            toastRef.current?.warning?.(`部分變更未能上雲：${r.rejectedMessage || '權限不足'}。其餘已同步，詳見設定頁同步狀態`, { duration: 15000 })
          }
        }
      } catch (err) {
        const shouldToast = notePushFailure(err, auto)
        setCloudStatus(s => statusAfterPushError(s, err.message, 'cloud-push-failed'))
        // 搶桌 409：專用提示（哪一桌、哪一組要重新帶位），不跳「請檢查 Wi‑Fi」；立刻拉一次雲端讓本機改採雲端桌況。
        const steal = tableStealToast(err)
        if (steal) {
          if (shouldToast) {
            lastPushErrorToastRef.current = Date.now()
            const t = toastRef.current
            if (t?.show) t.show(steal.message, { type: steal.type, duration: steal.duration })
            else t?.error?.(steal.message)
          }
          pullCloud()
          return
        }
        // F-D：把推送失敗主動回饋給觸發操作的店員，避免「以為存檔成功、實際沒上雲」。
        // 自動補推遇到同一種錯誤不重跳（退避期間同一種錯誤最多一次）。
        const now = Date.now()
        if (shouldToast && now - lastPushErrorToastRef.current > 8000) {
          lastPushErrorToastRef.current = now
          // 候位 409 衝突：下一次拉取會把衝突那幾筆改以雲端為準、其餘變更隨後補推（見 cloudDataService）。
          if (err?.waitlistConflict) toastRef.current?.warning?.('候位狀態與另一台衝突，稍後自動以雲端為準，請確認候位清單')
          else toastRef.current?.error?.('雲端同步失敗（已自動重試仍未成功），變更已存在這台平板，網路恢復後會自動補送；若持續出現請檢查 Wi‑Fi')
        }
      }
    }, 250)
  }, [refresh, pullCloud])
  syncCloudSoonRef.current = syncCloudSoon

  // 立即把本機變更推上雲端並回報「雲端是否真的寫入成功」。供「儲存」等主動操作 await：
  // 不走 250ms 節流（避免存完馬上關頁而推送從未送出），並以後端真實結果（含 403 等原因）回報，
  // 讓呼叫端能顯示誠實的成功/失敗，而非只憑本機 localStorage 就宣告成功。
  const flushCloudNow = useCallback(async () => {
    if (!isStaffRef.current) return { ok: false, error: 'not-staff' }
    // 首拉閘門未開：這台還沒成功拉過雲端，推送一律延後。要誠實回報「沒上雲」（不可回 ok），
    // 也不動同步狀態（不顯示成同步中／已同步／失敗）。取得雲端資料後：本機訂位／候位等會補送；
    // 桌位與設定以雲端為準，首拉前的修改不會保留（呼叫端據 deferred 顯示對應文案）。
    if (!cloudData.hasPulledCloud()) return { ok: false, deferred: true, error: PUSH_DEFERRED_MESSAGE }
    window.clearTimeout(syncTimerRef.current) // 取消待送的節流推送，改為立即送出
    setCloudStatus(s => ({ ...s, state: 'syncing' }))
    try {
      // 已有推送在跑：等它有結果再送（不重疊）；這次推送會把全部待推變更一併帶上。
      while (pushInFlightRef.current) await pushInFlightRef.current.catch(() => {})
      const r = await runPushExclusive()
      if (isPushDeferred(r)) return { ok: false, deferred: true, error: PUSH_DEFERRED_MESSAGE }
      notePushSuccess()
      setCloudStatus(statusFromPushResult(r, new Date().toISOString()))
      // 休店／關閉三方合併：別台同時存的日期已 rebase 進本機 settings → 畫面跟上；衝突交給呼叫端提示。
      if (r?.closuresMerge) refresh()
      const closureConflicts = Array.isArray(r?.closuresMerge?.conflicts) ? r.closuresMerge.conflicts : []
      // 有被拒的部分就不算成功——呼叫端（例如「儲存」）必須據此顯示誠實的失敗訊息，
      // 而不是本機存好就宣告成功。
      if (r?.rejected) return { ok: false, error: r.rejectedMessage || '部分變更因權限不足未能上雲', rejected: r.rejected, closureConflicts }
      return { ok: true, skipped: !!r?.skipped, closureConflicts }
    } catch (err) {
      notePushFailure(err, false)   // 呼叫端自己顯示失敗訊息，這裡只記退避狀態
      setCloudStatus(s => statusAfterPushError(s, err.message, 'cloud-push-failed'))
      // 搶桌 409：回傳店員看得懂的文案（哪一桌、哪一組要重新帶位），並立刻拉雲端自癒。
      if (err?.tableStealConflict) { pullCloud(); return { ok: false, error: err.tableStealMessage || err.message, tableSteals: err.tableSteals } }
      // 不套入座店員文案（seatErrorText）：flushCloudNow 是設定頁、佈局頁「儲存」在用，入座句子放在那裡會牛頭不對馬嘴。
      return { ok: false, error: err.message || 'cloud-push-failed' }
    }
  }, [refresh, pullCloud])

  // hydrated：本機資料已灌入 state（本機模式的「資料備妥」訊號）。
  // 用途見 utils/newBookingAlerts——掛載當下 bookings 還是 []，把它當基準會讓首次
  // refresh 的既有訂位全被誤判成「剛進來的新訂位」而洗版。
  const [hydrated, setHydrated] = useState(false)
  useEffect(() => { refresh(); setHydrated(true) }, [refresh])

  // ── 現場自動清檯（sweep）編排 ──
  // 規則計算在 utils/opsSweep（純函式）、執行在 seatingService.executeSweepActions（前置重驗、冪等）。
  // 防重複：跨分頁 45 秒節流戳記 + 換日掃除每裝置每日 marker + action 前置條件重驗。
  const sweepActionMsg = (a) => {
    if (a.type === 'finalize-booking') return `${a.tableNumber} 用餐 ${a.minutes} 分未清桌，已自動釋出`
    if (a.type === 'checkout-group-table') return `團體桌 ${a.tableNumber} 用餐 ${a.minutes} 分，已自動離席待清`
    if (a.type === 'clear-table') return `${a.tableNumber} ${a.reason === 'stale-day' ? '昨日殘留桌況' : '孤兒用餐狀態'}，已自動清為空桌`
    if (a.type === 'complete-booking') return `昨日訂位 ${a.bookingId} 已自動標記完成`
    if (a.type === 'complete-group') return `昨日已到店團體已自動整團結案`
    if (a.type === 'mark-noshow-auto') return `昨日未到訂位 ${a.bookingId} 已自動標記 No-show（不計罰則）`
    if (a.type === 'leave-waitlist-auto') return `昨日未結候位 #${a.queueNumber ?? '?'} ${a.name ? a.name + ' ' : ''}已自動結為已離開`
    return a.type
  }

  const runSweeps = useCallback((opts = {}) => {
    if (!isStaffRef.current) return
    // 🔴 掃除是**自動**跑的（首拉後 force 一次、之後每 60 秒），會改寫本機 tables/bookings。
    // 無寫入權的角色（例如 kitchen）若照跑，等於使用者什麼都沒做、裝置就自己把整個
    // session 的同步毒殺掉。政策與理由見 utils/opsSweep 的權限區塊。
    const permit = canRef.current
    if (!canRunSweeps(permit)) return
    const nowMs = Date.now()
    // 🔴 Firebase 模式：本機快照超過 10 秒沒被雲端刷新（喚醒、離線開機）就整輪不跑——換日／超時掃除
    // 都會清桌，基於舊快照會把別台剛帶位的組清掉。放在寫節流戳記之前：被擋的這輪不吃掉 45 秒節流，
    // 下一次拉取成功後的那一輪照常跑。回傳 false 讓開機 fallback 知道這次沒跑。
    if (!isSweepSnapshotFresh({ usingFirebase: usingFirebaseRef.current, lastPullOkAt: lastPullOkAtRef.current, now: nowMs })) return false
    // 掃除時間戳走 localStore：配額滿時改存記憶體，不可讓 setItem 丟錯中斷超時釋桌／換日掃除。
    const last = Number(localStore.getItem('chicken_ops_sweep_at') || 0)
    if (!opts.force && nowMs - last < 45000) return // 跨分頁節流
    localStore.setItem('chicken_ops_sweep_at', String(nowMs))

    const settings = settingsService.getSettings()
    const today = todayStr()
    const state = {
      tables: tableService.listAll(),
      bookings: bookingService.listAll(),
      groupReservations: groupReservationService.listAll(),
      waitlist: waitlistService.listAll().filter(w=>!w.serverManaged),
    }
    let doneCount = 0

    // 換日掃除：每裝置每日一次（跨午夜開著的分頁也會在 interval 中觸發）
    if (settings.dayRolloverEnabled !== false && localStore.getItem('chicken_ops_day_sweep_v1') !== today) {
      // complete-group 會寫 groupReservations（需 group.update）、leave-waitlist-auto 會寫
      // waitlist（需 waitlist.update）：濾掉無權的，其餘照常。
      const wanted = computeDayRolloverActions({ ...state, settings, today })
      // 候位結號要等本 session 首拉雲端成功才做（離線快照可能把別台已入座的號結掉），被延後也不記 marker。
      const allowed = filterSweepActionsByPermission(deferUntilCloudPulled(wanted, cloudPulledRef.current), permit)
      const done = seatingService.executeSweepActions(allowed)
      // 只有「這台把該做的都做完了」才記今日已掃。若因權限濾掉了東西就不記，
      // 留給之後在這台登入、且有權限的帳號補做——與 PlanningView 的 PURGE_FLAG 同一套語義。
      // 因尚未拉雲而延後的 action 同理：不記，拉雲成功後下一輪（≤60 秒）補做。
      if (allowed.length === wanted.length) localStore.setItem('chicken_ops_day_sweep_v1', today)
      if (done.length) {
        done.forEach(a => opsLogService.append({ kind: 'day-rollover', ...a, message: sweepActionMsg(a) }))
        doneCount += done.length
        toastRef.current?.info?.(`換日掃除：已自動清理 ${done.length} 筆昨日殘留（詳見現場提示列）`)
      }
    }

    // 超時釋桌（預設 5 小時：高概率忘記按清桌）
    // 同樣套權限過濾：目前超時的三種 action 都只寫 tables/bookings、濾了等於 no-op，
    // 但不留這個不對稱——日後新增會寫別的集合的 action 時才不會只有換日那邊守住。
    const overtime = filterSweepActionsByPermission(computeOvertimeActions({ tables: state.tables, settings, now: nowMs }), permit)
    // 復原快照要在執行前拍（自動釋出會清掉 currentBookingId／seatedAt，事後查不回是誰坐哪桌）
    const overtimeSnaps = seatingService.autoReleaseSnapshots(overtime)
    const done = seatingService.executeSweepActions(overtime)
    if (done.length) {
      done.forEach(a => opsLogService.append({ kind: 'auto-release', ...a, message: sweepActionMsg(a) }))
      doneCount += done.length
      const hrs = Math.round((Number(settings.autoReleaseAfterMin) || 300) / 6) / 10
      // D7：寫清楚哪桌、誰，並給「復原」——客人其實還在（包場、聊很久）時，桌不會被默默排給下一組。
      // 只呈現與復原掛接：判定邏輯（computeOvertimeActions／executeSweepActions）不變。
      const doneKey = (a) => `${a.type}:${a.tableNumber}`
      const doneSet = new Set(done.map(doneKey))
      const snaps = overtimeSnaps.filter(sn => doneSet.has(doneKey(sn)))
      const who = (sn) => `${sn.tableNumber}${sn.name ? ` ${sn.name}` : ''}`
      const others = done.length - snaps.length
      const head = snaps.length
        ? `${snaps.map(who).join('、')}${others > 0 ? ` 等 ${done.length} 桌` : ''}用餐超過 ${hrs} 小時，已自動釋出`
        : `${done.length} 桌用餐逾 ${hrs} 小時，已自動處理（疑似忘記清桌，詳見現場提示列）`
      const undoAll = () => {
        const restored = []
        const failed = []
        snaps.forEach(sn => {
          const u = seatingService.undoAutoRelease(sn)
          if (u?.ok) {
            restored.push(sn.tableNumber)
            opsLogService.append({ kind: 'auto-release-undo', tableNumber: sn.tableNumber, bookingId: sn.bookingId || null, message: `${who(sn)} 自動釋出已復原（重新計時）` })
          } else failed.push(u?.error || `${sn.tableNumber} 未復原`)
        })
        if (restored.length) { refresh(); syncCloudSoon() }
        if (restored.length) toastRef.current?.success?.(`已復原：${restored.join('、')} 回到用餐中（重新計時）${failed.length ? `；${failed.join('；')}` : ''}`)
        else toastRef.current?.error?.(`復原失敗：${failed.join('；') || '未知錯誤'}`)
      }
      if (snaps.length && toastRef.current?.action) {
        const label = `復原釋出 ${snaps.map(sn => sn.tableNumber).join('、')}`
        toastRef.current.action(head, { label, onClick: undoAll }, { type: 'warning', duration: 20000 })
      } else {
        toastRef.current?.warning?.(head, { duration: 15000 })
      }
    }

    if (doneCount) { refresh(); syncCloudSoon() }
  }, [refresh, syncCloudSoon])

  const runSweepsRef = useRef(runSweeps)
  runSweepsRef.current = runSweeps

  // 觸發點：(a) 首拉雲端成功後（避免用過期本機快照誤殺另一台裝置今天的桌）；
  // 本機模式（未設 Firebase）無此風險、20 秒 fallback 給離線情境；(b) 每 60 秒（先換日再超時）。
  const bootSweepDoneRef = useRef(false)
  useEffect(() => {
    if (!usingFirebase) cloudPulledRef.current = true // 本機模式沒有雲端可拉，視為已拉
  }, [usingFirebase])
  useEffect(() => {
    if (!isStaff) return
    if (!bootSweepDoneRef.current && (cloudStatus.state === 'synced' || !usingFirebase)) {
      bootSweepDoneRef.current = true
      runSweepsRef.current({ force: true })
    }
  }, [isStaff, cloudStatus.state, usingFirebase])
  useEffect(() => {
    if (!isStaff) return
    const fallback = window.setTimeout(() => {
      if (!bootSweepDoneRef.current) {
        // Firebase 模式且還沒拉到雲端（離線開機）：runSweeps 會因快照不新鮮回 false、什麼都不清；
        // 此時不吃掉開機那一輪，等首次拉取成功（cloudStatus → synced）時再 force 跑。
        bootSweepDoneRef.current = runSweepsRef.current({ force: true }) !== false
      }
    }, 20000)
    const id = window.setInterval(() => { runSweepsRef.current() }, 60000)
    return () => { window.clearTimeout(fallback); window.clearInterval(id) }
  }, [isStaff])

  useEffect(() => {
    // 客人端（未登入）不啟動全量同步：只用本機資料，避免他人個資外洩。
    if (!isStaff) {
      setCloudStatus({ state: 'idle', lastSyncAt: null, error: '' })
      return
    }
    let cancelled = false
    async function bootCloud() {
      setCloudStatus(s => ({ ...s, state: 'syncing' }))
      // 開機第一個網路動作就是拉取：雲端是唯一真相。
      // 🔴 已退役：migrateLocalToCloudOnce / migrateTableLayoutOnce / migrateTableDimsOnce。
      // 三支都是 2026-05／06 的一次性遷移（正式環境早已完成），卻在「全新裝置」（空 localStorage
      // → tableService 種出廠桌、settings 讀到出廠值）上把出廠佈局／設定以 merge-upsert 推上雲端，
      // 蓋掉店家排好的桌位與設定。不可加回任何「拉取之前就推送」的步驟（推送另有 cloudDataService
      // 的首拉閘門兜底）。見 tests/integration/freshDeviceCloudPush.test.jsx。
      if (!cancelled) await pullCloud()
    }
    bootCloud()
    const id = window.setInterval(() => { pullCloud() }, 5000)
    // 分頁回前景 / 網路恢復時立即補抓，避免鎖屏或斷線造成的同步空窗。
    const onVisible = () => { if (document.visibilityState === 'visible') pullCloud() }
    const onOnline = () => { pullCloud() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onOnline)
    return () => {
      cancelled = true
      window.clearInterval(id)
      window.clearTimeout(syncTimerRef.current)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', onOnline)
    }
  }, [pullCloud, isStaff])

  useEffect(() => {
    const onStorage = (e) => {
      if (!e.key) return
      if (e.key.startsWith('chicken_')) refresh()
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [refresh])

  // 輪詢 cloudDataService 的「同步基準線落地失敗」旗標（見 cloudDataService.persistSyncState）。
  // 不掛在 usingFirebase 之下：這是純 localStorage 容量/隱私模式的問題，本機模式一樣會中。
  // 用輪詢而不是逐一在每個呼叫點回傳這個旗標，是因為會寫入同步基準線的路徑太多（pullCloud／
  // syncCloudSoon／flushCloudNow／discardRejectedChanges…），輪詢比逐一改寫呼叫點簡單可靠。
  //
  // 🔴 驗收回饋第三輪：店主日常幾乎都停在現場頁，很少主動點進設定頁看 SettingsView 的靜態
  // 警示列——若故障發生在現場操作當下，他可能好幾天都看不到那條警示，直到真的弄丟佈局。
  // 這裡在旗標 false→true 的當下主動跳一次 toast（沿用既有的 toastRef.current?.error?.(...)
  // 模式，見上面 syncCloudSoon 的推送失敗提示），不論店主目前在哪個分頁都看得到；
  // SettingsView 的靜態列保留，當作「之後想確認還在不在」的可查詢入口，兩者互補。
  useEffect(() => {
    if (!isStaff) { setLocalPersistDegraded(false); setLocalPersistMessage(''); localPersistDegradedRef.current = false; return }
    const check = () => {
      const degraded = cloudData.isSyncPersistDegraded()
      const message = degraded ? localStore.describeLocalPersistIssue(cloudData.getLocalPersistIssue?.() || { cause: 'unknown' }) : ''
      if (shouldAlertPersistDegraded(localPersistDegradedRef.current, degraded)) {
        toastRef.current?.error?.(message || '本機儲存寫入失敗，資料可能在重新整理後遺失，請聯絡技術支援')
      }
      localPersistDegradedRef.current = degraded
      setLocalPersistDegraded(degraded)
      setLocalPersistMessage(message)
    }
    check()
    const id = window.setInterval(check, 4000)
    return () => window.clearInterval(id)
  }, [isStaff])

  // ============ 訂位動作 ============
  const addBooking = (data) => {
    const b = bookingService.create(data)
    markCreatedHere(b?.id)   // 本裝置建立的不再跳「📋 新訂位」提醒（見 utils/newBookingAlerts）
    refresh()
    syncCloudSoon()
    safeNotify(() => tg.notifyBookingCreated(b))
    return b
  }
  // 員工後台編輯訂位：結構性變更（日期/時段/人數）會自動解除並釋放原桌，避免孤兒 reserved 桌。
  const updateBooking = (id, patch) => {
    const b = bookingService.updateByStaff(id, patch)
    refresh()
    syncCloudSoon()
    safeNotify(() => tg.notifyBookingUpdated(b, patch))
    return b
  }
  const cycleStatus = (id) => {
    const b = bookingService.cycleStatus(id)
    refresh()
    syncCloudSoon()
    return b
  }
  const setStatus = (id, status) => {
    const b = bookingService.setStatus(id, status)
    refresh()
    syncCloudSoon()
    if (b && status === 'noshow') safeNotify(() => tg.notifyBookingNoShow(b))
    return b
  }
  // 手動標 No-show：booking → noshow（罰則照記）＋釋出本訂位鎖住的 reserved 桌（見 seatingService.markNoshow）。
  // 回傳值是復原快照，復原時原封帶回 undoMarkBookingNoshow（桌已清掉，事後查不回）。
  const markBookingNoshow = (bookingId) => {
    const r = seatingService.markNoshow(bookingId)
    if (r?.ok) {
      refresh()
      syncCloudSoon()
      if (r.booking) safeNotify(() => tg.notifyBookingNoShow(r.booking))
    }
    return r
  }
  const undoMarkBookingNoshow = (bookingId, snapshot) => {
    const r = seatingService.undoMarkNoshow(bookingId, snapshot)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }

  // ============ 桌位動作 ============
  // toggle/setOutage 帶兩層守門（佔用 + 團體圈桌衝突）：失敗回 { ok:false, error }，
  // 由 UI 顯示原因，不寫入也不同步。
  const toggleTable = (number) => { const r = seatingService.toggleTableGuarded(number); if (r?.ok) { refresh(); syncCloudSoon() } return r }
  const setTableOutage = (number, outage) => { const r = seatingService.setTableOutageGuarded(number, outage); if (r?.ok) { refresh(); syncCloudSoon() } return r }
  const clearTableOutage = (number) => { const r = tableService.clearOutage(number); if (r?.ok) { refresh(); syncCloudSoon() } return r }
  const setTableStatus = (number, status, extra = {}) => { tableService.setStatus(number, status, extra); refresh(); syncCloudSoon() }
  const blockTable = (number, reason) => { tableService.blockTable(number, reason); refresh(); syncCloudSoon() }
  const unblockTable = (number) => { tableService.unblockTable(number); refresh(); syncCloudSoon() }
  const updateTablePosition = (number, pos) => { tableService.updatePosition(number, pos); refresh(); syncCloudSoon() }
  const bulkSaveTables = (list) => { const r = seatingService.bulkSaveTablesGuarded(list); if (r?.ok) { refresh(); syncCloudSoon() } return r }
  const addTable = (data) => { const t = tableService.addTable(data); refresh(); syncCloudSoon(); return t }
  const removeTable = (number) => { const r = tableService.removeTable(number); refresh(); syncCloudSoon(); return r }
  // 桌位佈局一次存檔：桌位走守門（佔用/團 hold 不准停用刪除），設施/分區/底圖寫進 settings.floorPlan。
  const saveFloorPlan = ({ tables: list, fixtures, zones, backgroundImages } = {}) => {
    if (Array.isArray(list)) {
      const r = seatingService.bulkSaveTablesGuarded(list)
      if (!r?.ok) return r
    }
    const fp = { ...(settings.floorPlan || {}) }
    if (fixtures !== undefined) fp.fixtures = fixtures
    if (zones !== undefined) fp.zones = zones
    if (backgroundImages !== undefined) fp.backgroundImages = backgroundImages
    const s = settingsService.saveSettings({ floorPlan: fp })
    setSettings(s)
    refresh()
    syncCloudSoon()
    return { ok: true }
  }

  // ============ 整合動作（含通知）============
  const assignBookingToTable = (bookingId, tableNumber) => {
    const r = seatingService.assignBookingToTable(bookingId, tableNumber)
    refresh()
    syncCloudSoon()
    if (r.ok) {
      const b = bookingService.getById(bookingId)
      if (b) safeNotify(() => tg.notifyBookingAssigned(b, tableNumber))
    }
    return r
  }
  // 散客大組多桌指派（併桌）：一筆 booking 佔多張桌（主桌 + extraTableIds）。
  const assignBookingTablesMulti = (bookingId, tableNumbers) => {
    const r = seatingService.assignBookingTablesMulti(bookingId, tableNumbers)
    refresh()
    syncCloudSoon()
    if (r.ok) {
      const b = bookingService.getById(bookingId)
      if (b) safeNotify(() => tg.notifyBookingAssigned(b, (r.tableNumbers || []).join(' + ')))
    }
    return r
  }
  const seatBooking = (bookingId) => {
    const r = seatingService.seatBooking(bookingId)
    if (r.ok) {
      refresh()
      syncCloudSoon()
      const b = bookingService.getById(bookingId)
      if (b) safeNotify(() => tg.notifyBookingArrived(b))
    }
    return r
  }
  // 預配大組到店：整組（主桌＋額外桌）都空才一起入座（見 seatingService.seatBookingAllTables）
  const seatBookingAllTables = (bookingId) => {
    const r = seatingService.seatBookingAllTables(bookingId)
    if (r.ok) {
      refresh()
      syncCloudSoon()
      const b = bookingService.getById(bookingId)
      if (b) safeNotify(() => tg.notifyBookingArrived(b))
    }
    return r
  }
  // 未配桌的訂位到店「選桌即入座」（指派＋入座一步，見 seatingService.assignAndSeatBooking）。
  // 通知只發一次「客人到了」（不另發「桌位已指派」：對店員群組而言這是一個動作）。
  const assignAndSeatBooking = (bookingId, tableNumbers) => {
    const r = seatingService.assignAndSeatBooking(bookingId, tableNumbers)
    refresh()
    syncCloudSoon()
    if (r.ok) {
      const b = bookingService.getById(bookingId)
      if (b) safeNotify(() => tg.notifyBookingArrived(b))
    }
    return r
  }
  // 四個「客人到了」入口共用的 5 秒復原（只倒仍由本筆持有或已空的桌，見 seatingService.undoSeatBooking）
  const undoSeatBooking = (snapshot) => {
    const r = seatingService.undoSeatBooking(snapshot)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }
  // 報到列預配入座的 5 秒復原：桌回空桌、訂位回待到且保留預配（見 seatingService.undoSeatPreassigned）
  const undoSeatPreassigned = (bookingId, tableNumber) => {
    const r = seatingService.undoSeatPreassigned(bookingId, tableNumber)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }
  // 用餐中改回待到（按錯「到了」、8 秒復原已過）與它自己的復原，見 seatingService.revertArrival
  const revertArrival = (bookingId) => {
    const r = seatingService.revertArrival(bookingId)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }
  const undoRevertArrival = (snapshot) => {
    const r = seatingService.undoRevertArrival(snapshot)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }
  // 恢復已取消的訂位：改回待到、未配桌（見 seatingService.restoreCancelledBooking）
  const restoreCancelledBooking = (bookingId) => {
    const r = seatingService.restoreCancelledBooking(bookingId)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }
  // 「一鍵釋出」復原：把整組桌（含併桌的額外桌）重新入座
  const reseatBookingTables = (bookingId) => {
    const r = seatingService.reseatBookingTables(bookingId)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }
  const checkoutBooking = (bookingId) => {
    // 取用餐分鐘需在 checkout 前計算（之後 seatedAt 會被清掉）
    const before = bookingService.getById(bookingId)
    const tbl = before?.assignedTableId ? tableService.getByNumber(before.assignedTableId) : null
    const min = minutesSeated(tbl)
    // 離席復原（D2）的快照：checkout 會清掉 seatedAt，只能在動手前拍
    const undo = seatingService.checkoutSnapshot(bookingId)
    const r = seatingService.checkoutBooking(bookingId)
    refresh()
    syncCloudSoon()
    if (r.ok && before) safeNotify(() => tg.notifyBookingCompleted(before, min))
    return r.ok ? { ...r, undo } : r
  }
  // 離席的復原：桌仍是本筆的待清桌（或已清成沒人用的空桌）才倒回用餐中（見 seatingService.undoCheckoutBooking）
  const undoCheckoutBooking = (snapshot) => {
    const r = seatingService.undoCheckoutBooking(snapshot)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }
  const finalizeBooking = (bookingId) => {
    const before = bookingService.getById(bookingId)
    const tbl = before?.assignedTableId ? tableService.getByNumber(before.assignedTableId) : null
    const min = minutesSeated(tbl)
    // 一鍵釋出復原快照：與離席同一支（checkoutSnapshot）——釋出會清掉 currentBookingId／seatedAt，只能動手前拍；
    // 復原走 undoCheckoutBooking（桌仍是空桌才倒回用餐中，被下一組用了就安全失敗）
    const undo = seatingService.checkoutSnapshot(bookingId)
    const r = seatingService.finalizeBooking(bookingId)
    refresh()
    syncCloudSoon()
    if (r.ok && before) safeNotify(() => tg.notifyBookingCompleted(before, min))
    return r.ok ? { ...r, undo } : r
  }
  const clearTable = (number) => { seatingService.clearTable(number); refresh(); syncCloudSoon() }
  const releaseCheckedOutTables = (bookingId) => { const r = seatingService.releaseCheckedOutTables(bookingId); if (r?.released?.length) { refresh(); syncCloudSoon() } return r }
  // 清桌完成的復原：只在桌仍是空桌時還原成待清桌（見 seatingService.undoClearTable）。
  // snapshot 必須是 clearTable 之前的 { bookingId, ref }——清桌已經把兩者清掉，事後查不回來。
  const undoClearTable = (number, snapshot) => {
    const r = seatingService.undoClearTable(number, snapshot)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }
  // 過時未到補登「已完成」：見 seatingService.completeWithoutSeating 註解——
  // 與 checkoutBooking/finalizeBooking 不同，這裡不假設訂位曾經真的入座過。
  const completeWithoutSeating = (bookingId) => {
    const r = seatingService.completeWithoutSeating(bookingId)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }
  // 上述動作的復原：booking 改回 confirmed，剛釋出的桌位若仍空則搶回 reserved。
  const undoCompleteWithoutSeating = (bookingId) => {
    const r = seatingService.undoCompleteWithoutSeating(bookingId)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }
  const cancelBooking = (bookingId) => {
    const before = bookingService.getById(bookingId)
    const r = seatingService.cancelBooking(bookingId)
    refresh()
    syncCloudSoon()
    if (r.ok && before) safeNotify(() => tg.notifyBookingCancelled(before))
    return r
  }
  // 取消訂位的復原：booking 狀態與桌位一起倒回（見 seatingService.undoCancelBooking）。
  // snapshot 必須是 cancelBooking 的回傳值（{ releasedTables, previousStatus }）——
  // 取消已經把桌號從 booking 上清掉了，事後查不回來。
  const undoCancelBooking = (bookingId, snapshot) => {
    const r = seatingService.undoCancelBooking(bookingId, snapshot)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }
  const walkInSeat = (tableNumber, guestData) => {
    const r = seatingService.walkInSeat(tableNumber, guestData)
    refresh()
    syncCloudSoon()
    if (r.ok) safeNotify(() => tg.notifyWalkInSeated(r.booking))
    return r
  }
  // 大組多桌入座（併桌）：一筆 booking 佔多張桌。
  const walkInSeatMulti = (tableNumbers, guestData) => {
    const r = seatingService.walkInSeatMulti(tableNumbers, guestData)
    refresh()
    syncCloudSoon()
    if (r.ok) safeNotify(() => tg.notifyWalkInSeated(r.booking))
    return r
  }
  // 散客帶位的短復原（A5）：有刪除權直接刪掉那筆、否則退回取消（見 seatingService.undoWalkInSeat）
  const undoWalkInSeat = (bookingId, opts) => {
    const r = seatingService.undoWalkInSeat(bookingId, opts)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }
  const replacePendingBookingTables = (bookingId, tableNumbers) => {
    const r = seatingService.replacePendingBookingTables(bookingId, tableNumbers)
    if (r.ok) { refresh(); syncCloudSoon() }
    return r
  }
  const replaceSeatedBookingTables = (bookingId, tableNumbers, opts) => {
    const before = bookingService.getById(bookingId)
    // 換桌復原（D1）快照：原桌的入座時間換桌後就查不回
    const undo = seatingService.seatedMoveSnapshot(bookingId)
    const r = seatingService.replaceSeatedBookingTables(bookingId, tableNumbers, opts)
    if (r.ok) {
      r.undo = undo
      refresh(); syncCloudSoon()
      if (before) safeNotify(() => tg.notifyTableMoved(r.booking, seatingService.bookingTableNumbers(before).join(' + '), r.tableNumbers.join(' + ')))
    }
    return r
  }
  const moveTable = (bookingId, newTableNumber) => {
    const before = bookingService.getById(bookingId)
    const fromTable = before ? formatBookingTables(before) : undefined
    const undo = before?.status === 'arrived' ? seatingService.seatedMoveSnapshot(bookingId) : null
    const r = seatingService.moveTable(bookingId, newTableNumber)
    if (r.ok && undo) r.undo = undo
    refresh()
    syncCloudSoon()
    if (r.ok && before) {
      const after = bookingService.getById(bookingId)
      safeNotify(() => tg.notifyTableMoved(after, fromTable, newTableNumber))
    }
    return r
  }
  // 已入座換桌的復原：原桌仍空（待清／空桌且沒人持有）才搶回（見 seatingService.undoSeatedMove）
  const undoSeatedMove = (snapshot, toTableNumbers) => {
    const r = seatingService.undoSeatedMove(snapshot, toTableNumbers)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }
  // opts（{ bookingId, date, timeSlot }）只給「建議／候選」用：帶了就排除依時段會撞桌的桌。
  const findSuitableTables = (partySize, opts) => seatingService.findSuitableTables(partySize, opts)
  const suggestTable = (partySize, opts) => seatingService.suggestTable(partySize, opts)
  const suggestTableCombo = (partySize, opts) => seatingService.suggestTableCombo(partySize, opts)
  // 鎖桌時機分流（capacity.lockKindFor）：今日訂位挑桌的建議／候選 → { kind:'hold'|'preassign', tables }
  const findReserveCandidates = (partySize, opts) => seatingService.findReserveCandidates(partySize, opts)
  // 預配型的可點選集合（桌子不必此刻空著，只要此刻的佔用不會延續進預配區間）
  const preassignableTables = (partySize, opts) => seatingService.preassignableTables(partySize, opts)

  // 統一座位地圖的「預先配桌」：僅在 booking 上記錄 assignedTableId（per-date），
  // ★ 不更動 live tables（currentBookingId/status），故未來日期預排不會誤佔今日現場桌況。
  // 到店當天仍走現場「指派桌」流程把實體桌設為 reserved/dining。
  // 快速連排與復原都要重讀本機正本，防止覆寫畫面尚未反映的報到、改桌或改單。
  const matchesQuickBooking = (fresh, expected) => fresh && ['confirmed', 'pending'].includes(fresh.status)
    && !fresh.extraTableIds?.length && !expected.extraTableIds?.length
    && ['id', 'updatedAt', 'operationalVersion', 'version', 'status', 'date', 'timeSlot', 'guests', 'assignedTableId']
      .every(k => fresh[k] === expected[k])
  const preassignBookingTable = (bookingId, tableNumber, expected) => {
    if (expected && (expected.assignedTableId || !matchesQuickBooking(bookingService.getById(bookingId), expected))) {
      refresh()
      return null
    }
    const b = bookingService.assignTable(bookingId, tableNumber)
    refresh()
    syncCloudSoon()
    return b
  }
  // 大組併桌的預先配桌：主桌 + 額外桌一起記在 booking（同樣不動 live tables）。
  const preassignBookingTables = (bookingId, tableNumbers) => { const b = bookingService.assignTables(bookingId, tableNumbers); refresh(); syncCloudSoon(); return b }
  const clearBookingPreassign = (bookingId, expected) => {
    if (expected) {
      const fresh = bookingService.getById(bookingId)
      const t = expected.assignedTableId && tableService.getByNumber(expected.assignedTableId)
      if (!matchesQuickBooking(fresh, expected) || !t || String(t.currentBookingId) === String(bookingId)) {
        refresh()
        return null
      }
    }
    const b = bookingService.unassignTable(bookingId)
    refresh()
    syncCloudSoon()
    return b
  }
  // 覆蓋預配後，把被覆蓋那筆的桌號解除（它仍持有的 reserved 桌一併釋出）。見 seatingService.releaseOverriddenAssignment。
  const releaseOverriddenAssignment = (bookingId) => {
    const r = seatingService.releaseOverriddenAssignment(bookingId)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }
  // 上一個動作的復原：把被解除的預配寫回（只在那筆仍未配桌時）。見 seatingService.restoreOverriddenAssignment。
  const restoreOverriddenAssignment = (snapshot) => {
    const r = seatingService.restoreOverriddenAssignment(snapshot)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }
  // 現場指派的復原（只清不搶）。見 seatingService.undoAssignBooking。
  const undoAssignBooking = (bookingId, tableNumber) => {
    const r = seatingService.undoAssignBooking(bookingId, tableNumber)
    if (r?.ok) { refresh(); syncCloudSoon() }
    return r
  }

  // ============ 候位動作 ============
  const waitlistOwner = user?.uid || user?.email || ''
  const waitlistStore = import.meta.env.VITE_FUNCTION_BASE_URL || 'chicken-booking-tw'
  const waitlistOwnerRef = useRef(waitlistOwner)
  waitlistOwnerRef.current = waitlistOwner
  const waitlistInFlightRef = useRef(new Map())
  const [pendingWaitlistCommands, setPendingWaitlistCommands] = useState([])
  const reloadWaitlistPending = useCallback(() => {
    try { setPendingWaitlistCommands(waitlistCommands.listPending(waitlistOwner, waitlistStore)) }
    catch (error) { toastRef.current.error(error.message) }
  }, [waitlistOwner, waitlistStore])
  const sendWaitlistEnvelope = async envelope => {
    if (envelope.owner !== waitlistOwnerRef.current || envelope.store !== waitlistStore) return { ok: false, error: '請使用原操作帳號確認候位' }
    const key = envelope.command.commandId
    if (waitlistInFlightRef.current.has(key)) return waitlistInFlightRef.current.get(key)
    const task = (async () => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return { ok: false, pending: true, error: '目前離線，操作尚未確認；請保留資料，恢復連線後確認原操作' }
      // A generic push that started before the command must finish first. While this command is running,
      // new generic pushes are gated and older pulls cannot apply their snapshots.
      cloudData.beginWaitlistCommand()
      try {
        if (pushInFlightRef.current) await pushInFlightRef.current.catch(() => {})
        const result = await cloudData.operationalRequest('adminWaitlistTransition', envelope.command)
        if (envelope.owner !== waitlistOwnerRef.current) return { ok: false, pending: true, error: '帳號已切換，請用原帳號確認操作結果' }
        cloudData.acceptWaitlistCommandResult(result)
        refresh()
        try { waitlistCommands.completeCommand(envelope) }
        catch (error) { toastRef.current.error('雲端已儲存，但裝置待確認記錄尚未清除；重試只會確認原操作。' + error.message) }
        return { ...result, ok: true, commandId: key, booking: result.bookings?.find(b => b.createdBy === 'waitlist'), tableNumbers: envelope.command.payload?.tableNumbers }
      } catch (error) {
        const rejected = waitlistCommands.isDefiniteRejection(error)
        if (rejected) {
          try { waitlistCommands.completeCommand(envelope) } catch (storageError) { toastRef.current.error(storageError.message) }
          // No local mutation preceded the request. Pull the complete latest queue/table/booking state.
          if (envelope.owner === waitlistOwnerRef.current) await pullCloud()
        }
        return { ok: false, pending: !rejected, error: waitlistCommands.commandError(error) }
      } finally { cloudData.endWaitlistCommand(); reloadWaitlistPending() }
    })()
    waitlistInFlightRef.current.set(key, task)
    try { return await task } finally { waitlistInFlightRef.current.delete(key) }
  }
  const runWaitlistCommand = async (action, id, payload, commandId) => {
    if (!can?.(action === 'create' ? 'waitlist.create' : 'waitlist.update')) return { ok: false, error: '此帳號沒有操作權限' }
    if (['seat', 'undo'].includes(action) && (!can?.('table.update') || !can?.('booking.create') || !can?.('booking.assign'))) return { ok: false, error: '此帳號沒有帶位權限' }
    try {
      const current = id ? waitlistService.getById(id) : null
      const envelope = waitlistCommands.prepareCommand({ owner: waitlistOwner, store: waitlistStore, action, id, expectedVersion: current?.queueVersion || 0, payload, commandId })
      reloadWaitlistPending()
      return await sendWaitlistEnvelope(envelope)
    } catch (error) { return { ok: false, error: error.message } }
  }
  const addWaitlist = data => runWaitlistCommand('create', null, data)
  const callWaitlist = id => runWaitlistCommand('call', id)
  const leaveWaitlist = id => runWaitlistCommand('leave', id)
  const skipWaitlist = (id, commandId) => runWaitlistCommand('skip', id, null, commandId)
  const returnWaitlist = (id, commandId) => runWaitlistCommand('return', id, null, commandId)
  const seatWaitlist = (id, tableNumber, options = {}) => runWaitlistCommand('seat', id, { tableNumbers: [String(tableNumber)], ...options })
  const seatWaitlistMulti = (id, tableNumbers, options = {}) => runWaitlistCommand('seat', id, { tableNumbers: tableNumbers.map(String), ...options })
  const undoWaitlistSeat = (id, seatCommandId) => runWaitlistCommand('undo', id, { seatCommandId })
  const retryWaitlistCommands = async () => {
    const entries = waitlistCommands.listPending(waitlistOwner, waitlistStore)
    for (const envelope of entries) {
      const result = await sendWaitlistEnvelope(envelope)
      if (!result.ok) toastRef.current.error(result.error)
      else toastRef.current.success(envelope.command.action === 'create' ? `已確認取號 #${result.item.queueNumber}` : '已確認候位操作')
    }
    reloadWaitlistPending()
  }
  useEffect(() => {
    reloadWaitlistPending()
    window.addEventListener(waitlistCommands.pendingEvent, reloadWaitlistPending)
    return () => window.removeEventListener(waitlistCommands.pendingEvent, reloadWaitlistPending)
  }, [reloadWaitlistPending])

  // ============ 顧客動作（不發 TG，太瑣碎）============
  const updateCustomer = (phone, patch) => { customerService.update(phone, patch); refresh(); syncCloudSoon() }
  const setCustomerBlacklist = (phone, value, reason) => { customerService.setBlacklist(phone, value, reason); refresh(); syncCloudSoon() }
  const setCustomerVip = (phone, tier) => { customerService.setVipTier(phone, tier); refresh(); syncCloudSoon() }

  // ============ 設定 ============
  const updateSettings = (patch) => {
    const s = settingsService.saveSettings(patch)
    setSettings(s)
    syncCloudSoon()
    return s
  }

  // ============ 旅行社 / 導遊 名冊 ============
  const addAgency = (data) => { const a = agencyService.create(data); refresh(); syncCloudSoon(); return a }
  const updateAgency = (id, patch) => { const a = agencyService.update(id, patch); refresh(); syncCloudSoon(); return a }
  const archiveAgency = (id) => { agencyService.archive(id); refresh(); syncCloudSoon() }
  const addGuide = (data) => { const g = guideService.create(data); refresh(); syncCloudSoon(); return g }
  const updateGuide = (id, patch) => { const g = guideService.update(id, patch); refresh(); syncCloudSoon(); return g }
  const archiveGuide = (id) => { guideService.archive(id); refresh(); syncCloudSoon() }

  // ============ 團體預排單 ============
  const addGroupReservation = (data) => { const g = groupReservationService.create(data); refresh(); syncCloudSoon(); return g }
  const updateGroupReservation = (id, patch) => { const g = groupReservationService.update(id, patch); refresh(); syncCloudSoon(); return g }
  const setGroupStatus = (id, status) => { const g = groupReservationService.setStatus(id, status); refresh(); syncCloudSoon(); return g }
  const removeGroupReservation = (id) => { groupReservationService.remove(id); refresh(); syncCloudSoon() }

  // 一次性清除既有殘留空白團單（草稿優先改版前的舊資料）。本機刪除→syncCloudSoon 走泛型刪除同步雲端。
  const purgeBlankGroups = () => {
    const n = groupReservationService.purgeBlankGroups()
    if (n) { refresh(); syncCloudSoon() }
    return n
  }

  // 草稿優先：新團單在「填好按儲存」當下才落地。先本機 create() 鑄 id，線上再走交易原子把關。
  // 409（桌位衝突）撤銷剛建立的本機記錄（無前快照可回滾）、不 syncCloudSoon，將錯誤丟給 UI。
  const createAndReserveGroup = async (data) => {
    const saved = groupReservationService.create(data)
    refresh()
    if (usingFirebase && isStaffRef.current && saved) {
      try {
        const r = await cloudData.groupReserveTables(saved)
        if (r?.group) { groupReservationService.update(saved.id, r.group); refresh() }
      } catch (err) {
        if (err?.status === 409) {
          groupReservationService.remove(saved.id)
          refresh()
          throw err
        }
        // 其他錯誤（離線/暫時性）：保留本機、照常排程同步
      }
    }
    syncCloudSoon()
    return saved
  }

  // 圈桌存檔：先寫本機讓 UI 立即反映；線上時呼叫 groupReserveTables 交易做多裝置原子把關。
  // 真衝突（409）丟給 UI 顯示；離線等其他錯誤已存本機、照常排程同步、不阻斷。
  const reserveGroupTables = async (id, patch) => {
    const before = groupReservationService.getById(id) // 衝突時回滾用的送出前快照
    const saved = groupReservationService.update(id, patch)
    refresh()
    if (usingFirebase && isStaffRef.current && saved) {
      try {
        const r = await cloudData.groupReserveTables(saved)
        if (r?.group) { groupReservationService.update(id, r.group); refresh() }
      } catch (err) {
        if (err?.status === 409) {
          // 桌位衝突：回滾本機到送出前狀態，且「不」syncCloudSoon，
          // 避免衝突中的圈桌資料被後續一般差異同步送上雲端。
          if (before) groupReservationService.update(id, before)
          refresh()
          throw err
        }
        // 其他錯誤（離線/暫時性）：保留本機變更，照常排程同步
      }
    }
    syncCloudSoon()
    return saved
  }

  // 團體梯次入座流程（含通知略過：團體現場操作頻繁，暫不發 TG）
  const seatGroupBatch = (groupId, batchId) => { const r = seatingService.seatGroupBatch(groupId, batchId); refresh(); syncCloudSoon(); return r }
  // 整梯入座的 8 秒復原（B1）：只倒仍是本梯用餐中的桌，任一張變了整梯不動（見 seatingService.undoSeatGroupBatch）
  const undoSeatGroupBatch = (snapshot) => { const r = seatingService.undoSeatGroupBatch(snapshot); if (r?.ok) { refresh(); syncCloudSoon() } return r }
  const checkoutGroupBatch = (groupId, batchId) => { const r = seatingService.checkoutGroupBatch(groupId, batchId); refresh(); syncCloudSoon(); return r }
  const releaseGroupBatch = (groupId, batchId) => { const r = seatingService.releaseGroupBatch(groupId, batchId); refresh(); syncCloudSoon(); return r }
  // 整梯清桌釋出的復原：只倒仍是空桌的那幾張，連同落下的 releasedAt／結團一併倒回（見 seatingService.undoReleaseGroupBatch）
  const undoReleaseGroupBatch = (snapshot) => { const r = seatingService.undoReleaseGroupBatch(snapshot); if (r?.ok) { refresh(); syncCloudSoon() } return r }
  const seatNextBatchOnTable = (tableNumber, groupId, batchId) => { const r = seatingService.seatNextBatchOnTable(tableNumber, groupId, batchId); refresh(); syncCloudSoon(); return r }
  // 「清桌＋接下一梯」的復原：桌仍是本梯用餐中才倒回待清（見 seatingService.undoSeatNextBatchOnTable）
  const undoSeatNextBatchOnTable = (snapshot) => { const r = seatingService.undoSeatNextBatchOnTable(snapshot); if (r?.ok) { refresh(); syncCloudSoon() } return r }
  // 團體單桌操作（2026-11 尖峰：團體一桌先吃完不必整梯處理）：這桌離席／逐桌清桌（含收斂）／換桌／加桌，以及兩種復原
  const checkoutGroupTable = (tableNumber) => { const r = seatingService.checkoutGroupTable(tableNumber); refresh(); syncCloudSoon(); return r }
  const undoGroupCheckout = (snapshot) => { const r = seatingService.undoGroupCheckout(snapshot); refresh(); syncCloudSoon(); return r }
  const clearGroupTable = (tableNumber) => { const r = seatingService.clearGroupTable(tableNumber); refresh(); syncCloudSoon(); return r }
  const undoClearGroupTable = (snapshot) => { const r = seatingService.undoClearGroupTable(snapshot); refresh(); syncCloudSoon(); return r }
  const moveGroupTable = (fromTable, toTable, expected) => { const r = seatingService.moveGroupTable(fromTable, toTable, expected); refresh(); syncCloudSoon(); return r }
  const undoMoveGroupTable = (snapshot) => { const r = seatingService.undoMoveGroupTable(snapshot); if (r?.ok) { refresh(); syncCloudSoon() } return r }
  const groupBatchSeatUndoable = (groupId, batchId, swap) => seatingService.canUndoSeatGroupBatch(groupId, batchId, swap)
  const undoAddGroupBatchTable = (groupId, batchId, tableNumber) => { const r = seatingService.undoAddGroupBatchTable(groupId, batchId, tableNumber); if (r?.ok) { refresh(); syncCloudSoon() } return r }
  const undoReseatGroupBatchTable = (snapshot) => { const r = seatingService.undoReseatGroupBatchTable(snapshot); if (r?.ok) { refresh(); syncCloudSoon() } return r }
  const addGroupBatchTable = (groupId, batchId, tableNumber) => { const r = seatingService.addGroupBatchTable(groupId, batchId, tableNumber); refresh(); syncCloudSoon(); return r }
  const finalizeGroup = (groupId) => { const r = seatingService.finalizeGroup(groupId); refresh(); syncCloudSoon(); return r }
  const reseatGroupBatchTable = (groupId, batchId, fromTable, toTable) => { const r = seatingService.reseatGroupBatchTable(groupId, batchId, fromTable, toTable); refresh(); syncCloudSoon(); return r }
  const cancelGroup = (groupId) => { const r = seatingService.cancelGroup(groupId); refresh(); syncCloudSoon(); return r }

  // 使用者主動放棄「因權限不足而推不上雲」的本機變更，改以雲端為準。
  // 不自動執行——是否丟棄由店家決定；這裡只在他明確按下時才動手，並立刻拉一次雲端對齊。
  const discardRejectedChanges = useCallback(async (rejected) => {
    cloudData.discardRejectedChanges(rejected || {})
    await pullCloud()
    refresh()
    return { ok: true }
  }, [pullCloud, refresh])

  // 設定頁「上傳本機資料到 Firestore」（僅店長）：整份本機資料推上雲端。
  // 首拉閘門未開時，本機可能只有出廠佔位資料 → 拒絕並給看得懂的提示（SettingsView 以 toast 顯示），
  // 不發請求、不動同步狀態。改用 partial：有被拒的集合時不可整份標記為已同步（否則被拒的本機變更
  // 會被當成已上雲、下一次拉取就被雲端值蓋掉）。
  const migrateLocalToCloud = async () => {
    if (!cloudData.hasPulledCloud()) throw new Error(PUSH_DEFERRED_MESSAGE)
    setCloudStatus(s => ({ ...s, state: 'syncing' }))
    const result = await cloudData.pushCloudData(undefined, { partial: true })
    if (isPushDeferred(result)) throw new Error(PUSH_DEFERRED_MESSAGE)
    if (result?.rejected) {
      setCloudStatus(statusFromPushResult(result, new Date().toISOString()))
      throw new Error(`部分資料未能上雲：${result.rejectedMessage || '權限不足'}`)
    }
    cloudData.markLocalAsSynced()
    notePushSuccess()
    setCloudStatus({ state: 'synced', lastSyncAt: new Date().toISOString(), error: '' })
    return result
  }

  // ★ value 用 useMemo：以前每次 Provider 重繪（含每 4 秒的 persist 旗標輪詢 setState、
  //   每 5 秒的同步狀態更新）都會造出一個全新的 value 物件，讓「所有」useBooking() 消費端
  //   一律重繪。現在只有底下列出的資料真的變了才換參考。
  //   動作函式在每次 render 都會重建，但被記住的是「上次 deps 變動時」那一批——它們的
  //   閉包只讀 settings / usingFirebase（都在 deps 內）、其餘走 ref 或 service，因此不會過期。
  const value = useMemo(() => ({
    bookings, tables, waitlist, customers, settings, cloudStatus, localPersistDegraded, localPersistMessage, hydrated,
    agencies, guides, groupReservations,
    refresh, pullCloud, migrateLocalToCloud,
    addBooking, updateBooking, cycleStatus, setStatus, markBookingNoshow, undoMarkBookingNoshow,
    toggleTable, setTableOutage, clearTableOutage, setTableStatus, blockTable, unblockTable, updateTablePosition,
    bulkSaveTables, addTable, removeTable, saveFloorPlan,
    // 桌位佈局便捷存取（FloorMap 消費端傳入 fixtures/zones 用）
    floorPlan: settings.floorPlan,
    fixtures: settings.floorPlan?.fixtures,
    zones: settings.floorPlan?.zones || [],
    backgroundImages: settings.floorPlan?.backgroundImages,
    // 入座／換桌／復原類動作：失敗時 error 換成店員看得懂的句子（原文在 rawError；ok／code 不動），見 utils/seatErrorText。
    // 2026-11 B 包留尾：團體梯次系列、清桌、離席後釋出也一起轉（同一個失敗句不該因入口不同而一個友善、一個原文）。
    ...withFriendlyErrors({ assignBookingToTable, assignBookingTablesMulti, seatBooking, seatBookingAllTables, undoSeatPreassigned, assignAndSeatBooking, undoSeatBooking, revertArrival, undoRevertArrival, restoreCancelledBooking, reseatBookingTables, checkoutBooking, undoCheckoutBooking, finalizeBooking, undoClearTable, cancelBooking, undoCancelBooking, walkInSeat, walkInSeatMulti, undoWalkInSeat, moveTable, replacePendingBookingTables, replaceSeatedBookingTables, undoSeatedMove,
      clearTable, releaseCheckedOutTables,
      seatGroupBatch, undoSeatGroupBatch, checkoutGroupBatch, releaseGroupBatch, undoReleaseGroupBatch, seatNextBatchOnTable, undoSeatNextBatchOnTable, finalizeGroup, cancelGroup, reseatGroupBatchTable,
      checkoutGroupTable, undoGroupCheckout, clearGroupTable, undoClearGroupTable, moveGroupTable, addGroupBatchTable, undoAddGroupBatchTable, undoReseatGroupBatchTable, undoMoveGroupTable }),
    groupBatchSeatUndoable,
    findSuitableTables, suggestTable, suggestTableCombo, findReserveCandidates, preassignableTables,
    completeWithoutSeating, undoCompleteWithoutSeating,
    preassignBookingTable, preassignBookingTables, clearBookingPreassign,
    releaseOverriddenAssignment, restoreOverriddenAssignment, undoAssignBooking,
    addWaitlist, callWaitlist, skipWaitlist, returnWaitlist, seatWaitlist, seatWaitlistMulti, leaveWaitlist, undoWaitlistSeat, pendingWaitlistCommands: pendingWaitlistCommands.filter(e=>e.owner===waitlistOwner), waitlistCommandOwner: waitlistOwner, retryWaitlistCommands,
    updateCustomer, setCustomerBlacklist, setCustomerVip,
    addAgency, updateAgency, archiveAgency, addGuide, updateGuide, archiveGuide,
    addGroupReservation, updateGroupReservation, setGroupStatus, removeGroupReservation, reserveGroupTables,
    createAndReserveGroup, purgeBlankGroups,
    updateSettings, flushCloudNow, discardRejectedChanges,
  }), [
    bookings, tables, waitlist, customers, settings, cloudStatus, localPersistDegraded, localPersistMessage, hydrated, pendingWaitlistCommands, waitlistOwner,
    agencies, guides, groupReservations, usingFirebase,
    refresh, pullCloud, syncCloudSoon, flushCloudNow, discardRejectedChanges,
  ])

  return <BookingContext.Provider value={value}>{children}</BookingContext.Provider>
}

// 子樹有 PreferFloorContext（現場頁）→ 建議桌帶上目前樓層（preferFloor）；其他動作與資料原樣透傳。
// suggestTable 不帶 opts（null）時維持原義（不看時段衝突、不帶偏好）；呼叫端自己給 preferFloor 時以呼叫端為準。
function withPreferFloor(ctx, floor) {
  if (!ctx || !floor) return ctx
  return {
    ...ctx,
    suggestTable: (partySize, opts) => ctx.suggestTable(partySize, opts ? { preferFloor: floor, ...opts } : opts),
    suggestTableCombo: (partySize, opts) => ctx.suggestTableCombo(partySize, { preferFloor: floor, ...(opts || {}) }),
  }
}

export const useBooking = () => {
  const ctx = useContext(BookingContext)
  const preferFloor = useContext(PreferFloorContext)
  return useMemo(() => withPreferFloor(ctx, preferFloor), [ctx, preferFloor])
}

