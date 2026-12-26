import { useState, useEffect, useMemo, useRef } from 'react'
import MonthCalendar from '../booking/MonthCalendar'
import TimeSlotPicker from '../booking/TimeSlotPicker'
import { Card, Input, Textarea, Button } from '../ui'
import PartySizeField from './PartySizeField'
import { normalizeSplit, splitSuffix } from '../../utils/partySplit'
import TablePickField from './TablePickField'
import { useToast } from '../ui/Toast'
import { useBooking } from '../../contexts/BookingContext'
import { useAuth } from '../../contexts/AuthContext'
import { useCustomerLookup } from '../../hooks/useCloudHistory'
import { CloudLookupNote } from './ReturningGuestBadges'
import { getNoshowCount } from '../../services/bookingService'
import { todayStr, dayLabel, formatDate, addDays } from '../../utils/timeSlots'
import { isTableUsableOnDate } from '../../utils/tableAvailability'
import { HOLD_LEAD_MIN, squeezeSeats, isDayClosedForClosures } from '../../utils/capacity'
import { nextBookableSlot, slotForDateChange } from '../../utils/staffSlots'
import HonorificNameField, { composeName, DEFAULT_TITLE } from './ops/HonorificNameField'
import { saveDraft, saveDraftList, loadDraft, putBackDraft, splitDraftFor, samePhone, reviveDraft, draftHasContent, markPrefillUsed, isPrefillUsed } from '../../utils/bookingDraft'
import { useKeyboardInset } from '../../hooks/useKeyboardInset'
import { revealInScroller } from '../../utils/revealInScroller'

// 後台新增訂位 — 電話為先導鍵，自動帶顧客檔
// 設計：緊湊單頁、由上而下一路填完；缺漏欄位即時列在底部黏性操作列（點 pill 捲到該欄）；
// 日期用「今天/明天/後天」chips 快選、月曆預設收合（解決日期區佔版面、難以定位缺漏的問題）。
// 註：旅行社團體請走「規劃」分頁的預排流程（整桌容量把關 + 回傳單），不再用單筆 group 訂位，
// 避免與團體預排的容量重複計算。
const SOURCE_OPTIONS = [
  { value: 'phone',  label: '電話' },
  { value: 'line',   label: 'LINE' },
  { value: 'walkin', label: '現場' },
  { value: 'online', label: '線上代訂' },
]

const NOTE_OPTIONS = [
  { key: 'pet',      label: '寵物' },
  { key: 'child',    label: '兒童' },
  { key: 'mobility', label: '行動不便' },
]

// 目前開著的那張表單怎麼接回「清空重填」前的內容。toast 的復原鈕可能在切頁後才按：
// 表單還開著（或重開了）→ 交給它；沒開 → 直接寫回草稿。
let liveRestore = null

