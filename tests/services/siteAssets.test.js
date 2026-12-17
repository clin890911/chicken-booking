import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { normalizeSettingsShape } from '../../src/services/settingsService'
import { findInlineImages, applyMigratedUrls, convertInlineImages } from '../../src/utils/settingsImageMigration'
import { uploadAsset, buildUploadPayload } from '../../src/services/assetService'
import { targetSize, compressionSteps, dataUrlToBlob } from '../../src/utils/imageCompress'
import { isSiteAssetUrl } from '../../src/utils/siteAsset'
import { compactDataUrls } from '../../src/services/cloudDataService'

const HASH = 'a'.repeat(64)
const ASSET = `https://us-central1-chicken-booking-tw.cloudfunctions.net/siteAsset?id=${HASH}`
const DATA_PNG = 'data:image/png;base64,iVBORw0KGgo='

describe('settingsService normalizeFloorPlan：站點資產網址', () => {
  const withBg = (url) => normalizeSettingsShape({
    floorPlan: { backgroundImages: { '1F': { url, opacity: 0.4, x: 0, y: 0, w: 100, h: 80 } } },
  }).floorPlan.backgroundImages['1F']

  it('保留資產網址底圖', () => {
    expect(withBg(ASSET)).toEqual({ url: ASSET, opacity: 0.4, x: 0, y: 0, w: 100, h: 80 })
  })
  it('舊的 data:image 底圖照常保留', () => {
    expect(withBg(DATA_PNG)?.url).toBe(DATA_PNG)
  })
  it('不符白名單的網址一律洗成 null（http、非 siteAsset、id 長度不對、夾帶引號）', () => {
    expect(withBg(ASSET.replace('https', 'http'))).toBeNull()
    expect(withBg(`https://evil.example.com/other?id=${HASH}`)).toBeNull()
    expect(withBg(`https://x.example.com/siteAsset?id=${'a'.repeat(63)}`)).toBeNull()
    expect(withBg(`https://x"y.example.com/siteAsset?id=${HASH}`)).toBeNull()
    expect(withBg(`${ASSET}&x=1`)).toBeNull()
  })
  it('正規化與同步基準線壓縮可交換（資產網址不被壓縮）', () => {
    const s = normalizeSettingsShape({ floorPlan: { backgroundImages: { '1F': { url: ASSET, opacity: 0.4 } } } })
    expect(normalizeSettingsShape(compactDataUrls(s))).toEqual(compactDataUrls(s))
  })
  it('isSiteAssetUrl 與後端口徑', () => {
    expect(isSiteAssetUrl(ASSET)).toBe(true)
    expect(isSiteAssetUrl(`https://${'a'.repeat(201)}/siteAsset?id=${HASH}`)).toBe(false)
  })
})

describe('settingsImageMigration', () => {
  const settings = {
    heroBanners: [
      { id: 'b1', title: 'A', image: DATA_PNG },
      { id: 'b2', title: 'B', image: ASSET },
      { id: 'b3', title: 'C', image: 'data:image/jpeg;base64,/9j/' },
    ],
    floorPlan: {
      fixtures: { '1F': [], '2F': [] },
      zones: [],
      backgroundImages: { '1F': { url: DATA_PNG, opacity: 0.5, x: 1, y: 2, w: 3, h: 4 }, '2F': null },
    },
  }

  it('findInlineImages 只列出 data:image（廣告圖＋底圖）', () => {
    expect(findInlineImages(settings)).toEqual([
      { key: 'banner:b1', kind: 'banner', dataUrl: DATA_PNG },
      { key: 'banner:b3', kind: 'banner', dataUrl: 'data:image/jpeg;base64,/9j/' },
      { key: 'floorplan:1F', kind: 'floorplan', dataUrl: DATA_PNG },
    ])
    expect(findInlineImages({})).toEqual([])
  })

  it('applyMigratedUrls 換成網址、其他欄位不動、失敗的保留原圖', () => {
    const items = findInlineImages(settings)
    const url1 = ASSET.replace(HASH, '1'.repeat(64))
    const url3 = ASSET.replace(HASH, '3'.repeat(64))
    const { patch, replaced } = applyMigratedUrls(settings, items, { 'banner:b1': url1, 'floorplan:1F': url3 })
    expect(replaced).toBe(2)
    expect(patch.heroBanners.map(b => b.image)).toEqual([url1, ASSET, 'data:image/jpeg;base64,/9j/'])
    expect(patch.heroBanners[0]).toMatchObject({ id: 'b1', title: 'A' })
    expect(patch.floorPlan.backgroundImages['1F']).toEqual({ url: url3, opacity: 0.5, x: 1, y: 2, w: 3, h: 4 })
    expect(patch.floorPlan.backgroundImages['2F']).toBeNull()
    expect(patch.floorPlan.fixtures).toBe(settings.floorPlan.fixtures)
    expect(Object.keys(patch)).toEqual(['heroBanners', 'floorPlan'])
    // 不改到原物件
    expect(settings.heroBanners[0].image).toBe(DATA_PNG)
  })

  it('搬移途中圖片被改掉／刪掉 → 不覆蓋', () => {
    const items = findInlineImages(settings)
    const changed = { ...settings, heroBanners: [{ id: 'b1', image: 'data:image/png;base64,NEW' }] }
    const { patch, replaced } = applyMigratedUrls(changed, items, { 'banner:b1': ASSET })
    expect(replaced).toBe(0)
    expect(patch.heroBanners[0].image).toBe('data:image/png;base64,NEW')
  })

  it('convertInlineImages 單張失敗不中斷、回報進度', async () => {
    const items = findInlineImages(settings)
    const progress = []
    const convert = vi.fn(async (_d, kind) => { if (kind === 'floorplan') throw new Error('壞掉'); return ASSET })
    const r = await convertInlineImages(items, convert, p => progress.push(p.done))
    expect(convert).toHaveBeenCalledTimes(3)
    expect(Object.keys(r.urlsByKey)).toEqual(['banner:b1', 'banner:b3'])
    expect(r.failed).toEqual([{ key: 'floorplan:1F', kind: 'floorplan', error: '壞掉' }])
    expect(progress).toEqual([0, 1, 2, 3])
  })
})

