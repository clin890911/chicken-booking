import { useLayoutEffect, useRef, useState } from 'react'
import { revealInScroller } from '../utils/revealInScroller'

// iPad／iPhone Safari 的螢幕鍵盤是「蓋上來」：100dvh 不會縮，只有 visualViewport 變矮。
// 一面式版面釘在底部的按鈕因此整顆躲在鍵盤後面（2026-12 Barry：登記過幾天的訂位時常找不到按鈕）。
// 回傳 ref 元素底部被鍵盤蓋住幾 px（沒蓋到＝0）；呼叫端把它當成該元素的 padding-bottom，按鈕就浮到鍵盤上方。
// 量測對象的外框高度不可隨這個 padding 改變（flex-1＋min-h-0 或 fixed inset-0），否則會自我回饋。
// 元素本身會隨內容變高時（手機整頁捲的表單）→ 用 within 指定外層捲動區當量測對象。
// reveal(el)：把正在輸入的欄位帶回看得到的地方；有釘底列蓋在捲動區上的畫面要自己傳，才避得開。
const MIN_KEYBOARD = 80 // 比這小的是工具列伸縮、外接鍵盤的快捷列，不動版面

export function keyboardOverlap(rectBottom, vv) {
  if (!vv || (vv.scale || 1) > 1.05) return 0 // 雙指放大也會讓 visualViewport 變矮，那不是鍵盤
  const overlap = Math.round(rectBottom - (vv.offsetTop + vv.height))
  return overlap >= MIN_KEYBOARD ? overlap : 0
}

export function useKeyboardInset(ref, { active = true, within = null, reveal = revealInScroller } = {}) {
  const [inset, setInset] = useState(0)
  const revealRef = useRef(reveal)
  revealRef.current = reveal
  useLayoutEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null
    if (!vv || !active) { setInset(0); return undefined }
    const measure = () => {
      const el = (within && ref.current?.closest(within)) || ref.current
      setInset(el ? keyboardOverlap(el.getBoundingClientRect().bottom, vv) : 0)
    }
    measure()
    vv.addEventListener('resize', measure)
    vv.addEventListener('scroll', measure)
    return () => {
      vv.removeEventListener('resize', measure)
      vv.removeEventListener('scroll', measure)
    }
  }, [ref, active, within])
  // 捲動區變矮、或鍵盤開著直接換到下一欄 → 正在輸入的欄位可能在看不到的地方，捲回來
  useLayoutEffect(() => {
    const root = ref.current
    if (!inset || !root) return undefined
    let id = 0
    const show = () => {
      cancelAnimationFrame(id)
      id = requestAnimationFrame(() => {
        const el = document.activeElement
        if (el && el !== root && root.contains(el) && el.matches('input, textarea, select')) revealRef.current(el)
      })
    }
    show()
    root.addEventListener('focusin', show)
    return () => { cancelAnimationFrame(id); root.removeEventListener('focusin', show) }
  }, [inset, ref])
  return inset
}
