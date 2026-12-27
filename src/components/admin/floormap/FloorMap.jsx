import { useMemo, useState, useEffect, useRef } from 'react'
import TableShape from './TableShape'
import { FLOOR_VIEWBOX, FIXTURES } from '../../../data/tables'
import { isTableOutOnDate, outageLabel } from '../../../utils/tableAvailability'
import { todayStr, formatDate } from '../../../utils/timeSlots'
import { overdueMinOf } from '../../../utils/bookingPulse'
import { assignmentKind, diningTablePresentation } from '../../../utils/tableStatus'
import { GROUP_HOLD_COLOR, FOCUS_RING, COMBO_STYLE } from './statusColors'
import { comboGroupsByTable, comboLinks } from '../../../utils/comboTables'
import { pickTableAt } from '../../../utils/tableHitArea'
import { useDeviceFlag, MAP_ROT180_KEY_PREFIX } from '../../../utils/devicePrefs'

// 「到了」一鍵入座的出現窗：訂位時間前 60 分 ~ 後 60 分。寫成具名常數方便日後調整。
// （2026-10 前緣由 30 放寬到 60：連假早到的客人過去在報到列找不到，要繞去今日訂位籤）
// ★ 2026-08 二版：鈕本身已從桌況圖搬到地圖下方的「報到列」（見 ArrivalStrip.jsx）——
//   地圖容器只有數百 px 寬、一張桌換算下來常常 <40px，任何 ≥40px 實體熱區都會壓到鄰桌
//   甚至壓住「另一顆到了鈕」讓它整個點不到（獨立驗收在相鄰兩桌同時進窗時實測踩到，會
//   誤觸把不相干的訂位標記入座）。這個判定純函式留在這裡，ArrivalStrip 引用同一份。
export const ARRIVE_WINDOW_BEFORE_MIN = 60
export const ARRIVE_WINDOW_AFTER_MIN = 60

// 純函式抽出方便單測：桌是否該顯示「到了」入口。
export function isArriveEligible(table, booking, now = Date.now()) {
  if (!table || table.status !== 'reserved') return false
  if (!booking || !booking.timeSlot || !['confirmed', 'pending'].includes(booking.status)) return false
  const overdue = overdueMinOf(booking.timeSlot, now)
  return overdue >= -ARRIVE_WINDOW_BEFORE_MIN && overdue <= ARRIVE_WINDOW_AFTER_MIN
}

// 「預配」的待到訂位也要能從報到列一下入座（2026-09「接近時段才鎖」之後，早上接的訂位多半只預配、
// 桌況維持空桌——只看 reserved 桌的話，這些客人到了在報到列上找不到）。
// 條件：今天、待到（confirmed）、有配桌且是預配（assignmentKind＝'preassign'：桌沒鎖給這筆），
// 時間窗同上（前 60／後 60 分）。桌此刻被別組佔著也照列——按「到了」時 seatBooking 的佔用守門會擋下，
// 由呼叫端給「改桌」出口（不在這裡默默藏起來，否則客人到了店員卻找不到入口）。
export function isPreassignArriveEligible(table, booking, now = Date.now()) {
  if (!table || !booking || !booking.timeSlot) return false
  if (!['confirmed', 'pending'].includes(booking.status)) return false
  if (booking.date !== formatDate(new Date(now))) return false
  if (String(booking.assignedTableId) !== String(table.number)) return false
  if (assignmentKind(booking, table) !== 'preassign') return false
  const overdue = overdueMinOf(booking.timeSlot, now)
  return overdue >= -ARRIVE_WINDOW_BEFORE_MIN && overdue <= ARRIVE_WINDOW_AFTER_MIN
}

// === 桌況圖自動裁切（2026-08）===
// 店主反饋「桌況圖看起來有點小，自動就好、不要手動調」：1F 只用了畫布 41% 的面積
// （右側大片空白），iPad 上一張六人桌只畫成 ~42×35 CSS px、桌號字實測僅 13.5px。
// 解法：viewBox 不再寫死 1200x800，改依「當前樓層」桌位＋設施的實際 bounding box
// 動態裁切，每個樓層各自算（不能用聯集——2F 本來就佔滿畫布，聯集會讓 1F 拿不到
// 放大效果）。★ 只用在 FloorMap（現場/規劃/統一佔用圖），LayoutEditor 仍固定用
// FLOOR_VIEWBOX——編輯器需要看到完整 1200×800 空間才能往空白處新增桌位/設施，
// 若編輯器也裁切，拖桌子時裁切框會即時跳動，體感很差，見該檔案內註解。
const LABEL_FONT = 15 // FixtureLayer 文字標籤字級（bbox 估寬與轉向共用）
const AUTOFIT_PADDING = 16 // 四周留白（user unit）。2026-10-17 由 60 縮到 16（Barry：桌位再大一點）：
  // 過去留 60 是因為 label 型設施是 0 寬高錨點、文字寬度不在 bbox 裡；現在 bbox 直接把 label
  // 文字範圍（每字約 15px、基線上方一行高）算進去，不再靠大留白兜底。

