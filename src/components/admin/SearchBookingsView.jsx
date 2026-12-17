import { useMemo, useState } from 'react'
import BookingCard from '../booking/BookingCard'
import ArchivedBookingCard from '../booking/ArchivedBookingCard'
import { EmptyState } from '../ui'
import { useBooking } from '../../contexts/BookingContext'
import { searchBookings, normalizeBookingId } from '../../utils/bookingId'
import { dayLabel } from '../../utils/timeSlots'
import { useCloudQueryAllowed } from '../../hooks/useCloudHistory'
import { fetchBookingsByPhone, fetchBookingById, queryErrorMessage, REMOTE_PHONE_MIN_DIGITS } from '../../services/remoteHistory'

// 雲端查詢可用的查詢字串：完整電話（≥8 碼、不含字母）或訂位編號（B 開頭、夠長）。姓名只查本機。
export function remoteSearchKind(raw) {
  const t = String(raw || '').trim()
  if (/^b/i.test(t) && t.replace(/\s/g, '').length > 8) return 'id'
  if (!/[a-z]/i.test(t) && t.replace(/\D/g, '').length >= REMOTE_PHONE_MIN_DIGITS) return 'phone'
  return null
}

function groupByDate(list) {
  const map = new Map()
  list.forEach(b => {
    const key = b.date || '—'
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(b)
  })
  return Array.from(map.entries())
}

