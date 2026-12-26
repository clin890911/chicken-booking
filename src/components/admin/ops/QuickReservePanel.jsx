import { useKeyboardInset } from '../../../hooks/useKeyboardInset'
import { isPhoneLayout } from '../../../utils/phoneLayout'
import { useState, useEffect, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useBooking } from '../../../contexts/BookingContext'
import { useConfirm } from '../../ui/Toast'
import PartySizeField from '../PartySizeField'
import { normalizeSplit } from '../../../utils/partySplit'
import { X } from 'lucide-react'
import NumericKeypad from './NumericKeypad'
import ReturningGuestBadges, { useMatchedCustomer } from '../ReturningGuestBadges'
import HonorificNameField, { composeName, DEFAULT_TITLE } from './HonorificNameField'
import TimeSlotPicker from '../../booking/TimeSlotPicker'
import Icon from '../../ui/Icon'
import { generateTimeSlots, todayStr, nowSlot } from '../../../utils/timeSlots'
import { HOLD_LEAD_MIN } from '../../../utils/capacity'
import { staffSlotOk, nextBookableSlot } from '../../../utils/staffSlots'

const KEYPAD_WIDTH = 392
const KEYPAD_GAP = 12

const SOURCES = [
  { value: 'phone', label: '電話' },
  { value: 'walkin', label: '現場' },
]
const NOTE_OPTIONS = [
  { key: 'child', label: '兒童', icon: 'child' },
  { key: 'pet', label: '寵物', icon: 'paw' },
  { key: 'mobility', label: '行動不便', icon: 'wheelchair' },
]

// 預設時段（nextBookableSlot）與「可訂」口徑（staffSlotOk）移到 utils/staffSlots.js，
// 後台新增訂位／編輯訂位共用；這裡 re-export 維持既有 import 路徑。
export { nextBookableSlot }

// 面板開著跨過時段：所選時段已早於目前這個 30 分時段（nowSlot）→ 改選第一個「開始時間 ≥ nowSlot」且
// 非公休、剩餘席數夠的時段（與 TimeSlotPicker 的「已過」同口徑：早於 nowSlot 才算過），並給一行說明；
// 真的都沒有才清空並說「今天已沒有可訂的時段」。沒過回 null。
// 不可假設 nowSlot 本身在時段列表裡：間隔 60 分或開店非整／半點（如 11:15）時它根本不是一個時段。
// 純函式，now 可注入。
export function pastSlotFix(slot, now = new Date(), { settings = {}, tables = [], bookings = [], groupReservations = [], date, guests = 1 } = {}) {
  const cur = nowSlot(now)
  if (!slot || slot >= cur) return null
  const next = generateTimeSlots(settings.openTime, settings.closeTime, settings.slotInterval)
    .find(t => t >= cur && staffSlotOk({ settings, tables, bookings, groupReservations, date, guests }, t)) || ''
  return {
    slot: next,
    notice: !next ? `${slot} 已經過了，今天已沒有可訂的時段`
      : next === cur ? `${slot} 已經過了，已改選目前時段 ${next}`
      : `${slot} 已經過了，已改選下一個可訂時段 ${next}`,
  }
}

