import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react'

const harness = vi.hoisted(() => ({ ctx: {}, toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), action: vi.fn() } }))
vi.mock('../../src/contexts/BookingContext', () => ({ useBooking: () => harness.ctx }))
vi.mock('../../src/contexts/AuthContext', () => ({ useAuth: () => ({ can: () => true, user: { role: 'manager' } }) }))
vi.mock('../../src/components/ui/Toast', () => ({ useToast: () => harness.toast, useConfirm: () => vi.fn() }))
vi.mock('../../src/components/admin/floormap/FloorMap', () => ({ default: ({ tables, onSelectTable, selectedTableNumbers = [], scopedFocusTables = [] }) => <div>{tables.map(t => <button key={t.number} data-table={t.number} data-selected={[...selectedTableNumbers, ...scopedFocusTables].includes(t.number)} onClick={() => onSelectTable(t.number)}>{t.number}</button>)}</div> }))
vi.mock('../../src/components/admin/ops/OpsRail', () => ({ default: ({ onSeatWaitlist, activeTab, onTabChange, showNextWaitlist, onNextWaitlist }) => <div data-rail={activeTab}><span>散客表單</span><button onClick={() => onTabChange('waitlist')}>查看候位</button><button onClick={() => onSeatWaitlist(harness.ctx.waitlist[0])}>開始候位</button>{showNextWaitlist && <button onClick={onNextWaitlist}>帶下一組候位</button>}</div> }))
vi.mock('../../src/components/admin/floormap/TableDrawer', () => ({ default: () => null }))
vi.mock('../../src/components/admin/floormap/ArrivalStrip', () => ({ default: () => null }))
vi.mock('../../src/components/admin/ops/OpsHintBar', () => ({ default: () => null }))
vi.mock('../../src/components/admin/ops/OpsLogModal', () => ({ default: () => null }))
vi.mock('../../src/components/admin/LayoutEditor', () => ({ default: () => null }))
vi.mock('../../src/components/booking/BookingDetailSheet', () => ({ default: () => null }))
const OperationsView = (await import('../../src/components/admin/OperationsView')).default
const SlotMapPanel = (await import('../../src/components/admin/planning/SlotMapPanel')).default

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let container, root, booking
const table = (number, capacity, extra = {}) => ({ number, capacity, floor: '1F', isActive: true, status: 'vacant', ...extra })
const mount = el => { container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container); act(() => root.render(el)) }
const button = text => [...container.querySelectorAll('button')].find(b => b.textContent.includes(text))
const click = text => act(() => button(text).click())
const pick = n => act(() => container.querySelector(`[data-table="${n}"]`).click())
// A2（2026-11-27）：現場選桌預設單選（點別張＝改選）；要併桌先按「＋再加一桌（併桌）」。規劃頁（SlotMapPanel）不在此範圍、照舊加選
const addMore = flow => { if (flow !== 'planning') click('＋再加一桌') }
const confirm = () => button('確認併桌') || button('確認預配') || button('確認指派') || button('確認入座')
const begin = (flow, guests = 8) => {
  booking.guests = guests
  harness.ctx.waitlist[0].partySize = guests
  if (flow === 'planning') mount(<SlotMapPanel date={booking.date} assignRequest={{ bookingId: booking.id }} />)
  else if (flow === 'booking') mount(<OperationsView pendingAssign={booking} />)
  else { mount(<OperationsView />); click('開始候位') }
}
const saveSpy = flow => flow === 'planning' ? harness.ctx.preassignBookingTables : flow === 'booking' ? harness.ctx.assignBookingTablesMulti : harness.ctx.seatWaitlistMulti

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 9, 4, 12))
  booking = { id: 'B1', name: '測試八人', guests: 8, date: '2026-10-04', timeSlot: '12:00', status: 'confirmed' }
  const ctx = { tables: [table('A', 8), table('B', 4), table('C', 4), table('D', 6), table('X', 4, { floor: '2F' })], bookings: [booking], waitlist: [{ id: 'W1', queueNumber: 1, name: '測試候位', partySize: 8 }], groupReservations: [], fixtures: {}, zones: [], settings: { seatings: [{ id: 'lunch', start: '11:00', end: '14:30' }], diningDurationMin: 90, cleanupBufferMin: 10 } }
  for (const k of ['preassignBookingTable','preassignBookingTables','assignBookingToTable','assignBookingTablesMulti','seatWaitlist','seatWaitlistMulti','releaseOverriddenAssignment','replacePendingBookingTables']) ctx[k] = vi.fn(() => ({ ok: true }))
  ctx.findSuitableTables = vi.fn(size => ctx.tables.filter(t => t.status === 'vacant' && t.capacity >= size))
  ctx.preassignableTables = ctx.findSuitableTables
  ctx.findReserveCandidates = () => ({ tables: [ctx.tables[0]], kind: 'hold' })
  ctx.suggestTable = () => ctx.tables[0]
  ctx.suggestTableCombo = () => ({ enough: true, tableNumbers: ['D','B'], seats: 10 })
  harness.ctx = ctx
})
afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.useRealTimers() })

