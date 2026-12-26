// 訂位頁開頁預設日期：傍晚今天線上已截止時自動跳到最近有位的日子、說明截止原因與電話；
// GA4 booking_no_availability 只在客人自己改過日期／人數後才送；過期草稿日期不沿用。
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { saveGuestDraft, prepareGuestDraft } from '../../src/utils/guestDraft'
import { getSettings } from '../../src/services/settingsService'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const mocks = vi.hoisted(() => ({ available: vi.fn(), track: vi.fn(), navigate: vi.fn() }))
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate, Link: ({ to, children, ...props }) => <a href={to} {...props}>{children}</a> }))
vi.mock('../../src/services/cloudDataService', () => ({ guestCreateBooking: vi.fn(), guestGetAvailability: mocks.available }))
vi.mock('../../src/contexts/BookingContext', () => ({ useBooking: () => ({ settings: getSettings() }) }))
vi.mock('../../src/hooks/useLiffIdentity', () => ({ useLiffIdentity: () => null }))
vi.mock('../../src/services/analytics', () => ({ trackEvent: mocks.track }))
const BookingPage = (await import('../../src/pages/BookingPage')).default

const TODAY = '2026-12-05'
const TOMORROW = '2026-12-06'
const TIMES = ['11:00', '12:00', '13:00', '17:00', '18:00', '19:00']
const open = () => TIMES.map(time => ({ time, remaining: 40 }))
const closed = () => TIMES.map(time => ({ time, remaining: 40, closed: true }))
// 傍晚：今天的線上時段全部 closed（提前 2 小時），明天起全開
const evening = date => Promise.resolve({ ok: true, slots: date <= TODAY ? closed() : open(), settings: { lineLoginReady: false } })

const flush = () => new Promise(r => setTimeout(r, 0))
let root, el
const mount = async () => { await act(async () => { root.render(<BookingPage />); await flush(); await flush(); await flush() }) }
const click = async node => { await act(async () => { node.click(); await flush(); await flush(); await flush() }) }
const dayCell = date => el.querySelector(`button[aria-label^="${Number(date.slice(5, 7))}/${Number(date.slice(8))} "]`)
const selectedDay = () => el.querySelector('button[aria-pressed="true"][aria-label*="可選"]')?.getAttribute('aria-label')
const noAvailabilityEvents = () => mocks.track.mock.calls.filter(([name]) => name === 'booking_no_availability')
const requestedDates = () => mocks.available.mock.calls.map(([d]) => d)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.clearAllMocks(); sessionStorage.clear(); localStorage.clear()
  window.scrollTo = vi.fn()
  el = document.createElement('div'); document.body.appendChild(el); root = createRoot(el)
})
afterEach(() => { act(() => root.unmount()); el.remove(); vi.useRealTimers() })

