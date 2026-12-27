import {
  buildDaySeatingList, buildTableDayTurns, overlappingTurns, sectionSummaryText, defaultSeatingId,
  assignableTables, pickTableError, evaluatePick, walkinState, heldTableNumbers, undoUnassignBlocker,
} from '../../src/utils/daySeatingPlan'
import { suggestComboFromPool } from '../../src/services/seatingService'

const DATE = '2026-11-02'
const SETTINGS = {
  diningDurationMin: 90, cleanupBufferMin: 10,
  seatings: [
    { id: 'lunch1', name: '午餐第一批', start: '11:00', end: '12:30' },
    { id: 'lunch2', name: '午餐第二批', start: '12:30', end: '14:30' },
    { id: 'dinner1', name: '晚餐第一批', start: '17:00', end: '19:00' },
  ],
  closures: { closedDates: [], closedSlots: {}, closedSeatings: {} },
}
const T = (number, capacity, floor = '1F', extra = {}) => ({ number, capacity, floor, isActive: true, outage: null, x: 0, y: 0, w: 10, h: 10, ...extra })
const TABLES = [
  T('101', 6), T('102', 6), T('105', 4), T('106', 4), T('107', 4), T('113', 4),
  T('201', 6, '2F'), T('202', 6, '2F'),
]
const B = (id, timeSlot, guests, extra = {}) => ({ id, name: id, date: DATE, timeSlot, guests, status: 'confirmed', assignedTableId: null, extraTableIds: [], ...extra })
const seat = (id) => SETTINGS.seatings.find(s => s.id === id)

describe('buildDaySeatingList：當天全部訂位依場次分組', () => {
  const bookings = [
    B('王', '11:00', 4, { assignedTableId: '105' }),
    B('林', '11:30', 11),
    B('陳', '11:30', 2),
    B('取消', '11:30', 4, { status: 'cancelled' }),
    B('未到', '11:30', 4, { status: 'noshow' }),
    B('到了', '12:00', 2, { status: 'arrived', assignedTableId: '106' }),
    B('晚', '18:00', 3),
    { ...B('別天', '11:30', 2), date: '2026-11-03' },
  ]
  const groups = [{ id: 'G1', date: DATE, status: 'confirmed', agencyName: '山水', batches: [{ id: 'b1', label: '第一梯', timeSlot: '11:30', tableNumbers: ['201', '202'], guests: 12 }] }]
  const list = buildDaySeatingList({ bookings, groupReservations: groups, date: DATE, settings: SETTINGS })

  it('取消、未到、別天不列；團體梯次與散客同框', () => {
    const l1 = list.sections.find(s => s.seating.id === 'lunch1')
    expect(l1.items.map(i => i.name)).toEqual(['王', '林', '陳', '山水', '到了'])
    expect(l1.count).toBe(5)
    expect(l1.unassigned).toBe(2) // 只算散客
    expect(list.sections.find(s => s.seating.id === 'dinner1').items.map(i => i.name)).toEqual(['晚'])
  })
  it('每筆狀態：未配桌／已配桌（含桌號）／已到；團體帶圈桌', () => {
    const items = list.sections[0].items
    expect(items.find(i => i.name === '王')).toMatchObject({ state: 'assigned', tables: ['105'] })
    expect(items.find(i => i.name === '林').state).toBe('unassigned')
    expect(items.find(i => i.name === '到了').state).toBe('arrived')
    expect(items.find(i => i.kind === 'group')).toMatchObject({ state: 'assigned', tables: ['201', '202'], guests: 12 })
  })
  it('一行摘要', () => {
    expect(sectionSummaryText(list.sections[0])).toBe('午餐第一批 5 組・未配桌 2')
    expect(sectionSummaryText(list.sections[1])).toBe('午餐第二批 0 組・全部配好')
  })
  it('walkinState：併桌副桌也算已配桌', () => {
    expect(walkinState(B('x', '11:00', 8, { assignedTableId: null, extraTableIds: ['102'] }))).toBe('assigned')
  })
})