describe('imageCompress 純計算', () => {
  it('banner 最寬 1600、不放大', () => {
    expect(targetSize(4000, 2000, { maxWidth: 1600 })).toEqual({ width: 1600, height: 800 })
    expect(targetSize(800, 400, { maxWidth: 1600 })).toEqual({ width: 800, height: 400 })
  })
  it('底圖最長邊 2048', () => {
    expect(targetSize(3000, 4096, { maxSide: 2048 })).toEqual({ width: 1500, height: 2048 })
  })
  it('降級步驟：先降品質、再縮尺寸', () => {
    const steps = compressionSteps({ width: 1000, height: 500 }, 0.82)
    expect(steps[0]).toEqual({ width: 1000, height: 500, quality: 0.82 })
    expect(steps.slice(0, 4).map(s => s.quality)).toEqual([0.82, 0.72, 0.62, 0.52])
    expect(steps[4]).toEqual({ width: 800, height: 400, quality: 0.82 })
  })
  it('dataUrlToBlob', () => {
    const b = dataUrlToBlob('data:image/png;base64,AAEC')
    expect(b.type).toBe('image/png')
    expect(b.size).toBe(3)
  })
})

describe('assetService.uploadAsset', () => {
  const originalFetch = global.fetch
  beforeEach(() => { vi.restoreAllMocks() })
  afterEach(() => { global.fetch = originalFetch })

  const blob = () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/webp' })

  it('送出 adminUploadAsset、回傳網址', async () => {
    const spy = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, id: HASH, url: ASSET }) }))
    global.fetch = spy
    const url = await uploadAsset(blob(), 'banner', { width: 1600, height: 800 })
    expect(url).toBe(ASSET)
    const [reqUrl, opts] = spy.mock.calls[0]
    expect(reqUrl).toMatch(/\/adminUploadAsset$/)
    expect(opts.method).toBe('POST')
    expect(JSON.parse(opts.body)).toEqual(buildUploadPayload({ contentType: 'image/webp', dataBase64: 'AQID', kind: 'banner', width: 1600, height: 800 }))
  })

  it('後端只回 id → 組出 siteAsset 網址', async () => {
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, id: HASH }) }))
    await expect(uploadAsset(blob(), 'floorplan')).resolves.toMatch(new RegExp(`/siteAsset\\?id=${HASH}$`))
  })

  it('403 → 中文權限錯誤、帶 status', async () => {
    global.fetch = vi.fn(async () => ({ ok: false, status: 403, json: async () => ({ ok: false, error: 'forbidden' }) }))
    await expect(uploadAsset(blob(), 'banner')).rejects.toMatchObject({ status: 403, message: expect.stringContaining('沒有上傳圖片的權限') })
  })

  it('回傳網址不符白名單 → 拒收（避免存進設定後被洗掉）', async () => {
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, url: 'http://x/siteAsset?id=1' }) }))
    await expect(uploadAsset(blob(), 'banner')).rejects.toThrow('網址格式不符')
  })

  it('未知用途不送出', async () => {
    global.fetch = vi.fn()
    await expect(uploadAsset(blob(), 'avatar')).rejects.toThrow('未知的圖片用途')
    expect(global.fetch).not.toHaveBeenCalled()
  })
})

describe('資產網址規則前後端成對', () => {
  it('前端 SITE_ASSET_URL_RE 與後端 ASSET_URL_RE 完全一致', async () => {
    const front = await import('../../src/utils/siteAsset')
    const back = await import('../../functions/lib/siteAssets.js')
    expect(front.SITE_ASSET_URL_RE.source).toBe(back.ASSET_URL_RE.source)
    expect(front.SITE_ASSET_URL_RE.flags).toBe(back.ASSET_URL_RE.flags)
  })
})
