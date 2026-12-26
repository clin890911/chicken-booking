import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'

// 客人端首頁廣告輪播：改讀後端公開設定的 heroBanners，本機 settings 只作後備。

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const ASSET = 'https://asia-east1-demo.cloudfunctions.net/siteAsset?id=' + 'a'.repeat(64)
const bookingCtx = { settings: {} }
const guestGetAvailability = vi.fn()
vi.mock('../../src/contexts/BookingContext', () => ({ useBooking: () => bookingCtx }))
vi.mock('../../src/services/cloudDataService', () => ({ guestGetAvailability: (...a) => guestGetAvailability(...a) }))

const mod = await import('../../src/pages/HomePage')
const HomePage = mod.default
const { pickHeroBanners } = mod

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })

describe('HomePage 廣告輪播讀公開設定', () => {
  let container, root
  const render = async () => {
    await act(async () => { root.render(<MemoryRouter><HomePage /></MemoryRouter>) })
    await flush()
  }
  const imgSrcs = () => [...container.querySelectorAll('img')].map(i => i.getAttribute('src'))
  beforeEach(() => {
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
    bookingCtx.settings = {}
    guestGetAvailability.mockReset()
  })
  afterEach(() => { act(() => root.unmount()); container.remove() })

  it('客人裝置（本機無 heroBanners）顯示後端公開下發的廣告', async () => {
    guestGetAvailability.mockResolvedValue({ ok: true, slots: [], settings: { heroBanners: [{ id: 'h1', image: ASSET, title: '母親節套餐', subtitle: '限量' }] } })
    await render()
    expect(guestGetAvailability).toHaveBeenCalledTimes(1)
    expect(guestGetAvailability.mock.calls[0][0]).toBeUndefined() // 不帶日期：只要公開設定
    expect(imgSrcs()).toContain(ASSET)
    expect(container.textContent).toContain('母親節套餐')
  })

  it('公開資料優先於本機 settings', async () => {
    bookingCtx.settings = { heroBanners: [{ id: 'old', image: 'data:image/png;base64,OLD', title: '本機舊圖' }] }
    guestGetAvailability.mockResolvedValue({ ok: true, settings: { heroBanners: [{ id: 'h1', image: ASSET, title: '雲端新圖' }] } })
    await render()
    expect(container.textContent).toContain('雲端新圖')
    expect(container.textContent).not.toContain('本機舊圖')
  })

  it('抓取失敗 → 退回本機 settings；都沒有 → 品牌預設輪播', async () => {
    bookingCtx.settings = { heroBanners: [{ id: 'loc', image: ASSET, title: '本機廣告' }] }
    guestGetAvailability.mockRejectedValue(new Error('offline'))
    await render()
    expect(container.textContent).toContain('本機廣告')

    act(() => root.unmount()); root = createRoot(container)
    bookingCtx.settings = {}
    await render()
    expect(container.textContent).toContain('Master of Chicken')
    expect(imgSrcs()).not.toContain(ASSET)
  })

  it('pickHeroBanners：公開為空陣列／缺欄（舊後端）→ 用本機', () => {
    const local = [{ id: 'l' }]
    expect(pickHeroBanners([{ id: 'p' }], local)).toEqual([{ id: 'p' }])
    expect(pickHeroBanners([], local)).toBe(local)
    expect(pickHeroBanners(null, local)).toBe(local)
    expect(pickHeroBanners(undefined, undefined)).toEqual([])
  })
})
