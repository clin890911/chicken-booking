import { getNoshowCount } from '../../services/bookingService'
import { useCustomerLookup } from '../../hooks/useCloudHistory'

// 電話帶顧客檔：以電話（先導鍵）比對顧客檔。完全命中或唯一模糊命中才回傳。
// 本機（日期窗內）查不到、電話滿 8 碼 → 向雲端查（老顧客不會被當成新客、建立訂位也不會另建空白顧客檔）。
// 供 AddBookingView / FastWalkInPanel / QuickReservePanel 共用，避免各自複製一份查詢邏輯。
export function useMatchedCustomer(phone) {
  return useCustomerLookup(phone).customer
}

// 雲端查詢狀態的一行小字（查詢中／雲端顧客檔／失敗）。lookup＝useCustomerLookup 的回傳值。
export function CloudLookupNote({ lookup }) {
  if (!lookup) return null
  if (lookup.loading) return <p className="mt-1 text-[11px] text-chicken-brown/50" role="status">本機沒有這支電話，查雲端顧客檔中…</p>
  if (lookup.error) return <p className="mt-1 text-[11px] font-bold text-chicken-red" role="alert">雲端顧客檔查詢失敗：{lookup.error}</p>
  if (lookup.remote) return <p className="mt-1 text-[11px] text-chicken-brown/55">已從雲端帶出老顧客檔（本機只留近期資料）</p>
  return null
}

// 回頭客徽章列：第幾次來訪 / VIP / 過敏 / no-show / 黑名單。
// matched 可由父層傳入（避免重算）；未傳則自行以 phone 查。
export default function ReturningGuestBadges({ phone, matched }) {
  const lookup = useCustomerLookup(phone)
  const c = matched !== undefined && matched !== null ? matched : lookup.customer
  const noshow = phone ? getNoshowCount(phone) : 0
  if (!c && !noshow) return <CloudLookupNote lookup={lookup} />
  return (
    <>
    <CloudLookupNote lookup={lookup} />
    <div className="mt-2 flex flex-wrap gap-2 text-xs">
      {c && (
        <span className="px-2.5 py-1 bg-chicken-green/15 text-chicken-green rounded-full font-bold">
          第 {(c.visits || 0) + 1} 次{c.lastVisit ? ` · 上次 ${new Date(c.lastVisit).toLocaleDateString('zh-TW')}` : ''}
        </span>
      )}
      {c?.vipTier && c.vipTier !== 'none' && (
        <span className="px-2.5 py-1 bg-chicken-yellow/20 text-chicken-yellow rounded-full font-bold">{c.vipTier.toUpperCase()}</span>
      )}
      {c?.allergies && (
        <span className="px-2.5 py-1 bg-chicken-red/10 text-chicken-red rounded-full font-bold">過敏：{c.allergies}</span>
      )}
      {noshow > 0 && (
        <span className="px-2.5 py-1 bg-chicken-red text-white rounded-full font-bold">no-show ×{noshow}</span>
      )}
      {c?.blacklisted && (
        <span className="px-2.5 py-1 bg-chicken-red text-white rounded-full font-bold">黑名單{c.blacklistReason ? `：${c.blacklistReason}` : ''}</span>
      )}
    </div>
    </>
  )
}
