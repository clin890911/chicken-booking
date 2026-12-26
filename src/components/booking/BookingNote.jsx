import { NotebookPen } from 'lucide-react'

// 訂位備註（2026-12-26 Barry：備註藏太深、不容易看到）。
// 有備註就直接顯示在卡片第一層，不必點「更多 → 詳情」；各畫面共用這一支，樣式與判斷只有一份。
// 太長截 3 行（compact 2 行），全文在訂位詳情；full＝全文，超過高度在框內捲，不把下面的操作推走。沒有備註就不佔位置。
export const noteTextOf = (booking) => {
  const n = booking?.notes
  return String((typeof n === 'string' ? n : n?.text) || '').trim()
}

export default function BookingNote({ booking, className = '', full = false, compact = false }) {
  const text = noteTextOf(booking)
  if (!text) return null
  return (
    <div data-testid="booking-note" className={`flex items-start gap-1.5 rounded-lg bg-amber-50 ring-1 ring-inset ring-amber-200 px-2.5 font-bold text-chicken-brown ${compact ? 'py-1 text-xs leading-4' : 'py-1.5 text-sm leading-5'} ${full ? 'max-h-32 overflow-y-auto' : ''} ${className}`}>
      <NotebookPen size={compact ? 13 : 15} strokeWidth={2.2} className="shrink-0 mt-0.5 text-amber-800" aria-hidden="true" />
      <span className="sr-only">備註：</span>
      <span className={`min-w-0 break-words ${full ? 'whitespace-pre-wrap' : compact ? 'line-clamp-2' : 'line-clamp-3'}`}>{text}</span>
    </div>
  )
}

// 橫向小卡（報到列）高度不能長高 → 只標「有備註」，點小卡看內容。
export function NoteMark({ booking }) {
  const text = noteTextOf(booking)
  if (!text) return null
  return (
    <span data-testid="note-mark" title={text} className="inline-flex items-center gap-0.5 shrink-0 rounded-full bg-amber-100 text-amber-900 px-1.5 py-0.5 text-[10px] font-bold">
      <NotebookPen size={11} strokeWidth={2.4} aria-hidden="true" />備註
    </span>
  )
}