describe('全天地圖與跨場次重疊（店主 2026-12-27：12:00 的桌在第二批被畫成空桌）', () => {
  const bookings = [
    B('陳小姐', '12:00', 17, { assignedTableId: '201', extraTableIds: ['202'] }),
    B('顏小姐', '12:30', 4, { assignedTableId: '105' }),
    B('早客', '11:00', 4, { assignedTableId: '105', status: 'completed' }),
    B('已走', '12:00', 4, { assignedTableId: '106', status: 'completed' }),
    B('晚客', '18:00', 4, { assignedTableId: '201' }),
  ]
  const groups = [{ id: 'G1', date: DATE, status: 'confirmed', agencyName: '山水', batches: [
    { id: 'b1', timeSlot: '11:30', tableNumbers: ['101'], guests: 6 },
    { id: 'b2', timeSlot: '11:30', tableNumbers: ['102'], guests: 6, releasedAt: '2026-11-02T04:00:00Z' },
  ] }]
  const turns = buildTableDayTurns(buildDaySeatingList({ bookings, groupReservations: groups, date: DATE, settings: SETTINGS }))
  const overlap = (extra) => overlappingTurns({ turns, seating: seat('lunch2'), byTable: { 105: {} }, ...extra }, SETTINGS)
  const names = (m) => Object.fromEntries(Object.entries(m).map(([n, ts]) => [n, ts.map(t => t.name)]))

  it('每桌列出當天所有客人，依時段排序；併桌每張都列；已離席標 done', () => {
    expect(turns['201'].map(t => `${t.timeSlot} ${t.name}`)).toEqual(['12:00 陳小姐', '18:00 晚客'])
    expect(turns['202'].map(t => t.name)).toEqual(['陳小姐'])
    expect(turns['105'].map(t => [t.name, t.done])).toEqual([['早客', true], ['顏小姐', false]])
    expect(turns['102'][0].done).toBe(true)
  })
  it('已結團的團體：清單不列，但每桌仍列出並標已離席；別天、取消的不算', () => {
    const done = { id: 'G9', date: DATE, status: 'completed', agencyName: '結束團', batches: [{ id: 'b', timeSlot: '11:00', tableNumbers: ['107'] }] }
    const all = [done, { ...done, id: 'G8', date: '2026-11-03' }, { ...done, id: 'G7', status: 'cancelled' }]
    const got = buildTableDayTurns(buildDaySeatingList({ groupReservations: all, date: DATE, settings: SETTINGS }), { groupReservations: all, date: DATE })
    expect(got['107'].map(t => [t.key, t.name, t.done])).toEqual([['g:G9:b', '結束團', true]])
    expect(overlappingTurns({ turns: got, seating: seat('lunch2') }, SETTINGS)).toEqual({})
  })
  it('看第二批：12:00 的桌算還在用餐；已離席、已清桌的團、晚餐、本場次已佔的桌都不算', () => {
    expect(names(overlap())).toEqual({ 201: ['陳小姐'], 202: ['陳小姐'], 101: ['山水'] })
  })
  it('只往前看：看第一批時不標第二批的客人；用餐時間早結束就不標', () => {
    expect(names(overlap({ seating: seat('lunch1'), byTable: {} }))).toEqual({})
    expect(overlappingTurns({ turns, seating: seat('lunch2') }, { ...SETTINGS, diningDurationMin: 20, cleanupBufferMin: 10 })).toEqual({})
  })
  it('排位中：前後場都算，且和可選桌判斷一致（標淺色的一定不能選）；不標自己', () => {
    const booking = B('新客', '12:00', 2)
    const { free, byTable } = assignableTables({ tables: TABLES, bookings: [...bookings, booking], groupReservations: groups, date: DATE, seating: seat('lunch1'), settings: SETTINGS, booking })
    const got = names(overlap({ seating: seat('lunch1'), byTable, window: { start: 720, end: 820 } }))
    expect(got).toEqual({ 105: ['顏小姐'] })
    expect(Object.keys(got).filter(n => free.includes(n))).toEqual([])
    expect(names(overlap({ window: { start: 750, end: 850 }, excludeKey: 'b:陳小姐' }))).toEqual({ 101: ['山水'] })
  })
})

