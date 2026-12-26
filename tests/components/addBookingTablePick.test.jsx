import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

// AddBookingView × 選桌（2026-09 店主回報：余先生現場訂位，輸入完資料後沒辦法選桌）。
// 2026-11 店主拍板：不預選建議桌——建議只標在晶片上，桌號只由店員點選才採用。
// S5：今日訂位的指派一律走 BookingContext.assignBookingToTable（含 refresh／同步／Telegram），
//     不可直接呼叫 seatingService（存檔後卡片會有幾秒停在「建議桌 106／指派桌位」的舊畫面）。

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const mkT = (number, capacity = 4, floor = '1F') => ({ number, capacity, floor, isActive: true, status: 'vacant' })
const T105 = mkT('105'), T106 = mkT('106'), T201 = mkT('201', 6, '2F')

const ctx = {}
function resetCtx() {
  Object.assign(ctx, {
    bookings: [], tables: [T105, T106, T201], groupReservations: [],
    settings: { openTime: '11:00', closeTime: '21:00', slotInterval: 30 },
    addBooking: vi.fn(d => ({ id: 'BNEW', ...d })),
    // 候選＋存檔語意（鎖桌時機）由 findReserveCandidates 一次給；預設「鎖桌型」（10:40 選 11:00）
    findReserveCandidates: vi.fn(() => ({ kind: 'hold', tables: [T105, T106, T201] })),
    assignBookingToTable: vi.fn(() => ({ ok: true })),
    preassignBookingTable: vi.fn((id, n) => ({ id, assignedTableId: n })),
  })
}
const toast = { success: vi.fn(), error: vi.fn(), action: vi.fn(), info: vi.fn() }

vi.mock('../../src/contexts/BookingContext', () => ({ useBooking: () => ctx }))
vi.mock('../../src/contexts/AuthContext', () => ({ useAuth: () => ({ user: { email: 'staff@test' } }) }))
vi.mock('../../src/services/customerService', () => ({ getByPhone: () => null, search: () => [] }))
vi.mock('../../src/services/bookingService', () => ({ getNoshowCount: () => 0 }))
vi.mock('../../src/components/ui/Toast', () => ({ useToast: () => toast }))

const AddBookingView = (await import('../../src/components/admin/AddBookingView')).default

