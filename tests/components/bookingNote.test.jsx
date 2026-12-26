import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import BookingNote, { NoteMark, noteTextOf } from '../../src/components/booking/BookingNote'

describe('訂位備註：有就直接顯示、沒有就不佔位置', () => {
  it('讀得到物件與舊版字串兩種格式，去掉頭尾空白', () => {
    expect(noteTextOf({ notes: { text: ' 靠窗 ' } })).toBe('靠窗')
    expect(noteTextOf({ notes: '靠窗' })).toBe('靠窗')
    expect([null, {}, { notes: null }, { notes: { pet: true } }, { notes: { text: '  ' } }].map(noteTextOf)).toEqual(['', '', '', '', ''])
  })
  it('有備註 → 顯示全文文字；沒有 → 什麼都不渲染', () => {
    expect(renderToStaticMarkup(<BookingNote booking={{ notes: { text: '對蝦過敏' } }} />)).toContain('對蝦過敏')
    expect(renderToStaticMarkup(<BookingNote booking={{ notes: { child: true, text: '' } }} />)).toBe('')
    expect(renderToStaticMarkup(<BookingNote booking={null} />)).toBe('')
    expect(renderToStaticMarkup(<NoteMark booking={{ notes: {} }} />)).toBe('')
    expect(renderToStaticMarkup(<NoteMark booking={{ notes: { text: '靠窗' } }} />)).toContain('備註')
  })
})
