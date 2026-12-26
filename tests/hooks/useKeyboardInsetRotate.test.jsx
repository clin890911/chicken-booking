// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { useKeyboardInset } from '../../src/hooks/useKeyboardInset'

let vv, width
const setLayout = (w, h, vvHeight) => {
  width = w
  window.innerHeight = h
  vv.height = vvHeight
}
const fire = (type = 'resize') => act(() => { vv.dispatchEvent(new Event(type)) })
// 分小步推進：每步之間讓 React 套用狀態，跟真實時間軸一樣
const wait = (ms) => { for (let t = 0; t < ms; t += 50) act(() => { vi.advanceTimersByTime(50) }) }

function Form({ reveal }) {
  const ref = useRef(null)
  const inset = useKeyboardInset(ref, { reveal })
  return <div ref={ref} data-inset={inset}><input aria-label="姓名" /></div>
}

describe('useKeyboardInset：鍵盤開著時轉向', () => {
  const original = { vv: window.visualViewport, h: window.innerHeight }
  let reveal, input, root, host
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'Date', 'performance'] })
    vv = Object.assign(new EventTarget(), { height: 0, offsetTop: 0, scale: 1 })
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true })
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockImplementation(() => width)
    setLayout(820, 1032, 1032)
    reveal = vi.fn()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    act(() => root.render(<Form reveal={reveal} />))
    input = host.querySelector('input')
    act(() => input.focus())
    host.firstChild.getBoundingClientRect = () => ({ bottom: window.innerHeight })
    setLayout(820, 1032, 650) // 直放、鍵盤打開
    fire()
    wait(1500)
    reveal.mockClear()
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.restoreAllMocks()
    vi.useRealTimers()
    Object.defineProperty(window, 'visualViewport', { value: original.vv, configurable: true })
    window.innerHeight = original.h
  })

  it('轉成橫放 → 版面穩定後把輸入中的欄位捲回來', () => {
    setLayout(1180, 690, 270)
    fire()
    wait(600) // 高度一次到位就不必等滿觀察期
    expect(reveal).toHaveBeenCalledWith(input)
  })

  it('轉向途中鍵盤先收再開 → 穩定後仍會捲回來', () => {
    setLayout(1180, 690, 690)
    fire()
    wait(100)
    setLayout(1180, 690, 400)
    fire()
    wait(50)
    reveal.mockClear()
    setLayout(1180, 690, 270) // 鍵盤動畫的最後一步
    fire()
    wait(2500)
    expect(reveal).toHaveBeenCalledWith(input)
  })

  it('iPad 實測順序：版面先換向、鍵盤 0.8 秒後才換到新高度 → 以最後的高度讓位並捲回來', () => {
    host.firstChild.getBoundingClientRect = () => ({ bottom: 676 })
    setLayout(1180, 688, 650)
    act(() => { window.dispatchEvent(new Event('resize')) })
    wait(800)
    expect(host.firstChild.dataset.inset).toBe('382') // 還是直放的舊高度時不重算，確認列不亂跳
    reveal.mockClear()
    vv.height = 266
    fire()
    wait(500)
    expect(host.firstChild.dataset.inset).toBe('410')
    expect(reveal).toHaveBeenCalledWith(input)
  })

  it('轉向後手指開始捲動 → 不再捲回來', () => {
    setLayout(1180, 690, 270)
    fire()
    act(() => { window.dispatchEvent(new Event('touchmove')) })
    wait(2500)
    expect(reveal).not.toHaveBeenCalled()
  })

  it('沒有轉向：手指捲動、鍵盤候選字列伸縮都不可把畫面搶回去', () => {
    fire('scroll')
    vv.height = 610
    fire()
    wait(1500)
    expect(reveal).not.toHaveBeenCalled()
  })

  it('轉向後過一陣子，手指捲動不會再搶畫面', () => {
    setLayout(1180, 690, 270)
    fire()
    wait(2500)
    reveal.mockClear()
    fire('scroll')
    vv.height = 250
    fire()
    wait(1500)
    expect(reveal).not.toHaveBeenCalled()
  })
})
