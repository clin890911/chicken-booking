// 桌況狀態色彩單一來源（2026-08 收斂，PR：現場桌況圖辨識度＋一鍵到了）。
// 店主反饋：桌況圖上「有訂位」與「用餐中」的底色實測只差不到 1%，忙的時候分不出來；
// 且圖例／抽屜 pill／排程視圖各自寫了一套色碼，四處經常對不上（圖例甚至跟地圖實際填色不一致）。
// 這裡是唯一定義：TableShape（SVG 桌況圖）／OperationsView（圖例）／TableDrawer（狀態 pill）／
// TableScheduleView（排程視圖狀態點）全部從這裡 import，不再各寫一套。
//
// 每個狀態帶兩組色值，服務兩種不同的呈現需求：
//   fill / stroke / text / strokeWidth → SVG 桌況圖大面積淡底＋深字（掃一眼要能辨識，不能刺眼）
//   badge                              → 小面積白字徽章（TableDrawer pill、排程視圖狀態點）需要
//                                         solid、與白字有足夠對比的顏色；直接借用大面積的淡 fill
//                                         會讓白字看不清楚，因此 badge 另外給一個「同色相、加深」
//                                         的版本，仍然源自同一狀態、不是另外發明一套色盤。
//
// 本次只改 reserved / dining（normal・late）/ 團體保留 三個狀態的色值（店主已拍板）：
//   已預訂：灰藍 #eef2f7 → 清楚的淡藍 #d8eaff（邊框轉深藍，好與「用餐中」的暖灰區隔）
//   用餐中：中性灰 #eef0f2 → 暖灰褐 #ded7cc（與已預訂的藍形成冷暖對比，一眼可辨）
//   團體保留：淡靛 #e0e7ff → 淡紫 #e9e4fb（原本的靛藍跟新的訂位藍太像，改紫避免新的混淆）
// vacant／cleaning／blocked／dining 超時色系維持現況，不動。
// ★ 不加任何紋理／斜線——店主明確拍板拿掉（滿場用餐時整片斜線太吵）。

export const STATUS_COLOR = {
  vacant: {
    fill: '#86efac', stroke: '#15803d', strokeWidth: 2, text: '#14532d',
    badge: '#047857', // 可入座：實心綠、最醒目（2026-10 對比：emerald-600→700，白字 3.8→5.5:1；桌面填色不動）
  },
  reserved: {
    fill: '#d8eaff', stroke: '#1d4ed8', strokeWidth: 3, text: '#0f2f6b',
    badge: '#1d4ed8', // 已預訂：清楚的淡藍＋深藍邊，邊框加粗到 3px 進一步跟 dining 拉開
  },
  dining: {
    fill: '#ded7cc', stroke: '#8b7f6d', strokeWidth: 2, text: '#423a2d',
    badge: '#6b5f4d', // 用餐中：暖灰褐。badge 用比 stroke 更深的同色相版本，維持白字對比
  },
  cleaning: {
    fill: '#fde68a', stroke: '#d97706', strokeWidth: 2, text: '#92400e',
    badge: '#b45309', // 待清桌：琥珀（2026-10 對比：amber-600→700，白字 3.2→5.0:1；桌面填色不動）
  },
  blocked: {
    fill: '#e5e7eb', stroke: '#9ca3af', strokeWidth: 2, text: '#6b7280',
    badge: '#64748b', // 停用：淡灰（不動；badge 沿用原本較深的 slate-500，避免白字對比不足）
  },
}

// 預配（2026-08 加入）：桌況仍 vacant、只記在 booking.assignedTableId 上的「已指派」。
// 店主回報：兩筆同樣顯示「已指派」的訂位，地圖上一個藍（現場指派→桌況 reserved）、一個綠
// （規劃頁預配→桌況沒動），看不出差在哪。改與「已預訂」同一支藍，讓「藍＝有人要來」語意一致。
// 與 reserved 的區隔改用邊框：reserved 實線 3px＝桌已鎖起來；預配虛線 2.5px＝桌實體還是空的
// （walk-in 坐得進去且會蓋掉預配，也仍計入頂端「可入座」數）。虛線就是「還沒真的鎖桌」的視覺對應。
export const PREASSIGN_COLOR = {
  fill: '#d8eaff', stroke: '#1d4ed8', strokeWidth: 2.5, strokeDash: '5 3', text: '#0f2f6b',
  badge: '#1d4ed8',
}

