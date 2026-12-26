import { BookingReassignContext } from '../../contexts/BookingReassignContext'
import { useContext, useState } from 'react'
import { Modal, Input, Button, Textarea } from '../ui'
import PartySizeField from '../admin/PartySizeField'
import { guestSplit, normalizeSplit, splitFields, isGuestsUnknown } from '../../utils/partySplit'
import { useToast } from '../ui/Toast'
import { useBooking } from '../../contexts/BookingContext'
import TimeSlotPicker from './TimeSlotPicker'
import MonthCalendar from './MonthCalendar'
import { dayLabel, todayStr, formatDate, addDays } from '../../utils/timeSlots'
import { slotForDateChange } from '../../utils/staffSlots'
import { squeezeSeats } from '../../utils/capacity'
import { bookingTableNumbers } from '../../utils/bookingTables'

const SOURCE_OPTIONS = [
  { value: 'phone',  label: '電話' },
  { value: 'line',   label: 'LINE' },
  { value: 'walkin', label: '現場' },
  { value: 'online', label: '線上' },
]
const NOTE_OPTIONS = [
  { key: 'pet',      label: '寵物' },
  { key: 'child',    label: '兒童' },
  { key: 'mobility', label: '行動不便' },
]
// 員工後台編輯既有訂位：姓名／電話／人數／日期／時段／來源／備註。
// 採「按需掛載」（父層 {editing && <EditBookingModal/>}）→ 每次開啟都以當前 booking 初始化。
// 桌位連動由 context.updateBooking → bookingService.updateByStaff 決定（改日期／時段解除；只改人數、
// 指派桌擠一擠坐得下就保留；已入座一律不動桌），這裡只把結果講清楚：解除了就提示「請重新指派」。
// 已入座（arrived）只開放改人數與備註（日期、時段、電話、姓名、來源對已坐下的客人沒有意義，且改了會動到桌）。
export default function EditBookingModal({ booking, onClose }) {
  const { settings, tables, bookings, groupReservations, updateBooking } = useBooking()
  const toast = useToast()
  const reassign = useContext(BookingReassignContext)
  const seated = booking.status === 'arrived'

  // 帶位時沒選人數：人數鍵一顆都不亮（不把暫記的席數當成已選）；只改備註也能存，仍維持「未填」
  const unknown = isGuestsUnknown(booking)
  const [name, setName] = useState(booking.name || '')
  const [phone, setPhone] = useState(booking.phone || '')
  const [guests, setGuests] = useState(unknown ? 0 : (Number(booking.guests) || 1))
  // 舊單沒有拆分 → 預填 大人＝guests、小孩＝0（guestSplit）
  const [kids, setKids] = useState(() => guestSplit(booking).children)
  // 有小孩 →「兒童」自動勾且鎖住；notes.child 只記店員自己點的
  const hasKids = normalizeSplit(guests, kids).children > 0
  const [date, setDate] = useState(booking.date || todayStr())
  const [showCalendar, setShowCalendar] = useState(false)
  const [timeSlot, setTimeSlot] = useState(booking.timeSlot || '')
  const [source, setSource] = useState(booking.source || 'phone')
  const [notes, setNotes] = useState({
    pet: !!booking.notes?.pet,
    // 原單已有小孩時「兒童」視為自動勾的（service 會強制補上）→ 小孩改回 0 會跟著取消；店員可再自己勾
    child: !!booking.notes?.child && guestSplit(booking).children === 0,
    mobility: !!booking.notes?.mobility,
    text: booking.notes?.text || '',
  })
  const [busy, setBusy] = useState(false)

  // 改日期：原時段在新日期仍可訂（非公休、席數夠、未過）就保留；否則今天預選下一個可訂時段、
  // 其他日清空重選（與新增表單同一個 helper，utils/staffSlots）。初始載入不動。
  // 席數以「扣掉這筆自己」的佔用計算——不然改到同一時段的別天時，這筆自己會把自己算成「已滿」。
  const pickDate = (d) => {
    if (d !== date) {
      const others = bookings.filter(b => b.id !== booking.id)
      setTimeSlot(prev => slotForDateChange(prev, { settings, tables, bookings: others, groupReservations, date: d, guests }))
    }
    setDate(d)
    setShowCalendar(false)
  }

  const quickDates = [0, 1, 2].map(i => {
    const d = formatDate(addDays(new Date(), i))
    return { date: d, label: i === 0 ? '今天' : i === 1 ? '明天' : '後天' }
  })
  const isQuickDate = quickDates.some(q => q.date === date)

  // 與新增表單同口徑：電話不分來源一律選填（空電話不建/不併顧客檔），沒留電話的訂位打開編輯才存得了。
  // 已入座只送人數＋備註：其他欄位不在表單上，也不該卡住儲存（現場客常沒電話）
  const missing = (seated ? [!(guests > 0) && !unknown && '人數'] : [
    !name.trim() && '姓名',
    !(guests > 0) && !unknown && '人數',
    !timeSlot && '時段',
  ]).filter(Boolean)
  const valid = missing.length === 0
  // 原本有電話卻被清空：可以存，但在鈕上講明（清掉後客人無法用電話查改自己的訂位）
  const phoneCleared = !seated && !!booking.phone?.trim() && !phone.trim()

  // 桌位預告（與 updateByStaff 同口徑：主桌＋併桌副桌的擠一擠上限，capacity.squeezeSeats）
  const heldNums = bookingTableNumbers(booking)
  const heldTables = heldNums.map(n => (tables || []).find(t => String(t.number) === String(n))).filter(Boolean)
  const maxSeats = heldTables.length === heldNums.length ? squeezeSeats(heldTables) : 0
  const slotChanged = date !== booking.date || timeSlot !== booking.timeSlot
  const guestsChanged = guests > 0 && Number(guests) !== Number(booking.guests)
  const overCapacity = heldNums.length > 0 && Number(guests) > maxSeats
  const tableNote = !heldNums.length ? null
    : seated ? (overCapacity && guestsChanged ? { tone: 'warn', text: `${heldNums.join(' + ')} 擠一擠最多 ${maxSeats} 位，桌位不變，請留意是否要加桌` } : null)
      : slotChanged ? { tone: 'warn', text: `改了日期／時段，儲存後會解除 ${heldNums.join(' + ')}，請重新指派` }
        : guestsChanged ? (overCapacity
          ? { tone: 'warn', text: `${heldNums.join(' + ')} 擠一擠最多 ${maxSeats} 位，儲存後會解除桌位，請重新指派` }
          : { tone: 'ok', text: `${heldNums.join(' + ')} 坐得下，桌位保留` })
          : null

  const handleSave = async () => {
    if (!valid) return toast.error(`還差：${missing.join('、')}`)
    setBusy(true)
    try {
      const common = {
        notes: { ...notes, child: notes.child || hasKids },
        // 有小孩、或原單本來就有拆分（要能改回 0）才寫 adults/children；舊單只有大人時形狀不變
        // 人數沒補（仍未填）就完全不送人數欄位
        ...(guests > 0 ? {
          guests, ...(unknown ? { guestsUnknown: false } : {}),
          ...splitFields(guests, kids, { force: booking.children != null || booking.adults != null }),
        } : {}),
      }
      const patch = seated ? common : { ...common, name: name.trim(), phone: phone.trim(), date, timeSlot, source }
      const updated = updateBooking(booking.id, patch)
      const who = seated ? booking.name : name.trim()
      if (booking.assignedTableId && updated && !updated.assignedTableId) {
        const msg = `已更新 ${who} · ${dayLabel(date)} ${timeSlot} · ${guests} 位，已解除桌位 ${heldNums.join(' + ')}`
        if (reassign && updated.status === 'confirmed' && date >= todayStr()) {
          toast.action(msg, { label: '重新選桌', onClick: () => reassign(updated) }, { duration: 12000 })
        } else {
          toast.info(`${msg}，請重新指派`, { duration: 8000 })
        }
      } else if (seated && overCapacity && guestsChanged) {
        toast.info(`已更新 ${who}（${guests} 位），超過 ${heldNums.join(' + ')} 擠一擠上限，桌位未變`)
      } else {
        toast.success(`已更新 ${who} 的訂位`)
      }
      onClose()
    } finally {
      setBusy(false)
    }
  }

  // ── 欄位 ──
  const nameField = !seated && <Input label="姓名" value={name} onChange={e => setName(e.target.value)} placeholder="王小姐" />
  const phoneField = !seated && <Input label="電話（選填）" type="tel" inputMode="numeric" value={phone} onChange={e => setPhone(e.target.value)} placeholder="0912345678" />

  // 人數：大人 1–8 快選 + 9+ 自由輸入＋小孩步進器（總數上限 200）；桌位預告與儲存鍵一起釘底
  const guestsField = (
    <div className="space-y-2">
      <PartySizeField total={guests} kids={kids} onChange={(t, c) => { setKids(c); setGuests(t) }} />
      {unknown && !(guests > 0) && (
        <p data-testid="edit-guests-unknown" className="text-xs font-bold text-amber-700">帶位時未填人數，目前先以 {booking.guests} 位計</p>
      )}
    </div>
  )

  // 日期：快選 chips + 月曆（已入座不開放）
  const dateField = !seated && (
    <div>
      <label className="label">日期</label>
      <div className="flex flex-wrap gap-1.5">
        {quickDates.map(q => (
          <button key={q.date} type="button" onClick={() => pickDate(q.date)}
            className={`min-h-[44px] px-3 py-2 rounded-xl border-2 text-sm font-bold transition-all ${
              date === q.date ? 'border-chicken-red bg-chicken-red text-white' : 'border-chicken-brown/15 bg-white text-chicken-brown'}`}>
            {q.label}
          </button>
        ))}
        <button type="button" onClick={() => setShowCalendar(s => !s)}
          className={`min-h-[44px] px-3 py-2 rounded-xl border-2 text-sm font-bold transition-all ${
            !isQuickDate ? 'border-chicken-red bg-chicken-red/10 text-chicken-red' : 'border-chicken-brown/15 bg-white text-chicken-brown/70'}`}>
          {!isQuickDate ? `已選 ${dayLabel(date)}` : showCalendar ? '收合月曆 ▴' : '選月曆 ▾'}
        </button>
      </div>
      {showCalendar && (
        <div className="mt-2">
          <MonthCalendar value={date} onChange={pickDate} />
        </div>
      )}
    </div>
  )

  // 來源（已入座不開放）
  const sourceField = !seated && (
    <div>
      <label className="label">來源</label>
      <div className="flex flex-wrap gap-1.5">
        {SOURCE_OPTIONS.map(o => (
          <button key={o.value} type="button" onClick={() => setSource(o.value)}
            className={`min-h-[44px] px-3 py-2 rounded-xl border-2 text-sm font-bold transition-all ${
              source === o.value ? 'border-chicken-red bg-chicken-red/10 text-chicken-red' : 'border-chicken-brown/15 bg-white text-chicken-brown/70'}`}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  )

  // 時段（已入座不開放）：compact 晶片（與後台新增訂位同款），sm 以上 6 欄，一天的時段 3 排排完
  const slotField = !seated && (
    <div>
      <label className="label">時段（{dayLabel(date)}）</label>
      <TimeSlotPicker
        variant="compact"
        compactCols={6}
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
    </div>
  )

  // 備註
  const notesField = (
    <div>
      <label className="label">特殊需求（選填）</label>
      <div className="mb-2 grid grid-cols-3 gap-2">
        {NOTE_OPTIONS.map(n => {
          const locked = n.key === 'child' && hasKids
          const active = notes[n.key] || locked
          return (
            <button key={n.key} type="button" aria-pressed={!!active} disabled={locked}
              title={locked ? '有小孩已自動標記' : undefined}
              onClick={() => setNotes(p => ({ ...p, [n.key]: !p[n.key] }))}
              className={`min-h-[44px] px-3 py-2.5 rounded-xl border-2 text-sm font-bold transition-all disabled:cursor-not-allowed ${
                active ? 'border-chicken-red bg-chicken-red/10 text-chicken-red' : 'border-chicken-brown/15 bg-white text-chicken-brown'}`}>
              {n.label}
            </button>
          )
        })}
      </div>
      {hasKids && <p className="-mt-1 mb-2 text-xs font-bold text-chicken-red/80">有小孩，已自動標記「兒童」</p>}
      <Textarea aria-label="訂位備註" value={notes.text} onChange={e => setNotes(p => ({ ...p, text: e.target.value }))}
        placeholder="例：靠窗、慶生、長輩需軟食..." />
    </div>
  )

  return (
    <Modal
      pinFooter
      open
      onClose={onClose}
      // 已入座只剩人數＋備註兩欄 → 維持窄版；待到訂位用寬版、lg 以上兩欄（頁面捲動第 2 批・A：
      // 窄版單欄在 iPad 橫向要在彈窗內捲 640px 以上，時段卡片 3 欄 × 6 排是大宗）。
      size={seated ? 'md' : 'xl'}
      title={seated ? `改人數／備註 · ${booking.name}` : `編輯訂位 · #${booking.id}`}
      footer={
        <div className="w-full flex flex-wrap items-center justify-end gap-2">
          {tableNote && (
            <p data-testid="edit-table-note" role="status"
              className={`mr-auto self-center max-h-20 overflow-y-auto text-sm font-bold ${tableNote.tone === 'ok' ? 'text-chicken-green' : 'text-amber-700'}`}>
              {tableNote.text}
            </p>
          )}
          <Button variant="secondary" onClick={onClose} disabled={busy}>取消</Button>
          <Button onClick={handleSave} disabled={!valid || busy}>
            {busy ? '儲存中...' : valid ? (phoneCleared ? '儲存變更 · 電話已清空' : '儲存變更') : `還差：${missing.join('、')}`}
          </Button>
        </div>
      }
    >
      {seated ? (
        <div className="space-y-4">
          {guestsField}
          {notesField}
        </div>
      ) : (
        // lg 以上兩欄：左＝什麼時候、幾位（日期 → 時段 → 人數），右＝誰（姓名、電話；下方來源、備註）。
        // lg 以下單欄（#196 收尾）：姓名、電話在最前面（店員改單最常確認的是「人」，與改版前一致）→ 日期 → 時段 → 人數 → 來源 → 備註。
        // 做法：DOM 順序就是單欄順序（Tab 鍵順序與畫面一致），lg 以上用 grid 位置排成兩欄；
        //   右欄拆成上下兩塊（姓名電話／來源備註），左欄跨兩列；grid-rows-[auto_1fr] 讓左欄多出的高度只撐第二列，
        //   姓名電話與來源之間不會被拉開空白。
        <div data-testid="edit-booking-columns" className="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:grid-rows-[auto_1fr] lg:gap-x-6 lg:items-start">
          <div data-testid="edit-col-who" className="space-y-4 min-w-0 lg:col-start-2 lg:row-start-1">
            {nameField}
            {phoneField}
          </div>
          <div data-testid="edit-col-when" className="space-y-4 min-w-0 lg:col-start-1 lg:row-start-1 lg:row-span-2">
            {dateField}
            {slotField}
            {guestsField}
          </div>
          <div data-testid="edit-col-who-more" className="space-y-4 min-w-0 lg:col-start-2 lg:row-start-2">
            {sourceField}
            {notesField}
          </div>
        </div>
      )}
    </Modal>
  )
}