// 現場「今日訂位 → ＋新增今日訂位」的內嵌面板（2026-09 店主選「留在現場頁新增」）：
// 過去這顆鈕把整個後台切到「訂位 → 新增」長表單——離開現場、看不到桌況圖、姓名要用系統鍵盤打、
// 存完停在訂位清單。現在左欄原地換成這個面板：姓氏／人數／電話跟帶位一樣是大按鈕，時段只列還沒過的，
// 桌子直接點右邊桌況圖選（可不選），存完回「今日訂位」籤、新的那筆閃一下。
//
// 桌的真相（人數／時段／選的桌）放 OperationsView：桌況圖點桌與面板共用同一份，與帶位面板同一套做法。
// 面板只管姓名、電話、來源、備註。
//
// 版面：與帶位面板同骨架——上半可捲、主要動作釘底（iPad 10 橫向左欄可視高約 506pt，一定會捲）。
// 根節點 flex-1 min-h-0 flex-col 接住一面式的 min-h-0 鏈，不可加固定高。
//
// props
//   guests / onGuestsChange       人數（父層持有）
//   timeSlot / onTimeSlotChange   時段（父層持有，開面板時已預設下一個時段）
//   lockKind                      'hold' | 'preassign' | null（所選時段的鎖桌時機，capacity.lockKindFor）
//   table                         目前會用的桌（物件）或 null
//   onTablePickChange             'none'（預設，不預選）| 桌號；「用建議桌」才把建議桌號傳給 onTablePickChange
//   suggestedNumber               建議桌號（候選第一張；只提示，不自動選）
//   notice                        已選桌因人數／時段變動而改為先不指派時的說明
//   needsCombo                    沒有任何單桌坐得下（大組）→ 不選桌，存檔後再指派併桌
//   canAssign                     有沒有指派桌位的權限（沒有就不顯示桌位列）
//   onSave(payload)               回傳 false＝失敗（留在面板、不丟資料）
//   onBack()                      返回今日（面板已處理「放棄這筆新增？」確認）
//   slotNotice                    所選時段已過、已自動改選目前時段的說明（父層 pastSlotFix 算）
//   onOpenFullForm({ name, phone, source })（可選）其他日期 → 完整新增表單（只帶完整表單 prefill 支援的欄位）
//   now                           （可選）目前時間，測試注入
//   prefill                       （可選）{ name, phone, children, noteText }：候位轉訂位預填；只在面板掛載時讀一次
export default function QuickReservePanel({
  guests, onGuestsChange, timeSlot, onTimeSlotChange, slotNotice,
  lockKind, table, onTablePickChange, suggestedNumber, notice, needsCombo, canAssign = true,
  onSave, onBack, onOpenFullForm, now, prefill = null,
}) {
  const { settings, tables, bookings, groupReservations } = useBooking()
  const confirm = useConfirm()
  const [source, setSource] = useState('walkin')
  const [title, setTitle] = useState(DEFAULT_TITLE)
  const [surname, setSurname] = useState(null)
  const [customName, setCustomName] = useState(prefill?.name || '')
  const [phone, setPhone] = useState(prefill?.phone || '')
  const [notes, setNotes] = useState({ child: false, pet: false, mobility: false, text: prefill?.noteText || '' })
  const [showNoteText, setShowNoteText] = useState(!!prefill?.noteText)
  const [kids, setKids] = useState(prefill?.children || 0) // 小孩數（大人＝guests−kids）；預設 0
  // 有小孩 →「兒童」自動勾且鎖住；notes.child 只記店員自己點的（小孩改回 0 時自動勾的會消失、自己勾的保留）
  const hasKids = normalizeSplit(guests, kids).children > 0
  const [keypadOpen, setKeypadOpen] = useState(false)
  const [keypadPos, setKeypadPos] = useState(null)
  const [busy, setBusy] = useState(false)
  const matched = useMatchedCustomer(phone)
  const rootRef = useRef(null)
  const inset = useKeyboardInset(rootRef, { active: !isPhoneLayout() })
  const phoneRef = useRef(null)
  const keypadRef = useRef(null)
  const confirmingRef = useRef(false)

  // 電話帶到顧客 → 自動帶姓名（不覆蓋店員已點的姓氏或已手打的）
  useEffect(() => {
    if (matched && !surname && !customName) setCustomName(matched.name || '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matched?.phone])

  // 漂浮數字鍵盤定位：與帶位面板同一套（portal + fixed，不在一面式版面鏈上加 relative/transform）
  const placeKeypad = () => {
    const f = phoneRef.current?.getBoundingClientRect()
    const r = rootRef.current?.getBoundingClientRect()
    if (!f || !r) return
    const width = Math.min(KEYPAD_WIDTH, window.innerWidth - KEYPAD_GAP * 2)
    const left = Math.max(KEYPAD_GAP, Math.min(f.right + KEYPAD_GAP, window.innerWidth - width - KEYPAD_GAP))
    // 矮螢幕／整頁捲到面板底在畫面上方時，貼底對齊會把鍵盤頂到畫面外 → 夾回視窗內
    const maxBottom = Math.max(KEYPAD_GAP, window.innerHeight - (keypadRef.current?.offsetHeight || 0) - KEYPAD_GAP)
    const bottom = Math.min(maxBottom, Math.max(KEYPAD_GAP, window.innerHeight - r.bottom))
    setKeypadPos({ left, bottom, width })
  }
  useLayoutEffect(() => {
    if (!keypadOpen) return
    placeKeypad()
    const onResize = () => placeKeypad()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keypadOpen])

  const displayName = composeName(title, surname, customName.trim()) || ''
  const phoneRequired = source === 'phone'   // 現場客可不留電話（沿用新增表單 U4：空電話不建/不併顧客檔）
  const missing = [
    !displayName && '姓名',
    phoneRequired && !phone.trim() && '電話',
    !timeSlot && '時段',
  ].filter(Boolean)
  const valid = missing.length === 0 && Number(guests) > 0
  const dirty = !!displayName || !!phone.trim()

  // 桌位語意據實：鎖桌型＝「桌 105」、預配型＝「預配 105」
  const tableLabel = !canAssign ? ''
    : needsCombo ? '大組待併桌'
    : table ? (lockKind === 'preassign' ? `預配 ${table.number}` : `桌 ${table.number}`)
    : timeSlot ? '先不指派' : ''
  // 電話欄在捲動區下半，現場客沒填也能存 → 在鈕上講明，漏填看得到
  const confirmLabel = ['確認新增', timeSlot, `${guests} 位`, tableLabel, !phone.trim() && '沒留電話'].filter(Boolean).join(' · ')

  const back = async () => {
    if (confirmingRef.current) return
    if (dirty) {
      confirmingRef.current = true
      const ok = await confirm('剛剛填的姓名／電話不會留下。', {
        title: '放棄這筆新增？', confirmLabel: '放棄', cancelLabel: '繼續填', danger: true,
      })
      confirmingRef.current = false
      if (!ok) return
    }
    onBack?.()
  }

  // ESC：鍵盤開著先收鍵盤，否則等同「返回」（確認框開著時不重複觸發）
  const escRef = useRef(null)
  escRef.current = () => {
    if (confirmingRef.current) return
    if (keypadOpen) { setKeypadOpen(false); return }
    back()
  }
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') escRef.current?.() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const save = () => {
    if (!valid || busy) return
    setBusy(true)
    const ok = onSave?.({
      name: displayName,
      phone: phone.trim(),
      source,
      guests: Number(guests),
      children: normalizeSplit(guests, kids).children,
      timeSlot,
      notes: { ...notes, child: notes.child || hasKids, text: notes.text.trim() },
    })
    // 成功時父層會把面板收起（元件卸載＝清空）；失敗則留著全部欄位讓店員重試
    if (ok === false) setBusy(false)
  }

  const chipCls = (active) => `min-h-[44px] px-3.5 rounded-xl border-2 text-sm font-bold transition-all ${
    active ? 'border-chicken-red bg-chicken-red/10 text-chicken-red' : 'border-chicken-brown/15 bg-white text-chicken-brown/70'}`

  // 桌位列（釘底）：選桌靠右邊桌況圖，這裡只顯示「現在會用哪張」與「先不指派」切換
  const tableRow = (() => {
    if (!canAssign) return null
    if (!timeSlot) {
      return <p className="text-xs font-bold text-chicken-brown/55">選好時段後，桌況圖會標出可用的桌</p>
    }
    if (needsCombo) {
      return (
        <p className="text-xs font-bold text-amber-700">
          店裡沒有單桌坐得下 {guests} 位：先存檔，接近時段再到「今日」按「指派桌位」併桌
        </p>
      )
    }
    // 釘底空間有限（iPad 左欄可視高約 506pt）→ 一行講完；門檻說明放 title
    const kindHint = lockKind === 'preassign' ? '預配：桌子先不鎖、現在仍可帶位' : '存檔後立刻鎖桌'
    return (
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <span className="text-xs font-bold text-chicken-brown/60 flex-none">桌位</span>
          {table ? (
            <span data-testid="reserve-table" className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-sm font-bold ${
              lockKind === 'preassign' ? 'bg-blue-100 text-blue-800' : 'bg-chicken-green/15 text-chicken-green'}`}>
              {lockKind === 'preassign' ? `預配 ${table.number}` : `桌 ${table.number}`}
              <span className="text-[11px] font-semibold">· {table.capacity} 人桌{Number(guests) > (Number(table.capacity) || 0) ? ' · 擠一擠' : ''}{table.number === suggestedNumber ? ' · 建議' : ''}</span>
            </span>
          ) : (
            <span data-testid="reserve-table" className="text-sm font-bold text-chicken-brown/60">
              {suggestedNumber ? '先不指派' : '這個時段沒有不撞桌的桌 · 先不指派'}
            </span>
          )}
          <div className="flex-1" />
          {!table && suggestedNumber ? (
            <button type="button" onClick={() => onTablePickChange?.(suggestedNumber)}
              className="min-h-[44px] px-3 rounded-lg border border-chicken-brown/15 bg-white text-xs font-bold text-chicken-brown/70">
              用建議桌 {suggestedNumber}
            </button>
          ) : table ? (
            <button type="button" onClick={() => onTablePickChange?.('none')}
              className="min-h-[44px] px-3 rounded-lg border border-chicken-brown/15 bg-white text-xs font-bold text-chicken-brown/70">
              先不指派
            </button>
          ) : null}
        </div>
        {notice && (
          <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs font-bold text-amber-800">{notice}</div>
        )}
        <p className="text-[11px] font-bold text-chicken-brown/50"
          title={`離用餐 ${HOLD_LEAD_MIN} 分內新增才會直接鎖桌；更早只預配，現場帶位用到這張桌會提醒`}>
          {table ? `${kindHint} · 點桌況圖可換桌` : suggestedNumber ? '存檔後先不指派 · 點桌況圖可選桌' : '存檔後先不指派'}
        </p>
      </div>
    )
  })()

  return (
    <div ref={rootRef} style={inset ? { paddingBottom: inset + 8 } : undefined} className="flex-1 min-h-0 phone:flex-none flex flex-col" data-testid="quick-reserve-panel">
      {/* 頂端：返回＋標題（取代分頁籤列，避免填到一半誤切籤丟資料） */}
      <div className="flex-none flex items-center gap-2 border-b border-chicken-brown/10 px-2 py-1">
        <button type="button" onClick={back}
          className="min-h-[44px] px-2.5 rounded-lg text-sm font-bold text-chicken-brown/70 hover:bg-chicken-brown/5 inline-flex items-center gap-1">
          <Icon name="chevronLeft" size={16} />返回今日
        </button>
        <div className="flex-1 text-right text-sm font-bold text-chicken-red">新增今日訂位</div>
        {onOpenFullForm && (
          // 已填的姓名／電話／來源一起帶過去（完整表單 prefill 支援的欄位；key 存在就覆蓋，空字串＝清空）。
          // 人數、特殊需求完整表單的 prefill 不支援，不帶。
          <button type="button" onClick={() => onOpenFullForm({ name: displayName, phone: phone.trim(), source })}
            title="訂明天以後、或需要 LINE／線上代訂等其他來源時用完整表單"
            className="min-h-[44px] px-2.5 rounded-lg border border-chicken-red/40 text-sm font-bold text-chicken-red whitespace-nowrap">
            其他日期
          </button>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto phone:flex-none phone:overflow-visible p-3 space-y-2">
        <HonorificNameField
          title={title}
          surname={surname}
          onChange={({ title: t, surname: s }) => { setTitle(t); setSurname(s) }}
          custom={customName}
          onCustomChange={setCustomName}
        />

        <PartySizeField total={guests} kids={kids} onChange={(t, c) => { setKids(c); onGuestsChange(t) }} size="lg" />

        <div>
          <label className="label !text-xs !mb-1">時段（今天 · 已過的不列）</label>
          {slotNotice && (
            <p role="status" data-testid="slot-notice" className="mb-1 text-xs font-bold text-amber-700">{slotNotice}</p>
          )}
          <TimeSlotPicker
            variant="compact"
            date={todayStr()}
            value={timeSlot}
            onChange={onTimeSlotChange}
            settings={settings}
            tables={tables}
            bookings={bookings}
            groupReservations={groupReservations}
            guests={Number(guests) || 1}
            hideFull={false}
            ignoreOnlineClosure
            allowFull
            {...(now ? { now } : {})}
          />
        </div>

        {/* 電話：點欄位浮出大數字鍵盤（inputMode none：不叫出 iOS 軟鍵盤，左欄才不會被推走） */}
        <div>
          <label className="label !text-xs !mb-1">
            電話
            <span className="ml-1.5 text-[11px] font-semibold text-chicken-brown/50">帶顧客檔 · 過敏註記</span>
          </label>
          <input
            ref={phoneRef}
            type="tel"
            inputMode="none"
            aria-label="電話"
            value={phone}
            onChange={e => setPhone(e.target.value.replace(/\D/g, '').slice(0, 10))}
            onClick={() => setKeypadOpen(true)}
            onFocus={() => setKeypadOpen(true)}
            placeholder="0912345678"
            className={`w-full h-[60px] rounded-xl border-2 px-3 text-[22px] font-bold tracking-wider tabular-nums outline-none transition-all bg-white ${
              keypadOpen ? 'border-chicken-red ring-4 ring-chicken-red/20' : 'border-chicken-brown/15'}`}
          />
          <ReturningGuestBadges phone={phone} matched={matched} />
        </div>

        {/* 標籤列：來源（電話／現場，二選一）＋特殊需求；備註收合（多數訂位不需要）。
            2026-12-26 Barry：兩種來源都會填電話，電話欄合成一個，來源降成這裡的標籤。
            沒留電話的現場客仍可存（不逼填假號，空電話不建顧客檔）；標「電話」的一定要有號碼。 */}
        <div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <span role="group" aria-label="來源" className="inline-flex gap-1.5 pr-2 mr-0.5 border-r border-chicken-brown/15">
              {SOURCES.map(o => (
                <button key={o.value} type="button" aria-pressed={source === o.value} aria-label={`來源：${o.label}`}
                  onClick={() => setSource(o.value)} className={chipCls(source === o.value)}>
                  {o.label}
                </button>
              ))}
            </span>
            {NOTE_OPTIONS.map(n => {
              const locked = n.key === 'child' && hasKids
              const active = !!notes[n.key] || locked
              return (
                <button key={n.key} type="button" aria-pressed={active} disabled={locked}
                  title={locked ? '有小孩已自動標記' : undefined}
                  onClick={() => setNotes(p => ({ ...p, [n.key]: !p[n.key] }))}
                  className={`${chipCls(active)} inline-flex items-center gap-1 disabled:cursor-not-allowed`}>
                  <Icon name={n.icon} size={14} />{n.label}
                </button>
              )
            })}
            <button type="button" aria-expanded={showNoteText || !!notes.text}
              onClick={() => setShowNoteText(v => !v)}
              className="min-h-[44px] px-2 text-xs font-bold text-chicken-brown/60 underline underline-offset-2">
              {showNoteText || notes.text ? '備註 ▴' : '＋ 備註'}
            </button>
          </div>
          {hasKids && <p className="mt-1 text-xs font-bold text-chicken-red/80">有小孩，已自動標記「兒童」</p>}
          {(showNoteText || notes.text) && (
            <input type="text" value={notes.text} aria-label="備註"
              onChange={e => setNotes(p => ({ ...p, text: e.target.value }))}
              placeholder="例：靠窗、慶生、長輩需軟食"
              className="input mt-1.5 !h-[48px]" />
          )}
        </div>
      </div>

      {/* 釘底：桌位列＋主按鈕。欄位不齊時按鈕停用並直接寫「還差：…」 */}
      <div data-rail-footer className={`flex-none border-t border-chicken-brown/10 bg-white ${inset ? "px-2 py-1" : "p-3 space-y-2"}`}>
        {!inset && tableRow}
        <button
          type="button"
          onClick={save}
          disabled={!valid || busy}
          className={`w-full min-h-[52px] rounded-xl px-3 text-base font-bold transition-all ${
            valid ? 'bg-chicken-red text-white shadow-sm active:scale-[.99]' : 'bg-chicken-brown/10 text-chicken-brown/50 cursor-not-allowed'}`}
        >
          {valid ? confirmLabel : `還差：${missing.join('／')}`}
        </button>
      </div>

      {keypadOpen && typeof document !== 'undefined' && createPortal(
        <>
          <div className="fixed inset-0 z-[70] bg-black/20" onClick={() => setKeypadOpen(false)} aria-hidden="true" />
          <div
            ref={keypadRef}
            role="dialog"
            aria-label="電話數字鍵盤"
            className="lg-float lg-keypad fixed z-[71] rounded-[28px] p-3 phone:max-h-[calc(100dvh-24px)] phone:overflow-y-auto"
            style={keypadPos
              ? { left: keypadPos.left, bottom: keypadPos.bottom, width: keypadPos.width }
              : { left: KEYPAD_GAP, bottom: KEYPAD_GAP, width: KEYPAD_WIDTH, visibility: 'hidden' }}
          >
            <div className="flex items-start gap-2.5 px-1.5 pb-3 pt-1">
              <div className="min-w-0">
                <div className="text-3xl font-bold tracking-widest tabular-nums text-white">
                  {phone || <span className="text-white/30">輸入電話</span>}
                </div>
                <div className="mt-1 text-[11px] font-bold text-white/60">
                  {matched ? (
                    <>
                      常客・{matched.name || '（未留名）'}
                      {matched.lastVisit ? `・上次 ${new Date(matched.lastVisit).toLocaleDateString('zh-TW')}` : ''}
                      {matched.allergies && <b className="text-red-300">・忌{matched.allergies}</b>}
                    </>
                  ) : phone.length >= 4 ? '查無顧客檔（新客）' : '輸入 4 碼以上自動比對常客'}
                </div>
              </div>
              <button type="button" aria-label="收起鍵盤" onClick={() => setKeypadOpen(false)}
                className="ml-auto -my-1 -mr-1 flex-none inline-flex items-center justify-center h-11 w-11 rounded-full bg-white/15 text-white">
                <X size={20} strokeWidth={2.4} aria-hidden="true" />
              </button>
            </div>
            <NumericKeypad value={phone} onChange={setPhone} tone="dark" onDone={() => setKeypadOpen(false)} />
          </div>
        </>,
        document.body,
      )}
    </div>
  )
}
