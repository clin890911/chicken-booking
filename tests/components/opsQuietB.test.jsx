import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// 現場頁「顏色只留給例外」（方向 B 第一包，Barry 2026-11）：
// S1 頂列將到／候位改中性；S2 圖例預設收合、浮層；S3 超時桌灰底紅框；S4 清桌中→待清。

const harness = vi.hoisted(() => ({ ctx: {} }))
vi.mock('../../src/contexts/BookingContext', () => ({ useBooking: () => harness.ctx }))
vi.mock('../../src/contexts/AuthContext', () => ({ useAuth: () => ({ can: () => true, user: { role: 'manager' } }) }))
vi.mock('../../src/components/ui/Toast', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn(), info: vi.fn(), action: vi.fn() }), useConfirm: () => vi.fn() }))
vi.mock('../../src/components/admin/floormap/FloorMap', () => ({ default: () => <div data-testid="fake-map" /> }))
vi.mock('../../src/components/admin/ops/OpsRail', () => ({ default: () => <div /> }))
vi.mock('../../src/components/admin/floormap/TableDrawer', () => ({ default: () => null }))
vi.mock('../../src/components/admin/floormap/ArrivalStrip', () => ({ default: () => null }))
vi.mock('../../src/components/admin/ops/OpsHintBar', () => ({ default: () => null }))
vi.mock('../../src/components/admin/ops/OpsLogModal', () => ({ default: () => null }))
vi.mock('../../src/components/admin/LayoutEditor', () => ({ default: () => null }))
vi.mock('../../src/components/booking/BookingDetailSheet', () => ({ default: () => null }))
const OperationsView = (await import('../../src/components/admin/OperationsView')).default
const TableShape = (await import('../../src/components/admin/floormap/TableShape')).default
const { OVERTIME_STROKE } = await import('../../src/components/admin/floormap/TableShape')
const { DINING_STAGE_FILL, STATUS_COLOR } = await import('../../src/components/admin/floormap/statusColors')

globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('S2 圖例：iPad／桌機預設收合，按「圖例」才出現浮層', () => {
  let container, root
  beforeEach(() => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 9, 4, 12))
    harness.ctx = { tables: [{ number: 'A', capacity: 4, floor: '1F', isActive: true, status: 'vacant' }], bookings: [], waitlist: [], groupReservations: [], fixtures: {}, zones: [], settings: { diningDurationMin: 90, cleanupBufferMin: 10 } }
    harness.ctx.findSuitableTables = () => harness.ctx.tables
    harness.ctx.preassignableTables = harness.ctx.findSuitableTables
    harness.ctx.findReserveCandidates = () => ({ tables: [], kind: 'hold' })
    harness.ctx.suggestTable = () => null
    harness.ctx.suggestTableCombo = () => null
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
    act(() => root.render(<OperationsView />))
  })
  afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.useRealTimers() })
  const toggle = () => container.querySelector('[data-testid="legend-toggle"]')
  const legend = () => container.querySelector('[data-testid="ops-map-legend"]')

  it('預設 aria-expanded=false、圖例 hidden；按一下展開、再按收合', () => {
    expect(toggle().textContent).toBe('圖例')
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(legend().className).toMatch(/\bhidden\b/)
    act(() => toggle().click())
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    expect(legend().className).not.toMatch(/(^|\s)hidden(\s|$)/)
    expect(legend().className).toContain('absolute') // 浮層：不推擠版面
    act(() => toggle().click())
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
  })

  it('詞彙統一：可入座／已預訂／預配（仍可坐）／用餐中／超時／待清／團保／選中', () => {
    const t = legend().textContent
    for (const w of ['可入座', '已預訂', '預配（仍可坐）', '用餐中', '超時', '待清', '團保', '選中']) expect(t).toContain(w)
    expect(t).not.toContain('待清桌')
    expect(t).not.toContain('團體保留')
  })

  it('Esc 與點圖例以外的地方會關閉；點圖例本身不關', () => {
    act(() => toggle().click())
    act(() => { legend().dispatchEvent(new Event('pointerdown', { bubbles: true })) })
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    act(() => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    act(() => toggle().click())
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
  })
})

describe('S3／S4 桌上：超時＝灰底紅框＋「超時 N 分」；清桌中改「待清」', () => {
  const base = (over = {}) => ({ number: '112', capacity: 4, floor: '1F', x: 100, y: 100, w: 90, h: 75, rotation: 0, zoneId: null, isActive: true, outage: null, status: 'vacant', currentBookingId: null, currentRef: null, seatedAt: null, mergedWith: null, blockReason: null, updatedAt: null, ...over })
  const svg = node => renderToStaticMarkup(<svg>{node}</svg>)
  const NOW = new Date(2026, 9, 4, 20, 0).getTime()
  const mins = m => new Date(NOW - m * 60000).toISOString()
  const dining = m => svg(<TableShape table={base({ status: 'dining', seatedAt: mins(m) })} now={NOW} settings={{ diningDurationMin: 90, cleanupBufferMin: 10 }} onClick={() => {}} />)

  it.each([130, 95])('用餐 %i 分（超時階段）：底色同用餐中、紅框 3px、文字「超時 N 分」紅粗體、無「!」無脈動', (m) => {
    const html = dining(m)
    expect(html).toContain(`fill="${DINING_STAGE_FILL.normal}"`)
    expect(html).not.toContain(`fill="${DINING_STAGE_FILL.overtime}"`)
    expect(html).toContain(`stroke="${OVERTIME_STROKE}"`)
    expect(html).toContain('stroke-width="3"')
    expect(html).toContain(`超時 ${m} 分`)
    expect(html).not.toContain('!')
    expect(html).not.toContain('animate-pulse')
  })

  it('一般用餐中不寫「超時」', () => {
    const html = dining(30)
    expect(html).toContain('30 分')
    expect(html).not.toContain('超時')
  })

  it('清桌中的桌桌上顯示「待清」', () => {
    const html = svg(<TableShape table={base({ status: 'cleaning' })} onClick={() => {}} />)
    expect(html).toContain('待清')
    expect(html).not.toContain('清桌中')
    expect(html).toContain(`fill="${STATUS_COLOR.cleaning.fill}"`)
  })
})
