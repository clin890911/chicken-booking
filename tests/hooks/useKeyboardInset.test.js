import { describe, it, expect } from 'vitest'
import { isKeyboardOpen, keyboardOverlap } from '../../src/hooks/useKeyboardInset'

describe('keyboardOverlap：螢幕鍵盤蓋住元素底部幾 px', () => {
  it('鍵盤打開 → 元素底部到可視區底部的距離', () => {
    expect(keyboardOverlap(734, { height: 356, offsetTop: 0, scale: 1 }, 746)).toBe(378)
  })
  it('Safari 把畫面往上推（offsetTop）→ 只算還被蓋住的部分，剩一小截也要避讓', () => {
    expect(keyboardOverlap(734, { height: 356, offsetTop: 200, scale: 1 }, 746)).toBe(178)
    expect(keyboardOverlap(588, { height: 364, offsetTop: 150, scale: 1 }, 664)).toBe(74)
    expect(keyboardOverlap(588, { height: 364, offsetTop: 300, scale: 1 }, 664)).toBe(0)
  })
  it('沒有鍵盤、工具列小幅伸縮、雙指放大、不支援 visualViewport → 0', () => {
    for (const vv of [{ height: 746, offsetTop: 0, scale: 1 }, { height: 680, offsetTop: 0, scale: 1 }, { height: 373, offsetTop: 0, scale: 2 }, undefined]) {
      expect(isKeyboardOpen(vv, 746)).toBe(false)
      expect(keyboardOverlap(734, vv, 746)).toBe(0)
    }
  })
})