describe('預設場次：只帶到有未配桌的場次，不選人（店主 2026-11-03）', () => {
  const bookings = [
    B('a', '11:00', 2, { assignedTableId: '105' }),
    B('b', '11:30', 2),
    B('d', '13:00', 2),
    B('e', '18:00', 2),
  ]
  const list = buildDaySeatingList({ bookings, date: DATE, settings: SETTINGS })
  it('defaultSeatingId＝第一個有未配桌散客的場次，回傳的只是場次 id 字串', () => {
    expect(defaultSeatingId(list)).toBe('lunch1')
    const lunch1Done = buildDaySeatingList({ bookings: bookings.map(x => x.id === 'b' ? { ...x, assignedTableId: '101' } : x), date: DATE, settings: SETTINGS })
    expect(defaultSeatingId(lunch1Done)).toBe('lunch2')
  })
  it('都配好了 → 第一個有訂位的場次', () => {
    const done = buildDaySeatingList({ bookings: [B('x', '18:00', 2, { assignedTableId: '101' })], date: DATE, settings: SETTINGS })
    expect(defaultSeatingId(done)).toBe('dinner1')
  })
  it('完全沒訂位 → 第一個場次；沒有清單 → 空字串', () => {
    const empty = buildDaySeatingList({ bookings: [], date: DATE, settings: SETTINGS })
    expect(defaultSeatingId(empty)).toBe(empty.sections[0].seating.id)
    expect(defaultSeatingId(null)).toBe('')
  })
})

describe('assignableTables：沿用佔用口徑的可選桌', () => {
  it('同場次已配、團保、停用／維修桌都不可選；自己的舊桌（改桌）可選', () => {
    const me = B('me', '11:30', 4, { assignedTableId: '106' })
    const bookings = [me, B('o', '11:00', 4, { assignedTableId: '105' })]
    const groups = [{ id: 'G', date: DATE, status: 'confirmed', batches: [{ id: 'x', timeSlot: '11:30', tableNumbers: ['201'] }] }]
    const tables = TABLES.map(t => t.number === '113' ? { ...t, outage: { from: DATE, to: DATE, reason: '修' } } : t.number === '102' ? { ...t, isActive: false } : t)
    const { free } = assignableTables({ tables, bookings, groupReservations: groups, date: DATE, seating: seat('lunch1'), settings: SETTINGS, booking: me })
    expect(free).toContain('106')       // 自己的舊桌
    expect(free).not.toContain('105')   // 撞桌（同場次已配）
    expect(free).not.toContain('201')   // 團保
    expect(free).not.toContain('113')   // 維修
    expect(free).not.toContain('102')   // 停用
  })
  it('跨場次：時間重疊走 assignmentWindow（13:00 的預配會擋 11:30 的訂位）', () => {
    const me = B('me', '11:30', 4)
    const bookings = [me, B('late', '13:00', 2, { assignedTableId: '107' }), B('dinner', '18:00', 2, { assignedTableId: '101' })]
    const groups = [{ id: 'G', date: DATE, status: 'confirmed', batches: [{ id: 'x', timeSlot: '12:30', tableNumbers: ['202'] }] }]
    const { free } = assignableTables({ tables: TABLES, bookings, groupReservations: groups, date: DATE, seating: seat('lunch1'), settings: SETTINGS, booking: me })
    expect(free).not.toContain('107') // 13:00–14:40 與 11:30–13:10 重疊
    expect(free).not.toContain('202') // 團體 12:30 梯次重疊
    expect(free).toContain('101')     // 晚餐不重疊
  })
  it('公休日：一張都不能選', () => {
    const me = B('me', '11:30', 4)
    const settings = { ...SETTINGS, closures: { ...SETTINGS.closures, closedDates: [DATE] } }
    expect(assignableTables({ tables: TABLES, bookings: [me], date: DATE, seating: seat('lunch1'), settings, booking: me }).free).toEqual([])
  })
})

