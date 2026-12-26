import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { saveDraft, loadDraft, DRAFT_TTL_MS } from '../../src/utils/bookingDraft'

// 電話訂位填到一半切去看別頁再回來，內容要還在（2026-12-26 前台實走）。
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const toast = { success: vi.fn(), error: vi.fn(), action: vi.fn(), info: vi.fn() }
const ctx = {
  bookings: [], groupReservations: [], tables: [{ number: '105', capacity: 8, floor: '1F', isActive: true, status: 'vacant', currentBookingId: null }],
  settings: { openTime: '11:00', closeTime: '21:00', slotInterval: 30 },
  addBooking: vi.fn(d => ({ id: 'n1', ...d })), findReserveCandidates: vi.fn(() => ({ kind: null, tables: [] })),
}
let email = 'a@test'
vi.mock('../../src/contexts/BookingContext', () => ({ useBooking: () => ctx }))
vi.mock('../../src/contexts/AuthContext', () => ({ useAuth: () => ({ user: { email } }) }))
vi.mock('../../src/components/ui/Toast', () => ({ useToast: () => toast }))
const AddBookingView = (await import('../../src/components/admin/AddBookingView')).default

let container, root
const mount = (props = {}) => { container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container); act(() => root.render(<AddBookingView continuous {...props} />)) }
const leave = () => { act(() => root.unmount()); container.remove() }
const type = (el, v) => act(() => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })) })
const btn = t => [...container.querySelectorAll('button')].find(b => b.textContent.trim().startsWith(t))
const click = t => act(() => btn(t).click())
const phone = () => container.querySelector('input[type="tel"]').value
const name = () => container.querySelector('input[placeholder="王小姐"]').value
const banner = () => container.querySelector('[data-testid="draft-banner"]')?.textContent || ''
const submit = () => btn('確認新增')
const fill = () => {
  type(container.querySelector('input[type="tel"]'), '0933111222'); type(container.querySelector('input[placeholder="王小姐"]'), '余先生')
  click('明天'); click('18:00')
}
beforeEach(() => { vi.clearAllMocks(); email = 'a@test'; vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 9, 9, 9, 0)) })
afterEach(() => { try { leave() } catch { /* 已卸載 */ } vi.useRealTimers() })

