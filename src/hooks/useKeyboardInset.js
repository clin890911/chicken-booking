import { useLayoutEffect, useRef, useState } from 'react'
import { revealInScroller } from '../utils/revealInScroller'

// iPad／iPhone Safari 的螢幕鍵盤是「蓋上來」：100dvh 不會縮，只有 visualViewport 變矮。
// 一面式版面釘在底部的按鈕因此整顆躲在鍵盤後面（2026-12 Barry：登記過幾天的訂位時常找不到按鈕）。
// 回傳 ref 元素底部被鍵盤蓋住幾 px（沒蓋到＝0）；呼叫端把它當成該元素的 padding-bottom，按鈕就浮到鍵盤上方。
// 量測對象的外框高度不可隨這個 padding 改變（flex-1＋min-h-0 或 fixed inset-0），否則會自我回饋。
// 元素本身會隨內容變高時（手機整頁捲的表單）→ 用 within 指定外層捲動區當量測對象。
// reveal(el)：把正在輸入的欄位帶回看得到的地方；有釘底列蓋在捲動區上的畫面要自己傳，才避得開。
const MIN_KEYBOARD = 80 // 可視區矮不到這麼多的是工具列伸縮、外接鍵盤的快捷列，不動版面

// 門檻看「鍵盤有多高」、不看「蓋住多少」：手機內容區下面還有導覽列，Safari 把畫面往上推時只會蓋到一小截，
// 若拿蓋住的量去比門檻，那一小截就不避讓、按鈕又被蓋住。
export function isKeyboardOpen(vv, layoutHeight) {
  if (!vv || (vv.scale || 1) > 1.05) return false // 雙指放大也會讓 visualViewport 變矮，那不是鍵盤
  return layoutHeight - vv.height >= MIN_KEYBOARD
}

export function keyboardOverlap(rectBottom, vv, layoutHeight) {
  if (!isKeyboardOpen(vv, layoutHeight)) return 0
  return Math.max(0, Math.round(rectBottom - (vv.offsetTop + vv.height)))
}

const layoutHeightNow = () => Math.max(window.innerHeight, document.documentElement.clientHeight)

export function useKeyboardInset(ref, { active = true, within = null, reveal = revealInScroller } = {}) {
  const [inset, setInset] = useState(0)
  const [open, setOpen] = useState(false)
  const revealRef = useRef(reveal)
  revealRef.current = reveal
  useLayoutEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null
    if (!vv || !active) { setInset(0); setOpen(false); return undefined }
    const measure = () => {
      const el = (within && ref.current?.closest(within)) || ref.current
      const layoutHeight = layoutHeightNow()
      setOpen(!!el && isKeyboardOpen(vv, layoutHeight))
      setInset(el ? keyboardOverlap(el.getBoundingClientRect().bottom, vv, layoutHeight) : 0)
    }
    measure()
    vv.addEventListener('resize', measure)
    vv.addEventListener('scroll', measure)
    return () => {
      vv.removeEventListener('resize', measure)
      vv.removeEventListener('scroll', measure)
    }
  }, [ref, active, within])
  // 把輸入中的欄位捲回看得到的地方，只在三個時機：鍵盤打開、換到下一欄、正在打字（填齊時確認鈕會變兩行、蓋到欄位）。
  // 不可跟著 inset 變動做：手指捲動時 Safari 會平移可視區、inset 一直變，那樣會把使用者捲走的畫面搶回來。
  useLayoutEffect(() => {
    const root = ref.current
    if (!open || !root) return undefined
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
    root.addEventListener('input', show)
    return () => {
      cancelAnimationFrame(id)
      root.removeEventListener('focusin', show)
      root.removeEventListener('input', show)
    }
  }, [open, ref])
  return inset
}