// 依「單一樓層」的桌位＋設施算內容 bounding box（含桌位旋轉，避免斜擺的桌被裁到）。
// 無桌無設施（floor 不存在任何內容）時回傳 null，由呼叫端 fallback 回 FLOOR_VIEWBOX。
// 純函式抽出方便單測。
export function computeFloorContentBBox(floorTables, fixtureItems) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  const expand = (px, py) => {
    if (px < minX) minX = px
    if (py < minY) minY = py
    if (px > maxX) maxX = px
    if (py > maxY) maxY = py
  }
  ;(floorTables || []).forEach(t => {
    const x = Number(t.x) || 0
    const y = Number(t.y) || 0
    const w = Number(t.w) || 0
    const h = Number(t.h) || 0
    const rot = Number(t.rotation) || 0
    if (!rot) {
      expand(x, y)
      expand(x + w, y + h)
      return
    }
    // 旋轉桌：算旋轉後四角的 AABB（與 TableShape 同一套「繞中心轉」公式），
    // 避免斜擺的桌被算漏、實際渲染時超出裁切框。
    const cx = x + w / 2
    const cy = y + h / 2
    const rad = (rot * Math.PI) / 180
    const cos = Math.cos(rad)
    const sin = Math.sin(rad)
    ;[[x, y], [x + w, y], [x, y + h], [x + w, y + h]].forEach(([px, py]) => {
      const dx = px - cx
      const dy = py - cy
      expand(cx + dx * cos - dy * sin, cy + dx * sin + dy * cos)
    })
  })
  ;(fixtureItems || []).forEach(f => {
    const x = Number(f.x) || 0
    const y = Number(f.y) || 0
    if (f.type === 'label') {
      // 文字標籤：fontSize 15 從 (x, 基線 y) 往右畫 → 估寬＝字數×15、高＝基線上方 15
      expand(x, y - LABEL_FONT)
      expand(x + [...String(f.text || '')].length * LABEL_FONT, y)
      return
    }
    const w = Number(f.w) || 0
    const h = Number(f.h) || 0
    expand(x, y)
    expand(x + w, y + h)
  })
  if (!isFinite(minX) || !isFinite(minY) || !isFinite(maxX) || !isFinite(maxY)) {
    return null
  }
  return { minX, minY, maxX, maxY }
}

// 2026-08 二版：夾限下界——viewBox 不得比「今天線上」的原始畫布更差。
// 店主拍板：1F 內容遠小於畫布，裁切生效、照放大；但 2F 原本內容就已經佔畫布 91–93%，
// bbox＋固定留白會讓總尺寸（1212×862）「超過」原畫布 1200×800，preserveAspectRatio
// 反而把 2F 整體再縮小約 1%——不是本來要的「放大」，等於比今天更差。解法：把 bbox＋留白
// 的四個邊界，各自朝「原始畫布」BASE_CANVAS（0,0,1200,800）收攏，但收攏的優先序低於
// 「不裁掉真實內容」——也就是說,BASE_CANVAS 只是收攏的下界目標,不是絕對上限。
// 為什麼不能無條件夾死在 0/0/1200/800：桌位佈局編輯器的「拖曳移動」雖然會把 x/y 夾在
// 0~1200/0~800 內（LayoutEditor.jsx:285-286），但「旋轉」只改 rotation、不重新夾 x/y
// （LayoutEditor.jsx:343），所以貼著畫布邊緣的桌轉個角度，AABB 四角完全可能超出 1200×800
// ——這不是理論上的極端值，是現有編輯器功能就能做到的真實狀態。若無條件夾死在畫布邊界，
// 這張桌會被裁掉、比不裁切還糟。因此規則是：
//   最終邊界 = 「盡量收攏到 BASE_CANVAS」，但絕不收得比實際內容（bbox）更緊。
const BASE_CANVAS = { minX: 0, minY: 0, maxX: FLOOR_VIEWBOX.width, maxY: FLOOR_VIEWBOX.height }

function clampPaddedToBaseCanvas(padded, bbox) {
  return {
    // 左/上緣：往 BASE_CANVAS 的 0 收攏，但不得收到比內容本身（bbox.minX/minY）更靠右/下
    minX: Math.min(bbox.minX, Math.max(padded.minX, BASE_CANVAS.minX)),
    minY: Math.min(bbox.minY, Math.max(padded.minY, BASE_CANVAS.minY)),
    // 右/下緣：往 BASE_CANVAS 的 1200/800 收攏，但不得收到比內容本身（bbox.maxX/maxY）更靠左/上
    maxX: Math.max(bbox.maxX, Math.min(padded.maxX, BASE_CANVAS.maxX)),
    maxY: Math.max(bbox.maxY, Math.min(padded.maxY, BASE_CANVAS.maxY)),
  }
}

