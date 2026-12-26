import { undoLabel } from './tableUndo'
import { CAPACITY_EXCLUDED_STATUSES, calcSlotCapacity, isDayClosedForClosures } from './capacity'

// 訂位卡／訂位詳情／桌位抽屜共用的「確認後動作」純函式。
// 這裡不碰 React：確認對話框（useConfirm）留在元件內，元件確認後才呼叫這些函式。
// 抽成純函式的理由見 tests/components/bookingCardNoshow.test.js 與 bookingCardCancelUndo.test.js
// ——不必掛載整個 BookingProvider/AuthProvider/ToastProvider 也能鎖住核心邏輯。
//
// ★ 2026-09 從 BookingCard.jsx 搬到這裡，讓新的 BookingDetailSheet 與 useBookingActions
//   共用同一份；BookingCard 仍 re-export 這三個名字，既有測試與 TableDrawer 的 import 不變。

// No-show 標記：文案與 UpcomingPanel.jsx 的過時未到清單同一套（講清楚累計第幾次）；
// 復原要把 recordNoshow 加上去的那一次扣回，否則店員按錯再復原，客人身上仍留著一次爽約紀錄。
// markBookingNoshow／undoMarkBookingNoshow＝BookingContext（seatingService.markNoshow／undoMarkNoshow）：
// 標記時一併釋出本訂位鎖住的 reserved 桌；復原把回傳快照原封帶回，桌只在仍是空桌時搶回。
export function markNoshow(booking, { markBookingNoshow, undoMarkBookingNoshow, getNoshowCount, toast }) {
  const r = markBookingNoshow(booking.id)
  if (!r?.ok) return toast.error('標記失敗：' + (r?.error || '未知錯誤'))
  const count = getNoshowCount(booking.phone)
  const countMsg = count > 0 ? `這支電話累計第 ${count} 次，之後訂位會提醒` : '已記錄這支電話的爽約次數'
  const tableMsg = r.releasedTables?.length ? `，${r.releasedTables.join('、')} 已釋出空桌` : ''
  toast.action(`已標記 ${booking.name} No-show — ${countMsg}${tableMsg}`,
    { label: '↩ 復原', onClick: () => {
        const u = undoMarkBookingNoshow(booking.id, { tableNumbers: r.releasedTables, status: r.previousStatus })
        if (!u?.ok) return toast.error('復原失敗：' + (u?.error || '未知錯誤'))
        const failMsg = u.failed?.length ? `（${u.failed.join('、')} 已被占用，桌位未搶回，請重新指派）` : ''
        toast.success(`已復原 ${booking.name} 為待到，爽約次數已扣回${failMsg}`)
    } },
    { duration: 8000 })
}

// 卡片常駐的「↩ 恢復為待到」：No-show 復原的另一個入口（toast 的復原鈕幾秒後會消失）。
// 同樣要扣回爽約次數。
export function restoreFromNoshow(booking, { setStatus, revokeNoshow, toast }) {
  setStatus(booking.id, 'confirmed')
  revokeNoshow(booking.phone, booking.id)
  toast.success(`${booking.name} 已恢復為待到，爽約次數已扣回`)
}

// 取消訂位 + 可復原 toast。
// ★ 復原一定要把 cancelBooking 的回傳快照原封帶回 undoCancelBooking：取消時桌位已被 clearTable
//   釋出、booking 的 assignedTableId 也被清空，只呼叫 setStatus(id,'confirmed') 的話訂位會變回
//   「待到」但桌沒了，而且畫面上看不出來——這是 2026-08 修掉的既有 bug，不可回退。
//   桌位在復原前那幾秒被別組佔走時不硬搶，改在 toast 明講哪幾桌要重新指派。
export function cancelWithUndo(booking, { cancelBooking, undoCancelBooking, toast }) {
  const r = cancelBooking(booking.id)
  if (!r?.ok) return toast.error('取消失敗：' + (r?.error || '未知錯誤'))
  // H6：鈕寫「復原取消」——取消後馬上帶下一組時，畫面會同時有入座的「復原帶位 105」，兩顆要分得清
  toast.action(`已取消 ${booking.name} 的訂位`,
    { label: undoLabel.cancel(), onClick: () => {
        const u = undoCancelBooking(booking.id, {
          tableNumbers: r.releasedTables, preassignedTables: r.preassignedTables,
          originalTables: r.originalTables, status: r.previousStatus,
        })
        if (!u?.ok) return toast.error('復原失敗：' + (u?.error || '未知錯誤'))
        const okMsg = u.restored?.length ? `，${u.restored.join('、')} 已改回保留` : ''
        const failMsg = u.failed?.length ? `（${u.failed.join('、')} 已被占用，桌位未搶回，請重新指派）` : ''
        toast.success(`已復原 ${booking.name} 的訂位${okMsg}${failMsg}`)
    } },
    { duration: 8000 })
}

