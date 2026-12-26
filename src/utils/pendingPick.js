import { squeezeSeats } from './capacity'

// 現場地圖「點桌」兩段式（pendingConfirm）要不要跳：2026-11 尖峰精簡——
// 安全網從「事前再點一次確認」換成「事後 ↩ 復原」，所以只有「沒有任何警示」的點桌才一點就執行；
// 有警示（時段重疊的他筆預配、今日團保桌）仍維持兩段式：第一下預覽＋警示，第二下（或按確認鈕）才執行。
//
// 適用模式：指派／候位入座／換桌（assign／seat-waitlist／move）與團體改派／換桌／加桌（group-*）。
// ★ 一點就執行的前提是「這一動做完能一下倒回」：
//   - 指派：undoAssignBooking（只清不搶）；候位入座：雲端 undo 指令；團體換桌：換回原桌（moveGroupTable 自帶守門）；
//     團體加桌：undoAddGroupBatchTable；團體改派：undoReseatGroupBatchTable。
//   - 換桌：只有「已入座」的換桌有復原（seatingService.undoSeatedMove）；未入座（鎖桌／預配）的改桌沒有，維持兩段式。
// 純函式：conflicts＝preassignConflictsFor(number)（任何一筆都算警示，不論是否會被解除——店員要看到才放心）；
// groupHold＝這張桌是否被今日團體圈住且未入座（只有散客模式會點到團保桌；團體模式的可選桌已排除）。

// group-reseat：候選桌（reseatCandidateTables）沒排除散客預配，所以也要看警示；group-move／group-add 的可選桌已排除預配重疊
const SINGLE_PICK_MODES = ['assign', 'seat-waitlist', 'move', 'group-reseat']

export function pickNeedsConfirm(mode, { conflicts = [], groupHold = false } = {}) {
  if (!mode) return true
  if (mode.type === 'move' && mode.booking?.status !== 'arrived') return true
  if (SINGLE_PICK_MODES.includes(mode.type) && (conflicts?.length > 0 || groupHold)) return true
  return false
}

// 選桌入座模式（assign-multi：散客指派／候位入座／到了選桌入座／已入座換桌）點桌後，要不要「一點即成」（跳過橫幅「確認」鈕）。
// 全部成立才一點即成：
//   - action 是 'replace'（單選改選；點已選的桌＝取消、多選＝加減都不執行），且不在多選狀態（沒按「＋再加一桌」、也不是大組自動多選）
//   - 人數已定（need > 0）、這一張擠一擠後就坐得下（不需併桌）
//   - 這張桌沒有任何預配衝突／團保警示（conflicts 已由呼叫端依模式過濾）
//   - 這一動做完有復原：指派、候位入座、到了選桌入座、已入座換桌都有；「未入座」的改桌（replacePendingBookingTables）沒有 → 維持橫幅確認
// 不成立就維持現行「選桌＋橫幅確認」。純函式，方便單測。
export function quickPickDecision(mode, { action, multi = false, table = null, conflicts = [], groupHold = false } = {}) {
  if (!mode || mode.type !== 'assign-multi') return false
  if (action !== 'replace' || multi || mode.multi) return false
  const need = Number(mode.need) || 0
  if (!(need > 0) || !table) return false
  if (!(squeezeSeats([table]) >= need)) return false
  if (conflicts?.length > 0 || groupHold) return false
  if (mode.replacing && mode.booking?.status !== 'arrived') return false
  return true
}