// 依 bbox 加固定留白算出 viewBox，並夾限不得比原始 FLOOR_VIEWBOX 更差（見上方 BASE_CANVAS
// 說明）。該樓層完全無內容（bbox 算不出來）時退回原本的 FLOOR_VIEWBOX，避免 NaN／0 寬高。
export function computeFloorViewBox(floorTables, fixtureItems) {
  const bbox = computeFloorContentBBox(floorTables, fixtureItems)
  if (!bbox) {
    return { x: 0, y: 0, width: FLOOR_VIEWBOX.width, height: FLOOR_VIEWBOX.height }
  }
  const padded = {
    minX: bbox.minX - AUTOFIT_PADDING,
    minY: bbox.minY - AUTOFIT_PADDING,
    maxX: bbox.maxX + AUTOFIT_PADDING,
    maxY: bbox.maxY + AUTOFIT_PADDING,
  }
  const c = clampPaddedToBaseCanvas(padded, bbox)
  return {
    x: c.minX,
    y: c.minY,
    width: c.maxX - c.minX,
    height: c.maxY - c.minY,
  }
}

// 顯示方向：整層轉 180°（只換畫的位置，存檔座標不動；Barry 2026-10-17：領位台要在左上角，跟站在領位台看出去一致）。
// 以內容 bbox 中心為軸，矩形 (x,y,w,h) → (2cx−x−w, 2cy−y−h)；桌子本身的 rotation 不變（矩形轉 180° 形狀相同，字維持正向）。
// 文字標籤沒有寬度 → 以每字約 15px 估寬、基線往下補一行高；箭頭字元上下左右互換（「↑ 上樓」轉向後要指另一邊）。
const ARROW_FLIP = { '↑': '↓', '↓': '↑', '←': '→', '→': '←' }
export function rotateFloor180(floorTables, fixtureItems) {
  const bbox = computeFloorContentBBox(floorTables, fixtureItems)
  if (!bbox) return { tables: floorTables, fixtures: fixtureItems }
  const sx = bbox.minX + bbox.maxX, sy = bbox.minY + bbox.maxY // = 2cx、2cy
  const flipRect = (o) => ({ ...o, x: sx - (Number(o.x) || 0) - (Number(o.w) || 0), y: sy - (Number(o.y) || 0) - (Number(o.h) || 0) })
  return {
    tables: floorTables.map(flipRect),
    fixtures: fixtureItems.map(f => {
      if (f.type !== 'label') return flipRect(f)
      const text = String(f.text || '').replace(/[↑↓←→]/g, ch => ARROW_FLIP[ch])
      const width = [...text].length * LABEL_FONT
      return { ...f, text, x: sx - (Number(f.x) || 0) - width, y: sy - (Number(f.y) || 0) + LABEL_FONT }
    }),
  }
}

// 渲染樓層設施（醬料台/出菜口/結帳口/冰箱/樓梯/洗手間…）— 純標示、不可點選。
// items 由 FloorMap 解析（settings.floorPlan.fixtures 優先，fallback 預設 FIXTURES）。
function FixtureLayer({ items = [] }) {
  return (
    <g pointerEvents="none">
      {items.map((f, i) => {
        if (f.type === 'label') {
          return (
            <text key={f.id || i} x={f.x} y={f.y} fontSize={LABEL_FONT} fontWeight={700} fill="#6b5b4d">
              {f.text}
            </text>
          )
        }
        const cx = f.x + f.w / 2
        const cy = f.y + f.h / 2
        const isStairs = f.type === 'stairs'
        return (
          <g key={f.id || i}>
            <rect
              x={f.x} y={f.y} width={f.w} height={f.h} rx={4}
              fill={isStairs ? '#f1ede8' : '#ece7e1'}
              stroke="#bcae9f"
            />
            <text
              x={cx} y={cy} fontSize={12} fontWeight={700} fill="#6b5b4d"
              textAnchor="middle" dominantBaseline="central"
              transform={f.vtext ? `rotate(90 ${cx} ${cy})` : undefined}
            >
              {f.text}
            </text>
          </g>
        )
      })}
    </g>
  )
}