describe('pickTableError／evaluatePick：點桌與確認的防呆', () => {
  const me = B('林老師', '11:30', 11)
  const ctx = { tables: TABLES, date: DATE, settings: SETTINGS }
  const free = ['101', '105', '106', '201']

  it('撞桌、停用、時間重疊、跨樓層各有明確訊息', () => {
    expect(pickTableError({ ...ctx, number: '102', free, byTable: { 102: { kind: 'walkin' } } })).toMatch(/已被佔用/)
    const out = TABLES.map(t => t.number === '113' ? { ...t, outage: { from: DATE, to: '', reason: '' } } : t)
    expect(pickTableError({ ...ctx, tables: out, number: '113', free })).toMatch(/停用\/維修/)
    expect(pickTableError({ ...ctx, number: '107', free })).toMatch(/時間重疊/)
    expect(pickTableError({ ...ctx, number: '201', picked: ['101'], free })).toMatch(/同一樓層/)
    expect(pickTableError({ ...ctx, number: '105', picked: ['101'], free })).toBeNull()
  })
  it('公休日點桌也擋', () => {
    const settings = { ...SETTINGS, closures: { ...SETTINGS.closures, closedDates: [DATE] } }
    expect(pickTableError({ ...ctx, settings, number: '101', free })).toMatch(/公休/)
  })
  it('11 人：4 人桌＋6 人桌＝10 席，擠一擠上限 12 → 可確認、標超坐 1 位', () => {
    const ev = evaluatePick({ ...ctx, booking: me, picked: ['105', '101'], free })
    expect(ev).toMatchObject({ ok: true, seats: 10, maxSeats: 12, need: 11, squeezed: true, short: 0 })
  })
  it('席數擠一擠也不夠 → 擋', () => {
    const ev = evaluatePick({ ...ctx, booking: me, picked: ['105', '106'], free })
    expect(ev.ok).toBe(false)
    expect(ev.error).toMatch(/還差 1 位/)
  })
  it('確認前重驗：選的桌已不在可選集合（另一台裝置配走）→ 擋', () => {
    expect(evaluatePick({ ...ctx, booking: me, picked: ['105', '102'], free }).error).toMatch(/已不可用/)
  })
  it('跨樓層、公休、已到、未選桌都擋', () => {
    expect(evaluatePick({ ...ctx, booking: me, picked: ['101', '201'], free: ['101', '201'] }).error).toMatch(/同一樓層/)
    const closed = { ...SETTINGS, closures: { ...SETTINGS.closures, closedDates: [DATE] } }
    expect(evaluatePick({ ...ctx, settings: closed, booking: me, picked: ['101'], free }).error).toMatch(/公休/)
    expect(evaluatePick({ ...ctx, booking: { ...me, status: 'arrived' }, picked: ['101'], free }).ok).toBe(false)
    expect(evaluatePick({ ...ctx, booking: me, picked: [], free }).error).toMatch(/點地圖/)
  })
  it('剛好夠坐不標超坐', () => {
    const ev = evaluatePick({ ...ctx, booking: B('x', '11:30', 10), picked: ['105', '101'], free })
    expect(ev).toMatchObject({ ok: true, squeezed: false })
  })
})

describe('suggestComboFromPool（suggestTableCombo 的純函式核心）', () => {
  it('只從給定桌池挑；原席數夠優先，不夠才擠一擠', () => {
    expect(suggestComboFromPool([T('101', 6), T('105', 4), T('106', 4)], 4)).toMatchObject({ tableNumbers: ['105'], enough: true, squeezed: false })
    const s = suggestComboFromPool([T('101', 6), T('105', 4)], 11)
    expect(s).toMatchObject({ enough: true, squeezed: true, seats: 10, maxSeats: 12 })
    expect([...s.tableNumbers].sort()).toEqual(['101', '105'])
  })
  it('空桌池 → 不夠', () => {
    expect(suggestComboFromPool([], 4)).toMatchObject({ enough: false, tableNumbers: [] })
  })
})

describe('heldTableNumbers：今天已在現場鎖給本筆的桌（這裡不可改桌／取消配桌）', () => {
  it('reserved／dining 且 currentBookingId＝本筆才算；別人持有或空桌＝只是預配', () => {
    const b = B('甲', '11:00', 8, { assignedTableId: '101', extraTableIds: ['102'] })
    expect(heldTableNumbers(b, [T('101', 6, '1F', { status: 'reserved', currentBookingId: '甲' }), T('102', 6, '1F', { status: 'vacant' })])).toEqual(['101'])
    expect(heldTableNumbers(b, [T('101', 6, '1F', { status: 'dining', currentBookingId: '乙' }), T('102', 6)])).toEqual([])
    expect(heldTableNumbers(B('丙', '11:00', 2), TABLES)).toEqual([])
    expect(heldTableNumbers(null, TABLES)).toEqual([])
  })
})

