import { useLayoutEffect, useState } from 'react'
import { revealInScroller } from '../utils/revealInScroller'

// iPad／iPhone Safari 的螢幕鍵盤是「蓋上來」：100dvh 不會縮，只有 visualViewport 變矮。
// 一面式版面釘在底部的按鈕因此整顆躲在鍵盤後面（2026-12 Barry：登記過幾天的訂位時常找不到按鈕）。
// 回傳 ref 元素底部被鍵盤蓋住幾 px（沒蓋到＝0）；呼叫端把它當成該元素的 padding-bottom，按鈕就浮到鍵盤上方。
// 元素的外框高度不可隨這個 padding 改變（flex-1＋min-h-0 或 fixed inset-0），否則量測會自我回饋。
const MIN_KEYBOARD = 80 // 比這小的是工具列伸縮、外接鍵盤的快捷列，不動版面

export function keyboardOverlap(rectBottom, vv) {
  if (!vv || (vv.scale || 1) > 1.05) return 0 // 雙指放大也會讓 visualViewport 變矮，那不是鍵盤
  const overlap = Math.round(rectBottom - (vv.offsetTop + vv.height))
  return overlap >= MIN_KEYBOARD ? overlap : 0
}

export function useKeyboardInset(ref, active = true) {
  const [inset, setInset] = useState(0)
  useLayoutEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null
    if (!vv || !active) { setInset(0); return undefined }
    const measure = () => {
      const el = ref.current
      setInset(el ? keyboardOverlap(el.getBoundingClientRect().bottom, vv) : 0)
    }
    measure()
    vv.addEventListener('resize', measure)
    vv.addEventListener('scroll', measure)
    return () => {
      vv.removeEventListener('resize', measure)
      vv.removeEventListener('scroll', measure)
    }
  }, [ref, active])
  // 捲動區變矮後，正在輸入的欄位可能被擠出去 → 捲回看得到的地方
  useLayoutEffect(() => {
    const el = document.activeElement
    if (inset && el && ref.current?.contains(el)) revealInScroller(el)
  }, [inset, ref])
  return inset
}
