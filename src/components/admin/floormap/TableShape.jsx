// 單張桌位 SVG 元件 — 在 FloorMap 內被 render
// 用餐時長階段視覺：
//   0-(用餐時間-30) 分：正常
//   接近用餐時間：黃色光暈
//   超過用餐時間/清桌緩衝：加深與警示
// 配色原則「平靜 vs 需處理」：不需動作的桌（可入座/已預訂）用淡色低存在感，
// 需要動作的桌（用餐中/待清/超時/團保）才用實心色跳出。色相語義：
//   綠=可入座（淡）/ 藍=已預訂＋預配（淡；預配用虛線框表示桌實體仍空）/ 橙=用餐 /
//   黃=待清（與橙以飽和度區隔）/ 紅=超時 / 靛=團保 / 灰=不可用
// 每格 fill 各自帶 text 色，淡底用深字、實心用白字（對比 ≥4.5:1）。
//
// 旋轉與分區（2026-06 桌位佈局升級）：
//   - 桌可帶 rotation（度）：外層 <g> 套 rotate(rot 中心)，桌號/人數文字再反向 rotate(-rot 中心)
//     抵銷，永遠水平易讀（文字維持在桌中心、桌框繞中心轉）。
//   - zoneColor（由 FloorMap 依 zoneId 解析）：只在桌左上角畫小圓點，★ 絕不取代 status 填色，
//     確保「桌況圖色彩語義不可回退」。整桌填分區色只發生在 LayoutEditor 內。
//   - 字級啟發式改用 min(w,h)：自由縮放後 h 不再恆為 75。
import { memo } from 'react'
import { seatedMinutes, seatedElapsedLabel, stageOf } from '../../../utils/diningStage'
import { STATUS_COLOR, GROUP_HOLD_COLOR, PREASSIGN_COLOR, DINING_STAGE_FILL, SELECTION_STYLE, FOCUS_RING, COMBO_STYLE, OVERLAP_STYLE } from './statusColors'
import { Check, TriangleAlert } from 'lucide-react'

// 超時桌的邊框色（現場圖與圖例「超時」同一個色，圖例從這裡取）
export const OVERTIME_STROKE = '#7f1d1d'

// 配色層級「可坐醒目 vs 佔用降噪」（2026-07 依店家反饋反轉 PR#52）：
//   可入座＝實心綠跳出（領檯第一眼要找的就是空桌）；用餐中/預訂/團保＝低彩度降噪；
//   需處理狀態（待清＝琥珀、超時＝紅，見 DINING_STAGE_FILL）仍保留醒目色。
// 2026-08：色值本身收斂進 ./statusColors.js（單一來源，圖例/pill/排程視圖同步引用），
// 這裡只留語義排版邏輯。

// 桌上顯示的訂位客人姓名截斷保護：桌寬有限（預設 80 unit），姓名用 JS 依 fontSize 與桌寬
// 動態算可容納字數，超過才截斷加「…」（不用 CSS，避免不同瀏覽器截斷行為不一致）。
function truncateGuestName(name, w, fontSize) {
  const s = String(name || '')
  if (!s) return ''
  const charWidth = fontSize * 1.05   // 中文全形字寬約等於 fontSize，留一點安全係數
  const maxChars = Math.max(1, Math.floor((w - 12) / charWidth))
  if (s.length <= maxChars) return s
  return s.slice(0, Math.max(1, maxChars - 1)) + '…'
}

// 鍵盤焦點環（只在 :focus-visible 顯示，CSS 在 FloorMap）。獨立 rect、不碰桌本體邊框，所以不會蓋掉選中樣式。
// 平常 display:none（只在 :focus-visible 由 FloorMap 的 <style> 打開）：不顯示時也不算進桌的外框尺寸——
// 否則每張桌的 getBoundingClientRect 都多出一圈 gap（量桌子大小、量與復原欄距離都會失真）。
function FocusRing({ x, y, w, h }) {
  const g = FOCUS_RING.gap
  return (
    <rect className="table-focus-ring" x={x - g} y={y - g} width={w + g * 2} height={h + g * 2} rx={12}
          fill="none" stroke={FOCUS_RING.color} strokeWidth={FOCUS_RING.width}
          opacity={0} display="none" pointerEvents="none" />
  )
}