// onAssignTable(booking)：「到桌況圖選」或事後「指派桌」→ 今天去現場指派模式、未來去規劃頁預配（AdminPage 分流）
// onMoveTable(booking)：存檔後 toast 的「改桌」→ 現場頁 move 模式
// continuous：連續新增（電話訂位入口專用）——存檔後保留日期＋時段，只清姓名／電話／人數／備註，
//   游標回電話欄（不另跳提示，避免與「已建立」toast 疊兩則）。其他入口（現場頁、日曆）不傳 → 行為與過去完全相同。
export default function AddBookingView({ onCreated, onAssignTable, onMoveTable, initial, continuous = false }) {
  const { bookings, tables, groupReservations, settings, addBooking, findReserveCandidates, assignBookingToTable, preassignBookingTable } = useBooking()
  const { user } = useAuth()
  const toast = useToast()

  // 填到一半的草稿（utils/bookingDraft）：切去別頁再回來要還在。只在掛載時決定一次——
  //   帶著客人的新預填（名冊、現場「其他日期」）→ 照預填，原本的放旁邊（parked），可按「接著填」；
  //     但同一支電話已有填到一半的 → 接回那張（不另開，免得重複建單）
  //   只帶日期的新預填（日曆）→ 還原草稿，日期用新點的那天
  //   沒有新預填 → 直接還原
  const owner = user?.email || 'staff'
  const [boot] = useState(() => {
    const used = !!initial && isPrefillUsed(initial.seq)
    const person = !!initial && (initial.phone !== undefined || initial.name !== undefined)
    const draft = loadDraft(owner)
    let current = draft
    let others = draft?.parked || []
    if (draft && initial && !used && person) {
      ({ current, parked: others } = splitDraftFor(draft, initial.phone))
      if (!current) return { seed: initial, parked: others }
    }
    if (current) {
      const r = reviveDraft(current, { date: initial && !used ? initial.date : undefined, settings, tables, bookings, groupReservations })
      return { form: r.form, notice: r.notice, parked: others, skip: initial }
    }
    // 帶客人的預填已用過（存檔了或清掉了）→ 不再帶一次，免得同一位客人重複建單
    return used && person ? { skip: initial } : { seed: initial }
  })
  const d0 = boot.form
  const [restored, setRestored] = useState(!!d0)
  const [parked, setParked] = useState(boot.parked || []) // 旁邊還沒填完的其他張
  const [draftNotice, setDraftNotice] = useState(boot.notice || '')

  const [phone, setPhone] = useState(d0?.phone ?? boot.seed?.phone ?? '')
  const [source, setSource] = useState(d0?.source || boot.seed?.source || 'phone')
  // 姓名＝稱謂＋姓氏快選（與現場帶位同一個元件；免切注音）＋常駐手打欄（全名／罕見姓）。
  // 單姓接稱謂、全名不接（composeName）。存進訂位的仍是同一個 name 字串，資料結構不變。
  const [title, setTitle] = useState(d0?.title || DEFAULT_TITLE)
  const [surname, setSurname] = useState(d0?.surname ?? null)
  const [customName, setCustomName] = useState(d0?.customName ?? boot.seed?.name ?? '')
  const name = composeName(title, surname, customName.trim())
  const [guests, setGuests] = useState(d0?.guests ?? 2)
  const [kids, setKids] = useState(d0?.kids ?? 0) // 小孩數（大人＝guests−kids）；guests 仍是總人數、容量邏輯只讀它
  // 有小孩 →「兒童」自動勾且鎖住。notes.child 只記店員自己點的；有效值＝自己點的 || 有小孩，
  // 所以小孩改回 0 時：自動勾的會跟著取消、店員自己勾的保留。
  const hasKids = normalizeSplit(guests, kids).children > 0
  const [date, setDate] = useState(d0?.date || todayStr())
  const [showCalendar, setShowCalendar] = useState(false)
  // 今天 → 預選下一個可訂時段（接電話大多訂接下來的場，多數不必改）
  const [timeSlot, setTimeSlot] = useState(() => d0 ? d0.timeSlot : nextBookableSlot({ settings, tables, bookings, groupReservations, date: todayStr(), guests: 2 }))
  // 店員是否真的點過時段。「今天自動預選」不算：沒點過 → 換到非今天要清空（缺時段提示才會回來，
  // 否則接電話時預選的今天時段會被默默沿用到別天，訂錯時間）；點過 → 才走「新日期同時段仍可訂就保留」。
  const slotTouched = useRef(!!d0?.slotTouched)
  const [slotPickSeq, setSlotPickSeq] = useState(0) // 點到跟預選同一個時段時值沒變，靠它讓草稿記下「點過了」
  const pickSlot = (t) => { slotTouched.current = true; setSlotPickSeq(n => n + 1); setTimeSlot(t); setTableNotice(''); setDraftNotice('') }
  const [notes, setNotes] = useState(d0?.notes || { pet: false, child: false, mobility: false, text: '' })
  // 桌位選擇：'unset'＝店員還沒點過（不預選任何桌；店主 2026-11 拍板：建議桌只列出、不自動選）｜
  // 桌號＝店員明確點選的桌｜'map'＝到桌況圖選｜'none'＝店員點了「先不指派」
  const [tablePick, setTablePick] = useState(d0?.tablePick || 'unset')
  const [tableNotice, setTableNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [attempted, setAttempted] = useState(false) // 按過提交才顯示欄位級紅框

  const rootRef = useRef(null)
  // 手機的確認列與子分頁列是 sticky、疊在捲動區上：把欄位捲進畫面時要扣掉它們的高度（iPad 兩者都在捲動區外，不扣）
  const revealField = (el, smooth = false) => {
    const bar = confirmBarRef.current
    const css = bar && window.getComputedStyle(bar)
    const overlay = css?.position === 'sticky'
    revealInScroller(el, {
      clear: overlay ? bar.offsetHeight + (parseFloat(css.bottom) || 0) : 0,
      clearTop: overlay ? bar.closest('[data-fill-page]')?.querySelector('[data-sticky-bar]')?.offsetHeight || 0 : 0,
      smooth,
    })
  }
  // 螢幕鍵盤蓋住內容區多少 → 確認列往上讓（iPad 靠根元素 padding；手機另外把 sticky 的 bottom 墊高）
  const keyboardInset = useKeyboardInset(rootRef, { within: '[data-testid="admin-content"]', reveal: revealField })
  const phoneRef = useRef(null)
  const nameRef = useRef(null)
  const guestsRef = useRef(null)
  const slotRef = useRef(null)
  const confirmBarRef = useRef(null)

  // 自動帶顧客檔
  // 本機（日期窗內）找不到、電話滿 8 碼 → 向雲端查老顧客檔（見 hooks/useCloudHistory）。
  // 雲端查到的顧客在建立訂位時由 bookingService.create 收進本機，不會另建空白顧客檔。
  const customerLookup = useCustomerLookup(phone)
  const matchedCustomer = customerLookup.customer

  const noshowCount = phone ? getNoshowCount(phone) : 0

  // 偵測 customer 自動填（不覆蓋店員已點的姓氏／已手打的）
  useEffect(() => {
    if (matchedCustomer && !surname && !customName.trim()) {
      setCustomName(matchedCustomer.name || '')
      if (matchedCustomer.notes && !notes.text) {
        setNotes(n => ({ ...n, text: matchedCustomer.notes }))
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matchedCustomer?.phone])

  // 換日：店員點過的時段在新日期仍可訂就保留；不行 → 今天預選下一個可訂時段、其他日清空重選（utils/staffSlots）。
  // 沒點過（只是今天自動預選的）→ 換到非今天一律清空。
  const lastDateRef = useRef(date)
  useEffect(() => {
    if (lastDateRef.current === date) return
    lastDateRef.current = date
    setTimeSlot(prev => (!slotTouched.current && date !== todayStr())
      ? ''
      : slotForDateChange(prev, { settings, tables, bookings, groupReservations, date, guests }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date])

  // 預填來源有兩條：名冊「新增訂位」（phone/name/source 一定會給，含空字串代表刻意清空——
  // 例如現場頁「＋新增今日訂位」傳 null 顧客）／日曆選日期後「＋新增訂位」（只給 date）。
  // 用「欄位是否存在於 initial」而非「truthy」判斷是否覆蓋：
  // 這樣只帶 date 的日曆預填不會誤把使用者已填的姓名電話洗掉，名冊路徑的清空語意也不受影響。
  // initial.seq 變更時才重帶（AddBookingView 已掛載時也生效）。
  useEffect(() => {
    if (!initial) return
    markPrefillUsed(initial.seq)
    if (initial === boot.skip) return // 還原草稿時日期已套用；用過的客人預填不再帶
    if (initial.date) baseline.current = { date: initial.date, timeSlot: '' }
    if (initial.phone !== undefined) setPhone(initial.phone)
    if (initial.name !== undefined) { setCustomName(initial.name); setSurname(null) }
    if (initial.source) setSource(initial.source)
    if (initial.date) setDate(initial.date)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial?.seq])

  // 每次改動就存草稿（切頁是直接卸載，沒有「離開前」可以攔）。沒內容＝不留；旁邊那張（parked）要接回來。
  const baseline = useRef({ date: boot.skip && !d0 ? todayStr() : (boot.seed?.date || todayStr()), timeSlot: '' })
  const currentForm = () => ({ phone, source, title, surname, customName, guests, kids, date, timeSlot, slotTouched: slotTouched.current, notes, tablePick })
  // 名冊帶進來、除了姓名電話（與顧客檔自動帶的備註）什麼都沒動過
  const isPristine = (form) => {
    const seed = boot.seed || (d0?.pristine ? { phone: d0.phone, name: d0.customName } : null)
    if (!seed || (seed.phone === undefined && seed.name === undefined)) return false
    if (form.phone !== (seed.phone || '') || form.customName !== (seed.name || '')) return false
    const auto = !!form.notes.text && form.notes.text === matchedCustomer?.notes
    return !draftHasContent({ ...form, phone: '', customName: '', notes: { ...form.notes, text: auto ? '' : form.notes.text } }, baseline.current)
  }
  useEffect(() => {
    const form = currentForm()
    if (draftHasContent(form, baseline.current)) saveDraft(owner, { ...form, pristine: isPristine(form), parked })
    else saveDraftList(owner, parked)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner, phone, source, title, surname, customName, guests, kids, date, timeSlot, slotPickSeq, notes, tablePick, parked, matchedCustomer?.notes])
  const applyForm = (f) => {
    lastDateRef.current = f.date // 日期與時段一起換，不走「換日重選時段」
    slotTouched.current = !!f.slotTouched
    setPhone(f.phone); setSource(f.source); setTitle(f.title); setSurname(f.surname); setCustomName(f.customName)
    setGuests(f.guests); setKids(f.kids); setDate(f.date); setTimeSlot(f.timeSlot); setNotes(f.notes)
    setTablePick(f.tablePick); setTableNotice(''); setAttempted(false)
  }
  const blankForm = () => ({
    phone: '', source: 'phone', title: DEFAULT_TITLE, surname: null, customName: '', guests: 2, kids: 0, date: todayStr(), slotTouched: false,
    timeSlot: nextBookableSlot({ settings, tables, bookings, groupReservations, date: todayStr(), guests: 2 }),
    notes: { pet: false, child: false, mobility: false, text: '' }, tablePick: 'unset',
  })
  const startOver = () => {
    const before = currentForm()
    const rest = parked
    baseline.current = { date: todayStr(), timeSlot: '' }
    applyForm(blankForm()); setRestored(false); setDraftNotice('')
    toast.action('已清空，可以重填', { label: '↩ 復原', onClick: () => {
      if (!liveRestore) return putBackDraft(owner, before, rest)
      if (liveRestore.owner === owner) liveRestore.run(before)
    } }, { duration: 8000 })
  }
  // 接著填旁邊的某一張；目前這張若有內容就換到旁邊，都不丟
  const switchTo = (form, others) => {
    const cur = currentForm()
    const r = reviveDraft(form, { settings, tables, bookings, groupReservations })
    const keep = draftHasContent(cur, baseline.current) ? [cur] : []
    baseline.current = { date: todayStr(), timeSlot: '' }
    applyForm(r.form); setDraftNotice(r.notice); setParked([...keep, ...others]); setRestored(true)
  }
  useEffect(() => {
    const mine = { owner, run: (form) => switchTo(form, parked) }
    liveRestore = mine
    return () => { if (liveRestore === mine) liveRestore = null }
  })
  const draftLabel = (f) => [composeName(f.title, f.surname, String(f.customName || '').trim()) || f.phone || '未填姓名', dayLabel(f.date), f.slotTouched && f.timeSlot, `${f.guests} 位`].filter(Boolean).join(' · ')

  // 來源＝現場：電話選填。現場客常不留電話，過去必填逼得店員填 09000000 這類假號，
  // 而 create 依電話 upsert 顧客檔 → 不同客人被併成同一個顧客檔（過敏備註、no-show 次數全混在一起）。
  // 空電話本來就不建/不併顧客檔（bookingService.create／customerService.upsert 都有守門）。
  const phoneOptional = source === 'walkin'

  // 缺漏清單：底部黏性列即時顯示「還差哪幾欄」，點 pill 捲到該欄
  const missing = useMemo(() => [
    !phoneOptional && !phone.trim() && { key: 'phone', label: '電話', ref: phoneRef },
    !name.trim() && { key: 'name', label: '姓名', ref: nameRef },
    !(guests > 0) && { key: 'guests', label: '人數', ref: guestsRef },
    !timeSlot && { key: 'slot', label: '時段', ref: slotRef },
  ].filter(Boolean), [phoneOptional, phone, name, guests, timeSlot])
  const valid = missing.length === 0

  // === 桌位（僅今天）===
  // 存檔語意依鎖桌時機（capacity.lockKindFor，店主 2026-09 拍板「接近時段才鎖」）：
  //   hold      離用餐 ≤ 30 分（含已過）→ 存檔即鎖桌（reserved）。候選＝此刻空桌、依鎖桌區間
  //             [min(現在, 時段), 時段+佔位) 不撞別筆預配/團保（只比時段會反向撞桌，見 PR #131）。
  //   preassign 更早 → 只預配（booking.assignedTableId，桌況仍空）。候選＝桌子不必此刻空著，
  //             只要此刻的佔用不延續進 [時段, 時段+佔位)，且不撞別筆預配/團保。
  // 兩種都走 findReserveCandidates（排序沿用 findSuitableTables：浪費小 → 1F → 桌號）。
  // 未來日不在這裡選桌（存檔後 toast 引導到規劃頁預配）。
  // 30 秒 tick：表單開著跨過「前 30 分」門檻時，候選與存檔語意跟著換（不停在過期的判斷）。
  const [nowMs, setNowMs] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 30000)
    return () => clearInterval(id)
  }, [])
  const isToday = date === todayStr()
  const reserve = useMemo(
    () => (isToday && timeSlot && guests > 0)
      ? findReserveCandidates(guests, { date, timeSlot, now: new Date(nowMs) })
      : { kind: null, tables: [] },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isToday, date, timeSlot, guests, tables, bookings, groupReservations, nowMs],
  )
  const lockKind = reserve.kind
  const tableCandidates = reserve.tables
  // 沒有候選時分辨原因：店裡有沒有「任何」單桌容量坐得下（不看此刻桌況）。
  //   有 → 只是此刻沒空桌可鎖（被佔、被預配、團保）→ 預設「先不指派」，接近用餐時間再到現場頁指派
  //   沒有 → 需要併桌 → 預設「到桌況圖選（可併桌）」
  const anySingleFits = useMemo(
    () => (tables || []).some(t => isTableUsableOnDate(t, date) && squeezeSeats([t]) >= guests),
    [tables, date, guests],
  )
  const emptyDefault = anySingleFits ? 'none' : 'map'
  // 實際會用的選擇：只採用店員明確點選的桌，不預選候選第一張（建議桌只在晶片上標「建議」）。
  // 沒點過（'unset'）→ 有單桌坐得下＝先不指派；沒有任何單桌坐得下（大組）＝導引到桌況圖併桌（不是預選桌）。
  const tableChoice = useMemo(() => {
    if (!isToday || !timeSlot) return null
    if (tablePick === 'none') return { kind: 'none' }
    if (tablePick === 'map') return { kind: 'map' }
    if (tablePick === 'unset') return { kind: emptyDefault }
    const t = tableCandidates.find(x => x.number === tablePick)
    return t ? { kind: 'table', table: t } : { kind: emptyDefault }
  }, [isToday, timeSlot, tablePick, tableCandidates, emptyDefault])

  // 人數/時段改變後，店員點選的桌不再合格 → 改回「未選桌」並明講（不自動換成別張建議桌）
  useEffect(() => {
    if (!isToday || !timeSlot) return
    if (['unset', 'map', 'none'].includes(tablePick)) return
    if (tableCandidates.some(t => t.number === tablePick)) return
    setTablePick('unset')
    setTableNotice(`${tablePick} 不適用目前的人數／時段，已改為${emptyDefault === 'none' ? '先不指派' : '「到桌況圖選」'}`)
  }, [isToday, timeSlot, tablePick, tableCandidates, emptyDefault])

  const pickTable = (v) => { setTablePick(v); setTableNotice('') }
  const tableEmptyReason = !anySingleFits
    ? `店裡沒有單桌坐得下 ${guests} 位，需要併桌：存檔後到桌況圖選（可點多張同層空桌）。`
    : lockKind === 'preassign'
      ? '這個時段沒有不撞桌的桌可預配，先存檔、接近用餐時間再到現場頁指派。'
      : '此刻沒有空桌可鎖，先存檔、接近用餐時間再到現場頁指派。'
  const tableSuffix = tableChoice?.kind === 'table'
    ? (lockKind === 'preassign' ? ` · 預配 ${tableChoice.table.number}` : ` · 桌 ${tableChoice.table.number}`)
    : tableChoice?.kind === 'map' ? ' · 到桌況圖選桌'
    : tableChoice?.kind === 'none' ? ' · 先不指派'
    : ''

  // 點「還差」pill 或缺欄時按確認鈕：亮出欄位級紅框並捲到該欄
  const scrollToField = (m) => {
    setAttempted(true)
    if (m.ref.current) revealField(m.ref.current, true)
  }

  // 日期快選 chips：今天 / 明天 / 後天 / 其他日期（展開緊湊月曆）
  // 頁面捲動第 2 批・A：sm 以上 7 天＋「選月曆」排成單列 8 格（原本 2 排）。格子變窄，所以
  // 第 4 天起改成「上 M/D、下 週X」兩行（原本 M/D(週X) 一行＋「N 天後」），字級不變。
  const quickDates = useMemo(() => {
    // 連假期間電話訂位常問一週內的日子：0–6 天都給快選
    const base = new Date()
    return [0, 1, 2, 3, 4, 5, 6].map(i => {
      const d = formatDate(addDays(base, i))
      const dt = new Date(d + 'T00:00:00')
      const md = `${dt.getMonth() + 1}/${dt.getDate()}`
      const wk = ['日', '一', '二', '三', '四', '五', '六'][dt.getDay()]
      if (i < 3) return { date: d, label: i === 0 ? '今天' : i === 1 ? '明天' : '後天', sub: `${md}(${wk})`, aria: `${i === 0 ? '今天' : i === 1 ? '明天' : '後天'} ${md} 週${wk}` }
      return { date: d, label: md, sub: `週${wk}`, aria: `${md} 週${wk}（${i} 天後）` }
    })
  }, [])
  // 店員自己點日期 → 換到別天時段會清空，把時段區帶進畫面（iPad 直向時段在確認列下面，看不到就不知道還要點什麼）。
  // 只認「點日期」這個動作：名冊／日曆帶日期進來時要停在最上面的電話欄，不可捲走。
  const [datePickSeq, setDatePickSeq] = useState(0)
  const pickDate = (d) => { setDate(d); setShowCalendar(false); setDatePickSeq(n => n + 1) }
  useEffect(() => {
    if (!datePickSeq) return undefined
    // 等一格：同一次點擊還會清空時段、讓確認列多出「時段」標籤，要用變動後的版面量
    const id = requestAnimationFrame(() => { if (slotRef.current) revealField(slotRef.current, true) })
    return () => cancelAnimationFrame(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [datePickSeq])
  const isQuickDate = quickDates.some(q => q.date === date)
  // 「選月曆」格的小字：選了快選以外的日期 → 已選 M/D；否則提示可展開／收合
  const calSub = !isQuickDate
    ? `已選 ${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`
    : showCalendar ? '收合 ▴' : '更多 ▾'

  const handleSubmit = async () => {
    if (!valid) {
      setAttempted(true)
      scrollToField(missing[0])
      return toast.error(`還差：${missing.map(m => m.label).join('、')}`)
    }
    setBusy(true)
    try {
      const choice = tableChoice
      const b = addBooking({
        name, phone: phone.trim(), guests, children: normalizeSplit(guests, kids).children, date, timeSlot, notes: { ...notes, child: notes.child || hasKids },
        source,
        status: 'confirmed',
        createdBy: user?.email || 'staff',
      })
      const summary = `${name} ${guests} 位 · ${date} ${timeSlot}`
      let goToMap = false
      if (isToday && choice?.kind === 'table' && lockKind === 'preassign') {
        // 離用餐還早 → 只預配（桌況維持空桌）。走 Context 的預配包裝（含 refresh／同步），
        // 與規劃頁預配同一條路徑；改桌時 moveTable 會維持預配語意、不會變成鎖桌。
        const n = choice.table.number
        const pb = preassignBookingTable(b.id, n)
        if (pb) {
          const msg = `${summary} · 已預配 ${n}（桌子先不鎖，現在仍可帶位）`
          if (onMoveTable) {
            toast.action(msg, { label: '改桌', onClick: () => onMoveTable({ ...b, assignedTableId: n }) }, { duration: 8000 })
          } else {
            toast.success(msg)
          }
        } else {
          toast.action(`已建立訂位（預配 ${n} 失敗）`, { label: '手動指派', onClick: () => onAssignTable?.(b) })
        }
      } else if (isToday && choice?.kind === 'table') {
        // 接近用餐時間（≤ 30 分）→ 指派並鎖桌。走 Context（含 refresh／同步／Telegram 通知），
        // 存檔後清單立刻就是指派後的樣子；toast 帶「改桌」出口。
        const n = choice.table.number
        const r = assignBookingToTable(b.id, n)
        if (r.ok) {
          if (onMoveTable) {
            toast.action(`${summary} · 已指派 ${n}`,
              { label: '改桌', onClick: () => onMoveTable({ ...b, assignedTableId: n }) }, { duration: 8000 })
          } else {
            toast.success(`${summary} · 已指派 ${n}`)
          }
        } else {
          toast.action(`已建立訂位（指派 ${n} 失敗：${r.error}）`, { label: '手動指派', onClick: () => onAssignTable?.(b) })
        }
      } else if (isToday && choice?.kind === 'map') {
        goToMap = true
        toast.info(`${summary} 已建立 · 請在桌況圖點桌指派`)
      } else if (isToday) {
        toast.action(`${summary} 已建立（未指派桌）`, { label: '指派桌', onClick: () => onAssignTable?.(b) })
      } else {
        toast.action(`${summary} 已建立`, { label: '預配桌位', onClick: () => onAssignTable?.(b) })
      }
      // 重設（保留 source）
      setPhone(''); setCustomName(''); setSurname(null); setTitle(DEFAULT_TITLE); setGuests(2); setKids(0)
      if (!continuous) { setTimeSlot(''); slotTouched.current = false }
      setNotes({ pet: false, child: false, mobility: false, text: '' })
      setTablePick('unset'); setTableNotice('')
      setAttempted(false); setShowCalendar(false)
      // 已存成訂位 → 草稿作廢。要在這裡明確清（onCreated／指派桌會立刻切頁卸載，上面的 effect 來不及跑）；
      // 保留的日期＋時段是新的起點，不算店員填到一半。
      baseline.current = { date, timeSlot: continuous ? timeSlot : '' }
      setRestored(false); setDraftNotice('')
      // 旁邊若有同一支電話的，也是這位客人 → 一起作廢，免得接回來又建一筆
      const rest = parked.filter(f => !samePhone(f.phone, phone))
      setParked(rest)
      saveDraftList(owner, rest)
      onCreated?.(b)
      if (continuous) {
        phoneRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
        phoneRef.current?.querySelector('input')?.focus()
      }
      // 「到桌況圖選（可併桌）」→ 既有 handleAssignTable：今天的訂位進現場指派模式（大組自動走併桌）
      if (goToMap) onAssignTable?.(b)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div ref={rootRef} style={{ '--kb': `${keyboardInset}px` }}
      className="w-full max-w-3xl lg:max-w-6xl mx-auto fillpage:flex fillpage:flex-col fillpage:flex-1 fillpage:min-h-0 pb-[var(--kb,0px)]">
      {/* 版面：手機／直向單欄（客人 → 人數 → 日期時段 → 備註，與過去同順序）；
          lg 以上兩欄——左＝客人＋人數＋備註、右＝日期＋時段＋桌位，
          讓整天的時段在 iPad 橫向 1180×820 一進來就看得到、不必往下捲（接電話時最常改的就是日期時段）。
          頁面捲動第 2 批・A：iPad（md 以上）不整頁捲動——表單區（data-testid=add-form-scroll）自己捲，
          底部確認列固定在下方（高度鏈見 BookingsView／index.css [data-fill-page]，不加固定高）。 */}
      <div data-testid="add-form-scroll" className="fillpage:flex-1 fillpage:min-h-0 fillpage:overflow-y-auto fillpage:overscroll-y-contain fillpage:-mx-1 fillpage:px-1 fillpage:py-1">
      {(restored || parked.length > 0 || draftNotice) && (
        <div role="status" data-testid="draft-banner" className="mb-3 rounded-xl border border-amber-300 bg-amber-50 px-3 py-1.5 text-sm font-bold text-amber-900">
          {restored && (
            <div className="flex items-center gap-2 min-h-[44px]">
              <span className="flex-1 min-w-0">已接回上次填到一半的訂位</span>
              <button type="button" onClick={startOver} className="shrink-0 min-h-[44px] px-3 rounded-lg border border-amber-300 bg-white">清空重填</button>
            </div>
          )}
          {draftNotice && <p className="py-1">{draftNotice}</p>}
          {parked.map((f, i) => (
            <div key={i} className="flex items-center gap-2 min-h-[44px]">
              <span className="flex-1 min-w-0">還有一張填到一半：{draftLabel(f)}</span>
              <button type="button" onClick={() => switchTo(f, parked.filter((_, k) => k !== i))} className="shrink-0 min-h-[44px] px-3 rounded-lg border border-amber-300 bg-white">接著填</button>
            </div>
          ))}
        </div>
      )}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2 lg:grid-rows-[auto_auto_1fr] lg:items-start">
      {/* === ① 客人 === */}
      <Card className="lg:col-start-1 lg:row-start-1">
        <h2 className="font-bold text-chicken-brown mb-3">客人資訊</h2>
        <div className="space-y-3">
          <div ref={phoneRef} className="relative">
            <Input
              label={phoneOptional ? '電話（選填 · 現場客可不填）' : '電話（鍵入時自動帶顧客檔）'}
              type="tel"
              inputMode="numeric"
              value={phone}
              onChange={e => setPhone(e.target.value)}
              placeholder={phoneOptional ? '現場客可不填' : '0912345678'}
              error={attempted && !phoneOptional && !phone.trim() ? '必填' : ''}
            />
            {(matchedCustomer || noshowCount > 0) && (
              <div className="mt-2 flex flex-wrap gap-2 text-xs">
                {matchedCustomer && (
                  <span className="px-2.5 py-1 bg-chicken-green/15 text-chicken-green rounded-full font-bold">
                    第 {(matchedCustomer.visits || 0) + 1} 次{matchedCustomer.lastVisit ? ` · 上次 ${new Date(matchedCustomer.lastVisit).toLocaleDateString('zh-TW')}` : ''}
                  </span>
                )}
                {matchedCustomer?.vipTier && matchedCustomer.vipTier !== 'none' && (
                  <span className="px-2.5 py-1 bg-chicken-yellow/20 text-chicken-yellow rounded-full font-bold">
                    {matchedCustomer.vipTier.toUpperCase()}
                  </span>
                )}
                {matchedCustomer?.allergies && (
                  <span className="px-2.5 py-1 bg-chicken-red/10 text-chicken-red rounded-full font-bold">
                    過敏：{matchedCustomer.allergies}
                  </span>
                )}
                {noshowCount > 0 && (
                  <span className="px-2.5 py-1 bg-chicken-red text-white rounded-full font-bold">
                    no-show ×{noshowCount}
                  </span>
                )}
                {matchedCustomer?.blacklisted && (
                  <span className="px-2.5 py-1 bg-chicken-red text-white rounded-full font-bold">
                    黑名單：{matchedCustomer.blacklistReason || ''}
                  </span>
                )}
              </div>
            )}
            <CloudLookupNote lookup={customerLookup} />
          </div>
          <div ref={nameRef} className={attempted && !name.trim() ? 'rounded-xl ring-2 ring-chicken-red/40 p-2 -m-2' : ''}>
            <HonorificNameField
              label="姓名（點姓氏＋稱謂，或直接輸入）"
              title={title}
              surname={surname}
              onChange={({ title: t, surname: s }) => { setTitle(t); setSurname(s); if (s && s !== surname) setCustomName('') }}
              custom={customName}
              onCustomChange={(v) => { setCustomName(v); if (v) setSurname(null) }}
              customAlwaysVisible
              customPlaceholder="王小姐"
              customLabel="姓名"
              dense
            />
            {name && <p className="mt-1 text-xs font-bold text-chicken-brown/60">將登記為：{name}</p>}
            {attempted && !name.trim() && <p className="text-xs text-chicken-red mt-1">必填</p>}
          </div>
          {/* 來源：chips 取代下拉（少一次點擊、省高度） */}
          <div>
            <label className="label">來源</label>
            <div className="flex gap-1.5 flex-wrap">
              {SOURCE_OPTIONS.map(o => (
                <button key={o.value} type="button" onClick={() => setSource(o.value)} aria-label={`來源：${o.label}`}
                  className={`px-3 py-2 rounded-xl border-2 text-sm font-bold transition-all ${
                    source === o.value
                      ? 'border-chicken-red bg-chicken-red/10 text-chicken-red'
                      : 'border-chicken-brown/15 bg-white text-chicken-brown/70'}`}>
                  {o.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </Card>

      {/* === ② 人數 === */}
      <Card className="lg:col-start-1 lg:row-start-2">
        {/* 人數：1–8 快選 + 9+ 自由輸入（上限 200） */}
        <div ref={guestsRef}>
          <PartySizeField
            total={guests}
            kids={kids}
            onChange={(t, c) => { setKids(c); setGuests(t); setTableNotice('') }}
            hint={`已選：${guests} 位${splitSuffix({ guests, children: kids })}${guests >= 9 ? '（大桌建議改走規劃分頁的團體預排）' : ''}`}
          />
        </div>
      </Card>

      {/* === ③ 日期 · 時段 · 桌位 === */}
      <Card className="lg:col-start-2 lg:row-start-1 lg:row-span-3">
        <h2 className="font-bold text-chicken-brown mb-3">用餐資訊</h2>
        <div className="space-y-4">

          {/* 日期：今天/明天/後天 chips + 其他日期（展開緊湊月曆） */}
          <div>
            <label className="label">日期</label>
            {/* 手機 4 欄×2 排；sm 以上單列 8 格（7 天＋選月曆） */}
            <div data-testid="quick-date-row" className="grid grid-cols-4 gap-1.5 sm:grid-cols-8 sm:gap-1">
              {quickDates.map(q => (
                <button key={q.date} type="button" aria-label={q.aria} aria-pressed={date === q.date}
                  onClick={() => pickDate(q.date)}
                  className={`min-h-[44px] min-w-0 px-0.5 py-1.5 rounded-xl border-2 text-sm font-bold leading-tight whitespace-nowrap transition-all ${
                    date === q.date
                      ? 'border-chicken-red bg-chicken-red text-white'
                      : 'border-chicken-brown/15 bg-white text-chicken-brown'}`}>
                  {q.label}
                  <span className={`block text-[10px] font-bold ${date === q.date ? 'text-white/80' : 'text-chicken-brown/50'}`}>{q.sub}</span>
                </button>
              ))}
              <button type="button" onClick={() => setShowCalendar(s => !s)} aria-expanded={showCalendar}
                className={`min-h-[44px] min-w-0 px-0.5 py-1.5 rounded-xl border-2 text-sm font-bold leading-tight whitespace-nowrap transition-all ${
                  !isQuickDate
                    ? 'border-chicken-red bg-chicken-red/10 text-chicken-red'
                    : 'border-chicken-brown/15 bg-white text-chicken-brown/70'}`}>
                選月曆
                <span className="block text-[10px] font-bold opacity-70">{calSub}</span>
              </button>
            </div>
            {showCalendar && (
              <div className="mt-2 animate-soft-enter">
                <MonthCalendar value={date} onChange={pickDate} />
              </div>
            )}
          </div>

          {/* 時段 */}
          <div ref={slotRef} className={attempted && !timeSlot ? 'rounded-xl ring-2 ring-chicken-red/40 p-2 -m-2' : ''}>
            <label className="label">時段（{dayLabel(date)}）</label>
            {isDayClosedForClosures(settings, date) && (
              <p data-testid="add-day-closed" role="status" className="mb-2 rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-sm font-bold text-rose-800">本日公休：整天都不能訂位。要營業請先到「設定 → 休店」取消公休。</p>
            )}
            {/* compact 小晶片：sm 以上 6 欄（一天 17 個時段 3 排），兩欄版面下整天的時段都在第一屏 */}
            <TimeSlotPicker
              variant="compact"
              compactCols={6}
              date={date}
              value={timeSlot}
              onChange={pickSlot}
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

          {/* 桌位：只在今天顯示（未來日存檔後 toast 引導到規劃頁預配） */}
          {isToday && (
            <TablePickField
              hasSlot={!!timeSlot}
              lockKind={lockKind}
              leadMin={HOLD_LEAD_MIN}
              candidates={tableCandidates}
              guests={guests}
              choice={tableChoice}
              onPick={pickTable}
              notice={tableNotice}
              emptyReason={tableEmptyReason}
            />
          )}
        </div>
      </Card>

      {/* === ④ 備註 === */}
      <Card className="lg:col-start-1 lg:row-start-3">
        <h2 className="font-bold text-chicken-brown mb-3">特殊需求（選填）</h2>
        <div className="grid grid-cols-3 gap-2 mb-3">
          {NOTE_OPTIONS.map(n => {
            const locked = n.key === 'child' && hasKids
            const active = notes[n.key] || locked
            return (
              <button
                type="button"
                key={n.key}
                aria-pressed={!!active}
                disabled={locked}
                title={locked ? '有小孩已自動標記' : undefined}
                onClick={() => setNotes(p => ({ ...p, [n.key]: !p[n.key] }))}
                className={`px-3 py-2.5 rounded-xl border-2 transition-all text-sm font-bold disabled:cursor-not-allowed ${
                  active
                    ? 'border-chicken-red bg-chicken-red/10 text-chicken-red'
                    : 'border-chicken-brown/15 bg-white text-chicken-brown'
                }`}
              >
                {n.label}
              </button>
            )
          })}
        </div>
        {hasKids && <p className="-mt-1 mb-3 text-xs font-bold text-chicken-red/80">有小孩，已自動標記「兒童」</p>}
        <Textarea
          value={notes.text}
          onChange={e => setNotes(p => ({ ...p, text: e.target.value }))}
          placeholder="例：靠窗、慶生、剪雞肉服務、長輩需軟食..."
        />
      </Card>
      </div>
      </div>

      {/* === 底部操作列：確認鈕永遠在、永遠可按（一列高，手機也不會蓋住日期/時段）。
             過去缺欄時整顆換成「還差」小標籤：選「今天」會自動帶時段、選別天時段清空 → 登記過幾天的訂位
             每次都會看到確認鈕消失（2026-12 Barry 回報「找不到按鈕」）。缺欄時按下去＝提示並捲到該欄，不建立。
             填齊後確認鈕帶出日期／時段／桌號，存檔前就看得到會指派哪張桌 === */}
      {/* md 以上（且不矮）表單區自己捲、這列本來就固定在下方 → fillpage:static（sticky 的 bottom 位移會把它往上推、蓋到表單）。
          手機：BottomNav 是 in-flow、在捲動區外，貼捲動區底 bottom-0 就好（舊的 bottom-20 會懸空 80px 蓋到備註框）。
          不支援 :has() 的瀏覽器（高度鏈接不起來、退回整頁捲）→ index.css 以 @supports not selector(:has(*))
          把 [data-add-confirm-bar] 改回 sticky，確認列仍黏在底部（#196 收尾）。 */}
      <div ref={confirmBarRef} data-add-confirm-bar className="sticky bottom-[var(--kb,0px)] z-20 pt-2 fillpage:static fillpage:flex-shrink-0">
        <div className="rounded-xl border border-chicken-brown/10 bg-white/95 p-2.5 shadow-lg backdrop-blur">
          <div className="flex flex-wrap items-center gap-2">
            {!valid && (
              <div className="flex flex-wrap items-center gap-1.5 text-sm">
                <span className="font-bold text-chicken-brown/55">還差</span>
                {missing.map(m => (
                  <button key={m.key} type="button" onClick={() => scrollToField(m)}
                    className="rounded-full bg-chicken-red/10 px-2.5 py-1 font-bold text-chicken-red hover:bg-chicken-red/20 min-h-[44px] min-w-[44px]">
                    {m.label}
                  </button>
                ))}
              </div>
            )}
            <Button onClick={handleSubmit} disabled={busy} className="flex-1 min-w-[112px] min-h-[44px]">
              {busy ? '建立中...' : valid ? `確認新增 · ${dayLabel(date)} ${timeSlot} · ${guests} 位${tableSuffix}` : '確認新增'}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