for (const flow of ['planning','booking','waitlist']) describe(`${flow} 人工選桌`, () => {
  it.each([['B','C'], ['D','B']])('有 8 席大桌時仍可選 %s + %s，推薦不自動勾桌', async (a,b) => {
    begin(flow)
    expect(container.textContent).toContain('已選 0/8 席')
    expect(confirm().disabled).toBe(true)
    pick(a); expect(confirm().disabled).toBe(true)
    addMore(flow); pick(b); expect(confirm().disabled).toBe(false)
    expect(container.querySelector('[data-table="A"]').dataset.selected).toBe('false')
    await act(async () => confirm().click())
    expect(saveSpy(flow)).toHaveBeenCalledWith(flow === 'waitlist' ? 'W1' : 'B1', [a,b], ...(flow==='waitlist'?[{confirmedConflictTables:[]}]:[]))
  })
  it('單張 6 席不足、可移除與改選單張 8 席後確認', async () => {
    begin(flow); pick('D'); expect(confirm().disabled).toBe(true)
    pick('D'); expect(container.textContent).toContain('已選 0/8 席')
    // 2026-11 尖峰精簡：現場（booking／waitlist）單選、坐得下、無警示 → 點 A 即執行，不再按橫幅確認；規劃頁照舊
    pick('A'); if (flow === 'planning') { expect(confirm().disabled).toBe(false); await act(async () => confirm().click()) }
    const spy = flow === 'planning' ? harness.ctx.preassignBookingTable : flow === 'booking' ? harness.ctx.assignBookingToTable : harness.ctx.seatWaitlist
    expect(spy).toHaveBeenCalledWith(flow === 'waitlist' ? 'W1' : 'B1','A', ...(flow==='waitlist'?[{confirmedConflictTables:[]}]:[]))
  })
  it('無大桌時也可 4 + 4，取消不寫資料', () => {
    harness.ctx.tables = harness.ctx.tables.filter(t => t.number !== 'A')
    begin(flow); pick('B'); pick('C'); expect(confirm().disabled).toBe(false)
    click('取消'); expect(saveSpy(flow)).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain('已選 8/8 席')
  })
  it('小組仍可選單桌，跨樓層被擋', () => {
    begin(flow,2); addMore(flow); pick('B'); expect(confirm().disabled).toBe(false)   // 現場先進併桌狀態（單選無警示會一點即成）
    pick('X'); expect(harness.toast.error).toHaveBeenCalledWith(expect.stringContaining('同一樓層'))
    expect(container.querySelector('[data-table="X"]').dataset.selected).toBe('false')
  })
})

it('現場多桌選擇保留預配警示確認，選桌改變後重新鎖確認', () => {
  harness.ctx.bookings.push({ id:'OTHER', name:'預配測試', date:booking.date, timeSlot:'12:30', guests:4, status:'confirmed', assignedTableId:'B' })
  begin('booking'); click('＋再加一桌'); pick('B'); pick('C')
  expect(container.textContent).toContain('預配測試')
  expect(confirm().disabled).toBe(true)
  act(() => container.querySelector('input[type="checkbox"]').click())
  expect(confirm().disabled).toBe(false)
  pick('C'); pick('D'); expect(confirm().disabled).toBe(true)
})

it('確認前桌被佔用時不寫入', async () => {
  begin('booking'); click('＋再加一桌'); pick('B'); pick('C'); harness.ctx.tables.find(t=>t.number==='B').status='dining'
  await act(async () => confirm().click())
  expect(harness.ctx.assignBookingTablesMulti).not.toHaveBeenCalled()
  expect(harness.toast.error).toHaveBeenCalledWith('所選桌已不可用，請重新選桌')
})

it('現場團保桌仍需明確確認，取消不入座', () => {
  harness.ctx.groupReservations=[{id:'G1',date:booking.date,status:'confirmed',agencyName:'測試團',batches:[{id:'GB1',label:'第一梯',timeSlot:'12:00',tableNumbers:['B'],guests:4}]}]
  begin('waitlist'); click('＋再加一桌'); pick('B'); pick('C')
  expect(container.textContent).toContain('測試團')
  expect(confirm().disabled).toBe(true)
  click('取消'); expect(harness.ctx.seatWaitlistMulti).not.toHaveBeenCalled()
})