// 選中徽章 ✓：貼在桌框右上角。桌可能旋轉，座標先依桌中心旋轉到實際角點，再放進「反旋」的文字群組裡（保持水平）。
function SelectedBadge({ x, y, w, h, rot }) {
  const cx = x + w / 2, cy = y + h / 2
  const rad = (rot * Math.PI) / 180
  const dx = w / 2 - 3, dy = -h / 2 + 3          // 右上角往內縮 3
  const bx = cx + dx * Math.cos(rad) - dy * Math.sin(rad)
  const by = cy + dx * Math.sin(rad) + dy * Math.cos(rad)
  const S = SELECTION_STYLE.selected
  return (
    <g data-selected-badge="true" pointerEvents="none">
      <circle cx={bx} cy={by} r={9} fill={S.badgeFill} stroke="#ffffff" strokeWidth={1.5} />
      <path d={`M ${bx - 4} ${by} L ${bx - 1} ${by + 3} L ${bx + 4.5} ${by - 3.2}`}
            fill="none" stroke={S.badgeText} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
    </g>
  )
}

// 併桌同組小標（2026-11-27 C 包）：桌框上緣置中的小膠囊「王・併」，一半在桌外（島內上下間距 15 unit，凸出 9 不碰鄰桌）、
// 一半壓在桌框上緣——不蓋桌號與桌面填色（status 色語義不變）。放在反旋的文字群組裡，桌子旋轉時字維持水平。
function ComboTag({ label, cx, y }) {
  const fs = 13
  const textW = [...label].reduce((w, c) => w + (/[\u2E80-\uFFFF]/.test(c) ? fs : fs * 0.6), 0)
  const pw = textW + 10, ph = 17
  return (
    <g data-combo-tag={label} pointerEvents="none">
      <rect x={cx - pw / 2} y={y - 9} width={pw} height={ph} rx={8.5}
            fill={COMBO_STYLE.pillFill} stroke={COMBO_STYLE.pillStroke} strokeWidth={1.2} />
      <text x={cx} y={y + 4} fontSize={fs} fontWeight={800} fill={COMBO_STYLE.pillText} textAnchor="middle">{label}</text>
    </g>
  )
}

const TURN_FILL = { walkin: '#c2410c', group: '#3730a3', done: '#64748b' }

const turnsText = (turns) => (turns || []).map(t => `${t.timeSlot} ${t.name}${t.done ? '（已離席）' : ''}`).join('、')

// 一行字在桌寬內能用多大（中文字寬≈1 個字級、數字冒號≈0.58）；最小 9，再放不下就截字
const MIN_TURN_FONT = 9
const emOf = (text) => [...text].reduce((n, c) => n + (c.charCodeAt(0) < 128 ? 0.58 : 1), 0)
function fitText(text, w, max) {
  let t = text
  while (t.length > 1 && emOf(t) * MIN_TURN_FONT > w) t = t.slice(0, -1)
  return { text: t, size: Math.min(max, w / emOf(t)) }
}

// 文字永遠水平，桌子轉了以後能放字的寬高：0／180 度照原樣、90／270 度對調、斜的取短邊（保守，不擠出桌框）
function uprightBox(w, h, rot) {
  if (rot % 180 === 0) return { w, h }
  if (rot % 90 === 0) return { w: h, h: w }
  const side = Math.min(w, h)
  return { w: side, h: side }
}