describe('新增訂位草稿', () => {
  it('切走再回來：電話、姓名、日期、時段都在，並說明；沒填東西就不出現', () => {
    mount(); expect(banner()).toBe(''); leave(); mount(); expect(banner()).toBe('')
    fill(); leave(); mount()
    expect([phone(), name()]).toEqual(['0933111222', '余先生'])
    expect(submit().textContent).toMatch(/10-10|10\/10/); expect(submit().textContent).toContain('18:00')
    expect(banner()).toContain('已接回上次填到一半的訂位')
  })
  it('存檔後不再接回；就算存檔當下立刻切頁', () => {
    mount({ onCreated: () => {} }); fill(); act(() => submit().click()); leave()
    expect(ctx.addBooking).toHaveBeenCalledTimes(1)
    expect(loadDraft('a@test')).toBeNull()
    mount(); expect(phone()).toBe(''); expect(banner()).toBe('')
  })
  it('清空重填：回到空白，8 秒內可復原', () => {
    mount(); fill(); leave(); mount(); click('清空重填')
    expect([phone(), name(), banner()]).toEqual(['', '', ''])
    act(() => toast.action.mock.calls.at(-1)[1].onClick())
    expect(name()).toBe('余先生'); expect(submit().textContent).toContain('18:00')
  })
  it('日曆新點的日期優先，其餘照接回', () => {
    mount(); fill(); leave(); mount({ initial: { date: '2026-10-12', seq: 1 } })
    expect(name()).toBe('余先生'); expect(submit().textContent).toMatch(/10-12|10\/12/); expect(submit().textContent).toContain('18:00')
  })
  it('名冊帶別的客人進來：照帶、不混到草稿；原本那張可「接著填」，兩張都不丟', () => {
    mount(); fill(); leave(); mount({ initial: { phone: '0988', name: '林太太', source: 'phone', seq: 2 } })
    expect([phone(), name()]).toEqual(['0988', '林太太'])
    expect(banner()).toContain('還有一張填到一半：余先生')
    click('接著填')
    expect(name()).toBe('余先生'); expect(submit().textContent).toContain('18:00')
    expect(banner()).toContain('還有一張填到一半：林太太')
  })
  it('名冊那筆存檔後切走再回來：不會又帶一次同一位客人，旁邊那張接回來', () => {
    const initial = { phone: '0988777666', name: '林太太', source: 'phone', seq: 3 }
    mount(); fill(); leave(); mount({ initial }); click('明天'); click('12:00'); act(() => submit().click()); leave()
    mount({ initial }); expect(name()).toBe('余先生')
    act(() => submit().click()); leave(); mount({ initial }); expect(name()).toBe('')
  })
  it('同一位客人已有填到一半的，再從名冊點進來 → 接回同一張；存檔後不會再帶出來重複建單', () => {
    const initial = { phone: '0933-111-222', name: '余先生', source: 'phone', seq: 21 }
    mount(); fill(); leave(); mount({ initial })
    expect(submit().textContent).toContain('18:00'); expect(banner()).not.toContain('還有一張')
    act(() => submit().click()); leave(); mount({ initial })
    expect([name(), phone(), banner()]).toEqual(['', '', '']); expect(ctx.addBooking).toHaveBeenCalledTimes(1)
  })
  it('名冊那筆存檔後又從日曆新增一筆，再重開名冊那個入口 → 不會又帶出同一位', () => {
    const roster = { phone: '0977', name: '張先生', source: 'phone', seq: 31 }
    mount({ initial: roster }); click('明天'); click('18:00'); act(() => submit().click()); leave()
    mount({ initial: { date: '2026-10-12', seq: 32 } }); leave()
    mount({ initial: roster }); expect([name(), phone()]).toEqual(['', ''])
  })
  it('清空後換人登入才按復原：不動到對方的草稿', () => {
    mount(); fill(); leave(); mount(); click('清空重填'); const undo = toast.action.mock.calls.at(-1)[1].onClick; leave()
    email = 'b@test'; mount(); type(container.querySelector('input[type="tel"]'), '0955'); act(() => undo()); expect(phone()).toBe('0955')
    leave(); act(() => undo()); expect(loadDraft('b@test').phone).toBe('0955')
  })
  it('手打的電話跟旁邊那張相同 → 存檔時旁邊那張一起作廢', () => {
    mount(); fill(); leave(); mount({ initial: { phone: '', name: '', source: 'phone', seq: 22 } })
    fill(); act(() => submit().click()); expect(banner()).toBe(''); expect(loadDraft('a@test')).toBeNull()
  })
  it('名冊連點兩位：沒動過的那位丟掉，原本填到一半的留著；動過的都留', () => {
    mount(); fill(); leave()
    mount({ initial: { phone: '0988', name: '林太太', source: 'phone', seq: 11 } }); leave()
    mount({ initial: { phone: '0977', name: '張先生', source: 'phone', seq: 12 } })
    leave(); mount() // 切走再回來仍算沒動過
    expect(name()).toBe('張先生'); expect(banner()).toContain('余先生'); expect(banner()).not.toContain('林太太')
    click('明天'); leave(); mount({ initial: { phone: '0966', name: '周小姐', source: 'phone', seq: 13 } })
    expect(banner()).toContain('余先生'); expect(banner()).toContain('張先生')
  })
  it('清空重填後切走才按復原：不論人在別頁或已回到新增頁，內容都回得來', () => {
    mount(); fill(); leave(); mount(); click('清空重填'); let undo = toast.action.mock.calls.at(-1)[1].onClick
    leave(); act(() => undo()); mount(); expect(name()).toBe('余先生')
    click('清空重填'); undo = toast.action.mock.calls.at(-1)[1].onClick; leave(); mount()
    type(container.querySelector('input[type="tel"]'), '0955'); act(() => undo())
    expect(name()).toBe('余先生'); expect(banner()).toContain('還有一張填到一半：0955')
    leave(); mount(); expect(name()).toBe('余先生'); expect(submit().textContent).toContain('18:00')
  })
  it('時段已不能訂：清空並講明，不替店員換一個', () => {
    mount(); type(container.querySelector('input[type="tel"]'), '0933111222'); click('11:00'); leave()
    vi.setSystemTime(new Date(2026, 9, 9, 10, 0)); ctx.settings = { ...ctx.settings, closedDates: [] , openTime: '12:00' }
    mount(); expect(banner()).toContain('原本選的 11:00 已不能訂'); expect(submit().textContent).toBe('確認新增')
    ctx.settings = { ...ctx.settings, openTime: '11:00' }
  })
  it('換人登入或超過 2 小時：作廢', () => {
    mount(); fill(); leave(); email = 'b@test'; mount(); expect(phone()).toBe('')
    leave(); saveDraft('b@test', { phone: '1', notes: {} }, Date.now() - DRAFT_TTL_MS - 1); expect(loadDraft('b@test')).toBeNull()
  })
})