it('較早時段的訂位可人工多桌預配，不提前鎖桌', () => {
  booking.timeSlot='17:00'
  begin('booking'); click('＋再加一桌'); pick('B'); pick('C'); act(()=>confirm().click())
  expect(harness.ctx.preassignBookingTables).toHaveBeenCalledWith('B1',['B','C'])
  expect(harness.ctx.assignBookingTablesMulti).not.toHaveBeenCalled()
})

it('餐前已選桌同步後被占用，仍可點選移除', () => {
  const request={bookingId:booking.id}
  mount(<SlotMapPanel date={booking.date} assignRequest={request} />); pick('B'); pick('C')
  harness.ctx.bookings=[booking,{id:'OTHER',date:booking.date,timeSlot:'12:00',guests:4,status:'confirmed',assignedTableId:'B'}]
  act(()=>root.render(<SlotMapPanel date={booking.date} assignRequest={request} />))
  pick('B')
  expect(container.textContent).toContain('已選 4/8 席')
  expect(container.querySelector('[data-table="B"]').dataset.selected).toBe('false')
})

it('未到併桌改選：取消保留原配桌，重新選4+4後確認才替換', () => {
  booking.assignedTableId='D'; booking.extraTableIds=['A']
  mount(<OperationsView pendingMove={{booking,seq:1}} />)
  expect(container.textContent).toContain('原配桌 D + A')
  expect(container.textContent).toContain('已選 0/8 席')
  click('＋再加一桌'); pick('B'); pick('C'); click('取消')
  expect(harness.ctx.replacePendingBookingTables).not.toHaveBeenCalled()
  expect(booking.assignedTableId).toBe('D')
  act(()=>root.render(<OperationsView pendingMove={{booking,seq:2}} />))
  click('＋再加一桌'); pick('B'); pick('C'); click('確認改桌')
  expect(harness.ctx.replacePendingBookingTables).toHaveBeenCalledWith('B1',['B','C'])
})

it('未到單桌可重選為多桌；service拒絕時原桌與選擇保持', () => {
  booking.assignedTableId='A'
  harness.ctx.replacePendingBookingTables.mockReturnValue({ok:false,error:'所選桌已被占用'})
  mount(<OperationsView pendingMove={{booking,seq:1}} />)
  click('＋再加一桌'); pick('B'); pick('C'); click('確認改桌')
  expect(harness.toast.error).toHaveBeenCalledWith('改桌失敗：所選桌已被占用')
  expect(booking.assignedTableId).toBe('A')
  expect(container.textContent).toContain('已選 8/8 席')
})

it('改桌跨過餐前30分鐘門檻：先更新鎖桌文字，不直接儲存，再確認才替換', () => {
  booking.timeSlot='17:00';booking.assignedTableId='A'
  mount(<OperationsView pendingMove={{booking,seq:1}} />)
  click('＋再加一桌');pick('B');pick('C');expect(container.textContent).toContain('預配 · 桌子先不鎖')
  vi.setSystemTime(new Date(2026,9,4,16,40));click('確認改桌')
  expect(harness.ctx.replacePendingBookingTables).not.toHaveBeenCalled()
  expect(container.textContent).toContain('指派即鎖桌')
  expect(container.textContent).toContain('已選 8/8 席')
  click('確認改桌');expect(harness.ctx.replacePendingBookingTables).toHaveBeenCalledWith('B1',['B','C'])
})


it('餐中選桌任務隱藏散客表單，取消恢復候位來源；建議定位不選桌或提交', () => {
  mount(<OperationsView />); click('查看候位'); click('開始候位')
  expect(container.querySelector('[data-rail]').parentElement.hidden).toBe(true)
  expect(container.textContent).toContain('測試候位')
  expect(container.textContent).toContain('尚未選桌')
  click('定位建議桌')
  expect(container.textContent).toContain('已選 0/8 席')
  expect(harness.ctx.seatWaitlist).not.toHaveBeenCalled()
  click('取消')
  expect(container.querySelector('[data-rail]').dataset.rail).toBe('waitlist')
  expect(container.textContent).toContain('散客表單')
})

it('候位成功維持回帶位並可一鍵到下一組候位', async () => {
  harness.ctx.waitlist[0].status = 'waiting'
  mount(<OperationsView />); click('開始候位'); pick('A'); await act(async () => confirm().click())
  expect(container.querySelector('[data-rail]').dataset.rail).toBe('walkin')
  click('帶下一組候位')
  expect(container.querySelector('[data-rail]').dataset.rail).toBe('waitlist')
})

