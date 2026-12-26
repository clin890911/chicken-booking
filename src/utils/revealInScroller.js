// 把元素捲進「它自己的捲動區」可視範圍；已經看得到就不動。
// 不用 scrollIntoView：它會連外層（含 overflow:hidden 的一面式外殼、水平方向）一起捲，整頁會被推歪。
// clear／clearTop：捲動區底部／頂端被釘住的列蓋住的高度（手機的確認列與子分頁列是 sticky，疊在捲動區上面）。
export function revealInScroller(el, { clear = 0, clearTop = 0, smooth = false } = {}) {
  let box = el?.parentElement
  while (box) {
    const oy = window.getComputedStyle(box).overflowY
    if ((oy === 'auto' || oy === 'scroll') && box.scrollHeight > box.clientHeight) break
    box = box.parentElement
  }
  if (!box) return
  const r = el.getBoundingClientRect()
  const b = box.getBoundingClientRect()
  const above = r.top - (b.top + clearTop) - 8
  const below = r.bottom - (b.bottom - clear) + 8
  // 超出下緣 → 往下捲，但不可把元素上緣捲出去；超出上緣 → 往上捲
  const delta = below > 0 ? Math.min(below, above) : Math.min(0, above)
  if (delta) box.scrollBy?.({ top: delta, behavior: smooth ? 'smooth' : 'auto' })
}