describe('AddBookingView：今日訂位選桌', () => {
  let container, root
  const onAssignTable = vi.fn()
  const onMoveTable = vi.fn()

  const render = (props = {}) => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => { root.render(<AddBookingView onAssignTable={onAssignTable} onMoveTable={onMoveTable} {...props} />) })
  }
  const typeInto = (input, value) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    act(() => {
      setter.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const buttons = () => [...container.querySelectorAll('button')]
  const btn = (pred) => buttons().find(pred)
  const click = (el) => act(() => { el.click() })
  const fillBasics = ({ phone = '0933111222', name = '余先生', slot = '11:00' } = {}) => {
    if (phone != null) typeInto(container.querySelector('input[type="tel"]'), phone)
    typeInto(container.querySelector('input[placeholder="王小姐"]'), name)
    click(btn(b => b.textContent.trim().startsWith(slot)))
  }
  const confirmBtn = () => btn(b => b.textContent.includes('確認新增'))

  // 固定時鐘：早於所有測試預設的 11:00 時段（2026-09 起 TimeSlotPicker 會把「今天」已過的
  // 時段濾掉，見 tests/components/timeSlotPickerPastHidden.test.jsx）。不固定的話，這份測試
  // 一過中午跑就會找不到 11:00 的時段按鈕，fillBasics() 就會炸。
  // 10:40：離 11:00 只剩 20 分 → 鎖桌型（capacity.lockKindFor）；預配型另見下方 describe。
  const NOW = new Date(2026, 8, 19, 10, 40, 0)

  beforeEach(() => { resetCtx(); vi.clearAllMocks(); vi.useFakeTimers(); vi.setSystemTime(NOW) })
  afterEach(() => {
    act(() => root?.unmount())
    container?.remove()
    vi.useRealTimers()
  })

  it('S5：店員點選桌後，存檔的指派走 Context 的 assignBookingToTable，不直接戳 service', () => {
    render()
    fillBasics()
    click(chip('105'))
    click(confirmBtn())
    expect(ctx.addBooking).toHaveBeenCalledTimes(1)
    expect(ctx.assignBookingToTable).toHaveBeenCalledWith('BNEW', '105')
  })

  // ---- U1：表單內可選桌 ----
  const chip = (num) => btn(b => b.textContent.trim().startsWith(`${num} · `))
  const pickArea = () => container.querySelector('[data-testid="table-pick"]')

  it('U1：選完時段出現「桌位」區，第一張標「建議」但不預選（確認列＝先不指派），點了才帶出桌號；舊 checkbox 已移除', () => {
    render()
    // 今天：預選下一個可訂時段（10:40 → 11:00），一進來就看得到桌位區、不必先點時段
    expect(container.textContent).not.toContain('選好時段後')
    expect(pickArea()).toBeTruthy()
    fillBasics()
    expect(pickArea()).toBeTruthy()
    expect(chip('105').textContent).toContain('建議')
    expect(chip('105').getAttribute('aria-pressed')).toBe('false')
    expect(chip('106').getAttribute('aria-pressed')).toBe('false')
    expect(btn(b => b.textContent.trim() === '先不指派').getAttribute('aria-pressed')).toBe('true')
    expect(pickArea().textContent).toContain('目前未選桌')
    expect(pickArea().textContent).not.toContain('存檔後立刻鎖桌')
    expect(pickArea().textContent).toContain('1F')
    expect(pickArea().textContent).toContain('2F')
    expect(confirmBtn().textContent).toMatch(/確認新增 · .* 11:00 · 2 位 · 先不指派/)
    click(chip('105'))
    expect(chip('105').getAttribute('aria-pressed')).toBe('true')
    expect(confirmBtn().textContent).toMatch(/確認新增 · .* 11:00 · 2 位 · 桌 105/)
    // 候選與鎖桌時機一起由 findReserveCandidates 算（帶所選時段、注入 now；鎖桌型走 'hold' 佔用區間，驗收問題 1）
    expect(ctx.findReserveCandidates).toHaveBeenCalledWith(2, expect.objectContaining({ timeSlot: '11:00', now: expect.any(Date) }))
    expect(pickArea().textContent).toContain('存檔後立刻鎖桌 105')
    expect(container.querySelector('input[type="checkbox"]')).toBeNull()
    expect(container.textContent).not.toContain('自動指派最佳桌')
  })

  it('U1：改選 106 → 確認列變「桌 106」，存檔指派到所選桌；toast 帶「改桌」', () => {
    render()
    fillBasics()
    click(chip('106'))
    expect(chip('106').getAttribute('aria-pressed')).toBe('true')
    expect(confirmBtn().textContent).toContain('桌 106')
    click(confirmBtn())
    expect(ctx.assignBookingToTable).toHaveBeenCalledWith('BNEW', '106')
    const [msg, action] = toast.action.mock.calls.at(-1)
    expect(msg).toContain('已指派 106')
    expect(action.label).toBe('改桌')
    action.onClick()
    expect(onMoveTable).toHaveBeenCalledWith(expect.objectContaining({ id: 'BNEW', assignedTableId: '106' }))
  })

  it('U1：選「先不指派」→ 存檔不指派任何桌', () => {
    render()
    fillBasics()
    click(btn(b => b.textContent.trim() === '先不指派'))
    expect(confirmBtn().textContent).toContain('先不指派')
    click(confirmBtn())
    expect(ctx.addBooking).toHaveBeenCalledTimes(1)
    expect(ctx.assignBookingToTable).not.toHaveBeenCalled()
    expect(onAssignTable).not.toHaveBeenCalled()
  })

  it('U1：選「到桌況圖選（可併桌）」→ 存檔後走 onAssignTable（進現場指派模式），不直接指派', () => {
    render()
    fillBasics()
    click(btn(b => b.textContent.includes('到桌況圖選')))
    click(confirmBtn())
    expect(ctx.assignBookingToTable).not.toHaveBeenCalled()
    expect(onAssignTable).toHaveBeenCalledWith(expect.objectContaining({ id: 'BNEW' }))
  })

  it('U1：沒點桌就存檔 → 建單但不指派，toast 據實講「未指派桌」並帶「指派桌」出口', () => {
    render()
    fillBasics()
    click(confirmBtn())
    expect(ctx.addBooking).toHaveBeenCalledTimes(1)
    expect(ctx.assignBookingToTable).not.toHaveBeenCalled()
    expect(ctx.preassignBookingTable).not.toHaveBeenCalled()
    const [msg, action] = toast.action.mock.calls.at(-1)
    expect(msg).toContain('未指派桌')
    expect(msg).not.toMatch(/已指派|已預配/)
    expect(action.label).toBe('指派桌')
  })

  it('U1：人數改了、已選的 106 不再合格 → 改成先不指派並提示，不自動換成另一張建議桌', () => {
    ctx.findReserveCandidates = vi.fn((g) => ({ kind: 'hold', tables: g <= 4 ? [T105, T106, T201] : [T201] }))
    render()
    fillBasics()
    click(chip('106'))
    click(container.querySelector('button[aria-label="6 位"]'))
    expect(container.textContent).toContain('106 不適用目前的人數／時段，已改為先不指派')
    expect(container.textContent).not.toContain('已改回建議桌')
    expect(chip('201').getAttribute('aria-pressed')).toBe('false')
    expect(chip('201').textContent).toContain('建議')
    expect(confirmBtn().textContent).toContain('6 位 · 先不指派')
    // 改回去 106 又合格：舊提示要消失，不留過期的「已改為…」，也不自動選回 106
    click(container.querySelector('button[aria-label="2 位"]'))
    expect(container.textContent).not.toContain('不適用目前的人數／時段')
    expect(chip('106').getAttribute('aria-pressed')).toBe('false')
    click(confirmBtn())
    expect(ctx.assignBookingToTable).not.toHaveBeenCalled()
  })

  it('U1：時段改了、已選的 106 不再合格 → 提示；改回原時段提示消失，也不自動選回', () => {
    ctx.findReserveCandidates = vi.fn((g, { timeSlot }) => ({ kind: 'hold', tables: timeSlot === '11:00' ? [T105, T106, T201] : [T105, T201] }))
    render()
    fillBasics()
    click(chip('106'))
    click(btn(b => b.textContent.trim().startsWith('11:30')))
    expect(container.textContent).toContain('106 不適用目前的人數／時段，已改為先不指派')
    click(btn(b => b.textContent.trim().startsWith('11:00')))
    expect(container.textContent).not.toContain('不適用目前的人數／時段')
    expect(chip('106').getAttribute('aria-pressed')).toBe('false')
  })

  it('U1：連續新增存檔後回到未選桌，下一筆不沿用上一筆的桌', () => {
    render({ continuous: true })
    fillBasics()
    click(chip('105'))
    click(confirmBtn())
    expect(ctx.assignBookingToTable).toHaveBeenCalledTimes(1)
    expect(chip('105').getAttribute('aria-pressed')).toBe('false')
  })

  it('U1：有單桌坐得下、只是此刻沒空桌可鎖 → 預設「先不指派」並說明，存檔不跳頁', () => {
    ctx.findReserveCandidates = vi.fn(() => ({ kind: 'hold', tables: [] }))
    render()
    fillBasics()
    expect(pickArea().textContent).toContain('此刻沒有空桌可鎖，先存檔、接近用餐時間再到現場頁指派')
    expect(btn(b => b.textContent.trim() === '先不指派').getAttribute('aria-pressed')).toBe('true')
    expect(confirmBtn().textContent).toContain('先不指派')
    click(confirmBtn())
    expect(ctx.assignBookingToTable).not.toHaveBeenCalled()
    expect(onAssignTable).not.toHaveBeenCalled()
  })

  it('U1：店裡沒有任何單桌坐得下（需併桌）→ 預設「到桌況圖選（可併桌）」並據實說明', () => {
    ctx.tables = [T105, T106]                                     // 最大 4 人桌
    ctx.findReserveCandidates = vi.fn(() => ({ kind: 'hold', tables: [] }))
    render()
    fillBasics()
    click(container.querySelector('button[aria-label="6 位"]'))
    expect(pickArea().textContent).toContain('店裡沒有單桌坐得下 6 位，需要併桌')
    expect(btn(b => b.textContent.includes('到桌況圖選')).getAttribute('aria-pressed')).toBe('true')
    expect(confirmBtn().textContent).toContain('到桌況圖選桌')
    click(confirmBtn())
    expect(onAssignTable).toHaveBeenCalledTimes(1)
  })

  it('U1：非今天不顯示桌位區，存檔後 toast 引導預配（維持現況）', () => {
    render()
    click(btn(b => b.textContent.trim().startsWith('明天')))
    fillBasics()
    expect(pickArea()).toBeNull()
    click(confirmBtn())
    expect(ctx.assignBookingToTable).not.toHaveBeenCalled()
    expect(toast.action.mock.calls.at(-1)[1].label).toBe('預配桌位')
  })

  // ---- 鎖桌時機：離用餐還早 → 只預配（2026-09 店主拍板「接近時段才鎖」）----
  const preassignKind = () => {
    ctx.findReserveCandidates = vi.fn(() => ({ kind: 'preassign', tables: [T105, T106, T201] }))
  }

  it('預配型：確認列帶「預配 105」、提示講清楚桌子先不鎖；存檔走 Context 的 preassignBookingTable，不鎖桌', () => {
    preassignKind()
    render()
    fillBasics()
    expect(confirmBtn().textContent).toContain('先不指派')   // 沒點桌＝不預配
    click(chip('105'))
    expect(confirmBtn().textContent).toMatch(/確認新增 · .* 11:00 · 2 位 · 預配 105/)
    expect(pickArea().textContent).toContain('先預配 105：桌子先不鎖、現在仍可帶位')
    expect(pickArea().textContent).toContain('現場帶位用到這張桌會提醒')
    click(confirmBtn())
    expect(ctx.preassignBookingTable).toHaveBeenCalledWith('BNEW', '105')
    expect(ctx.assignBookingToTable).not.toHaveBeenCalled()
    const [msg, action] = toast.action.mock.calls.at(-1)
    expect(msg).toContain('已預配 105')
    expect(action.label).toBe('改桌')
  })

  it('預配型：候選此刻有客（屆時會空出）→ 晶片標出現況', () => {
    ctx.findReserveCandidates = vi.fn(() => ({ kind: 'preassign', tables: [{ ...T105, status: 'dining' }, T106] }))
    render()
    fillBasics()
    expect(chip('105').textContent).toContain('現用餐中')
    expect(chip('106').textContent).not.toContain('現')
  })

  it('預配型沒有候選 → 說明「沒有不撞桌的桌可預配」', () => {
    ctx.findReserveCandidates = vi.fn(() => ({ kind: 'preassign', tables: [] }))
    render()
    fillBasics()
    expect(pickArea().textContent).toContain('這個時段沒有不撞桌的桌可預配')
    click(confirmBtn())
    expect(ctx.preassignBookingTable).not.toHaveBeenCalled()
  })

  // ---- U4：來源＝現場時電話選填 ----
  it('U4：來源＝現場 → 電話選填（placeholder 提示），空電話可直接存檔', () => {
    render()
    click(btn(b => b.textContent.trim() === '現場'))
    expect(container.querySelector('input[type="tel"]').getAttribute('placeholder')).toBe('現場客可不填')
    fillBasics({ phone: null })
    expect(confirmBtn()).toBeTruthy()
    click(confirmBtn())
    expect(ctx.addBooking).toHaveBeenCalledWith(expect.objectContaining({ phone: '', source: 'walkin' }))
  })

  it('U4：其他來源電話仍必填（缺電話按確認鈕不會建立、列在「還差」）', () => {
    render()
    fillBasics({ phone: null })
    click(confirmBtn())
    expect(ctx.addBooking).not.toHaveBeenCalled()
    expect(btn(b => b.textContent.trim() === '電話')).toBeTruthy()
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('電話'))
  })
})