it('任務 Escape 與取消一致恢復來源，不寫資料', () => {
  mount(<OperationsView />); click('查看候位'); click('開始候位'); pick('B')
  act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key:'Escape' })))
  expect(container.querySelector('[data-rail]').dataset.rail).toBe('waitlist')
  expect(harness.ctx.seatWaitlist).not.toHaveBeenCalled()
})

it('現場指派：無單桌可容、併桌建議要擠一擠 → 橫幅標「（擠一擠）」，用建議桌整組選好且確認鈕可按', async () => {
  harness.ctx.tables = harness.ctx.tables.filter(t => !['A','D'].includes(t.number))
  harness.ctx.findReserveCandidates = () => ({ tables: [], kind: 'hold' })
  harness.ctx.suggestTableCombo = () => ({ enough: true, squeezed: true, tableNumbers: ['B','C'], seats: 8, maxSeats: 10, floor: '1F' })
  begin('booking', 10)
  expect(container.textContent).toContain('用建議桌 1F・B + C（超坐）')
  act(() => container.querySelector('[data-testid="mode-apply-suggestion"]').click())
  expect(container.querySelector('[data-testid="squeeze-badge"]').textContent).toBe('超坐 2 位')
  expect(confirm().disabled).toBe(false)
  await act(async () => confirm().click())
  expect(harness.ctx.assignBookingTablesMulti).toHaveBeenCalledWith('B1', ['B','C'])
})


// === A2 點桌＝改選（Barry 2026-11-27 拍板）＋A1 左欄作業面板 ===
describe('A2 點桌語意：單選改選、＋再加一桌才多選、大組自動多選', () => {
  it('單選：點 A 再點 B → 只選 B；點已選的 B → 取消（B、C 各有他筆預配警示，所以不會一點即成）', () => {
    harness.ctx.bookings.push({ id:'OB', name:'預配乙', date:booking.date, timeSlot:'12:30', guests:2, status:'confirmed', assignedTableId:'B' },
      { id:'OC', name:'預配丙', date:booking.date, timeSlot:'12:30', guests:2, status:'confirmed', assignedTableId:'C' })
    begin('booking', 3); pick('B')
    expect(container.querySelector('[data-table="B"]').dataset.selected).toBe('true')
    pick('C')
    expect(container.querySelector('[data-table="B"]').dataset.selected).toBe('false')
    expect(container.querySelector('[data-table="C"]').dataset.selected).toBe('true')
    expect(container.textContent).toContain('已選 4/3 席 · 1 桌')
    pick('C')
    expect(container.querySelector('[data-table="C"]').dataset.selected).toBe('false')
    expect(container.textContent).toContain('已選 0/3 席 · 0 桌')
  })
  it('按「＋再加一桌（併桌）」後點 C → B + C；超過所需顯示黃字「一張就夠」但不擋確認', async () => {
    begin('booking', 3); click('＋再加一桌'); pick('B'); pick('C')
    expect(container.querySelector('[data-table="B"]').dataset.selected).toBe('true')
    expect(container.querySelector('[data-table="C"]').dataset.selected).toBe('true')
    expect(container.querySelector('[data-testid="mode-excess"]').textContent).toContain('3 位用了 2 桌 8 席')
    expect(confirm().disabled).toBe(false)
    await act(async () => confirm().click())
    expect(harness.ctx.assignBookingTablesMulti).toHaveBeenCalledWith('B1', ['B', 'C'])
  })
  it('改回單桌：多選中再按一次切換 → 只留最後選的那張', () => {
    begin('booking', 3); click('＋再加一桌'); pick('B'); pick('C')
    click('改回單桌')
    expect(container.querySelector('[data-table="B"]').dataset.selected).toBe('false')
    expect(container.querySelector('[data-table="C"]').dataset.selected).toBe('true')
  })
  it('大組：沒有單桌坐得下 → 自動多選、說明「大組・可選多桌」，不出現切換鈕', () => {
    harness.ctx.tables = harness.ctx.tables.filter(t => t.number !== 'A')
    begin('booking', 8)
    expect(container.querySelector('[data-testid="mode-auto-multi"]').textContent).toContain('大組・可選多桌')
    expect(container.querySelector('[data-testid="mode-multi-toggle"]')).toBeNull()
    pick('B'); pick('C')
    expect(container.textContent).toContain('已選 8/8 席 · 2 桌')
  })
  it('A1：iPad／桌面選桌任務在左欄作業面板（rail），確認鈕在面板底部，頂端不插橫幅', () => {
    begin('booking', 3)
    const panels = container.querySelectorAll('[data-testid="mode-banner"]')
    expect(panels.length).toBe(1)
    expect(panels[0].dataset.layout).toBe('rail')
    const footer = panels[0].querySelector('footer')
    expect(footer.textContent).toContain('確認')
    expect(footer.textContent).toContain('取消')
  })
})