// 後台「🔍 查詢」分頁：用訂位編號 / 姓名 / 電話查詢，含已取消。
// 本機只留近 14 天起的訂位（日期窗，見 utils/syncWindow）；更早的用「搜尋更早的訂位」向雲端查（電話／編號）。
export default function SearchBookingsView({ onAssignTable, onMoveTable }) {
  const { bookings, pullCloud } = useBooking()
  const [query, setQuery] = useState('')
  const [hideCancelled, setHideCancelled] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const cloudAllowed = useCloudQueryAllowed('booking.read', 'customer.read')
  // 雲端結果綁定查詢字串：改了查詢就不再顯示上一次的雲端結果
  const [remote, setRemote] = useState({ query: '', items: [], loading: false, error: '', truncated: false })

  const results = useMemo(
    () => searchBookings(bookings, query, { includeCancelled: !hideCancelled }),
    [bookings, query, hideCancelled],
  )

  // 依日期分組（searchBookings 已排序：日期新到舊、同日時段早到晚）
  const grouped = useMemo(() => groupByDate(results), [results])

  const trimmed = query.trim()
  const remoteKind = remoteSearchKind(trimmed)
  // 編號查詢只需要 booking.read；電話反查需另有 customer.read
  const idAllowed = useCloudQueryAllowed('booking.read')
  const canSearchRemote = remoteKind === 'id' ? idAllowed : remoteKind === 'phone' && cloudAllowed
  const remoteForQuery = remote.query === trimmed ? remote : null
  const remoteOnly = useMemo(() => {
    if (!remoteForQuery) return []
    const localIds = new Set(bookings.map(b => String(b.id)))
    return remoteForQuery.items
      .filter(b => b && !localIds.has(String(b.id)))
      .filter(b => !hideCancelled || b.status !== 'cancelled')
      .sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')) || String(a.timeSlot ?? '').localeCompare(String(b.timeSlot ?? '')))
  }, [remoteForQuery, bookings, hideCancelled])
  const remoteGrouped = useMemo(() => groupByDate(remoteOnly), [remoteOnly])

  const searchRemote = async () => {
    const q = trimmed
    setRemote({ query: q, items: [], loading: true, error: '', truncated: false })
    try {
      let items = []
      let truncated = false
      if (remoteSearchKind(q) === 'id') {
        const item = await fetchBookingById(normalizeBookingId(q))
        items = item ? [item] : []
      } else {
        const res = await fetchBookingsByPhone(q)
        items = res.items
        truncated = res.truncated
      }
      setRemote(r => (r.query === q ? { query: q, items, loading: false, error: '', truncated } : r))
    } catch (err) {
      setRemote(r => (r.query === q ? { query: q, items: [], loading: false, error: queryErrorMessage(err), truncated: false } : r))
    }
  }

  const remoteSection = trimmed && (
    <div className="space-y-2">
      {canSearchRemote && !remoteForQuery && (
        <div className="text-center">
          <button
            type="button"
            onClick={searchRemote}
            className="text-sm px-4 min-h-[44px] bg-white border border-chicken-brown/15 text-chicken-brown rounded-lg font-bold hover:border-chicken-red/40"
          >
            搜尋更早的訂位（雲端）
          </button>
          <p className="mt-1 text-[11px] text-chicken-brown/50">本機只保留近 14 天起的訂位；更早的要向雲端查</p>
        </div>
      )}
      {!remoteKind && idAllowed && (
        <p className="text-center text-[11px] text-chicken-brown/50">姓名只查本機（近 14 天起）的訂位；更早的請改用完整電話或訂位編號查詢</p>
      )}
      {remoteForQuery?.loading && <p className="text-center text-sm text-chicken-brown/60" role="status">正在向雲端查詢…</p>}
      {remoteForQuery?.error && (
        <div className="text-center text-sm font-bold text-chicken-red" role="alert">
          雲端查詢失敗：{remoteForQuery.error}
          <button type="button" onClick={searchRemote} className="ml-2 underline">重試</button>
        </div>
      )}
      {remoteForQuery && !remoteForQuery.loading && !remoteForQuery.error && (
        remoteOnly.length === 0
          ? <p className="text-center text-sm text-chicken-brown/60">雲端沒有更早的訂位</p>
          : (
            <>
              <div className="px-1 text-sm font-bold text-chicken-brown">
                更早的訂位（雲端）{remoteOnly.length} 筆{remoteForQuery.truncated ? '（只列最近 200 筆）' : ''}
              </div>
              {remoteGrouped.map(([date, list]) => (
                <div key={`r-${date}`}>
                  <div className="flex items-center gap-2 mb-2 px-1">
                    <span className="text-base font-bold text-chicken-brown/70">{date === '—' ? '未排日期' : dayLabel(date)}</span>
                    <div className="flex-1 h-px bg-chicken-brown/10" />
                  </div>
                  <div className="space-y-2">
                    {list.map(b => <ArchivedBookingCard key={b.id} booking={b} />)}
                  </div>
                </div>
              ))}
            </>
          )
      )}
    </div>
  )
  // 看起來像訂位編號（B 開頭、夠長）時，提供「重新整理再查」突破本機同步空窗
  const looksLikeCode = /^b/i.test(trimmed) && trimmed.replace(/\s/g, '').length > 8

  const handleRefresh = async () => {
    if (!pullCloud) return
    setRefreshing(true)
    try { await pullCloud() } finally { setRefreshing(false) }
  }

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <input
          type="search"
          autoFocus
          placeholder="輸入訂位編號 / 姓名 / 電話"
          value={query}
          onChange={e => setQuery(e.target.value)}
          className="input w-full"
        />
        <label className="flex items-center gap-1.5 text-xs text-chicken-brown/70">
          <input type="checkbox" checked={hideCancelled} onChange={e => setHideCancelled(e.target.checked)} />
          <span>隱藏已取消</span>
        </label>
      </div>

      {!trimmed ? (
        <EmptyState
          icon="search"
          title="用訂位編號查詢"
          hint="輸入客人的訂位編號（例 BMQ60M3900491），或姓名 / 電話。含已取消；更早的訂位可用電話或編號向雲端查。"
        />
      ) : results.length === 0 ? (
        <div className="space-y-3">
          <EmptyState icon="search" title="查無此訂位" hint="請確認編號是否正確；若是剛建立的訂位，可重新整理後再查一次。" />
          {looksLikeCode && (
            <div className="text-center">
              <button
                onClick={handleRefresh}
                disabled={refreshing}
                className="text-sm px-4 min-h-[44px] bg-white border border-chicken-brown/15 text-chicken-brown rounded-lg font-bold hover:border-chicken-red/40 disabled:opacity-50"
              >
                {refreshing ? '重新整理中…' : '重新整理並再查'}
              </button>
            </div>
          )}
          {remoteSection}
        </div>
      ) : (
        <>
          <div className="px-1 text-sm font-bold text-chicken-brown">找到 {results.length} 筆訂位</div>
          {grouped.map(([date, list]) => (
            <div key={date}>
              <div className="flex items-center gap-2 mb-2 px-1">
                <span className="text-base font-bold text-chicken-red">
                  {date === '—' ? '未排日期' : dayLabel(date)}
                </span>
                <div className="flex-1 h-px bg-chicken-brown/10" />
                <span className="text-sm font-bold px-2.5 py-1 rounded-full tabular-nums whitespace-nowrap bg-chicken-brown/10 text-chicken-brown/80">
                  {list.length} 筆
                </span>
              </div>
              <div className="space-y-2">
                {list.map(b => (
                  <BookingCard key={b.id} booking={b} onAssign={onAssignTable} onMove={onMoveTable} />
                ))}
              </div>
            </div>
          ))}
          {remoteSection}
        </>
      )}
    </div>
  )
}
