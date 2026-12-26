import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

// 規劃頁「新增散客」：店員先打電話、捲到下面選時段、按「確認新增」——姓名沒填時
// 過去按鈕是 disabled（標籤「請填姓名與時段」），點擊被吞掉、沒 toast、沒紅框，看起來像按了沒反應。
// 現在：確認鈕一律可按；缺欄 → 按鈕旁「還差：姓名」＋ toast ＋ 捲到並聚焦姓名欄，不建立訂位。

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const ctx = {
  settings: { openTime: '11:00', closeTime: '21:00', slotInterval: 30 },
  tables: [{ number: '105', capacity: 4, isActive: true, floor: '1F', status: 'vacant' }],
  bookings: [], groupReservations: [],
  addBooking: vi.fn(d => ({ id: 'B1', ...d })),
}
const toast = { success: vi.fn(), info: vi.fn(), error: vi.fn() }
vi.mock('../../src/contexts/BookingContext', () => ({ useBooking: () => ctx }))
vi.mock('../../src/contexts/AuthContext', () => ({ useAuth: () => ({ user: { email: 'staff@x' } }) }))
vi.mock('../../src/components/ui/Toast', () => ({ useToast: () => toast }))

const AddWalkinModal = (await import('../../src/components/admin/planning/AddWalkinModal')).default

const DATE = '2099-12-31'

describe('AddWalkinModal：確認新增不可靜默失效', () => {
  let container, root, onClose
  const btn = (pred) => [...document.querySelectorAll('button')].find(pred)
  const confirmBtn = () => btn(b => /確認新增/.test(b.textContent))
  const setInput = (input, value) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn()
    onClose = vi.fn()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => { root.render(<AddWalkinModal open date={DATE} onClose={onClose} />) })
  })
  afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.clearAllMocks() })

  it('只填電話＋時段（姓名空白）→ 鈕仍可按；按下顯示「還差：姓名」、toast、聚焦姓名欄，不建立訂位', () => {
    act(() => { setInput(document.querySelector('input[type="tel"]'), '0911095882') })
    act(() => { btn(b => b.textContent.startsWith('12:30')).click() })

    expect(confirmBtn()).toBeTruthy()
    expect(confirmBtn().disabled).toBe(false)

    act(() => { confirmBtn().click() })

    expect(ctx.addBooking).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('還差：姓名')
    expect(document.querySelector('[data-testid="walkin-missing"]').textContent).toBe('還差：姓名')
    const nameInput = document.querySelector('input[placeholder="王小姐"]')
    expect(document.activeElement).toBe(nameInput)
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled()
  })

  it('姓名、時段都缺 → 一次列出兩個', () => {
    act(() => { confirmBtn().click() })
    expect(toast.error).toHaveBeenCalledWith('還差：姓名、時段')
    expect(ctx.addBooking).not.toHaveBeenCalled()
  })

  it('補上姓名後 → 建立訂位並關閉', () => {
    act(() => { setInput(document.querySelector('input[type="tel"]'), '0911095882') })
    act(() => { btn(b => b.textContent.startsWith('12:30')).click() })
    act(() => { setInput(document.querySelector('input[placeholder="王小姐"]'), '林先生') })
    act(() => { confirmBtn().click() })
    expect(ctx.addBooking).toHaveBeenCalledWith(expect.objectContaining({ name: '林先生', phone: '0911095882', date: DATE, timeSlot: '12:30' }))
    expect(onClose).toHaveBeenCalled()
    expect(document.querySelector('[data-testid="walkin-missing"]')).toBeNull()
  })
})