// FloorMap：渲染指定樓層的所有桌位（SVG）
// 功能：點選、選取狀態、指派模式
// 自動每 30 秒重繪一次（更新 dining 計時）
export default function FloorMap({
  floor,
  tables,
  bookings = [],
  settings = {},
  selectedTableNumber,
  selectedTableNumbers = [], // 現場帶位：已選進帶位面板的桌（可多桌＝併桌），沿用「選中」樣式
  onSelectTable,
  highlightTables = [],   // 指派模式：要 highlight 的桌號陣列
  assignMode = false,
  suggestionTable = null, // 指派模式：被推薦的最佳桌（強閃）
  pendingConfirmTable = null, // 二步確認：待確認的桌（醒目高亮）
  justAssignedTable = null, // 剛指派完，閃提醒
  planningMode = false,     // 規劃模式（日期維度預排）：不吃今日即時狀態、改藍紫色系
  selectedTables = [],      // 規劃模式：本梯次已選桌號
  blockedTables = [],       // 規劃模式：他團佔用/已被指派、不可選的桌號
  groupHoldTables = {},     // 今日即時圖疊加：{ 桌號: { agencyName } } 唯讀標示今日團體 hold
  preassignTables = {},     // 今日即時圖疊加：{ 桌號: { timeSlot } } 空桌已被今日訂位預先配走（📌 標籤）
  scopedMode = false,       // 統一佔用視圖（日期+場次）：散客暖色 / 團客冷色 / 空桌淺色
  scopedByTable = {},       // 統一佔用視圖：{ 桌號: { kind:'walkin'|'group', booking?|group?+batch? } }
  scopedOverlapTurns = {},  // 統一佔用視圖：本場次空著、但別場次客人用餐時間壓到的桌 { 桌號: turn[] } → 淺色
  scopedDayTurns = null,    // 統一佔用視圖「全天」：{ 桌號: turn[] } 每桌列出當天所有客人；給了就不看 scopedByTable
  scopedClosed = false,     // 統一佔用視圖：此日期/場次已關閉 → 整圖淡化
  scopedHighlightTables = [], // 統一佔用視圖：預先配桌模式中、可選的空桌（高亮）
  scopedFocusTables = [],   // 統一佔用視圖：時間軸點團 → 白圈脈動標示該團座位
  mapDate = '',             // 地圖對應日期（規劃/統一視圖傳入；今日即時圖不傳 = 今天）：維修窗判定用
  fixtures = null,          // 設施來源（{ '1F':[], '2F':[] }）；未傳則 fallback 預設 FIXTURES
  locateTableNumber = null,
  locateRequestId = 0,
  tablePresentation = {}, // 以桌號索引的共同狀態／可用時間說明
  zones = [],               // 分區定義 [{id,name,color}]：解析 zoneId→色，桌角畫小圓點
  phoneFit = false,         // 現場頁：手機條件下走自然高度＋限高（規則在 index.css），iPad／其他頁不受影響
  onFloorChange = null,     // 放大視圖裡的樓層切換（只在手機條件顯示）；未傳就不顯示
  toolbarExtra = null,      // 地圖工具列尾端的額外控制項
  toolbarEnd = null,        // 地圖工具列最右端的固定保留欄（現場頁＝入座復原欄）；給了就取代鍵盤操作說明
}) {
  // 用餐計時（分鐘）只在「今日即時圖」需要；規劃／統一佔用視圖沒有計時，不必跑 tick。
  // 以前不分模式每 5 秒 setState 一次、52 張桌全部重繪——規劃頁排位地圖白白每 5 秒重畫一次。
  // 現在：只有即時圖跑、15 秒一次，且 now 只傳給 dining 桌（其餘桌 props 不變 → React.memo 跳過）。
  const [zoom, setZoom] = useState(1)
  const [expanded, setExpanded] = useState(false)
  const mapRef = useRef(null)
  const viewportRef = useRef(null)
  const [locatedTable, setLocatedTable] = useState(null)
  useEffect(() => {
    if (!expanded) return
    const previousFocus = document.activeElement
    const siblings = []
    let branch = mapRef.current
    while (branch?.parentElement) {
      for (const sibling of branch.parentElement.children) {
        if (sibling !== branch) { siblings.push([sibling, sibling.inert]); sibling.inert = true }
      }
      branch = branch.parentElement
      if (branch === document.body) break
    }
    const focusable = () => [...mapRef.current.querySelectorAll('button:not(:disabled), [tabindex="0"]')]
    focusable()[0]?.focus()
    const handleKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); setExpanded(false)
      } else if (event.key === 'Tab') {
        const items = focusable()
        const index = items.indexOf(document.activeElement)
        if (event.shiftKey && index <= 0) { event.preventDefault(); items.at(-1)?.focus() }
        else if (!event.shiftKey && (index === -1 || index === items.length - 1)) { event.preventDefault(); items[0]?.focus() }
      }
    }
    document.addEventListener('keydown', handleKey, true)
    return () => {
      document.removeEventListener('keydown', handleKey, true)
      siblings.forEach(([node, inert]) => { node.inert = inert })
      // preventScroll：點桌關放大視圖時，現場頁（手機）剛捲到抽屜，還焦點不可再把頁面捲回放大鈕
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true })
    }
  }, [expanded])
  const liveMode = !scopedMode && !planningMode
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!liveMode) return
    const id = setInterval(() => setNow(Date.now()), 15000)
    return () => clearInterval(id)
  }, [liveMode])

  // 這台裝置對這個樓層的顯示方向（地圖工具列「轉向」切換，每層各自記）
  const [rotated, setRotated] = useDeviceFlag(`${MAP_ROT180_KEY_PREFIX}${floor}`)
  const rawFloorTables = useMemo(
    () => tables.filter(t => t.floor === floor),
    [tables, floor]
  )
  const rawFixtureItems = useMemo(
    () => (fixtures && fixtures[floor]) || FIXTURES?.[floor] || [],
    [fixtures, floor]
  )
  const { tables: floorTables, fixtures: fixtureItems } = useMemo(
    () => rotated ? rotateFloor180(rawFloorTables, rawFixtureItems) : { tables: rawFloorTables, fixtures: rawFixtureItems },
    [rotated, rawFloorTables, rawFixtureItems]
  )

  // 每張桌一個「穩定」的點擊 handler：onSelectTable 走 ref，容器每次重建 handler 也不會
  // 讓 memo 化的 TableShape 失效（點擊時再讀最新的 onSelectTable）。
  const onSelectRef = useRef(onSelectTable)
  onSelectRef.current = onSelectTable
  const clickHandlers = useMemo(() => {
    const m = {}
    floorTables.forEach(t => { m[t.number] = () => { setExpanded(false); onSelectRef.current?.(t.number) } })
    return m
  }, [floorTables])

  // 維修窗判定：規劃/統一視圖看該日期；今日即時圖看今天。
  const effectiveDate = mapDate || todayStr()
  const outNoteFor = (t) => isTableOutOnDate(t, effectiveDate) ? outageLabel(t, effectiveDate) : ''
  // 即時圖：桌上有客人（跨午夜進維修窗、或同步進來的不一致狀態）時，真實桌況優先於維修置灰，
  // 否則用餐計時/超時警示會從地圖上消失。空桌才整塊置灰。
  const isOccupied = (t) => ['dining', 'reserved', 'cleaning'].includes(t.status) || !!t.currentBookingId || !!t.currentRef

  const bookingMap = useMemo(() => {
    const m = {}
    bookings.forEach(b => { if (b.id) m[b.id] = b })
    return m
  }, [bookings])

  // 設施：settings.floorPlan.fixtures 優先，未設定 fallback 程式內預設 FIXTURES。
  // （設施清單與轉向後的座標在上方 rawFloorTables 旁一起算：點擊 handler 也要用轉向後的桌）
  // 分區色解析：zoneId → color（無分區回 null）
  const zoneColorOf = useMemo(() => {
    const m = {}
    ;(zones || []).forEach(z => { if (z?.id) m[z.id] = z.color })
    return (zoneId) => (zoneId && m[zoneId]) || null
  }, [zones])

  // 併桌同組標示（2026-11-27 C 包）：只在今日即時圖。口徑見 utils/comboTables（主＋副桌、團體桌排除）。
  // 用「全部樓層」的桌算組別（同組另一張在別層也照樣標「併」），連結線只畫同一層。
  const comboByTable = useMemo(() => liveMode ? comboGroupsByTable(tables, bookings) : {}, [liveMode, tables, bookings])
  const comboLinkList = useMemo(() => liveMode ? comboLinks(floorTables, comboByTable) : [], [liveMode, floorTables, comboByTable])

  // 透明擴大命中區（2026-11-27 C 包，utils/tableHitArea）：只在今日即時圖。桌子畫出來不到 44px 時（iPad 直向），
  // 手指落在桌外但仍在「以桌為中心 44px」內 → 等同點那張桌。命中層在所有桌子底下，點在桌上永遠是桌本身；
  // 視覺尺寸與每張桌的外框（getBoundingClientRect）都不變。可點的桌與 TableShape 同口徑（停用不可點；維修桌只在非指派模式可點）。
  const hitTables = useMemo(() => liveMode
    ? floorTables.filter(t => t.isActive && (!assignMode || !isTableOutOnDate(t, effectiveDate) || ['dining', 'reserved', 'cleaning'].includes(t.status) || !!t.currentBookingId || !!t.currentRef))
    : [], [liveMode, floorTables, assignMode, effectiveDate])
  const onHitLayerClick = (event) => {
    const svg = event.currentTarget.ownerSVGElement
    const ctm = svg?.getScreenCTM?.()
    if (!ctm) return
    const pt = new DOMPoint(event.clientX, event.clientY).matrixTransform(ctm.inverse())
    const n = pickTableAt({ x: pt.x, y: pt.y }, hitTables, Math.hypot(ctm.a, ctm.b))
    if (n != null) clickHandlers[n]?.()
  }

  // 自動裁切 viewBox：每個樓層各自依當前內容算，切樓層/改佈局都會重算。
  const viewBox = useMemo(
    () => computeFloorViewBox(floorTables, fixtureItems),
    [floorTables, fixtureItems]
  )

  useEffect(() => {
    if (locateTableNumber == null) return
    const target = [...(mapRef.current?.querySelectorAll('g[data-table-number]') || [])]
      .find(node => node.dataset.tableNumber === String(locateTableNumber))
    const viewport = viewportRef.current
    if (!target || !viewport) return
    const targetRect = target.getBoundingClientRect()
    const viewportRect = viewport.getBoundingClientRect()
    viewport.scrollTo?.({
      left: viewport.scrollLeft + targetRect.left - viewportRect.left - (viewportRect.width - targetRect.width) / 2,
      top: viewport.scrollTop + targetRect.top - viewportRect.top - (viewportRect.height - targetRect.height) / 2,
      behavior: 'smooth',
    })
    target.focus?.({ preventScroll: true })
    setLocatedTable(locateTableNumber)
    const timer = setTimeout(() => setLocatedTable(null), 2000)
    return () => clearTimeout(timer)
  }, [locateTableNumber, locateRequestId, floor])

  // 縮放：100%＝「全貌」——整層樓剛好塞進可視區（SVG meet），不必捲動就看到每張桌（Barry 2026-10-17）。
  // ＋ 放大整張實體布局（不擴張單桌熱區、相鄰桌不互相遮住），要點小桌時再放大；− 最小到 50%。
  // 舊版以「最短桌邊 ≥44px」為下限強制撐大地圖、一進來就要捲動——尖峰時看不到全貌，店主要求改回全貌優先。
  const ZOOM_MIN = 0.5, ZOOM_MAX = 3, ZOOM_STEP = 0.25
  const fitPct = `${zoom * 100}%`
  const phoneFitActive = phoneFit && !expanded // 放大視圖是 fixed 全屏、高度明確，照原本的 % 縮放
  return (
    <div ref={mapRef} aria-modal={expanded ? true : undefined} className={expanded ? 'fixed inset-3 z-[80] bg-white rounded-xl shadow-xl flex flex-col p-3' : `h-full min-h-0 flex flex-col${phoneFit ? ' phone:h-auto' : ''}`} role={expanded ? 'dialog' : undefined} aria-label={expanded ? `${floor} 放大桌況圖` : undefined}>
      <div className="flex items-center gap-2 phone:gap-1 flex-wrap mb-2 shrink-0">
        {expanded && onFloorChange && (
          <div role="group" aria-label="切換樓層" className="hidden phone:inline-flex gap-1 mr-1">
            {['1F', '2F'].map(f => (
              <button key={f} type="button" aria-pressed={f === floor} onClick={() => onFloorChange(f)}
                className={`min-h-[44px] min-w-[44px] rounded-lg border text-sm font-bold ${f === floor ? 'bg-chicken-brown text-white' : ''}`}>{f}</button>
            ))}
          </div>
        )}
        <button type="button" aria-label="縮小地圖" disabled={zoom <= ZOOM_MIN} onClick={() => setZoom(v => Math.max(ZOOM_MIN, v - ZOOM_STEP))} className="min-h-[44px] min-w-[44px] rounded-lg border">−</button>
        <span className="text-xs tabular-nums min-w-[2.5rem] text-center">{zoom === 1 ? '全貌' : `${Math.round(zoom * 100)}%`}</span>
        <button type="button" aria-label="放大地圖" disabled={zoom >= ZOOM_MAX} onClick={() => setZoom(v => Math.min(ZOOM_MAX, v + ZOOM_STEP))} className="min-h-[44px] min-w-[44px] rounded-lg border">＋</button>
        {zoom !== 1 && <button type="button" onClick={() => setZoom(1)} className="min-h-[44px] px-3 rounded-lg border text-xs font-bold">看全貌</button>}
        <button type="button" aria-pressed={rotated} onClick={() => setRotated(!rotated)} title="整層地圖轉 180°（只影響這台裝置的顯示）"
          className={`min-h-[44px] px-3 phone:px-2 rounded-lg border text-xs font-bold ${rotated ? 'bg-chicken-brown/10' : ''}`}>⟲ 轉向</button>
        <button type="button" onClick={() => { setZoom(1); setExpanded(v => !v) }} className="min-h-[44px] px-3 phone:px-2 rounded-lg border text-xs font-bold">{expanded ? '關閉放大視圖' : '放大視圖'}</button>
        {!expanded && toolbarExtra}
        {toolbarEnd || <span className="text-[11px] text-chicken-brown/60">{zoom > 1 ? "可捲動地圖" : ""}<span className="phone:hidden">{zoom > 1 ? " · " : ""}Tab 選桌，Enter／空白鍵開啟</span></span>}
      </div>
      {/* 只有放大（真的能在地圖裡捲）時才 contain：全貌時 viewport 沒東西可捲，contain 會把手指吃掉、外層整頁捲到一半卡住（規劃頁、團單圈桌、手機現場頁） */}
      <div ref={viewportRef} data-map-phone-viewport={phoneFitActive ? '' : undefined} className="overflow-auto min-h-0 flex-1" style={{ overscrollBehavior: zoom > 1 ? 'contain' : 'auto', ...(phoneFitActive ? { '--map-zoom': zoom, '--map-ar': viewBox.width / viewBox.height } : null) }}>
    <svg
      viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.width} ${viewBox.height}`}
      preserveAspectRatio="xMidYMid meet"
      style={{ width: fitPct, height: fitPct, margin: zoom < 1 ? '0 auto' : undefined }}
      aria-label={`${floor} 桌況圖`}
      className="block"

    >
      {/* 焦點環只在鍵盤操作（:focus-visible）時顯示，畫在桌外圈的獨立 rect（TableShape 的 FocusRing），不改桌本體邊框——
          所以最後一張被點的桌不會再被黑色點線蓋掉「選中」樣式（B3）。色值來自 statusColors.FOCUS_RING。 */}
      <style>{`g[role="button"]:focus { outline: none; } g[role="button"]:focus-visible > .table-focus-ring { display: inline; opacity: 1; stroke: ${FOCUS_RING.color}; stroke-dasharray: ${FOCUS_RING.dash}; }`}</style>
      {/* 樓層浮水印已移除（2026-10-17：留白縮到 16 後會疊在牆與醬料台上；樓層看頂列 1F／2F 切換） */}

      {/* 透明命中層（最底層）：只接住「桌與桌之間的空白」上的點擊，再依距離判給 44px 範圍內最近的桌 */}
      {liveMode && hitTables.length > 0 && (
        <rect data-testid="table-hit-layer" aria-hidden="true" x={viewBox.x} y={viewBox.y} width={viewBox.width} height={viewBox.height}
              fill="none" pointerEvents="all" onClick={onHitLayerClick} />
      )}

      {/* 設施標示（桌位底下） */}
      <FixtureLayer items={fixtureItems} />

      {/* 併桌連結線（桌子底下）：只在桌與桌之間的空白露出，不蓋桌面填色；接邊的併桌只靠桌上的「併」小標 */}
      {comboLinkList.length > 0 && (
        <g pointerEvents="none" data-testid="combo-links">
          {comboLinkList.map(l => (
            <line key={`${l.bookingId}-${l.from}-${l.to}`} data-combo-link={`${l.from}-${l.to}`} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2}
                  stroke={COMBO_STYLE.link} strokeWidth={COMBO_STYLE.linkWidth} strokeOpacity={COMBO_STYLE.linkOpacity}
                  strokeDasharray={COMBO_STYLE.linkDash} strokeLinecap="round" />
          ))}
        </g>
      )}

      {floorTables.map(t => {
        // 統一佔用視圖（日期+場次）：散客暖色 / 團客冷色 / 空桌淺色；不吃今日即時狀態。
        if (scopedMode) {
          const occ = scopedDayTurns ? null : scopedByTable[t.number]
          const occTurns = scopedDayTurns ? scopedDayTurns[t.number] : occ ? null : scopedOverlapTurns[t.number]
          const occState = occ ? occ.kind : occTurns?.length ? (scopedDayTurns ? 'day' : 'overlap') : 'free'
          const occLabel = occ?.kind === 'walkin' ? (occ.booking?.name || '散客')
            : occ?.kind === 'group' ? (occ.group?.agencyName || '團體')
            : ''
          return (
            <TableShape
              key={t.number}
              table={t}
              presentation={tablePresentation[t.number]}
              settings={settings}
              isSelected={selectedTableNumber === t.number}
              occState={occState}
              occLabel={occLabel}
              occTurns={occTurns}
              occHighlight={scopedHighlightTables.includes(t.number)}
              occDimmed={scopedClosed}
              focusRing={scopedFocusTables.includes(t.number)}
              outNote={outNoteFor(t)}
              zoneColor={zoneColorOf(t.zoneId)}
              onClick={clickHandlers[t.number]}
            />
          )
        }
        // 規劃模式：完全略過今日即時狀態（booking/指派），只看 plan 狀態
        if (planningMode) {
          const planState = selectedTables.includes(t.number)
            ? 'selected'
            : blockedTables.includes(t.number)
              ? 'blocked'
              : 'available'
          return (
            <TableShape
              key={t.number}
              table={t}
              presentation={tablePresentation[t.number]}
              settings={settings}
              isSelected={selectedTableNumber === t.number}
              planState={planState}
              outNote={outNoteFor(t)}
              zoneColor={zoneColorOf(t.zoneId)}
              onClick={clickHandlers[t.number]}
            />
          )
        }
        const booking = t.currentBookingId ? bookingMap[t.currentBookingId] : null
        const displayTable = diningTablePresentation(t, booking, tables)
        const isSelected = selectedTableNumber === t.number || selectedTableNumbers.includes(t.number)
        const isHighlight = assignMode && highlightTables.includes(t.number)
        const isAssignSuggestion = assignMode && suggestionTable === t.number
        const isPendingConfirm = assignMode && pendingConfirmTable === t.number
        const isJustAssigned = justAssignedTable === t.number
        // 團保桌桌面顯示「HH:MM 團保」取代「可入座」：忙碌時不必點開抽屜就知道別帶散客。
        // 司領桌（司機+領隊）改顯示「司領桌」，與旅客團保桌一眼區隔。
        const hold = groupHoldTables[t.number]
        const holdBatch = hold?.holds?.[0]?.batch
        const holdLabel = t.status === 'vacant' && hold?.holds?.length
          ? (holdBatch?.isEscort ? '司領桌' : `${holdBatch?.timeSlot || ''} 團保`.trim())
          : null
        // 預配標記：空桌但已被今日訂位預先配走（預配不動桌況、桌仍綠色可入座）。
        // 團保優先（實心紫色已表達更強的保留語意）；桌面下緣以「📌 時段 預配」提示。
        const pre = preassignTables[t.number]
        const preassignLabel = t.status === 'vacant' && !holdLabel && pre
          ? `${pre.timeSlot} 預配`.trim()
          : null
        return (
          <TableShape
            key={t.number}
            table={displayTable}
            presentation={tablePresentation[t.number]}
            booking={booking}
            settings={settings}
            isSelected={isSelected}
            isHighlight={isHighlight || String(locatedTable) === String(t.number)}
            isAssignSuggestion={isAssignSuggestion}
            isPendingConfirm={isPendingConfirm}
            isJustAssigned={isJustAssigned}
            isDimmed={assignMode && !highlightTables.includes(t.number)}
            groupHoldLabel={holdLabel}
            preassignLabel={preassignLabel}
            outNote={isOccupied(t) ? '' : outNoteFor(t)}
            outClickable={!assignMode}
            zoneColor={zoneColorOf(t.zoneId)}
            now={displayTable.status === 'dining' ? now : 0}
            comboTag={comboByTable[String(t.number)]?.label || ''}
            comboWith={comboByTable[String(t.number)]?.others.join('、') || ''}
            onClick={clickHandlers[t.number]}
          />
        )
      })}

      {/* 今日團體 hold 唯讀疊加：空桌團保已由 TableShape 以實心紫色桌面表示，不再疊框；
          只有「非空桌但被 hold」（如待清桌接下一梯）才畫紫色虛線提示 + 「團」標記。
          色相跟著 GROUP_HOLD_COLOR 走（2026-08 團保從靛藍改紫，避免跟新的訂位藍混淆），
          文字色沿用同色相加深版本，維持與 TableShape 的團保視覺一致。 */}
      {!planningMode && floorTables.map(t => {
        const hold = groupHoldTables[t.number]
        if (!hold || t.status === 'vacant') return null
        const rot = Number(t.rotation) || 0
        const holdTransform = rot ? `rotate(${rot} ${t.x + t.w / 2} ${t.y + t.h / 2})` : undefined
        return (
          <g key={`hold-${t.number}`} pointerEvents="none" transform={holdTransform}>
            <rect x={t.x - 3} y={t.y - 3} width={t.w + 6} height={t.h + 6} rx={11}
                  fill="none" stroke={GROUP_HOLD_COLOR.stroke} strokeWidth={2.5} strokeDasharray="5 3" opacity={0.9} />
            <text x={t.x + t.w - 7} y={t.y + 15} fontSize={11} fontWeight={800} fill={GROUP_HOLD_COLOR.text} textAnchor="end" pointerEvents="none">團</text>
          </g>
        )
      })}
    </svg>
      </div>
    </div>
  )
}
