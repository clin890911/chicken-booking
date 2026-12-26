import { guestsLabel } from '../../utils/partySplit'
import { memo } from 'react'
import { STATUS_MAP, SOURCE_MAP } from './bookingLabels'
import { formatBookingTables } from '../../utils/bookingTables'

// 雲端查回、本機日期窗外的舊訂位：唯讀摘要卡。
// 不用 BookingCard：它的動作（取消／No-show／改桌…）都寫本機資料，窗外訂位本機沒有，按了會靜默失效。
function noteText(n) { return typeof n === 'string' ? n : (n?.text || '') }

function ArchivedBookingCard({ booking: b }) {
  const st = STATUS_MAP[b.status] || STATUS_MAP.pending
  const nt = noteText(b.notes)
  return (
    <div className="rounded-xl border border-dashed border-chicken-brown/20 bg-white/70 p-3" data-testid="archived-booking">
      <div className="flex items-center gap-2 flex-wrap text-sm">
        <span className="font-bold tabular-nums text-chicken-brown">{b.timeSlot || '—'}</span>
        <span className="font-bold text-chicken-brown truncate">{b.name || '未填姓名'}</span>
        <span className="tabular-nums text-chicken-brown/70">{guestsLabel(b)}</span>
        {b.assignedTableId && <span className="text-xs text-chicken-brown/60">桌 {formatBookingTables(b)}</span>}
        <span className={`ml-auto shrink-0 text-[10px] font-bold px-2 py-0.5 rounded-full ${st.color}`}>{st.label}</span>
      </div>
      <div className="mt-1 text-[11px] text-chicken-brown/55 flex flex-wrap gap-x-2">
        {b.phone && <span className="tabular-nums">{b.phone}</span>}
        <span>{SOURCE_MAP[b.source] || b.source || ''}</span>
        {b.id && <span className="font-mono">{b.id}</span>}
        <span className="ml-auto">雲端紀錄（唯讀）</span>
      </div>
      {nt && <p className="mt-1 text-[11px] text-chicken-brown/60">「{nt}」</p>}
    </div>
  )
}

export default memo(ArchivedBookingCard)