// 用餐中 → 其實還沒到（按錯「到了」，8 秒復原已過）。不問確認、直接做，toast 帶 8 秒復原倒回用餐中（入座時間照舊）。
// 桌況抽屜、訂位卡、訂位詳情、當日排位共用。回傳 true／false 給詳情頁決定要不要關。
export function revertArrivalWithUndo(booking, { revertArrival, undoRevertArrival, toast }) {
  const r = revertArrival(booking.id)
  if (!r?.ok) { toast.error('改回待到失敗：' + (r?.error || '未知錯誤')); return false }
  const nums = (r.tableNumbers || []).join('、')
  const tableMsg = !nums ? '，桌位請重新指派' : r.held ? `，${nums} 仍保留給這組` : `，${nums} 回到空桌（預配仍在）`
  toast.action(`${booking.name} 已改回待到${tableMsg}`, { label: '↩ 復原', onClick: () => {
    const u = undoRevertArrival(r.undo)
    if (!u?.ok) return toast.error('復原失敗：' + (u?.error || '未知錯誤'))
    toast.info(`已復原：${booking.name} 回到用餐中`)
  } }, { duration: 8000 })
  return true
}

// 恢復已取消的訂位前要講清楚的事（確認框逐行列出）。純函式，方便單測。
//   客人可能已收到取消通知、恢復不會再通知 → 一定提醒打電話；其餘有才列。
export function restoreCancelledNotes(booking, { bookings = [], tables = [], groupReservations = [], settings = {} } = {}) {
  const notes = []
  if (booking.cancellationReason?.source === 'guest') notes.push('這筆是客人自己取消的，請先跟客人確認。')
  const digits = String(booking.phone || '').replace(/\D/g, '')
  const same = digits && bookings.find(b => b.id !== booking.id && b.date === booking.date
    && !CAPACITY_EXCLUDED_STATUSES.includes(b.status) && String(b.phone || '').replace(/\D/g, '') === digits)
  if (same) notes.push(`這支電話當天已有另一筆 ${same.timeSlot} ${same.guests} 位的訂位，請確認不是重複。`)
  if (isDayClosedForClosures(settings, booking.date)) notes.push('當天是公休日。')
  else if (booking.timeSlot) {
    const left = calcSlotCapacity(tables, bookings, booking.date, booking.timeSlot, settings, groupReservations, { ignoreOnlineClosure: true })
    if (left < Number(booking.guests || 0)) notes.push(`這個時段只剩 ${Math.max(0, left)} 位，恢復後會超過。`)
  }
  notes.push('桌位要重新指派；系統不會通知客人，請打電話告知。')
  return notes
}
export function restoreCancelled(booking, { restoreCancelledBooking, onAssign, toast }) {
  const r = restoreCancelledBooking(booking.id)
  if (!r?.ok) { toast.error('恢復失敗：' + (r?.error || '未知錯誤')); return false }
  const msg = `已恢復 ${booking.name} ${booking.timeSlot} 的訂位，尚未配桌`
  if (onAssign) toast.action(msg, { label: '指派桌位', onClick: () => onAssign({ ...booking, status: 'confirmed', assignedTableId: null, extraTableIds: [] }) }, { duration: 8000 })
  else toast.success(msg)
  return true
}