// 統一佔用視圖的「時間＋姓名」桌面（全天／前場還在用餐共用）：桌號與人數擠成一行，空間讓給客人。
//   一組＝時間、姓名各一行放大；多組＝逐行「12:00 陳小姐」；放不下時最後一行寫「＋N 組」（讀屏名仍列全部）。
//   chips＝每組一塊底色（全天：散客橘、團客靛、已離席灰＋劃線）；false＝直接寫在桌色上（淺色桌）。
function TurnsFace({ number, capacity, turns, cx, cy, w, h, color, chips }) {
  const HEAD = 23
  const MIN_LINE = 13
  const top = cy - h / 2 + HEAD
  const room = h - HEAD - 2.5
  const rows = Math.max(1, Math.floor(room / MIN_LINE))
  const single = turns.length === 1 && rows >= 2
  const shown = single || turns.length <= rows ? turns : turns.slice(0, rows - 1)
  const rest = turns.length - shown.length
  const blocks = [
    ...shown.map(t => ({ key: t.key, texts: single ? [t.timeSlot, String(t.name || '')] : [`${t.timeSlot} ${t.name || ''}`], fill: t.done ? TURN_FILL.done : TURN_FILL[t.kind], done: t.done })),
    ...(rest ? [{ key: 'rest', texts: [`＋${rest} 組`], fill: TURN_FILL.done }] : []),
  ]
  const blockH = Math.min(single ? 44 : 20, room / blocks.length)
  const lineH = single ? blockH / 2 : blockH
  return (
    <g pointerEvents="none" data-turns-face={number}>
      <text x={cx} y={top - 6} textAnchor="middle" fill={color}>
        <tspan fontSize={16} fontWeight={900}>{number}</tspan>
        <tspan fontSize={10.5} fontWeight={700} dx={4}>{capacity}人</tspan>
      </text>
      {blocks.map((b, i) => (
        <g key={b.key}>
          {chips && <rect x={cx - w / 2 + 2.5} y={top + i * blockH} width={w - 5} height={blockH - 1.5} rx={3} fill={b.fill} />}
          {b.texts.map((raw, r) => {
            const { text, size } = fitText(raw, w - 9, Math.min(17, lineH - 2.5))
            return (
              <text key={r} x={cx} y={top + i * blockH + (r + 0.5) * lineH - 0.75 + size * 0.36} fontSize={Math.round(size * 10) / 10} fontWeight={800}
                    fill={chips ? '#ffffff' : color} textAnchor="middle" textDecoration={b.done ? 'line-through' : undefined}>{text}</text>
            )
          })}
        </g>
      ))}
    </g>
  )
}

