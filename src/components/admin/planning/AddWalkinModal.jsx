import { useState, useEffect, useRef } from 'react'
import { Modal, Input } from '../../ui'
import PartySizeField from '../PartySizeField'
import { normalizeSplit } from '../../../utils/partySplit'
import { useToast } from '../../ui/Toast'
import TimeSlotPicker from '../../booking/TimeSlotPicker'
import { useBooking } from '../../../contexts/BookingContext'
import { useAuth } from '../../../contexts/AuthContext'
import { useCustomerLookup } from '../../../hooks/useCloudHistory'
import { CloudLookupNote } from '../ReturningGuestBadges'
import { getNoshowCount } from '../../../services/bookingService'
import { dayLabel } from '../../../utils/timeSlots'

// 規劃頁「快速新增散客」：與「新增團單」並列，留在規劃頁、日期鎖定當日。
// 建立 confirmed 散客 booking（與訂位分頁同 addBooking 口徑），存檔後立即出現在右側當日散客名單。
export default function AddWalkinModal({ open, onClose, date, onCreated }) {
  const { settings, tables, bookings, groupReservations, addBooking } = useBooking()
  const { user } = useAuth()
  const toast = useToast()

  const [guests, setGuests] = useState(2)
  const [kids, setKids] = useState(0) // 小孩數（大人＝guests−kids）；預設 0
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [timeSlot, setTimeSlot] = useState('')
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const [attempted, setAttempted] = useState(false)
  const nameRef = useRef(null)
  const slotRef = useRef(null)

  // 顧客自動帶入（電話為先導鍵，與訂位新增同邏輯）
  // 本機（日期窗內）找不到、電話滿 8 碼 → 向雲端查老顧客檔（見 hooks/useCloudHistory）。
  // 雲端查到的顧客在建立訂位時由 bookingService.create 收進本機，不會另建空白顧客檔。
  const customerLookup = useCustomerLookup(phone)
  const matchedCustomer = customerLookup.customer
  const noshowCount = phone ? getNoshowCount(phone) : 0

  useEffect(() => {
    if (matchedCustomer && !name) setName(matchedCustomer.name || '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matchedCustomer?.phone])

  // 切換日期時清掉已選時段（避免帶到別日的時段）
  useEffect(() => { setTimeSlot('') }, [date])

  const reset = () => {
    setGuests(2); setKids(0); setName(''); setPhone(''); setTimeSlot(''); setNotes('')
    setAttempted(false)
  }
  const handleClose = () => { reset(); onClose?.() }

  // 缺漏清單（與訂位分頁新增表單同口徑）。確認鈕「不因缺欄而 disabled」：
  // 過去缺姓名時按鈕直接 disabled，iPad 上店員先打電話、捲到下面選時段再按確認 → 點擊被吞掉、
  // 沒 toast、沒紅框，姓名欄又捲在畫面外；iOS 還會把捲動拉回仍在焦點的電話欄，看起來像「按了跳回上面、沒建立」。
  // 現在一律可按：缺欄 → 確認鈕旁寫「還差：…」＋ toast ＋ 捲到並聚焦第一個缺的欄位。
  const missing = [
    !name.trim() && { key: 'name', label: '姓名', ref: nameRef },
    !(guests > 0) && { key: 'guests', label: '人數', ref: null },
    !timeSlot && { key: 'slot', label: '時段', ref: slotRef },
  ].filter(Boolean)
  const valid = missing.length === 0

  const handleSubmit = async () => {
    if (busy) return
    if (!valid) {
      setAttempted(true)
      const first = missing.find(m => m.ref?.current)
      const el = first?.ref.current
      el?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
      el?.querySelector?.('input')?.focus?.({ preventScroll: true })
      return toast.error(`還差：${missing.map(m => m.label).join('、')}`)
    }
    setBusy(true)
    try {
      const b = addBooking({
        name: name.trim(), phone: phone.trim(), guests, children: normalizeSplit(guests, kids).children, date, timeSlot,
        notes: { text: notes.trim() },
        source: 'phone',
        status: 'confirmed',
        createdBy: user?.email || 'staff',
      })
      toast.success(`${name.trim()} ${guests} 位 · ${dayLabel(date)} ${timeSlot} 已新增`)
      onCreated?.(b)
      reset()
      onClose?.()
    } catch (err) {
      // 建立失敗不可靜默（async handler 丟出的錯誤只會變成 unhandled rejection：沒 toast、彈窗不動，
      // 店員只看到「按了沒反應」）。顯示真正原因，表單保留讓店員重試。
      // eslint-disable-next-line no-console
      console.error('[AddWalkinModal] 新增散客失敗', err)
      toast.error(`新增失敗：${err?.message || err?.name || '未知錯誤'}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal pinFooter open={open} onClose={handleClose} title={`新增散客 · ${dayLabel(date)}`} footer={
      <>
        {attempted && !valid && (
          <p data-testid="walkin-missing" role="alert" className="mr-auto self-center text-sm font-bold text-chicken-red">
            還差：{missing.map(m => m.label).join('、')}
          </p>
        )}
        <button type="button" onClick={handleClose} className="btn-secondary px-4 py-2">取消</button>
        <button type="button" onClick={handleSubmit} disabled={busy} className="btn-primary px-4 py-2 disabled:opacity-50">
          {busy ? '建立中…' : '確認新增'}
        </button>
      </>
    }>
      <div className="space-y-4">
        {/* 人數：1–8 快選 + 9+ 自由輸入（上限 200） */}
        <PartySizeField total={guests} kids={kids} onChange={(t, c) => { setKids(c); setGuests(t) }} />

        {/* 聯絡：電話在前（與訂位分頁同順序），老客人輸入電話即自動帶出姓名 */}
        <div>
          <Input label="電話（選填，輸入自動帶顧客檔）" type="tel" inputMode="numeric" value={phone}
            onChange={e => setPhone(e.target.value)} placeholder="0912345678" />
          {(matchedCustomer || noshowCount > 0) && (
            <div className="mt-2 flex flex-wrap gap-2 text-xs">
              {matchedCustomer && (
                <span className="px-2.5 py-1 bg-chicken-green/15 text-chicken-green rounded-full font-bold">
                  第 {(matchedCustomer.visits || 0) + 1} 次
                </span>
              )}
              {matchedCustomer?.vipTier && matchedCustomer.vipTier !== 'none' && (
                <span className="px-2.5 py-1 bg-chicken-yellow/20 text-chicken-yellow rounded-full font-bold">{matchedCustomer.vipTier.toUpperCase()}</span>
              )}
              {matchedCustomer?.allergies && (
                <span className="px-2.5 py-1 bg-chicken-red/10 text-chicken-red rounded-full font-bold">過敏：{matchedCustomer.allergies}</span>
              )}
              {noshowCount > 0 && (
                <span className="px-2.5 py-1 bg-chicken-red text-white rounded-full font-bold">no-show ×{noshowCount}</span>
              )}
              {matchedCustomer?.blacklisted && (
                <span className="px-2.5 py-1 bg-chicken-red text-white rounded-full font-bold">黑名單{matchedCustomer.blacklistReason ? `：${matchedCustomer.blacklistReason}` : ''}</span>
              )}
            </div>
          )}
          <CloudLookupNote lookup={customerLookup} />
        </div>
        <div ref={nameRef}>
        <Input label="姓名" value={name} onChange={e => setName(e.target.value)} placeholder="王小姐"
          error={attempted && !name.trim() ? '必填' : ''} />
        </div>

        {/* 時段（依當日容量） */}
        <div ref={slotRef} className={attempted && !timeSlot ? 'rounded-xl ring-2 ring-chicken-red/40 p-2 -m-2' : ''}>
          <label className="label">時段（{dayLabel(date)}）</label>
          <TimeSlotPicker
            date={date}
            value={timeSlot}
            onChange={setTimeSlot}
            settings={settings}
            tables={tables}
            bookings={bookings}
            groupReservations={groupReservations}
            guests={guests}
            hideFull={false}
            ignoreOnlineClosure
            allowFull
          />
          {attempted && !timeSlot && <p className="text-xs text-chicken-red font-bold mt-1">請選時段</p>}
        </div>

        <Input label="備註（選填）" value={notes} onChange={e => setNotes(e.target.value)} placeholder="例：靠窗、慶生、過敏" />
      </div>
    </Modal>
  )
}
