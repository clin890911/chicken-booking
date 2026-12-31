import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { normalizeOnlineGuardSettings } from '../../functions/lib/onlineGuards'
import { guestPolicy } from '../../functions/lib/guestReliability'
import { normalizeWeekdayLastSlot, isAfterWeekdayLastSlot, lastBookableSlotFor } from '../../src/utils/weeklyClosures'
import { isSlotClosed, calcSlotCapacity } from '../../src/utils/capacity'
import { getSettings, normalizeSettingsShape } from '../../src/services/settingsService'

// 店主需求（2026-12）：平日（週一～週五）最後訂位到 18:30，週六、日照營業結束時間。
// 2026-12-28 是週一、2027-01-01 是週五、2027-01-02 是週六、2027-01-03 是週日。
const MON = '2026-12-28'
const FRI = '2027-01-01'
const SAT = '2027-01-02'
const SUN = '2027-01-03'

// 從 functions/index.js 原始碼抽出真的後端函式（不初始化 Firebase），與既有 settingsGuard 測試同法。
const source = readFileSync('functions/index.js', 'utf8')
const extract = name => {
  const start = source.indexOf('function ' + name + '(')
  if (start < 0) throw Error('missing ' + name)
  return source.slice(start, source.indexOf('\n}', start) + 2)
}
const server = new Function(
  'normalizeFloorPlanServer', 'normalizeSeatingsServer', 'normalizeClosuresServer', 'normalizeOnlineGuardSettings', 'guestPolicy',
  'DEFAULT_DINING_DURATION_MIN', 'DEFAULT_CLEANUP_BUFFER_MIN', 'DEFAULT_LINE_LOGIN_START_ENDPOINT',
  'DEFAULT_STORE_PHONE', 'DEFAULT_STORE_ADDRESS', 'DEFAULT_STORE_MAP_URL', 'DEFAULT_STORE_LATITUDE', 'DEFAULT_STORE_LONGITUDE',
  ['toMinutes', 'seatingForSlotServer', 'closureDayOfWeekServer', 'effectiveClosedSeatingsServer', 'isSlotClosedServer', 'normalizeStoreSettings']
    .map(extract).join('\n') + '\nreturn { isSlotClosedServer, normalizeStoreSettings }',
)(x => x ?? null, x => x ?? [], x => x ?? { closedDates: [], closedSlots: {}, closedSeatings: {} }, normalizeOnlineGuardSettings, guestPolicy,
  90, 10, '', '', '', '', '', '')

const SEATINGS = [{ id: 'dinner1', name: '晚餐第一批', start: '17:00', end: '19:30' }]
const base = { closeTime: '19:00', seatings: SEATINGS, closures: { closedDates: [], closedSlots: {}, closedSeatings: {} } }

describe('平日最後訂位時間：正規化（前後端同口徑）', () => {
  it('雲端沒有這個 key → 預設 18:30；空字串＝不設限；亂填＝不設限；補零', () => {
    for (const [input, want] of [[undefined, '18:30'], [null, '18:30'], ['', ''], ['abc', ''], ['25:00', ''], ['8:30', '08:30'], ['18:00', '18:00']]) {
      expect(normalizeWeekdayLastSlot(input), String(input)).toBe(want)
      const raw = input === undefined ? {} : { weekdayLastSlot: input }
      expect(server.normalizeStoreSettings(raw).weekdayLastSlot, String(input)).toBe(want)
    }
  })
  it('前端 getSettings 預設 18:30，且雲端明確存 \'\' 時保留不設限（不被預設蓋回）', () => {
    localStorage.clear()
    expect(getSettings().weekdayLastSlot).toBe('18:30')
    expect(normalizeSettingsShape({ weekdayLastSlot: '' }).weekdayLastSlot).toBe('')
  })
})

describe('平日最後訂位時間：哪些時段對線上客人關閉', () => {
  const s = { ...base, weekdayLastSlot: '18:30' }
  it('週一～週五 18:30 可訂、19:00 關閉；週六、日 19:00 照常可訂', () => {
    for (const d of [MON, FRI]) {
      expect(isSlotClosed(s, d, '18:30'), d).toBe(false)
      expect(isSlotClosed(s, d, '19:00'), d).toBe(true)
      expect(isAfterWeekdayLastSlot(s, d, '19:00'), d).toBe(true)
    }
    for (const d of [SAT, SUN]) expect(isSlotClosed(s, d, '19:00'), d).toBe(false)
  })
  it('不設限（\'\'）時平日 19:00 也照常可訂', () => {
    expect(isSlotClosed({ ...base, weekdayLastSlot: '' }, MON, '19:00')).toBe(false)
  })
  it('前端 isSlotClosed 與後端 isSlotClosedServer 逐格一致', () => {
    const slots = ['11:00', '12:00', '17:00', '18:00', '18:30', '19:00']
    for (const cfg of [s, { ...base, weekdayLastSlot: '' }, { ...base, weekdayLastSlot: '17:00' }]) {
      for (const d of [MON, FRI, SAT, SUN]) for (const t of slots) {
        expect(isSlotClosed(cfg, d, t), `${cfg.weekdayLastSlot}|${d}|${t}`).toBe(server.isSlotClosedServer(cfg, d, t))
      }
    }
  })
  it('只停線上：員工訂位（ignoreOnlineClosure）平日 19:00 仍看得到實際剩餘', () => {
    const tables = [{ number: '101', capacity: 4, enabled: true }]
    expect(calcSlotCapacity(tables, [], MON, '19:00', s)).toBe(0)
    expect(calcSlotCapacity(tables, [], MON, '19:00', s, [], { ignoreOnlineClosure: true })).toBe(4)
  })
  it('lastBookableSlotFor：平日回 18:30、假日回 closeTime；最後訂位晚於結束時間時取結束時間', () => {
    expect(lastBookableSlotFor(s, MON)).toBe('18:30')
    expect(lastBookableSlotFor(s, SAT)).toBe('19:00')
    expect(lastBookableSlotFor({ ...s, weekdayLastSlot: '20:00' }, MON)).toBe('19:00')
    expect(lastBookableSlotFor({ ...s, weekdayLastSlot: '' }, MON)).toBe('19:00')
  })
})