// React.memo（見檔尾）：FloorMap 一層 50+ 張桌，任何一張桌變動都會讓 FloorMap 重繪；
// memo 後 props 沒變的桌直接跳過（FloorMap 端已保證 onClick / table / settings 參考穩定）。
function TableShape({
  table,
  booking,                    // 對應的 reservation（reserved / dining 狀態才有）
  settings = {},
  now = 0,                    // 用餐計時基準（FloorMap 每 15 秒更新、只傳給 dining 桌）；0 = 用當下時間
  isSelected = false,
  isHighlight = false,
  isDimmed = false,
  isAssignSuggestion = false,  // 指派模式：被推薦的最佳桌（綠閃）
  isPendingConfirm = false,    // 二步確認：待確認的桌（醒目高亮）
  isJustAssigned = false,      // 剛指派完的桌（綠閃後熄）
  planState = null,            // 規劃模式：'selected' | 'blocked' | 'available'（藍紫色系，與今日即時圖區隔）
  occState = null,             // 統一佔用視圖（日期+場次）：'walkin'(暖) | 'group'(冷) | 'free'(淺)
  occLabel = '',               // 統一佔用視圖：佔用者顯示名（散客姓名 / 團客旅行社）
  occSub = '',                 // 統一佔用視圖：次要說明（人數·時段 / 梯次·時段）
  occTurns = null,             // 統一佔用視圖：'day'＝當天所有客人；'overlap'＝別場次時間重疊的客人 [{ key, kind, timeSlot, name, done }]
  occHighlight = false,        // 統一佔用視圖：預先配桌模式中、可選的空桌高亮
  occDimmed = false,           // 統一佔用視圖：場次已關閉時整體淡化
  focusRing = false,           // 統一佔用視圖：時間軸點團 → 白圈脈動標示該團座位
  groupHoldLabel = null,       // 今日團體保留桌：vacant 桌面改顯示「HH:MM 團保」取代「可入座」
  preassignLabel = null,       // 今日預配桌：vacant 桌面改顯示「📌 HH:MM 預配」（預配不動桌況，僅視覺提示）
  outNote = '',                // 維修停用（地圖日期落在維修窗內）：與永久停用同樣置灰，顯示 🛠 標籤
  outClickable = false,        // 僅現場即時圖開啟：點維修桌可開抽屜「結束維修」；規劃/統一視圖維持不可點
  zoneColor = null,            // 分區色（依 zoneId 解析）：只在左上角畫小圓點，不蓋 status 填色
  presentation = null,
  comboTag = '',               // 今日即時圖：併桌同組小標（「王・併」，見 utils/comboTables）；空字串＝不是併桌
  comboWith = '',              // 今日即時圖：同組其他桌號（「110、113」），併進讀屏名
  onClick,
}) {
  const { x, y, w, h, capacity, status, isActive, number } = table
  const stateLabel = presentation?.statusLabel || (!isActive ? '已停用' : outNote ||
    (planState ? ({ selected: '已選', blocked: '已被佔', available: '可選' }[planState]) :
    occState ? ({ free: '可選', walkin: '散客占用', group: '團體占用', day: `當天 ${turnsText(occTurns)}`, overlap: `別場次用餐時間重疊 ${turnsText(occTurns)}` }[occState]) :
    groupHoldLabel || preassignLabel || ({ vacant: '可入座', reserved: '已預訂', dining: '用餐中', cleaning: '待清桌', blocked: '臨時不可用' }[status]) || '狀態待確認'))
  const interactive = !!onClick && isActive && (!outNote || outClickable)
  const semantics = {
    'data-table-number': number,
    role: 'button', tabIndex: interactive ? 0 : -1,
    'aria-disabled': !interactive || undefined,
    'aria-pressed': isSelected || planState === 'selected',
    'aria-label': `${number}桌，${capacity}人，${stateLabel}${presentation?.availabilityLabel ? `，${presentation.availabilityLabel}` : ''}${presentation?.unavailableReason ? `，${presentation.unavailableReason}` : ''}${comboWith ? `，與 ${comboWith} 併桌` : ''}`,
    onKeyDown: (event) => {
      if (interactive && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault(); onClick(event)
      }
    },
  }

  // 旋轉：外層 <g> 繞桌中心轉 rot 度；文字群組再反轉抵銷，保持水平。
  const cx = x + w / 2
  const cy = y + h / 2
  const rot = Number(table.rotation) || 0
  const gTransform = rot ? `rotate(${rot} ${cx} ${cy})` : undefined
  const textTransform = rot ? `rotate(${-rot} ${cx} ${cy})` : undefined
  // 字級依較短邊判定（自由縮放後 h 不再恆為 75）
  const small = Math.min(w, h) <= 80
  // 單純空桌：綠底即可入座，不另寫狀態字（有下組／預配／團保／時段衝突時仍顯示第三行）
  const plainVacant = status === 'vacant' && !presentation?.hasTimeConflict && !groupHoldLabel && !preassignLabel
    && !presentation?.nextReservation?.timeSlot && !presentation?.unavailableReason

  // 分區角點（左上）：避開右上的「團」疊框標記與焦點環。
  const zoneDot = zoneColor ? (
    <circle cx={x + 9} cy={y + 9} r={4.5} fill={zoneColor} stroke="#ffffff" strokeWidth={1.2} pointerEvents="none" />
  ) : null

  // 永久停用或維修中：置灰虛線、不參與任何模式的狀態渲染。
  // 預設不可點（規劃圈桌等流程的安全防線）；只有現場即時圖傳 outClickable 讓店員點開結束維修。
  if (!isActive || outNote) {
    const clickable = isActive && outNote && outClickable
    return (
      <g {...semantics} style={{ opacity: 0.35, cursor: clickable ? 'pointer' : 'default' }} onClick={clickable ? onClick : undefined} transform={gTransform}>
        <rect x={x} y={y} width={w} height={h} rx={6}
              fill="#e5e0d8" stroke="#3a2e26" strokeWidth={1} strokeDasharray="3 3"/>
        {zoneDot}
        <g transform={textTransform}>
          <text x={cx} y={cy - (outNote ? 4 : -4)} fontSize={16} fontWeight={800} fill="#8a7e72" textAnchor="middle" pointerEvents="none">{number}</text>
          {outNote && (
            <text x={cx} y={cy + 12} fontSize={9} fontWeight={700} fill="#b45309" textAnchor="middle" pointerEvents="none">
              {outNote.length > 7 ? '維修中' : outNote}
            </text>
          )}
        </g>
      </g>
    )
  }

  // === 規劃模式（日期維度預排）===
  // 完全不吃今日即時狀態（status/seatedAt/booking），改用藍紫色系，與今日即時圖明確區隔。
  if (planState) {
    const P = {
      selected:  { fill: '#4f46e5', stroke: '#3730a3', text: '#ffffff', label: '已選' },
      blocked:   { fill: '#94a3b8', stroke: '#64748b', text: '#ffffff', label: '已被佔' },
      available: { fill: '#e2e8f0', stroke: '#94a3b8', text: '#334155', label: '可選' },
    }[planState] || { fill: '#e2e8f0', stroke: '#94a3b8', text: '#334155', label: '可選' }
    const stroke = isSelected ? '#4f46e5' : P.stroke
    const strokeWidth = isSelected ? 3 : 1.5
    return (
      <g {...semantics} onClick={onClick} style={{ cursor: planState === 'blocked' ? 'not-allowed' : 'pointer' }} transform={gTransform}>
        <FocusRing x={x} y={y} w={w} h={h} />
        <rect x={x} y={y} width={w} height={h} rx={8}
              fill={P.fill} stroke={stroke} strokeWidth={strokeWidth}
              strokeDasharray={planState === 'blocked' ? '4 3' : null} />
        {zoneDot}
        <g transform={textTransform}>
          <text x={cx} y={y + (small ? 25 : 28)}
                fontSize={small ? 20 : 22} fontWeight={900} fill={P.text} textAnchor="middle" pointerEvents="none">
            {number}
          </text>
          <text x={cx} y={y + (small ? 44 : 48)}
                fontSize={small ? 13 : 14} fontWeight={700} fill={P.text} opacity={0.95} textAnchor="middle" pointerEvents="none">
            {capacity} 人
          </text>
          {planState === 'selected'
            ? <IconLabel icon={Check} text="已選" cx={cx} y={y + h - 8} fontSize={9} fontWeight={700} fill={P.text} opacity={0.9} />
            : (
              <text x={cx} y={y + h - 8}
                    fontSize={9} fontWeight={700} fill={P.text} opacity={0.9} textAnchor="middle" pointerEvents="none">
                {P.label}
              </text>
            )}
        </g>
      </g>
    )
  }

  // === 統一佔用視圖（日期 + 場次）===
  // 散客暖色、團客冷色、空桌淺色；與今日即時圖（status 驅動）、規劃圖（planState）皆區隔。
  if (occState) {
    const O = {
      walkin: { fill: '#ea580c', stroke: '#c2410c', text: '#ffffff' },
      group:  { fill: '#4f46e5', stroke: '#3730a3', text: '#ffffff' },
      free:   { fill: '#e2e8f0', stroke: '#94a3b8', text: '#334155' },
      day:    { fill: '#ffffff', stroke: '#64748b', text: '#334155' },
      overlap: OVERLAP_STYLE[occTurns?.[0]?.kind] || OVERLAP_STYLE.walkin,
    }[occState] || { fill: '#e2e8f0', stroke: '#94a3b8', text: '#334155' }
    const stroke = isSelected ? SELECTION_STYLE.selected.stroke : occHighlight ? SELECTION_STYLE.highlight.stroke : O.stroke
    const strokeWidth = isSelected ? SELECTION_STYLE.selected.strokeWidth : occHighlight ? SELECTION_STYLE.highlight.strokeWidth : 1.5
    return (
      <g {...semantics} onClick={onClick} style={{ cursor: 'pointer', opacity: occDimmed ? 0.5 : 1, filter: isSelected ? SELECTION_STYLE.selected.shadow : undefined }} className={occHighlight ? 'animate-pulse' : ''} transform={gTransform}>
        <FocusRing x={x} y={y} w={w} h={h} />
        {/* 時間軸點團跳地圖：白圈脈動標示這團坐哪（深靛外暈撐在淺底/靛底都讀得出，白環在其上吸睛） */}
        {focusRing && (
          <>
            <rect x={x - 6} y={y - 6} width={w + 12} height={h + 12} rx={13}
                  fill="none" stroke="#312e81" strokeWidth={6} opacity={0.5} className="animate-pulse" />
            <rect x={x - 6} y={y - 6} width={w + 12} height={h + 12} rx={13}
                  fill="none" stroke="#ffffff" strokeWidth={3} className="animate-pulse" />
          </>
        )}
        <rect x={x} y={y} width={w} height={h} rx={8}
              fill={O.fill} stroke={stroke} strokeWidth={strokeWidth}
              strokeDasharray={occHighlight ? '4 2' : null} />
        {zoneDot}
        {isSelected && <g transform={textTransform}><SelectedBadge x={x} y={y} w={w} h={h} rot={rot} /></g>}
        <g transform={textTransform}>
          {occTurns?.length ? <TurnsFace number={number} capacity={capacity} turns={occTurns} chips={occState === 'day'} cx={cx} cy={cy} {...uprightBox(w, h, rot)} color={O.text} /> : <>
          <text x={cx} y={y + (small ? 24 : 26)} fontSize={small ? 19 : 21} fontWeight={900} fill={O.text} textAnchor="middle" pointerEvents="none">{number}</text>
          <text x={cx} y={y + (small ? 40 : 41)} fontSize={small ? 12 : 13} fontWeight={700} fill={O.text} opacity={0.95} textAnchor="middle" pointerEvents="none">{capacity}人</text>
          </>}
          {occLabel && (
            <text x={cx} y={y + h - 8} fontSize={12} fontWeight={800} fill={O.text} textAnchor="middle" pointerEvents="none">
              {occLabel.length > 5 ? occLabel.slice(0, 5) : occLabel}
            </text>
          )}
        </g>
      </g>
    )
  }

  // === 計算用餐時長階段（僅 dining）===
  const minutes = (status === 'dining' && table.seatedAt) ? seatedMinutes(table.seatedAt, now || Date.now()) : 0
  const stage = status === 'dining' ? stageOf(minutes, settings) : null
  const isOvertimeStage = stage === 'overtime' || stage === 'buffer-overtime'

  // 填色：vacant 被團 hold → 實心紫色；vacant 被預配 → 訂位藍（虛線框）；
  // dining 用 stage 對應顏色；其餘用基本 status color。
  // 預配改藍是為了讓「訂位卡寫已指派、地圖卻是綠色可入座」不再互相矛盾（見 statusColors.PREASSIGN_COLOR）；
  // 團保優先——實心紫已表達更強的保留語意，且 FloorMap 已保證兩個 label 不會同時傳進來。
  const isGroupHold = status === 'vacant' && !!groupHoldLabel
  const isPreassigned = status === 'vacant' && !isGroupHold && !!preassignLabel
  const palette = isGroupHold ? GROUP_HOLD_COLOR
    : isPreassigned ? PREASSIGN_COLOR
    : (STATUS_COLOR[status] || STATUS_COLOR.vacant)
  let fill = palette.fill
  let textColor = palette.text   // 淡底用深字、實心用白字
  if (status === 'dining' && stage) {
    // 現場降噪（方向 B）：超時不再整塊紅底白字，底色與用餐中相同（暖灰褐），例外只靠紅框＋紅字表達。
    // DINING_STAGE_FILL 的 overtime 紅仍留給別的視圖，這裡不吃。
    fill = isOvertimeStage ? DINING_STAGE_FILL.normal : DINING_STAGE_FILL[stage]
    textColor = palette.text
  }

  // 邊框：選中 / 高亮優先；超時也用紅邊。base 寬度依狀態各自帶（見 statusColors.js），
  // 讓淡底狀態的色框讀得出語義（已預訂加粗到 3px、團保 2.5px，與用餐中的 2px 拉開層次）。
  let stroke = palette.stroke
  let strokeWidth = palette.strokeWidth || 2
  let strokeDash = palette.strokeDash || null   // 目前只有預配帶虛線（桌實體仍空）
  let className = ''

  // 這幾個覆蓋分支的邊框表達的是「當下的模式」而非桌況，故一併清掉狀態帶來的虛線
  // （預配桌被選中時該讀成紅色實線選取框，不是紅色虛線的另一種狀態）。
  // 選取／模式覆蓋層的樣式全部來自 statusColors.SELECTION_STYLE（見該處說明）。
  // 選中＝實心粗框＋✓徽章＋浮起陰影；暫選／建議＝虛線、不脈動；剛指派＝細實線。
  if (isSelected) { const S = SELECTION_STYLE.selected; stroke = S.stroke; strokeWidth = S.strokeWidth; strokeDash = null }
  else if (isPendingConfirm) { const S = SELECTION_STYLE.pending; stroke = S.stroke; strokeWidth = S.strokeWidth; strokeDash = S.strokeDash }
  else if (isAssignSuggestion) { const S = SELECTION_STYLE.suggest; stroke = S.stroke; strokeWidth = S.strokeWidth; strokeDash = S.strokeDash }
  else if (isJustAssigned) { const S = SELECTION_STYLE.justAssigned; stroke = S.stroke; strokeWidth = S.strokeWidth; strokeDash = S.strokeDash }
  else if (isHighlight) { const S = SELECTION_STYLE.highlight; stroke = S.stroke; strokeWidth = S.strokeWidth; strokeDash = S.strokeDash }
  else if (isOvertimeStage) { stroke = OVERTIME_STROKE; strokeWidth = 3 }
  else if (stage === 'late') { stroke = '#9a3412'; strokeWidth = 2 }

  const opacity = isDimmed ? 0.35 : 1

  return (
    <g {...semantics} onClick={onClick} style={{ cursor: 'pointer', opacity, filter: isSelected ? SELECTION_STYLE.selected.shadow : undefined }} className={className} transform={gTransform}>
      <title>{semantics['aria-label']}</title>
      {/* 即將結束：橘色光暈（還有時間，提醒留意） */}
      {stage === 'late' && (
        <rect x={x - 3} y={y - 3} width={w + 6} height={h + 6} rx={10}
              fill="none" stroke="#fb923c" strokeWidth={2} opacity={0.7} />
      )}
      {/* 已超時：紅色光暈（需立即處理） */}
      {(stage === 'overtime' || stage === 'buffer-overtime') && (
        <rect x={x - 4} y={y - 4} width={w + 8} height={h + 8} rx={11}
              fill="none" stroke="#dc2626" strokeWidth={3} opacity={0.85} />
      )}
      {/* 二步確認：待確認桌的醒目琥珀光暈 */}
      {isPendingConfirm && !isSelected && (
        <rect x={x - 5} y={y - 5} width={w + 10} height={h + 10} rx={12}
              fill="none" stroke={SELECTION_STYLE.pending.halo} strokeWidth={2} opacity={0.6} />
      )}
      {isJustAssigned && !isSelected && (
        <rect x={x - 5} y={y - 5} width={w + 10} height={h + 10} rx={12}
              fill="none" stroke={SELECTION_STYLE.justAssigned.halo} strokeWidth={2} opacity={0.6} />
      )}
      <FocusRing x={x} y={y} w={w} h={h} />

      <rect x={x} y={y} width={w} height={h} rx={8}
            fill={fill} stroke={stroke} strokeWidth={strokeWidth} strokeDasharray={strokeDash} />
      {zoneDot}
      {isSelected && <g transform={textTransform}><SelectedBadge x={x} y={y} w={w} h={h} rot={rot} /></g>}
      {comboTag && <g transform={textTransform}><ComboTag label={comboTag} cx={cx} y={y} /></g>}

      <g transform={textTransform}>
        {status === 'reserved' ? (
          // reserved 專用版面：讓出中段空間給訂位人姓名（店主反饋：到店只顯示時段、
          // 不顯示姓名，忙的時候要點開抽屜才知道是誰，兩下才入座不順手）。
          // 容量降權移到右上角、桌號字級略降，中段兩行改放「時段」＋「姓名」。
          // 只動 reserved 這個分支；其他狀態的文字版面維持原樣。
          <>
            {/* 桌號（略降字級，讓中段有空間） */}
            <text x={cx} y={y + (small ? 23 : 25)}
                  fontSize={small ? 18 : 20} fontWeight={900} fill={textColor} textAnchor="middle" pointerEvents="none">
              {number}
            </text>
            {/* 容量：右上角小字，降低視覺權重 */}
            <text x={x + w - 8} y={y + 13}
                  fontSize={10} fontWeight={700} fill={textColor} opacity={0.65} textAnchor="end" pointerEvents="none">
              {capacity}人
            </text>
            {booking && (
              <>
                {/* 訂位時段 */}
                <text x={cx} y={y + (small ? 43 : 46)}
                      fontSize={13} fontWeight={700} fill={textColor} textAnchor="middle"
                      className="tabular-nums" pointerEvents="none">
                  {booking.timeSlot || ''}
                </text>
                {/* 訂位人姓名（截斷保護：依桌寬/字級動態算可容納字數） */}
                <text x={cx} y={y + h - 8}
                      fontSize={13} fontWeight={800} fill={textColor} textAnchor="middle" pointerEvents="none">
                  {truncateGuestName(booking.name, w, 13)}
                </text>
              </>
            )}
          </>
        ) : plainVacant ? (
          // 單純空桌（沒有下組、預配、團保、時段衝突）：不寫「空桌／可入座」——綠底本身就代表可坐
          // （Barry 2026-10-17）。省下第三行，把桌號與人數放大置中，尖峰時更好認。
          <>
            <text x={cx} y={cy + 4}
                  fontSize={small ? 26 : 28} fontWeight={900} fill={textColor} textAnchor="middle" pointerEvents="none">
              {number}
            </text>
            <text x={cx} y={cy + (small ? 22 : 24)}
                  fontSize={small ? 15 : 16} fontWeight={700} fill={textColor} textAnchor="middle" pointerEvents="none">
              {capacity} 人
            </text>
          </>
        ) : (
          <>
            {/* 桌號 */}
            <text x={cx} y={y + (small ? 25 : 28)}
                  fontSize={small ? 20 : 22} fontWeight={900} fill={textColor} textAnchor="middle" pointerEvents="none">
              {number}
            </text>
            {/* 容量 */}
            <text x={cx} y={y + (small ? 44 : 48)}
                  fontSize={small ? 13 : 14} fontWeight={700} fill={textColor} textAnchor="middle" pointerEvents="none">
              {capacity} 人
            </text>

            {/* 時間/時長 */}
            {status === 'dining' && table.seatedAt && (
              <text x={cx} y={y + h - 8}
                    fontSize={10}
                    fill={isOvertimeStage ? '#b91c1c' : textColor} fontWeight={isOvertimeStage ? 900 : 700} textAnchor="middle" pointerEvents="none">
                {isOvertimeStage ? '超時 ' : ''}{seatedElapsedLabel(table.seatedAt, now || Date.now())}
              </text>
            )}
            {(status === 'cleaning' || status === 'blocked') && (
              <text x={cx} y={y + h - 8}
                    fontSize={9} fontWeight={700} fill={textColor} textAnchor="middle" pointerEvents="none">
                {status === 'cleaning' ? '待清' : stateLabel}
              </text>
            )}
            {status === 'vacant' && (() => {
              const weight = groupHoldLabel || preassignLabel ? 800 : 600
              if (presentation?.hasTimeConflict) {
                return <IconLabel icon={TriangleAlert} text="時段衝突" cx={cx} y={y + h - 8} fontSize={9} fontWeight={weight} fill={textColor} />
              }
              const label = groupHoldLabel || preassignLabel || (presentation?.nextReservation?.timeSlot ? `下組 ${presentation.nextReservation.timeSlot}` : presentation?.statusLabel)
              if (!label) return <IconLabel icon={Check} text="可入座" cx={cx} y={y + h - 8} fontSize={9} fontWeight={weight} fill={textColor} />
              return (
                <text x={cx} y={y + h - 8}
                      fontSize={9} fontWeight={weight} fill={textColor} textAnchor="middle" pointerEvents="none">
                  {label}
                </text>
              )
            })()}
          </>
        )}
      </g>
    </g>
  )
}