// 團體保留（vacant 但今日被團 hold）：改用淡紫，避免與新的訂位藍混淆。
export const GROUP_HOLD_COLOR = {
  fill: '#e9e4fb', stroke: '#7c3aed', strokeWidth: 2.5, text: '#4c2a91',
  badge: '#7c3aed',
}

// dining 用餐階段（僅 dining 狀態時覆蓋 STATUS_COLOR.dining 的 fill/text）：
// normal/late 沿用 dining 基本色（緊迫感改用光暈表達，見 TableShape）；overtime 才轉紅跳出。
export const DINING_STAGE_FILL = {
  normal: STATUS_COLOR.dining.fill,
  late: STATUS_COLOR.dining.fill,
  overtime: '#dc2626',
  'buffer-overtime': '#b91c1c',
}

// ── 桌況圖「模式／選取」疊加樣式（2026-11 現場走查 B3：選中樣式統一）──
// 色值原本寫死在 TableShape；收進這裡，TableShape／圖例／FloorMap focus 樣式吃同一份。
// 設計原則（店員要一眼分辨「我已經選了」vs「系統建議／暫選」）：
//   選中（selected）＝唯一的「實心粗框＋右上 ✓ 徽章＋浮起陰影」；多選時每一張都一樣。
//   暫選（pending）／建議（suggest）／剛指派（justAssigned）＝虛線或細框、無 ✓、不脈動，
//   一律與「選中」有明顯形狀差異；🔴 不再用 animate-pulse（整張桌 opacity 脈動在小桌上像「反灰」）。
// 不影響桌況語義：可入座綠／團保紫／待清黃／用餐暖灰褐／分區色只畫角點，都不在這裡。
export const SELECTION_STYLE = {
  selected:     { stroke: '#e60012', strokeWidth: 4, badgeFill: '#e60012', badgeText: '#ffffff', shadow: 'drop-shadow(0 2px 3px rgba(0,0,0,0.38))' },
  pending:      { stroke: '#d97706', strokeWidth: 3, strokeDash: '7 4', halo: '#d97706' },
  suggest:      { stroke: '#4d7c0f', strokeWidth: 3, strokeDash: '2 4', halo: '#9eb63a' },
  justAssigned: { stroke: '#9eb63a', strokeWidth: 3, strokeDash: null, halo: '#9eb63a' },
  highlight:    { stroke: '#9eb63a', strokeWidth: 3, strokeDash: '4 2' },
}

// 別場次客人用餐時間重疊的桌：同色系的淺色（散客淺橘、團客淺靛），一眼跟空桌（灰）、本場次佔用（實色）分開
export const OVERLAP_STYLE = {
  walkin: { fill: '#fed7aa', stroke: '#ea580c', text: '#7c2d12' },
  group:  { fill: '#c7d2fe', stroke: '#4f46e5', text: '#312e81' },
}

// 鍵盤焦點環：只在 :focus-visible（鍵盤操作）出現，畫在桌外圈的獨立 rect 上，不蓋選中樣式的邊框。
export const FOCUS_RING = { color: '#111827', width: 3, dash: '5 3', gap: 6 }

// 併桌同組標示（2026-11-27 C 包，walkthrough #21）：中性石板灰，不借用任何桌況色（綠/藍/暖灰褐/琥珀/紅/紫）——
// 小標只是「同一組」的身分，不是另一種桌況；連結線畫在桌子底下（只在桌與桌之間的空白露出），不蓋桌面填色。
export const COMBO_STYLE = { link: '#475569', linkWidth: 5, linkOpacity: 0.45, linkDash: '1 9', pillFill: '#ffffff', pillStroke: '#475569', pillText: '#1e293b' }