describe('訂位頁開頁預設日期', () => {
  it('17:00 後開頁：今天已截止 → 自動選明天，顯示截止原因與電話', async () => {
    vi.setSystemTime(new Date(`${TODAY}T18:10:00`))
    mocks.available.mockImplementation(evening)
    await mount()
    expect(requestedDates().slice(0, 2)).toEqual([TODAY, TOMORROW])
    expect(selectedDay()).toMatch(/^12\/6 /)
    expect(el.textContent).toContain('今日線上訂位已截止（需提前 2 小時），明天起可訂')
    expect(el.textContent).toMatch(/049-?275-?3377/)
    expect(el.querySelector('a[href="tel:0492753377"]')).not.toBeNull()
    expect(el.textContent).not.toContain('這天目前沒有可訂時段')
    expect(el.querySelectorAll('button[aria-label$="抵達，可訂位"], button[aria-label$="抵達，少量名額"]').length).toBeGreaterThan(0)
    expect(noAvailabilityEvents()).toHaveLength(0)
    expect(mocks.track).toHaveBeenCalledWith('booking_auto_next_date', { reason: 'cutoff', party_size: 2, days_skipped: 1, hour: 18 })
  })

  it('19:00 後開頁（後端把今天的時段濾光、回空陣列）→ 仍說「已截止」並跳到明天', async () => {
    vi.setSystemTime(new Date(`${TODAY}T20:15:00`))
    mocks.available.mockImplementation(date => Promise.resolve({ ok: true, slots: date <= TODAY ? [] : open(), settings: { closeTime: '19:00' } }))
    await mount()
    expect(selectedDay()).toMatch(/^12\/6 /)
    expect(el.textContent).toContain('今日線上訂位已截止（需提前 2 小時），明天起可訂')
    expect(el.textContent).not.toContain('今天已沒有可線上預訂的時段')
    await click(dayCell(TODAY))
    expect(el.textContent).toContain('今日線上訂位已截止（需提前 2 小時），明天起可訂')
    expect(el.textContent).not.toContain('這天目前沒有可訂時段')
  })

  it('明天公休、後天才有位 → 文案寫實際可訂的日子，不寫死「明天」', async () => {
    vi.setSystemTime(new Date(`${TODAY}T18:10:00`))
    mocks.available.mockImplementation(date => date === TOMORROW ? Promise.resolve({ ok: true, slots: closed() }) : evening(date))
    await mount()
    expect(selectedDay()).toMatch(/^12\/7 /)
    expect(el.textContent).toContain('今日線上訂位已截止（需提前 2 小時），12/7 (一) 起可訂')
    expect(el.textContent).not.toContain('明天起可訂')
    await click(dayCell(TODAY))
    expect(el.textContent).toContain('今日線上訂位已截止（需提前 2 小時），12/7 (一) 起可訂')
  })

  it('自動跳日後客人改人數 → 撤掉沿用舊人數的「最近可訂日」提示', async () => {
    vi.setSystemTime(new Date(`${TODAY}T18:10:00`))
    mocks.available.mockImplementation(evening)
    await mount()
    expect(el.textContent).toContain('已為您改選最近可訂日')
    await click(el.querySelector('button[aria-label="增加人數"]'))
    expect(el.textContent).not.toContain('已為您改選最近可訂日')
    await click(dayCell(TODAY))
    expect(el.textContent).toContain('今日線上訂位已截止（需提前 2 小時），請改選其他日期')
    expect(el.textContent).not.toContain('明天起可訂')
  })

  it('中午開頁、今天還有位 → 留在今天，不往後查', async () => {
    vi.setSystemTime(new Date(`${TODAY}T11:30:00`))
    mocks.available.mockImplementation(() => Promise.resolve({ ok: true, slots: open() }))
    await mount()
    expect(requestedDates()).toEqual([TODAY])
    expect(selectedDay()).toMatch(/^12\/5 /)
    expect(el.textContent).not.toContain('今日線上訂位已截止')
  })

  it('客人自己點回今天 → 空狀態寫「今日線上訂位已截止」與電話，並記一次需求流失事件', async () => {
    vi.setSystemTime(new Date(`${TODAY}T18:10:00`))
    mocks.available.mockImplementation(evening)
    await mount()
    await click(dayCell(TODAY))
    expect(selectedDay()).toMatch(/^12\/5 /)
    expect(el.textContent).toContain('今日線上訂位已截止（需提前 2 小時），明天起可訂')
    expect(el.textContent).toMatch(/049-?275-?3377/)
    expect(noAvailabilityEvents()).toHaveLength(1)
    expect(noAvailabilityEvents()[0][1]).toMatchObject({ party_size: 2, days_ahead: 0, hour: 18 })
  })

  it('載入時的預設組合不送 booking_no_availability；客人改人數後才送', async () => {
    vi.setSystemTime(new Date(`${TODAY}T12:00:00`))
    // 整個可訂範圍都沒位：自動跳日找不到 → 停在今天，但載入時仍不送事件
    mocks.available.mockImplementation(() => Promise.resolve({ ok: true, slots: TIMES.map(time => ({ time, remaining: 0 })) }))
    await mount()
    expect(selectedDay()).toMatch(/^12\/5 /)
    expect(noAvailabilityEvents()).toHaveLength(0)
    await click(el.querySelector('button[aria-label="增加人數"]'))
    expect(noAvailabilityEvents()).toHaveLength(1)
    expect(noAvailabilityEvents()[0][1]).toMatchObject({ party_size: 3 })
  })

  it('草稿日期已過（上週留下的）→ 不沿用過去日期，改從今天起算並照樣自動跳到有位的日子', async () => {
    vi.setSystemTime(new Date(`${TODAY}T18:10:00`))
    saveGuestDraft(prepareGuestDraft({ name: '訪客', phone: '0912345678', guests: 4, date: '2026-11-28', timeSlot: '12:00', notes: {} }, null, 'editing'))
    mocks.available.mockImplementation(evening)
    await mount()
    expect(requestedDates()).not.toContain('2026-11-28')
    expect(requestedDates()[0]).toBe(TODAY)
    expect(selectedDay()).toMatch(/^12\/6 /)
    expect(el.textContent).toContain('4 位')
    expect(noAvailabilityEvents()).toHaveLength(0)
  })

  it('自動找日途中客人自己點了別天 → 以客人選的為準，不被覆蓋', async () => {
    vi.setSystemTime(new Date(`${TODAY}T18:10:00`))
    let releaseTomorrow
    mocks.available.mockImplementation(date => date === TOMORROW
      ? new Promise(r => { releaseTomorrow = () => r({ ok: true, slots: open() }) })
      : evening(date))
    await mount()
    await click(dayCell('2026-12-09'))
    // 客人點的那天載完就顯示時段，不必等背景找日結束
    expect(el.querySelectorAll('button[aria-label$="抵達，可訂位"], button[aria-label$="抵達，少量名額"]').length).toBeGreaterThan(0)
    await act(async () => { releaseTomorrow(); await flush(); await flush() })
    expect(requestedDates().filter(d => d > TOMORROW && d !== '2026-12-09')).toEqual([])
    expect(selectedDay()).toMatch(/^12\/9 /)
    expect(el.textContent).not.toContain('已為您改選最近可訂日')
  })
})

it('預設近七天，其他日期可跨月選擇，不把可選日期當成有空位', async () => {
  vi.setSystemTime(new Date('2026-12-26T09:00:00'))
  mocks.available.mockImplementation(evening)
  await mount()
  expect(el.querySelectorAll('button[aria-label$="，可選"]')).toHaveLength(7)
  expect(dayCell('2027-01-01')).not.toBeNull()
  const other = el.querySelector('button[aria-expanded]')
  await click(other)
  await click(el.querySelector('[aria-label="下一個月"]'))
  expect(dayCell('2027-01-30').disabled).toBe(true)
  await click(dayCell('2027-01-12'))
  expect(requestedDates().at(-1)).toBe('2027-01-12')
  expect(el.textContent).toContain('已選 1/12')
  expect(other.getAttribute('aria-expanded')).toBe('false')
})

it('短於七天時只列伺服器允許的日期', async () => {
  vi.setSystemTime(new Date('2026-12-26T09:00:00'))
  mocks.available.mockResolvedValue({ ok: true, slots: open(), settings: { maxDaysAhead: 3 } })
  await mount()
  expect(el.querySelectorAll('button[aria-label$="，可選"]')).toHaveLength(3)
  expect(el.textContent).not.toContain('其他日期')
})
