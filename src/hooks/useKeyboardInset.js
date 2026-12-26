import { useLayoutEffect, useRef, useState } from 'react'
import { revealInScroller } from '../utils/revealInScroller'

// iPad／iPhone Safari 的螢幕鍵盤是「蓋上來」：100dvh 不會縮，只有 visualViewport 變矮。
// 一面式版面釘在底部的按鈕因此整顆躲在鍵盤後面（2026-12 Barry：登記過幾天的訂位時常找不到按鈕）。
// 回傳 ref 元素底部被鍵盤蓋住幾 px（沒蓋到＝0）；呼叫端把它當成該元素的 padding-bottom，按鈕就浮到鍵盤上方。
// 量測對象的外框高度不可隨這個 padding 改變（flex-1＋min-h-0 或 fixed inset-0），否則會自我回饋。
// 元素本身會隨內容變高時（手機整頁捲的表單）→ 用 within 指定外層捲動區當量測對象。
// reveal(el)：把正在輸入的欄位帶回看得到的地方；有釘底列蓋在捲動區上的畫面要自己傳，才避得開。
const MIN_KEYBOARD = 80 // 可視區矮不到這麼多的是工具列伸縮、外接鍵盤的快捷列，不動版面
const TURN_MS = 2000 // 轉向後這段時間內的可視區變動都算同一次轉向（iPad 鍵盤比版面晚 0.5～1 秒才換到新高度）
const TURN_SETTLE_MS = 200 // 最後一次變動後等這麼久才捲，避免量到半路的版面

// 門檻看「鍵盤有多高」、不看「蓋住多少」：手機內容區下面還有導覽列，Safari 把畫面往上推時只會蓋到一小截，
// 若拿蓋住的量去比門檻，那一小截就不避讓、按鈕又被蓋住。
export function isKeyboardOpen(vv, layoutHeight) {
  if (!vv || (vv.scale || 1) > 1.05) return false // 雙指放大也會讓 visualViewport 變矮，那不是鍵盤
  return layoutHeight - vv.height >= MIN_KEYBOARD
}

// 可視區頂端，跟 getBoundingClientRect 同一座標。不直接用 offsetTop：iPad 轉向時 Safari 會把整頁捲 N px、
// 又同時回報 offsetTop＝N，而 rect 已經扣過 N → 重複計算，確認鈕低 N px、躲到鍵盤後面（2026-12 模擬器實測）。
const visibleTop = (vv) => (Number.isFinite(vv.pageTop) ? vv.pageTop - window.scrollY : vv.offsetTop)

export function keyboardOverlap(rectBottom, vv, layoutHeight) {
  if (!isKeyboardOpen(vv, layoutHeight)) return 0
  return Math.max(0, Math.round(rectBottom - (visibleTop(vv) + vv.height)))
}

const layoutHeightNow = () => Math.max(window.innerHeight, document.documentElement.clientHeight)

export function useKeyboardInset(ref, { active = true, within = null, viewport = false, reveal = revealInScroller } = {}) {
  const [inset, setInset] = useState(0)
  const [open, setOpen] = useState(false)
  const revealRef = useRef(reveal)
  revealRef.current = reveal
  const showRef = useRef(null) // 鍵盤開著時＝「把輸入中的欄位捲回來」；關著＝null
  useLayoutEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null
    if (!vv || !active) { setInset(0); setOpen(false); return undefined }
    const measure = () => {
      const el = (within && ref.current?.closest(within)) || ref.current
      const layoutHeight = layoutHeightNow()
      setOpen(!!el && isKeyboardOpen(vv, layoutHeight))
      setInset(el ? keyboardOverlap(viewport ? layoutHeight : el.getBoundingClientRect().bottom, vv, layoutHeight) : 0)
    }
    // 鍵盤開著時轉向：橫放可視區矮很多，原本看得到的欄位會被確認列蓋住 → 版面穩定後捲回來一次。
    let width = document.documentElement.clientWidth
    let turnUntil = 0
    let timer = 0
    const afterTurn = () => {
      const w = document.documentElement.clientWidth
      if (w !== width) { width = w; turnUntil = Date.now() + TURN_MS } // 鍵盤開關、候選字列伸縮只動高度，不算
      if (Date.now() >= turnUntil) return
      clearTimeout(timer)
      timer = setTimeout(() => showRef.current?.(), TURN_SETTLE_MS)
    }
    const onViewport = () => { measure(); afterTurn() }
    const stop = () => { turnUntil = 0; clearTimeout(timer) } // 手指開始捲就停，不跟使用者搶畫面
    measure()
    vv.addEventListener('resize', onViewport)
    vv.addEventListener('scroll', onViewport)
    window.addEventListener('resize', afterTurn)
    window.addEventListener('touchmove', stop, { passive: true })
    return () => {
      stop()
      vv.removeEventListener('resize', onViewport)
      vv.removeEventListener('scroll', onViewport)
      window.removeEventListener('resize', afterTurn)
      window.removeEventListener('touchmove', stop)
    }
  }, [ref, active, within, viewport])
  // 把輸入中的欄位捲回看得到的地方，只在四個時機：鍵盤打開、換到下一欄、正在打字（填齊時確認鈕會變兩行、蓋到欄位）、轉向（見上）。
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
    showRef.current = show
    root.addEventListener('focusin', show)
    root.addEventListener('input', show)
    return () => {
      cancelAnimationFrame(id)
      showRef.current = null
      root.removeEventListener('focusin', show)
      root.removeEventListener('input', show)
    }
  }, [open, ref])
  return inset
}

// 客人頁整頁捲動，操作列貼在視窗下緣。只在鍵盤開啟或換欄位時讓出操作列的高度。
export function useGuestActions(active = true) {
  const root = useRef(null)
  const actions = useRef(null)
  const inset = useKeyboardInset(root, {
    active, viewport: true,
    reveal(el) {
      const bar = actions.current
      if (!bar) return
      const rect = el.getBoundingClientRect()
      const top = visibleTop(window.visualViewport) + 72
      const bottom = bar.getBoundingClientRect().top - 8
      const delta = Math.min(rect.top - top, Math.max(0, rect.bottom - bottom))
      if (delta) window.scrollBy(0, delta)
    },
  })
  return { root, actions, inset }
}