// 桌面底列「線條圖示＋字」：SVG <text> 內放不了元件，改把 lucide 圖示（巢狀 <svg>）擺在文字左側、
// 整組以 cx 置中。原本是 ⚠／✓ 字元——⚠ 在 iOS 會變彩色 emoji。只估寬度（CJK≈1em、其餘≈0.6em），
// 圖示比字大 1px、顏色＝文字色，不改桌面填色與版面高度。
function IconLabel({ icon: I, text, cx, y, fontSize, fontWeight, fill, opacity }) {
  const textW = [...text].reduce((w, c) => w + (/[\u2E80-\uFFFF]/.test(c) ? fontSize : fontSize * 0.6), 0)
  const iconSize = fontSize + 1
  const gap = 1.5
  const left = cx - (iconSize + gap + textW) / 2
  return (
    <>
      <I x={left} y={y - fontSize * 0.85 - 0.5} size={iconSize} strokeWidth={2.8} color={fill} opacity={opacity}
         aria-hidden="true" pointerEvents="none" />
      <text x={left + iconSize + gap} y={y} fontSize={fontSize} fontWeight={fontWeight} fill={fill} opacity={opacity}
            pointerEvents="none">
        {text}
      </text>
    </>
  )
}

export default memo(TableShape)
export { STATUS_COLOR }