// === 2026-11 尖峰精簡：現場選桌（assign-multi）一點即成的三條路徑 ===
describe('點桌一點即成 vs 橫幅確認', () => {
  it('一點即成：單選、人數已定、一張坐得下、無警示 → 點桌即指派，不必按確認', () => {
    begin('booking', 3); pick('B')
    expect(harness.ctx.assignBookingToTable).toHaveBeenCalledWith('B1', 'B')
    expect(container.querySelector('[data-testid="mode-banner"]')).toBeNull()   // 選桌任務已結束
  })
  it('一點即成：候位入座同一條規則', () => {
    begin('waitlist', 3); pick('B')
    expect(harness.ctx.seatWaitlist).toHaveBeenCalledWith('W1', 'B', { confirmedConflictTables: [] })
  })
  it('★ 有他筆預配警示 → 維持橫幅確認：點桌只選、不寫入，勾選後才能確認', () => {
    harness.ctx.bookings.push({ id:'OB', name:'預配乙', date:booking.date, timeSlot:'12:30', guests:2, status:'confirmed', assignedTableId:'B' })
    begin('booking', 3); pick('B')
    expect(harness.ctx.assignBookingToTable).not.toHaveBeenCalled()
    expect(container.textContent).toContain('預配乙')
    expect(confirm().disabled).toBe(true)
  })
  it('★ 今日團保桌 → 維持橫幅確認', () => {
    harness.ctx.groupReservations=[{id:'G1',date:booking.date,status:'confirmed',agencyName:'測試團',batches:[{id:'GB1',label:'第一梯',timeSlot:'12:00',tableNumbers:['B'],guests:4}]}]
    begin('waitlist', 3); pick('B')
    expect(harness.ctx.seatWaitlist).not.toHaveBeenCalled()
    expect(confirm().disabled).toBe(true)
  })
  it('★ 席位不足（4 人桌擠一擠最多 5 位、要 6 位）→ 維持橫幅確認，不寫入', () => {
    begin('booking', 6); pick('B')
    expect(harness.ctx.assignBookingToTable).not.toHaveBeenCalled()
    expect(container.textContent).toContain('已選 4/6 席')
    expect(confirm().disabled).toBe(true)
  })
  it('★ 已按「＋再加一桌」併桌中 → 點桌只加選，不一點即成', () => {
    begin('booking', 3); click('＋再加一桌'); pick('B')
    expect(harness.ctx.assignBookingToTable).not.toHaveBeenCalled()
    expect(harness.ctx.assignBookingTablesMulti).not.toHaveBeenCalled()
    expect(confirm().disabled).toBe(false)
  })
  it('★ iPad 同一 tick 連送兩次 click：一點即成只執行一次', () => {
    begin('booking', 3)
    act(() => { const el = container.querySelector('[data-table="B"]'); el.click(); el.click() })
    expect(harness.ctx.assignBookingToTable).toHaveBeenCalledTimes(1)
  })
  it('★ 連點：指派只一次、選桌任務結束（第二下不把任務叫回來）；之後點別桌不會再指派一次', () => {
    begin('booking', 3)
    act(() => { const el = container.querySelector('[data-table="B"]'); el.click(); el.click() })
    expect(harness.ctx.assignBookingToTable).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="mode-banner"]')).toBeNull()
    act(() => { vi.advanceTimersByTime(450) })
    act(() => container.querySelector('[data-table="C"]').click())
    expect(harness.ctx.assignBookingToTable).toHaveBeenCalledTimes(1)
  })
  it('★ 連點：候位入座只一次、選桌任務結束', async () => {
    begin('waitlist', 3)
    await act(async () => { const el = container.querySelector('[data-table="B"]'); el.click(); el.click() })
    expect(harness.ctx.seatWaitlist).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="mode-banner"]')).toBeNull()
  })
  it('一點即成後超過 400ms 再開始新的候位入座 → 照常執行', async () => {
    begin('waitlist', 3)
    await act(async () => container.querySelector('[data-table="B"]').click())
    act(() => { vi.advanceTimersByTime(450) })
    click('開始候位')
    await act(async () => container.querySelector('[data-table="C"]').click())
    expect(harness.ctx.seatWaitlist).toHaveBeenCalledTimes(2)
  })
})
