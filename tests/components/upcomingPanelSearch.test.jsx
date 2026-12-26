import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import ArrivalStrip from '../../src/components/admin/floormap/ArrivalStrip'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const bookingCtx = { bookings: [], tables: [], groupReservations: [], setStatus: vi.fn(), seatBooking: vi.fn(), completeWithoutSeating: vi.fn(), undoCompleteWithoutSeating: vi.fn() }
vi.mock('../../src/contexts/AuthContext', () => ({ useAuth: () => ({ can: () => true }) }))
vi.mock('../../src/contexts/BookingContext', () => ({ useBooking: () => bookingCtx }))
vi.mock('../../src/components/ui/Toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), action: vi.fn(), info: vi.fn() }),
  useConfirm: () => vi.fn(async () => true),
}))
const UpcomingPanel = (await import('../../src/components/admin/floormap/UpcomingPanel')).default

const NOW = new Date(2026, 9, 9, 18, 0, 0)
const TODAY = '2026-10-09'
const bk = (over) => ({ id: 'x', name: '陳先生', phone: '', guests: 2, date: TODAY, timeSlot: '19:00', status: 'confirmed', assignedTableId: null, notes: {}, ...over })
const setValue = (el, v) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v)
  el.dispatchEvent(new Event('input', { bubbles: true }))
})

describe('UpcomingPanel 搜尋＋完整電話', () => {
  let container, root
  const render = (bookings) => {
    bookingCtx.bookings = bookings
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
    act(() => root.render(<UpcomingPanel onClickBooking={() => {}} />))
  }
  const input = () => container.querySelector('input[aria-label="搜尋今日訂位"]')
  const cards = () => [...container.querySelectorAll('[data-booking-id]')].map(e => e.getAttribute('data-booking-id'))
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW) })
  afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.useRealTimers() })

  const data = () => [
    bk({ id: 'a', name: '陳先生', phone: '0912-345-678', assignedTableId: '101' }),
    bk({ id: 'b', name: '陳先生', phone: '0922111999', timeSlot: '18:40', assignedTableId: '205' }),
    bk({ id: 'c', name: '林小姐', phone: '', timeSlot: '19:20' }),
  ]

  it('搜尋框 ≥44px 高；依姓名／電話末碼／桌號過濾', () => {
    render(data())
    expect(input().className).toContain('min-h-[44px]')
    expect(cards()).toEqual(['b', 'a', 'c'])
    setValue(input(), '林'); expect(cards()).toEqual(['c'])
    setValue(input(), '678'); expect(cards()).toEqual(['a'])
    setValue(input(), '0922'); expect(cards()).toEqual(['b'])
    setValue(input(), '205'); expect(cards()).toEqual(['b'])
  })

  it('空結果顯示提示；清除鈕（≥44px）還原整份清單', () => {
    render(data())
    setValue(input(), '不存在')
    expect(container.textContent).toContain('找不到符合「不存在」的今日訂位')
    const clear = container.querySelector('button[aria-label="清除搜尋"]')
    expect(clear.className).toContain('min-w-[44px]')
    act(() => clear.click())
    expect(input().value).toBe('')
    expect(cards()).toEqual(['b', 'a', 'c'])
  })

  it('卡片顯示完整格式化電話（純文字；撥號鈕 2026-12-26 拿掉）；無電話不顯示', () => {
    render(data())
    const phone = id => container.querySelector(`[data-booking-id="${id}"] [data-testid="phone-full"]`)
    expect(phone('a').textContent).toBe('0912-345-678')
    expect(phone('a').tagName).toBe('SPAN')
    expect(phone('a').getAttribute('href')).toBeNull()
    expect(container.querySelector('a[href^="tel:"]')).toBeNull()
    expect(phone('b').textContent).toBe('0922-111-999')
    expect(phone('c')).toBeNull()
    expect(container.querySelector('[data-testid="phone-tail"]')).toBeNull()
  })

  it('今天已取消的平常不列，搜尋名字／電話才出現並可「恢復訂位」；就算今天只剩取消的也有搜尋框', () => {
    render([bk({ id: 'z', name: '高先生', phone: '0955123123', status: 'cancelled' })])
    expect(cards()).toEqual([])
    setValue(input(), '高')
    expect(cards()).toEqual(['z'])
    expect(container.querySelector('[data-section="cancelled"]').textContent).toContain('今天已取消（1 組）')
    expect([...container.querySelectorAll('button')].some(b => b.textContent === '恢復訂位')).toBe(true)
    setValue(input(), '123123'); expect(cards()).toEqual(['z'])
    setValue(input(), '王'); expect(cards()).toEqual([])
  })

  it('未配桌卡片：淡琥珀外框＋「● 未配桌」標示；已配桌的沒有', () => {
    render(data())
    const card = id => container.querySelector(`[data-booking-id="${id}"]`)
    expect(card('c').querySelector('[data-testid="unassigned-tag"]').textContent).toContain('未配桌')
    expect(card('c').className).toContain('border-amber-300')
    expect(card('a').querySelector('[data-testid="unassigned-tag"]')).toBeNull()
    expect(card('a').className).not.toContain('border-amber-300')
  })

  it('人數有小孩時附拆分；舊單（無拆分）只顯示總數', () => {
    render([bk({ id: 'k', guests: 5, adults: 3, children: 2 }), bk({ id: 'o', guests: 4, timeSlot: '19:30' })])
    const text = id => container.querySelector(`[data-booking-id="${id}"]`).textContent
    expect(text('k')).toContain('5 位（大3・小2）')
    expect(text('o')).toContain('4 位')
    expect(text('o')).not.toContain('大4')
  })
})

describe('ArrivalStrip chip 電話末碼', () => {
  it('報到列有電話顯示完整號碼（不截斷）；無電話不顯示', () => {
    const container = document.createElement('div'); document.body.appendChild(container)
    const root = createRoot(container)
    const t = (n, id) => ({ number: n, capacity: 4, floor: '1F', x: 1, y: 1, w: 80, h: 75, rotation: 0, isActive: true, outage: null, status: 'reserved', currentBookingId: id })
    const bookings = [
      { id: 'b1', name: '陳先生', phone: '0912345678', status: 'confirmed', timeSlot: '18:00' },
      { id: 'b2', name: '林小姐', phone: '', status: 'confirmed', timeSlot: '18:00' },
    ]
    act(() => root.render(<ArrivalStrip tables={[t('101', 'b1'), t('102', 'b2')]} bookings={bookings} onSelectTable={() => {}} onArrive={() => {}} now={new Date(2026, 6, 1, 18, 0, 0).getTime()} />))
    const chips = container.querySelectorAll('[role="listitem"]')
    expect(chips).toHaveLength(2)
    const withPhone = [...chips].filter(c => c.querySelector('[data-testid="phone-full"]'))
    expect(withPhone).toHaveLength(1)
    expect(withPhone[0].textContent).toContain('0912-345-678')
    expect(withPhone[0].querySelector('[data-testid="phone-full"]').className).toContain('whitespace-nowrap')
    act(() => root.unmount()); container.remove()
  })
})
