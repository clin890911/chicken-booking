// 設定內舊圖片（base64 data:image）搬移到雲端資產網址。
// 舊圖照樣能顯示、不強制搬移；店長在設定頁按「搬移舊圖片」才做。
// 純函式：找出 data: 圖 → 套回網址；實際壓縮上傳由呼叫端注入 convert(dataUrl, kind)。
import { isDataImageUrl } from './siteAsset'

const FLOORS = ['1F', '2F']

// 找出 settings 內仍是 data:image 的圖片。key 用來對應結果（廣告用 banner id、底圖用樓層）。
export function findInlineImages(settings) {
  const out = []
  const banners = Array.isArray(settings?.heroBanners) ? settings.heroBanners : []
  banners.forEach((b, index) => {
    if (b && isDataImageUrl(b.image)) out.push({ key: `banner:${b.id ?? index}`, kind: 'banner', dataUrl: b.image })
  })
  const bgs = settings?.floorPlan?.backgroundImages || {}
  for (const floor of FLOORS) {
    const bg = bgs[floor]
    if (bg && isDataImageUrl(bg.url)) out.push({ key: `floorplan:${floor}`, kind: 'floorplan', dataUrl: bg.url })
  }
  return out
}

// 把 { key: url } 套回 settings，回傳 updateSettings 用的 patch（只含 heroBanners／floorPlan）。
// 只替換「目前值仍與當初讀到的 data: 相同」的項目（搬移途中被改過的圖不動）。
export function applyMigratedUrls(settings, items, urlsByKey) {
  const expected = new Map(items.map(it => [it.key, it.dataUrl]))
  const pick = (key, current) => {
    const url = urlsByKey?.[key]
    return url && expected.get(key) === current ? url : null
  }
  const banners = Array.isArray(settings?.heroBanners) ? settings.heroBanners : []
  let replaced = 0
  const heroBanners = banners.map((b, index) => {
    const url = b ? pick(`banner:${b.id ?? index}`, b.image) : null
    if (!url) return b
    replaced += 1
    return { ...b, image: url }
  })
  const fp = settings?.floorPlan || {}
  const backgroundImages = { ...(fp.backgroundImages || {}) }
  for (const floor of FLOORS) {
    const bg = backgroundImages[floor]
    const url = bg ? pick(`floorplan:${floor}`, bg.url) : null
    if (url) { backgroundImages[floor] = { ...bg, url }; replaced += 1 }
  }
  return { patch: { heroBanners, floorPlan: { ...fp, backgroundImages } }, replaced }
}

// 逐張轉換（序列執行，避免平板一次吃太多記憶體）。單張失敗不中斷其他張。
// 回 { urlsByKey, failed: [{ key, kind, error }] }。
export async function convertInlineImages(items, convert, onProgress) {
  const urlsByKey = {}
  const failed = []
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i]
    onProgress?.({ done: i, total: items.length })
    try {
      urlsByKey[it.key] = await convert(it.dataUrl, it.kind)
    } catch (err) {
      failed.push({ key: it.key, kind: it.kind, error: err?.message || String(err) })
    }
  }
  onProgress?.({ done: items.length, total: items.length })
  return { urlsByKey, failed }
}
