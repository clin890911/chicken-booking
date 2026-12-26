import { guestsLabel } from '../../../utils/partySplit'
import { useState, useMemo } from 'react'
import { buildOpsTablePresentation } from '../../../utils/opsTablePresentation'
import { turnInPeriod } from '../../../utils/tableTurns'
import { STATUS_COLOR } from '../floormap/statusColors'
import SegmentedControl from '../../ui/SegmentedControl'

// 現場頁「排程視圖」：仿 inline 桌圖——每張桌卡堆疊顯示當天每一批用餐（turns）。
// 與 SVG 桌況圖（FloorMap）並存切換；本視圖是「總覽／規劃」用途，不參與帶位模式。
// 色彩語義沿用現場圖：藍=待到店/保留、橘=用餐中、灰=已離席、靛=團體，與店員既有認知一致。

const PERIODS = [
  { key: 'all', label: '全天' },
  { key: 'lunch', label: '午餐 11–16' },
  { key: 'dinner', label: '晚餐 17–23' },
]

const TURN_STYLE = {
  seated:   { box: 'bg-orange-50 border-orange-400', text: 'text-orange-700', dot: 'bg-orange-500' },
  upcoming: { box: 'bg-sky-50 border-sky-300', text: 'text-sky-700', dot: 'bg-sky-500' },
  done:     { box: 'bg-chicken-brown/5 border-transparent', text: 'text-chicken-brown/45', dot: 'bg-chicken-brown/30' },
}
const GROUP_STYLE = { box: 'bg-indigo-50 border-indigo-300', text: 'text-indigo-700', dot: 'bg-indigo-500' }

// 桌卡左上角狀態點：色值收斂自 statusColors.js（單一來源），與桌況圖/圖例/pill 同色。
const STATUS_DOT_COLOR = Object.fromEntries(
  Object.entries(STATUS_COLOR).map(([status, c]) => [status, c.stroke])
)

function TurnRow({ turn }) {
  const isGroup = turn.kind === 'group'
  const s = isGroup ? GROUP_STYLE : TURN_STYLE[turn.status] || TURN_STYLE.upcoming
  return (
    <div className={`flex items-center gap-1.5 rounded-md border-l-4 px-2 py-1 ${s.box}`}>
      <i className={`h-1.5 w-1.5 shrink-0 rounded-full ${s.dot}`} />
      <span className={`text-xs font-bold tabular-nums ${s.text}`}>{turn.time || '—'}</span>
      <span className={`min-w-0 truncate text-[11px] font-bold ${s.text}`}>
        {isGroup ? `團·${turn.label}` : turn.label}
      </span>
      <span className={`ml-auto shrink-0 text-[11px] font-bold ${s.text}`}>
        {isGroup ? (turn.batchLabel || `${turn.guests} 位`) : guestsLabel(turn)}
      </span>
    </div>
  )
}

export default function TableScheduleView({ tables = [], turnsByTable = {}, bookings = [], groupHoldTables = {}, settings = {}, date, now = Date.now(), tablePresentation, selectedTableNumber, onSelectTable }) {
  const presentation = useMemo(() => tablePresentation || buildOpsTablePresentation({ tables, bookings, groupHoldTables, settings, date, now }), [tablePresentation, tables, bookings, groupHoldTables, settings, date, now])
  const [period, setPeriod] = useState('all')
  const floorTables = [...(tables || [])].sort((a, b) => String(a.number).localeCompare(String(b.number)))

  // 桌次統計排除併桌的「副桌」turn（isExtra）——副桌只是被併入，當天無獨立翻台，計入會灌水
  const totalTurns = floorTables.reduce(
    (sum, t) => sum + (turnsByTable[t.number] || []).filter(x => turnInPeriod(x, period) && !x.isExtra).length, 0)
  const seatedNow = floorTables.filter(t => t.status === 'dining').length

  return (
    <div className="space-y-3">
      {/* 篩選 + 圖例 */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <SegmentedControl size="sm" options={PERIODS} value={period} onChange={setPeriod} ariaLabel="時段" />
        <span className="text-[11px] font-bold text-chicken-brown/55">顯示 {totalTurns} 桌次 · 用餐中 {seatedNow} 桌</span>
        <div className="flex-1" />
        <div className="flex flex-wrap items-center gap-2.5 text-[11px] font-bold text-chicken-brown/55">
          <span className="inline-flex items-center gap-1"><i className="h-2 w-2 rounded-sm bg-orange-500" />用餐中</span>
          <span className="inline-flex items-center gap-1"><i className="h-2 w-2 rounded-sm bg-sky-500" />待到店</span>
          <span className="inline-flex items-center gap-1"><i className="h-2 w-2 rounded-sm bg-chicken-brown/30" />已離席</span>
          <span className="inline-flex items-center gap-1"><i className="h-2 w-2 rounded-sm bg-indigo-500" />團體</span>
        </div>
      </div>

      {/* 桌卡格 */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2.5">
        {floorTables.map(t => {
          const all = turnsByTable[t.number] || []
          const turns = all.filter(x => turnInPeriod(x, period))
          const isSel = selectedTableNumber === t.number
          const state = presentation[t.number]
          const blocked = !!state?.unavailableReason
          return (
            <button
              key={t.number}
              onClick={() => onSelectTable?.(t.number)}
              className={`flex flex-col text-left bg-white rounded-xl border-2 overflow-hidden transition-all ${
                isSel ? 'border-chicken-red shadow' : 'border-chicken-brown/10 hover:border-chicken-brown/25'
              }`}
            >
              <div className="flex items-center gap-1.5 px-2.5 py-2 border-b border-chicken-brown/10">
                <i className="h-2 w-2 rounded-full" style={{ background: STATUS_DOT_COLOR[blocked ? 'blocked' : t.status] || STATUS_COLOR.vacant.stroke }} />
                <span className="text-sm font-bold text-chicken-brown">{t.number}</span>
                <span className="text-[10px] font-bold text-chicken-brown/60">{state?.statusLabel}</span>
                <span className="ml-auto text-[10px] font-bold text-chicken-brown/50">{t.capacity} 位 · 今日 {all.filter(x => !x.isExtra).length} 轉</span>
              </div>
              <div className="p-1.5 space-y-1">
                <div className={`rounded-lg border px-2 py-2 text-[11px] font-bold ${blocked ? 'border-slate-300 bg-slate-50 text-slate-600' : state?.hasTimeConflict ? 'border-orange-300 bg-orange-50 text-orange-800' : 'border-chicken-brown/10 bg-chicken-cream text-chicken-brown/65'}`}>
                  {state?.reservationLabel && <div>{state.reservationLabel}</div>}
                  <div>{state?.availabilityLabel}</div>
                  {blocked && <div className="mt-1 text-[10px]">點桌查看原因與恢復操作</div>}
                </div>
                {turns.map((x, i) => <TurnRow key={x.bookingId || `${x.groupId}-${x.batchId}` || i} turn={x} />)}
                {!turns.length && <div className="py-1 text-center text-[10px] text-chicken-brown/45">此篩選無排程 · 即時桌況如上</div>}
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )
}