describe('今天的配桌：鎖桌型只能選此刻空桌、佔用區間起點 min(現在, 時段)', () => {
  // DATE 當天 11:45：11:30 的訂位已過時段（lockKindFor＝hold）
  const NOW = new Date(2026, 10, 2, 11, 45)
  it('hold：用餐中／待清／別筆鎖著的桌都不能選；本筆自己鎖著的可選', () => {
    const me = B('me', '11:30', 4)
    const tables = TABLES.map(t => ({
      ...t,
      status: t.number === '105' ? 'dining' : t.number === '106' ? 'cleaning' : t.number === '107' ? 'reserved' : t.number === '113' ? 'reserved' : 'vacant',
      currentBookingId: t.number === '107' ? 'other' : t.number === '113' ? 'me' : null,
    }))
    const { free } = assignableTables({ tables, bookings: [me], date: DATE, seating: seat('lunch1'), settings: SETTINGS, booking: me, lockKind: 'hold', now: NOW })
    expect(free).not.toContain('105')
    expect(free).not.toContain('106')
    expect(free).not.toContain('107')
    expect(free).toContain('113')
    expect(free).toContain('101')
    expect(pickTableError({ number: '105', free, tables, date: DATE, settings: SETTINGS, lockKind: 'hold', bookingId: 'me' })).toMatch(/此刻不是空桌（用餐中）/)
    // 預配型（未來日口徑）不看此刻桌況
    expect(assignableTables({ tables, bookings: [me], date: DATE, seating: seat('lunch1'), settings: SETTINGS, booking: me }).free).toContain('105')
  })
  it('hold 的區間從「現在」起算：11:00 的遲到客在 11:45 指派，會撞到 13:00 的預配（preassign 區間 11:00–12:40 不會）', () => {
    const me = B('me', '11:00', 4)
    const bookings = [me, B('o', '13:00', 2, { assignedTableId: '107' })]
    const hold = assignableTables({ tables: TABLES, bookings, date: DATE, seating: seat('lunch1'), settings: SETTINGS, booking: me, lockKind: 'hold', now: NOW })
    const pre = assignableTables({ tables: TABLES, bookings, date: DATE, seating: seat('lunch1'), settings: SETTINGS, booking: me, lockKind: 'preassign', now: NOW })
    expect(hold.free).not.toContain('107') // [11:00, 11:45+100) 與 13:00 重疊
    expect(pre.free).toContain('107')      // [11:00, 12:40) 不重疊
  })
  it('liveAllowed（現場口徑的可選桌）取交集，點到被排除的桌有原因', () => {
    const me = B('me', '18:00', 2)
    const { free } = assignableTables({ tables: TABLES, bookings: [me], date: DATE, seating: seat('dinner1'), settings: SETTINGS, booking: me, liveAllowed: ['101', '102'] })
    expect(free.sort()).toEqual(['101', '102'])
    expect(pickTableError({ number: '105', free, tables: TABLES, date: DATE, settings: SETTINGS, liveAllowed: ['101', '102'] })).toMatch(/目前有人使用/)
  })
})

describe('undoUnassignBlocker：取消配桌的復原前重驗', () => {
  it('已取消／No-show／到店／改到別天／已重新配桌／不存在 → 擋；仍待到同一天未配桌 → 放行', () => {
    expect(undoUnassignBlocker(B('a', '11:00', 2, { status: 'cancelled' }), DATE)).toMatch(/已取消/)
    expect(undoUnassignBlocker(B('a', '11:00', 2, { status: 'noshow' }), DATE)).toMatch(/No-show/)
    expect(undoUnassignBlocker(B('a', '11:00', 2, { status: 'arrived' }), DATE)).toMatch(/已到店/)
    expect(undoUnassignBlocker({ ...B('a', '11:00', 2), date: '2026-11-05' }, DATE)).toMatch(/已改到 2026-11-05/)
    expect(undoUnassignBlocker(B('a', '11:00', 2, { assignedTableId: '101' }), DATE)).toMatch(/新配桌/)
    expect(undoUnassignBlocker(null, DATE)).toMatch(/不存在/)
    expect(undoUnassignBlocker(B('a', '11:00', 2), DATE)).toBeNull()
    expect(undoUnassignBlocker(B('a', '11:00', 2, { status: 'pending' }), DATE)).toBeNull()
  })
})
