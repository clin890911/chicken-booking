import { describe, it, expect } from 'vitest'
import { keyboardOverlap } from '../../src/hooks/useKeyboardInset'

describe('keyboardOverlap：螢幕鍵盤蓋住元素底部幾 px', () => {
  it('鍵盤打開 → 元素底部到可視區底部的距離', () => {
    expect(keyboardOverlap(734, { height: 356, offsetTop: 0, scale: 1 })).toBe(378)
  })
  it('Safari 把畫面往上推（offsetTop）→ 只算還被蓋住的部分', () => {
    expect(keyboardOverlap(734, { height: 356, offsetTop: 200, scale: 1 })).toBe(178)
  })
  it('沒有鍵盤、工具列小幅伸縮、雙指放大、不支援 visualViewport → 0', () => {
    expect(keyboardOverlap(734, { height: 746, offsetTop: 0, scale: 1 })).toBe(0)
    expect(keyboardOverlap(734, { height: 680, offsetTop: 0, scale: 1 })).toBe(0)
    expect(keyboardOverlap(734, { height: 373, offsetTop: 0, scale: 2 })).toBe(0)
    expect(keyboardOverlap(734, undefined)).toBe(0)
  })
})
